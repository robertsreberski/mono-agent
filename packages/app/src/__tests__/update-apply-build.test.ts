import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

import { afterEach, describe, expect, it } from "vitest";

import { buildChildEnvironment, reproveApplyPlan, runApplyBuild, runPlannedApply } from "../service/update/apply-build.js";
import type { ApplyBuildDeps, BuildCommandRunner } from "../service/update/apply-build.js";
import { clearUpdateHold, readUpdateHoldRecord } from "../service/update/apply-hold.js";
import { APPLY_JOURNAL_SCHEMA, buildFailureEffect, buildFailureRecovery, readApplyJournal, summarizeApplyJournal, writeApplyJournal } from "../service/update/apply-journal.js";
import { renderApplyOperation } from "../cli/commands/update-command.js";
import { CANARY_OUTPUT, expectNoCanary } from "./fixtures/credential-canaries.js";
import { mutateApplyJournalLocked } from "../service/update/apply-updater.js";
import { inspectMaintenanceSource } from "../service/update/maintenance-source.js";
import { acquireFilesystemLifecycleLock } from "../service/launchd/launchd-lifecycle-lock.js";
import { launchdPathsFor } from "../service/launchd/launchd.js";
import type { ApplyJournal } from "../service/update/apply-journal.js";
import { parseApplyPlan, restartOnlyTools } from "../service/update/apply-plan.js";
import type { ApplyPlan } from "../service/update/apply-plan.js";
import { resolvePlanTools, runApplyPreflight } from "../service/update/apply-preflight.js";
import { runBoundedProcess } from "../service/update/bounded-process.js";
import { readBuildAttestation, runnerSourceRefusal } from "../service/update/install.js";
import { updatePaths } from "../service/update/policy.js";
import { adjacentNpmCli, pnpmLauncherDirectory, privatePnpmDirectory } from "../service/update/pnpm-toolchain.js";
import { parseApplyPlanV1 } from "./fixtures/apply-plan-v1-reader.js";
import { fakePnpmMembers, packTarball, sha512Hex } from "./fixtures/pnpm-tarball.js";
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
// Every fixture a test creates is cleaned up, even when a test creates several and fails midway.
const created: UpdateFixture[] = [];
const track = (f: UpdateFixture): UpdateFixture => { created.push(f); return f; };
afterEach(() => {
  for (const f of created.splice(0)) f.cleanup();
  fixture = undefined;
});

const TOOLS = { node: "/opt/example/bin/node", pnpm: ["/opt/example/bin/node", "/opt/example/lib/pnpm.mjs"], pnpmVersion: "11.18.0", git: "/usr/bin/git" };

