import { operatorDelegationText, SUBAGENT_STEP_NAMES, type SubagentStep, type SubagentStepName } from "@mono-agent/contracts";
import { isSensitiveDisplayLabel } from "../process-jobs/process-output-redaction.js";
import { scrubDisplayText } from "../process-jobs/process-job-subagent-progress.js";

type Fields = Record<string, unknown>;
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
const fileKeys = ["path", "file_path", "filePath", "absolute_path", "absolutePath", "AbsolutePath", "TargetFile", "target_file", "FilePath"];
const urlKeys = ["url", "Url", "URL"];
const commandKeys = ["command", "CommandLine", "commandLine", "command_line", "cmd", "executable"];
const inputKeys = new Map([
  ["read", fileKeys], ["edit", fileKeys], ["move", fileKeys], ["delete", fileKeys],
  ["execute", commandKeys], ["search", ["pattern", "query", "Query", "SearchTerm", "SearchPath", "path"]], ["fetch", urlKeys],
]);
const targetKeys = new Set([...fileKeys, ...commandKeys, ...urlKeys, "SearchPath", "workdir", "cwd", "glob", "include", "exclude"]);
const secondaryArgs = new Set(["path", "SearchPath", "offset", "limit", "glob", "include", "exclude", "replace_all", "timeout", "head_limit", "output_mode"]);
const outputKeys = ["stdout", "Stdout", "output", "Output", "CommandOutput", "command_output", "text", "content", "FileContent", "file_content", "result", "stderr", "Stderr", "error"];
const maxRows = 8;
const scanLimit = 64 * 1024;
const marker = "… [truncated]";
const denial = /^\s*(?:(?:error|failed):\s*)?(?:permission denied|access denied|unauthorized|denied)(?:[.!]|:.*)?\s*$/iu;
const sensitiveTarget = /(?:^|[\s/\\'"=<>;&|])(?:\.env|\.ssh\b|\.aws\b|\.gemini\b|\.npmrc\b|\.netrc\b|\.git-credentials\b|auth\.json\b|\.?credentials?(?=$|[/\\.\s])|id_(?:rsa|ed25519|ecdsa)\b)|\.(?:pem|p12|pfx|key)\b/iu;
// Match a command at a shell boundary, not a variable reference, search
// term, header, URL or the `set` in a normal shell preamble.
const environmentDump = /(?:^|[;&|(`\n])[ \t]*(?:(?:sudo|command|builtin|exec)\s+)?(?:[\w./-]+\/)?(?:printenv\b|(?:env(?:[ \t]+(?:-0|--null))?|set|export(?:[ \t]+-p)?)[ \t]*(?=$|[;&|)<>`\n]))/u;
const privateText = /Follow this delegated task \(JSON\):|<operator-instructions>|(?:^|\n)[^\S\n]*X-Private:|<\/?think>|data:[^\s,]*;base64|BEGIN HANDOFF|"handoff"\s*:\s*\{|\x00/iu;

export function visible(value: unknown): boolean {
  const fields = record(value);
  if (!fields) return false;
  if (fields.annotations == null) return true;
  const annotations = record(fields.annotations);
  return !!annotations && (annotations.audience == null || Array.isArray(annotations.audience) && annotations.audience.includes("user"));
}

function clip(text: string, limit: number, tail = false, force = false): string {
  const data = Buffer.from(text);
  if (data.length <= limit && !force) return text;
  const size = limit - Buffer.byteLength(marker);
  return tail ? marker + data.subarray(-size).toString().replace(/^�+/u, "")
    : data.subarray(0, size).toString().replace(/�$/u, "") + marker;
}

function diffExcerpt(before: string, after: string): string | undefined {
  if (before === after) return undefined;
  const removed = before ? before.split("\n") : [], added = after ? after.split("\n") : [];
  let start = 0;
  if (Buffer.byteLength(before) + 2 * removed.length > 510 || Buffer.byteLength(after) + 2 * added.length > 510) {
    while (start < removed.length && removed[start] === added[start]) start++;
  }
  const side = (lines: string[], sign: string) => {
    const text = lines.slice(start).map((line) => sign + line).join("\n");
    if (Buffer.byteLength(text) <= 510) return text;
    const cut = clip(text, 507);
    return cut.endsWith(`\n${marker}`) ? cut.slice(0, -marker.length) + sign + marker : cut;
  };
  return [side(removed, "- "), side(added, "+ ")].filter(Boolean).join("\n") || undefined;
}

function scalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value);
}

function flatParameters(fields: Fields): string | undefined {
  const rows: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (!/^[\w.-]{1,64}$/u.test(key) || /^(?:type|kind|name|title|description|_meta|metadata|id|sessionId|toolCallId|jsonrpc|prompt|systemPrompt|message|headers?|env|environment|permissions?|annotations|old_string|new_string|ServerName|ToolName|_.*|workdir|cwd|rawInput|rawOutput|content|data|json|signature)$/iu.test(key)) continue;
    if (scalar(value)) rows.push(`${key}=${String(value)}`);
    if (rows.length >= maxRows) break;
  }
  return rows.join("\n") || undefined;
}

