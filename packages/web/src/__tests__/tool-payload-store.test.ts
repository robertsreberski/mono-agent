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

  it("deletes only marks from an earlier epoch that are still exactly as scanned", async () => {
    const store = ToolPayloadStore.open(await storePath());
    const [kept, reused, orphan] = ["kept-", "reused-", "orphan-"].map((prefix) => prefix.repeat(2_000));
    store.putMany(new Map([kept!, reused!, orphan!].map((text) => [sha(text), text])), "2026-01-01T00:00:00.000Z");
    const all = [kept!, reused!, orphan!].map(sha);
    const first = store.nextMarkEpoch();
    expect(store.collect({ referenced: [sha(kept!)], unreferenced: [sha(reused!), sha(orphan!)], now: "2026-01-02T00:00:00.000Z", epoch: first }))
      .toEqual({ marked: 2, deleted: 0 });
    const marks = store.scan("", 10).filter((row) => row.markEpoch !== null).map((row) => ({ digest: row.digest, markEpoch: row.markEpoch! }));
    // A mark can never be deleted in the batch (epoch) that made it.
    expect(store.collect({ referenced: [], unreferenced: [], now: "2026-01-02T00:00:00.000Z", epoch: first, delete: marks }).deleted).toBe(0);
    // A writer reuses one marked body before the next batch.
    store.putMany(new Map([[sha(reused!), reused!]]), "2026-01-03T00:00:00.000Z");
    const second = store.nextMarkEpoch();
    expect(second).toBeGreaterThan(first);
    const outcome = store.collect({ referenced: [sha(kept!)], unreferenced: [sha(reused!), sha(orphan!)], now: "2026-01-04T00:00:00.000Z", epoch: second, delete: marks });
    // The reused body lost the scanned mark, so it is re-marked, not deleted.
    expect(outcome).toEqual({ marked: 1, deleted: 1 });
    expect(new Set(store.digests())).toEqual(new Set(all.filter((digest) => digest !== sha(orphan!))));
    expect(store.touch([sha(orphan!), sha(kept!)], "2026-01-05T00:00:00.000Z")).toEqual([sha(orphan!)]);
    store.incrementalVacuum(16);
    store.close();
  });

  it("binds the sealing key fingerprint and reports a different key", async () => {
    const store = ToolPayloadStore.open(await storePath());
    expect(store.bindKeyFingerprint("a".repeat(64), { replace: false })).toBe("matched");
    expect(store.bindKeyFingerprint("a".repeat(64), { replace: false })).toBe("matched");
    expect(store.bindKeyFingerprint("b".repeat(64), { replace: false })).toBe("mismatched");
    expect(store.bindKeyFingerprint("b".repeat(64), { replace: true })).toBe("matched");
    store.close();
  });

  it("maps damaged row metadata to tool_payload_unavailable", async () => {
    const path = await storePath();
    const store = ToolPayloadStore.open(path);
    const text = "z".repeat(10_000);
    store.putMany(new Map([[sha(text), text]]), "2026-01-01T00:00:00.000Z");
    store.close();
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE payloads SET chars = 9007199254740993 WHERE digest = ?").run(sha(text));
    raw.close();
    const reopened = ToolPayloadStore.open(path);
    expect(() => reopened.get(sha(text))).toThrow(expect.objectContaining({ code: "tool_payload_unavailable" }));
    reopened.close();
  });
});
