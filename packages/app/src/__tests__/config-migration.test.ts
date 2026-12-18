import { chmod, link, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { migrateSubagents, resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { parseCliArgs } from "../cli/cli-args.js";
import { migrateConfigFile, runConfigMigration } from "../cli/commands/cli-config-migration.js";

vi.mock("@mono-agent/config", async (original) => {
  const config = await original<typeof import("@mono-agent/config")>();
  return { ...config, migrateSubagents: vi.fn(config.migrateSubagents), resolveJsonMonoAgentConfig: vi.fn(config.resolveJsonMonoAgentConfig) };
});
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const parse = (...flags: string[]) => parseCliArgs(["config", "migrate", ...flags]);
const config = { runtime: { model: "openai-codex:gpt-5.5" }, context: { identityPath: "IDENTITY.md" },
  subagents: { definitions: [{ name: "reader", description: "Read.", prompt: "not-for-the-summary" }] } };
const original = `  ${JSON.stringify(config)}\r\n`;
async function fixture(bytes = original) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "migrate-")));
  roots.push(cwd);
  const path = join(cwd, "mono-agent.config.json");
  await writeFile(path, bytes, { mode: 0o600 });
  return { cwd, path };
}

it("selects the dedicated parser only for the exact subcommand and rejects ambiguous options", () => {
  expect(parse("--config", "input.json", "--dry-run", "--json")).toMatchObject({ command: "config", configPath: "input.json", dryRun: true, json: true });
  expect(parseCliArgs(["config"]).positionals).toEqual([]);
  for (const flags of [["--yes", "--check"], ["--dry-run", "--yes"], ["--check", "--dry-run"], ["--config"], ["--force"], ["--yes", "--yes"], ["extra"]]) {
    expect(() => parse(...flags)).toThrow();
  }
});

it("is read-only and redacted in both preview modes and refuses unattended writes", async () => {
  const { cwd, path } = await fixture();
  expect(await migrateConfigFile(parse("--check"), cwd)).toEqual({ version: 1, status: "needed" });
  expect(await migrateConfigFile(parse("--dry-run", "--json"), cwd)).toEqual({ version: 1, status: "needed", summary: { profiles: 1, aliases: [] } });
  expect(await migrateConfigFile(parse("--json"), cwd)).toMatchObject({ status: "refused" });
  expect(await readdir(cwd)).toEqual(["mono-agent.config.json"]);
  expect(await readFile(path, "utf8")).toBe(original);
});

it("exits 1 for a needed check, 0 when current and 2 for a refusal", async () => {
  const { cwd, path } = await fixture();
  const check = () => runConfigMigration(parse("--config", path, "--check"));
  expect(await check()).toBe(1);
  expect(await runConfigMigration(parse("--config", path, "--dry-run"))).toBe(0);
  expect((await migrateConfigFile(parse("--yes"), cwd)).status).toBe("migrated");
  expect(await check()).toBe(0);
  await writeFile(path, "{");
  expect(await check()).toBe(2);
});

it("validates relative paths against the config folder for preview, reconversion and publication", async () => {
  const { cwd, path } = await fixture();
  vi.mocked(migrateSubagents).mockClear();
  vi.mocked(resolveJsonMonoAgentConfig).mockClear();
  expect(await migrateConfigFile(parse("--config", path, "--yes"), process.cwd())).toMatchObject({ status: "migrated" });
  expect(vi.mocked(migrateSubagents).mock.calls.map(([, root]) => root)).toEqual([cwd, cwd]);
  expect(resolveJsonMonoAgentConfig).toHaveBeenCalledWith(expect.objectContaining({ cwd }));
});

it("reports a reserved alias with a repair step before writing", async () => {
  const { cwd, path } = await fixture(JSON.stringify({ ...config, subagents: { models: [{ name: "parent", model: "anthropic:fictional" }] } }));
  expect(await migrateConfigFile(parse("--yes"), cwd)).toMatchObject({ status: "refused", path: "subagents.models[0].name",
    guidance: expect.stringContaining("Rename the reserved alias") });
  expect(await readdir(cwd)).toEqual(["mono-agent.config.json"]);
  expect(JSON.parse(await readFile(path, "utf8")).subagents.models[0].name).toBe("parent");
});

it("archives exact bytes once with private permissions without touching Settings Undo", async () => {
  const { cwd, path } = await fixture();
  await writeFile(`${path}.bak`, "other", { mode: 0o600 });
  const result = await migrateConfigFile(parse("--yes"), cwd);
  expect(result).toMatchObject({ version: 1, status: "migrated", durability: "synced" });
  if (result.status !== "migrated") throw Error("Missing archive");
  const backup = join(cwd, result.backup);
  expect(await readFile(backup, "utf8")).toBe(original);
  expect((await stat(backup)).mode & 0o777).toBe(0o600);
  expect(await readFile(`${path}.bak`, "utf8")).toBe("other");
  expect(await readFile(join(cwd, ".gitignore"), "utf8")).toContain(".mono-agent-migration-*.bak");
  const after = await readFile(path, "utf8");
  expect(JSON.parse(after).subagents.definitions.version).toBe(2);
  const files = await readdir(cwd);
  expect(await migrateConfigFile(parse("--yes"), cwd)).toEqual({ version: 1, status: "unchanged" });
  expect(await readFile(path, "utf8")).toEqual(after);
  expect(await readdir(cwd)).toEqual(files);
});

it("refuses stale approvals rather than applying a fresh transform to other bytes", async () => {
  const { cwd, path } = await fixture();
  const result = await migrateConfigFile(parse(), cwd, async () => { await writeFile(path, original.trim()); return true; });
  expect(result.status).toBe("refused");
  expect(await readFile(path, "utf8")).toBe(original.trim());
});

it.each(["invalid", "duplicate", "link", "symlink", "mode", "folder", "agent"])("does not modify unsafe or ambiguous %s input", async (kind) => {
  const bytes = kind === "invalid" ? "{\"not-for-the-summary\"" : kind === "duplicate" ? '{"x":1,"x":2}'
    : kind === "agent" ? original.replace('"reader"', '"reader","model":"@choices","modelChoices":"@all","defaultModel":"@agent-default"') : original;
  const { cwd, path } = await fixture(bytes);
  let input = path;
  if (kind === "link") await link(path, `${path}.link`);
  if (kind === "symlink") { input = `${path}.link`; await symlink(path, input); }
  if (kind === "mode") await chmod(path, 0o666);
  if (kind === "folder") await chmod(cwd, 0o777);
  const result = await migrateConfigFile(parse("--yes", "--config", input), cwd);
  expect(result.status).toBe("refused");
  if (kind === "agent") expect(result).toMatchObject({ path: "subagents.definitions[0].defaultModel", guidance: expect.stringContaining("parent's current model") });
  expect(JSON.stringify(result)).not.toContain("not-for-the-summary");
  expect(await readFile(path, "utf8")).toBe(bytes);
  expect((await readdir(cwd)).every((file) => file.startsWith("mono-agent.config.json") && !file.endsWith(".bak"))).toBe(true);
});
