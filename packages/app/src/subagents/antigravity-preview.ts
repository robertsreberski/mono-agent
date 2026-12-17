import { operatorDelegationText } from "@mono-agent/contracts";
import { redactSubagentArgumentPreview } from "../process-jobs/process-job-subagent-progress.js";

type Fields = Record<string, unknown>;
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
const fileKeys = ["path", "file_path", "filePath", "absolute_path", "absolutePath", "AbsolutePath", "TargetFile", "target_file", "FilePath"];
const inputKeys = new Map([
  ["read", fileKeys], ["edit", fileKeys], ["move", fileKeys], ["delete", fileKeys],
  ["execute", ["command", "CommandLine", "commandLine", "command_line", "cmd"]],
  ["search", ["pattern", "query", "Query", "SearchTerm", "SearchPath", "path"]],
  ["fetch", ["url", "Url", "URL"]],
]);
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
  /(?:^|\n)\s*(?:\{|\[)|["'][\w-]+["']\s*:/u,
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

/** Compare fully scrubbed text, never raw slices. If clipping hides the
 * change, resume at the first differing word or omit an ambiguous pair. */
function diffExcerpt(before: string | undefined, after: string | undefined): string | undefined {
  if (before === after) return undefined;
  let start = 0;
  if (before && after && (Buffer.byteLength(before) > 248 || Buffer.byteLength(after) > 248)) {
    for (let i = 0; i < before.length && before[i] === after[i]; i++) {
      if (before[i] === " ") start = i + 1;
    }
  }
  const removed = head(start && before ? `… ${before.slice(start)}` : before, 248);
  const added = head(start && after ? `… ${after.slice(start)}` : after, 248);
  if (removed === added) return undefined;
  return [removed && `- ${removed}`, added && `+ ${added}`].filter(Boolean).join("\n");
}

/** A turn-wide ceiling in addition to the ACP byte/frame limits. No raw
 * fields survive a callback, even when 1,024 calls remain open together. */
export class AntigravityPreviews {
  private scan = 256 * 1024;
  private remaining = 64 * 1024;
  constructor(private readonly secrets: readonly string[], private readonly prompts: readonly string[]) {}

  private clean(value: unknown, preview: ToolPreview, side: "input" | "output"): string | undefined {
    if (preview.blocked || typeof value !== "string" || !value.length) return undefined;
    // Reject before even trimming. Only admitted scans consume the shared
    // budget; the minimum charge also bounds repeated tiny updates.
    const cost = Math.max(value.length, 128);
    if (value.length > maxField || cost > this.scan) return preview.withhold(side);
    this.scan -= cost;
    if (!value.trim()) return undefined;
    if (denial.test(value) || sensitiveTarget.test(value)) return preview.withhold("input");
    // A standalone code label in output isn't a header. Never exempt a line
    // with a value, or relax the filter on the command or target itself.
    const header = value.split(/\r\n?|\n/u).some((line) => /^\s*[A-Za-z][\w-]*:(?!\/\/)/u.test(line)
      && !(side === "output" && /^\s*(?:else|except|finally|try):\s*$/u.test(line)));
    if (header || privateText.some((pattern) => pattern.test(value))
      || this.prompts.some((text) => text && value.includes(text)) || operatorDelegationText(value) !== value) return preview.withhold(side);
    const safe = redactSubagentArgumentPreview(value, this.secrets);
    return safe === "[REDACTED]" || safe === "[redacted]" ? preview.withhold(side) : safe;
  }

  update(preview: ToolPreview, change: Fields): void {
    // A kind can first arrive on an update. Never reinterpret already
    // collected data after a conflicting kind, in particular `think`.
    if (preview.kind === "tool" && typeof change.kind === "string" && inputKeys.has(change.kind)) preview.kind = change.kind;
    if (change.kind != null && change.kind !== preview.kind) preview.blocked = true;
    const keys = inputKeys.get(preview.kind);
    if (preview.blocked || !keys || this.remaining <= 0) return;
    // ACP rawInput/rawOutput replace independently. A missing or null field
    // is not a request to discard a previous value.
    if (change.rawInput != null) {
      const input = field(change.rawInput, keys);
      if (preview.kind === "fetch" && (typeof input !== "string" || input.length > maxField
        || input.length > this.scan || !/^https?:\/\/[^\s?@#]+$/iu.test(input))) preview.blocked = true;
      preview.input = head(this.clean(input, preview, "input"), 256);
    }
    if (change.rawOutput != null) preview.output = head(this.clean(field(change.rawOutput, outputKeys), preview, "output"), 512);
    if (Array.isArray(change.locations)) {
      const location = record(change.locations[0]);
      const path = head(this.clean(location?.path, preview, "input"), 224);
      const line = location?.line;
      preview.location = path && typeof line === "number" && Number.isSafeInteger(line) && line >= 0 ? `${path}:${line}` : path;
    }
    if (!Array.isArray(change.content)) return;
    preview.content = undefined;
    preview.diffPath = undefined;
    for (const item of change.content.slice(0, 8)) {
      const part = record(item);
      if (part?.type === "content") {
        const block = record(part.content);
        if (block?.type === "text" && visible(block)) {
          preview.content = head(this.clean(block.text, preview, "output"), 512);
        }
      } else if (part?.type === "diff" && preview.kind === "edit") {
        preview.diffPath = head(this.clean(part.path, preview, "input"), 256);
        const before = this.clean(part.oldText, preview, "output");
        const after = this.clean(part.newText, preview, "output");
        if (typeof part.newText === "string" && (part.oldText == null || typeof part.oldText === "string")) {
          preview.content = diffExcerpt(before, after);
        }
      }
      if (preview.content || preview.blocked) break;
    }
  }

  finish(preview: ToolPreview) {
    if (preview.blocked) return undefined;
    const argsSummary = preview.input ?? preview.location ?? preview.diffPath;
    const inputBytes = Buffer.byteLength(argsSummary ?? "");
    if (inputBytes > this.remaining) return undefined;
    let resultPreview = preview.outputBlocked ? undefined : preview.output ?? preview.content;
    if (resultPreview && Buffer.byteLength(resultPreview) > this.remaining - inputBytes) resultPreview = undefined;
    if (!argsSummary && !resultPreview) return undefined;
    this.remaining -= inputBytes + Buffer.byteLength(resultPreview ?? "");
    return { ...(argsSummary ? { argsSummary } : {}), ...(resultPreview ? { resultPreview } : {}) };
  }
}

export class ToolPreview {
  blocked = false;
  outputBlocked = false;
  input: string | undefined;
  output: string | undefined;
  location: string | undefined;
  content: string | undefined;
  diffPath: string | undefined;
  constructor(public kind: string) {}

  // A private target invalidates the entire call. Unsafe output invalidates
  // all result sources (including earlier updates), not a known-safe target.
  withhold(side: "input" | "output"): undefined {
    if (side === "input") this.blocked = true;
    else this.outputBlocked = true;
    return undefined;
  }
}
