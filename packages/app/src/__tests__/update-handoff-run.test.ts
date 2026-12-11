import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

import { afterEach, describe, expect, it } from "vitest";

import type { BuildCommandRunner } from "../service/update/apply-build.js";
import type { CutoverResult } from "../service/update/apply-cutover.js";
import { APPLY_JOURNAL_SCHEMA, readApplyJournal, summarizeApplyJournal, withApplyService, writeApplyJournal } from "../service/update/apply-journal.js";
import { renderApplyOperation } from "../cli/commands/update-command.js";
import { readConsoleApplyOperation } from "../service/update/console-apply.js";
import { CANARY_OUTPUT, expectNoCanary } from "./fixtures/credential-canaries.js";
import type { ApplyJournal } from "../service/update/apply-journal.js";
import { admitUpdaterJob, mutateApplyJournalLocked, reconcileEndedUpdater, UPDATER_LAUNCHD_LABEL } from "../service/update/apply-updater.js";
import { HANDOFF_PLAN_SCHEMA, handoffRevision } from "../service/update/handoff-plan.js";
import type { HandoffPlan, HandoffProgress } from "../service/update/handoff-plan.js";
import { claimRepo, claimSourceContainer, identityOf, reservationPaths, retireReservation } from "../service/update/handoff-reservation.js";
import { commitHandoff } from "../service/update/handoff-commit.js";
import { runHandoff } from "../service/update/handoff-run.js";
import type { HandoffRunDeps } from "../service/update/handoff-run.js";
import { managedCloneLayoutRefusal, managedClonePaths } from "../service/update/managed-clone.js";
import { ensurePrivateUpdatesDirectory, readUpdatePolicy, updatePaths } from "../service/update/policy.js";
import { adjacentNpmCli, pnpmLauncherDirectory, privatePnpmDirectory } from "../service/update/pnpm-toolchain.js";
import { fakePnpmMembers, packTarball, sha512Hex } from "./fixtures/pnpm-tarball.js";
import { createUpdateFixture, STARTING_VERSION } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

const created: UpdateFixture[] = [];
afterEach(() => {
  for (const f of created.splice(0)) f.cleanup();
});

const OP = "op-0123456789abcdef";
const AT = "2026-12-10T10:00:00.000Z";
const AGENT = { id: "svc_atlas", kind: "agent" as const, label: "com.mono-agent.atlas-0123abcd", helperSourceGuard: null };
const WEB = { id: "svc_web", kind: "web-console" as const, label: "com.mono-agent-web", helperSourceGuard: null };
/** The verified runner closure the first attempt launched (recorded in the move). */
const RUNNER = { nodePath: "/opt/example/node", entryPath: "/opt/example/runtimes/npm/dist/update-apply-runner-entry.js", launchProof: "proof" };

interface Host {
  readonly f: UpdateFixture;
  readonly plan: HandoffPlan;
  readonly npmRoot: string;
}

