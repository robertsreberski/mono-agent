import { mkdtempSync, rmSync } from "node:fs";
import { chmod, lstat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { applyPaths } from "../service/update/apply-journal.js";
import { APPLY_PROGRESS_SCHEMA, applyRunnerAttempt, createApplyProgressReporter, parseApplyProgress, readApplyProgress } from "../service/update/apply-progress.js";
import type { ApplyProgress } from "../service/update/apply-progress.js";
import { ensurePrivateUpdatesDirectory, updatePaths } from "../service/update/policy.js";

const OPERATION = "op-0123456789abcdef";
const AT = "2030-01-02T12:00:00.000Z";
const LATER = "2030-01-02T12:30:00.000Z";
/** The journal as the reader sees it: one runner attempt, authenticated at AT. */
const JOURNAL = { operationId: OPERATION, phases: [{ name: "submitting" as const, at: AT }, { name: "running" as const, at: AT }] };
const ATTEMPT = { phase: 1, at: AT };
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

async function privateHome() {
  const home = mkdtempSync(join(tmpdir(), "mono-agent-progress-"));
  homes.push(home);
  const paths = updatePaths(home);
  await ensurePrivateUpdatesDirectory(paths);
  return paths;
}

/** A manual clock and timer queue: nothing waits on real time. */
function manualTime() {
  let ms = 0;
  const timers: { at: number; run: () => void; cancelled: boolean }[] = [];
  return {
    clock: () => ms,
    now: () => new Date(Date.parse(AT) + ms),
    setTimer: (run: () => void, delay: number) => {
      const timer = { at: ms + delay, run, cancelled: false };
      timers.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    },
    advance(by: number) {
      ms += by;
      for (const timer of timers.splice(0)) {
        if (timer.cancelled) continue;
        if (timer.at <= ms) timer.run(); else timers.push(timer);
      }
    },
  };
}

describe("update apply progress", () => {
  it("writes an owner-only file the reader accepts only for the same operation and runner attempt", async () => {
    const paths = await privateHome();
    const reporter = createApplyProgressReporter(paths, OPERATION, ATTEMPT);
    reporter.step("inspecting", 0, 3);
    reporter.service("com.mono-agent.atlas-00000001", "waiting-ready");
    await reporter.flush();
    const file = applyPaths(paths).progressPath;
    expect((await lstat(file)).mode & 0o777).toBe(0o600);
    const progress = await readApplyProgress(paths, JOURNAL);
    expect(progress).toMatchObject({ operationId: OPERATION, attempt: ATTEMPT, step: { code: "inspecting", completed: 0, total: 3 },
      services: { "com.mono-agent.atlas-00000001": { step: "waiting-ready" } } });
    expect(await readApplyProgress(paths, { ...JOURNAL, operationId: "op-ffffffffffffffff" })).toBeUndefined();
    // A resumed move keeps its operation id: the earlier attempt's snapshot is not this attempt's progress.
    const resumed = { operationId: OPERATION, phases: [...JOURNAL.phases, { name: "handoff:resumable" as const, at: LATER },
      { name: "handoff:resumed" as const, at: LATER }, { name: "submitting" as const, at: LATER }, { name: "running" as const, at: LATER }] };
    expect(applyRunnerAttempt(resumed)).toEqual({ phase: 5, at: LATER });
    expect(await readApplyProgress(paths, resumed)).toBeUndefined();
    expect(await readApplyProgress(paths, { operationId: OPERATION, phases: [{ name: "submitting", at: AT }] })).toBeUndefined();
    // A file another account could read is never trusted.
    await chmod(file, 0o644);
    expect(await readApplyProgress(paths, JOURNAL)).toBeUndefined();
  });

  it("refuses a malformed file as a whole and drops only unknown codes", async () => {
    const paths = await privateHome();
    const file = applyPaths(paths).progressPath;
    const base = { schema: APPLY_PROGRESS_SCHEMA, operationId: OPERATION, attempt: ATTEMPT, updatedAt: AT };
    const { attempt: _attempt, ...unbound } = base;
    for (const broken of ["not json", JSON.stringify({ ...base, services: [] }), JSON.stringify({ ...base, services: { "../x": { step: "replacing", since: AT } } }),
      JSON.stringify({ ...base, services: {}, step: { code: "inspecting", since: "yesterday" } }),
      JSON.stringify({ ...unbound, services: {} }), JSON.stringify({ ...base, attempt: { phase: -1, at: AT }, services: {} })]) {
      await writeFile(file, broken, { mode: 0o600 });
      expect(await readApplyProgress(paths, JOURNAL)).toBeUndefined();
    }
    const future = { ...base, step: { code: "teleporting", since: AT }, services: { "com.mono-agent.atlas-00000001": { step: "dancing", since: AT } } };
    expect(parseApplyProgress(future)).toEqual({ ...base, services: {} });
    // Bounded: an oversized file is not read.
    await writeFile(file, JSON.stringify({ ...base, services: {}, padding: "x".repeat(70 * 1024) }), { mode: 0o600 });
    expect(await readApplyProgress(paths, JOURNAL)).toBeUndefined();
  });

  it("writes at most twice a second after the first write, milestones included, coalescing to the latest state", async () => {
    const time = manualTime();
    const writes: { at: number; value: ApplyProgress }[] = [];
    const reporter = createApplyProgressReporter(updatePaths("/home/example"), OPERATION, ATTEMPT, {
      now: time.now, clock: time.clock, setTimer: time.setTimer,
      write: async (value) => { writes.push({ at: time.clock(), value }); },
    });
    const settle = async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); };
    const label = (name: string) => `com.mono-agent.${name}-00000001`;
    // The first change is written at once.
    reporter.step("validating", 0, 10);
    await settle();
    expect(writes).toHaveLength(1);
    // Counts, step changes and service milestones in the next 400 ms wait for the next slot.
    for (let index = 1; index <= 5; index += 1) reporter.count(index, 10);
    time.advance(100);
    reporter.step("restarting-agents", 0, 3);
    reporter.service(label("atlas"), "replacing");
    await settle();
    time.advance(100);
    reporter.service(label("atlas"), "waiting-ready");
    await settle();
    time.advance(100);
    reporter.service(label("atlas"), "verifying");
    await settle();
    expect(writes).toHaveLength(1);
    time.advance(200);
    await settle();
    // One write at the slot, carrying the latest state.
    expect(writes).toHaveLength(2);
    expect(writes[1]!.value.step).toMatchObject({ code: "restarting-agents", completed: 0, total: 3 });
    expect(writes[1]!.value.services).toEqual({ [label("atlas")]: { step: "verifying", since: "2030-01-02T12:00:00.300Z" } });
    // A burst of milestones well after the last write: written at once, the rest of the burst at the next slot.
    time.advance(2_000);
    reporter.service(label("atlas"), undefined);
    await settle();
    reporter.service(label("juniper"), "replacing");
    reporter.service(label("juniper"), "waiting-ready");
    reporter.service(label("juniper"), "verifying");
    await settle();
    expect(writes).toHaveLength(3);
    time.advance(500);
    await settle();
    expect(writes).toHaveLength(4);
    expect(writes[3]!.value.services).toMatchObject({ [label("juniper")]: { step: "verifying" } });
    for (let index = 1; index < writes.length; index += 1) {
      expect(writes[index]!.at - writes[index - 1]!.at).toBeGreaterThanOrEqual(500);
    }
  });

  it("teardown never waits for a hung write and drops what is pending", async () => {
    const time = manualTime();
    let started = 0;
    const reporter = createApplyProgressReporter(updatePaths("/home/example"), OPERATION, ATTEMPT, {
      now: time.now, clock: time.clock, setTimer: time.setTimer,
      // The disk never answers.
      write: async () => { started += 1; await new Promise<never>(() => undefined); },
    });
    reporter.step("staging");
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(started).toBe(1);
    reporter.count(1, 2);
    // The runner's shape: its work ends, then teardown in `finally`.
    const runner = (async () => {
      try { return 0; } finally { reporter.close(); }
    })();
    await expect(Promise.race([runner, new Promise((resolve) => { setTimeout(() => { resolve("held"); }, 50); })])).resolves.toBe(0);
    // Nothing pending is written later, and later changes are ignored.
    time.advance(1_000);
    reporter.service("com.mono-agent.atlas-00000001", "replacing");
    time.advance(1_000);
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(started).toBe(1);
  });

  it("never throws into the update, even when every write fails", async () => {
    const reporter = createApplyProgressReporter(updatePaths("/home/example"), OPERATION, ATTEMPT, {
      write: async () => { throw new Error("disk full"); },
    });
    expect(() => {
      reporter.step("restarting-agents", 0, 2);
      reporter.service("com.mono-agent.atlas-00000001", "replacing");
      reporter.runtime("copy", 10, 100);
      reporter.count(1, 2);
      reporter.service("not a label!", "replacing");
    }).not.toThrow();
    await expect(reporter.flush()).resolves.toBeUndefined();
  });

  it("records runtime phases only for known phases and clears a finished service", async () => {
    const writes: ApplyProgress[] = [];
    const reporter = createApplyProgressReporter(updatePaths("/home/example"), OPERATION, ATTEMPT, { write: async (value) => { writes.push(value); }, minIntervalMs: 0 });
    reporter.step("staging", 0, 2);
    reporter.runtime("copy", 40, 200);
    reporter.runtime("unheard-of", 1, 2);
    await reporter.flush();
    expect(writes.at(-1)!.step).toMatchObject({ code: "staging", runtime: { phase: "copy", completed: 40, total: 200 } });
    reporter.service("com.mono-agent.atlas-00000001", "verifying");
    reporter.service("com.mono-agent.atlas-00000001", undefined);
    await reporter.flush();
    expect(writes.at(-1)!.services).toEqual({});
    const text = JSON.stringify(writes);
    expect(text).not.toMatch(/\/home\/example/u);
  });
});
