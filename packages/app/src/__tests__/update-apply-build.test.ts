import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildChildEnvironment, runApplyBuild } from "../service/update/apply-build.js";
import type { ApplyBuildDeps, BuildCommandRunner } from "../service/update/apply-build.js";
import { clearUpdateHold, readUpdateHoldRecord } from "../service/update/apply-hold.js";
import { APPLY_JOURNAL_SCHEMA } from "../service/update/apply-journal.js";
import type { ApplyJournal } from "../service/update/apply-journal.js";
import type { ApplyPlan } from "../service/update/apply-plan.js";
import { runApplyPreflight } from "../service/update/apply-preflight.js";
import { runBoundedProcess } from "../service/update/bounded-process.js";
import { readBuildAttestation } from "../service/update/install.js";
import { updatePaths } from "../service/update/policy.js";
import { createUpdateFixture, fakeMetadata } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

interface ProvenanceModule {
  acquireBuildLock(repo: string): unknown;
  releaseBuildLock(repo: string, lock: unknown): void;
  publishBuildMarker(repo: string, marker: unknown): void;
}
const provenance = async (): Promise<ProvenanceModule> =>
  await import(new URL("../../../../scripts/lib/build-provenance.mjs", import.meta.url).href) as ProvenanceModule;

let fixture: UpdateFixture | undefined;
afterEach(() => { fixture?.cleanup(); fixture = undefined; });

const TOOLS = { node: "/opt/example/bin/node", pnpm: ["/opt/example/bin/node", "/opt/example/lib/pnpm.mjs"], pnpmVersion: "11.18.0", git: "/usr/bin/git" };

async function planFor(f: UpdateFixture, latest?: string): Promise<ApplyPlan> {
  const result = await runApplyPreflight({
    env: f.env({ platform: "darwin", ...(latest === undefined ? {} : { metadata: fakeMetadata({ latest }) }) }),
    operationId: "op-0123456789",
    restartMode: "now",
    resolveTools: async () => TOOLS,
    freeBytes: async () => ({ device: "1", free: 100 * 1024 ** 3 }),
    guiDomain: async () => true,
  });
  if (result.kind === "refused") throw new Error(JSON.stringify(result.refusals));
  return result.plan;
}

function runningJournal(plan: ApplyPlan): ApplyJournal {
  const at = "2026-11-28T10:00:00.000Z";
  return {
    schema: APPLY_JOURNAL_SCHEMA, operationId: plan.operationId, checkoutPath: plan.checkoutPath,
    target: { channel: plan.channel, commit: plan.targetCommit, ...(plan.targetVersion === undefined ? {} : { version: plan.targetVersion }) },
    plan, restartMode: plan.restartMode, state: "running", createdAt: at, updatedAt: at,
    phases: [{ name: "submitting", at }, { name: "running", at }], services: [],
    updater: { label: "com.mono-agent-update", pid: 4242, processStartedAt: "example" }, outcome: null,
  };
}

interface Observed { buildSawMarker?: string; buildCouldLock?: boolean; drainSawHold?: boolean; drainHead?: string; calls: string[][] }

/** Fake pnpm: install succeeds unless told otherwise; build behaves like the root provenance build. */
function fakePnpm(f: UpdateFixture, observed: Observed, behaviour: { install?: number; build?: number; markerCommit?: string } = {}): BuildCommandRunner {
  return async (argv, options) => {
    observed.calls.push([...argv.slice(2)]);
    expect(options.env).toEqual(buildChildEnvironment({ tools: TOOLS } as unknown as ApplyPlan, f.home));
    if (argv[2] === "install") return { code: behaviour.install ?? 0, stdout: "Lockfile is up to date\nDone\n", stderr: "", timedOut: false, truncated: false };
    const script = await provenance();
    observed.buildSawMarker = JSON.stringify((await readBuildAttestation(f.checkout)).attestation);
    let lock: unknown;
    try {
      lock = script.acquireBuildLock(f.checkout);
      observed.buildCouldLock = true;
    } catch {
      observed.buildCouldLock = false;
      return { code: 1, stdout: "", stderr: "build already in progress", timedOut: false, truncated: false };
    }
    try {
      if ((behaviour.build ?? 0) !== 0) return { code: behaviour.build!, stdout: "", stderr: "tsc failed", timedOut: false, truncated: false };
      script.publishBuildMarker(f.checkout, {
        schemaVersion: 2, gitSha: behaviour.markerCommit ?? f.git(f.checkout, "rev-parse", "HEAD"), completedAt: "2026-11-28T10:05:00.000Z",
        nodeVersion: "24.15.0", nodeAbi: "137", sourceState: "clean", outputDigest: "a".repeat(64), dependencyDigest: "b".repeat(64),
      });
    } finally {
      script.releaseBuildLock(f.checkout, lock);
    }
    return { code: 0, stdout: "built\n", stderr: "", timedOut: false, truncated: false };
  };
}