/** An npm host (fictional) whose installed release v0.27.1 is tagged on a trusted main that has moved on to 0.28.0. */
async function host(): Promise<Host> {
  const f = createUpdateFixture();
  created.push(f);
  const release = f.git(f.work, "rev-parse", "HEAD");
  f.git(f.work, "tag", "-a", "-m", "release", `v${STARTING_VERSION}`);
  f.git(f.work, "push", "-q", "origin", `v${STARTING_VERSION}`);
  const main = f.publish("feat: nightly", { "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version: "0.28.0" })}\n` });
  const paths = updatePaths(f.home);
  await ensurePrivateUpdatesDirectory(paths);
  const npmRoot = join(f.root, "global", "lib", "node_modules", "@mono-agent", "app");
  mkdirSync(join(npmRoot, "dist"), { recursive: true });
  writeFileSync(join(npmRoot, "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version: STARTING_VERSION })}\n`);
  writeFileSync(join(npmRoot, "dist", "cli.js"), "");
  f.writePolicy({
    schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: npmRoot, checkoutPath: undefined,
    channel: "nightly", allowConsoleApply: false, autoCheck: false,
  });
  const clone = managedClonePaths(f.home);
  const plan: HandoffPlan = {
    schema: HANDOFF_PLAN_SCHEMA, operationId: OP,
    npm: { packageRoot: npmRoot, cliPath: join(npmRoot, "dist", "cli.js"), version: STARTING_VERSION },
    clone: { repo: clone.repo, packageRoot: clone.packageRoot, cliPath: clone.cliPath },
    pins: { endpoint: f.upstream, installedVersion: STARTING_VERSION, tagObject: f.git(f.upstream, "rev-parse", `refs/tags/v${STARTING_VERSION}`), tagCommit: release, mainCommit: main },
    tools: { node: realpathSync(process.execPath), git: realpathSync("/usr/bin/git") },
    cohort: [AGENT, WEB], managedElsewhere: [], notRunning: [],
  };
  return { f, plan, npmRoot };
}

function journalFor(plan: HandoffPlan, progress: HandoffProgress, state: ApplyJournal["state"] = "running"): ApplyJournal {
  return {
    schema: APPLY_JOURNAL_SCHEMA, operationId: plan.operationId, checkoutPath: plan.clone.repo,
    target: { channel: "nightly", commit: plan.pins.mainCommit }, handoff: { plan, progress, runner: RUNNER },
    state, createdAt: AT, updatedAt: AT, phases: [{ name: "submitting", at: AT }, ...(state === "running" ? [{ name: "running" as const, at: AT }] : [])],
    services: [], updater: state === "running" ? { label: UPDATER_LAUNCHD_LABEL, pid: 4242, processStartedAt: "start-1" } : { label: UPDATER_LAUNCHD_LABEL },
    outcome: null,
  };
}

/** Fake pnpm: the root build publishes the provenance marker and the app stamp for HEAD, as the real one does. */
function fakeBuild(plan: HandoffPlan, f: UpdateFixture, calls: string[][], fail?: "install" | "build"): BuildCommandRunner {
  return async (argv, options) => {
    calls.push([...argv.slice(-3)]);
    const step = argv.includes("install") ? "install" : "build";
    if (step === fail) return { code: 1, stdout: "", stderr: "failed", timedOut: false, truncated: false };
    if (step === "build") {
      const commit = f.git(options.cwd, "rev-parse", "HEAD");
      writeFileSync(join(options.cwd, ".mono-agent-build.json"), `${JSON.stringify({
        schemaVersion: 2, gitSha: commit, completedAt: AT, nodeVersion: "24.15.0", nodeAbi: "137", sourceState: "clean",
        outputDigest: "a".repeat(64), dependencyDigest: "b".repeat(64),
      })}\n`, { mode: 0o600 });
      const dist = join(plan.clone.packageRoot, "dist");
      mkdirSync(join(dist, "service", "update"), { recursive: true });
      writeFileSync(join(dist, "cli.js"), "");
      writeFileSync(join(dist, "service", "update", "managed-clone-guard.js"), "");
      writeFileSync(join(dist, "build-identity.json"), `${JSON.stringify({ commit, sourceState: "clean" })}\n`);
    }
    return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
  };
}

function deps(h: Host, overrides: Partial<HandoffRunDeps> & { readonly calls?: string[][]; readonly fail?: "install" | "build" } = {}): HandoffRunDeps {
  const paths = updatePaths(h.f.home);
  return {
    paths,
    record: { plan: h.plan, progress: { stage: "admitted", attempt: 1 } },
    git: h.f.env().git!,
    run: fakeBuild(h.plan, h.f, overrides.calls ?? [], overrides.fail),
    now: () => new Date(AT),
    mutate: async (change) => await mutateApplyJournalLocked(paths, OP, change),
    cutover: async () => ({ ok: true, restarted: 2, notRunning: 0, onTarget: 0 }),
    commit: async () => await commitHandoff({ paths, operationId: OP, now: () => new Date(AT), mode: "runner" }),
    nodeVersion: "24.15.0",
    trustedUpstreams: [h.f.upstream],
    freeBytes: async () => ({ free: 100 * 1024 ** 3 }),
    resolveTools: async () => ({ node: h.plan.tools.node, pnpm: [h.plan.tools.node, "/opt/example/lib/pnpm.mjs"], pnpmVersion: "11.18.0", git: h.plan.tools.git }),
    ...overrides,
  };
}

/** Simulates the transfer stopping a member: its stop evidence was recorded under its lifecycle lock. */
async function touch(h: Host, state: "restarting" | "failed" | "new" = "failed", evidence = true): Promise<void> {
  await mutateApplyJournalLocked(updatePaths(h.f.home), OP, (journal) => withApplyService(journal, {
    id: AGENT.label, kind: "agent", label: AGENT.label, state, updatedAt: AT, wasRunning: true,
    ...(evidence ? { stoppedDefinition: "d".repeat(64) } : {}),
  }));
}

/** launchd for these tests: the updater job is absent (its attempt provably ended), bootstrap succeeds. */
const launchd = async (args: readonly string[]) => (args[0] === "print"
  ? { code: 113, stdout: "", stderr: "Could not find service" }
  : { code: 0, stdout: "", stderr: "" });

describe("first move to the managed clone — happy path and commit", () => {
  it("creates, builds and attests the clone before the transfer, then binds the policy keeping opt-outs", async () => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    await writeApplyJournal(paths, journalFor(h.plan, { stage: "admitted", attempt: 1 }));
    const calls: string[][] = [];
    const order: string[] = [];
    const final = await runHandoff(deps(h, {
      calls,
      cutover: async ({ retry }) => {
        order.push(`cutover retry=${retry.join(",")}`);
        // Everything is built and attested before the first stop.
        expect(existsSync(join(h.plan.clone.repo, ".mono-agent-build.json"))).toBe(true);
        expect((await readUpdatePolicy(paths)).kind === "valid" && (await readUpdatePolicy(paths) as { policy: { sourceKind: string } }).policy.sourceKind).toBe("npm-install");
        return { ok: true, restarted: 2, notRunning: 0, onTarget: 0 };
      },
    }));
    expect(final).toMatchObject({ state: "terminal", outcome: { result: "succeeded" } });
    expect(order).toEqual(["cutover retry="]);
    expect(calls.map((argv) => argv.join(" "))).toEqual([
      "install --frozen-lockfile --config.confirmModulesPurge=false", "/opt/example/lib/pnpm.mjs run build",
    ]);
    expect(final.phases.map((phase) => phase.name)).toEqual([
      "submitting", "running", "handoff:reserved", "handoff:published", "handoff:built", "handoff:commit-intent", "handoff:committed", "terminal",
    ]);
    const policy = await readUpdatePolicy(paths);
    expect(policy).toMatchObject({ kind: "valid", policy: {
      sourceKind: "updater-managed-clone", packageRoot: h.plan.clone.packageRoot, checkoutPath: h.plan.clone.repo, channel: "nightly",
      allowConsoleApply: false, autoCheck: false, trustedUpstreams: [h.f.upstream],
    } });
    // The clone is exactly the pin on local main, in the proven private layout, and nothing else is left in source/.
    expect(h.f.git(h.plan.clone.repo, "rev-parse", "HEAD")).toBe(h.plan.pins.mainCommit);
    expect(h.f.git(h.plan.clone.repo, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(await managedCloneLayoutRefusal(h.f.home, h.f.env().git)).toBeUndefined();
    expect(readFileSync(join(h.f.home, ".mono-agent", "updates", "source", "repo", "packages", "app", "package.json"), "utf8")).toContain("0.28.0");
    // The npm install was never touched.
    expect(readFileSync(join(h.npmRoot, "package.json"), "utf8")).toContain(STARTING_VERSION);
  });
});

/** A pre-stop failure frees source and preserves the partial checkout. */
function expectSetAside(h: { readonly f: { readonly home: string }; readonly plan: HandoffPlan }, journal: ApplyJournal): void {
  const paths = reservationPaths(h.f.home);
  expect(existsSync(paths.source)).toBe(false);
  expect(existsSync(join(paths.discarded, h.plan.operationId, "repo"))).toBe(true);
  expect(journal.outcome?.detail).toContain("moved aside");
  expect(journal.outcome?.detail).toContain("Retry the move");
}

describe("first move — failures before any stop end it with nothing changed", () => {
  it("sets its own clone aside when the build fails, then prunes it after the next failure", async () => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    await writeApplyJournal(paths, journalFor(h.plan, { stage: "admitted", attempt: 1 }));
    let transferred = false;
    const final = await runHandoff(deps(h, { fail: "build", cutover: async () => { transferred = true; return { ok: true, restarted: 0, notRunning: 0, onTarget: 0 }; } }));
    expect(transferred).toBe(false);
    expect(final).toMatchObject({ state: "terminal", outcome: { result: "failed", detail: expect.stringContaining("before any service was stopped") } });
    expect(final.phases.some((phase) => phase.name === "handoff:failed" && phase.detail?.startsWith("build-failed:"))).toBe(true);
    expectSetAside(h, final);
    const next = { ...h.plan, operationId: "op-abcdef0123456789" };
    await writeApplyJournal(paths, journalFor(next, { stage: "admitted", attempt: 1 }));
    const failedAgain = await runHandoff(deps({ ...h, plan: next }, {
      fail: "build",
      mutate: async (change) => await mutateApplyJournalLocked(paths, next.operationId, change),
    }));
    expectSetAside({ ...h, plan: next }, failedAgain);
    expect(readdirSync(reservationPaths(h.f.home).discarded)).toEqual([next.operationId]);
    expect(await readUpdatePolicy(paths)).toMatchObject({ kind: "valid", policy: { sourceKind: "npm-install" } });
  });

  it("a pnpm that cannot be installed ends the move before any stop, after the clone and before the build", async () => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    await writeApplyJournal(paths, journalFor(h.plan, { stage: "admitted", attempt: 1 }));
    // A runtime whose Node has no npm next to it, and no compatible host pnpm: the private copy cannot be installed.
    const bin = join(h.f.root, "runtime", "bin");
    mkdirSync(bin, { recursive: true });
    const node = join(bin, "node");
    symlinkSync(process.execPath, node);
    const calls: string[][] = [];
    let transferred = false;
    const final = await runHandoff(deps(h, {
      calls,
      resolveTools: async (_checkout, pin) => ({ node, git: h.plan.tools.git, pnpmVersion: pin.version, pnpm: [node, privatePnpmDirectory(paths, { version: pin.version, sha512: "d".repeat(128) })] }),
      cutover: async () => { transferred = true; return { ok: true, restarted: 0, notRunning: 0, onTarget: 0 }; },
    }));
    expect(transferred).toBe(false);
    expect(calls).toEqual([]);
    expect(final.phases.find((phase) => phase.name === "handoff:failed")?.detail).toMatch(/^tool-unavailable: No npm was found next to this Node/u);
    expect(final.outcome?.detail).toContain("before any service was stopped");
    expectSetAside(h, final);
    expect(await readUpdatePolicy(paths)).toMatchObject({ kind: "valid", policy: { sourceKind: "npm-install" } });
  });

  it("keeps npm's provisioning output and pnpm's install output out of every sink, and the console sees only a typed cause (credential canaries)", async () => {
    for (const step of ["npm", "install"] as const) {
      const h = await host();
      const paths = updatePaths(h.f.home);
      await writeApplyJournal(paths, journalFor(h.plan, { stage: "admitted", attempt: 1 }));
      const bin = join(h.f.root, "runtime", "bin");
      mkdirSync(bin, { recursive: true });
      const node = join(bin, "node");
      symlinkSync(process.execPath, node);
      mkdirSync(dirname(adjacentNpmCli(node)), { recursive: true });
      writeFileSync(adjacentNpmCli(node), "// fictional npm\n");
      const notes: string[] = [];
      const final = await runHandoff(deps(h, {
        note: (message) => { notes.push(message); },
        ...(step === "npm" ? {
          resolveTools: async (_checkout, pin) => ({ node, git: h.plan.tools.git, pnpmVersion: pin.version, pnpm: [node, privatePnpmDirectory(paths, { version: pin.version, sha512: "d".repeat(128) })] }),
        } : {}),
        // npm pack (provisioning) or pnpm install prints credentials and fails.
        run: async () => ({ code: 1, ...CANARY_OUTPUT, timedOut: false, truncated: false }),
      }));
      expect(final.outcome?.result).toBe("failed");
      expect(final.phases.find((phase) => phase.name === "handoff:failed")?.detail).toMatch(step === "npm" ? /^tool-unavailable: npm could not download pnpm/u : /^build-failed: pnpm install exited 1/u);
      const summary = summarizeApplyJournal({ kind: "valid", journal: final });
      const operation = await readConsoleApplyOperation({ ...h.f.env({ packageRoot: h.npmRoot }), platform: "darwin" });
      expect(operation).toMatchObject({ kind: "move", result: "failed", failure: { code: step === "npm" ? "build_tool_unavailable" : "build_failed" } });
      expectNoCanary({ journal: final, summary, cli: renderApplyOperation(summary), console: operation }, notes);
      expect(JSON.stringify(operation)).not.toContain(h.f.root);
    }
  });

  it("installs the pinned private pnpm before the build and builds with it", async () => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    await writeApplyJournal(paths, journalFor(h.plan, { stage: "admitted", attempt: 1 }));
    const bin = join(h.f.root, "runtime", "bin");
    mkdirSync(bin, { recursive: true });
    const node = join(bin, "node");
    symlinkSync(process.execPath, node);
    mkdirSync(dirname(adjacentNpmCli(node)), { recursive: true });
    writeFileSync(adjacentNpmCli(node), "// fictional npm\n");
    const tarball = packTarball(fakePnpmMembers("11.18.0"));
    const pin = { version: "11.18.0", sha512: sha512Hex(tarball) };
    const calls: string[][] = [];
    const build = fakeBuild(h.plan, h.f, calls);
    const launchers: string[] = [];
    const final = await runHandoff(deps(h, {
      resolveTools: async () => ({ node, git: h.plan.tools.git, pnpmVersion: pin.version, pnpm: [node, privatePnpmDirectory(paths, pin)] }),
      run: async (argv, options) => {
        if (argv[2] === "pack") {
          calls.push(["npm", "pack", argv[3]!]);
          writeFileSync(join(argv[argv.indexOf("--pack-destination") + 1]!, "pnpm-11.18.0.tgz"), tarball);
          return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
        }
        launchers.push(options.env.PATH!.split(":")[0]!);
        expect(argv.slice(0, 2)).toEqual([node, join(privatePnpmDirectory(paths, pin), "package", "bin", "pnpm.mjs")]);
        return await build(argv, options);
      },
    }));
    expect(final).toMatchObject({ state: "terminal", outcome: { result: "succeeded" } });
    expect(calls[0]).toEqual(["npm", "pack", "pnpm@11.18.0"]);
    expect(launchers).toEqual([pnpmLauncherDirectory(paths, OP), pnpmLauncherDirectory(paths, OP)]);
    expect(existsSync(pnpmLauncherDirectory(paths, OP))).toBe(false);
  });

  it("refuses an occupied managed checkout location and leaves it as it was", async () => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    await writeApplyJournal(paths, journalFor(h.plan, { stage: "admitted", attempt: 1 }));
    const source = join(h.f.home, ".mono-agent", "updates", "source");
    mkdirSync(source, { mode: 0o700 });
    writeFileSync(join(source, "owner-notes.txt"), "mine\n");
    const final = await runHandoff(deps(h));
    expect(final.phases.find((phase) => phase.name === "handoff:failed")?.detail).toMatch(/^managed-clone-path-unsafe:/u);
    expect(readFileSync(join(source, "owner-notes.txt"), "utf8")).toBe("mine\n");
  });

  it("refuses a tip that moved since the confirmation, setting the partial clone aside", async () => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    await writeApplyJournal(paths, journalFor({ ...h.plan, pins: { ...h.plan.pins, mainCommit: h.plan.pins.tagCommit } }, { stage: "admitted", attempt: 1 }));
    const moved = await runHandoff(deps({ ...h, plan: { ...h.plan, pins: { ...h.plan.pins, mainCommit: h.plan.pins.tagCommit } } }, {
      record: { plan: { ...h.plan, pins: { ...h.plan.pins, mainCommit: h.plan.pins.tagCommit } }, progress: { stage: "admitted", attempt: 1 } },
    }));
    expect(moved.phases.find((phase) => phase.name === "handoff:failed")?.detail).toMatch(/^target-moved:/u);
    expectSetAside(h, moved);
  });
});

