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
const privateText = [
  /[\p{Cf}\p{Cs}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u,
  /(?:^|\n)\s*(?:\{|\[)|["'][\w-]+["']\s*:/u,
  /prompt|reasoning|thought|<\/?think|handoff|switchStamp|operator-instructions|delegated task|jsonrpc|sessionId|toolCallId|_meta/iu,
  /authorization|cookie|headers?|private key|permission denied|access denied|data:[^\s,]*;base64/iu,
  /(?:^|[\s/'"])(?:\.env\b|\.ssh\b|\.aws\b|\.gemini\b|\.npmrc\b|\.netrc\b|\.git-credentials\b|auth\.json\b|\.?credentials?\b|id_rsa\b)|\.(?:pem|p12|key)\b/iu,
  /\b(?:printenv|env)\b|\$[A-Za-z_{]|(?:^|\s)(?:-H|--header)\s|(?:^|\n)\s*[A-Za-z][\w-]*:(?!\/\/)|:\/\/[^\s]*[?@]/iu,
  /[A-Za-z0-9+=_-]{64,}/u,
];

function head(text: string, bytes: number): string {
  const data = Buffer.from(text);
  return data.length <= bytes ? text : data.subarray(0, bytes - 3).toString("utf8").replace(/�$/u, "") + "…";
}

/** A turn-wide ceiling in addition to the ACP byte/frame limits. No raw
 * fields survive a callback, even when 1,024 calls remain open together. */
export class AntigravityPreviews {
  private scan = 256 * 1024;
  private remaining = 64 * 1024;
  constructor(private readonly secrets: readonly string[], private readonly prompts: readonly string[]) {}

  private clean(value: unknown, bytes: number, preview: ToolPreview): string | undefined {
    if (typeof value !== "string" || !value.trim()) return undefined;
    // Charge small updates a minimum too, bounding repeated scrubber work.
    this.scan -= Math.max(value.length, 128);
    if (value.length > 16_384 || this.scan < 0 || privateText.some((pattern) => pattern.test(value))
      || this.prompts.some((text) => text && value.includes(text)) || operatorDelegationText(value) !== value) {
      preview.blocked = true;
      return undefined;
    }
    const safe = redactSubagentArgumentPreview(value, this.secrets);
    return safe === "[REDACTED]" || safe === "[redacted]" ? undefined : head(safe, bytes);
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
      if (preview.kind === "fetch" && (typeof input !== "string" || !/^https?:\/\/[^\s?@#]+$/iu.test(input))) preview.blocked = true;
      preview.input = this.clean(input, 256, preview);
    }
    if (change.rawOutput != null) preview.output = this.clean(field(change.rawOutput, outputKeys), 512, preview);
    if (Array.isArray(change.locations)) {
      const location = record(change.locations[0]);
      const path = this.clean(location?.path, 224, preview);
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
          preview.content = this.clean(block.text, 512, preview);
        }
      } else if (part?.type === "diff" && preview.kind === "edit") {
        preview.diffPath = this.clean(part.path, 256, preview);
        const before = this.clean(part.oldText, 248, preview);
        const after = this.clean(part.newText, 248, preview);
        if (before || after) preview.content = [before && `- ${before}`, after && `+ ${after}`].filter(Boolean).join("\n");
      }
      if (preview.content || preview.blocked) break;
    }
  }

  finish(preview: ToolPreview) {
    const argsSummary = preview.input ?? preview.location ?? preview.diffPath;
    const resultPreview = preview.output ?? preview.content;
    if (preview.blocked || (!argsSummary && !resultPreview)) return undefined;
    const size = Buffer.byteLength(argsSummary ?? "") + Buffer.byteLength(resultPreview ?? "");
    if (size > this.remaining) return undefined;
    this.remaining -= size;
    return { ...(argsSummary ? { argsSummary } : {}), ...(resultPreview ? { resultPreview } : {}) };
  }
}

export class ToolPreview {
  blocked = false;
  input: string | undefined;
  output: string | undefined;
  location: string | undefined;
  content: string | undefined;
  diffPath: string | undefined;
  constructor(public kind: string) {}
}