function deps(f: UpdateFixture, plan: ApplyPlan, observed: Observed, overrides: Partial<ApplyBuildDeps> = {}): ApplyBuildDeps & { journal(): ApplyJournal } {
  let journal = runningJournal(plan);
  return {
    paths: updatePaths(f.home),
    plan,
    now: () => new Date("2026-11-28T10:01:00.000Z"),
    git: f.env().git!,
    run: fakePnpm(f, observed),
    drain: async () => {
      observed.drainSawHold = (await readUpdateHoldRecord(updatePaths(f.home))).kind === "valid";
      observed.drainHead = f.git(f.checkout, "rev-parse", "HEAD");
      return true;
    },
    mutate: async (change) => (journal = change(journal)),
    homeDir: f.home,
    journal: () => journal,
    ...overrides,
  };
}

const phases = (journal: ApplyJournal): string[] => journal.phases.map((phase) => phase.name).filter((name) => name.startsWith("build:"));

describe("in-place build — nightly", () => {
  it("fast-forwards main, installs, builds through the root build and attests the exact target", async () => {
    const f = fixture = createUpdateFixture();
    f.writePolicy();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const before = f.git(f.checkout, "rev-parse", "HEAD");
    const target = f.publish("feat: newer main");
    const plan = await planFor(f);
    const observed: Observed = { calls: [] };
    const run = deps(f, { ...plan, cohort: [{ id: "a", kind: "agent", label: "com.mono-agent.alpha-0123abcd", helperSourceGuard: true }] }, observed);
    expect(await runApplyBuild(run)).toEqual({ ok: true, built: true });
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(target);
    expect(f.git(f.checkout, "rev-parse", "refs/heads/main")).toBe(target);
    expect(phases(run.journal())).toEqual(["build:verified-plan", "build:hold", "build:checkout", "build:install", "build:build", "build:attested"]);
    expect(observed.calls).toEqual([["install", "--frozen-lockfile", "--config.confirmModulesPurge=false"], ["run", "build"]]);
    // Hold before drain, drain before the first checkout write.
    expect(observed.drainSawHold).toBe(true);
    expect(observed.drainHead).toBe(before);
    // The release/re-acquire gap: the root build could take the lock and saw an invalid marker.
    expect(observed.buildCouldLock).toBe(true);
    expect(observed.buildSawMarker).toBe(JSON.stringify({ state: "unattested", reason: "missing" }));
    expect((await readBuildAttestation(f.checkout)).attestation).toMatchObject({ state: "attested", commit: target, sourceState: "clean" });
    expect(existsSync(join(f.checkout, ".mono-agent-build.lock"))).toBe(false);
    expect((await readUpdateHoldRecord(updatePaths(f.home)))).toMatchObject({ kind: "valid", hold: { operationId: "op-0123456789", checkoutPath: f.checkout } });
  });

  it("refuses when refs move between preflight and runner, before touching anything", async () => {
    const f = fixture = createUpdateFixture();
    f.writePolicy();
    f.publish("feat: newer main");
    const plan = await planFor(f);
    const moved = f.commitIn(f.checkout, "local: moved after preflight");
    const observed: Observed = { calls: [] };
    const result = await runApplyBuild(deps(f, plan, observed));
    expect(result).toMatchObject({ ok: false, step: "verify-plan" });
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(moved);
    expect(observed.calls).toEqual([]);
    expect((await readUpdateHoldRecord(updatePaths(f.home))).kind).toBe("absent");
  });

  it("stops at a failed drain without a checkout write", async () => {
    const f = fixture = createUpdateFixture();
    f.writePolicy();
    const before = f.git(f.checkout, "rev-parse", "HEAD");
    f.publish("feat: newer main");
    const plan = { ...await planFor(f), cohort: [{ id: "a", kind: "agent" as const, label: "com.mono-agent.alpha-0123abcd", helperSourceGuard: true }] };
    const observed: Observed = { calls: [] };
    expect(await runApplyBuild(deps(f, plan, observed, { drain: async () => false }))).toMatchObject({ ok: false, step: "drain" });
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(before);
  });

  it("leaves a failed install at the reached commit with an invalid marker, and a retry builds there", async () => {
    const f = fixture = createUpdateFixture();
    f.writePolicy();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const target = f.publish("feat: newer main");
    const observed: Observed = { calls: [] };
    const first = deps(f, await planFor(f), observed, { run: fakePnpm(f, observed, { install: 1 }) });
    expect(await runApplyBuild(first)).toMatchObject({ ok: false, step: "install" });
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(target);
    expect((await readBuildAttestation(f.checkout)).attestation).toEqual({ state: "unattested", reason: "missing" });
    expect(existsSync(join(f.checkout, ".mono-agent-build.lock"))).toBe(false);
    // The terminal journal write clears the operation's hold (mutateApplyJournalLocked).
    await clearUpdateHold(updatePaths(f.home), "op-0123456789");

    const retryPlan = await planFor(f);
    expect(retryPlan.currentCommit).toBe(target);
    expect(retryPlan.targetCommit).toBe(target);
    const retry = deps(f, retryPlan, { calls: [] });
    expect(await runApplyBuild(retry)).toEqual({ ok: true, built: true });
    expect((await readBuildAttestation(f.checkout)).attestation).toMatchObject({ state: "attested", commit: target });
  });

  it("fails a failed build and a marker for another commit", async () => {
    const f = fixture = createUpdateFixture();
    f.writePolicy();
    const before = f.git(f.checkout, "rev-parse", "HEAD");
    f.publish("feat: newer main");
    const observed: Observed = { calls: [] };
    expect(await runApplyBuild(deps(f, await planFor(f), observed, { run: fakePnpm(f, observed, { build: 2 }) }))).toMatchObject({ ok: false, step: "build" });
    expect((await readBuildAttestation(f.checkout)).attestation.state).toBe("unattested");
    await clearUpdateHold(updatePaths(f.home), "op-0123456789");
    const mismatch = { calls: [] } as Observed;
    expect(await runApplyBuild(deps(f, await planFor(f), mismatch, { run: fakePnpm(f, mismatch, { markerCommit: before }) })))
      .toMatchObject({ ok: false, step: "attest", detail: "the build marker attests a different commit" });
  });

  it("re-attests an already-built plan without running pnpm", async () => {
    const f = fixture = createUpdateFixture();
    f.writePolicy();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const plan = await planFor(f);
    expect(plan.alreadyBuilt).toBe(true);
    const observed: Observed = { calls: [] };
    const run = deps(f, plan, observed);
    expect(await runApplyBuild(run)).toEqual({ ok: true, built: false });
    expect(observed.calls).toEqual([]);
    expect(phases(run.journal())).toEqual(["build:verified-plan", "build:hold", "build:attested"]);
  });
});