describe("first move — a failure never undoes a durable commit, and an unreadable journal authorizes no cleanup", () => {
  it("leaves a durable commit intent (policy already bound) for reconciliation instead of removing the enrolled clone", async () => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    await writeApplyJournal(paths, journalFor(h.plan, { stage: "admitted", attempt: 1 }));
    const final = await runHandoff(deps(h, {
      // Nothing was running, so nothing was touched; the commit binds the policy and then fails to end the journal.
      cutover: async () => ({ ok: true, restarted: 0, notRunning: 2, onTarget: 0 }),
      commit: async () => {
        await mutateApplyJournalLocked(paths, OP, (journal) => ({
          ...journal, handoff: { plan: journal.handoff!.plan, progress: { ...journal.handoff!.progress, stage: "commit-intent" } },
        }));
        h.f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "updater-managed-clone", packageRoot: h.plan.clone.packageRoot, checkoutPath: h.plan.clone.repo, channel: "nightly" });
        throw new Error("the terminal journal write failed");
      },
    }));
    expect(final).toMatchObject({ state: "running", handoff: { progress: { stage: "commit-intent" } } });
    expect(existsSync(join(h.plan.clone.repo, ".git"))).toBe(true);
    // Reconciliation finishes it once launchd proves the attempt ended.
    expect(await reconcileEndedUpdater({ paths, runner: launchd, uid: 501, now: () => new Date(AT) })).toEqual({ kind: "ok" });
    expect(await readApplyJournal(paths)).toMatchObject({ kind: "valid", journal: { state: "terminal", outcome: { result: "succeeded" } } });
    expect(existsSync(join(h.plan.clone.repo, ".git"))).toBe(true);
  });

  it("removes nothing when the journal is unreadable at the failure", async () => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    await writeApplyJournal(paths, journalFor(h.plan, { stage: "admitted", attempt: 1 }));
    const failing = fakeBuild(h.plan, h.f, [], "build");
    await expect(runHandoff(deps(h, {
      run: async (argv, options) => {
        if (argv.includes("build")) writeFileSync(join(paths.directory, "apply-journal.json"), "{ not json", { mode: 0o600 });
        return await failing(argv, options);
      },
    }))).rejects.toThrow(/could not be proved, so nothing was cleaned up/u);
    expect(existsSync(join(h.plan.clone.repo, ".git"))).toBe(true);
  });
});

