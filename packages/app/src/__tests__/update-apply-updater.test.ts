import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { LaunchctlRunner } from "../service/launchd/launchd.js";
import {
  APPLY_JOURNAL_SCHEMA,
  applyPaths,
  parseApplyJournal,
  readApplyJournal,
  summarizeApplyJournal,
  withApplyPhase,
  writeApplyJournal,
} from "../service/update/apply-journal.js";
import { readUpdateHoldRecord, writeUpdateHold } from "../service/update/apply-hold.js";
import type { ApplyJournal, ApplyServiceEntry } from "../service/update/apply-journal.js";
import { applyRetryLabels, withApplyService } from "../service/update/apply-journal.js";
import {
  admitUpdaterJob,
  authenticateUpdaterRunner,
  buildUpdaterPlistXml,
  buildUpdaterProgramArguments,
  isProvenEnded,
  mutateApplyJournalLocked,
  probeLaunchdLabelStrict,
  reconcileEndedUpdater,
  UPDATER_LAUNCHD_LABEL,
  updaterPlistInput,
} from "../service/update/apply-updater.js";
import { APPLY_WEB_READY_TIMEOUT_MS, loadedDefinitionEnvironment, replaceWebConsole, webDefinitionIdentity } from "../service/update/apply-runner.js";
import { managedWebPaths } from "../service/web/web-maintenance-paths.js";
import { buildWebLaunchdProgramArguments, WEB_LAUNCHD_LABEL } from "../service/launchd/launchd.js";
import { installedLauncherFixture } from "./fixtures/installed-launcher.js";
import type { WebReplacementDeps } from "../service/update/apply-runner.js";
import type { WebReplacementStep } from "../service/web/service.js";
import { ensurePrivateUpdatesDirectory, updatePaths, writeUpdatePolicyLocked } from "../service/update/policy.js";
import type { UpdatePaths } from "../service/update/policy.js";
import { HANDOFF_PLAN_SCHEMA } from "../service/update/handoff-plan.js";
import type { HandoffPlan } from "../service/update/handoff-plan.js";
import { reservationPaths } from "../service/update/handoff-reservation.js";
import { managedClonePaths } from "../service/update/managed-clone.js";
import { renderApplyOperation } from "../cli/commands/update-command.js";

const LAUNCH = { nodePath: "/opt/example/node", entryPath: "/opt/example/dist/update-apply-runner-entry.js", launchProof: "cHJvb2Y" };
const AT = new Date("2026-01-02T03:04:05.000Z");
let home: string | undefined;

afterEach(async () => {
  if (home !== undefined) await rm(home, { recursive: true, force: true });
  home = undefined;
});

async function freshPaths(): Promise<UpdatePaths> {
  home = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-apply-")));
  await chmod(home, 0o700);
  return updatePaths(home);
}

function journal(overrides: Partial<ApplyJournal> = {}): ApplyJournal {
  return {
    schema: APPLY_JOURNAL_SCHEMA,
    operationId: "op-0123456789",
    checkoutPath: "/home/example/checkout",
    target: null,
    state: "submitting",
    createdAt: AT.toISOString(),
    updatedAt: AT.toISOString(),
    phases: [{ name: "submitting", at: AT.toISOString() }],
    services: [],
    updater: { label: UPDATER_LAUNCHD_LABEL },
    outcome: null,
    ...overrides,
  };
}

const ABSENT = { code: 113, stdout: "", stderr: "Could not find service \"x\" in domain for user gui: 501\n" };

