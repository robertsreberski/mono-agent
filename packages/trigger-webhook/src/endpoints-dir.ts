import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";

import { normalizeOptionalString, readBoolean } from "@mono-agent/contracts";

import type { WebhookEndpointConfig } from "./config.js";
import { assertEndpointIdentity } from "./endpoint-identity.js";
import { normalizePath, WebhookAdapterError, type WebhookInvocationMode } from "./server.js";

// Matches a leading YAML-style frontmatter block (`---` … `---`). Mirrors the
// shape used by trigger-cron's job files; trigger-webhook keeps a self-contained
// parser so it takes on no extra dependency. Frontmatter is flat scalars only.
const FRONTMATTER_PATTERN = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/u;
const MAX_RUN_MS = 86_400_000;

const invalidConfig = (message: string, details?: Record<string, unknown>): WebhookAdapterError =>
  new WebhookAdapterError("invalid_config", message, details);

/**
 * Load every `*.md` webhook endpoint in {@link dir}. A missing directory is not
 * an error (returns `[]`); files are read in sorted filename order for a stable
 * endpoint list. Two files that resolve to the same `name` are a hard error.
 */
export async function loadWebhookEndpointsFromDirectory(
  dir: string,
  defaultMode: WebhookInvocationMode,
): Promise<WebhookEndpointConfig[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return [];
    }
    throw invalidConfig("Unable to read webhook endpoints directory.", { dir, reason: errorToMessage(error) });
  }

  const files = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
    .map((entry) => entry.name)
    .sort();

  const parser = createFolderParser(defaultMode);
  for (const name of files) {
    let content: string;
    try {
      const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await file.stat()).isFile()) throw new Error("Not a regular file.");
        content = await file.readFile("utf8");
      } finally { await file.close(); }
    } catch (error) {
      throw invalidConfig("Unable to read webhook endpoint file.", { file: name, reason: errorToMessage(error) });
    }
    parser.add(name, content);
  }
  return parser.rows;
}

export function parseWebhookEndpointsFromFiles(
  files: readonly { readonly name: string; readonly content: string }[],
  defaultMode: WebhookInvocationMode,
): WebhookEndpointConfig[] {
  return parseWebhookFolderEndpoints(files, defaultMode).map(({ endpoint }) => endpoint);
}

/** Folder endpoints paired with the Markdown file that defines each one. */
export function parseWebhookFolderEndpoints(
  files: readonly { readonly name: string; readonly content: string }[],
  defaultMode: WebhookInvocationMode,
): { readonly file: string; readonly endpoint: WebhookEndpointConfig }[] {
  const parser = createFolderParser(defaultMode);
  for (const { name, content } of files) {
    const label = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?").slice(0, 100);
    try { parser.add(name, content); }
    catch (error) {
      // Frontmatter validation uses field labels, but duplicate diagnostics
      // interpolate authored values. Do not copy their values or details.
      const message = error instanceof WebhookAdapterError ? error.message : "Invalid Webhook Markdown.";
      const reason = message.startsWith("Duplicate ") ? "Duplicates an identity from another Markdown file."
        : message.startsWith("Webhook ") || message.startsWith(`${name} frontmatter `)
          ? message.replaceAll(name, label).slice(0, 220)
          : "Invalid Webhook Markdown metadata.";
      throw invalidConfig(`${label}: ${reason} Edit this file or move it out of the folder.`, { source: "verified-folder" });
    }
  }
  return parser.rows.map((endpoint, index) => ({ file: parser.files[index]!, endpoint }));
}

function createFolderParser(defaultMode: WebhookInvocationMode) {
  const endpoints: WebhookEndpointConfig[] = [];
  const files: string[] = [];
  const seenNames = new Map<string, string>();
  function add(name: string, content: string) {
    const endpoint = parseWebhookEndpointMarkdown(name, content, defaultMode);
    // Every file, as it is parsed, and before the duplicate check below can quote a name.
    // Two files declaring the same oversized name are a duplicate AND an unprintable identity;
    // without this the duplicate check won the race and interpolated the whole name into both
    // its message and its details, so a config error emitted megabytes on a path the
    // single-file case (rejected later, in `mergeEndpoints`) looks like it already covered.
    assertEndpointIdentity(endpoint, "webhook folder");
    const prior = seenNames.get(endpoint.name);
    if (prior !== undefined) {
      throw invalidConfig(`Duplicate webhook endpoint name "${endpoint.name}" defined by ${prior} and ${name}.`, {
        name: endpoint.name,
        file: name,
      });
    }
    seenNames.set(endpoint.name, name);
    endpoints.push(endpoint);
    files.push(name);
  }
  return { rows: endpoints, files, add };
}