describe("first move — failures after a stop leave it resumable, and a resume finishes it", () => {
  it("keeps the move resumable after a failed transfer, then resumes with the same pin, cohort and stopped members", async () => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    await writeApplyJournal(paths, journalFor(h.plan, { stage: "admitted", attempt: 1 }));
    const failed = await runHandoff(deps(h, {
      cutover: async (): Promise<CutoverResult> => {
        await touch(h, "failed");
        return { ok: false, detail: "atlas: the restart failed", restarted: 0 };
      },
    }));
    expect(failed).toMatchObject({ state: "resumable", outcome: null, updater: { label: UPDATER_LAUNCHD_LABEL } });
    expect(failed.handoff?.progress.stage).toBe("transferring");
    expect(existsSync(h.plan.clone.repo)).toBe(true);
    expect(await readUpdatePolicy(paths)).toMatchObject({ policy: { sourceKind: "npm-install" } });
    // Nothing else may start, and the policy cannot be changed, until it is resumed.
    const other = await admitUpdaterJob({
      paths, runner: launchd, uid: 501, now: () => new Date(AT), operationId: "op-fedcba9876543210", checkoutPath: h.plan.clone.repo,
      launch: { nodePath: "/opt/example/node", entryPath: "/opt/example/runner.js", launchProof: "proof" },
      handoff: { ...h.plan, operationId: "op-fedcba9876543210" }, writePrivateFile: async () => undefined, policyLocked: true,
    });
    expect(other).toMatchObject({ kind: "refused", reason: "handoff-recovery-required" });

    // A stale or replayed confirmation is refused.
    const verified: unknown[] = [];
    const plists: string[] = [];
    const resumeInput = {
      paths, runner: launchd, uid: 501, now: () => new Date(AT), operationId: OP, checkoutPath: h.plan.clone.repo, policyLocked: true,
      verifyRunner: async (runner: unknown) => { verified.push(runner); }, writePrivateFile: async (_path: string, contents: string) => { plists.push(contents); },
    };
    const stale = await admitUpdaterJob({ ...resumeInput, resume: { revision: "2026-01-01T00:00:00.000Z" } });
    expect(stale).toMatchObject({ kind: "refused", reason: "resume-stale" });
    // The npm install is gone (uninstalled or upgraded mid-move): the resume still relaunches the recorded, re-verified runner.
    rmSync(h.npmRoot, { recursive: true });
    const resumed = await admitUpdaterJob({ ...resumeInput, resume: { revision: handoffRevision(failed) } });
    expect(resumed).toMatchObject({ kind: "submitted" });
    expect(verified).toEqual([RUNNER]);
    expect(plists.at(-1)).toContain(RUNNER.entryPath);
    const submitted = await readApplyJournal(paths);
    expect(submitted).toMatchObject({ kind: "valid", journal: { state: "submitting", handoff: { progress: { attempt: 2, stage: "transferring" } } } });
    const replay = await admitUpdaterJob({ ...resumeInput, resume: { revision: handoffRevision(failed) } });
    expect(replay).toMatchObject({ kind: "refused" });

    // The resumed attempt (authenticated: running) transfers again from the recorded clone.
    const journal = (submitted as { journal: ApplyJournal }).journal;
    await writeApplyJournal(paths, { ...journal, state: "running", updater: { label: UPDATER_LAUNCHD_LABEL, pid: 4343, processStartedAt: "start-2" } });
    const retries: string[][] = [];
    const calls: string[][] = [];
    const done = await runHandoff(deps(h, {
      calls,
      record: journal.handoff!,
      cutover: async ({ retry }) => { retries.push([...retry]); return { ok: true, restarted: 1, notRunning: 0, onTarget: 1 }; },
    }));
    expect(done).toMatchObject({ state: "terminal", outcome: { result: "succeeded" } });
    expect(retries).toEqual([[AGENT.label]]);
    // No second fetch or build on resume.
    expect(calls).toEqual([]);
    expect(await readUpdatePolicy(paths)).toMatchObject({ policy: { sourceKind: "updater-managed-clone" } });
  });
});