/** Fake launchctl: scripted print answers and recorded calls. */
function fakeLaunchctl(script: { print: () => { code: number; stdout: string; stderr: string }; bootstrap?: (args: readonly string[]) => Promise<number> | number }) {
  const calls: string[][] = [];
  const runner: LaunchctlRunner = async (args) => {
    calls.push([...args]);
    if (args[0] === "print") return script.print();
    if (args[0] === "bootstrap") return { code: await (script.bootstrap?.(args) ?? 0), stdout: "", stderr: "" };
    if (args[0] === "bootout") return { code: 0, stdout: "", stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  return { runner, calls };
}

// Termination lines from the real macOS `launchctl print` capture named
// killedPrintOutput in DataDog/datadog-agent's launchd_test.go; fixture label/path substituted.
// https://github.com/DataDog/datadog-agent/blob/main/pkg/fleet/installer/packages/launchd/launchd_test.go
const SIGNAL_EXIT = `gui/501/${UPDATER_LAUNCHD_LABEL} = {
\tactive count = 0
\tstate = not running
\truns = 1
\tlast terminating signal = Killed: 9
}
`;

const PLAN = {
  schema: "mono-agent.update-apply-plan.v1" as const, operationId: "op-0123456789", checkoutPath: "/home/example/checkout",
  checkoutIdentity: { root: "1:2", gitDir: "1:3" }, controllerCli: "/home/example/checkout/packages/app/dist/cli.js",
  channel: "nightly" as const, targetCommit: "c".repeat(40), currentCommit: "d".repeat(40), currentBranch: "main" as const,
  alreadyBuilt: false, tools: { node: "/opt/example/node", pnpm: ["/opt/example/pnpm"], pnpmVersion: "11.18.0", git: "/usr/bin/git" },
  cohort: [], managedElsewhere: [], notRunning: [], selection: { agents: "all" as const, console: true },
};

function admission(paths: UpdatePaths, runner: LaunchctlRunner) {
  return admitUpdaterJob({
    paths, runner, uid: 501, now: () => AT, operationId: "op-0123456789",
    checkoutPath: "/home/example/checkout", launch: LAUNCH, lockWaitMs: 200, plan: PLAN,
  });
}

describe("apply journal", () => {
  it("round-trips atomically as an owner-private file and leaves no temporary files", async () => {
    const paths = await freshPaths();
    await writeApplyJournal(paths, journal());
    const read = await readApplyJournal(paths);
    expect(read).toEqual({ kind: "valid", journal: journal() });
    expect((await stat(applyPaths(paths).journalPath)).mode & 0o777).toBe(0o600);
    expect((await readdir(paths.directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("reads absence without creating anything", async () => {
    const paths = await freshPaths();
    expect(await readApplyJournal(paths)).toEqual({ kind: "absent" });
    expect(await readdir(home!)).toEqual([]);
    expect(summarizeApplyJournal({ kind: "absent" })).toEqual({ state: "none" });
    expect(renderApplyOperation({ state: "none" })).toBe("Last apply operation: none\n");
  });

  it.each([
    ["unknown fields", { ...journal(), extra: true }],
    ["a wrong schema", { ...journal(), schema: "mono-agent.update-apply-journal.v0" }],
    ["an unknown service state", journal({ services: [{ id: "web", kind: "web", label: "com.mono-agent-web", state: "maybe" as never, updatedAt: AT.toISOString() }] })],
    ["phases out of order", journal({ phases: [{ name: "submitting", at: AT.toISOString() }, { name: "running", at: "2026-01-01T00:00:00.000Z" }] })],
    ["a terminal state without outcome", journal({ state: "terminal" })],
    ["a submitting journal naming a pid", journal({ updater: { label: UPDATER_LAUNCHD_LABEL, pid: 4242, processStartedAt: "example" } })],
    ["a non-canonical checkout", journal({ checkoutPath: "relative/checkout" })],
  ])("strictly refuses %s", (_name, value) => {
    expect(typeof parseApplyJournal(value)).toBe("string");
  });

  it("reports an unsafe journal as unreadable without repairing it", async () => {
    const paths = await freshPaths();
    await writeApplyJournal(paths, journal());
    await chmod(applyPaths(paths).journalPath, 0o644);
    const read = await readApplyJournal(paths);
    expect(read.kind).toBe("invalid");
    expect((await stat(applyPaths(paths).journalPath)).mode & 0o777).toBe(0o644);
    expect(renderApplyOperation(summarizeApplyJournal(read))).toContain("Last apply operation: unreadable");
  });
});

describe("updater job definition", () => {
  it("is a private one-shot: RunAtLoad, no KeepAlive, no calendar, outside LaunchAgents", async () => {
    const paths = await freshPaths();
    const plist = buildUpdaterPlistXml(updaterPlistInput(paths, "op-0123456789", LAUNCH));
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).not.toContain("KeepAlive");
    expect(plist).not.toContain("StartCalendarInterval");
    // Owner-initiated foreground work that builds: never launchd's throttled Background class.
    expect(plist).toContain("<key>ProcessType</key>\n  <string>Standard</string>");
    expect(plist).not.toContain("Background");
    expect(applyPaths(paths).updaterPlistPath.startsWith(paths.directory)).toBe(true);
    expect(applyPaths(paths).updaterPlistPath).not.toContain("LaunchAgents");
    expect(UPDATER_LAUNCHD_LABEL).toBe("com.mono-agent-update");
  });

  it("never treats an arbitrary nonzero print as absence", async () => {
    const unknown = fakeLaunchctl({ print: () => ({ code: 5, stdout: "", stderr: "Input/output error" }) });
    expect((await probeLaunchdLabelStrict(unknown.runner, UPDATER_LAUNCHD_LABEL, 501)).state).toBe("unknown");
    const absent = fakeLaunchctl({ print: () => ABSENT });
    expect((await probeLaunchdLabelStrict(absent.runner, UPDATER_LAUNCHD_LABEL, 501)).state).toBe("absent");
  });
});

describe("admission", () => {
  it("writes the journal (submitting) and the private plist BEFORE bootstrap", async () => {
    const paths = await freshPaths();
    let observed: ApplyJournal | undefined;
    let plistAtBootstrap = "";
    const fake = fakeLaunchctl({
      print: () => ABSENT,
      bootstrap: async () => {
        const read = await readApplyJournal(paths);
        observed = read.kind === "valid" ? read.journal : undefined;
        plistAtBootstrap = await readFile(applyPaths(paths).updaterPlistPath, "utf8");
        return 0;
      },
    });
    expect(await admission(paths, fake.runner)).toEqual({ kind: "submitted", reconciled: false });
    expect(observed?.state).toBe("submitting");
    expect(plistAtBootstrap).toBe(buildUpdaterPlistXml(updaterPlistInput(paths, "op-0123456789", LAUNCH)));
    expect(fake.calls.filter((call) => call[0] === "bootstrap")).toEqual([["bootstrap", "gui/501", applyPaths(paths).updaterPlistPath]]);
  });

  it("refuses a duplicate while the pending operation's updater is live", async () => {
    const paths = await freshPaths();
    await writeApplyJournal(paths, journal());
    const fake = fakeLaunchctl({ print: () => ({ code: 0, stdout: "\tstate = running\n\tpid = 4242\n", stderr: "" }) });
    expect(await admission(paths, fake.runner)).toMatchObject({ kind: "refused", reason: "pending-operation" });
    expect(fake.calls.some((call) => call[0] === "bootstrap")).toBe(false);
  });

  it("reconciles a dead updater: journal abandoned, its hold cleared, then admits", async () => {
    const paths = await freshPaths();
    const running = journal({
      operationId: "op-dead-000001", state: "running",
      phases: [{ name: "submitting", at: AT.toISOString() }, { name: "running", at: AT.toISOString() }],
      updater: { label: UPDATER_LAUNCHD_LABEL, pid: 4242, processStartedAt: "example" },
    });
    await writeApplyJournal(paths, running);
    await writeUpdateHold(paths, { checkoutPath: "/home/example/checkout", operationId: "op-dead-000001", createdAt: AT.toISOString() });
    const fake = fakeLaunchctl({
      print: () => ABSENT,
      bootstrap: async () => {
        expect((await readUpdateHoldRecord(paths)).kind).toBe("absent");
        return 0;
      },
    });
    const statusBefore = await readApplyJournal(paths);
    expect(statusBefore.kind === "valid" && statusBefore.journal.state).toBe("running");
    expect(await admission(paths, fake.runner)).toEqual({ kind: "submitted", reconciled: false });
    const after = await readApplyJournal(paths);
    expect(after.kind === "valid" && after.journal.operationId).toBe("op-0123456789");
  });

  it("requires a numeric termination signal and no live PID to prove a signal-ended job", () => {
    expect(isProvenEnded({ state: "loaded", output: SIGNAL_EXIT })).toBe(true);
    expect(isProvenEnded({ state: "loaded", output: SIGNAL_EXIT, pid: 4242 })).toBe(false);
    expect(isProvenEnded({ state: "loaded", output: SIGNAL_EXIT.replace("not running", "running") })).toBe(false);
    expect(isProvenEnded({ state: "loaded", output: SIGNAL_EXIT.replace("Killed: 9", "(never exited)") })).toBe(false);
    expect(isProvenEnded({ state: "loaded", output: SIGNAL_EXIT.replace("\tlast terminating", "\tlast exit code = (never exited)\n\tlast terminating") })).toBe(true);
  });

  it.each(["exit code", "signal"])("reconciles an ended updater (%s) before preflight, and keeps a live one pending", async (proof) => {
    const paths = await freshPaths();
    const running = journal({
      operationId: "op-dead-000002", state: "running",
      phases: [{ name: "submitting", at: AT.toISOString() }, { name: "running", at: AT.toISOString() }],
      updater: { label: UPDATER_LAUNCHD_LABEL, pid: 4242, processStartedAt: "example" },
    });
    await writeApplyJournal(paths, running);
    await writeUpdateHold(paths, { checkoutPath: "/home/example/checkout", operationId: "op-dead-000002", createdAt: AT.toISOString() });
    // Live job: nothing is touched; the preflight keeps refusing the pending operation.
    const live = fakeLaunchctl({ print: () => ({ code: 0, stdout: "\tstate = running\n\tpid = 4242\n", stderr: "" }) });
    expect(await reconcileEndedUpdater({ paths, runner: live.runner, uid: 501, now: () => AT, lockWaitMs: 200 })).toMatchObject({ kind: "refused", reason: "pending-operation" });
    expect((await readUpdateHoldRecord(paths)).kind).toBe("valid");
    // launchd proves it ended: abandoned, hold cleared, job removed by production reconciliation.
    let removed = false;
    const output = proof === "signal" ? SIGNAL_EXIT : "\tstate = not running\n\tlast exit code = 1\n";
    const ended = fakeLaunchctl({ print: () => (removed ? ABSENT : { code: 0, stdout: output, stderr: "" }) });
    const runner: LaunchctlRunner = async (args) => { if (args[0] === "bootout") removed = true; return await ended.runner(args); };
    expect(await reconcileEndedUpdater({ paths, runner, uid: 501, now: () => AT, lockWaitMs: 200 })).toEqual({ kind: "ok" });
    const after = await readApplyJournal(paths);
    expect(after.kind === "valid" && after.journal).toMatchObject({ operationId: "op-dead-000002", state: "terminal", outcome: { result: "abandoned" } });
    expect((await readUpdateHoldRecord(paths)).kind).toBe("absent");
    expect(removed).toBe(true);
    // A terminal operation whose hold clear failed: the leftover hold of the same operation is cleared too.
    await writeUpdateHold(paths, { checkoutPath: "/home/example/checkout", operationId: "op-dead-000002", createdAt: AT.toISOString() });
    expect(await reconcileEndedUpdater({ paths, runner: fakeLaunchctl({ print: () => ABSENT }).runner, uid: 501, now: () => AT, lockWaitMs: 200 })).toEqual({ kind: "ok" });
    expect((await readUpdateHoldRecord(paths)).kind).toBe("absent");
  });

  it("never clears a hold that names another operation", async () => {
    const paths = await freshPaths();
    await writeApplyJournal(paths, journal({ state: "terminal", phases: [{ name: "submitting", at: AT.toISOString() }, { name: "terminal", at: AT.toISOString() }], outcome: { result: "succeeded", at: AT.toISOString() } }));
    await writeUpdateHold(paths, { checkoutPath: "/home/example/checkout", operationId: "op-foreign-0001", createdAt: AT.toISOString() });
    expect(await admission(paths, fakeLaunchctl({ print: () => ABSENT }).runner)).toMatchObject({ kind: "refused", reason: "hold-foreign" });
    expect((await readUpdateHoldRecord(paths))).toMatchObject({ kind: "valid", hold: { operationId: "op-foreign-0001" } });
  });

  it("refuses an ended updater's unfinished operation with a foreign or unreadable hold WITHOUT recording it abandoned", async () => {
    for (const hold of ["foreign", "unreadable"] as const) {
      const paths = await freshPaths();
      await writeApplyJournal(paths, journal({
        state: "running",
        phases: [{ name: "submitting", at: AT.toISOString() }, { name: "running", at: AT.toISOString() }],
        updater: { label: UPDATER_LAUNCHD_LABEL, pid: 4242, processStartedAt: "example" },
      }));
      if (hold === "foreign") await writeUpdateHold(paths, { checkoutPath: "/home/example/checkout", operationId: "op-foreign-0001", createdAt: AT.toISOString() });
      else await writeFile(paths.holdPath, "not json", { mode: 0o600 });
      expect(await admission(paths, fakeLaunchctl({ print: () => ABSENT }).runner)).toMatchObject({ kind: "refused", reason: "hold-foreign" });
      const read = await readApplyJournal(paths);
      expect(read.kind === "valid" && read.journal.state).toBe("running");
      expect(read.kind === "valid" && read.journal.outcome).toBeNull();
      await rm(home!, { recursive: true, force: true });
    }
  });

  it("clears the operation's hold when its journal becomes terminal", async () => {
    const paths = await freshPaths();
    await writeApplyJournal(paths, journal({
      state: "running",
      phases: [{ name: "submitting", at: AT.toISOString() }, { name: "running", at: AT.toISOString() }],
      updater: { label: UPDATER_LAUNCHD_LABEL, pid: 4242, processStartedAt: "example" },
    }));
    await writeUpdateHold(paths, { checkoutPath: "/home/example/checkout", operationId: "op-0123456789", createdAt: AT.toISOString() });
    await mutateApplyJournalLocked(paths, "op-0123456789", (current) => withApplyPhase(current, "build:hold", AT.toISOString()), 200);
    expect((await readUpdateHoldRecord(paths)).kind).toBe("valid");
    await mutateApplyJournalLocked(paths, "op-0123456789", (current) => withApplyPhase(current, "terminal", AT.toISOString(), {
      state: "terminal", outcome: { result: "failed", at: AT.toISOString(), detail: "example" },
    }), 200);
    expect((await readUpdateHoldRecord(paths)).kind).toBe("absent");
  });

  it("never replaces a live job and refuses when the label state is unknown", async () => {
    const paths = await freshPaths();
    const live = fakeLaunchctl({ print: () => ({ code: 0, stdout: "\tpid = 4242\n", stderr: "" }) });
    expect(await admission(paths, live.runner)).toMatchObject({ kind: "refused", reason: "live-job" });
    const unknown = fakeLaunchctl({ print: () => ({ code: 5, stdout: "", stderr: "" }) });
    expect(await admission(paths, unknown.runner)).toMatchObject({ kind: "refused", reason: "job-state-unknown" });
    expect([...live.calls, ...unknown.calls].some((call) => call[0] === "bootstrap")).toBe(false);
    expect(await readApplyJournal(paths)).toEqual({ kind: "absent" });
  });

  it("reconciles an ambiguous bootstrap from the label without submitting again", async () => {
    const paths = await freshPaths();
    let prints = 0;
    const fake = fakeLaunchctl({
      print: () => (++prints === 1 ? ABSENT : { code: 5, stdout: "", stderr: "" }),
      bootstrap: () => 5,
    });
    expect((await admission(paths, fake.runner)).kind).toBe("ambiguous");
    expect(fake.calls.filter((call) => call[0] === "bootstrap")).toHaveLength(1);
    const read = await readApplyJournal(paths);
    expect(read.kind === "valid" && read.journal.state).toBe("submitting");
  });

  it("treats a failed bootstrap whose job is loaded as submitted, and a proven-absent one as failed", async () => {
    const loadedPaths = await freshPaths();
    let prints = 0;
    const loaded = fakeLaunchctl({ print: () => (++prints === 1 ? ABSENT : { code: 0, stdout: "\tpid = 4242\n", stderr: "" }), bootstrap: () => 5 });
    expect(await admission(loadedPaths, loaded.runner)).toEqual({ kind: "submitted", reconciled: true });
    await rm(home!, { recursive: true, force: true });

    const absentPaths = await freshPaths();
    const absent = fakeLaunchctl({ print: () => ABSENT, bootstrap: () => 5 });
    expect(await admission(absentPaths, absent.runner)).toMatchObject({ kind: "refused", reason: "bootstrap-refused" });
    const read = await readApplyJournal(absentPaths);
    expect(read.kind === "valid" && read.journal.outcome?.result).toBe("failed");
  });

  it("cleans up only a job proven ended before admitting the next operation", async () => {
    const paths = await freshPaths();
    const terminal = journal({ state: "terminal", outcome: { result: "succeeded", at: AT.toISOString() } });
    await writeApplyJournal(paths, terminal);
    const running = fakeLaunchctl({ print: () => ({ code: 0, stdout: "\tstate = running\n\tpid = 4242\n", stderr: "" }) });
    expect(await admission(paths, running.runner)).toMatchObject({ kind: "refused", reason: "live-job" });
    expect(running.calls.some((call) => call[0] === "bootout")).toBe(false);
    let booted = false;
    const calls: string[][] = [];
    const ended: LaunchctlRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "bootout") { booted = true; return { code: 0, stdout: "", stderr: "" }; }
      if (args[0] === "bootstrap") return { code: 0, stdout: "", stderr: "" };
      return booted ? ABSENT : { code: 0, stdout: "\tstate = not running\n\tlast exit code = 0\n", stderr: "" };
    };
    // Not running without a recorded exit (never spawned yet, or `(never exited)`) is not "ended".
    for (const unproven of ["\tstate = not running\n", "\tstate = not running\n\tlast exit code = (never exited)\n"]) {
      const fake = fakeLaunchctl({ print: () => ({ code: 0, stdout: unproven, stderr: "" }) });
      expect(await admission(paths, fake.runner)).toMatchObject({ kind: "refused" });
      expect(fake.calls.some((call) => call[0] === "bootout" || call[0] === "bootstrap")).toBe(false);
    }
    expect(await admission(paths, ended)).toEqual({ kind: "submitted", reconciled: false });
    expect(calls.map((call) => call[0])).toEqual(["print", "print", "bootout", "print", "bootstrap"]);
    const read = await readApplyJournal(paths);
    expect(read.kind === "valid" && read.journal.state).toBe("submitting");
  });
});

describe("runner authentication", () => {
  async function submitted(): Promise<{ paths: UpdatePaths; loadedPrint: (pid: number, args?: readonly string[], path?: string) => string }> {
    const paths = await freshPaths();
    const fake = fakeLaunchctl({ print: () => ABSENT });
    await admission(paths, fake.runner);
    const expectedArgs = buildUpdaterProgramArguments(updaterPlistInput(paths, "op-0123456789", LAUNCH));
    return {
      paths,
      loadedPrint: (pid, args = expectedArgs, path = applyPaths(paths).updaterPlistPath) =>
        `\tpath = ${path}\n\tstate = running\n\targuments = {\n${args.map((arg) => `\t\t${arg}`).join("\n")}\n\t}\n\tpid = ${String(pid)}\n`,
    };
  }

  function authenticate(paths: UpdatePaths, print: string, pid = 4242, operationId = "op-0123456789") {
    return authenticateUpdaterRunner({
      paths, runner: async () => ({ code: 0, stdout: print, stderr: "" }), uid: 501, pid, operationId,
      launch: LAUNCH, now: () => new Date(AT.getTime() + 1_000), processStartedAt: async () => "Thu Jan  1 00:00:00 2026", lockWaitMs: 200,
    });
  }

  it("moves the single pending operation to running with the updater identity", async () => {
    const { paths, loadedPrint } = await submitted();
    const running = await authenticate(paths, loadedPrint(4242));
    expect(running.state).toBe("running");
    expect(running.updater).toEqual({ label: UPDATER_LAUNCHD_LABEL, pid: 4242, processStartedAt: "Thu Jan  1 00:00:00 2026" });
    expect(running.phases.map((phase) => phase.name)).toEqual(["submitting", "running"]);
  });

  it("refuses a wrong PID", async () => {
    const { paths, loadedPrint } = await submitted();
    await expect(authenticate(paths, loadedPrint(4243))).rejects.toThrow(/PID is not the job's PID/u);
  });

  it("refuses a wrong loaded definition or plist path", async () => {
    const { paths, loadedPrint } = await submitted();
    await expect(authenticate(paths, loadedPrint(4242, ["/usr/bin/env", "-i", "/opt/other/node"]))).rejects.toThrow(/definition does not match/u);
    await expect(authenticate(paths, loadedPrint(4242, undefined, "/home/example/Library/LaunchAgents/x.plist"))).rejects.toThrow(/private updater plist/u);
  });

  it("refuses a tampered private plist", async () => {
    const { paths, loadedPrint } = await submitted();
    await writeFile(applyPaths(paths).updaterPlistPath, "tampered", { mode: 0o600 });
    await expect(authenticate(paths, loadedPrint(4242))).rejects.toThrow(/does not match the expected definition/u);
  });

  it("refuses without a pending operation naming it", async () => {
    const { paths, loadedPrint } = await submitted();
    await expect(authenticate(paths, loadedPrint(4242), 4242, "op-other-operation")).rejects.toThrow();
    await rm(applyPaths(paths).journalPath);
    await expect(authenticate(paths, loadedPrint(4242))).rejects.toThrow(/no readable apply journal/u);
  });

  it("refuses a second authentication of an already running operation", async () => {
    const { paths, loadedPrint } = await submitted();
    await authenticate(paths, loadedPrint(4242));
    await expect(authenticate(paths, loadedPrint(4242))).rejects.toThrow(/no pending apply operation/u);
  });
});

describe("web console replacement", () => {
  /** The console replacement the cutover runs last, plus the journal it recorded. */
  async function replaced(input: WebReplacementDeps, options: { readonly stopped?: boolean } = {}): Promise<{ outcome: Awaited<ReturnType<typeof replaceWebConsole>>; journal: ApplyJournal }> {
    const outcome = await replaceWebConsole(input, options);
    const read = await readApplyJournal(input.paths);
    if (read.kind !== "valid") throw new Error("the journal is unreadable");
    return { outcome, journal: read.journal };
  }

  async function runningOperation(): Promise<UpdatePaths> {
    const paths = await freshPaths();
    await writeApplyJournal(paths, journal({
      state: "running",
      phases: [{ name: "submitting", at: AT.toISOString() }, { name: "running", at: AT.toISOString() }],
      updater: { label: UPDATER_LAUNCHD_LABEL, pid: 4242, processStartedAt: "example" },
    }));
    return paths;
  }

  function deps(paths: UpdatePaths, overrides: Partial<WebReplacementDeps> & { webPid?: () => number | undefined } = {}): WebReplacementDeps {
    let tick = 0;
    return {
      paths,
      operationId: "op-0123456789",
      runner: async () => {
        const pid = overrides.webPid?.() ?? 777;
        return { code: 0, stdout: `\tpid = ${String(pid)}\n`, stderr: "" };
      },
      uid: 501,
      now: () => new Date(AT.getTime() + (++tick) * 1_000),
      readWebBinding: async () => ({ host: "127.0.0.1", port: 50_123 }),
      loadedWebEnvironment: async () => ({ PATH: "/usr/bin:/bin" }),
      restartWeb: async (_options, policy) => { await policy.onMainLaunchBoundary?.(); return 0; },
      isAlive: () => false,
      fetchServedBuild: async () => ({ version: "0.0.0-example", commit: "a".repeat(40) }),
      expectedBuild: { version: "0.0.0-example", commit: "a".repeat(40) },
      sleep: async () => undefined,
      readinessTimeoutMs: 50,
      ...overrides,
    };
  }

  it("records restarting → launch boundary → new → terminal and verifies PID, readiness and build", async () => {
    const paths = await runningOperation();
    let pid = 777;
    const result = await replaced(deps(paths, {
      webPid: () => pid,
      restartWeb: async (options, policy) => {
        expect(policy.suppressRestoreAfterMainLaunch).toBe(true);
        expect(options.port).toBe(50_123);
        await policy.onMainLaunchBoundary?.();
        pid = 888;
        return 0;
      },
    }));
    expect(result.journal.phases.map((phase) => phase.name)).toEqual(["submitting", "running", "web:restarting", "web:launch-boundary", "web:new"]);
    expect(result.journal.services).toMatchObject([{ id: "web", state: "new", previousPid: 777, newPid: 888 }]);
    expect(result.outcome.ok).toBe(true);
  });

  it("reports the console's sub-steps for the progress view, including a readiness milestone an older lifecycle never emits", async () => {
    for (const milestones of [
      ["runtime-ready", "previous-stopped", "published", "helper-bootstrapped", "main-bootstrapped", "waiting-ready", "ready"],
      ["runtime-ready", "previous-stopped", "published", "helper-bootstrapped", "main-bootstrapped", "ready"],
    ]) {
      const paths = await runningOperation();
      let pid = 777;
      const steps: string[] = [];
      const result = await replaced(deps(paths, {
        webPid: () => pid,
        progress: (step) => { steps.push(step); },
        restartWeb: async (_options, policy) => {
          for (const milestone of milestones) {
            if (milestone === "main-bootstrapped") await policy.onMainLaunchBoundary?.();
            policy.onStep?.(milestone as WebReplacementStep);
          }
          pid = 888;
          return 0;
        },
      }));
      expect(result.outcome.ok).toBe(true);
      expect(steps).toEqual(["staging", "stopping", "publishing", "launching", "launching", "waiting-ready",
        ...(milestones.includes("waiting-ready") ? ["waiting-ready"] : []), "verifying", "verifying"]);
      await rm(home!, { recursive: true, force: true });
    }
  });

  it("a throwing progress observer never changes the console replacement", async () => {
    const paths = await runningOperation();
    let pid = 777;
    const result = await replaced(deps(paths, {
      webPid: () => pid,
      progress: () => { throw new Error("progress observer"); },
      restartWeb: async (_options, policy) => { policy.onStep?.("runtime-ready"); await policy.onMainLaunchBoundary?.(); pid = 888; return 0; },
    }));
    expect(result.outcome.ok).toBe(true);
    expect(result.journal.phases.map((phase) => phase.name)).toEqual(["submitting", "running", "web:restarting", "web:launch-boundary", "web:new"]);
  });

  it("fails when the old PID survives, launchd keeps the old PID, or the build is unexpected", async () => {
    for (const override of [
      { isAlive: () => true },
      {},
      { fetchServedBuild: async () => ({ version: "0.0.0-example", commit: "b".repeat(40) }) },
    ] as Partial<WebReplacementDeps>[]) {
      const paths = await runningOperation();
      let pid = 777;
      const result = await replaced(deps(paths, {
        webPid: () => pid,
        restartWeb: async () => { if (override.fetchServedBuild !== undefined || override.isAlive !== undefined) pid = 888; return 0; },
        ...override,
      }));
      expect(result.outcome.ok).toBe(false);
      expect(result.journal.phases.at(-1)?.name).toBe("web:failed");
      await rm(home!, { recursive: true, force: true });
    }
  });

  it("distinguishes failure before and after the may-have-written boundary", async () => {
    const before = await runningOperation();
    const early = await replaced(deps(before, { restartWeb: async () => 1 }));
    expect(early.outcome.detail).toContain("before the replacement launch");
    expect(early.journal.phases.map((phase) => phase.name)).not.toContain("web:launch-boundary");
    await rm(home!, { recursive: true, force: true });
    const after = await runningOperation();
    const late = await replaced(deps(after, { restartWeb: async (_options, policy) => { await policy.onMainLaunchBoundary?.(); return 1; } }));
    expect(late.outcome.detail).toContain("previous console was deliberately not restored");
    expect(late.journal.phases.map((phase) => phase.name)).toContain("web:launch-boundary");
  });

  it("gives the lifecycle the update's readiness budget, so a slow but healthy start ends web:new", async () => {
    const paths = await runningOperation();
    let pid = 777;
    const budgets: (number | undefined)[] = [];
    const result = await replaced(deps(paths, {
      webPid: () => pid,
      // The lifecycle as it behaves: a console healthy 40 s after its launch is ready only within a longer budget.
      restartWeb: async (_options, policy) => {
        budgets.push(policy.readyTimeoutMs);
        await policy.onMainLaunchBoundary?.();
        pid = 888;
        return (policy.readyTimeoutMs ?? 15_000) >= 40_000 ? 0 : 1;
      },
    }));
    expect(budgets).toEqual([APPLY_WEB_READY_TIMEOUT_MS]);
    expect(APPLY_WEB_READY_TIMEOUT_MS).toBe(180_000);
    expect(result.outcome).toEqual({ ok: true, detail: "replaced" });
    expect(result.journal.phases.at(-1)?.name).toBe("web:new");
    expect(result.journal.services).toMatchObject([{ id: "web", state: "new", previousPid: 777, newPid: 888 }]);
  });

  it("keeps today's failure detail when the lifecycle exits non-zero after the launch boundary", async () => {
    const paths = await runningOperation();
    const late = await replaced(deps(paths, {
      // A console that never became healthy within the budget, or stopped while starting.
      restartWeb: async (_options, policy) => { await policy.onMainLaunchBoundary?.(); return 1; },
    }));
    expect(late.outcome).toEqual({
      ok: false,
      detail: "the web lifecycle failed after the replacement may have started (exit 1); the previous console was deliberately not restored and the console may be down. Run `mono-agent update` again to start it on the new build, or `mono-agent web restart`",
    });
    expect(late.journal.phases.at(-1)?.name).toBe("web:failed");
    expect(late.journal.services).toMatchObject([{ id: "web", state: "failed", previousPid: 777, wasRunning: true }]);
  });

  it("a main bootstrap refused after the launch boundary is a failure the next update retries, never a success", async () => {
    const paths = await runningOperation();
    // The previous console is gone and launchd refused the replacement: nothing is loaded.
    let loaded = true;
    const late = await replaced(deps(paths, {
      runner: async () => (loaded ? { code: 0, stdout: "\tpid = 777\n", stderr: "" } : ABSENT),
      restartWeb: async (_options, policy) => { await policy.onMainLaunchBoundary?.(); loaded = false; return 1; },
    }));
    expect(late.outcome.ok).toBe(false);
    expect(late.outcome.detail).toContain("`mono-agent web restart`");
    expect(late.outcome.detail).toContain("`mono-agent update` again");
    expect(late.journal.services).toMatchObject([{ id: "web", state: "failed", previousPid: 777, wasRunning: true }]);
    const terminal: ApplyJournal = { ...late.journal, state: "terminal", outcome: { result: "failed", at: AT.toISOString() },
      phases: [...late.journal.phases, { name: "terminal", at: AT.toISOString() }] };
    expect(applyRetryLabels({ kind: "valid", journal: terminal })).toEqual([WEB_LAUNCHD_LABEL]);
  });

  it("starts a console an earlier update left down from its recorded replacement definition (no rollback, no previous worker)", async () => {
    const paths = await runningOperation();
    let pid: number | undefined;
    let passed: Record<string, unknown> | undefined;
    const result = await replaced(deps(paths, {
      runner: async () => (pid === undefined ? ABSENT : { code: 0, stdout: `\tpid = ${String(pid)}\n`, stderr: "" }),
      loadedWebEnvironment: async () => { throw new Error("a stopped console has no loaded definition"); },
      onDiskWebEnvironment: async () => ({ PATH: "/usr/bin:/bin", MONO_AGENT_WEB_ALLOWED_HOSTS: "console.example.invalid" }),
      restartWeb: async (options, policy) => { passed = { ...options }; await policy.onMainLaunchBoundary?.(); pid = 888; return 0; },
    }), { stopped: true });
    expect(result.outcome.ok).toBe(true);
    expect(passed).toMatchObject({ host: "127.0.0.1", port: 50_123, env: { MONO_AGENT_WEB_ALLOWED_HOSTS: "console.example.invalid" } });
    expect(result.journal.services).toEqual([expect.objectContaining({ id: "web", state: "new", newPid: 888, wasRunning: true })]);
    expect(result.journal.services[0]).not.toHaveProperty("previousPid");
    // No longer down (someone started it): nothing is changed, and it stays marked for retry.
    await rm(home!, { recursive: true, force: true });
    const again = await runningOperation();
    let restarted = false;
    const loaded = await replaced(deps(again, { restartWeb: async () => { restarted = true; return 0; } }), { stopped: true });
    expect(restarted).toBe(false);
    expect(loaded.outcome.ok).toBe(false);
    expect(loaded.journal.services).toMatchObject([{ id: "web", state: "failed", wasRunning: true }]);
  });

  it("verifies the exact incarnation it launched, not just a different PID", async () => {
    // Recorded at web:new: PID plus start identity.
    const ok = await runningOperation();
    let pid = 777;
    const recorded = await replaced(deps(ok, {
      webPid: () => pid,
      restartWeb: async (_options, policy) => { await policy.onMainLaunchBoundary?.(); pid = 888; return 0; },
      processStartedAt: async (candidate) => `posix-utc-lstart:start-of-${String(candidate)}`,
    }));
    expect(recorded.journal.services).toMatchObject([{ state: "new", newPid: 888, newProcessStartedAt: "posix-utc-lstart:start-of-888" }]);
    await rm(home!, { recursive: true, force: true });
    // Something restarts the console while readiness is probed (same PID reused or a new PID): failed.
    for (const restart of ["same-pid-new-start", "new-pid"] as const) {
      const paths = await runningOperation();
      let current = 777;
      let starts = 0;
      const result = await replaced(deps(paths, {
        webPid: () => current,
        restartWeb: async () => { current = 888; return 0; },
        processStartedAt: async (candidate) => `start-${String(candidate)}-${String(starts++ === 0 ? 0 : restart === "same-pid-new-start" ? 1 : 0)}`,
        fetchServedBuild: async () => {
          if (restart === "new-pid") current = 999;
          return { version: "0.0.0-example", commit: "a".repeat(40) };
        },
      }));
      expect(result.outcome.ok).toBe(false);
      expect(result.outcome.detail).toContain("not the incarnation this run launched");
      await rm(home!, { recursive: true, force: true });
    }
  });

  it("keeps Settings-made appearance (passes only the bind) and never treats the display name as identity", async () => {
    const paths = await runningOperation();
    let pid = 777;
    let passed: Record<string, unknown> | undefined;
    const result = await replaced(deps(paths, {
      webPid: () => pid,
      restartWeb: async (options) => { passed = { ...options }; pid = 888; return 0; },
      // The served console may carry any (Settings-made) name; only the launched incarnation is proof.
      fetchServedBuild: async () => ({ version: "0.0.0-example", commit: "a".repeat(40) }),
    }));
    expect(result.outcome.ok).toBe(true);
    expect(passed).toMatchObject({ host: "127.0.0.1", port: 50_123 });
    expect(passed).not.toHaveProperty("theme");
    expect(passed).not.toHaveProperty("name");
  });

  it("requires the served source provenance the plan expects (a dirty build at the target commit is not the target)", async () => {
    const paths = await runningOperation();
    let pid = 777;
    const result = await replaced(deps(paths, {
      webPid: () => pid,
      restartWeb: async () => { pid = 888; return 0; },
      expectedBuild: { version: "0.0.0-example", commit: "a".repeat(40), sourceState: "clean" },
      fetchServedBuild: async () => ({ version: "0.0.0-example", commit: "a".repeat(40), sourceState: "dirty" }),
    }));
    expect(result.outcome.ok).toBe(false);
    expect(result.outcome.detail).toContain("unexpected build identity");
  });

  it("leaves a console that changed since planning untouched (re-proved under the web lifecycle lock)", async () => {
    const paths = await runningOperation();
    let bootedOut = false;
    const outcome = await replaceWebConsole(deps(paths, {
      verifyUnchanged: async () => "its loaded definition or service record changed since the update planned it",
      // The lifecycle calls the hook under its lock and returns without touching anything.
      restartWeb: async (_options, policy) => (await policy.verifyUnchanged?.() !== undefined ? 1 : (bootedOut = true, 0)),
    }));
    expect(outcome).toMatchObject({ ok: false, skipped: true });
    expect(bootedOut).toBe(false);
    const read = await readApplyJournal(paths);
    expect(read.kind === "valid" && read.journal.services).toMatchObject([{ id: "web", state: "skipped-changed", previousPid: 777 }]);
  });

  it("records the console's stop evidence under its lifecycle lock at the stop itself, and stops nothing without it", async () => {
    const paths = await runningOperation();
    let evidenceBeforeStop: string | undefined;
    let evidenceAfterReproof: string | undefined;
    let pid = 777;
    let files = "a".repeat(64);
    const result = await replaced(deps(paths, {
      webPid: () => pid,
      definitionIdentity: async () => files,
      restartWeb: async (_options, policy) => {
        if (await policy.verifyUnchanged?.() !== undefined) return 1;
        // The re-proof records nothing: staging may still fail without any stop.
        const proved = await readApplyJournal(paths);
        evidenceAfterReproof = proved.kind === "valid" ? proved.journal.services.find((service) => service.id === "web")?.stoppedDefinition : undefined;
        await policy.beforeStop?.();
        const read = await readApplyJournal(paths);
        evidenceBeforeStop = read.kind === "valid" ? read.journal.services.find((service) => service.id === "web")?.stoppedDefinition : undefined;
        files = "b".repeat(64);
        await policy.onMainLaunchBoundary?.();
        pid = 888;
        return 0;
      },
    }));
    expect(evidenceAfterReproof).toBeUndefined();
    expect(evidenceBeforeStop).toBe("a".repeat(64));
    // The published replacement is journaled at the launch boundary too (a retry accepts it).
    expect(result.journal.services).toMatchObject([{ id: "web", state: "new", stoppedDefinition: evidenceBeforeStop, replacementDefinition: "b".repeat(64) }]);

    const failing = await runningOperation();
    let stopped = false;
    const outcome = await replaceWebConsole(deps(failing, {
      mutate: async (path, operationId, change) => {
        const read = await readApplyJournal(path);
        if (read.kind === "valid" && change(read.journal).services.some((service) => service.stoppedDefinition !== undefined)) throw new Error("No space left on device");
        return await mutateApplyJournalLocked(path, operationId, change);
      },
      restartWeb: async (_options, policy) => {
        if (await policy.verifyUnchanged?.() !== undefined) return 1;
        try { await policy.beforeStop?.(); } catch { return 1; }
        stopped = true;
        return 0;
      },
    }));
    expect(stopped).toBe(false);
    expect(outcome).toMatchObject({ ok: false, detail: expect.stringMatching(/stop could not be recorded/u) });
  });

  it("identifies the console by the exact bytes of its full service record and both plists", async () => {
    const identityHome = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-web-identity-")));
    try {
      const web = managedWebPaths(identityHome);
      await mkdir(web.stateDir, { recursive: true });
      await mkdir(web.launchd.launchAgentsDir, { recursive: true });
      await writeFile(web.recordPath, JSON.stringify({ host: "127.0.0.1", port: 50_123, controllerCli: "/opt/example/npm/cli.js", runtimeCli: "/opt/example/runtime/cli.js" }));
      await writeFile(web.launchd.plistPath, "<plist>worker</plist>");
      await writeFile(web.maintenancePlistPath, "<plist>helper</plist>");
      const first = await webDefinitionIdentity(identityHome);
      expect(first).toMatch(/^[0-9a-f]{64}$/u);
      expect(await webDefinitionIdentity(identityHome)).toBe(first);
      // Same bind address and environment, but another controller in the record: a different identity.
      await writeFile(web.recordPath, JSON.stringify({ host: "127.0.0.1", port: 50_123, controllerCli: "/opt/example/clone/cli.js", runtimeCli: "/opt/example/runtime/cli.js" }));
      const controller = await webDefinitionIdentity(identityHome);
      expect(controller).not.toBe(first);
      // Only the helper plist differs: a different identity too.
      await writeFile(web.maintenancePlistPath, "<plist>other helper</plist>");
      expect(await webDefinitionIdentity(identityHome)).not.toBe(controller);
    } finally {
      await rm(identityHome, { recursive: true, force: true });
    }
  });

  it("starts a console an earlier attempt left down only from exactly what it stopped or published, compared under its lock", async () => {
    const down = async (onDisk: string) => {
      const paths = await runningOperation();
      await mutateApplyJournalLocked(paths, "op-0123456789", (current) => withApplyService(current, {
        id: "web", kind: "web", label: "com.mono-agent-web", state: "failed", updatedAt: AT.toISOString(), wasRunning: true,
        stoppedDefinition: "c".repeat(64), replacementDefinition: "d".repeat(64),
      }));
      let started = false;
      let locked = false;
      let comparedUnderLock: boolean | undefined;
      let pid: number | undefined;
      const result = await replaced(deps(paths, {
        runner: async () => (pid === undefined ? ABSENT : { code: 0, stdout: `\tpid = ${String(pid)}\n`, stderr: "" }),
        onDiskWebEnvironment: async () => ({ PATH: "/usr/bin:/bin" }),
        definitionIdentity: async () => { comparedUnderLock ??= locked; return onDisk; },
        repairHint: "Repair it with the example CLI.",
        restartWeb: async (_options, policy) => {
          locked = true;
          if (await policy.verifyUnchanged?.() !== undefined) return 1;
          await policy.beforeStop?.();
          await policy.onMainLaunchBoundary?.();
          started = true;
          pid = 888;
          return 0;
        },
      }), { stopped: true });
      return { started, result, comparedUnderLock };
    };
    // The record and both plists are exactly what was stopped, or the published replacement: started.
    for (const identity of ["c".repeat(64), "d".repeat(64)]) {
      const accepted = await down(identity);
      expect(accepted.started).toBe(true);
      expect(accepted.comparedUnderLock).toBe(true);
    }
    // Anything else (an interrupted publication): never started, never skipped; it needs repair.
    const torn = await down("e".repeat(64));
    expect(torn.started).toBe(false);
    expect(torn.result.outcome).toMatchObject({ ok: false, detail: expect.stringMatching(/the console needs manual repair: .*Repair it with the example CLI\./u) });
    expect(torn.result.outcome).not.toHaveProperty("skipped");
    expect(torn.result.journal.services).toMatchObject([{ id: "web", state: "needs-repair", wasRunning: true, stoppedDefinition: "c".repeat(64) }]);
  });


  it("a console left down whose ownership cannot be re-proved before the start fails (never skipped as changed) and stays marked for retry", async () => {
    const paths = await runningOperation();
    let started = false;
    const result = await replaced(deps(paths, {
      runner: async () => ABSENT,
      onDiskWebEnvironment: async () => ({ PATH: "/usr/bin:/bin" }),
      verifyUnchanged: async () => ({ unprovable: "its ownership could not be re-proved (launchd state could not be read)" }),
      restartWeb: async (_options, policy) => (await policy.verifyUnchanged?.() !== undefined ? 1 : (started = true, 0)),
    }), { stopped: true });
    expect(started).toBe(false);
    expect(result.outcome).toMatchObject({ ok: false });
    expect(result.outcome).not.toHaveProperty("skipped");
    expect(result.outcome.detail).toMatch(/could not be re-proved.*; the console was not touched and is still down\. Run `mono-agent update` again, or `mono-agent web restart`/u);
    expect(result.journal.services).toMatchObject([{ id: "web", state: "failed", wasRunning: true }]);
    expect(result.journal.phases.at(-1)?.name).toBe("web:failed");
  });

  it("reads the environment of a launcher-prefixed console definition (the signed macOS launcher before env -i)", async () => {
    const launcherHome = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-launcher-")));
    try {
      const launcher = installedLauncherFixture(launcherHome, "com.mono-agent-web", "Mono Agent", undefined, "shared");
      const runtime = join(launcherHome, ".mono-agent/runtimes/agent-app/example/node_modules/@mono-agent/app/dist/cli.js");
      const args = buildWebLaunchdProgramArguments({
        label: "com.mono-agent-web", launcherPath: launcher.executable, nodePath: "/opt/example/bin/node", cliPath: runtime,
        cwd: join(launcherHome, ".mono-agent/web"), host: "127.0.0.1", port: 50_123, theme: "evergreen",
        stdoutPath: "/dev/null", stderrPath: "/dev/null",
        environment: { MONO_AGENT_MANAGED_WEB_WORKER: "1", MONO_AGENT_WEB_ALLOWED_HOSTS: "console.example.invalid", PATH: "/usr/bin:/bin" },
      });
      expect(args[0]).toBe(launcher.executable);
      const print = `gui/501/com.mono-agent-web = {\n\tprogram = ${args[0]}\n\targuments = {\n${args.map((arg) => `\t\t${arg}`).join("\n")}\n\t}\n\tpid = 777\n}\n`;
      expect(loadedDefinitionEnvironment(print, launcherHome)).toEqual({ MONO_AGENT_WEB_ALLOWED_HOSTS: "console.example.invalid", PATH: "/usr/bin:/bin" });
      // A prefix that is not this account's installed launcher is refused, never skipped over.
      const foreign = print.replaceAll(launcher.executable, "/opt/example/not-a-launcher");
      expect(loadedDefinitionEnvironment(foreign, launcherHome)).toBeUndefined();
    } finally {
      await rm(launcherHome, { recursive: true, force: true });
    }
  });

  it("changes nothing when the web console is not running", async () => {
    const paths = await runningOperation();
    let restarted = false;
    const result = await replaced(deps(paths, {
      runner: async () => ABSENT,
      restartWeb: async () => { restarted = true; return 0; },
    }));
    expect(restarted).toBe(false);
    expect(result.outcome.ok).toBe(false);
  });
});

describe("console probe address", () => {
  it("probes a wildcard bind on loopback and brackets an IPv6 literal exactly once", async () => {
    const { consoleProbeOrigin } = await import("../service/web/inspection.js");
    expect(consoleProbeOrigin("127.0.0.1", 50_123)).toBe("http://127.0.0.1:50123");
    expect(consoleProbeOrigin("0.0.0.0", 50_123)).toBe("http://127.0.0.1:50123");
    expect(consoleProbeOrigin("::", 50_123)).toBe("http://127.0.0.1:50123");
    expect(consoleProbeOrigin("[::]", 50_123)).toBe("http://127.0.0.1:50123");
    expect(consoleProbeOrigin("::1", 50_123)).toBe("http://[::1]:50123");
    expect(consoleProbeOrigin("[::1]", 50_123)).toBe("http://[::1]:50123");
    expect(consoleProbeOrigin("192.0.2.10", 50_123)).toBe("http://192.0.2.10:50123");
  });

  it("fetches the served build from that address", async () => {
    const { fetchConsoleServedBuild } = await import("../service/update/apply-runner.js");
    const seen: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ console: { build: { version: "0.0.0-example", commit: "a".repeat(40), sourceState: "clean" } } }));
    }) as typeof fetch;
    try {
      for (const host of ["0.0.0.0", "[::]", "[::1]"]) expect(await fetchConsoleServedBuild(host, 50_123)).toMatchObject({ commit: "a".repeat(40) });
    } finally {
      globalThis.fetch = original;
    }
    expect(seen).toEqual([
      "http://127.0.0.1:50123/api/v1/bootstrap", "http://127.0.0.1:50123/api/v1/bootstrap", "http://[::1]:50123/api/v1/bootstrap",
    ]);
  });
});