type Excerpts = Pick<SubagentStep, "argsSummary" | "resultPreview" | "diffExcerpt" | "workdir">;

/** Shared typed extraction, including native invocations translated below.
 * Only bounded, already scrubbed candidates survive an ACP update. */
export class AntigravityPreviews {
  private scan = 16 * 1024 * 1024;
  private remaining = 1024 * 1024;
  constructor(protected readonly secrets: readonly string[], protected prompts: readonly string[], private readonly unlimitedDetail = false) {}

  protected scrub(text: string, truncated: boolean): string | undefined {
    if (privateText.test(text) || operatorDelegationText(text) !== text || this.prompts.some((prompt) => prompt && text.includes(prompt))
      || /(?:^|\n)(?:[A-Z_][A-Z_0-9]*=[^\n]*\n){2}[A-Z_][A-Z_0-9]*=/u.test(text)) return undefined;
    const safe = scrubDisplayText(text, this.secrets, truncated);
    const collapsed = safe.replace(/\s+/gu, " ");
    if (privateText.test(safe) || this.prompts.some((prompt) => prompt && safe.includes(prompt)) || this.secrets.some((literal) => literal && (safe.includes(literal) || collapsed.includes(literal)))) return undefined;
    return safe;
  }

  private clean(value: string, preview: ToolPreview, kind: "command" | "target" | "argument" | "output"): string | undefined {
    const input = kind !== "output";
    // Bound encoding too: a multi-megabyte response is never copied wholesale.
    if (this.scan <= 0 || preview.scan <= 0) return preview.withhold(input);
    const bytes = Buffer.from(value.slice(0, scanLimit));
    const cut = bytes.length > scanLimit || value.length > scanLimit;
    const text = cut ? bytes.subarray(0, scanLimit).toString().replace(/�$/u, "") : value;
    const cost = Math.max(128, Math.min(bytes.length, scanLimit));
    if (cost > this.scan || cost > preview.scan) return preview.withhold(input);
    this.scan -= cost;
    preview.scan -= cost;
    if (denial.test(text) || input && cut
      || (kind === "target" || kind === "command") && sensitiveTarget.test(text)
      || kind === "command" && environmentDump.test(text)) return preview.withhold(true);
    let safe = this.scrub(text, cut);
    if (safe && !input && (preview.kind === "search" || preview.kind === "execute" || preview.kind === "tool")) {
      // grep/rg matches and context lines are path:line:text or path-line-text.
      // Check only the prefix, never paths mentioned inside an ordinary match.
      safe = safe.split("\n").filter(line => {
        const prefix = /^(?:[A-Za-z]:[\\/])?[^:]+(?=:|-\d+-)/u.exec(line);
        return !prefix || !sensitiveTarget.test(prefix[0]);
      }).join("\n");
    }
    if (safe === undefined || !safe.trim() || safe === "[redacted]" || safe === "[REDACTED]") return preview.withhold(input);
    return cut ? clip(safe, 2000, false, true) : safe;
  }

