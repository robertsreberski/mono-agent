import { operatorDelegationText, type SubagentStep, type SubagentStepName } from "@mono-agent/contracts";
import { redactSubagentArgumentPreview } from "../process-jobs/process-job-subagent-progress.js";

type Fields = Record<string, unknown>;
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
const fileKeys = ["path", "file_path", "filePath", "absolute_path", "absolutePath", "AbsolutePath", "TargetFile", "target_file", "FilePath"];
const urlKeys = ["url", "Url", "URL"];
const inputKeys = new Map([
  ["read", fileKeys], ["edit", fileKeys], ["move", fileKeys], ["delete", fileKeys],
  ["execute", ["command", "CommandLine", "commandLine", "command_line", "cmd"]],
  ["search", ["pattern", "query", "Query", "SearchTerm", "SearchPath", "path"]],
  ["fetch", urlKeys],
]);
const targetKeys = new Set([...inputKeys.values()].flat());
const maxRows = 8;
const outputKeys = ["stdout", "Stdout", "output", "Output", "CommandOutput", "command_output", "text", "content", "FileContent", "file_content", "result", "stderr", "Stderr"];

function visible(fields: Fields): boolean {
  const audience = record(fields.annotations)?.audience;
  return audience == null || Array.isArray(audience) && audience.includes("user");
}

// Only a scalar in a recognized slot. In particular no title/description,
// arbitrary objects, shell environments, metadata or serialized JSON fallback.
function field(value: unknown, keys: readonly string[]): unknown {
  const fields = record(value);
  if (!fields) return value;
  if (!visible(fields) || (fields.type !== undefined && fields.type !== "text")) return undefined;
  for (const key of keys) if (typeof fields[key] === "string" && fields[key]) return fields[key];
  return undefined;
}

