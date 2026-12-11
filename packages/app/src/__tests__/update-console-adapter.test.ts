import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { afterEach, describe, expect, it } from "vitest";

import { APPLY_JOURNAL_SCHEMA, writeApplyJournal } from "../service/update/apply-journal.js";
import type { ApplyJournal } from "../service/update/apply-journal.js";
import { UPDATER_LAUNCHD_LABEL } from "../service/update/apply-updater.js";
import { createConsoleHostUpdate, FIXTURE_APPLY_REFUSED, HostUpdateNotReady, toWebHostUpdateStatus } from "../service/update/console-adapter.js";
import { HANDOFF_PLAN_SCHEMA } from "../service/update/handoff-plan.js";
import type { HandoffPlan } from "../service/update/handoff-plan.js";
import { changeUpdatePolicy, compareRunning, readHostUpdateStatus, rolloutFor, runHostUpdateCheck } from "../service/update/host-update.js";
import { managedClonePaths } from "../service/update/managed-clone.js";
import { updatePaths } from "../service/update/policy.js";
import type { HostUpdateEnvironment } from "../service/update/host-update.js";
import type { ReadinessRequest, ReadinessSnapshot } from "../service/update/readiness.js";
import type { HostUpdateReport, HostUpdateStatus, InstallSummary, UpdateServiceEntry } from "../service/update/types.js";
import { createUpdateFixture, fakeMetadata } from "./fixtures/update-check-fixture.js";
import type { FakeMetadataCalls, UpdateFixture } from "./fixtures/update-check-fixture.js";

const fixtures: UpdateFixture[] = [];
function fixture(): UpdateFixture {
  const created = createUpdateFixture();
  fixtures.push(created);
  return created;
}
afterEach(() => {
  for (const created of fixtures.splice(0)) created.cleanup();
});