  private targets(preview: ToolPreview, fields: Fields, selected?: unknown): string | undefined {
    let input: string | undefined;
    for (const key of targetKeys) {
      const candidate = fields[key];
      if (candidate == null) continue;
      if (typeof candidate !== "string" || candidate.length > scanLimit || urlKeys.includes(key) && !/^https?:\/\/[^\s]+$/iu.test(candidate)) return preview.withhold(true);
      const safe = this.clean(candidate, preview, commandKeys.includes(key) ? "command" : "target");
      if (!safe) return undefined;
      if (candidate === selected) input = safe;
    }
    return input;
  }

  private input(preview: ToolPreview, raw: unknown): string | undefined {
    const fields = record(raw);
    if (!fields) {
      if (!scalar(raw) || typeof raw === "string" && raw.length > scanLimit || preview.kind === "fetch" && !/^https?:\/\/[^\s]+$/iu.test(String(raw))) return preview.withhold(true);
      return this.clean(String(raw), preview, preview.kind === "search" ? "argument" : preview.kind === "execute" ? "command" : "target");
    }
    if (!visible(fields) || fields.type != null && fields.type !== "text") return preview.withhold(true);
    const parameters = record(fields.parameters);
    if (parameters) {
      if (!visible(parameters)) return preview.withhold(true);
      this.targets(preview, parameters);
    }
    const keys = inputKeys.get(preview.kind) ?? [...targetKeys];
    const key = keys.find((key) => fields[key] != null);
    const selected = key && fields[key];
    let input = this.targets(preview, fields, selected);
    if (key && !targetKeys.has(key)) {
      if (typeof selected !== "string") return preview.withhold(true);
      input = this.clean(selected, preview, "argument");
    }
    if (preview.kind === "fetch" && !input) return preview.withhold(true);
    if (preview.kind === "execute") preview.command = Boolean(input);
    if (preview.kind === "execute" && typeof fields.workdir === "string") {
      const dir = this.clean(fields.workdir, preview, "target");
      if (dir) preview.workdir = clip(dir, 256);
    }
    const argv = fields.argv ?? fields.args;
    if (Array.isArray(argv)) {
      if (argv.length > 64 || !argv.every(scalar) || argv.some(arg => typeof arg === "string" && arg.length > scanLimit)) return preview.withhold(true);
      // Preserve argv boundaries for multi-word header values before the
      // shared command scrubber sees the flattened display string.
      const args = argv.map((arg, index) => {
        if (typeof arg !== "string") return arg;
        if (argv[index - 1] === "-H" || argv[index - 1] === "--header") return JSON.stringify(arg);
        return arg.replace(/^(-H=?|--header=)(.+)$/su, (_match, flag, value) => flag + JSON.stringify(value));
      });
      input = this.clean([selected, ...args].filter((arg) => arg != null).join(" "), preview, "command");
    }
    if (input) {
      const rows = [input];
      for (const [other, value] of Object.entries(fields)) {
        if (other === key || !secondaryArgs.has(other) || !scalar(value) || String(value).length > 256) continue;
        const arg = this.clean(`${other}=${String(value)}`, preview, "argument");
        if (arg) rows.push(arg);
        if (rows.length === maxRows) break;
      }
      return rows.join("\n");
    }
    const flat = flatParameters(record(fields.parameters) ?? fields);
    return flat ? this.clean(flat, preview, "command") : undefined;
  }

