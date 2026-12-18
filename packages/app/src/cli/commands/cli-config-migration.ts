import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { migrateSubagents, MonoAgentConfigError, resolveJsonMonoAgentConfig, type SubagentMigration } from "@mono-agent/config";
import { readSettingsJson, writeGuardedSettingsJson } from "@mono-agent/contracts";
import type { ParsedCliArgs } from "../cli-args.js";

type MigrationResult = { version: 1 } & (
  | { status: "unchanged" }
  | { status: "needed"; summary?: Pick<SubagentMigration, "aliases" | "profiles"> }
  | { status: "migrated"; backup: string; durability: "synced" | "unconfirmed" }
  | { status: "refused"; path: string; guidance: string }
);
const refused = (path: string, guidance: string): MigrationResult => ({ version: 1, status: "refused", path, guidance });

function repair(error: unknown): MigrationResult {
  if (!(error instanceof MonoAgentConfigError)) return refused("$", "Check the file, permissions, lock and JSON; refresh the preview before retrying.");
  const field = error.details.migrations?.[0]?.path ?? error.details.path;
  const path = typeof field === "string" && /^[a-zA-Z0-9._\[\]-]{1,160}$/u.test(field) ? field : "$";
  if (path.endsWith(".defaultModel") && error.message.includes("parent's current model")) {
    return refused(path, "choose an approved model as the default, or remove the default to follow the parent's current model");
  }
  if (path.endsWith(".name") && error.message.includes("is reserved; rename the alias")) {
    return refused(path, "Rename the reserved alias and its references in v1, then migrate.");
  }
  if (path.endsWith(".antigravityModel") && error.message.includes("pin the intended")) return refused(path, "Pin the intended exact ID in v1, then retry.");
  return refused(path, "Repair the unsupported or conflicting field manually; check model approvals, access and the selected default.");
}

async function confirm(): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try { return await terminal.question("Stop the agent and other config writers. Type migrate to back up and replace the config: ") === "migrate"; }
  finally { terminal.close(); }
}

/** No host bootstrap, credentials, provider probes or instance state. */
export async function migrateConfigFile(args: ParsedCliArgs, invocationDir: string, authorize = confirm): Promise<MigrationResult> {
  const path = resolve(invocationDir, args.configPath ?? "mono-agent.config.json");
  const cwd = dirname(path);
  try {
    const file = await lstat(path);
    const folder = await lstat(cwd);
    if (!file.isFile() || file.nlink !== 1 || file.size > 4 * 1024 * 1024 || !folder.isDirectory() || await realpath(path) !== path
      || [file, folder].some((entry) => (entry.mode & 0o022) !== 0 || process.getuid && entry.uid !== process.getuid())) {
      return refused("$", "Use a regular, unlinked, owner-controlled config and directory (maximum 4 MiB).");
    }
    const source = await readSettingsJson(path);
    const duplicate = source.duplicateKeyPaths[0];
    if (duplicate) return refused(/^[a-zA-Z0-9._\[\]-]{1,160}$/u.test(duplicate) ? duplicate : "$", "Remove the duplicate JSON key first.");
    const preview = migrateSubagents(source.json, cwd);
    if (!preview.needed) return { version: 1, status: "unchanged" };
    if (args.check || args.dryRun) return { version: 1, status: "needed",
      ...(args.dryRun ? { summary: { profiles: preview.profiles, aliases: preview.aliases } } : {}) };
    if (!args.yes && (args.json || !await authorize())) return refused("$", "Confirm in a terminal or use --yes after reviewing --dry-run.");
    let backup: string | undefined;
    try {
      await writeGuardedSettingsJson(path, (json) => migrateSubagents(json, cwd).json, {
        expectedVersion: source.version,
        validate: async (json) => { resolveJsonMonoAgentConfig({ json, cwd }); },
        archivePrevious: (file) => { backup = basename(file); },
      });
    } catch (error) {
      if (backup && JSON.stringify((await readSettingsJson(path)).json) === JSON.stringify(preview.json)) {
        return { version: 1, status: "migrated", backup, durability: "unconfirmed" };
      }
      throw error;
    }
    if (!backup) return refused("$", "Verify the config and backup in the owner terminal before continuing.");
    return { version: 1, status: "migrated", backup, durability: "synced" };
  } catch (error) { return repair(error); }
}

export async function runConfigMigration(args: ParsedCliArgs): Promise<number> {
  const result = await migrateConfigFile(args, process.cwd());
  const message = result.status === "refused" ? `${result.path}: ${result.guidance}`
    : result.status === "migrated" ? `backup: ${result.backup}; durability: ${result.durability}`
    : result.status === "needed" && result.summary ? JSON.stringify(result.summary) : "";
  process.stdout.write(`${args.json ? JSON.stringify(result) : `Config migration ${result.status}. ${message}`.trim()}\n`);
  return result.status === "refused" ? 2 : args.check && result.status === "needed" ? 1 : 0;
}