describe("plan and journal commit and version rules", () => {
  it("accepts SHA-256 object names in both the plan and the journal, and rejects other lengths", async () => {
    const { parseApplyPlan } = await import("../service/update/apply-plan.js");
    const sha256 = { ...PLAN, targetCommit: "c".repeat(64), currentCommit: "d".repeat(64) };
    expect(typeof parseApplyPlan(sha256)).toBe("object");
    expect(parseApplyPlan({ ...PLAN, targetCommit: "c".repeat(50) })).toBe("the plan commits are invalid");
    const record = journal({ plan: sha256, target: { channel: "nightly", commit: "c".repeat(64) } });
    expect(typeof parseApplyJournal(record)).toBe("object");
    expect(typeof parseApplyJournal({ ...record, target: { channel: "nightly", commit: "c".repeat(50) } })).toBe("string");
  });

  it("rejects a stable target version that is not exact SemVer", async () => {
    const { parseApplyPlan } = await import("../service/update/apply-plan.js");
    const stable = { ...PLAN, channel: "stable" as const, currentBranch: null };
    expect(typeof parseApplyPlan({ ...stable, targetVersion: "1.2.3" })).toBe("object");
    for (const version of ["01.2.3", "1.2.3-a..b", "1.2"]) {
      expect(parseApplyPlan({ ...stable, targetVersion: version })).toBe("the plan target version is invalid");
    }
  });
});