  private output(preview: ToolPreview, raw: unknown): string | undefined {
    const fields = record(raw);
    if (fields) {
      this.targets(preview, fields);
      if (Array.isArray(fields.content)) {
        if (fields.content.length > maxRows) return preview.withhold(true);
        const texts: string[] = [];
        for (const item of fields.content) {
          const block = record(item);
          if (!block || !visible(block)) return preview.withhold(true);
          this.targets(preview, block);
          if (block.type === "text" && typeof block.text === "string") texts.push(block.text.slice(0, scanLimit + 1));
        }
        if (texts.length && visible(fields)) return this.output(preview, texts.join(""));
      }
      if (!visible(fields) || fields.type != null && fields.type !== "text") return preview.withhold(false);
    }
    const parts = fields ? outputKeys.map((key) => fields[key]).filter((item): item is string => typeof item === "string" && !!item) : [];
    if (parts.some((part) => denial.test(part.slice(0, scanLimit)))) return preview.withhold(true);
    const text = typeof raw === "string" ? raw : parts.map((part) => part.slice(0, scanLimit + 1)).join("\n");
    if (!text) return undefined;
    const safe = this.clean(text, preview, "output");
    return safe ? clip(safe, 2000) : undefined;
  }

  update(preview: ToolPreview, change: Fields): void {
    if (preview.blocked || this.remaining <= 0) return;
    if (!visible(change) || change.status === "denied" || change.status === "cancelled") return preview.withhold(true);
    if (typeof change.kind === "string" && change.kind !== preview.kind) {
      if (preview.kind !== "tool" || ["think", "switch_mode"].includes(change.kind)) return preview.withhold(true);
      preview.kind = change.kind;
    }
    for (const [i, value] of [change.name, change.toolName, change.kind, change.title].entries()) {
      if (typeof value !== "string" || value.length > 128 || value === "tool" || inputKeys.has(value) || !/^[\w][\w.:-]{0,127}$/u.test(value)) continue;
      if (i <= preview.rank && !SUBAGENT_STEP_NAMES.some((name) => name.toLowerCase() === value.toLowerCase()) && this.scrub(value, false) === value) { preview.rank = i; preview.label = value; }
    }
    const { locations, content } = change;
    this.targets(preview, change);
    if ((locations != null && (!Array.isArray(locations) || locations.length > maxRows))
      || (content != null && (!Array.isArray(content) || content.length > maxRows))) return preview.withhold(true);
    if (change.rawInput != null) {
      preview.workdir = undefined;
      const input = this.input(preview, change.rawInput);
      preview.input = input && clip(input, 1024);
    }
    if (Array.isArray(locations)) {
      preview.location = undefined;
      for (const item of locations) {
        const location = record(item);
        if (!location || !visible(item)) return preview.withhold(true);
        const path = this.targets(preview, location, location.path);
        if (!path) return preview.withhold(true);
        const line = location.line;
        preview.location ??= clip(typeof line === "number" && Number.isSafeInteger(line) && line >= 0 ? `${path}:${line}` : path, 1024);
      }
    }
    if (change.rawOutput != null) {
      preview.output = this.output(preview, change.rawOutput);
      if (!preview.output) preview.content = undefined;
    }
    if (!Array.isArray(content)) return;
    preview.content = preview.diff = preview.diffPath = undefined;
    const blocks: string[] = [];
    for (const item of content) {
      const part = record(item);
      if (!part || !visible(part)) return preview.withhold(true);
      const path = this.targets(preview, part, part.path);
      if (part.type === "diff") {
        if (!path) return preview.withhold(true);
        if (preview.kind !== "edit" || preview.diff) continue;
        preview.diffPath = clip(path, 1024);
        if (typeof part.newText !== "string" || part.oldText != null && typeof part.oldText !== "string") continue;
        const before = part.oldText ? this.clean(part.oldText, preview, "output") : "";
        const after = part.newText ? this.clean(part.newText, preview, "output") : "";
        if (before !== undefined && after !== undefined) preview.diff = diffExcerpt(before, after);
      } else if (part.type === "content") {
        const block = record(part.content);
        if (!block || !visible(block)) return preview.withhold(true);
        this.targets(preview, block);
        if (block.type === "text" && typeof block.text === "string") blocks.push(block.text.slice(0, scanLimit + 1));
      }
    }
    if (blocks.length) preview.content = this.output(preview, blocks.join(""));
  }

