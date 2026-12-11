import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { ToolPayloadStore } from "../tool-payload-store.js";

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function storePath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "mono-tool-payloads-"));
  cleanup.push(root);
  return join(root, "tool-payloads.sqlite");
}

describe("ToolPayloadStore", () => {
  it("creates an owner-private, incrementally vacuumed, gzip-compressed store", async () => {
    const path = await storePath();
    const store = ToolPayloadStore.open(path);
    const text = "synthetic build log line\n".repeat(2_000);
    expect(store.putMany(new Map([[sha(text), text]]), "2026-01-01T00:00:00.000Z")).toBe(1);
    expect(store.putMany(new Map([[sha(text), text]]), "2026-01-01T00:00:00.000Z")).toBe(0);
    expect(store.get(sha(text))).toBe(text);
    expect(store.stats().bodies).toBe(1);
    expect(store.stats().storedBytes).toBeLessThan(text.length / 10);
    store.close();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const raw = new DatabaseSync(path);
    expect(raw.prepare("PRAGMA auto_vacuum").get()).toMatchObject({ auto_vacuum: 2 });
    expect(raw.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 1 });
    raw.close();
  });

  it("raises tool_payload_unavailable for a missing or damaged body", async () => {
    const path = await storePath();
    const store = ToolPayloadStore.open(path);
    const text = "x".repeat(10_000);
    store.putMany(new Map([[sha(text), text]]), "2026-01-01T00:00:00.000Z");
    expect(() => store.get(sha("absent"))).toThrow(expect.objectContaining({ code: "tool_payload_unavailable" }));
    store.close();
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE payloads SET body = ? WHERE digest = ?").run(Buffer.from("not gzip"), sha(text));
    raw.close();
    const reopened = ToolPayloadStore.open(path);
    expect(() => reopened.get(sha(text))).toThrow(expect.objectContaining({ code: "tool_payload_unavailable" }));
    reopened.close();
  });

  it("refuses a body that does not hash to its key", async () => {
    const store = ToolPayloadStore.open(await storePath());
    expect(() => store.putMany(new Map([[sha("a"), "b"]]), "2026-01-01T00:00:00.000Z")).toThrow();
    expect(store.stats().bodies).toBe(0);
    store.close();
  });

  it("refuses a newer schema", async () => {
    const path = await storePath();
    ToolPayloadStore.open(path).close();
    const raw = new DatabaseSync(path);
    raw.exec("PRAGMA user_version = 2");
    raw.close();
    expect(() => ToolPayloadStore.open(path)).toThrow(expect.objectContaining({ code: "unsupported_storage_schema" }));
  });

  it("collects only unreferenced bodies older than the grace cutoff, in batches", async () => {
    const store = ToolPayloadStore.open(await storePath());
    const bodies = Array.from({ length: 7 }, (_, index) => `body-${index}-`.repeat(1_000));
    store.putMany(new Map(bodies.slice(0, 6).map((text) => [sha(text), text])), "2026-01-01T00:00:00.000Z");
    store.putMany(new Map([[sha(bodies[6]!), bodies[6]!]]), "2026-01-03T00:00:00.000Z");
    const kept = new Set([sha(bodies[0]!), sha(bodies[3]!)]);
    let deleted = 0;
    let after: { createdAt: string; digest: string } | undefined;
    for (;;) {
      const batch = store.collectGarbageBatch({
        createdBefore: "2026-01-02T00:00:00.000Z", limit: 2,
        referenced: (digests) => new Set(digests.filter((digest) => kept.has(digest))),
        ...(after === undefined ? {} : { after }),
      });
      deleted += batch.deleted;
      if (batch.next === undefined) break;
      after = batch.next;
    }
    expect(deleted).toBe(4);
    expect(new Set(store.digests())).toEqual(new Set([...kept, sha(bodies[6]!)]));
    store.incrementalVacuum();
    store.close();
  });
});
