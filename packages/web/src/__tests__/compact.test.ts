import { randomUUID } from "node:crypto";
import { lstat, readdir, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { compactWebState } from "../compact.js";
import type { WebAgentSummary } from "../contracts.js";
import { WebStore } from "../store.js";
import { temporaryRoot } from "./helpers.js";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function stoppedState(): Promise<string> {
  const root = await temporaryRoot("web-compact-");
  cleanup.push(root);
  const stateDir = join(root, "state");
  const store = await WebStore.open({ stateDir });
  store.replaceAgents([{ sourceId: "agent-one", label: "Agent One", status: "online", supportsAttachments: false, models: [], updatedAt: "2026-01-01T00:00:00.000Z" } as unknown as WebAgentSummary]);
  const thread = store.createThread("agent-one");
  const turn = store.beginTurn({ threadId: thread.id, text: "hello", attachmentIds: [] });
  store.completeTurn(turn.turnId, "done");
  store.close();
  return stateDir;
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  for (const name of (await readdir(dir)).sort()) {
    const info = await lstat(join(dir, name));
    entries[name] = `${String(info.mode)}:${String(info.size)}:${String(info.mtimeMs)}`;
  }
  return entries;
}

describe("compactWebState", () => {
  it("removes only its own leftover copies", async () => {
    const stateDir = await stoppedState();
    const leftover = join(stateDir, `state.sqlite.compact-${randomUUID()}`);
    const unrelated = join(stateDir, "state.sqlite.compact-before-upgrade");
    await writeFile(leftover, "abandoned copy", { mode: 0o600 });
    await writeFile(unrelated, "operator backup", { mode: 0o600 });
    const result = await compactWebState({ stateDir });
    expect(result.removedLeftovers).toBe(1);
    await expect(lstat(leftover)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(unrelated)).size).toBe("operator backup".length);
  });

  it("dry run changes nothing on disk, not even a missing layout directory", async () => {
    const stateDir = await stoppedState();
    await rmdir(join(stateDir, "logs"));
    await writeFile(join(stateDir, `state.sqlite.compact-${randomUUID()}`), "abandoned copy", { mode: 0o600 });
    const before = await snapshot(stateDir);
    const result = await compactWebState({ stateDir, dryRun: true });
    expect(result).toMatchObject({ dryRun: true, schemaVersion: 47, removedLeftovers: 0 });
    expect(result.requiredFreeBytes).toBeGreaterThan(result.before.stateBytes);
    expect(await snapshot(stateDir)).toEqual(before);
  });

  it("dry run marks a header schema behind a non-empty WAL, and explains a missing lease", async () => {
    const stateDir = await stoppedState();
    await writeFile(join(stateDir, "state.sqlite-wal"), Buffer.alloc(4_096));
    const result = await compactWebState({ stateDir, dryRun: true });
    expect(result).toMatchObject({ schemaVersion: 47, uncheckpointedWal: true });
    await rm(join(stateDir, "state.sqlite-wal"));
    await rm(join(stateDir, "lease.sqlite"));
    await expect(compactWebState({ stateDir, dryRun: true })).rejects.toMatchObject({
      code: "invalid_state_root",
      message: expect.stringContaining("Start the console once"),
    });
  });
});