  finish(preview: ToolPreview): Excerpts | undefined {
    if (preview.blocked) return undefined;
    const argsSummary = preview.input ?? preview.location ?? preview.diffPath;
    const resultPreview = !preview.outputBlocked && (preview.output ?? preview.content);
    const diffExcerpt = !preview.outputBlocked && preview.diff;
    const detail = { ...(argsSummary ? { argsSummary } : {}), ...(preview.workdir ? { workdir: preview.workdir } : {}),
      ...(resultPreview ? { resultPreview } : {}), ...(diffExcerpt ? { diffExcerpt } : {}) };
    if (!Object.keys(detail).length || Object.values(detail).some((text) => this.secrets.some((secret) => secret && text.includes(secret)))) return undefined;
    if (!this.unlimitedDetail && (this.remaining -= Buffer.byteLength(JSON.stringify(detail))) < 0) return undefined;
    return detail;
  }
}

export class ToolPreview {
  blocked = false;
  outputBlocked = false;
  scan = 256 * 1024;
  input: string | undefined;
  workdir: string | undefined;
  output: string | undefined;
  location: string | undefined;
  content: string | undefined;
  diff: string | undefined;
  diffPath: string | undefined;
  label: string | undefined;
  rank = Infinity;
  command = false;
  constructor(public kind: string) {}

  stepName(): SubagentStepName {
    switch (this.kind) {
      case "read": return "Read";
      case "search": return "Grep";
      case "edit": return "Edit";
      case "fetch": return "WebFetch";
      case "execute": return this.command ? "Bash" : "Activity";
      default: return "Activity";
    }
  }
  displayName(): string {
    const name = this.stepName();
    return name === "Activity" && !this.blocked ? this.label ?? name : name;
  }
  withhold(input: boolean): undefined {
    if (input) this.blocked = true;
    else this.outputBlocked = true;
    return undefined;
  }
}

const nativeKinds = new Map(Object.entries({ Read: "read", Edit: "edit", Bash: "execute", Exec: "execute", Grep: "search", Glob: "search", Write: "edit", WebFetch: "fetch" }));

/** One per child turn, shared by main and wrap-up. No raw text in a timer,
 * retained event, ledger snapshot or provider-facing result. */
export class ChildPreviews extends AntigravityPreviews {
  private raw = "";
  private bytes = 0;
  private clipped = false;
  constructor(secrets: readonly string[]) { super(secrets, [], true); }