/**
 * Parse one webhook endpoint markdown file: frontmatter holds the routing
 * metadata and the markdown body is the `prompt` (pre-instructions). `name`
 * defaults to the filename stem, `mode` to the shared default, and `enabled` to
 * true. Unlike cron jobs, the body may be empty — an endpoint with no prompt
 * just forwards the posted text unchanged.
 */
export function parseWebhookEndpointMarkdown(
  fileName: string,
  content: string,
  defaultMode: WebhookInvocationMode,
): WebhookEndpointConfig {
  const normalized = content.replace(/\r\n?/g, "\n");
  const match = FRONTMATTER_PATTERN.exec(normalized);
  const frontmatter = match === null ? "" : (match[1] ?? "");
  const body = match === null ? normalized : normalized.slice(match[0].length);
  const meta = parseFrontmatter(frontmatter);

  const rawPath = normalizeOptionalString(meta.path);
  if (rawPath === undefined) {
    throw invalidConfig("Webhook endpoint markdown requires a `path` in its frontmatter.", { file: fileName });
  }
  const path = normalizePath(rawPath);
  const name = normalizeOptionalString(meta.name) ?? stripMarkdownExtension(fileName);
  const mode = normalizeMode(meta.mode, fileName) ?? defaultMode;
  const enabled = readBoolean(meta.enabled, `${fileName} frontmatter \`enabled\``, true, invalidConfig);
  const notify = readBoolean(meta.notify, `${fileName} frontmatter \`notify\``, false, invalidConfig);
  const notifyConversationId = normalizeOptionalString(meta.notifyConversationId);
  const model = normalizeOptionalString(meta.model);
  const effort = normalizeOptionalString(meta.effort);
  const maxRunMs = readOptionalMaxRunMs(meta.maxRunMs, fileName);
  const prompt = body.trim().length === 0 ? undefined : body.trim();

  return {
    name,
    path,
    mode,
    enabled,
    ...(notify ? { notify } : {}),
    ...(notifyConversationId === undefined ? {} : { notifyConversationId }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(maxRunMs === undefined ? {} : { maxRunMs }),
    ...(prompt === undefined ? {} : { prompt }),
  };
}

function normalizeMode(value: string | undefined, fileName: string): WebhookInvocationMode | undefined {
  const mode = normalizeOptionalString(value);
  if (mode === undefined) {
    return undefined;
  }
  if (mode !== "sync" && mode !== "async") {
    throw invalidConfig("Webhook endpoint `mode` must be sync or async.", { file: fileName, mode });
  }
  return mode;
}

/**
 * Parse flat `key: value` frontmatter lines, one layer of surrounding quotes
 * stripped. Blank and `#` comment lines are ignored, as are lines without a
 * colon. Null-prototype map so a `__proto__` key is inert data.
 */
function parseFrontmatter(frontmatter: string): Record<string, string | undefined> {
  const meta: Record<string, string | undefined> = Object.create(null);
  for (const rawLine of frontmatter.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const colon = line.indexOf(":");
    if (colon === -1) {
      continue;
    }
    const key = line.slice(0, colon).trim();
    if (key.length === 0) {
      continue;
    }
    meta[key] = stripQuotes(line.slice(colon + 1).trim());
  }
  return meta;
}

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    if ((first === '"' || first === "'") && value[value.length - 1] === first) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function stripMarkdownExtension(fileName: string): string {
  return fileName.replace(/\.md$/iu, "");
}

function readOptionalMaxRunMs(value: string | undefined, fileName: string): number | undefined {
  const normalized = normalizeOptionalString(value);
  if (normalized === undefined) {
    return undefined;
  }
  if (!/^\d+$/u.test(normalized)) {
    throw invalidConfig(`${fileName} frontmatter \`maxRunMs\` must be an integer from 0 to ${String(MAX_RUN_MS)} milliseconds.`, {
      file: fileName,
      value,
    });
  }
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_RUN_MS) {
    throw invalidConfig(`${fileName} frontmatter \`maxRunMs\` must be an integer from 0 to ${String(MAX_RUN_MS)} milliseconds.`, {
      file: fileName,
      value,
    });
  }
  return parsed;
}

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}
