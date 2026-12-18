import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createAgentManageTool } from "../../../turn/dist/tools/delegation/agent-manage-tool.js";
import { acquireSqliteLease } from "../durable-state/sqlite-lease.js";
import { writeJsonAtomic } from "../durable-state/private-files.js";
import { createSubagentInstanceRegistry, subagentConversationRoot, subagentInstanceSessionId } from "../subagents/subagent-instances.js";
import { nativeSpec, start } from "./fixtures/native-child.js";

const conversation = "web:fiction";
async function fixture() {
  const root = await mkdtemp(resolve(process.cwd(), ".retirement-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const directory = subagentConversationRoot(root, conversation);
  await mkdir(directory, { mode: 0o700 });
  const file = resolve(directory, "instances.json");
  const archive = resolve(directory, "instances.v1.archive.json");
  const sessionsRoot = resolve(directory, "sessions");
  const rows = ["local", "outside"].map((id) => ({
    id, conversationId: conversation, systemPrompt: "Review", name: "reviewer", sessionsRoot, incarnation: randomUUID(),
    sessionId: subagentInstanceSessionId(conversation, id), status: "idle", turns: 1, createdAt: 1, updatedAt: 1,
    usage: { input: 1, output: 1, costUsd: null, cacheRead: 0, cacheWrite: 0 },
    definition: { name: "reviewer", systemPrompt: "Review", description: "Check the example.",
      ...(id === "outside" ? { antigravity: { mode: "read-only", model: "example" } } : { allowedTools: ["Read"] }) },
  }));
  const bytes = JSON.stringify(rows, null, 3) + "\n";
  await writeFile(file, bytes, { mode: 0o600 });
  const retireSession = vi.fn(async () => undefined);
  const registry = createSubagentInstanceRegistry({ root, retireSession });
  return { root, directory, file, rows, archive, bytes, sessionsRoot, retireSession, registry };
}

it("archives exact bytes before closing native and CLI instances; AgentManage explains the upgrade without executing", async () => {
  const f = await fixture();
  await f.registry.retireLegacy();
  expect(await readFile(f.archive, "utf8")).toBe(f.bytes);
  expect((await stat(f.archive)).mode & 0o777).toBe(0o600);
  expect(f.retireSession.mock.calls).toEqual(f.rows.map((row, i) => [row.sessionId, f.sessionsRoot, i ? "antigravity-cli" : "native"]));
  const instances = await f.registry.open(conversation);
  expect(await instances.list()).toEqual([]);
  expect(await readFile(f.file, "utf8")).not.toContain("systemPrompt");
  const run = vi.fn();
  const manage = createAgentManageTool({ instances, run })!;
  await expect(manage.execute("continue", { id: "local", message: "Review." })).rejects.toThrow("closed on upgrade; start a new instance");
  await expect(manage.execute("inspect", { id: "outside", inspect: true })).rejects.toThrow("closed on upgrade");
  expect(run).not.toHaveBeenCalled();
  expect((await start(instances, nativeSpec("reviewer", "local"))).sessionId).not.toBe(f.rows[0]!.sessionId);
  expect(f.retireSession).toHaveBeenCalledTimes(2);
});

it("preserves every byte and cannot clean up before the envelope commits; retries interrupted cleanup", async () => {
  const f = await fixture();
  const refused = createSubagentInstanceRegistry({ ...f, writeRegistry: async () => { throw new Error("interrupted"); } });
  await expect(refused.retireLegacy()).rejects.toThrow("subagent_owner_unavailable");
  expect(await readFile(f.file, "utf8")).toBe(f.bytes);
  expect(await readFile(f.archive, "utf8")).toBe(f.bytes);
  expect(f.retireSession).not.toHaveBeenCalled();
  f.retireSession.mockRejectedValueOnce(new Error("unavailable"));
  await f.registry.retireLegacy();
  expect(JSON.parse(await readFile(f.file, "utf8")).retiring.instances[0].debt).toBeDefined();
  await f.registry.retireLegacy();
  expect(f.retireSession).toHaveBeenCalledTimes(3);
});

it.each(["wrong path", "duplicate", "bad receipt", "archive collision"])("blocks ambiguous retirement: %s", async (kind) => {
  const f = await fixture();
  if (kind === "wrong path") f.rows[1]!.sessionsRoot = f.root;
  if (kind === "duplicate") f.rows.push(f.rows[0]!);
  if (kind === "bad receipt") Object.assign(f.rows[1]!, { ownerReceipt: { jobId: randomUUID() } });
  if (kind === "archive collision") await writeFile(f.archive, "another snapshot", { mode: 0o600 });
  await writeJsonAtomic(f.file, f.rows);
  const before = await readFile(f.file);
  await expect(f.registry.retireLegacy()).rejects.toThrow("subagent_owner_unavailable");
  expect(await readFile(f.file)).toEqual(before);
  expect(f.retireSession).not.toHaveBeenCalled();
});

it("fences an old foreground command without guessing quiescence from a free turn lease", async () => {
  const f = await fixture();
  const lease = await acquireSqliteLease(resolve(f.directory, "turn-locks", "outside"));
  try {
    await writeJsonAtomic(f.file, [{ ...f.rows[0], status: "running", activeTurn: { kind: "foreground", token: randomUUID(), settlementPending: true } }, f.rows[1]]);
    await f.registry.retireLegacy();
    expect(f.retireSession).not.toHaveBeenCalled();
  } finally { await lease.release(); }
  const instances = await f.registry.open(conversation);
  await expect(instances.get("local")).rejects.toThrow("fenced on upgrade");
  await expect(instances.get("outside")).rejects.toThrow("closed on upgrade");
  await expect(start(instances, nativeSpec("reviewer", "local"))).rejects.toThrow("subagent_owner_unavailable");
  expect(f.retireSession).toHaveBeenCalledTimes(1);
});