describe("in-place build — stable", () => {
  it("checks out the exact release commit detached and never moves local main", async () => {
    const f = fixture = createUpdateFixture();
    f.writePolicy({ channel: "stable" });
    const before = f.git(f.checkout, "rev-parse", "HEAD");
    const tagCommit = f.commitIn(f.work, "release: 0.28.0", { "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version: "0.28.0" })}\n` });
    f.git(f.work, "tag", "v0.28.0");
    f.git(f.work, "push", "-q", "origin", "main", "v0.28.0");
    const run = deps(f, await planFor(f, "0.28.0"), { calls: [] });
    expect(await runApplyBuild(run)).toEqual({ ok: true, built: true });
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(tagCommit);
    expect(f.git(f.checkout, "rev-parse", "refs/heads/main")).toBe(before);
    expect(() => f.git(f.checkout, "symbolic-ref", "-q", "HEAD")).toThrow();
  });
});

describe.skipIf(process.platform === "win32")("bounded build children", () => {
  it("keeps an output tail without aborting, and kills the whole process group on timeout", async () => {
    const tail = await runBoundedProcess("/bin/sh", ["-c", "i=0; while [ $i -lt 2000 ]; do echo line-$i; i=$((i+1)); done"], {
      env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000, maxOutputBytes: 64, tail: true,
    });
    expect(tail.code).toBe(0);
    expect(tail.truncated).toBe(true);
    expect(tail.stdout.trim().endsWith("line-1999")).toBe(true);
    expect(Buffer.byteLength(tail.stdout)).toBeLessThanOrEqual(64);

    const started = Date.now();
    const killed = await runBoundedProcess("/bin/sh", ["-c", "sleep 30 & echo $!; wait"], {
      env: { PATH: "/usr/bin:/bin" }, timeoutMs: 300, maxOutputBytes: 1_024, tail: true,
    });
    expect(killed.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
    const grandchild = Number(killed.stdout.trim());
    expect(Number.isSafeInteger(grandchild)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(() => process.kill(grandchild, 0)).toThrow();
  });
});

describe("hold file stays outside the checkout", () => {
  it("writes the hold only under the private update state directory", async () => {
    const f = fixture = createUpdateFixture();
    f.writePolicy();
    f.publish("feat: newer main");
    await runApplyBuild(deps(f, await planFor(f), { calls: [] }));
    expect(readFileSync(join(f.home, ".mono-agent", "updates", "apply-hold.json"), "utf8")).toContain(f.checkout);
  });
});
