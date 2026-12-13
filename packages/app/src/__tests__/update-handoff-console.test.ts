import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { WebHostUpdateApplyRequest } from "@mono-agent/web";

import { renderUpdateReport } from "../cli/commands/update-command.js";
import { APPLY_JOURNAL_SCHEMA, applyPaths, withApplyPhase, writeApplyJournal } from "../service/update/apply-journal.js";
import type { ApplyJournal } from "../service/update/apply-journal.js";
import { UPDATER_LAUNCHD_LABEL } from "../service/update/apply-updater.js";
import { UPDATE_RUNNER_INCOMPATIBLE_DETAIL, UpdateRunnerIncompatibleError } from "../service/update/apply-runner-launch.js";
import { applyFromConsole, readConsoleApplyOperation } from "../service/update/console-apply.js";
import { PUBLIC_BLOCKERS } from "../service/update/readiness-messages.js";
import { HANDOFF_PLAN_SCHEMA, handoffRevision } from "../service/update/handoff-plan.js";
import type { HandoffPlan } from "../service/update/handoff-plan.js";
import { runUpdatePreflight } from "../service/update/handoff-preflight.js";
import { changeUpdatePolicy, MOVE_LOCATION_OCCUPIED_MESSAGE, readHostUpdateStatus, runHostUpdateCheck } from "../service/update/host-update.js";
import { claimRepo, claimSourceContainer, reservationPaths } from "../service/update/handoff-reservation.js";
import { managedClonePaths } from "../service/update/managed-clone.js";
import { ensurePrivateUpdatesDirectory, updatePaths, withUpdateLock } from "../service/update/policy.js";
import type { HostUpdateReport } from "../service/update/types.js";
import { createUpdateFixture, STARTING_VERSION } from "./fixtures/update-check-fixture.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

const at = "2030-01-02T12:00:00.000Z";
const main = "b".repeat(40);
const OP = "op-0123456789abcdef";

async function npmHost(channel: "nightly" | "stable" = "nightly") {
  const f = createUpdateFixture();
  cleanups.push(f.cleanup);
  const npmRoot = join(f.home, "global", "lib", "node_modules", "@mono-agent", "app");
  mkdirSync(join(npmRoot, "dist"), { recursive: true });
  writeFileSync(join(npmRoot, "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version: STARTING_VERSION })}\n`);
  writeFileSync(join(npmRoot, "dist", "cli.js"), "");
  await ensurePrivateUpdatesDirectory(updatePaths(f.home));
  f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: npmRoot, checkoutPath: undefined, channel, trustedUpstreams: [f.upstream], allowConsoleApply: true });
  const now = new Date(Date.parse(at) + 60 * 60_000);
  const env = { ...f.env({ now: () => now, packageRoot: npmRoot }), platform: "darwin" as const,
    launchctl: vi.fn(async () => ({ code: 113, stdout: "", stderr: "Could not find service" })) };
  const clone = managedClonePaths(f.home);
  const plan: HandoffPlan = {
    schema: HANDOFF_PLAN_SCHEMA, operationId: OP,
    npm: { packageRoot: npmRoot, cliPath: join(npmRoot, "dist", "cli.js"), version: STARTING_VERSION },
    clone: { repo: clone.repo, packageRoot: clone.packageRoot, cliPath: clone.cliPath },
    pins: { endpoint: f.upstream, installedVersion: STARTING_VERSION, tagObject: "c".repeat(40), tagCommit: "a".repeat(40), mainCommit: main },
    tools: { node: realpathSync(process.execPath), git: realpathSync("/usr/bin/git") },
    cohort: [{ id: "svc_web", kind: "web-console", label: "com.mono-agent-web", helperSourceGuard: null }], managedElsewhere: [], notRunning: [],
  };
  const base = await readHostUpdateStatus({ ...env, platform: "linux" });
  const report = (apply: HostUpdateReport["status"]["apply"]): HostUpdateReport => ({
    status: {
      ...base.status, channel, inventory: "launchd", enrollment: "enrolled", allowConsoleApply: true,
      install: { sourceKind: "npm-install", packageVersion: STARTING_VERSION, build: { state: "not-applicable" } },
      target: { channel: "nightly", ref: "main", commit: main }, lastCheckedAt: at, stale: false,
      availability: { state: "unknown", reason: "handoff_candidate", message: "candidate" }, apply,
    },
    detail: base.detail,
  });
  const seams = {
    read: vi.fn(async () => report({ available: true, reasons: [], mode: "first-move" })),
    reconcile: vi.fn(async () => ({ kind: "ok" as const })),
    preflightMove: vi.fn(async () => ({ kind: "handoff" as const, plan, restart: ["com.mono-agent-web"], onTarget: [] })),
    materializeMove: vi.fn(async () => ({ nodePath: "/opt/example/node", entryPath: "/opt/example/runner.js", launchProof: "proof" })),
    admitMove: vi.fn(async () => ({ kind: "submitted" as const, reconciled: false })),
  };
  return { f, env, plan, npmRoot, report, seams };
}

