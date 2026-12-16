import { permissionFailureHint } from "../shared/sandbox-diagnostics.js";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { extname } from "node:path";
import {
  DEFAULT_MAX_READ_CHARS,
  DEFAULT_READ_LINES,
  MAX_READ_LINES,
} from "../shared/constants.js";
import { boundedInt, rememberRead, trimLine } from "../shared/dedup.js";
import { normalizeImageForModel } from "../shared/image.js";
import { capChars } from "../shared/output-truncation.js";
import {
  isPathAllowed,
  isPathLexicallyAllowed,
  resolveToolPath,
} from "../shared/path-resolver.js";
import {
  protectedCommandSucceeded,
  protectedFilesystemTargetPlan,
  runProtectedFilesystemCommand,
} from "../shared/protected-filesystem.js";

// Raster image formats a vision model can consume directly. SVG is intentionally
// excluded — it is XML text, so it stays on the line-numbered text path.
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

const PROTECTED_READ_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
// Only the host's streamed attachment bundles. Read's line/output limits
// apply after whole-file decoding, including base64 in the protected worker.
const STREAM_PATH = /[/\\]attachments[/\\](?:\.partial-)?upload-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}[/\\]/iu;
const STREAM_LIMIT = 20 * 1024 * 1024;
const STREAM_HINT = "Error: Attachment exceeds the 20 MiB Read limit. Use an authorized file tool to inspect a bounded range instead.";
const PROTECTED_READ_SOURCE = String.raw`
"use strict";
const { closeSync, fstatSync, openSync, readFileSync, realpathSync } = require("node:fs");
const target = process.argv[1];
const fd = openSync(target, "r");
try {
  const large = fstatSync(fd).size > ${STREAM_LIMIT} && (${STREAM_PATH}.test(target) || ${STREAM_PATH}.test(realpathSync(target)));
  process.stdout.write(large ? "!" : readFileSync(fd).toString("base64"));
} finally { closeSync(fd); }
`;

export async function readToolImpl({ file_path, offset = 0, start_line, limit, max_output_chars, workdir }: { file_path: string; offset?: number; start_line?: number; limit?: number; max_output_chars?: number; workdir?: string }, options: { ctx: import("../shared/tool-context.js").ToolContext; sandboxPolicy?: any; sandboxEngine?: any }): Promise<string | { kind: string; data: string; mimeType: any }> {
  const { sandboxPolicy, sandboxEngine, ctx } = options ?? {};
  const target = resolveToolPath(file_path, workdir, ctx);
  const protectedTarget = protectedFilesystemTargetPlan(target, { sandboxPolicy, ctx });
  const protectedExecution = protectedTarget !== null;
  if (protectedExecution) {
    if (!isPathLexicallyAllowed(target, workdir, { sandboxPolicy, ctx })) {
      return "Error: Protected filesystem read was denied.";
    }
  } else if (!isPathAllowed(target, workdir, { sandboxPolicy, ctx })) {
    return `Error: Path not allowed: ${file_path}`;
  }
  if (!protectedExecution && ctx.localPermissionHelp === undefined && !existsSync(target)) return `Error: File not found: ${file_path}`;
  let source;
  try {
    if (protectedExecution) {
      const protectedResult = await runProtectedFilesystemCommand({
        command: process.execPath,
        args: ["--input-type=commonjs", "--eval", PROTECTED_READ_SOURCE, target],
        cwd: protectedTarget.cwd,
      }, { sandboxPolicy, sandboxEngine, ctx, maxBufferBytes: PROTECTED_READ_MAX_BUFFER_BYTES });
      if (!protectedCommandSucceeded(protectedResult)) {
        return "Error: Protected filesystem read was denied." + permissionFailureHint(ctx, protectedResult?.stderr, true, target);
      }
      if (protectedResult.stdout === "!") return STREAM_HINT;
      source = Buffer.from(protectedResult.stdout, "base64");
    } else {
      const fd = openSync(target, "r");
      try {
        if (fstatSync(fd).size > STREAM_LIMIT && (STREAM_PATH.test(target) || STREAM_PATH.test(realpathSync(target)))) return STREAM_HINT;
        source = readFileSync(fd);
      } finally { closeSync(fd); }
    }
  } catch (error) {
    if (!protectedExecution && (error as NodeJS.ErrnoException).code === "ENOENT") return `Error: File not found: ${file_path}`;
    return "Error: Protected filesystem read was denied." + permissionFailureHint(ctx, error, protectedExecution, target);
  }
  // Image files are returned as an image result so vision models see pixels
  // rather than the raw bytes decoded (and garbled) as utf8 text. The builtin
  // tool wrapper turns this into an image content block; oversize images are
  // capped by the shared tool-result bloat guard.
  const imageMime = IMAGE_MIME_BY_EXT[extname(target).toLowerCase()];
  if (imageMime !== undefined) {
    const image = await normalizeImageForModel(source, imageMime);
    if (image.reason !== undefined) return `Error: Unable to read image ${file_path}: ${image.reason}`;
    return { kind: "image", data: image.data.toString("base64"), mimeType: image.mimeType };
  }
  const content = source.toString("utf8");
  let lines = content.split("\n");
  const total = lines.length;
  const explicitStartLine = Number(start_line);
  const start = Number.isInteger(explicitStartLine) && explicitStartLine > 0
    ? explicitStartLine - 1
    : Math.max(0, Number(offset) || 0);
  const requested = limit == null
    ? DEFAULT_READ_LINES
    : boundedInt(limit, DEFAULT_READ_LINES, { min: 1, max: MAX_READ_LINES });
  const requestedExceeded = limit != null && Number(limit) > MAX_READ_LINES;
  lines = lines.slice(start, start + requested);
  const repeated = rememberRead(target, start, requested);
  const numbered = lines.map((line, i) => `${start + i + 1}\t${trimLine(line)}`).join("\n");
  const nextLine = start + lines.length + 1;
  const notes = [];
  if (requestedExceeded) notes.push(`Requested limit was capped at ${MAX_READ_LINES} lines.`);
  if (nextLine <= total) notes.push(`Next unread line: ${nextLine}. Continue with offset=${nextLine - 1} or start_line=${nextLine}.`);
  if (repeated) notes.push("This exact file range was already read in this process; use a narrower or later range if you need new context.");
  return capChars(`${numbered}${notes.length ? `\n\n${notes.join("\n")}` : ""}`, {
    label: "Read",
    maxChars: Number(max_output_chars) || DEFAULT_MAX_READ_CHARS,
    hint: "Use Read with offset/start_line and limit for the specific range you need.",
    ctx,
  });
}