describe("runner launch proof", () => {
  it("has its own strict schema and refuses an entry outside the canonical managed closure", async () => {
    const { decodeRunnerLaunchProof, encodeRunnerLaunchProof, verifyRunnerLaunch } = await import("../service/update/apply-runner-launch.js");
    const proof = encodeRunnerLaunchProof({
      schema: "mono-agent.update-apply-runner-launch.v1",
      markerSha256: "a".repeat(64),
      runnerEntrySha256: "b".repeat(64),
      installedAt: AT.toISOString(),
    });
    expect(decodeRunnerLaunchProof(proof).runnerEntrySha256).toBe("b".repeat(64));
    // A maintenance launch proof (different schema and key) never authenticates the runner.
    const maintenance = Buffer.from(JSON.stringify({
      schema: "mono-agent.managed-runtime-launch.v2", markerSha256: "a".repeat(64), maintenanceEntrySha256: "b".repeat(64), installedAt: AT.toISOString(),
    })).toString("base64url");
    expect(() => decodeRunnerLaunchProof(maintenance)).toThrow(/invalid schema/u);
    expect(() => decodeRunnerLaunchProof("not base64url!")).toThrow(/malformed/u);
    await expect(verifyRunnerLaunch({ currentEntrypointPath: "/home/example/dist/update-apply-runner-entry.js", launchProof: proof, homeDir: "/home/example" }))
      .rejects.toThrow(/outside its canonical managed runtime closure/u);
  });
});