const firstMove: WebHostUpdateApplyRequest = { confirmed: true, selection: { all: true }, expectedTarget: { channel: "nightly", commit: main, checkedAt: at } };

function resumable(plan: HandoffPlan): ApplyJournal {
  return {
    schema: APPLY_JOURNAL_SCHEMA, operationId: OP, checkoutPath: plan.clone.repo, target: { channel: "nightly", commit: main },
    handoff: { plan, progress: { stage: "transferring", attempt: 1, reservation: { source: "1:1", repo: "1:2", gitDir: "1:3" },
      build: { pnpm: ["/opt/example/pnpm"], pnpmVersion: "11.18.0", targetVersion: "0.28.0" } } },
    state: "resumable", createdAt: at, updatedAt: at,
    phases: [{ name: "submitting", at }, { name: "running", at }, { name: "handoff:resumable", at }],
    services: [{ id: "web", kind: "web", label: "com.mono-agent-web", state: "failed", updatedAt: at, wasRunning: true }],
    updater: { label: UPDATER_LAUNCHD_LABEL }, outcome: null,
  };
}

describe("console — the first move of an npm host to the managed clone", () => {
  it("points a mismatched npm console to the enrolled install without exposing its path", async () => {
    const { env, f, seams } = await npmHost("stable");
    f.writePolicy({ schema: "mono-agent.update-policy.v2", allowConsoleApply: false });
    const read = await readHostUpdateStatus(env);
    expect(read.status.enrollment).toBe("mismatch");
    expect(read.detail.enrollmentDetail).toContain(f.packageRoot);
    const response = await applyFromConsole(async () => env, firstMove, { ...seams, read: readHostUpdateStatus });
    expect(response).toMatchObject({ result: "refused", code: "update_preflight_refused", message: expect.stringContaining("Use the enrolled install") });
    expect(JSON.stringify(response)).not.toContain(f.packageRoot);
    expect(seams.preflightMove).not.toHaveBeenCalled();
    const preflight = await runUpdatePreflight({ env, operationId: OP, guiDomain: async () => true });
    expect(preflight).toMatchObject({ kind: "refused", refusals: expect.arrayContaining([
      { code: "policy-mismatch", message: expect.stringContaining(f.packageRoot) },
    ]) });
  });

  it("admits Update all against the confirmed nightly target from the npm runner", async () => {
    const { env, plan, seams } = await npmHost();
    expect(await applyFromConsole(async () => env, firstMove, seams)).toEqual({ result: "accepted", operationId: OP });
    expect(seams.preflightMove).toHaveBeenCalledWith(expect.objectContaining({ selection: { agents: "all", console: true } }));
    expect(seams.materializeMove).toHaveBeenCalledWith(env, plan);
    expect(seams.admitMove).toHaveBeenCalledWith(env, { plan, kind: "new" }, expect.anything(), undefined);
  });

  it("refuses a first move before admission when the npm install's runner predates its isolated runtime", async () => {
    const { env, seams } = await npmHost();
    seams.materializeMove.mockRejectedValueOnce(new UpdateRunnerIncompatibleError());
    expect(await applyFromConsole(async () => env, firstMove, seams))
      .toEqual({ result: "refused", code: "update_preflight_refused", message: UPDATE_RUNNER_INCOMPATIBLE_DETAIL });
    expect(seams.admitMove).not.toHaveBeenCalled();
    expect(existsSync(applyPaths(updatePaths(env.homeDir)).journalPath)).toBe(false);
  });

  it("refuses a confirmed move whose location became occupied with the blocker's fixed text, not a generic message", async () => {
    const { env, seams, report } = await npmHost();
    // The confirmation was shown; then something occupied the clone location: the host's fresh status says so.
    const container = managedClonePaths(realpathSync(env.homeDir)).container;
    const read = vi.fn(async () => report({ available: false, mode: "first-move", reasons: [
      { code: "move_location_occupied", message: MOVE_LOCATION_OCCUPIED_MESSAGE },
      { code: "controller_unverified", message: "This console could not verify that it is managed by this install." },
    ] }));
    const response = await applyFromConsole(async () => env, firstMove, { ...seams, read });
    expect(response).toMatchObject({ result: "refused", code: "update_preflight_refused", message: expect.stringContaining(MOVE_LOCATION_OCCUPIED_MESSAGE) });
    expect(response).toMatchObject({ message: expect.stringContaining("This console could not verify that it is managed by this install.") });
    expect(response).not.toMatchObject({ message: expect.stringContaining("cannot start the move. Check the update status") });
    expect(JSON.stringify(response)).not.toContain(container);
    expect(seams.preflightMove).not.toHaveBeenCalled();
  });

  it("names every admission refusal with its fixed text and next step", async () => {
    const { env, seams } = await npmHost();
    const response = await applyFromConsole(async () => env, firstMove, {
      ...seams, preflightMove: async () => ({ kind: "refused", refusals: [
        { code: "disk-space-low", message: "local detail /home/example" },
        { code: "inventory-incomplete", message: "local detail com.mono-agent.orbit-0123abcd", services: ["com.mono-agent.orbit-0123abcd"] },
      ] }),
    });
    for (const code of ["disk-space-low", "inventory-incomplete"] as const) {
      expect(response).toMatchObject({ message: expect.stringContaining(`${PUBLIC_BLOCKERS[code].message} ${PUBLIC_BLOCKERS[code].remedy}`) });
    }
    expect(JSON.stringify(response)).not.toMatch(/home\/example|com\.mono-agent/u);
  });

  it("keeps the low-disk refusal path-free in the console", async () => {
    const { env, seams } = await npmHost();
    const response = await applyFromConsole(async () => env, firstMove, {
      ...seams, preflightMove: async () => ({ kind: "refused", refusals: [
        { code: "disk-space-low", message: "Inspect ~/.mono-agent/updates/discarded to reclaim space." },
      ] }),
    });
    expect(response).toMatchObject({ result: "refused", message: expect.stringContaining("not have enough free disk space") });
    expect(JSON.stringify(response)).not.toContain("updates/discarded");
  });

  it("refuses a subset, a changed target, a moved pin and stable", async () => {
    const { env, plan, seams } = await npmHost();
    expect(await applyFromConsole(async () => env, { ...firstMove, selection: { agents: [], console: true } }, seams))
      .toMatchObject({ result: "refused", message: "The first move must update all owned running services together." });
    expect(await applyFromConsole(async () => env, { ...firstMove, expectedTarget: { ...firstMove.expectedTarget, commit: "d".repeat(40) } }, seams))
      .toMatchObject({ result: "refused", code: "update_target_changed" });
    seams.preflightMove.mockResolvedValueOnce({ kind: "handoff", plan: { ...plan, pins: { ...plan.pins, mainCommit: "d".repeat(40) } }, restart: [], onTarget: [] });
    expect(await applyFromConsole(async () => env, firstMove, seams)).toMatchObject({ result: "refused", code: "update_target_changed" });
    expect(seams.admitMove).not.toHaveBeenCalled();
    const stable = await npmHost("stable");
    expect(await applyFromConsole(async () => stable.env, firstMove, stable.seams))
      .toMatchObject({ result: "refused", message: "Use npm to install stable updates for this installation." });
  });
});