function npmInstall(f: UpdateFixture): string {
  const packageRoot = join(f.root, "global", "lib", "node_modules", "@mono-agent", "app");
  mkdirSync(join(packageRoot, "dist"), { recursive: true });
  writeFileSync(join(packageRoot, "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version: "0.27.1" })}\n`);
  writeFileSync(join(packageRoot, "dist", "cli.js"), "");
  return packageRoot;
}

const service = (patch: Partial<UpdateServiceEntry>): UpdateServiceEntry => ({
  id: "svc_0000000000000001", kind: "agent", displayName: "atlas", ownership: "owned", ownershipEvidence: "loaded",
  ownershipReason: "controlled by this install's CLI", loaded: true, needsRestart: false,
  runningBuild: { state: "unknown", reason: "build_identity_unavailable" }, ...patch,
});
const running = (commit: string, sourceState: "clean" | "dirty" = "clean", version = "0.27.1") =>
  ({ state: "known", version, commit, sourceState, matchesInstall: null, matchesTarget: null }) as const;
const A = "a".repeat(40);
const B = "b".repeat(40);
const checkout: InstallSummary = {
  sourceKind: "existing-checkout", packageVersion: "0.27.1",
  build: { state: "attested", commit: B, sourceState: "clean", completedAt: "2026-11-28T10:00:00.000Z" },
};

describe("running builds and rollout", () => {
  it("compares by commit and source state, never treating dirty as clean", () => {
    const target = { channel: "nightly" as const, ref: "main", commit: B };
    expect(compareRunning(service({ runningBuild: running(B) }), checkout, target))
      .toMatchObject({ needsRestart: false, runningBuild: { matchesInstall: true, matchesTarget: true } });
    expect(compareRunning(service({ runningBuild: running(A) }), checkout, target))
      .toMatchObject({ needsRestart: true, runningBuild: { matchesInstall: false, matchesTarget: false } });
    expect(compareRunning(service({ runningBuild: running(B, "dirty") }), checkout, target))
      .toMatchObject({ needsRestart: true, runningBuild: { matchesInstall: false, matchesTarget: false } });
    // Managed elsewhere: shown, never marked for restart by this install.
    expect(compareRunning(service({ ownership: "managed-elsewhere", runningBuild: running(A) }), checkout, target).needsRestart).toBe(false);
    // Version-only comparison for npm installs and stable targets.
    const npm: InstallSummary = { sourceKind: "npm-install", packageVersion: "0.28.0", build: { state: "not-applicable" } };
    const stable = { channel: "stable" as const, ref: "v0.28.0", version: "0.28.0" };
    expect(compareRunning(service({ runningBuild: { state: "known", version: "0.27.1", matchesInstall: null, matchesTarget: null } }), npm, stable))
      .toMatchObject({ needsRestart: true, runningBuild: { matchesInstall: false, matchesTarget: false } });
    expect(compareRunning(service({ runningBuild: { state: "known", version: "0.28.0", matchesInstall: null, matchesTarget: null } }), npm, stable))
      .toMatchObject({ needsRestart: false, runningBuild: { matchesInstall: true, matchesTarget: true } });
  });

  it("matches a stable source target only if the release version, commit and clean state agree", () => {
    const stable = { channel: "stable" as const, ref: "v0.28.0", commit: B, version: "0.28.0" };
    expect(compareRunning(service({ runningBuild: running(B) }), checkout, stable).runningBuild).toMatchObject({ matchesTarget: false });
    expect(compareRunning(service({ runningBuild: running(B, "clean", "0.28.0") }), checkout, stable).runningBuild).toMatchObject({ matchesTarget: true });
  });

  it("never matches a source target or build on version-only evidence", () => {
    const versionOnly = { state: "known", version: "0.27.1", matchesInstall: null, matchesTarget: null } as const;
    const nightly = { channel: "nightly" as const, ref: "main", commit: B };
    const stableAtTag = { channel: "stable" as const, ref: "v0.27.1", commit: B, version: "0.27.1" };
    for (const target of [nightly, stableAtTag]) {
      expect(compareRunning(service({ runningBuild: versionOnly }), checkout, target))
        .toMatchObject({ needsRestart: false, runningBuild: { matchesInstall: null, matchesTarget: null } });
    }
    // Same commit without a recorded source state is not enough either; a different commit is a definite mismatch.
    const noState = { state: "known", version: "0.27.1", commit: B, matchesInstall: null, matchesTarget: null } as const;
    expect(compareRunning(service({ runningBuild: noState }), checkout, nightly).runningBuild).toMatchObject({ matchesInstall: null, matchesTarget: null });
    const other = { ...noState, commit: A };
    expect(compareRunning(service({ runningBuild: other }), checkout, nightly)).toMatchObject({
      needsRestart: true, runningBuild: { matchesInstall: false, matchesTarget: false },
    });
    expect(rolloutFor(true, [compareRunning(service({ runningBuild: versionOnly }), checkout, nightly)]).restart.state).toBe("unknown");
  });

  it("distinguishes target not built, restart pending and on target", () => {
    const target = { channel: "nightly" as const, ref: "main", commit: B };
    const stale = compareRunning(service({ runningBuild: running(A) }), checkout, target);
    const current = compareRunning(service({ id: "svc_2", runningBuild: running(B) }), checkout, target);
    const unknown = service({ id: "svc_3" });
    const elsewhere = compareRunning(service({ id: "svc_4", ownership: "managed-elsewhere", runningBuild: running(A) }), checkout, target);
    expect(rolloutFor(false, [stale]).restart.state).toBe("target_not_built");
    expect(rolloutFor(null, [stale]).restart.state).toBe("no_target");
    expect(rolloutFor(true, [stale, current, elsewhere]).restart).toEqual({ state: "restart_pending", ownedRunning: 2, onTarget: 1, needsRestart: 1, unknown: 0 });
    expect(rolloutFor(true, [current, unknown]).restart).toMatchObject({ state: "unknown", unknown: 1 });
    expect(rolloutFor(true, [current, elsewhere]).restart).toMatchObject({ state: "on_target", ownedRunning: 1, onTarget: 1 });
  });
});

describe("console host-update adapter", () => {
  function timers() {
    const scheduled: { readonly ms: number; readonly run: () => void }[] = [];
    return { scheduled, setTimer: (run: () => void, ms: number) => { scheduled.push({ ms, run }); return { cancel: () => undefined }; } };
  }
  function deferred() {
    const queue: (() => void)[] = [];
    return { queue, defer: (callback: () => void) => { queue.push(callback); }, flush: () => { for (const run of queue.splice(0)) run(); } };
  }
  /** Spy on every git spawn and every launchctl print the adapter's environment makes. */
  function spied(env: HostUpdateEnvironment) {
    const spawns: string[] = [];
    return {
      spawns,
      env: {
        ...env,
        platform: "darwin" as const,
        git: async (args: readonly string[], options: Parameters<NonNullable<HostUpdateEnvironment["git"]>>[1]) => {
          spawns.push(`git ${args[0] ?? ""}`);
          return await env.git!(args, options);
        },
        launchctl: async (args: readonly string[]) => {
          spawns.push(`launchctl ${args[0] ?? ""}`);
          return { code: 113, stdout: "", stderr: "" };
        },
        inventory: { listDirectory: async () => ["com.mono-agent-web.plist"], webRecord: async () => undefined, traceSources: async () => [] },
      },
    };
  }
  const ready = (env: HostUpdateEnvironment) => async () => ({ kind: "ready" as const, env });
  /** Create, start, and wait until the background initialization answered. */
  async function started(options: Parameters<typeof createConsoleHostUpdate>[0]) {
    const adapter = createConsoleHostUpdate(options);
    adapter.start();
    await expect.poll(async () => { try { await adapter.status(); return true; } catch { return false; } }).toBe(true);
    return adapter;
  }

  it("reports an unrecorded or unverified controller as unsupported and never schedules", async () => {
    for (const reason of ["controller_unrecorded", "controller_unverified"] as const) {
      const clock = timers();
      const adapter = await started({
        environment: async () => ({ kind: "unsupported", reason }), consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer,
      });
      adapter.start();
      expect(await adapter.status()).toEqual({ state: "unsupported", reason });
      expect(await adapter.check()).toEqual({ update: { state: "unsupported", reason }, checkError: null });
      expect(clock.scheduled).toEqual([]);
    }
  });

  it("under the fixture account home, exposes the view for the npm-handoff consoles only and stays not_managed otherwise", async () => {
    const f = fixture();
    const npmRoot = npmInstall(f);
    const enroll = (channel: "nightly" | "stable") => {
      f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: npmRoot, checkoutPath: undefined, channel, trustedUpstreams: [f.upstream] });
    };
    // The npm console the npm CLI started (the npm-handoff scenarios): the view and the first-move offer exist.
    enroll("nightly");
    const clock = timers();
    const npm = await started({ fixture: true, environment: ready(f.env({ packageRoot: npmRoot })), consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer });
    expect(await npm.status()).toMatchObject({ state: "ready", status: { install: { sourceKind: "npm-install" }, channel: "nightly" } });
    // Only the scenario's explicit check contacts the fixture upstream: a scheduled one would start
    // the paced check's minimum interval and hide the candidate pushed after it.
    expect(clock.scheduled).toEqual([]);
    npm.stop();
    // Any other fixture console never gets a view (its check would fetch into the checkout), and never schedules one.
    for (const [packageRoot, channel] of [[f.packageRoot, "nightly"], [npmRoot, "stable"]] as const) {
      enroll(channel);
      const other = timers();
      const adapter = await started({ fixture: true, environment: ready(f.env({ packageRoot })), consoleProcess: { pid: 1, build: undefined }, setTimer: other.setTimer });
      expect(await adapter.status()).toEqual({ state: "unsupported", reason: "not_managed" });
      expect(await adapter.check()).toEqual({ update: { state: "unsupported", reason: "not_managed" }, checkError: null });
      expect(other.scheduled).toEqual([]);
    }
    // The managed clone's console that replaces the npm one starts before the commit binds the policy
    // (still npm here): recognized by its proven fixed-path layout, so progress and status stay readable.
    const cloned = createUpdateFixture({ managedClone: true });
    fixtures.push(cloned);
    const cloneNpmRoot = npmInstall(cloned);
    cloned.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: cloneNpmRoot, checkoutPath: undefined, channel: "nightly", trustedUpstreams: [cloned.upstream] });
    const cloneClock = timers();
    const clone = await started({ fixture: true, environment: ready(cloned.env()), consoleProcess: { pid: 1, build: undefined }, setTimer: cloneClock.setTimer });
    expect(await clone.status()).toMatchObject({ state: "ready" });
    expect(cloneClock.scheduled).toEqual([]);
    clone.stop();
    // Outside the fixture nothing changes: the same checkout console has its view and schedules its first check.
    const plainClock = timers();
    const plain = await started({ environment: ready(f.env()), consoleProcess: { pid: 1, build: undefined }, setTimer: plainClock.setTimer });
    expect(await plain.status()).toMatchObject({ state: "ready" });
    await expect.poll(() => plainClock.scheduled.length).toBe(1);
    plain.stop();
  });

  it("under the fixture account home, the console only starts or resumes a move: an ordinary update is refused before preflight", async () => {
    const engine = () => {
      const calls: string[] = [];
      const spy = (name: string) => async () => { calls.push(name); throw new Error(`${name} reached`); };
      return { calls, seams: { read: spy("read"), preflight: spy("preflight"), reconcile: spy("reconcile"), preflightMove: spy("preflightMove") } as never };
    };
    // The managed clone's console after the move: a cached ordinary target is never applied under the fixture.
    const cloned = createUpdateFixture({ managedClone: true });
    fixtures.push(cloned);
    const clone = engine();
    const adapter = await started({ fixture: true, environment: ready(cloned.env({ platform: "darwin" })), consoleProcess: { pid: 1, build: undefined }, setTimer: timers().setTimer, applyEngine: clone.seams });
    expect(await adapter.status()).toMatchObject({ state: "ready" });
    const ordinary = { confirmed: true, selection: { all: true }, expectedTarget: { channel: "nightly", commit: B, checkedAt: "2030-01-01T00:00:00.000Z" } } as const;
    expect(await adapter.apply!(ordinary)).toEqual(FIXTURE_APPLY_REFUSED);
    expect(clone.calls).toEqual([]);
    // A resume is passed on to the console apply engine (which decides it).
    await adapter.apply!({ confirmed: true, selection: { all: true }, resume: { operationId: "op-0123456789abcdef", commit: B, revision: "r#1" } }).catch(() => undefined);
    expect(clone.calls.length).toBeGreaterThan(0);
    adapter.stop();
    // The npm console's first move is passed on too.
    const f = fixture();
    const npmRoot = npmInstall(f);
    f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: npmRoot, checkoutPath: undefined, channel: "nightly", trustedUpstreams: [f.upstream], allowConsoleApply: true });
    const npm = engine();
    const first = await started({ fixture: true, environment: ready(f.env({ packageRoot: npmRoot, platform: "darwin" })), consoleProcess: { pid: 1, build: undefined }, setTimer: timers().setTimer, applyEngine: npm.seams });
    await first.apply!(ordinary).catch(() => undefined);
    expect(npm.calls.length).toBeGreaterThan(0);
    first.stop();
  });

  it("serves cold and expired reads from memory with zero spawns in the request path", async () => {
    const f = fixture();
    const spy = spied(f.env({ packageRoot: npmInstall(f) }));
    let now = 0;
    const queue = deferred();
    const adapter = await started({
      environment: ready(spy.env), consoleProcess: { pid: 1, build: undefined }, clock: () => now, statusTtlMs: 1_000, defer: queue.defer,
    });
    // Built at adapter start.
    const atStart = spy.spawns.length;
    expect(atStart).toBeGreaterThan(0);
    expect(await adapter.status()).toMatchObject({ state: "ready", status: { staleReason: "never_checked" } });
    expect(spy.spawns.length).toBe(atStart);
    // Expired: still answered from memory; one coalesced refresh is queued out of the request path.
    now = 5_000;
    await Promise.all([adapter.status(), adapter.status(), adapter.status()]);
    expect(spy.spawns.length).toBe(atStart);
    expect(queue.queue).toHaveLength(1);
    queue.flush();
    await expect.poll(() => spy.spawns.length).toBeGreaterThan(atStart);
    adapter.stop();
  });

  it("never lets an older refresh replace a newer check result", async () => {
    const f = fixture();
    const env = f.env({ packageRoot: npmInstall(f) });
    const real = await readHostUpdateStatus(env);
    const withState = (staleReason: "never_checked" | null) => ({ ...real, status: { ...real.status, staleReason } });
    const reads: ((value: ReturnType<typeof withState>) => void)[] = [];
    let now = 0;
    const queue = deferred();
    const adapter = await started({
      environment: ready(env), consoleProcess: { pid: 1, build: undefined }, clock: () => now, statusTtlMs: 1_000, defer: queue.defer,
      engine: {
        read: async () => reads.length === 0 ? (reads.push(() => undefined), withState("never_checked"))
          : await new Promise((resolve) => { reads.push(resolve as never); }),
        check: async () => ({ report: withState(null), error: null, errorDetail: null }),
      },
    });
    now = 5_000;
    await adapter.status();
    queue.flush();
    await expect.poll(() => reads.length).toBe(2);
    // The check starts after the (still pending) refresh and finishes first.
    const checked = await adapter.check();
    expect(checked.update).toMatchObject({ status: { staleReason: null } });
    // The older refresh resolves late with older data: it must not replace the check's result.
    reads[1]!(withState("never_checked"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await adapter.status()).toMatchObject({ status: { staleReason: null } });
    adapter.stop();
  });

  it("single-flights manual and scheduled checks and reports in-flight state", async () => {
    const f = fixture();
    const calls: FakeMetadataCalls = { latest: 0, notes: 0 };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const env = f.env({ packageRoot: npmInstall(f), metadata: fakeMetadata({ latest: async () => { await gate; return "0.28.0"; }, notes: "n", calls }) });
    const clock = timers();
    const adapter = await started({ environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer, random: () => 0.5 });
    const first = adapter.check();
    const second = adapter.check();
    expect(adapter.checking()).toBe(true);
    release();
    const [one, two] = await Promise.all([first, second]);
    expect(calls.latest).toBe(1);
    expect(one).toEqual(two);
    expect(adapter.checking()).toBe(false);
    expect(one.update).toMatchObject({ state: "ready", status: { availability: { state: "available" }, target: { version: "0.28.0" } } });
    expect(JSON.stringify(one)).not.toContain(f.root);
  });

  it("schedules a check shortly after start and every 6 hours with jitter, gated by autoCheck", async () => {
    const f = fixture();
    const calls: FakeMetadataCalls = { latest: 0, notes: 0 };
    const env = f.env({ packageRoot: npmInstall(f), metadata: fakeMetadata({ latest: "0.28.0", notes: "n", calls }) });
    const clock = timers();
    const adapter = await started({ environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer, random: () => 1 });
    expect(await adapter.status()).toMatchObject({ state: "ready", status: { staleReason: "never_checked" } });
    expect(calls.latest).toBe(0);
    adapter.start();
    adapter.start();
    // About 2 minutes after start (±30 s), then every 6 hours ±30 minutes.
    expect(clock.scheduled.map((entry) => entry.ms)).toEqual([2 * 60_000 + 30_000]);
    clock.scheduled[0]!.run();
    await expect.poll(() => clock.scheduled.length).toBe(2);
    expect(calls.latest).toBe(1);
    expect(clock.scheduled[1]!.ms).toBe(6 * 60 * 60_000 + 30 * 60_000);

    await changeUpdatePolicy(env, { autoCheck: false });
    const policy = JSON.parse(readFileSync(join(f.home, ".mono-agent", "updates", "policy.json"), "utf8")) as { autoCheck?: boolean };
    expect(policy.autoCheck).toBe(false);
    clock.scheduled[1]!.run();
    await expect.poll(() => clock.scheduled.length).toBe(3);
    expect(calls.latest).toBe(1);
    expect((await adapter.check()).update).toMatchObject({ state: "ready", status: { autoCheck: false } });
    expect(calls.latest).toBe(2);
    adapter.stop();
  });

  it("a tick awaiting its gate never starts a check after stop, and stop aborts a running check", async () => {
    const f = fixture();
    const calls: FakeMetadataCalls = { latest: 0, notes: 0 };
    let fetchStarted!: () => void;
    const fetching = new Promise<void>((resolve) => { fetchStarted = resolve; });
    const env = f.env({
      packageRoot: npmInstall(f),
      metadata: fakeMetadata({
        latest: async () => { fetchStarted(); await new Promise((resolve) => setTimeout(resolve, 200)); return "0.28.0"; },
        calls,
      }),
    });
    const clock = timers();
    const adapter = await started({ environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer });
    adapter.start();
    clock.scheduled[0]!.run();
    adapter.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls.latest).toBe(0);
    expect(clock.scheduled).toHaveLength(1);

    const second = await started({ environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer });
    const running = second.check();
    await fetching;
    second.stop();
    await expect(running).rejects.toThrow();
    // Nothing was published to the cache after stop.
    expect((await readHostUpdateStatus(env)).status.staleReason).toBe("never_checked");
  });

  it("a failing scheduled check only marks the cached result stale", async () => {
    const f = fixture();
    const packageRoot = npmInstall(f);
    let latest: unknown = "0.28.0";
    const env = f.env({ packageRoot, metadata: fakeMetadata({ latest: async () => { if (latest === undefined) throw new Error("offline"); return latest; }, notes: "n" }) });
    const clock = timers();
    const adapter = await started({ environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer });
    await adapter.check();
    latest = undefined;
    adapter.start();
    clock.scheduled[0]!.run();
    await expect.poll(() => clock.scheduled.length).toBe(2);
    expect(await adapter.status()).toMatchObject({
      state: "ready",
      status: { stale: true, staleReason: "check_failed", target: { version: "0.28.0" }, error: { code: "registry_failed", message: "The npm registry could not be read." } },
    });
  });

  it("answers not-ready until the background start finishes and retries a failed first attempt", async () => {
    const f = fixture();
    const env = f.env({ packageRoot: npmInstall(f) });
    const clock = timers();
    let resolveFirst!: (value: { kind: "retry" }) => void;
    const attempts: number[] = [];
    const adapter = createConsoleHostUpdate({
      consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer, retryDelaysMs: [1_000, 5_000],
      environment: async () => {
        attempts.push(attempts.length);
        if (attempts.length === 1) return await new Promise((resolve) => { resolveFirst = resolve; });
        if (attempts.length === 2) throw new Error("launchctl timed out");
        return { kind: "ready", env };
      },
    });
    // Construction did no I/O; nothing runs before start().
    expect(attempts).toEqual([]);
    adapter.start();
    await expect(adapter.status()).rejects.toBeInstanceOf(HostUpdateNotReady);
    await expect(adapter.check()).rejects.toBeInstanceOf(HostUpdateNotReady);
    resolveFirst({ kind: "retry" });
    await expect.poll(() => clock.scheduled.length).toBe(1);
    expect(clock.scheduled[0]!.ms).toBe(1_000);
    clock.scheduled[0]!.run();
    await expect.poll(() => clock.scheduled.length).toBe(2);
    expect(clock.scheduled[1]!.ms).toBe(5_000);
    clock.scheduled[1]!.run();
    await expect.poll(async () => { try { return (await adapter.status()).state; } catch { return "loading"; } }).toBe("ready");
    expect(attempts).toHaveLength(3);
    // The check schedule starts only after the first snapshot.
    expect(clock.scheduled).toHaveLength(3);
    adapter.stop();
  });

  it("keeps a definite mismatch unsupported without retrying", async () => {
    const clock = timers();
    let calls = 0;
    const adapter = createConsoleHostUpdate({
      consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer,
      environment: async () => { calls += 1; return { kind: "unsupported", reason: "controller_unverified" }; },
    });
    adapter.start();
    await expect.poll(async () => { try { return (await adapter.status()).state; } catch { return "loading"; } }).toBe("unsupported");
    expect(calls).toBe(1);
    expect(clock.scheduled).toEqual([]);
  });

  it("gives a manual check its own run instead of joining a scheduled run that skips", async () => {
    const f = fixture();
    const env = f.env({ packageRoot: npmInstall(f) });
    let releaseScheduled!: () => void;
    const scheduledGate = new Promise<void>((resolve) => { releaseScheduled = resolve; });
    const triggers: string[] = [];
    const real = await readHostUpdateStatus(env);
    const clock = timers();
    const adapter = await started({
      environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer,
      engine: {
        read: async () => real,
        check: async (_env, options) => {
          triggers.push(options?.trigger ?? "manual");
          if (options?.trigger === "scheduled") {
            await scheduledGate;
            return { report: real, error: null, errorDetail: null, skipped: "auto_check_disabled" as const };
          }
          return { report: real, error: { code: "fetch_failed", message: "m", at: "2026-11-28T10:00:00.000Z" }, errorDetail: null };
        },
      },
    });
    clock.scheduled[0]!.run();
    await expect.poll(() => triggers).toEqual(["scheduled"]);
    expect(adapter.checking()).toBe(true);
    // The manual caller gets a manual run (here its own failure), never the scheduled run's skip.
    const manual = await adapter.check();
    expect(triggers).toEqual(["scheduled", "manual"]);
    expect(manual.checkError?.code).toBe("fetch_failed");
    releaseScheduled();
    adapter.stop();
  });

  it("never lets an earlier check's late report replace a later check's snapshot", async () => {
    const f = fixture();
    const env = f.env({ packageRoot: npmInstall(f) });
    const real = await readHostUpdateStatus(env);
    const report = (channel: "stable" | "nightly") => ({ ...real, status: { ...real.status, channel } });
    let releaseScheduled!: () => void;
    const scheduledGate = new Promise<void>((resolve) => { releaseScheduled = resolve; });
    const clock = timers();
    const adapter = await started({
      environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer,
      engine: {
        read: async () => report("stable"),
        check: async (_env, options) => {
          if (options?.trigger === "scheduled") {
            // Stalls after its own work, then reports the old channel.
            await scheduledGate;
            return { report: report("nightly"), error: null, errorDetail: null };
          }
          return { report: report("stable"), error: null, errorDetail: null };
        },
      },
    });
    clock.scheduled[0]!.run();
    await expect.poll(() => adapter.checking()).toBe(true);
    const manual = await adapter.check();
    expect(manual.update).toMatchObject({ status: { channel: "stable" } });
    releaseScheduled();
    await expect.poll(() => adapter.checking()).toBe(false);
    expect(await adapter.status()).toMatchObject({ status: { channel: "stable" } });
    adapter.stop();
  });

  it("reports the committed managed clone once progress sees the move end, though its first snapshot predates the commit", async () => {
    // The move's replacement console: the managed clone, started while the policy still names the npm install.
    const cloned = createUpdateFixture({ managedClone: true });
    fixtures.push(cloned);
    const npmRoot = npmInstall(cloned);
    cloned.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: npmRoot, checkoutPath: undefined, channel: "nightly", trustedUpstreams: [cloned.upstream] });
    const env = cloned.env();
    let now = 0;
    const queue = deferred();
    const readiness: string[] = [];
    const adapter = await started({
      environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: timers().setTimer, clock: () => now, defer: queue.defer,
      engine: {
        read: async (target, options) => {
          readiness.push(options?.readiness?.reuse === undefined ? "assess" : "reuse");
          return await readHostUpdateStatus(target, options);
        },
        check: runHostUpdateCheck,
      },
    });
    const before = await adapter.status();
    expect(before).toMatchObject({ state: "ready" });
    expect(before.state === "ready" && before.status.install.sourceKind).not.toBe("updater-managed-clone");
    // The move commits: the policy is bound to the clone first, then the journal ends.
    cloned.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "updater-managed-clone", packageRoot: cloned.packageRoot, checkoutPath: cloned.checkout, channel: "nightly", trustedUpstreams: [cloned.upstream] });
    const at = "2030-01-02T12:00:00.000Z";
    const clone = managedClonePaths(cloned.home);
    const plan: HandoffPlan = {
      schema: HANDOFF_PLAN_SCHEMA, operationId: "op-0123456789abcdef",
      npm: { packageRoot: npmRoot, cliPath: join(npmRoot, "dist", "cli.js"), version: "0.27.1" },
      clone: { repo: clone.repo, packageRoot: clone.packageRoot, cliPath: clone.cliPath },
      pins: { endpoint: cloned.upstream, installedVersion: "0.27.1", tagObject: "c".repeat(40), tagCommit: A, mainCommit: B },
      tools: { node: realpathSync(process.execPath), git: realpathSync("/usr/bin/git") },
      cohort: [{ id: "svc_web", kind: "web-console", label: "com.mono-agent-web", helperSourceGuard: null }], managedElsewhere: [], notRunning: [],
    };
    const journal: ApplyJournal = {
      schema: APPLY_JOURNAL_SCHEMA, operationId: plan.operationId, checkoutPath: clone.repo, target: { channel: "nightly", commit: B },
      handoff: { plan, progress: { stage: "transferring", attempt: 1, reservation: { source: "1:1", repo: "1:2", gitDir: "1:3" },
        build: { pnpm: ["/opt/example/pnpm"], pnpmVersion: "11.18.0", targetVersion: "0.28.0" } } },
      state: "terminal", createdAt: at, updatedAt: at,
      phases: [{ name: "submitting", at }, { name: "running", at }],
      services: [{ id: "web", kind: "web", label: "com.mono-agent-web", state: "new", updatedAt: at, wasRunning: true }],
      updater: { label: UPDATER_LAUNCHD_LABEL }, outcome: { result: "succeeded", at },
    };
    await writeApplyJournal(updatePaths(cloned.home), journal);
    // Within the snapshot's TTL, so nothing else would refresh it.
    now = 1;
    expect(await adapter.operation!()).toMatchObject({ operationId: plan.operationId, kind: "move", result: "succeeded" });
    // The next status read (even before the queued refresh runs) reports the committed clone,
    // with readiness assessed again (the ended operation changed what it would find).
    expect(await adapter.status()).toMatchObject({ state: "ready", status: { install: { sourceKind: "updater-managed-clone" } } });
    expect(readiness).toEqual(["assess", "assess"]);
    // Seeing the same ended journal again costs nothing more.
    const queued = queue.queue.length;
    await adapter.operation!();
    expect(queue.queue.length).toBe(queued);
    adapter.stop();
  });

  it("projects typed readiness reasons (remedy, services by id and display name), the candidate's unverified list and the build tool, nothing else", async () => {
    const extra = { leaked: "/home/example/secret", label: "com.mono-agent.orbit-0123abcd" };
    const base = {
      schema: "mono-agent.host-update-status.v1", generatedAt: "2026-11-28T10:00:00.000Z", channel: "nightly", channelSource: "default", enrollment: "default",
      install: { sourceKind: "npm-install", packageVersion: "0.27.1", build: { state: "not-applicable" } },
      target: { channel: "nightly", ref: "main", commit: A }, relation: "unknown", availability: null, changes: null,
      rollout: { targetBuilt: null, restart: { state: "no_target", ownedRunning: 0, onTarget: 0, needsRestart: 0, unknown: 0 } },
      inventory: "launchd", services: [], lastCheckedAt: null, lastAttemptAt: null, stale: false, staleReason: null, error: null,
      autoCheck: true, allowConsoleApply: true,
    };
    const status = {
      ...base,
      apply: {
        available: false, mode: "first-move", ...extra,
        unverified: ["The target's history against the installed release (verified when the move starts)."],
        buildTool: { source: "install", version: "11.18.0", ...extra }, readinessCheckedAt: "2026-11-28T09:59:00.000Z",
        reasons: [{
          code: "inventory_incomplete", message: "The host could not verify the full service roster.", remedy: "Adopt or stop it.", ...extra,
          services: [{ id: "svc_0000000000000009", displayName: "orbit", reason: "orphaned controller", ...extra }],
        }, { code: "check_required", message: "Check now." }],
      },
    } as unknown as HostUpdateStatus;
    const mapped = toWebHostUpdateStatus(status);
    expect(mapped.apply).toEqual({
      available: false, mode: "first-move",
      unverified: ["The target's history against the installed release (verified when the move starts)."],
      buildTool: { source: "install", version: "11.18.0" }, readinessCheckedAt: "2026-11-28T09:59:00.000Z",
      reasons: [
        { code: "inventory_incomplete", message: "The host could not verify the full service roster.", remedy: "Adopt or stop it.",
          services: [{ id: "svc_0000000000000009", displayName: "orbit", reason: "orphaned controller" }] },
        { code: "check_required", message: "Check now." },
      ],
    });
    expect(JSON.stringify(mapped)).not.toMatch(/leaked|com\.mono-agent|\/home\/example/u);
  });

  /**
   * A fake engine honoring the readiness request like the host: an assessment
   * (optionally held at `gate` until released), the reused snapshot when its
   * key matches `key`, else a rejection that withholds the offer.
   */
  function readinessEngine(real: HostUpdateReport) {
    const state = { key: "target-a", assessments: 0, answered: 0, gate: undefined as Promise<void> | undefined, requests: [] as string[] };
    const answer = async (kind: string, request: ReadinessRequest | undefined): Promise<HostUpdateReport> => {
      const reused = request?.reuse;
      const pending = request?.pending === true || (reused !== undefined && reused.key !== state.key);
      state.requests.push(`${kind}:${request?.pending === true ? "pending" : reused === undefined ? "assess" : pending ? "rejected" : "reuse"}`);
      let snapshot: ReadinessSnapshot | undefined;
      // What the read saw is fixed now; a gate holds it (any kind of read) before it answers.
      const n = !pending && reused === undefined ? state.assessments += 1 : 0;
      const key = state.key;
      const gate = state.gate;
      state.gate = undefined;
      if (gate !== undefined) await gate;
      if (!pending) {
        snapshot = reused ?? { mode: "first-move", key, checkedAt: `2030-01-02T12:00:${String(n).padStart(2, "0")}.000Z`, assessment: { blockers: [] } };
      }
      request?.observe?.(snapshot, pending);
      state.answered += 1;
      return { ...real, status: { ...real.status, apply: pending
        ? { available: false, reasons: [{ code: "readiness_pending", message: "checking" }], mode: "first-move" }
        : { ...real.status.apply, readinessCheckedAt: snapshot!.checkedAt } } };
    };
    return {
      state,
      engine: {
        read: async (_env: HostUpdateEnvironment, options?: { readonly readiness?: ReadinessRequest }) => await answer("read", options?.readiness),
        check: async (_env: HostUpdateEnvironment, options?: { readonly readiness?: ReadinessRequest }) =>
          ({ report: await answer("check", options?.readiness), error: null, errorDetail: null }),
      },
    };
  }
  const checkedAtOf = (update: Awaited<ReturnType<ReturnType<typeof createConsoleHostUpdate>["status"]>>): string | undefined =>
    update.state === "ready" ? update.status.apply.readinessCheckedAt : undefined;

  /** A finished move of this npm install, as progress reads it: the operation ended. */
  async function writeEndedMove(f: UpdateFixture, npmRoot: string): Promise<void> {
    const at = "2030-01-02T12:00:00.000Z";
    const clone = managedClonePaths(f.home);
    const plan: HandoffPlan = {
      schema: HANDOFF_PLAN_SCHEMA, operationId: "op-0123456789abcdef",
      npm: { packageRoot: npmRoot, cliPath: join(npmRoot, "dist", "cli.js"), version: "0.27.1" },
      clone: { repo: clone.repo, packageRoot: clone.packageRoot, cliPath: clone.cliPath },
      pins: { endpoint: f.upstream, installedVersion: "0.27.1", tagObject: "c".repeat(40), tagCommit: A, mainCommit: B },
      tools: { node: realpathSync(process.execPath), git: realpathSync("/usr/bin/git") },
      cohort: [{ id: "svc_web", kind: "web-console", label: "com.mono-agent-web", helperSourceGuard: null }], managedElsewhere: [], notRunning: [],
    };
    await writeApplyJournal(updatePaths(f.home), {
      schema: APPLY_JOURNAL_SCHEMA, operationId: plan.operationId, checkoutPath: clone.repo, target: { channel: "nightly", commit: B },
      handoff: { plan, progress: { stage: "transferring", attempt: 1, reservation: { source: "1:1", repo: "1:2", gitDir: "1:3" },
        build: { pnpm: ["/opt/example/pnpm"], pnpmVersion: "11.18.0", targetVersion: "0.28.0" } } },
      state: "terminal", createdAt: at, updatedAt: at, phases: [{ name: "submitting", at }, { name: "running", at }],
      services: [{ id: "web", kind: "web", label: "com.mono-agent-web", state: "new", updatedAt: at, wasRunning: true }],
      updater: { label: UPDATER_LAUNCHD_LABEL }, outcome: { result: "succeeded", at },
    });
  }

  it("keeps readiness in its own paced cache: snapshots reuse it with its time, a check or an ended operation assesses again", async () => {
    const f = fixture();
    const env = f.env({ packageRoot: npmInstall(f) });
    const fake = readinessEngine(await readHostUpdateStatus(env));
    const requests = fake.state.requests;
    let now = 0;
    const queue = deferred();
    const adapter = await started({
      environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: timers().setTimer, clock: () => now, defer: queue.defer,
      // Below the host's minimum check interval: clamped up to it.
      readinessIntervalMs: 1_000,
      engine: fake.engine,
    });
    const refreshAt = async (at: number) => {
      now = at;
      await adapter.status();
      queue.flush();
    };
    expect(requests).toEqual(["read:assess"]);
    // Ordinary snapshots inside the interval reuse the assessment and its time.
    await refreshAt(20_000);
    await expect.poll(() => requests).toEqual(["read:assess", "read:reuse"]);
    expect(checkedAtOf(await adapter.status())).toBe("2030-01-02T12:00:01.000Z");
    // Once the (clamped) interval has passed, the next snapshot assesses again.
    await refreshAt(61_000);
    await expect.poll(() => requests.at(-1)).toBe("read:assess");
    // An explicit check always assesses; the snapshots after it reuse that.
    await adapter.check();
    expect(requests.at(-1)).toBe("check:assess");
    await refreshAt(80_000);
    await expect.poll(() => requests.at(-1)).toBe("read:reuse");
    expect(checkedAtOf(await adapter.status())).toBe("2030-01-02T12:00:03.000Z");
    adapter.stop();
  });

  it("never publishes a slow assessment that an ended operation made stale, and assesses again", async () => {
    const f = fixture();
    const npmRoot = npmInstall(f);
    const env = f.env({ packageRoot: npmRoot });
    const fake = readinessEngine(await readHostUpdateStatus(env));
    let now = 0;
    const queue = deferred();
    const adapter = await started({
      environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: timers().setTimer, clock: () => now, defer: queue.defer, engine: fake.engine,
    });
    // An expired snapshot starts an assessment that is held after reading the pre-completion state.
    let release!: () => void;
    fake.state.gate = new Promise((resolve) => { release = resolve; });
    now = 6 * 60_000;
    await adapter.status();
    queue.flush();
    await expect.poll(() => fake.state.requests).toEqual(["read:assess", "read:assess"]);
    // The operation ends while it is held; progress sees the end.
    await writeEndedMove(f, npmRoot);
    expect(await adapter.operation!()).toMatchObject({ result: "succeeded" });
    release();
    // The held (pre-end) assessment never publishes: the next status catches up with a fresh one.
    const after = await adapter.status();
    expect(checkedAtOf(after)).toBe("2030-01-02T12:00:03.000Z");
    // Its later snapshots reuse that fresh assessment, never the stale one.
    now += 20_000;
    await adapter.status();
    queue.flush();
    await expect.poll(() => fake.state.requests.at(-1)).toBe("read:reuse");
    expect(checkedAtOf(await adapter.status())).toBe("2030-01-02T12:00:03.000Z");
    adapter.stop();
  });

  it("never lets a slow snapshot's assessment overwrite a newer check's", async () => {
    const f = fixture();
    const env = f.env({ packageRoot: npmInstall(f) });
    const fake = readinessEngine(await readHostUpdateStatus(env));
    let now = 0;
    const queue = deferred();
    const adapter = await started({
      environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: timers().setTimer, clock: () => now, defer: queue.defer, engine: fake.engine,
    });
    let release!: () => void;
    fake.state.gate = new Promise((resolve) => { release = resolve; });
    now = 6 * 60_000;
    await adapter.status();
    queue.flush();
    await expect.poll(() => fake.state.requests).toEqual(["read:assess", "read:assess"]);
    // A newer check assesses (#3) and publishes while the snapshot's assessment (#2) is held.
    const checked = await adapter.check();
    expect(checkedAtOf(checked.update)).toBe("2030-01-02T12:00:03.000Z");
    release();
    await expect.poll(() => fake.state.answered).toBe(3);
    // The held one finishes later and changes nothing: later snapshots reuse the check's assessment.
    now += 20_000;
    await adapter.status();
    queue.flush();
    await expect.poll(() => fake.state.requests.at(-1)).toBe("read:reuse");
    expect(checkedAtOf(await adapter.status())).toBe("2030-01-02T12:00:03.000Z");
    adapter.stop();
  });

  it("never returns or publishes a check's readiness that an ended operation made stale; it withholds the offer and assesses again", async () => {
    const f = fixture();
    const npmRoot = npmInstall(f);
    const env = f.env({ packageRoot: npmRoot });
    const fake = readinessEngine(await readHostUpdateStatus(env));
    let now = 0;
    const queue = deferred();
    const adapter = await started({
      environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: timers().setTimer, clock: () => now, defer: queue.defer, engine: fake.engine,
    });
    // A manual check samples readiness (#2) and is held; the operation ends meanwhile.
    let release!: () => void;
    fake.state.gate = new Promise((resolve) => { release = resolve; });
    const checking = adapter.check();
    await expect.poll(() => fake.state.requests).toEqual(["read:assess", "check:assess"]);
    await writeEndedMove(f, npmRoot);
    expect(await adapter.operation!()).toMatchObject({ result: "succeeded" });
    release();
    // The reply carries no stale readiness and no offer; the published snapshot neither.
    const reply = await checking;
    expect(reply.update).toMatchObject({ status: { apply: { available: false, reasons: [{ code: "readiness_pending" }] } } });
    expect(checkedAtOf(reply.update)).toBeUndefined();
    expect(adapter.checking()).toBe(true);
    // A fresh assessment (#3) follows.
    queue.flush();
    await expect.poll(() => fake.state.requests.at(-1)).toBe("read:assess");
    await expect.poll(() => adapter.checking()).toBe(false);
    expect(checkedAtOf(await adapter.status())).toBe("2030-01-02T12:00:03.000Z");
    adapter.stop();
  });

  it("ignores a stale snapshot's mismatch released after a fresh check: it never sets checking", async () => {
    const f = fixture();
    const env = f.env({ packageRoot: npmInstall(f) });
    const fake = readinessEngine(await readHostUpdateStatus(env));
    let now = 0;
    const queue = deferred();
    const adapter = await started({
      environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: timers().setTimer, clock: () => now, defer: queue.defer, engine: fake.engine,
    });
    // Another process recorded target B; a snapshot reuses A's readiness, sees the mismatch, and is held.
    fake.state.key = "target-b";
    let release!: () => void;
    fake.state.gate = new Promise((resolve) => { release = resolve; });
    now = 20_000;
    await adapter.status();
    queue.flush();
    await expect.poll(() => fake.state.requests).toEqual(["read:assess", "read:rejected"]);
    // A fresh check assesses B and publishes it.
    const checked = await adapter.check();
    expect(checkedAtOf(checked.update)).toBe("2030-01-02T12:00:02.000Z");
    expect(adapter.checking()).toBe(false);
    // The stale snapshot's mismatch arrives later: it changes nothing.
    release();
    await expect.poll(() => fake.state.answered).toBe(3);
    expect(adapter.checking()).toBe(false);
    expect(checkedAtOf(await adapter.status())).toBe("2030-01-02T12:00:02.000Z");
    adapter.stop();
  });

  it("withholds the offer and reports checking when the target changed since readiness was assessed, then assesses again", async () => {
    const f = fixture();
    const env = f.env({ packageRoot: npmInstall(f) });
    const fake = readinessEngine(await readHostUpdateStatus(env));
    let now = 0;
    const queue = deferred();
    const adapter = await started({
      environment: ready(env), consoleProcess: { pid: 1, build: undefined }, setTimer: timers().setTimer, clock: () => now, defer: queue.defer, engine: fake.engine,
    });
    // Another process (the CLI) checked and recorded a different target.
    fake.state.key = "target-b";
    now = 20_000;
    await adapter.status();
    queue.flush();
    await expect.poll(() => fake.state.requests).toEqual(["read:assess", "read:rejected"]);
    const withheld = await adapter.status();
    expect(withheld).toMatchObject({ status: { apply: { available: false, reasons: [{ code: "readiness_pending" }] } } });
    expect(adapter.checking()).toBe(true);
    // A fresh assessment for target B is queued right away; then it is offered again.
    queue.flush();
    await expect.poll(() => fake.state.requests.at(-1)).toBe("read:assess");
    await expect.poll(() => adapter.checking()).toBe(false);
    expect(checkedAtOf(await adapter.status())).toBe("2030-01-02T12:00:02.000Z");
    adapter.stop();
  });

  it("maps every nested level through an explicit allowlist", () => {
    const extra = { leaked: "/home/example/secret" };
    const status = {
      schema: "mono-agent.host-update-status.v1", generatedAt: "2026-11-28T10:00:00.000Z", ...extra,
      channel: "nightly", channelSource: "default", enrollment: "default",
      install: { sourceKind: "existing-checkout", packageVersion: "0.27.1", ...extra,
        build: { state: "attested", commit: B, sourceState: "clean", completedAt: "2026-11-28T10:00:00.000Z", ...extra } },
      target: { channel: "nightly", ref: "main", commit: A, ...extra },
      relation: "behind",
      availability: { state: "available", ...extra },
      changes: { kind: "commits", from: B, to: A, total: 1, truncated: false, ...extra, commits: [{ commit: A, subject: "feat: x", ...extra }] },
      behind: { commits: 1, ...extra },
      highlights: { truncated: false, ...extra, releases: [{ version: "unreleased", entries: ["Add orbit."], ...extra }] },
      rollout: { targetBuilt: false, ...extra, restart: { state: "target_not_built", ownedRunning: 1, onTarget: 0, needsRestart: 1, unknown: 0, ...extra } },
      inventory: "launchd",
      services: [{ ...service({ runningBuild: { ...running(B), ...extra } as never }), ...extra }],
      lastCheckedAt: null, lastAttemptAt: null, stale: false, staleReason: null,
      error: { code: "fetch_failed", message: "m", at: "2026-11-28T10:00:00.000Z", ...extra },
      autoCheck: true, allowConsoleApply: false,
      apply: { available: false, ...extra, reasons: [{ code: "apply_unavailable", message: "m", ...extra }] },
    } as unknown as HostUpdateStatus;
    const mapped = toWebHostUpdateStatus(status);
    expect(JSON.stringify(mapped)).not.toContain("leaked");
    expect(JSON.stringify(mapped)).not.toContain("schema");
    expect(mapped).toMatchObject({ behind: { commits: 1 }, highlights: { truncated: false, releases: [{ version: "unreleased", entries: ["Add orbit."] }] } });
    const notes = toWebHostUpdateStatus({ ...status, changes: { kind: "release-notes", version: "0.28.0", source: "github-release", text: "t", truncated: false, ...extra } } as never);
    const unavailable = toWebHostUpdateStatus({ ...status, changes: { kind: "unavailable", code: "not_offered", reason: "r", ...extra },
      availability: { state: "not-available", reason: "diverged", message: "m", ...extra } } as never);
    for (const value of [notes, unavailable]) expect(JSON.stringify(value)).not.toContain("leaked");
  });
});