describe("pre-bootstrap admission failure", () => {
  it("records terminal failure when the updater plist cannot be written, without bootstrapping", async () => {
    const paths = await freshPaths();
    const fake = fakeLaunchctl({ print: () => ABSENT });
    const result = await admitUpdaterJob({
      paths, runner: fake.runner, uid: 501, now: () => AT, operationId: "op-0123456789",
      checkoutPath: "/home/example/checkout", launch: LAUNCH, lockWaitMs: 200, plan: PLAN,
      writePrivateFile: async () => { throw new Error("example write refusal"); },
    });
    expect(result).toMatchObject({ kind: "refused", reason: "submission-failed" });
    expect(fake.calls.some((call) => call[0] === "bootstrap")).toBe(false);
    const read = await readApplyJournal(paths);
    expect(read.kind === "valid" && read.journal.state).toBe("terminal");
    expect(read.kind === "valid" && read.journal.outcome?.result).toBe("failed");
    // The next admission is not blocked by a stale `submitting` journal.
    expect(await admission(paths, fakeLaunchctl({ print: () => ABSENT }).runner)).toEqual({ kind: "submitted", reconciled: false });
  });
});

describe("runner log", () => {
  it("is owner-only, truncated per operation, scrubbed and capped", async () => {
    const { APPLY_RUNNER_LOG_MAX_BYTES, openApplyRunnerLog } = await import("../service/update/apply-runner-log.js");
    const paths = await freshPaths();
    await writeApplyJournal(paths, journal());
    const logPath = applyPaths(paths).runnerLogPath;
    await writeFile(logPath, "stale previous operation\n", { mode: 0o600 });
    const log = await openApplyRunnerLog(paths, "op-0123456789", () => AT);
    expect(log).toBeDefined();
    log!.write("refused before authentication: file /home/example/private/secret.json is unsafe token=abc123");
    for (let index = 0; index < 2_000; index += 1) log!.write("x".repeat(400));
    log!.close();
    const text = await readFile(logPath, "utf8");
    expect((await stat(logPath)).mode & 0o777).toBe(0o600);
    expect(text).not.toContain("stale previous operation");
    expect(text).not.toContain("/home/example");
    expect(text).not.toContain("abc123");
    expect(text.split("\n")[0]).toBe("2026-01-02T03:04:05.000Z op-0123456789 refused before authentication: file <path> is unsafe token=<redacted>");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(APPLY_RUNNER_LOG_MAX_BYTES);
    expect(text.trimEnd().endsWith("log capped")).toBe(true);
  });

  // Fictional credentials as a registry, git remote or npm config could print them.
  const LEAKY = [
    "GET https://registry.example.invalid/@example/pkg/-/pkg-1.0.0.tgz?X-Amz-Signature=sigSECRET1&X-Amz-Credential=credSECRET2 403",
    "fatal: unable to access 'https://morgan:patSECRET3@git.example.invalid/example/repo.git/': error",
    "//registry.example.invalid/:_authToken=npmSECRET4",
    "\"_password\": \"pwSECRET5\", authorization: Bearer bearerSECRET6, cookie=sessSECRET7",
    "fetching git@git.example.invalid:example/repo.git?token=tokSECRET8",
  ].join(" | ");
  const SECRETS = ["sigSECRET1", "credSECRET2", "patSECRET3", "npmSECRET4", "pwSECRET5", "bearerSECRET6", "sessSECRET7", "tokSECRET8", "/example/repo.git", "pkg-1.0.0.tgz"];

  it("never writes a URL, query string or credential field to the runner log", async () => {
    const { openApplyRunnerLog } = await import("../service/update/apply-runner-log.js");
    const paths = await freshPaths();
    await writeApplyJournal(paths, journal());
    const log = await openApplyRunnerLog(paths, "op-0123456789", () => AT);
    log!.write(`install: ${LEAKY}`);
    log!.close();
    const text = await readFile(applyPaths(paths).runnerLogPath, "utf8");
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    expect(text).toContain("https://registry.example.invalid/…");
  });

  it("never persists a URL or credential in journal details, and scrubs them again in status and JSON output", async () => {
    const { withApplyPhase, withApplyService, summarizeApplyJournal } = await import("../service/update/apply-journal.js");
    const at = AT.toISOString();
    let next = withApplyPhase(journal({ state: "running" }), "build:failed", at, {}, `checkout: git exited 128: ${LEAKY}`);
    next = withApplyService(next, { id: "web", kind: "web", label: "com.mono-agent-web", state: "failed", updatedAt: at, detail: LEAKY });
    next = withApplyPhase(next, "terminal", at, { state: "terminal", outcome: { result: "failed", at, detail: LEAKY } });
    const paths = await freshPaths();
    await writeApplyJournal(paths, next);
    const stored = await readFile(applyPaths(paths).journalPath, "utf8");
    for (const secret of SECRETS) expect(stored).not.toContain(secret);
    // A journal an older build wrote with raw output: the status projection (text and JSON) scrubs it.
    const legacy: ApplyJournal = { ...next, outcome: { result: "failed", at, detail: LEAKY },
      phases: [...next.phases.slice(0, -2), { name: "build:failed", at, detail: LEAKY }, ...next.phases.slice(-1)] };
    const summary = summarizeApplyJournal({ kind: "valid", journal: legacy });
    const json = JSON.stringify(summary);
    const text = renderApplyOperation(summary);
    for (const secret of SECRETS) {
      expect(json).not.toContain(secret);
      expect(text).not.toContain(secret);
    }
  });

  it("never exceeds the cap with a maximum-length operation id, and scrubs paths with spaces and escape-split fields", async () => {
    const { APPLY_RUNNER_LOG_MAX_BYTES, openApplyRunnerLog, scrubRunnerLogMessage } = await import("../service/update/apply-runner-log.js");
    const paths = await freshPaths();
    await writeApplyJournal(paths, journal());
    const log = await openApplyRunnerLog(paths, "o".repeat(128), () => AT);
    for (let index = 0; index < 2_000; index += 1) log!.write("y".repeat(511));
    log!.close();
    const text = await readFile(applyPaths(paths).runnerLogPath, "utf8");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(APPLY_RUNNER_LOG_MAX_BYTES);
    expect(text.trimEnd().endsWith("log capped")).toBe(true);
    expect(scrubRunnerLogMessage("read /home/example/Morgan Example/mono agent/checkout/package.json failed"))
      .toBe("read <path> failed");
    expect(scrubRunnerLogMessage("token\u001b[31m=escSECRET")).not.toContain("escSECRET");
  });

  it("scrubs an escape-split credential in a journal detail", async () => {
    const { boundedDetail } = await import("../service/update/apply-journal.js");
    expect(boundedDetail("git: token\u001b[31m=escSECRET failed")).not.toContain("escSECRET");
  });

  it("refuses a hard-linked log file instead of truncating it", async () => {
    const { openApplyRunnerLog } = await import("../service/update/apply-runner-log.js");
    const { link } = await import("node:fs/promises");
    const paths = await freshPaths();
    await writeApplyJournal(paths, journal());
    const other = join(home!, "other.txt");
    await writeFile(other, "keep me\n", { mode: 0o600 });
    await link(other, applyPaths(paths).runnerLogPath);
    expect(await openApplyRunnerLog(paths, "op-0123456789")).toBeUndefined();
    expect(await readFile(other, "utf8")).toBe("keep me\n");
  });

  it("is mentioned by update status only for a failed or stuck operation", () => {
    const hint = "runner log: ~/.mono-agent/updates/apply-runner.log";
    expect(renderApplyOperation({ state: "submitting", operationId: "op-0123456789", lastPhase: "submitting", updatedAt: AT.toISOString(), services: [] })).toContain(hint);
    expect(renderApplyOperation({ state: "terminal", operationId: "op-0123456789", result: "failed", lastPhase: "terminal", updatedAt: AT.toISOString(), services: [] })).toContain(hint);
    expect(renderApplyOperation({ state: "terminal", operationId: "op-0123456789", result: "succeeded", lastPhase: "terminal", updatedAt: AT.toISOString(), services: [] })).not.toContain(hint);
    expect(renderApplyOperation({ state: "running", operationId: "op-0123456789", lastPhase: "running", updatedAt: AT.toISOString(), services: [] })).not.toContain(hint);
  });
});