async function planFor(f: UpdateFixture, latest?: string): Promise<ApplyPlan> {
  const result = await runApplyPreflight({
    env: f.env({ platform: "darwin", ...(latest === undefined ? {} : { metadata: fakeMetadata({ latest }) }) }),
    operationId: "op-0123456789",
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
    plan, state: "running", createdAt: at, updatedAt: at,
    phases: [{ name: "submitting", at }, { name: "running", at }], services: [],
    updater: { label: "com.mono-agent-update", pid: 4242, processStartedAt: "example" }, outcome: null,
  };
}

interface Observed { buildSawMarker?: string; buildCouldLock?: boolean; drainSawHold?: boolean; drainHead?: string; calls: string[][] }

/** Fake pnpm: install succeeds unless told otherwise; build behaves like the root provenance build. */
function fakePnpm(f: UpdateFixture, observed: Observed, behaviour: { install?: number; build?: number; markerCommit?: string; node?: string; pnpm?: readonly string[] } = {}): BuildCommandRunner {
  return async (argv, options) => {
    observed.calls.push([...argv.slice(2)]);
    const pnpm = behaviour.pnpm ?? TOOLS.pnpm;
    expect(argv.slice(0, 2)).toEqual(pnpm);
    expect(options.env).toEqual(buildChildEnvironment({ tools: { node: behaviour.node ?? TOOLS.node } }, f.home, pnpmLauncherDirectory(updatePaths(f.home), "op-0123456789")));
    // The launcher the build's PATH starts with dispatches exactly the planned pnpm.
    expect(readFileSync(join(pnpmLauncherDirectory(updatePaths(f.home), "op-0123456789"), "pnpm"), "utf8")).toContain(`exec '${pnpm[0]!}' '${pnpm[1]!}' "$@"`);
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
      // Like the root build: the app it built carries the same identity.
      writeFileSync(join(f.packageRoot, "dist", "build-identity.json"), `${JSON.stringify({ commit: behaviour.markerCommit ?? f.git(f.checkout, "rev-parse", "HEAD"), sourceState: "clean" })}\n`);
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
    const f = fixture = track(createUpdateFixture());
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
    const f = fixture = track(createUpdateFixture());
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
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    const before = f.git(f.checkout, "rev-parse", "HEAD");
    f.publish("feat: newer main");
    const plan = { ...await planFor(f), cohort: [{ id: "a", kind: "agent" as const, label: "com.mono-agent.alpha-0123abcd", helperSourceGuard: true }] };
    const observed: Observed = { calls: [] };
    expect(await runApplyBuild(deps(f, plan, observed, { drain: async () => false }))).toMatchObject({ ok: false, step: "drain" });
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(before);
  });

  it("leaves a failed install at the reached commit with an invalid marker, and a retry builds there", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const target = f.publish("feat: newer main");
    const observed: Observed = { calls: [] };
    const first = deps(f, await planFor(f), observed, { run: fakePnpm(f, observed, { install: 1 }) });
    expect(await runApplyBuild(first)).toMatchObject({ ok: false, step: "install" });
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(target);
    expect((await readBuildAttestation(f.checkout)).attestation).toEqual({ state: "unattested", reason: "missing" });
    expect(existsSync(join(f.checkout, ".mono-agent-build.lock"))).toBe(false);
    // The next `mono-agent update` would build its updater from this unattested checkout: it refuses with the recovery steps.
    expect(await runnerSourceRefusal(f.checkout)).toEqual({
      reason: "unattested",
      detail: `the checkout's build is not attested (a build or an earlier update did not finish); the updater is built from it. Run \`pnpm install --frozen-lockfile && pnpm run build\` in ${f.checkout}, then \`mono-agent update\` again.`,
    });
    expect(buildFailureRecovery("install: pnpm install exited 1")).toContain("pnpm run build");
    expect(buildFailureRecovery("drain: a recovery helper did not finish in time")).toBe("Run `mono-agent update` again.");
    // The terminal journal write clears the operation's hold (mutateApplyJournalLocked).
    await clearUpdateHold(updatePaths(f.home), "op-0123456789");

    const retryPlan = await planFor(f);
    expect(retryPlan.currentCommit).toBe(target);
    expect(retryPlan.targetCommit).toBe(target);
    const retry = deps(f, retryPlan, { calls: [] });
    expect(await runApplyBuild(retry)).toEqual({ ok: true, built: true });
    expect((await readBuildAttestation(f.checkout)).attestation).toMatchObject({ state: "attested", commit: target });
    expect(await runnerSourceRefusal(f.checkout)).toBeUndefined();
  });

  it("fails a failed build and a marker for another commit", async () => {
    const f = fixture = track(createUpdateFixture());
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
    // Not invalidated: a truthful complete build is left where it is (R3); attestation just refuses it.
    expect((await readBuildAttestation(f.checkout)).attestation).toMatchObject({ state: "attested", commit: before });
  });

  it("re-attests an already-built plan without running pnpm", async () => {
    const f = fixture = track(createUpdateFixture());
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

/** A fictional runtime whose Node has (or lacks) npm next to it, inside the fixture. */
function runtimeNode(f: UpdateFixture, npm = true): string {
  const bin = join(f.root, "runtime", "bin");
  mkdirSync(bin, { recursive: true });
  const node = join(bin, "node");
  symlinkSync(process.execPath, node);
  if (npm) {
    mkdirSync(dirname(adjacentNpmCli(node)), { recursive: true });
    writeFileSync(adjacentNpmCli(node), "// fictional npm\n");
  }
  return node;
}

describe("in-place build — the updater's private pnpm", () => {
  const tarball = packTarball(fakePnpmMembers("11.20.0"));
  const pin = { version: "11.20.0", sha512: sha512Hex(tarball) };
  const pinnedManifest = `${JSON.stringify({ name: "mono-agent", private: true, packageManager: `pnpm@11.20.0+sha512.${pin.sha512}` })}\n`;

  it("installs and verifies the pinned pnpm before the hold, then builds with it (top-level and through the launcher)", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const target = f.publish("feat: newer pnpm", { "package.json": pinnedManifest });
    const node = runtimeNode(f);
    const base = await planFor(f);
    const plan: ApplyPlan = { ...base, tools: { node, git: base.tools.git, pnpmVersion: pin.version, pnpm: [node, privatePnpmDirectory(updatePaths(f.home), pin)] } };
    const observed: Observed = { calls: [] };
    const entry = join(privatePnpmDirectory(updatePaths(f.home), pin), "package", "bin", "pnpm.mjs");
    const build = fakePnpm(f, observed, { node, pnpm: [node, entry] });
    const order: string[] = [];
    const run: BuildCommandRunner = async (argv, options) => {
      if (argv[2] === "pack") {
        order.push(`pack hold=${(await readUpdateHoldRecord(updatePaths(f.home))).kind}`);
        writeFileSync(join(argv[argv.indexOf("--pack-destination") + 1]!, "pnpm-11.20.0.tgz"), tarball);
        return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
      }
      order.push(argv[2]!);
      return await build(argv, options);
    };
    const result = await runApplyBuild(deps(f, plan, observed, { run }));
    expect(result).toEqual({ ok: true, built: true });
    expect(order).toEqual(["pack hold=absent", "install", "run"]);
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(target);
    // The launcher is removed once the build ends.
    expect(existsSync(pnpmLauncherDirectory(updatePaths(f.home), "op-0123456789"))).toBe(false);
  });

  it("a pnpm that cannot be installed fails before the hold: nothing touched, nothing restarted", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    const before = f.git(f.checkout, "rev-parse", "HEAD");
    f.publish("feat: newer pnpm", { "package.json": pinnedManifest });
    const node = runtimeNode(f, false);
    const base = await planFor(f);
    const plan: ApplyPlan = { ...base, tools: { node, git: base.tools.git, pnpmVersion: pin.version, pnpm: [node, privatePnpmDirectory(updatePaths(f.home), pin)] } };
    const observed: Observed = { calls: [] };
    let drained = false;
    let restarted = false;
    const run = deps(f, plan, observed, {
      drain: async () => { drained = true; return true; },
      cutover: async () => { restarted = true; return { ok: true, restarted: 0, onTarget: 0, notRunning: 0 }; },
    });
    const final = await runPlannedApply(run);
    expect(final.outcome).toMatchObject({ result: "failed", detail: expect.stringContaining("the tools step failed: No npm was found next to this Node") });
    expect(final.outcome?.detail).toContain("Nothing was changed");
    expect(observed.calls).toEqual([]);
    expect(drained).toBe(false);
    expect(restarted).toBe(false);
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(before);
    expect((await readUpdateHoldRecord(updatePaths(f.home))).kind).toBe("absent");
  });

  it("keeps npm's provisioning output and pnpm's install output out of every sink (credential canaries)", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    f.publish("feat: newer pnpm", { "package.json": pinnedManifest });
    const node = runtimeNode(f, true);
    const base = await planFor(f);
    // 1. npm (pnpm provisioning) prints credentials and fails.
    const npmPlan: ApplyPlan = { ...base, tools: { node, git: base.tools.git, pnpmVersion: pin.version, pnpm: [node, privatePnpmDirectory(updatePaths(f.home), pin)] } };
    const npmNotes: string[] = [];
    const npmRun = deps(f, npmPlan, { calls: [] }, {
      run: async () => ({ code: 1, ...CANARY_OUTPUT, timedOut: false, truncated: false }),
      note: (message) => { npmNotes.push(message); },
    });
    const npmFinal = await runPlannedApply(npmRun);
    expect(npmFinal.outcome).toMatchObject({ result: "failed", detail: expect.stringContaining("npm could not download pnpm 11.20.0 (npm pack exited 1)") });
    const npmSummary = summarizeApplyJournal({ kind: "valid", journal: npmFinal });
    expectNoCanary({ journal: npmFinal, summary: npmSummary, cli: renderApplyOperation(npmSummary) }, npmNotes);
    await clearUpdateHold(updatePaths(f.home), "op-0123456789");

    // 2. pnpm install prints credentials (its tail cut inside a URL) and fails.
    const installNotes: string[] = [];
    const installRun = deps(f, { ...base, tools: { ...base.tools, pnpmVersion: pin.version } }, { calls: [] }, {
      run: async (argv) => (argv.includes("install")
        ? { code: 1, stdout: `ord:PASSCANARY2@registry.example.invalid/x\n${CANARY_OUTPUT.stdout}`, stderr: CANARY_OUTPUT.stderr, timedOut: false, truncated: true }
        : { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false }),
      note: (message) => { installNotes.push(message); },
    });
    const installFinal = await runPlannedApply(installRun);
    expect(installFinal.outcome).toMatchObject({ result: "failed", detail: expect.stringContaining("the install step failed: pnpm install exited 1") });
    // Only the step, the exit and the error codes reach the runner log; no output line does.
    expect(installNotes).toContain("step=install exit=1 timedOut=false truncated=true");
    // The truncated tails' partial first lines are skipped (here stderr's ERR_PNPM_FETCH_401 line).
    expect(installNotes).toContain("step=install codes=ERR_PNPM_FETCH_404,E401");
    expect(installNotes.filter((note) => note.startsWith("install:"))).toEqual([]);
    expect(npmNotes).toContain("step=pnpm-download codes=ERR_PNPM_FETCH_404,ERR_PNPM_FETCH_401,E401");
    const installSummary = summarizeApplyJournal({ kind: "valid", journal: installFinal });
    expectNoCanary({ journal: installFinal, summary: installSummary, cli: renderApplyOperation(installSummary) }, installNotes);
  });

  it("re-proves the pinned hash, and a restart-only plan needs no pnpm", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.publish("feat: newer pnpm", { "package.json": pinnedManifest });
    const base = await planFor(f);
    const paths = updatePaths(f.home);
    const node = base.tools.node;
    const tools = { node, git: base.tools.git, pnpmVersion: pin.version };
    expect(await reproveApplyPlan(f.env().git!, paths, { ...base, tools: { ...tools, pnpm: [node, privatePnpmDirectory(paths, pin)] } })).toBeUndefined();
    expect(await reproveApplyPlan(f.env().git!, paths, { ...base, tools: { ...tools, pnpm: [node, privatePnpmDirectory(paths, { ...pin, sha512: "0".repeat(128) })] } }))
      .toBe("the target commit pins a different pnpm hash than the plan");
    // A restart-only plan carries the never-executed placeholder; a build plan may not.
    expect(await reproveApplyPlan(f.env().git!, paths, { ...base, alreadyBuilt: true, tools: restartOnlyTools(node, base.tools.git) })).toBeUndefined();
    expect(parseApplyPlan({ ...base, tools: restartOnlyTools(node, base.tools.git) })).toBe("the plan tools are invalid");
    expect(parseApplyPlan({ ...base, alreadyBuilt: true, tools: restartOnlyTools(node, base.tools.git) })).toMatchObject({ alreadyBuilt: true });
    expect(parseApplyPlan({ ...base, tools: { ...tools, pnpm: [node, privatePnpmDirectory(paths, pin)], privatePnpm: { sha512: pin.sha512 } } })).toBe("the plan tools are invalid");
  });

  it("refuses a plan whose pnpm points into the tools directory but is not this pin's private copy", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.publish("feat: newer pnpm", { "package.json": pinnedManifest });
    const node = runtimeNode(f);
    const base = await planFor(f);
    const paths = updatePaths(f.home);
    for (const pnpm of [
      [node, privatePnpmDirectory(paths, { version: "11.19.0", sha512: pin.sha512 })],
      [node, join(paths.directory, "tools", "fixture", "pnpm-11.20.0.tgz")],
    ]) {
      const observed: Observed = { calls: [] };
      const result = await runApplyBuild(deps(f, { ...base, tools: { node, git: base.tools.git, pnpmVersion: pin.version, pnpm } }, observed));
      expect(result).toMatchObject({ ok: false, step: "tools", detail: expect.stringContaining("not this account's copy of the pinned version") });
      expect(observed.calls).toEqual([]);
    }
  });

  it("writes plans an older console's journal reader still accepts (host, private copy, restart-only)", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.publish("feat: newer pnpm", { "package.json": pinnedManifest });
    const node = runtimeNode(f);
    const paths = updatePaths(f.home);
    const hostPlan = await planFor(f);
    // No compatible host pnpm: the private copy the runner will install.
    const incompatible = { resolve: async () => undefined, trusted: async () => false, isScript: async () => false, version: async () => undefined };
    const privateResult = await runApplyPreflight({
      env: f.env({ platform: "darwin" }), operationId: "op-0123456789",
      resolveTools: async (_checkout, wanted, homeDir) => await resolvePlanTools(wanted!, { node, git: TOOLS.git, paths: updatePaths(homeDir), probe: incompatible, fixtureHome: null }),
      freeBytes: async () => ({ device: "1", free: 100 * 1024 ** 3 }), guiDomain: async () => true,
    });
    if (privateResult.kind === "refused") throw new Error(JSON.stringify(privateResult.refusals));
    expect(privateResult.pnpm).toEqual({ source: "install", version: "11.20.0" });
    expect(privateResult.plan.tools).toEqual({ node, git: TOOLS.git, pnpmVersion: "11.20.0", pnpm: [node, privatePnpmDirectory(paths, pin)] });
    // Restart-only: the checkout already is the attested target.
    f.git(f.checkout, "pull", "-q", "--ff-only");
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const restart = await runApplyPreflight({
      env: f.env({ platform: "darwin" }), operationId: "op-0123456789",
      resolveTools: async (_checkout, wanted) => (wanted === undefined ? restartOnlyTools(node, TOOLS.git) : TOOLS),
      freeBytes: async () => ({ device: "1", free: 100 * 1024 ** 3 }), guiDomain: async () => true,
    });
    if (restart.kind !== "already-built") throw new Error(`expected already-built, got ${restart.kind}`);
    for (const plan of [hostPlan, privateResult.plan, restart.plan]) {
      const written = JSON.parse(JSON.stringify(plan)) as unknown;
      expect(parseApplyPlanV1(written)).toEqual(written);
      expect(typeof parseApplyPlan(written)).toBe("object");
    }
  });
});