describe("first move — admission under the policy lock and the retained runner", () => {
  const launch = { nodePath: "/opt/example/node", entryPath: "/opt/example/runner.js", launchProof: "proof" };
  const base = (h: Host) => ({
    paths: updatePaths(h.f.home), runner: launchd, uid: 501, now: () => new Date(AT), operationId: OP, checkoutPath: h.plan.clone.repo,
    writePrivateFile: async () => undefined, policyLocked: true,
  });

  it("is refused outside the policy lock, and records the first runner in the move", async () => {
    const h = await host();
    await expect(admitUpdaterJob({ ...base(h), policyLocked: false, launch, handoff: h.plan })).rejects.toThrow(/under the policy lock/u);
    expect(await admitUpdaterJob({ ...base(h), launch, handoff: h.plan })).toMatchObject({ kind: "submitted" });
    expect(await readApplyJournal(updatePaths(h.f.home))).toMatchObject({ kind: "valid", journal: { handoff: { runner: launch } } });
  });

  it.each([
    ["the policy moved to stable", { channel: "stable" }, /no longer on nightly/u],
    ["the policy enrolls another install", { packageRoot: "/opt/example/other/node_modules/@mono-agent/app" }, /no longer enrolls this npm installation/u],
    ["the pinned endpoint is no longer trusted first", { trustedUpstreams: ["https://github.com/example/fork.git"] }, /no longer trusts the upstream/u],
  ])("re-proves the enrollment under the locks: refused when %s", async (_name, change, detail) => {
    const h = await host();
    h.f.writePolicy({
      schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: h.npmRoot, checkoutPath: undefined,
      channel: "nightly", trustedUpstreams: [h.f.upstream], ...change,
    });
    expect(await admitUpdaterJob({ ...base(h), launch, handoff: h.plan })).toMatchObject({ kind: "refused", reason: "policy-changed", detail: expect.stringMatching(detail) });
    expect(await readApplyJournal(updatePaths(h.f.home))).toMatchObject({ kind: "absent" });
  });

  it("refuses a resume whose recorded runner no longer verifies, and resumes an attempt this admission proves ended", async () => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    const ended = { ...journalFor(h.plan, { stage: "published", attempt: 1, reservation: { source: "1:1", repo: "1:2", gitDir: "1:3" } }),
      services: [{ id: AGENT.label, kind: "agent" as const, label: AGENT.label, state: "failed" as const, updatedAt: AT, stoppedDefinition: "d".repeat(64) }] };
    await writeApplyJournal(paths, ended);
    // The owner confirmed the revision status showed for the ended (still `running`) attempt.
    const revision = handoffRevision(ended);
    const broken = await admitUpdaterJob({ ...base(h), resume: { revision }, verifyRunner: async () => { throw new Error("marker digest mismatch"); } });
    expect(broken).toMatchObject({ kind: "refused", reason: "submission-failed", detail: expect.stringMatching(/runner closure is no longer intact/u) });
    // Reconciliation recorded it resumable meanwhile; the confirmed revision of the ended attempt still resumes it once.
    await writeApplyJournal(paths, ended);
    expect(await admitUpdaterJob({ ...base(h), resume: { revision }, verifyRunner: async () => undefined })).toMatchObject({ kind: "submitted" });
  });
});

