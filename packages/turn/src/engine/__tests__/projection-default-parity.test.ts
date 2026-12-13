import { it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, copyFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

it.each([3, 4])("matches frozen harness bytes for default context/checkpoints/v%s imports/repairs and runtime seams", async (version) => {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const scratch = await mkdtemp(join(root, "node_modules", ".p3a-parity-"));
  try {
    const golden = JSON.parse(await readFile(new URL(`./fixtures/projection-golden-v${version}.json`, import.meta.url), "utf8"));
    expect(golden.format).toBe("release-freeze");
    const worker = join(root, ".worklab-tmp/turn-test-fixtures/engine/__tests__/fixtures/projection-parity-worker.mjs");
    const legacy = fileURLToPath(new URL(`./fixtures/legacy-v${version}.jsonl`, import.meta.url));
    const storage = join(scratch, "session");
    await mkdir(`${storage}-import/legacy`, { recursive: true, mode: 0o700 });
    await copyFile(legacy, `${storage}-import/legacy/fixture_fixture-session.jsonl`);
    const capture = JSON.parse(execFileSync(process.execPath, ["--no-warnings", worker,
      join(root, "packages/turn/dist/engine"), join(root, "packages/turn/dist"), storage, legacy], { cwd: root, encoding: "utf8", timeout: 30000, maxBuffer: 4 * 1024 * 1024 }));
    expect(capture.wirePayloads).toHaveLength(2);
    expect(capture.runtime.midRun.requests).toHaveLength(2); // existing split-turn native compaction
    expect(capture.runtime.recovery.recovered).toBe(true);
    // Extend only the expected runtime seam. Binding the additions to the
    // frozen lifecycle ID keeps the real capture (including wire and stored
    // bytes) completely untouched and still compared in full.
    const expected = structuredClone(golden.capture);
    const midRun = expected.runtime.midRun;
    expect(midRun.events).toHaveLength(2);
    const [running, completed] = midRun.events;
    const { operationId } = running;
    expect(running).toMatchObject({ type: "context_compaction", trigger: "proactive", status: "running" });
    expect(completed).toMatchObject({ type: "context_compaction", trigger: "proactive", status: "succeeded", operationId });
    const progress = [
      { sequence: 1, stage: "prepare" },
      { sequence: 2, stage: "summarize", summaryIndex: 1, part: "history", attempt: 1 },
      { sequence: 3, stage: "summarize", summaryIndex: 2, part: "prefix", attempt: 1 },
      { sequence: 4, stage: "validate", summaryIndex: 2 },
    ].map(fact => ({ type: "context_compaction_progress", trigger: "proactive", progress: { operationId, stageStartedAt: running.timestamp, ...fact } }));
    // The fake harness calls the threshold hook and supplies compaction_end;
    // it never enters the native save step. JSON captures only the ID from
    // the in-process observation, not its saving callback.
    midRun.decision = { ...midRun.decision, observation: { operationId } };
    midRun.events = [running, ...progress, completed];

    expect(Object.keys(capture)).toEqual(Object.keys(expected));
    for (const key of Object.keys(expected)) expect(capture[key]!, key).toStrictEqual(expected[key]!);
    expect(capture.bytes).not.toContain('"schemaVersion":3');
  } finally { await rm(scratch, { recursive: true, force: true }); }
}, 60000);