describe("console — resuming an interrupted move", () => {
  it("reports the move as resumable from its journal and resumes exactly the confirmed revision", async () => {
    const { env, plan, seams, report } = await npmHost();
    const journal = resumable(plan);
    await writeApplyJournal(updatePaths(env.homeDir), journal);
    // Status: the journal's frozen target, not cached main.
    const status = await readHostUpdateStatus(env);
    expect(status.status.apply).toEqual({ available: true, reasons: [], mode: "resume", resumeTarget: { operationId: OP, commit: main, revision: handoffRevision(journal) } });
    // Nothing but a resume may start; a policy change waits too.
    seams.read.mockResolvedValue(report(status.status.apply));
    expect(await applyFromConsole(async () => env, firstMove, seams)).toMatchObject({ result: "refused", code: "update_in_progress" });
    await expect(changeUpdatePolicy(env, { channel: "stable" })).rejects.toThrow(/has not finished; run `mono-agent update` to resume it/u);
    const resume = { confirmed: true, selection: { all: true }, resume: status.status.apply.resumeTarget! } as const;
    expect(await applyFromConsole(async () => env, { ...resume, resume: { ...resume.resume, revision: `${at}#99` } }, seams))
      .toMatchObject({ result: "refused", code: "update_target_changed" });
    expect(await applyFromConsole(async () => env, resume, seams)).toEqual({ result: "accepted", operationId: OP });
    // A resume materializes nothing: the move's recorded runner is relaunched.
    expect(seams.admitMove).toHaveBeenCalledWith(env, { plan, kind: "resume" }, undefined, handoffRevision(journal));
    expect(seams.materializeMove).not.toHaveBeenCalled();
  });

  it("does not replace a missing incumbent while its move is pending", async () => {
    const { env, plan, f, npmRoot } = await npmHost();
    const paths = updatePaths(env.homeDir);
    await writeApplyJournal(paths, resumable(plan));
    const before = readFileSync(paths.policyPath);
    rmSync(npmRoot, { recursive: true });
    await expect(changeUpdatePolicy(f.env(), { channel: "stable" })).rejects.toThrow(/has not finished/u);
    expect(readFileSync(paths.policyPath)).toEqual(before);
  });

  it("reads the move journal under the policy lock: an unreadable one on an npm host refuses a policy change", async () => {
    const { env } = await npmHost();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(updatePaths(env.homeDir).directory, "apply-journal.json"), "{ not json", { mode: 0o600 });
    // No managed checkout location: no move can have begun, so the corrupt (older) journal blocks nothing.
    await expect(changeUpdatePolicy(env, { autoCheck: false })).resolves.toMatchObject({ policy: { autoCheck: false } });
    // Once the location exists a move may be unfinished: a changing write is refused.
    const { mkdirSync } = await import("node:fs");
    mkdirSync(managedClonePaths(env.homeDir).container, { mode: 0o700 });
    await expect(changeUpdatePolicy(env, { channel: "stable" })).rejects.toThrow(/journal is unreadable, so a move to the managed clone may be unfinished/u);
    // An unchanged write is still allowed.
    await expect(changeUpdatePolicy(env, {})).resolves.toMatchObject({ policy: { channel: "nightly" } });
  });

  it("under the fixture, gates a check's dispatch on the policy read under the check lock", async () => {
    const { f, env, npmRoot } = await npmHost();
    const calls: string[] = [];
    const metadata = {
      latestVersion: async () => { calls.push("registry"); throw new Error("unexpected registry contact"); },
      releaseNotes: async () => { calls.push("release"); return undefined; },
    };
    const fixtureEnv = { ...env, metadata, fixtureScope: () => true, minCheckIntervalMs: 0 };
    const paths = updatePaths(f.home);
    // The fast gate passes (npm, nightly, fixture-local upstream); while the check waits for
    // its lock the owner switches to stable: the locked read refuses before any upstream.
    let pending: Promise<unknown> | undefined;
    await withUpdateLock(paths.checkLockPath, "test holder", async () => {
      pending = runHostUpdateCheck(fixtureEnv).then(() => "ran", (error: unknown) => error);
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: npmRoot, checkoutPath: undefined, channel: "stable", trustedUpstreams: [f.upstream], allowConsoleApply: true });
    });
    expect(await pending).toMatchObject({ message: "Update checks are not available under the internal fixture account home." });
    expect(calls).toEqual([]);
  });

  it("offers the resume of a killed runner's move once launchd proves the attempt ended, and only if it may have stopped something", async () => {
    const { env, plan } = await npmHost();
    const running: ApplyJournal = { ...resumable(plan), state: "running", updater: { label: UPDATER_LAUNCHD_LABEL, pid: 4242, processStartedAt: "start-1" },
      phases: [{ name: "submitting", at }, { name: "running", at }],
      services: [{ id: "web", kind: "web", label: "com.mono-agent-web", state: "restarting", updatedAt: at, stoppedDefinition: "d".repeat(64) }] };
    await writeApplyJournal(updatePaths(env.homeDir), running);
    // Absent updater label (the fixture's launchctl answers 113): the attempt ended.
    expect((await readHostUpdateStatus(env)).status.apply).toEqual({
      available: true, reasons: [], mode: "resume", resumeTarget: { operationId: OP, commit: main, revision: handoffRevision(running) },
    });
    // Still loaded with a PID: running.
    const live = { ...env, launchctl: vi.fn(async () => ({ code: 0, stdout: "\tpid = 4242\n\tstate = running\n", stderr: "" })) };
    expect((await readHostUpdateStatus(live)).status.apply).toMatchObject({ available: false, mode: "resume", reasons: [{ code: "update_in_progress" }] });
    // Ended before any stop: nothing to resume (the next admission ends it).
    await writeApplyJournal(updatePaths(env.homeDir), { ...running, services: [] });
    expect((await readHostUpdateStatus(env)).status.apply.mode).not.toBe("resume");
    // Readiness carries that operation's abandonment proof: admission reconciles it, so it is not
    // "another update is still running" (the move is offered again once the host checks pass).
    const abandoned = await readHostUpdateStatus(env, { readiness: { guiDomain: async () => true, freeBytes: async () => ({ device: "1", free: 100 * 1024 ** 3 }) } });
    expect(abandoned.status.apply.mode).toBe("first-move");
    expect(abandoned.detail.readiness?.state).not.toBe("not-assessed");
    expect(abandoned.detail.readiness?.blockers.map((blocker) => blocker.code)).not.toContain("apply-operation-pending");
    expect(abandoned.status.apply.reasons.map((reason) => reason.code)).not.toContain("apply_operation_pending");
  });

  it("says an occupied checkout location blocks the move, and names a failed move as its origin only when the journal proves it", async () => {
    const { env, plan } = await npmHost();
    const before = (await readHostUpdateStatus(env)).status.apply;
    expect(before.reasons.map((reason) => reason.code)).not.toContain("move_location_occupied");
    const container = managedClonePaths(realpathSync(env.homeDir)).container;
    mkdirSync(join(container, "something"), { recursive: true, mode: 0o700 });
    // Nothing proves where it came from: occupied, inspect and move aside, and no origin is claimed.
    const unknown = await readHostUpdateStatus(env);
    // Every independent reason is listed, the occupied location first.
    expect(unknown.status.apply).toMatchObject({ available: false, mode: "first-move" });
    expect(unknown.status.apply.reasons[0]).toEqual({ code: "move_location_occupied", message: MOVE_LOCATION_OCCUPIED_MESSAGE });
    expect(unknown.status.apply.reasons.map((reason) => reason.code)).toEqual(before.reasons.length === 0
      ? ["move_location_occupied"] : ["move_location_occupied", ...before.reasons.map((reason) => reason.code)]);
    expect(MOVE_LOCATION_OCCUPIED_MESSAGE).not.toMatch(/earlier move|left/u);
    // The console's DTO carries fixed text only; the CLI's detail names the path.
    expect(JSON.stringify(unknown.status)).not.toContain(env.homeDir);
    expect(unknown.detail.moveBlockedBy).toEqual({ path: container });
    const line = renderUpdateReport(unknown);
    expect(line).toContain(`Move blocked: ${container} is occupied. Inspect it and move it aside before moving again`);
    expect(line).not.toContain("failed move");
    // A failed move recorded creating exactly this directory: the CLI names it as the origin.
    const ended = (source: string): ApplyJournal => ({
      ...resumable(plan), state: "terminal", outcome: { result: "failed", at },
      handoff: { plan, progress: { stage: "reserved", attempt: 1, reservation: { source } } },
      phases: [{ name: "submitting", at }, { name: "terminal", at }], services: [],
    });
    const stats = lstatSync(container);
    await writeApplyJournal(updatePaths(env.homeDir), ended(`${String(stats.dev)}:${String(stats.ino)}`));
    const proven = await readHostUpdateStatus(env);
    expect(proven.detail.moveBlockedBy).toEqual({ path: container, earlierMove: OP });
    expect(renderUpdateReport(proven)).toContain(`is occupied (the failed move ${OP} created it`);
    expect(proven.status.apply).toEqual(unknown.status.apply);
    // A journal whose recorded directory is another one proves nothing.
    await writeApplyJournal(updatePaths(env.homeDir), ended("1:2"));
    expect((await readHostUpdateStatus(env)).detail.moveBlockedBy).toEqual({ path: container });
  });

  it("does not report legacy-only leftovers as a blocker or migrate them on status", async () => {
    const { env } = await npmHost();
    const paths = reservationPaths(env.homeDir);
    const legacy = join(paths.source, `discarded-${OP}`);
    mkdirSync(legacy, { recursive: true, mode: 0o700 });
    const status = await readHostUpdateStatus(env);
    expect(status.detail.moveBlockedBy).toBeUndefined();
    expect(status.status.apply.reasons.map(({ code }) => code)).not.toContain("move_location_occupied");
    expect(existsSync(legacy)).toBe(true);
    expect(existsSync(paths.discarded)).toBe(false);
  });

  it("does not block a new confirmation on a proved ended pre-cutover reservation", async () => {
    const { env, plan } = await npmHost();
    const paths = reservationPaths(env.homeDir);
    const source = await claimSourceContainer(paths);
    const repo = await claimRepo(paths, source);
    await writeApplyJournal(paths.state, {
      ...resumable(plan), state: "running", outcome: null,
      handoff: { plan, progress: { stage: "reserved", attempt: 1, reservation: { source, repo } } },
      phases: [{ name: "submitting", at }, { name: "running", at }], services: [],
    });
    const status = await readHostUpdateStatus(env);
    expect(status.detail.moveBlockedBy).toBeUndefined();
    expect(status.status.apply.reasons.map(({ code }) => code)).not.toContain("move_location_occupied");
    expect(existsSync(paths.repo)).toBe(true);
    expect(existsSync(paths.discarded)).toBe(false);
    const destination = join(paths.discarded, OP);
    mkdirSync(join(destination, "repo"), { recursive: true, mode: 0o700 });
    expect((await readHostUpdateStatus(env)).status.apply.reasons.map(({ code }) => code)).toContain("move_location_occupied");
    expect(existsSync(join(destination, "repo"))).toBe(true);
    rmSync(join(destination, "repo"), { recursive: true });
    writeFileSync(join(destination, "reservation.json"), "", { mode: 0o600 });
    expect((await readHostUpdateStatus(env)).detail.moveBlockedBy).toBeUndefined();
    expect(existsSync(join(destination, "reservation.json"))).toBe(true);
    writeFileSync(join(paths.source, "owner-notes.txt"), "keep this");
    expect((await readHostUpdateStatus(env)).status.apply.reasons.map(({ code }) => code)).toContain("move_location_occupied");
  });

  it("names a member that needs manual repair in status and progress, and offers no resume until it is repaired", async () => {
    const { env, plan } = await npmHost();
    const repair: ApplyJournal = { ...resumable(plan), services: [
      { id: "com.mono-agent.atlas-0123abcd", kind: "agent", label: "com.mono-agent.atlas-0123abcd", state: "needs-repair", updatedAt: at, wasRunning: true,
        stoppedDefinition: "d".repeat(64), detail: "its definitions match neither … Repair it on the host" },
      { id: "web", kind: "web", label: "com.mono-agent-web", state: "pending", updatedAt: at },
    ] };
    await writeApplyJournal(updatePaths(env.homeDir), repair);
    const apply = (await readHostUpdateStatus(env)).status.apply;
    expect(apply).toMatchObject({ available: false, mode: "resume", reasons: [{ code: "move_repair_required", message: expect.stringContaining("until atlas is repaired on the host") }] });
    // Fixed text: no host path reaches the console's DTO.
    expect(JSON.stringify(apply)).not.toContain(env.homeDir);
    const progress = await readConsoleApplyOperation(env, async () => true);
    expect(progress).toMatchObject({ kind: "move", result: "interrupted", recoveryRequired: true });
    expect(progress && progress !== "unreadable" ? progress.services.find((row) => row.displayName === "atlas") : undefined).toMatchObject({ state: "needs-repair" });
  });

  it("classifies a move that ended before any stop the same way in status and progress, so the console's offer is usable", async () => {
    const { env, plan } = await npmHost();
    const crashed: ApplyJournal = { ...resumable(plan), state: "running", updater: { label: UPDATER_LAUNCHD_LABEL, pid: 4242, processStartedAt: "start-1" },
      handoff: { plan, progress: { stage: "reserved", attempt: 1, reservation: { source: "1:1" } } },
      phases: [{ name: "submitting", at }, { name: "running", at }, { name: "handoff:reserved", at }], services: [] };
    await writeApplyJournal(updatePaths(env.homeDir), crashed);
    // Status: no resume; the first move is offered (or refused for its own reasons), never "in progress".
    const apply = (await readHostUpdateStatus(env)).status.apply;
    expect(apply.mode).not.toBe("resume");
    expect(apply.reasons.map((reason) => reason.code)).not.toContain("update_in_progress");
    // Progress: interrupted, but recovery does not block the console (its admission ends the attempt).
    expect(await readConsoleApplyOperation(env, async () => true)).toMatchObject({ kind: "move", result: "interrupted", recoveryRequired: false });
    // The same crash after a stop: both sides say resume.
    const touched = { ...crashed, services: [{ id: "web", kind: "web" as const, label: "com.mono-agent-web", state: "restarting" as const, updatedAt: at, stoppedDefinition: "d".repeat(64) }] };
    await writeApplyJournal(updatePaths(env.homeDir), touched);
    expect((await readHostUpdateStatus(env)).status.apply).toMatchObject({ mode: "resume", available: true });
    expect(await readConsoleApplyOperation(env, async () => true)).toMatchObject({ result: "interrupted", recoveryRequired: true });
  });

  it("offers and submits the resume from the clone's console too, and honors the console opt-out in status", async () => {
    const { env, plan, seams, report } = await npmHost();
    const journal = resumable(plan);
    await writeApplyJournal(updatePaths(env.homeDir), journal);
    const cloneEnv = { ...env, packageRoot: plan.clone.packageRoot };
    const status = await readHostUpdateStatus(cloneEnv);
    expect(status.status.apply).toMatchObject({ available: true, mode: "resume", resumeTarget: { operationId: OP, revision: handoffRevision(journal) } });
    seams.read.mockResolvedValue({ ...report(status.status.apply), status: { ...report(status.status.apply).status, install: { sourceKind: "existing-checkout", packageVersion: "0.28.0", build: { state: "not-applicable" } } } });
    const resume = { confirmed: true, selection: { all: true }, resume: status.status.apply.resumeTarget! } as const;
    expect(await applyFromConsole(async () => cloneEnv, resume, seams)).toEqual({ result: "accepted", operationId: OP });
    expect(seams.admitMove).toHaveBeenCalledWith(cloneEnv, { plan, kind: "resume" }, undefined, handoffRevision(journal));
    // The opt-out: status says so (and POST refuses, as before).
    const policy = updatePaths(env.homeDir).policyPath;
    const { readFileSync } = await import("node:fs");
    writeFileSync(policy, JSON.stringify({ ...JSON.parse(readFileSync(policy, "utf8")), allowConsoleApply: false }), { mode: 0o600 });
    expect((await readHostUpdateStatus(env)).status.apply).toMatchObject({ available: false, mode: "resume", reasons: [{ code: "console_apply_disabled" }] });
    expect(await applyFromConsole(async () => env, resume, seams)).toMatchObject({ result: "refused", code: "console_apply_disabled" });
  });

  it("lets either console participant read the move's progress", async () => {
    const { env, plan } = await npmHost();
    await writeApplyJournal(updatePaths(env.homeDir), resumable(plan));
    const npm = await readConsoleApplyOperation(env, async () => true);
    // Its confirmation revision, the one the status's resume offer names, lets a follower see every transition.
    expect(npm).toMatchObject({ kind: "move", operationId: OP, result: "interrupted", recoveryRequired: true, stage: "restarting-services", revision: handoffRevision(resumable(plan)) });
    const clone = await readConsoleApplyOperation({ ...env, packageRoot: plan.clone.packageRoot }, async () => true);
    expect(clone).toMatchObject({ kind: "move", operationId: OP });
    expect(await readConsoleApplyOperation({ ...env, packageRoot: "/opt/example/other" }, async () => true)).toBeNull();
  });
});