// Fail closed on private envelopes, sensitive files, headers and opaque data.
// This complements (doesn't replace) literal, credential and transfer scrubbing.
const maxField = 16_384;
const denial = /permission denied|access denied|\bunauthorized\b/iu;
const sensitiveTarget = /(?:^|[\s/'"])(?:\.env\b|\.ssh\b|\.aws\b|\.gemini\b|\.npmrc\b|\.netrc\b|\.git-credentials\b|auth\.json\b|\.?credentials?\b|id_rsa\b)|\.(?:pem|p12|key)\b/iu;
const privateText = [
  /[\p{Cf}\p{Cs}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u,
  /(?:^|[\r\n\u2028\u2029])\s*(?:\{|\[)|["'][\w-]+["']\s*:/u,
  /prompt|reasoning|thought|<\/?think|handoff|switchStamp|operator-instructions|delegated task|jsonrpc|sessionId|toolCallId|_meta/iu,
  /authorization|cookie|headers?|private key|data:[^\s,]*;base64/iu,
  /\b(?:printenv|env)\b|\$[A-Za-z_{]|(?:^|\s)(?:-H|--header)\s|:\/\/[^\s]*[?@]/iu,
  /[A-Za-z0-9+=_-]{64,}/u,
];

function head(text: string | undefined, bytes: number): string | undefined {
  if (text === undefined) return undefined;
  const data = Buffer.from(text);
  return data.length <= bytes ? text : data.subarray(0, bytes - 3).toString("utf8").replace(/�$/u, "") + "…";
}

/** Bound each side including markers. Skip common leading lines only when
 * needed, and omit the excerpt rather than imply a one-sided change. */
function diffExcerpt(before: string | undefined, after: string | undefined): string | undefined {
  if (before === after) return undefined;
  const sideBytes = 250;
  const removed = before?.split("\n") ?? [], added = after?.split("\n") ?? [];
  let start = 0;
  if (Buffer.byteLength(before ?? "") + 2 * removed.length > sideBytes || Buffer.byteLength(after ?? "") + 2 * added.length > sideBytes) {
    while (start < removed.length && removed[start] === added[start]) start++;
  }
  const excerpt: string[] = [];
  for (const [lines, marker] of [[removed, "- "], [added, "+ "]] as const) {
    let remaining = sideBytes;
    for (let i = start; i < lines.length; i++) {
      const line = marker + lines[i];
      const bytes = Buffer.byteLength(line);
      if (bytes > remaining) {
        if (i === start) return undefined;
        break;
      }
      excerpt.push(line);
      remaining -= bytes + 1; // separator before the next line
    }
  }
  return excerpt.join("\n");
}

/** A turn-wide ceiling in addition to the ACP byte/frame limits. No raw
 * fields survive a callback, even when 1,024 calls remain open together. */
export class AntigravityPreviews {
  private scan = 256 * 1024;
  private remaining = 64 * 1024;
  constructor(private readonly secrets: readonly string[], private readonly prompts: readonly string[]) {}

  private clean(value: unknown, preview: ToolPreview, side: "input" | "output", layout: "compact" | "lines" = "compact"): string | undefined {
    if (preview.blocked || typeof value !== "string" || !value.length) return undefined;
    // Reject before even trimming. Only admitted scans consume the shared
    // budget; the minimum charge also bounds repeated tiny updates.
    const cost = Math.max(value.length, 128);
    if (value.length > maxField || cost > this.scan || (side === "input" && cost > preview.targetBudget)) return preview.withhold(side);
    if (side === "input") preview.targetBudget -= cost;
    this.scan -= cost;
    if (!value.trim()) return undefined;
    if (denial.test(value) || sensitiveTarget.test(value)) return preview.withhold("input");
    // A standalone code label in output isn't a header. Never exempt a line
    // with a value, or relax the filter on the command or target itself.
    const header = value.split(/\r\n?|[\n\u2028\u2029]/u).some((line) => /^\s*[A-Za-z][\w-]*:(?!\/\/)/u.test(line)
      && !(side === "output" && /^\s*(?:else|except|finally|try):\s*$/u.test(line)));
    if (header || privateText.some((pattern) => pattern.test(value))
      || this.prompts.some((text) => text && value.includes(text)) || operatorDelegationText(value) !== value) return preview.withhold(side);
    const safe = redactSubagentArgumentPreview(value, this.secrets, undefined, layout);
    return safe === "[REDACTED]" || safe === "[redacted]" ? preview.withhold(side) : safe;
  }

  // A tool-level result cannot be attributed to just the first visible target.
  // Check every recognized candidate, even under a hidden wrapper or before
  // the kind arrives. Only a selected, scrubbed value can be displayed.
  private target(preview: ToolPreview, value: unknown, url = false): string | undefined {
    if (typeof value !== "string") return preview.withhold("input");
    const safe = this.clean(value, preview, "input");
    if (!safe || (url && !/^https?:\/\/[^\s?@#]+$/iu.test(value))) return preview.withhold("input");
    return safe;
  }

  private targets(preview: ToolPreview, fields: Fields, selected?: unknown): string | undefined {
    let input: string | undefined;
    for (const key of targetKeys) {
      const candidate = fields[key];
      if (candidate == null) continue;
      const safe = this.target(preview, candidate, urlKeys.includes(key));
      if (!safe) return undefined;
      if (candidate === selected) input = safe;
    }
    return input;
  }

  update(preview: ToolPreview, change: Fields): void {
    if (typeof change.title === "string") preview.classifyTitle(change.title);
    // A kind can first arrive on an update. Never reinterpret already
    // collected data after a conflicting kind, in particular `think`.
    if (preview.kind === "tool" && typeof change.kind === "string" && inputKeys.has(change.kind)) preview.kind = change.kind;
    if (change.kind != null && change.kind !== preview.kind) preview.blocked = true;
    const keys = inputKeys.get(preview.kind);
    if (preview.blocked || (!keys && preview.kind !== "tool") || this.remaining <= 0) return;
    // Never inspect a prefix and assume the unexamined tail is public.
    const { locations, content } = change;
    if ((locations != null && (!Array.isArray(locations) || locations.length > maxRows))
      || (content != null && (!Array.isArray(content) || content.length > maxRows))) return preview.withhold("input");
    // ACP rawInput/rawOutput replace independently. A missing or null field
    // is not a request to discard a previous value.
    if (change.rawInput != null) {
      const fields = record(change.rawInput);
      const input = fields ? this.targets(preview, fields, keys && field(fields, keys))
        : this.target(preview, change.rawInput, preview.kind === "fetch");
      if (preview.blocked || (preview.kind === "fetch" && !input)) return preview.withhold("input");
      if (keys) preview.input = head(input, 256);
      if (preview.kind === "execute") preview.command = Boolean(fields && preview.input);
    }
    if (Array.isArray(locations)) {
      preview.location = undefined;
      for (const item of locations) {
        const location = record(item);
        if (!location) return preview.withhold("input");
        const path = head(this.targets(preview, location, location.path), 224);
        if (!path) return preview.withhold("input");
        const line = location.line;
        if (keys) preview.location ??= typeof line === "number" && Number.isSafeInteger(line) && line >= 0 ? `${path}:${line}` : path;
      }
    }
    if (change.rawOutput != null) {
      const fields = record(change.rawOutput);
      if (fields) this.targets(preview, fields); // Target echoes can veto, never supply display input.
      if (preview.blocked) return;
      if (keys) preview.output = head(this.clean(field(change.rawOutput, outputKeys), preview, "output"), 512);
    }
    if (!Array.isArray(content)) return;
    preview.content = undefined;
    preview.diffPath = undefined;
    for (const item of content) {
      const part = record(item);
      if (part?.type === "diff") {
        const path = this.targets(preview, part, part.path);
        if (!path) return preview.withhold("input");
        if (preview.kind !== "edit" || preview.content) continue;
        preview.diffPath = head(path, 256);
        const before = this.clean(part.oldText, preview, "output", "lines");
        const after = this.clean(part.newText, preview, "output", "lines");
        if (typeof part.newText === "string" && (part.oldText == null || typeof part.oldText === "string")) {
          const text = diffExcerpt(before, after);
          if (text) preview.content = { text, diff: true };
        }
      } else if (keys && !preview.content && part?.type === "content") {
        const block = record(part.content);
        if (block?.type === "text" && visible(block)) {
          const text = head(this.clean(block.text, preview, "output"), 512);
          if (text) preview.content = { text };
        }
      }
      if (preview.blocked) return;
    }
  }

  finish(preview: ToolPreview): Pick<SubagentStep, "argsSummary" | "resultPreview" | "diffExcerpt"> | undefined {
    if (preview.blocked) return undefined;
    const argsSummary = preview.input ?? preview.location ?? preview.diffPath;
    const inputBytes = Buffer.byteLength(argsSummary ?? "");
    if (inputBytes > this.remaining) return undefined;
    // Keep source and text together: raw output still wins, even when it looks like a diff.
    const output = preview.output ? { text: preview.output } : preview.content;
    const include = output && !preview.outputBlocked && Buffer.byteLength(output.text) <= this.remaining - inputBytes;
    if (!argsSummary && !include) return undefined;
    this.remaining -= inputBytes + (include ? Buffer.byteLength(output.text) : 0);
    return { ...(argsSummary ? { argsSummary } : {}),
      ...(!include ? {} : output.diff && preview.stepName() === "Edit" ? { diffExcerpt: output.text } : { resultPreview: output.text }) };
  }
}

export class ToolPreview {
  blocked = false;
  outputBlocked = false;
  // Limit repeated targets on one call independently of the turn-wide scan.
  targetBudget = maxField;
  input: string | undefined;
  output: string | undefined;
  location: string | undefined;
  content: { text: string; diff?: true } | undefined;
  diffPath: string | undefined;
  command = false;
  private mcp = false;
  private shell = false;
  constructor(public kind: string) {}

  // Never emit or retain provider titles. Only exact, non-argument tool labels
  // may corroborate execution; neither a location nor output identifies a shell.
  classifyTitle(title: string): void {
    this.mcp ||= /^mcp(?:$|[\s._:/-])/iu.test(title);
    this.shell ||= /^(?:bash|run[_ ](?:shell[_ ])?command)$/iu.test(title);
  }
  stepName(): SubagentStepName {
    if (this.mcp || this.blocked) return "Activity";
    switch (this.kind) {
      case "read": return "Read";
      case "search": return "Grep";
      case "edit": return "Edit";
      case "fetch": return "WebFetch";
      case "execute": return this.command || this.shell ? "Bash" : "Activity";
      default: return "Activity";
    }
  }

  // A private target invalidates the entire call. Unsafe output invalidates
  // all result sources (including earlier updates), not a known-safe target.
  withhold(side: "input" | "output"): undefined {
    if (side === "input") this.blocked = true;
    else this.outputBlocked = true;
    return undefined;
  }
}
