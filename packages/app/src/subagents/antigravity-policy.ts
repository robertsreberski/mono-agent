import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { findDuplicateJsonKeyPaths } from "@mono-agent/contracts";

/** Only host-authored messages, never JSON, paths, RPC errors or settings values. */
export class AntigravityRefusal extends Error {}

const READ_ONLY_DENY = ["write_file(*)", "command(*)", "mcp(*)", "execute_url(*)", "download_url(*)", "read_url(*)"];
const MAX_BYTES = 128 * 1024;
const INVALID = "Antigravity CLI needs readable, unambiguous, user-owned settings.json in its service HOME; check the supported settings and permissions.";
const reject = (): never => { throw new AntigravityRefusal(INVALID); };
const record = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : reject();

// Closed list for the qualified CLI. In particular no provider config, proxy,
// custom commands or alternative settings. Unknown keys require requalification.
const SETTINGS = new Set([
  "$schema", "agentMode", "allowNonWorkspaceAccess", "altScreenMode", "artifactReviewPolicy", "clearScrollbackOnResize", "colorScheme",
  "copyOnSelect", "darkColorScheme", "disableSlashCommands", "editor", "editorMode", "enableTelemetry", "enableTerminalSandbox",
  "hideActiveItems", "historySize", "lightColorScheme", "model", "modelProvider", "notifications", "permissions", "pickerGrouping",
  "queuedMessages", "runningLightSpeed", "showFeedbackSurvey", "showThinking", "showTips", "toolPermission", "trustedWorkspaces",
  "usageIndicators", "useG1Credits", "useTerminalCursor", "verbosity", "vimInsertFirst",
]);

function checkSettings(text: string, mode: string | undefined, operatorDeny: readonly string[]): { mcpDenied: boolean } {
  const settings = record(JSON.parse(text));
  if (findDuplicateJsonKeyPaths(text).length || Object.keys(settings).some((key) => !SETTINGS.has(key))) reject();
  for (const [key, value] of Object.entries(settings)) {
    if (key === "permissions") continue;
    if (key === "trustedWorkspaces" || key === "usageIndicators") {
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) reject();
    } else if (key === "historySize") {
      if (!Number.isSafeInteger(value)) reject();
    } else if (["$schema", "agentMode", "altScreenMode", "artifactReviewPolicy", "colorScheme", "darkColorScheme", "editor", "editorMode",
      "lightColorScheme", "model", "modelProvider", "pickerGrouping", "queuedMessages", "runningLightSpeed", "toolPermission", "verbosity"].includes(key)) {
      if (typeof value !== "string") reject();
    } else if (typeof value !== "boolean") reject();
  }
  if (settings.useG1Credits !== undefined && settings.useG1Credits !== false) {
    throw new AntigravityRefusal("Antigravity CLI requires AI credit overages off in its service account settings.");
  }
  if ((settings.allowNonWorkspaceAccess !== undefined && settings.allowNonWorkspaceAccess !== false)
    || (settings.modelProvider !== undefined && settings.modelProvider !== "")
    || (settings.toolPermission !== undefined && settings.toolPermission !== "request-review" && settings.toolPermission !== "strict")) {
    throw new AntigravityRefusal("Antigravity CLI requires account sign-in, non-workspace access off and request-review or stricter tool permissions.");
  }
  const rules = settings.permissions === undefined ? {} : record(settings.permissions);
  for (const [key, list] of Object.entries(rules)) {
    if (!["allow", "ask", "deny"].includes(key) || !Array.isArray(list) || list.some((item) => typeof item !== "string"
      || !/^(?:command|read_file|write_file|read_url|execute_url|download_url|mcp|unsandboxed)\([^\p{Cc}]+\)$/u.test(item))) reject();
  }
  if ((rules.allow as string[] | undefined)?.some((rule) => rule.startsWith("unsandboxed("))) reject();
  const denied = (rules.deny ?? []) as string[];
  const mcpDenied = denied.some((rule) => rule.startsWith("mcp("));
  if (mode === undefined) return { mcpDenied }; // Model discovery cannot issue a prompt.
  const deny = new Set(denied);
  if (mode === "skip-permissions" && (operatorDeny.length > 0 || deny.size > 0 || (rules.ask as string[] | undefined)?.length || settings.toolPermission === "strict")) {
    throw new AntigravityRefusal("Skip permissions cannot guarantee mandatory Antigravity CLI restrictions; select a different profile mode.");
  }
  // ACP honors saved rules (1.5.30+). It does not accept session overrides.
  // Demand exact membership rather than guessing how glob/regex rules compose.
  if (operatorDeny.some((rule) => !deny.has(rule) || rule.startsWith("command(regex:") || rule.trim() !== rule)
    || (mode === "read-only" && READ_ONLY_DENY.some((rule) => !deny.has(rule)))) {
    throw new AntigravityRefusal("Antigravity CLI settings.json permissions.deny must already cover every required operator and read-only deny rule exactly; no settings were changed.");
  }
  return { mcpDenied };
}

export async function antigravityPolicyStamp(home: string | undefined, mode?: string, deny: readonly string[] = []): Promise<string> {
  return (await antigravityPolicy(home, mode, deny)).stamp;
}

/** Derive bridge eligibility from the very same settings bytes as the opaque drift check. */
export async function antigravityPolicy(home: string | undefined, mode?: string, deny: readonly string[] = []) {
  try {
    if (!home || !isAbsolute(home) || await realpath(home) !== resolve(home)) return reject();
    const user = process.getuid?.();
    const dot = join(home, ".gemini");
    const base = join(dot, "antigravity-cli");
    for (const dir of [home, dot, base]) {
      const info = await lstat(dir);
      if (!info.isDirectory() || info.uid !== user || (info.mode & 0o022) !== 0) return reject();
    }
    const path = join(base, "settings.json");
    const expected = await lstat(path, { bigint: true });
    if (!expected.isFile() || Number(expected.uid) !== user || expected.nlink !== 1n || (expected.mode & 0o022n) !== 0n || expected.size > MAX_BYTES) return reject();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.ino !== expected.ino || before.dev !== expected.dev || before.ctimeNs !== expected.ctimeNs) return reject();
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let count = 0;
      while (count <= MAX_BYTES) {
        const { bytesRead } = await file.read(bytes, count, bytes.length - count, count);
        if (!bytesRead) break;
        count += bytesRead;
      }
      const actual = await file.stat({ bigint: true });
      const after = await lstat(path, { bigint: true });
      if (after.dev !== actual.dev || after.ino !== actual.ino || after.ctimeNs !== actual.ctimeNs) return reject();
      if (count !== Number(expected.size) || actual.dev !== expected.dev || actual.ino !== expected.ino || actual.ctimeNs !== expected.ctimeNs
        || actual.mtimeNs !== expected.mtimeNs || await realpath(path) !== path) return reject();
      const source = bytes.subarray(0, count);
      const { mcpDenied } = checkSettings(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source), mode, deny);
      const stamp = createHash("sha256").update(`${actual.dev}:${actual.ino}:${actual.mtimeNs}:${actual.ctimeNs}:`).update(source).digest("hex");
      return { stamp, mcpDenied };
    } finally { await file.close(); }
  } catch (error) {
    if (error instanceof AntigravityRefusal) throw error;
    return reject();
  }
}