describe("first move admission", () => {
  it.each([false, true])("rechecks the legacy layout under the apply lock (mixed: %s)", async (mixed) => {
    const paths = await freshPaths();
    const reservation = reservationPaths(paths.home);
    const packageRoot = "/opt/example/lib/node_modules/@mono-agent/app";
    await ensurePrivateUpdatesDirectory(paths);
    await writeUpdatePolicyLocked(paths, {
      schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot,
      channel: "nightly", allowConsoleApply: true, trustedUpstreams: ["https://example.com/mono-agent.git"], updatedAt: AT.toISOString(),
    });
    const legacy = "discarded-op-0123456789";
    await mkdir(join(reservation.source, legacy), { recursive: true, mode: 0o700 });
    await writeFile(join(reservation.source, legacy, "proof.txt"), "keep this");
    if (mixed) await writeFile(join(reservation.source, "owner-notes.txt"), "keep this too");
    const managed = managedClonePaths(paths.home);
    const handoff: HandoffPlan = {
      schema: HANDOFF_PLAN_SCHEMA, operationId: "op-9876543210", clone: { repo: managed.repo, cliPath: managed.cliPath, packageRoot: managed.packageRoot },
      npm: { packageRoot, cliPath: `${packageRoot}/dist/cli.js`, version: "0.28.0" },
      pins: { endpoint: "https://example.com/mono-agent.git", installedVersion: "0.28.0", tagObject: "b".repeat(40), tagCommit: "a".repeat(40), mainCommit: "c".repeat(40) },
      tools: { node: LAUNCH.nodePath, git: "/usr/bin/git" }, cohort: [], managedElsewhere: [], notRunning: [],
    };
    const { runner, calls } = fakeLaunchctl({ print: () => ABSENT });
    const result = await admitUpdaterJob({ paths, runner, uid: 501, now: () => AT, policyLocked: true,
      operationId: handoff.operationId, checkoutPath: managed.repo, launch: LAUNCH, handoff });
    if (mixed) {
      expect(result).toMatchObject({ kind: "refused", reason: "managed-clone-path-unsafe" });
      expect(calls.some(([command]) => command === "bootstrap")).toBe(false);
      expect(await readFile(join(reservation.source, legacy, "proof.txt"), "utf8")).toBe("keep this");
    } else {
      expect(result).toMatchObject({ kind: "submitted" });
      await expect(stat(reservation.source)).rejects.toMatchObject({ code: "ENOENT" });
      const [group] = await readdir(reservation.discarded);
      expect(await readFile(join(reservation.discarded, group!, "source", legacy, "proof.txt"), "utf8")).toBe("keep this");
    }
  });
});