describe("console — move progress across runner attempts", () => {
  const later = (seconds: number) => new Date(Date.parse(at) + seconds * 1_000).toISOString();
  const segments = (operation: Awaited<ReturnType<typeof readConsoleApplyOperation>>) =>
    operation !== null && operation !== "unreadable" ? Object.fromEntries(operation.progress!.segments.map((entry) => [entry.id, entry])) : {};
  const progressFile = (attempt: { phase: number; at: string }, step: object, services: object = {}) => JSON.stringify({
    schema: "mono-agent.update-apply-progress.v1", operationId: OP, attempt, updatedAt: later(30), step, services,
  });

  /** The first attempt reached the console's restart (waiting for it to report ready), then ended; the move was resumed. */
  function interruptedAtConsole(plan: HandoffPlan): ApplyJournal {
    const base: ApplyJournal = {
      ...resumable(plan), state: "running", updater: { label: UPDATER_LAUNCHD_LABEL, pid: 4242, processStartedAt: "start-1" },
      phases: [{ name: "submitting", at: later(0) }, { name: "running", at: later(1) }], services: [],
    };
    const first = ([["handoff:reserved", 2], ["handoff:published", 3], ["handoff:built", 4], ["cutover:preflight", 5]] as const)
      .reduce((journal, [name, second]) => withApplyPhase(journal, name, later(second)), base);
    const ready = withApplyPhase(first, "cutover:ready", later(6), {}, "1 to restart");
    return withApplyPhase(ready, "web:restarting", later(7), { services: [
      { id: "web", kind: "web", label: "com.mono-agent-web", state: "restarting", updatedAt: later(7), wasRunning: true, stoppedDefinition: "d".repeat(64) },
    ] });
  }

  it("never shows the earlier attempt's sub-steps or console times as the resumed attempt's, before and after its preflight begins", async () => {
    const { env, plan } = await npmHost();
    const paths = updatePaths(env.homeDir);
    const first = interruptedAtConsole(plan);
    // The earlier attempt's advisory snapshot stays on disk: the console was waiting for the replacement to report ready.
    writeFileSync(applyPaths(paths).progressPath, progressFile({ phase: 1, at: later(1) }, { code: "replacing-console", since: later(7) },
      { "com.mono-agent-web": { step: "waiting-ready", since: later(8) } }), { mode: 0o600 });
    await writeApplyJournal(paths, first);
    const during = await readConsoleApplyOperation(env, async () => false);
    expect(during).toMatchObject({ result: "active", progress: { phase: "console", detailed: true },
      services: [expect.objectContaining({ state: "restarting", step: "waiting-ready" })] });

    // Ended, then resumed: waiting for the new runner.
    const ended = withApplyPhase({ ...first, state: "resumable", updater: { label: UPDATER_LAUNCHD_LABEL } }, "handoff:resumable", later(9));
    const resumed = withApplyPhase({ ...ended, state: "submitting", updater: { label: UPDATER_LAUNCHD_LABEL },
      handoff: { ...ended.handoff!, progress: { ...ended.handoff!.progress, attempt: 2 } } }, "handoff:resumed", later(10));
    await writeApplyJournal(paths, resumed);
    const waiting = await readConsoleApplyOperation(env, async () => false);
    expect(waiting).toMatchObject({ result: "active", progress: { phase: "prepare", detailed: false, step: { code: "preparing", since: later(10) } } });
    expect(waiting !== null && waiting !== "unreadable" ? waiting.services[0] : undefined).toEqual(expect.objectContaining({ state: "pending" }));
    expect(waiting !== null && waiting !== "unreadable" ? waiting.services[0] : undefined).not.toHaveProperty("step");
    expect(segments(waiting)).toMatchObject({ clone: { state: "done" }, build: { state: "done" }, preflight: { state: "pending" }, console: { state: "pending" } });
    expect(segments(waiting).console).not.toHaveProperty("startedAt");

    // The new runner authenticated and re-proves the clone: no preflight of its own yet.
    const running = withApplyPhase({ ...resumed, state: "running", updater: { label: UPDATER_LAUNCHD_LABEL, pid: 4343, processStartedAt: "start-2" } }, "running", later(11));
    await writeApplyJournal(paths, running);
    const proving = await readConsoleApplyOperation(env, async () => false);
    expect(proving).toMatchObject({ result: "active", progress: { phase: "preflight", detailed: false, step: { code: "checking-services", since: later(11) } } });
    const row = proving !== null && proving !== "unreadable" ? proving.services[0] : undefined;
    expect(row).toMatchObject({ kind: "web-console", state: "pending" });
    expect(row).not.toHaveProperty("step");
    expect(row).not.toHaveProperty("since");
    expect(segments(proving).console).toMatchObject({ state: "pending", completed: 0 });
    expect(segments(proving).console).not.toHaveProperty("startedAt");

    // Its preflight began (the rows are rewritten); the earlier attempt's console restart is still not this attempt's.
    const preflight = withApplyPhase(running, "cutover:preflight", later(12), { services: [
      { id: "web", kind: "web", label: "com.mono-agent-web", state: "pending", updatedAt: later(12), wasRunning: true, stoppedDefinition: "d".repeat(64) },
    ] });
    await writeApplyJournal(paths, preflight);
    const checking = await readConsoleApplyOperation(env, async () => false);
    expect(checking).toMatchObject({ progress: { phase: "preflight", detailed: false, step: { code: "checking-services", since: later(12) } } });
    expect(segments(checking).preflight).toMatchObject({ state: "active", startedAt: later(12) });
    expect(segments(checking).preflight).not.toHaveProperty("endedAt");
    expect(segments(checking).console).not.toHaveProperty("startedAt");
    // The new attempt's own snapshot is used.
    writeFileSync(applyPaths(paths).progressPath, progressFile({ phase: running.phases.length - 1, at: later(11) }, { code: "inspecting", since: later(12), completed: 0, total: 1 }), { mode: 0o600 });
    expect(await readConsoleApplyOperation(env, async () => false)).toMatchObject({ progress: { phase: "preflight", detailed: true, step: { code: "inspecting", completed: 0, total: 1 } } });
  });

  it("a move that ended without recording a failure leaves no part active", async () => {
    const { env, plan } = await npmHost();
    const paths = updatePaths(env.homeDir);
    const crashed: ApplyJournal = { ...resumable(plan), state: "running", updater: { label: UPDATER_LAUNCHD_LABEL, pid: 4242, processStartedAt: "start-1" },
      handoff: { plan, progress: { stage: "reserved", attempt: 1, reservation: { source: "1:1" } } },
      phases: [{ name: "submitting", at }, { name: "running", at }, { name: "handoff:reserved", at }], services: [] };
    await writeApplyJournal(paths, crashed);
    const cloning = await readConsoleApplyOperation(env, async () => true);
    expect(cloning).toMatchObject({ kind: "move", result: "interrupted", progress: { phase: "done" } });
    expect(cloning).not.toHaveProperty("progress.step");
    expect(Object.fromEntries(Object.entries(segments(cloning)).map(([id, entry]) => [id, (entry as { state: string }).state])))
      .toEqual({ prepare: "done", clone: "failed", build: "pending", preflight: "pending", agents: "pending", console: "pending" });
    await writeApplyJournal(paths, withApplyPhase(crashed, "handoff:published", later(1)));
    const building = await readConsoleApplyOperation(env, async () => true);
    expect(segments(building)).toMatchObject({ clone: { state: "done" }, build: { state: "failed" }, preflight: { state: "pending" } });
  });
});