describe("first move — crash recovery by the reconciler (launchd proves the attempt ended)", () => {
  async function crashedAt(h: Host, stage: "source" | "claimed" | "published"): Promise<HandoffProgress> {
    const paths = reservationPaths(h.f.home);
    const source = await claimSourceContainer(paths);
    if (stage === "source") return { stage: "reserved", attempt: 1, reservation: { source } };
    const repo = await claimRepo(paths, source);
    if (stage === "claimed") return { stage: "reserved", attempt: 1, reservation: { source, repo } };
    mkdirSync(join(paths.repo, ".git"));
    writeFileSync(join(paths.repo, "README.md"), "fetched\n");
    return { stage: "published", attempt: 1, reservation: { source, repo, gitDir: identityOf(lstatSync(join(paths.repo, ".git"))) } };
  }

  it("never removes a source it did not record creating (a crash right after the mkdir): it reports it", async () => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    await claimSourceContainer(reservationPaths(h.f.home));
    await writeApplyJournal(paths, journalFor(h.plan, { stage: "admitted", attempt: 1 }));
    expect(await reconcileEndedUpdater({ paths, runner: launchd, uid: 501, now: () => new Date(AT) })).toEqual({ kind: "ok" });
    expect(await readApplyJournal(paths)).toMatchObject({ kind: "valid", journal: { state: "terminal", outcome: {
      result: "abandoned", detail: expect.stringMatching(/did not record creating the managed checkout location/u) } } });
    expect(existsSync(join(h.f.home, ".mono-agent", "updates", "source"))).toBe(true);
  });

  it.each(["source", "claimed", "published"] as const)("retires exactly its recorded reservation after a crash before any stop (%s)", async (stage) => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    await writeApplyJournal(paths, journalFor(h.plan, await crashedAt(h, stage)));
    expect(await reconcileEndedUpdater({ paths, runner: launchd, uid: 501, now: () => new Date(AT) })).toEqual({ kind: "ok" });
    const read = await readApplyJournal(paths);
    expect(read).toMatchObject({ kind: "valid", journal: { state: "terminal", outcome: { result: "abandoned" } } });
    // Only an empty recorded container is removed; a recorded checkout is set aside, never deleted.
    if (stage === "source") expect(existsSync(join(h.f.home, ".mono-agent", "updates", "source"))).toBe(false);
    else expectSetAside(h, (read as { journal: ApplyJournal }).journal);
    expect(await readUpdatePolicy(paths)).toMatchObject({ policy: { sourceKind: "npm-install" } });
  });

  it("reconciles an abandoned reservation without pruning an older discard from the console/CLI process", async () => {
    const h = await host();
    const reservation = reservationPaths(h.f.home);
    const older = "op-earlier-failure";
    const prior = await crashedAt(h, "published");
    expect(await retireReservation(reservation, prior.reservation, older)).toMatchObject({ kind: "set-aside" });
    await writeApplyJournal(reservation.state, journalFor(h.plan, await crashedAt(h, "published")));
    expect(await reconcileEndedUpdater({ paths: reservation.state, runner: launchd, uid: 501, now: () => new Date(AT) })).toEqual({ kind: "ok" });
    expect(existsSync(reservation.source)).toBe(false);
    for (const id of [older, OP]) {
      expect(readFileSync(join(reservation.discarded, id, "repo", "README.md"), "utf8")).toBe("fetched\n");
    }
  });

  it("keeps a move resumable after a crash around the first stop", async () => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    const progress = await crashedAt(h, "published");
    await writeApplyJournal(paths, journalFor(h.plan, { ...progress, stage: "transferring", build: { pnpm: ["/opt/example/pnpm"], pnpmVersion: "11.18.0", targetVersion: "0.28.0" } }));
    await touch(h, "restarting");
    await reconcileEndedUpdater({ paths, runner: launchd, uid: 501, now: () => new Date(AT) });
    expect(await readApplyJournal(paths)).toMatchObject({ kind: "valid", journal: { state: "resumable" } });
    expect(existsSync(h.plan.clone.repo)).toBe(true);
  });

  it("treats a restart that never got its lifecycle lock (no stop evidence) as nothing stopped: it ends and sets its clone aside", async () => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    const progress = await crashedAt(h, "published");
    await writeApplyJournal(paths, journalFor(h.plan, { ...progress, stage: "transferring", build: { pnpm: ["/opt/example/pnpm"], pnpmVersion: "11.18.0", targetVersion: "0.28.0" } }));
    // `restarting` and `wasRunning` are written before the lock; without stop evidence nothing was stopped.
    await touch(h, "restarting", false);
    await reconcileEndedUpdater({ paths, runner: launchd, uid: 501, now: () => new Date(AT) });
    const read = await readApplyJournal(paths);
    expect(read).toMatchObject({ kind: "valid", journal: { state: "terminal", outcome: { result: "abandoned" } } });
    expectSetAside(h, (read as { journal: ApplyJournal }).journal);
  });

  it.each([false, true])("finishes an interrupted commit on either side of the policy write (policy already written: %s)", async (written) => {
    const h = await host();
    const paths = updatePaths(h.f.home);
    const progress = await crashedAt(h, "published");
    await writeApplyJournal(paths, journalFor(h.plan, { ...progress, stage: "commit-intent", build: { pnpm: ["/opt/example/pnpm"], pnpmVersion: "11.18.0", targetVersion: "0.28.0" } }));
    await touch(h, "new");
    if (written) {
      h.f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "updater-managed-clone", packageRoot: h.plan.clone.packageRoot, checkoutPath: h.plan.clone.repo, channel: "nightly" });
    }
    expect(await reconcileEndedUpdater({ paths, runner: launchd, uid: 501, now: () => new Date(AT) })).toEqual({ kind: "ok" });
    expect(await readApplyJournal(paths)).toMatchObject({ kind: "valid", journal: { state: "terminal", outcome: { result: "succeeded" } } });
    expect(await readUpdatePolicy(paths)).toMatchObject({ policy: { sourceKind: "updater-managed-clone", checkoutPath: h.plan.clone.repo } });
  });
});