  phase(prompt: string, instructions: string): void {
    this.prompts = [...new Set([...this.prompts, prompt, instructions])];
  }
  append(text: string): void {
    this.raw += text;
    this.bytes += Buffer.byteLength(text);
    if (this.bytes <= 16 * 1024) return;
    // Keep an extra window of lookbehind before the visible tail. Never
    // resume in the middle of a token or a multi-line private key.
    const tail = Buffer.from(this.raw.slice(-12288)).subarray(-12288).toString().replace(/^�+/u, "");
    const past = this.raw.slice(0, -tail.length);
    const begin = this.raw.lastIndexOf("-----BEGIN ", past.length - 1);
    const pem = begin > this.raw.lastIndexOf("-----END ", past.length - 1);
    // A literal crossing the rolling edge might contain spaces. Discard its
    // entire remainder before dropping the unfinished token at that edge.
    let skip = 0;
    for (const literal of [...this.secrets, ...this.prompts]) {
      if (!literal || !tail.length) continue;
      // Also discard a partial echo spanning the edge; its final chunk
      // might not arrive until after this window has moved again.
      const at = this.raw.lastIndexOf(literal.slice(0, 256), past.length - 1);
      if (at >= 0) skip = Math.max(skip, at + literal.length - past.length);
    }
    if (pem) {
      const kind = this.raw.startsWith("-----BEGIN PGP ", begin) ? "PGP PRIVATE KEY BLOCK" : "PRIVATE KEY";
      this.raw = `-----BEGIN ${kind}-----\n` + tail.slice(skip);
    } else {
      // The cut may leave a partial label, whitespace or an opening quote
      // at the edge. Discard both the broken token and a possible value.
      const rest = tail.slice(skip);
      const label = /^(?:[\w.-]*[ \t]*[=:])?\s*/u.exec(rest)![0];
      const value = rest.slice(label.length);
      // A stray quote in prose must not swallow the visible tail. Only
      // discard to end-of-window for an unfinished quoted assignment.
      const quoted = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/u.exec(value);
      const assignment = /([\w. -]+)[=:]$/u.exec((past.slice(-256) + label).trimEnd().slice(-256));
      const unfinished = /^["']/u.test(value) && assignment && isSensitiveDisplayLabel(assignment[1]!.trim());
      this.raw = quoted ? value.slice(quoted[0].length) : unfinished ? "" : value.replace(/^\S+/u, "");
    }
    this.bytes = Buffer.byteLength(this.raw);
    this.clipped = true;
  }
  snapshot(close: boolean): string | undefined {
    let raw = this.raw;
    const clipped = this.clipped;
    if (close) { this.raw = ""; this.bytes = 0; this.clipped = false; }
    // A close may be an interruption, not the end of the provider's text.
    // Keep withholding possible echoes and incomplete credentials on close.
    if (/"(?:message|handoff|switchStamp|handoffDigest)"\s*:/u.test(raw)) return undefined;
    for (const prefix of [...this.prompts, "Follow this delegated task (JSON):", "BEGIN HANDOFF", "-----BEGIN "]) {
      if (!prefix) continue;
      let at = raw.indexOf(prefix[0]!, Math.max(0, raw.length - prefix.length));
      while (at !== -1 && !prefix.startsWith(raw.slice(at))) at = raw.indexOf(prefix[0]!, at + 1);
      if (at !== -1) raw = raw.slice(0, at);
    }
    // Match whole literals before replacing a token within one of them.
    let safe = this.scrub(raw, true);
    if (!safe) return undefined;
    safe = safe.replace(/-----BEGIN [A-Z0-9 ]*-*$/u, "")
      .replace(/(:\/\/)[^\s/@:]+:[^\s/@]*$/u, "$1[REDACTED]")
      .replace(/(?:\b(?:bot)?\d{6,12}:|\b[MNO][\w-]{22,27}\.[\w-]{6}\.|gh[pousr]_|github_pat_|sk-|[sr]k_(?:live|test)_|whsec_|npm_|glpat-|AIza|ya29\.|xox[baprs]-|A(?:KIA|SIA)|eyJ)[\w.+/=-]*$/u, "[REDACTED]");
    if (!close) safe = safe.slice(0, Math.max(safe.lastIndexOf(" "), safe.lastIndexOf("\n"), safe.lastIndexOf("\t")) + 1);
    const display = clip(safe, 8000, true, clipped);
    return display.trim() && !this.secrets.some((secret) => secret && display.includes(secret)) ? display : undefined;
  }

  tool(name: string, input: unknown, result: Fields) {
    const preview = new ToolPreview(nativeKinds.get(name) ?? "tool");
    const args = record(input), change = record(result.file_change);
    const structured = typeof change?.before === "string" && typeof change.after === "string";
    const before = structured ? change.before : args?.old_string, after = structured ? change.after : args?.new_string;
    const path = change?.path ?? args?.file_path ?? args?.path;
    const content: Fields[] = Array.isArray(result.content) ? result.content.map((block) => ({ type: "content", content: block })) : [];
    if (!result.is_error && name === "Edit" && typeof before === "string" && typeof after === "string" && path) {
      content.push({ type: "diff", path, oldText: before, newText: after });
    }
    this.update(preview, { rawInput: input, rawOutput: Array.isArray(result.content) ? undefined : result.content, content });
    const detail = this.finish(preview);
    return name === "Edit" && detail ? { ...detail, stepName: "Edit" as const } : detail;
  }
}