describe("in-place build — stable", () => {
  it("checks out the exact release commit detached and never moves local main", async () => {
    const f = fixture = track(createUpdateFixture());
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
  it("keeps a cancelled tail-mode result within its stderr cap", async () => {
    const stop = new AbortController();
    const running = runBoundedProcess("/bin/sh", ["-c", "i=0; while [ $i -lt 200 ]; do echo err-$i 1>&2; i=$((i+1)); done; sleep 30"], {
      env: { PATH: "/usr/bin:/bin" }, timeoutMs: 20_000, maxOutputBytes: 64, maxStderrBytes: 32, tail: true, signal: stop.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    stop.abort();
    const result = await running;
    expect(result.code).toBe(130);
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(32);
    expect(result.stderr.endsWith("cancelled")).toBe(true);
    expect(result.truncated).toBe(true);
  });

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

describe.skipIf(process.platform === "win32")("cancelling the root build", () => {
  it("a stop after the root build took the build lock: the group is killed, the lock it left is reclaimed, and a manual build can run", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.publish("feat: newer main");
    const plan = await planFor(f);
    const stop = new AbortController();
    const moduleUrl = new URL("../../../../scripts/lib/build-provenance.mjs", import.meta.url).href;
    const run: BuildCommandRunner = async (argv, options) => {
      if (argv[2] === "install") return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
      // The root build: takes the lock with the script's own code, then works until it is killed.
      // The lock file exists before its owner record is written. Signal only after acquisition returns.
      const ready = join(f.home, "build-lock-acquired");
      const watcher = setInterval(() => { if (existsSync(ready)) { clearInterval(watcher); stop.abort(); } }, 20);
      try {
        return await runBoundedProcess(process.execPath, ["--input-type=module", "-e",
          `import { writeFileSync } from "node:fs";
           const { acquireBuildLock } = await import(${JSON.stringify(moduleUrl)});
           acquireBuildLock(${JSON.stringify(f.checkout)});
           writeFileSync(${JSON.stringify(ready)}, "");
           setInterval(() => {}, 1000);`],
        { ...options, env: { PATH: "/usr/bin:/bin" } });
      } finally {
        clearInterval(watcher);
      }
    };
    const result = await runApplyBuild({ ...deps(f, plan, { calls: [] }), run, signal: stop.signal });
    expect(result).toMatchObject({ ok: false, step: "build", detail: expect.stringMatching(/told to stop; pnpm run build's process group was killed; the build lock it left was removed/u) });
    expect(existsSync(join(f.checkout, ".mono-agent-build.lock"))).toBe(false);
    // The documented recovery (a manual root build) can take the lock again.
    const provenance = await import(moduleUrl) as { acquireBuildLock(repo: string): unknown; releaseBuildLock(repo: string, lock: unknown): void };
    provenance.releaseBuildLock(f.checkout, provenance.acquireBuildLock(f.checkout));
  });
});

describe("hold file stays outside the checkout", () => {
  it("writes the hold only under the private update state directory", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.publish("feat: newer main");
    await runApplyBuild(deps(f, await planFor(f), { calls: [] }));
    expect(readFileSync(join(f.home, ".mono-agent", "updates", "apply-hold.json"), "utf8")).toContain(f.checkout);
  });
});

describe("in-place build — corrections", () => {
  const opLabel = "com.mono-agent.alpha-0123abcd";
  const agentPlan = async (f: UpdateFixture): Promise<ApplyPlan> =>
    ({ ...await planFor(f), cohort: [{ id: "a", kind: "agent" as const, label: opLabel, helperSourceGuard: true }] });

  /** A real on-disk journal (operation lock and all), optionally rejecting the Nth mutation once. */
  async function diskJournal(f: UpdateFixture, plan: ApplyPlan, rejectCall?: number) {
    const paths = updatePaths(f.home);
    await writeApplyJournal(paths, runningJournal(plan));
    let calls = 0;
    const mutate = async (change: (journal: ApplyJournal) => ApplyJournal): Promise<ApplyJournal> => {
      calls += 1;
      if (calls === rejectCall) throw new Error("injected journal write failure");
      return await mutateApplyJournalLocked(paths, plan.operationId, change, 2_000);
    };
    return { paths, mutate };
  }

  it("passes mutation-safe git config and never overwrites an ignored file the target starts tracking", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    const before = f.git(f.checkout, "rev-parse", "HEAD");
    f.publish("feat: track local.conf", { "local.conf": "upstream\n" });
    writeFileSync(join(f.checkout, ".git", "info", "exclude"), "local.conf\n");
    writeFileSync(join(f.checkout, "local.conf"), "owner's only copy\n");
    const seen: string[][] = [];
    const git = f.env().git!;
    const run = deps(f, await planFor(f), { calls: [] }, { git: async (args, options) => { seen.push([...args]); return await git(args, options); } });
    expect(await runApplyBuild(run)).toMatchObject({ ok: false, step: "checkout" });
    expect(readFileSync(join(f.checkout, "local.conf"), "utf8")).toBe("owner's only copy\n");
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(before);
    const merge = seen.find((args) => args.includes("merge"))!;
    expect(merge.slice(0, 4)).toEqual(["-c", "merge.autostash=false", "-c", "submodule.recurse=false"]);
    expect(merge).toContain("--no-overwrite-ignore");
  });

  it("re-proves the exact checkout after a real competing drain and under the build lock", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    const before = f.git(f.checkout, "rev-parse", "HEAD");
    f.writeMarker(before);
    f.publish("feat: newer main");
    const plan = await agentPlan(f);
    const { paths, mutate } = await diskJournal(f, plan);
    const agent = { label: opLabel, paths: launchdPathsFor(opLabel, f.home) };
    const competitor = await acquireFilesystemLifecycleLock(agent, { purpose: "lifecycle" });
    expect(competitor).toBeDefined();
    let drained = false;
    let drainEntered!: () => void;
    const waitingOnHelper = new Promise<void>((resolve) => { drainEntered = resolve; });
    const final = runPlannedApply({
      ...deps(f, plan, { calls: [] }),
      mutate,
      drain: async (label, timeoutMs) => {
        drainEntered();
        const release = await acquireFilesystemLifecycleLock({ label, paths: launchdPathsFor(label, f.home) }, { purpose: "lifecycle", waitTimeoutMs: timeoutMs });
        drained = release !== undefined;
        await release?.();
        return drained;
      },
    });
    // While the updater waits on the helper's lock (synchronized on the drain
    // itself, not a sleep): the hold is already written, and the owner
    // switches branch (same commit). The competitor is released and the run
    // awaited on every path, so nothing outlives the fixture.
    let holdWhileDraining: string | undefined;
    try {
      await waitingOnHelper;
      holdWhileDraining = (await readUpdateHoldRecord(paths)).kind;
      f.git(f.checkout, "checkout", "-q", "-b", "elsewhere");
    } finally {
      await competitor!();
    }
    const journal = await final;
    expect(holdWhileDraining).toBe("valid");
    expect(drained).toBe(true);
    expect(journal).toMatchObject({ state: "terminal", outcome: { result: "failed" } });
    expect(journal.phases.find((entry) => entry.name === "build:failed")?.detail).toBe("verify-plan: the checkout's branch changed since the preflight");
    expect(journal.outcome?.detail).toContain("Nothing was changed");
    const onDisk = await readApplyJournal(paths);
    expect(onDisk.kind === "valid" && onDisk.journal.state).toBe("terminal");
    expect((await readUpdateHoldRecord(paths)).kind).toBe("absent");
    expect(existsSync(join(f.checkout, ".mono-agent-build.lock"))).toBe(false);
    // Nothing was touched: the old marker still attests the old commit; neither branch moved.
    expect((await readBuildAttestation(f.checkout)).attestation).toMatchObject({ state: "attested", commit: before });
    expect(f.git(f.checkout, "rev-parse", "refs/heads/main")).toBe(before);
    expect(f.git(f.checkout, "rev-parse", "refs/heads/elsewhere")).toBe(before);
  });

  it("ends deliberately when a journal write fails after a successful git step: lock released, hold cleared, helper guard refuses", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const target = f.publish("feat: newer main");
    const plan = await planFor(f);
    // Mutations: 1 verified-plan, 2 hold, 3 checkout (rejected), 4 terminal.
    const { paths, mutate } = await diskJournal(f, plan, 3);
    const journal = await runPlannedApply({ ...deps(f, plan, { calls: [] }), mutate });
    expect(journal.state).toBe("terminal");
    expect(journal.phases.find((entry) => entry.name === "build:failed")?.detail).toBe("checkout: injected journal write failure");
    expect(journal.outcome?.detail).toContain("invalid build marker");
    expect(f.git(f.checkout, "rev-parse", "HEAD")).toBe(target);
    expect(existsSync(join(f.checkout, ".mono-agent-build.lock"))).toBe(false);
    expect((await readUpdateHoldRecord(paths)).kind).toBe("absent");
    expect((await readBuildAttestation(f.checkout)).attestation).toEqual({ state: "unattested", reason: "missing" });
    expect(await inspectMaintenanceSource(join(f.packageRoot, "dist", "cli.js"), f.home)).toMatchObject({ kind: "unavailable", reason: "build marker missing" });
  });

  it("a package-only app build after the root build: the preflight rebuilds, and a runner admitted before it stops nothing", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    const head = f.git(f.checkout, "rev-parse", "HEAD");
    f.writeMarker(head);
    const admitted = await planFor(f);
    expect(admitted.alreadyBuilt).toBe(true);
    // \`pnpm --dir packages/app build\` at the same clean HEAD: clear-build-identity.mjs removes the
    // app's stamp and dist is rewritten, while the root marker still names the commit.
    rmSync(join(f.packageRoot, "dist", "build-identity.json"));
    expect((await readBuildAttestation(f.checkout)).attestation).toMatchObject({ state: "attested", commit: head });
    // A new preflight no longer trusts the marker alone: it rebuilds.
    expect((await planFor(f)).alreadyBuilt).toBe(false);
    // The operation admitted before the package-only build fails attestation; the cutover never runs.
    const { mutate } = await diskJournal(f, admitted);
    let cutover = false;
    const journal = await runPlannedApply({ ...deps(f, admitted, { calls: [] }), mutate, cutover: async () => { cutover = true; return { ok: true, restarted: 1, notRunning: 0, onTarget: 0 }; } });
    expect(cutover).toBe(false);
    expect(journal.outcome).toMatchObject({ result: "failed", detail: expect.stringMatching(/attest step failed: the built app carries no build identity stamp.*running services were not touched/u) });
  });

  it("an already-built re-run goes straight to the cutover; the hold stays through it and is cleared at the terminal write", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const plan = await planFor(f);
    expect(plan.alreadyBuilt).toBe(true);
    const { paths, mutate } = await diskJournal(f, plan);
    const observed: Observed = { calls: [] };
    let holdDuringCutover: string | undefined;
    const journal = await runPlannedApply({
      ...deps(f, plan, observed), mutate,
      cutover: async () => {
        holdDuringCutover = (await readUpdateHoldRecord(paths)).kind;
        expect((await readApplyJournal(paths)).kind === "valid" && (await readApplyJournal(paths) as { journal: ApplyJournal }).journal.state).toBe("running");
        return { ok: true, restarted: 2, notRunning: 1, onTarget: 1 };
      },
    });
    expect(observed.calls).toEqual([]);
    expect(holdDuringCutover).toBe("valid");
    expect(journal.state).toBe("terminal");
    expect(journal.outcome).toMatchObject({ result: "succeeded", detail: "Already built; 2 restarted onto the new build, 1 already on it, 1 not running (they use the new build when started)." });
    expect((await readUpdateHoldRecord(paths)).kind).toBe("absent");
  });

  it("a failed cutover fails the operation naming the service and still clears the hold; a failed build never reaches the cutover", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.publish("feat: newer main");
    const plan = await planFor(f);
    const { paths, mutate } = await diskJournal(f, plan);
    const journal = await runPlannedApply({
      ...deps(f, plan, { calls: [] }), mutate,
      cutover: async () => ({ ok: false, service: "com.mono-agent.bravo-0123abcd", restarted: 1,
        detail: "com.mono-agent.bravo-0123abcd: the restart failed: readiness. Later services were not restarted. 1 service was restarted onto the new build and keeps running it." }),
    });
    expect(journal.outcome).toMatchObject({ result: "failed", detail: expect.stringMatching(/^Built in place, but the restart failed — com\.mono-agent\.bravo-0123abcd: .* Run the update again to restart the rest\.$/u) });
    expect((await readUpdateHoldRecord(paths)).kind).toBe("absent");

    await clearUpdateHold(paths, plan.operationId);
    const g = fixture = track(createUpdateFixture());
    g.writePolicy();
    g.publish("feat: newer main");
    const failing = await planFor(g);
    const disk = await diskJournal(g, failing);
    let cutoverRan = false;
    const observed: Observed = { calls: [] };
    const failed = await runPlannedApply({ ...deps(g, failing, observed, { run: fakePnpm(g, observed, { build: 2 }) }), mutate: disk.mutate,
      cutover: async () => { cutoverRan = true; return { ok: true, restarted: 0, notRunning: 0, onTarget: 0 }; } });
    expect(failed.outcome?.result).toBe("failed");
    expect(cutoverRan).toBe(false);
    f.cleanup();
  });

  it("fails the build step when the checkout changes during install, and names a foreign complete build at attestation without removing it", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    const before = f.git(f.checkout, "rev-parse", "HEAD");
    f.publish("feat: newer main");
    const moving: BuildCommandRunner = async (argv, options) => {
      if (argv[2] === "install") f.git(f.checkout, "checkout", "-q", "--detach", before);
      return await fakePnpm(f, { calls: [] })(argv, options);
    };
    const first = await runApplyBuild(deps(f, await planFor(f), { calls: [] }, { run: moving }));
    expect(first).toMatchObject({ ok: false, step: "build" });
    expect(first.ok === false && first.detail).toContain("the checkout was changed during the update");

    // During the build: the owner checks out B and the root build truthfully attests B.
    f.git(f.checkout, "checkout", "-q", "main");
    await clearUpdateHold(updatePaths(f.home), "op-0123456789");
    const other = f.commitIn(f.work, "feat: other", {});
    f.git(f.work, "push", "-q", "origin", "main");
    f.git(f.checkout, "fetch", "-q", "origin", "main");
    const plan = await planFor(f);
    const switching: BuildCommandRunner = async (argv, options) => {
      if (argv[2] === "run") f.git(f.checkout, "checkout", "-q", "--detach", before);
      return await fakePnpm(f, { calls: [] })(argv, options);
    };
    const second = await runApplyBuild(deps(f, plan, { calls: [] }, { run: switching }));
    expect(plan.targetCommit).toBe(other);
    expect(second).toMatchObject({ ok: false, step: "attest", detail: `the checkout was changed during the update; it now holds a complete build of ${before.slice(0, 12)}` });
    expect((await readBuildAttestation(f.checkout)).attestation).toMatchObject({ state: "attested", commit: before, sourceState: "clean" });
  });

  it("treats a timeout as a failure even with exit code 0", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.publish("feat: newer main");
    const run: BuildCommandRunner = async () => ({ code: 0, stdout: "", stderr: "", timedOut: true, truncated: false });
    expect(await runApplyBuild(deps(f, await planFor(f), { calls: [] }, { run }))).toMatchObject({ ok: false, step: "install", detail: expect.stringContaining("timed out") });
  });

  it.skipIf(process.platform === "win32")("a stop signal kills the active child's process group and fails the step", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.publish("feat: newer main");
    const stop = new AbortController();
    let grandchild = 0;
    const run: BuildCommandRunner = async (_argv, options) => {
      setTimeout(() => stop.abort(), 300);
      const result = await runBoundedProcess("/bin/sh", ["-c", "sleep 30 & echo $!; wait"], { ...options, env: { PATH: "/usr/bin:/bin" } });
      grandchild = Number(result.stdout.trim());
      return result;
    };
    const started = Date.now();
    const result = await runApplyBuild(deps(f, await planFor(f), { calls: [] }, { run, signal: stop.signal }));
    expect(result).toMatchObject({ ok: false, step: "install", detail: expect.stringContaining("told to stop") });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(Number.isSafeInteger(grandchild) && grandchild > 0).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(() => process.kill(grandchild, 0)).toThrow();
    expect(existsSync(join(f.checkout, ".mono-agent-build.lock"))).toBe(false);
  });

  it("re-checks the version the pinned stable SHA declares", async () => {
    const f = fixture = track(createUpdateFixture());
    f.writePolicy();
    f.publish("feat: newer main");
    const plan = await planFor(f);
    expect(await reproveApplyPlan(f.env().git!, updatePaths(f.home), { ...plan, channel: "stable", targetVersion: "9.9.9" }))
      .toBe("the update policy changed since the preflight");
    f.writePolicy({ channel: "stable" });
    expect(await reproveApplyPlan(f.env().git!, updatePaths(f.home), { ...plan, channel: "stable", targetVersion: "9.9.9", currentBranch: "main" }))
      .toBe("the target commit does not declare the pinned release version");
  });
});

describe("status text is true per failed step", () => {
  it("says untouched before marker invalidation and invalid marker after", () => {
    for (const step of ["verify-plan", "tools", "hold", "drain", "lock"]) expect(buildFailureEffect(`${step}: x`)).toContain("Nothing was changed");
    for (const step of ["checkout", "install", "build"]) expect(buildFailureEffect(`${step}: x`)).toContain("invalid build marker");
    expect(buildFailureEffect("attest: x")).toContain("not attested");
  });
});
