import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createConsoleHostUpdate } from "../service/update/console-adapter.js";
import { changeUpdatePolicy, compareRunning, rolloutFor } from "../service/update/host-update.js";
import type { InstallSummary, UpdateServiceEntry } from "../service/update/types.js";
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

  it("reports an unrecorded controller as unsupported and never schedules", async () => {
    const clock = timers();
    const adapter = await createConsoleHostUpdate({ environment: undefined, consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer });
    adapter.start();
    expect(await adapter.status()).toEqual({ state: "unsupported", reason: "controller_unrecorded" });
    expect(await adapter.check()).toEqual({ update: { state: "unsupported", reason: "controller_unrecorded" }, checkError: null });
    expect(clock.scheduled).toEqual([]);
  });

  it("single-flights manual and scheduled checks and reports in-flight state", async () => {
    const f = fixture();
    const calls: FakeMetadataCalls = { latest: 0, notes: 0 };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const env = f.env({ packageRoot: npmInstall(f), metadata: fakeMetadata({ latest: async () => { await gate; return "0.28.0"; }, notes: "n", calls }) });
    const clock = timers();
    const adapter = await createConsoleHostUpdate({ environment: env, consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer, random: () => 0.5 });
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
    const adapter = await createConsoleHostUpdate({ environment: env, consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer, random: () => 1, statusTtlMs: 0 });
    expect(await adapter.status()).toMatchObject({ state: "ready", status: { staleReason: "never_checked" } });
    expect(calls.latest).toBe(0);
    adapter.start();
    adapter.start();
    expect(clock.scheduled.map((entry) => entry.ms)).toEqual([2 * 60_000 + 30 * 60_000]);
    clock.scheduled[0]!.run();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect.poll(() => clock.scheduled.length).toBe(2);
    expect(calls.latest).toBe(1);
    expect(clock.scheduled[1]!.ms).toBe(6 * 60 * 60_000 + 30 * 60_000);

    await changeUpdatePolicy(env, { autoCheck: false });
    const policy = JSON.parse(readFileSync(join(f.home, ".mono-agent", "updates", "policy.json"), "utf8")) as { autoCheck?: boolean };
    expect(policy.autoCheck).toBe(false);
    clock.scheduled[1]!.run();
    await expect.poll(() => clock.scheduled.length).toBe(3);
    expect(calls.latest).toBe(1);
    expect(await adapter.status()).toMatchObject({ state: "ready", status: { autoCheck: false } });
    adapter.stop();
  });

  it("a failing scheduled check only marks the cached result stale", async () => {
    const f = fixture();
    const packageRoot = npmInstall(f);
    let latest: unknown = "0.28.0";
    const env = f.env({ packageRoot, metadata: fakeMetadata({ latest: async () => { if (latest === undefined) throw new Error("offline"); return latest; }, notes: "n" }) });
    const clock = timers();
    const adapter = await createConsoleHostUpdate({ environment: env, consoleProcess: { pid: 1, build: undefined }, setTimer: clock.setTimer, statusTtlMs: 0 });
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
});