describe("phase-2 plan in the journal", () => {
  const plan = PLAN;

  it("admission pins the plan and its target; the strict reader rejects a disagreeing plan", async () => {
    const paths = await freshPaths();
    expect(await admitUpdaterJob({
      paths, runner: fakeLaunchctl({ print: () => ABSENT }).runner, uid: 501, now: () => AT, operationId: "op-0123456789",
      checkoutPath: "/home/example/checkout", launch: LAUNCH, lockWaitMs: 200, plan,
    })).toEqual({ kind: "submitted", reconciled: false });
    const read = await readApplyJournal(paths);
    expect(read.kind === "valid" && read.journal.target).toEqual({ channel: "nightly", commit: "c".repeat(40) });
    expect(read.kind === "valid" && read.journal.plan).toEqual(plan);
    expect(typeof parseApplyJournal({ ...journal({ target: { channel: "nightly", commit: "e".repeat(40) } }), plan })).toBe("string");
    // Exactly two operation kinds: a target without a plan is unreadable, never the harness path.
    expect(parseApplyJournal(journal({ target: { channel: "nightly", commit: "c".repeat(40) } }))).toBe("an apply operation with a target has no plan");
    expect(parseApplyJournal({ ...journal({ target: { channel: "nightly", commit: "c".repeat(40) } }), plan: { ...plan, selection: { agents: [], console: false } } }))
      .toBe("the plan selects no service");
    expect(parseApplyJournal({ ...journal({ target: { channel: "nightly", commit: "c".repeat(40), version: "0.28.0" } }), plan }))
      .toBe("the apply plan disagrees with its target");
    expect(typeof parseApplyJournal({ ...journal({ target: { channel: "nightly", commit: "c".repeat(40) } }), plan })).toBe("object");
  });

  it("status explains a failed build and how to recover", () => {
    const failed = journal({
      state: "terminal",
      target: { channel: "nightly", commit: "c".repeat(40) },
      plan,
      phases: [
        { name: "submitting", at: AT.toISOString() },
        { name: "build:failed", at: AT.toISOString(), detail: "install: pnpm install exited 1" },
        { name: "terminal", at: AT.toISOString() },
      ],
      outcome: { result: "failed", at: AT.toISOString(), detail: "the install step failed" },
    });
    const text = renderApplyOperation(summarizeApplyJournal({ kind: "valid", journal: failed }));
    expect(text).toContain("invalid build marker; running services were not touched");
    expect(text).toContain("Run `pnpm install --frozen-lockfile && pnpm run build` in the checkout, then `mono-agent update` again.");
  });
});
