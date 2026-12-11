import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import type { TraceSourceListItem } from "@mono-agent/observability";

import { encodeBackgroundSnapshot } from "../service/background/background-snapshot.js";
import type { BackgroundSnapshot } from "../service/background/background-snapshot.js";
import type { BackgroundDeps, InstanceTarget } from "../service/background/types.js";
import { buildLaunchdProgramArguments, readLaunchdPlistArguments } from "../service/launchd/launchd.js";
import type { LaunchctlRunner } from "../service/launchd/launchd.js";
import { runApplyCutover } from "../service/update/apply-cutover.js";
import type { AgentRestartResult, ApplyCutoverDeps, CutoverAgentState } from "../service/update/apply-cutover.js";
import { agentCutoverLifecycle, agentRunningState, CUTOVER_LIFECYCLE_LOCK_WAIT_MS, memoiseManagedRuntime, serviceOwnershipReproof } from "../service/update/apply-cutover-lifecycle.js";
import type { OwnershipReproof } from "../service/update/apply-cutover-lifecycle.js";
import { APPLY_JOURNAL_SCHEMA, applyRetryLabels, parseApplyJournal, withApplyService } from "../service/update/apply-journal.js";
import type { ApplyJournal } from "../service/update/apply-journal.js";
import type { ApplyPlan, ApplySelection } from "../service/update/apply-plan.js";
import { createApplyProgressReporter } from "../service/update/apply-progress.js";
import type { ApplyProgressSink } from "../service/update/apply-progress.js";
import { updatePaths } from "../service/update/policy.js";

// Fictional fleet: three agents and the console; every path is under the example home.
const TARGET = "c".repeat(40);
const OLD = "b".repeat(40);
const EXPECTED = { version: "0.30.0", commit: TARGET };
const ALPHA = "com.mono-agent.alpha-0123abcd";
const BRAVO = "com.mono-agent.bravo-0123abcd";
const CHARLIE = "com.mono-agent.charlie-0123abcd";
const WEB = "com.mono-agent-web";
const AT = "2026-12-01T10:00:00.000Z";

function plan(selection: ApplySelection = { agents: "all", console: true }, extra: Partial<ApplyPlan> = {}): ApplyPlan {
  return {
    schema: "mono-agent.update-apply-plan.v1", operationId: "op-0123456789", checkoutPath: "/home/example/checkout",
    checkoutIdentity: { root: "1:2", gitDir: "1:3" }, controllerCli: "/home/example/checkout/packages/app/dist/cli.js",
    channel: "nightly", targetCommit: TARGET, currentCommit: OLD, currentBranch: "main", alreadyBuilt: false,
    tools: { node: "/opt/example/node", pnpm: ["/opt/example/pnpm"], pnpmVersion: "11.18.0", git: "/usr/bin/git" },
    // Deliberately unsorted: the cutover orders agents by label and puts the console last.
    cohort: [
      { id: "w", kind: "web-console", label: WEB, helperSourceGuard: null },
      { id: "c", kind: "agent", label: CHARLIE, helperSourceGuard: true },
      { id: "a", kind: "agent", label: ALPHA, helperSourceGuard: true },
      { id: "b", kind: "agent", label: BRAVO, helperSourceGuard: true },
    ],
    managedElsewhere: ["com.mono-agent.delta-0123abcd"], notRunning: ["com.mono-agent.echo-0123abcd"], selection, ...extra,
  };
}

function runningJournal(p: ApplyPlan): ApplyJournal {
  return {
    schema: APPLY_JOURNAL_SCHEMA, operationId: p.operationId, checkoutPath: p.checkoutPath,
    target: { channel: p.channel, commit: p.targetCommit }, plan: p, state: "running", createdAt: AT, updatedAt: AT,
    phases: [{ name: "submitting", at: AT }, { name: "running", at: AT }], services: [],
    updater: { label: "com.mono-agent-update", pid: 4242, processStartedAt: "example" }, outcome: null,
  };
}

interface FakeFleet {
  readonly deps: ApplyCutoverDeps;
  readonly journal: () => ApplyJournal;
  readonly events: string[];
}

/**
 * Orchestration seams with fake agents. Each agent has a PID; a restart gives
 * it a new PID that reports `build` (the target unless overridden).
 */
function fakeFleet(p: ApplyPlan, options: {
  readonly states?: Partial<Record<string, CutoverAgentState>>;
  readonly prepare?: Partial<Record<string, string>>;
  readonly restart?: Partial<Record<string, (pid: number) => AgentRestartResult>>;
  readonly console?: Awaited<ReturnType<ApplyCutoverDeps["inspectConsole"]>>;
  readonly consoleOk?: boolean;
  readonly signal?: AbortSignal;
  readonly onRestart?: (label: string) => void;
} = {}): FakeFleet {
  let journal = runningJournal(p);
  const events: string[] = [];
  let clock = Date.parse(AT);
  const pids = new Map<string, number>([[ALPHA, 101], [BRAVO, 102], [CHARLIE, 103]]);
  const alive = new Set<number>(pids.values());
  let nextPid = 500;
  const deps: ApplyCutoverDeps = {
    plan: p,
    expectedBuild: EXPECTED,
    now: () => new Date((clock += 1_000)),
    mutate: async (change) => {
      const next = change(journal);
      const parsed = parseApplyJournal(next);
      if (typeof parsed === "string") throw new Error(parsed);
      journal = next;
      return next;
    },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    inspectAgent: async (label) => {
      events.push(`inspect ${label}`);
      return options.states?.[label] ?? { state: "running", pid: pids.get(label)!, startId: `start-${String(pids.get(label))}`, build: { version: "0.29.0", commit: OLD, sourceState: "clean" } };
    },
    prepareAgent: async (label) => {
      events.push(`prepare ${label}`);
      return options.prepare?.[label] ?? { label };
    },
    stageCandidate: async (agents) => { events.push(`stage ${String(agents.length)}`); return undefined; },
    restartAgent: async ({ label }) => {
      events.push(`restart ${label}`);
      options.onRestart?.(label);
      const previous = pids.get(label)!;
      alive.delete(previous);
      const pid = nextPid++;
      pids.set(label, pid);
      alive.add(pid);
      return options.restart?.[label]?.(pid) ?? { ok: true, source: { pid, startedAtMs: clock + 1, build: { ...EXPECTED, sourceState: "clean" } } };
    },
    workerPid: async (label) => pids.get(label),
    processStartedAt: async (pid) => (alive.has(pid) ? `start-${String(pid)}` : undefined),
    isAlive: (pid) => alive.has(pid),
    inspectConsole: async () => options.console ?? { state: "running", onTarget: false },
    replaceConsole: async (replace) => {
      events.push(replace.stopped ? "start stopped console" : "replace console");
      const ok = options.consoleOk ?? true;
      await deps.mutate((current) => ({ ...current, services: current.services.map((service) => service.id === "web"
        ? { ...service, state: ok ? "new" : "failed", updatedAt: current.updatedAt } : service) }));
      return { ok, detail: ok ? "replaced" : "the replacement console did not serve /api/v1/bootstrap" };
    },
  };
  return { deps, journal: () => journal, events };
}

const stateOf = (journal: ApplyJournal, id: string) => journal.services.find((service) => service.id === id)?.state;

describe("apply cutover — advisory progress", () => {
  const recorder = () => {
    const events: string[] = [];
    const sink: ApplyProgressSink = {
      step: (code, completed, total) => { events.push(`step ${code}${completed === undefined ? "" : ` ${String(completed)}/${String(total)}`}`); },
      count: (completed, total) => { events.push(`count ${String(completed)}/${String(total)}`); },
      runtime: (phase) => { events.push(`runtime ${phase}`); },
      service: (label, step) => { events.push(`${label === WEB ? "console" : label.slice(15, 20)} ${step ?? "done"}`); },
    };
    return { events, sink };
  };

  it("reports the preflight, each agent's sub-steps and the console in order, and logs preflight timings", async () => {
    const fleet = fakeFleet(plan({ agents: [ALPHA, BRAVO], console: true }));
    const { events, sink } = recorder();
    const notes: string[] = [];
    const restart = fleet.deps.restartAgent;
    const result = await runApplyCutover({
      ...fleet.deps, progress: sink, note: (message) => { notes.push(message); },
      stageCandidate: async (agents, progress) => {
        progress?.closure(0, 1);
        progress?.runtime("copy", 10, 100);
        progress?.closure(1, 1);
        return await fleet.deps.stageCandidate(agents);
      },
      restartAgent: async (agent, hooks) => {
        hooks?.onStep?.("verifying-runtime");
        hooks?.onStep?.("replacing");
        hooks?.onStep?.("waiting-ready");
        return await restart(agent, hooks);
      },
    });
    expect(result).toMatchObject({ ok: true, restarted: 3 });
    expect(events).toEqual([
      "step inspecting 0/3", "count 1/3", "count 2/3",
      "step validating 0/2", "count 1/2",
      "step staging", "count 0/1", "runtime copy", "count 1/1",
      "step restarting-agents 0/2",
      "alpha verifying-runtime", "alpha replacing", "alpha waiting-ready", "alpha verifying", "alpha done", "count 1/2",
      "bravo verifying-runtime", "bravo replacing", "bravo waiting-ready", "bravo verifying", "bravo done", "count 2/2",
      "step replacing-console", "console done",
    ]);
    // Which part of the preflight is slow: one timing note per inspect, prepare and the staging.
    expect(notes.filter((note) => note.startsWith("timing "))).toEqual([
      expect.stringMatching(/^timing inspect com\.mono-agent\.alpha-0123abcd \d+ms$/u),
      expect.stringMatching(/^timing inspect com\.mono-agent\.bravo-0123abcd \d+ms$/u),
      expect.stringMatching(/^timing inspect console \d+ms$/u),
      expect.stringMatching(/^timing prepare com\.mono-agent\.alpha-0123abcd \d+ms$/u),
      expect.stringMatching(/^timing prepare com\.mono-agent\.bravo-0123abcd \d+ms$/u),
      expect.stringMatching(/^timing stage \d+ms$/u),
    ]);
  });

  it("a progress sink that throws changes neither the outcome nor the journal", async () => {
    const throwing: ApplyProgressSink = {
      step: () => { throw new Error("progress step"); }, count: () => { throw new Error("progress count"); },
      runtime: () => { throw new Error("progress runtime"); }, service: () => { throw new Error("progress service"); },
    };
    const quiet = fakeFleet(plan());
    const loud = fakeFleet(plan());
    const expected = await runApplyCutover(quiet.deps);
    expect(await runApplyCutover({ ...loud.deps, progress: throwing })).toEqual(expected);
    expect(loud.journal()).toEqual(quiet.journal());
    expect(loud.events).toEqual(quiet.events);
  });

  it("timing notes and their clock are observation only: throwing ones leave the journal and outcome of a quiet run", async () => {
    for (const select of [plan(), plan({ agents: [ALPHA], console: false })]) {
      const quiet = fakeFleet(select);
      const expected = await runApplyCutover({ ...quiet.deps, note: () => undefined });
      const throwingNote = fakeFleet(select);
      const noted = await runApplyCutover({ ...throwingNote.deps, note: (message) => { if (message.startsWith("timing ")) throw new Error("log full"); } });
      expect(noted).toEqual(expected);
      expect(throwingNote.journal()).toEqual(quiet.journal());
      expect(throwingNote.events).toEqual(quiet.events);
      // A clock that throws on its second read (the end of the first timed step), or returns nonsense.
      let reads = 0;
      const throwingClock = fakeFleet(select);
      expect(await runApplyCutover({ ...throwingClock.deps, clock: () => { reads += 1; if (reads % 2 === 0) throw new Error("clock"); return reads; } })).toEqual(expected);
      expect(throwingClock.journal()).toEqual(quiet.journal());
      const nanClock = fakeFleet(select);
      const notes: string[] = [];
      expect(await runApplyCutover({ ...nanClock.deps, clock: () => Number.NaN, note: (message) => { notes.push(message); } })).toEqual(expected);
      expect(nanClock.journal()).toEqual(quiet.journal());
      expect(notes.filter((note) => note.startsWith("timing "))).toEqual([]);
    }
    // A failing step keeps its own error: the timing note cannot replace it.
    const failing = fakeFleet(plan(), { prepare: { [BRAVO]: "its folder is unreadable" } });
    const quietFailing = fakeFleet(plan(), { prepare: { [BRAVO]: "its folder is unreadable" } });
    const expected = await runApplyCutover(quietFailing.deps);
    expect(await runApplyCutover({ ...failing.deps, note: (message) => { if (message.startsWith("timing ")) throw new Error("log full"); } })).toEqual(expected);
    expect(failing.journal()).toEqual(quietFailing.journal());
  });

  it("a failing reporter never fails the cutover", async () => {
    const fleet = fakeFleet(plan());
    const reporter = createApplyProgressReporter(updatePaths("/home/example/missing"), "op-0123456789", { phase: 1, at: AT });
    expect(await runApplyCutover({ ...fleet.deps, progress: reporter })).toEqual({ ok: true, restarted: 4, notRunning: 1, onTarget: 0 });
    await expect(reporter.flush()).resolves.toBeUndefined();
  });
});

describe("apply cutover — sequence", () => {
  it("restarts every selected agent sorted by label, then the console last, after a whole-cohort preflight", async () => {
    const fleet = fakeFleet(plan());
    const result = await runApplyCutover(fleet.deps);
    expect(result).toEqual({ ok: true, restarted: 4, notRunning: 1, onTarget: 0 });
    // Every prepare and the single staging precede the first restart.
    expect(fleet.events).toEqual([
      `inspect ${ALPHA}`, `inspect ${BRAVO}`, `inspect ${CHARLIE}`,
      `prepare ${ALPHA}`, `prepare ${BRAVO}`, `prepare ${CHARLIE}`, "stage 3",
      `restart ${ALPHA}`, `restart ${BRAVO}`, `restart ${CHARLIE}`, "replace console",
    ]);
    const journal = fleet.journal();
    expect(journal.services.find((service) => service.id === ALPHA)).toMatchObject({ state: "new", previousPid: 101, newPid: 500, newProcessStartedAt: "start-500" });
    expect(stateOf(journal, "web")).toBe("new");
    expect(stateOf(journal, "com.mono-agent.echo-0123abcd")).toBe("not-running");
    expect(stateOf(journal, "com.mono-agent.delta-0123abcd")).toBe("skipped-managed-elsewhere");
    expect(journal.phases.map((phase) => phase.name)).toEqual(["submitting", "running", "cutover:preflight", "cutover:ready"]);
  });

  it("restarts only the selected subset and leaves the console alone unless it is selected", async () => {
    const fleet = fakeFleet(plan({ agents: [BRAVO], console: false }));
    expect(await runApplyCutover(fleet.deps)).toMatchObject({ ok: true, restarted: 1 });
    expect(fleet.events.filter((event) => event.startsWith("restart") || event === "replace console")).toEqual([`restart ${BRAVO}`]);
    expect(fleet.journal().services.map((service) => service.id).sort()).toEqual([BRAVO, "com.mono-agent.delta-0123abcd"].sort());
  });

  it("journals a not-loaded agent not-running and never starts it; it does not block the others", async () => {
    const fleet = fakeFleet(plan(), { states: { [BRAVO]: { state: "not-running" } } });
    expect(await runApplyCutover(fleet.deps)).toMatchObject({ ok: true, restarted: 3, notRunning: 2 });
    expect(fleet.events).not.toContain(`prepare ${BRAVO}`);
    expect(fleet.events).not.toContain(`restart ${BRAVO}`);
    expect(stateOf(fleet.journal(), BRAVO)).toBe("not-running");
  });

  it("journals a not-loaded agent with the caller's text (a move leaves it on the npm installation)", async () => {
    const fleet = fakeFleet(plan(), { states: { [BRAVO]: { state: "not-running" } } });
    const detail = "not loaded; not moved — it stays on the npm installation until the managed clone's CLI starts it";
    expect(await runApplyCutover({ ...fleet.deps, notRunningDetail: detail })).toMatchObject({ ok: true, notRunning: 2 });
    for (const id of [BRAVO, "com.mono-agent.echo-0123abcd"]) {
      expect(fleet.journal().services.find((service) => service.id === id)).toMatchObject({ state: "not-running", detail });
    }
  });

  it("a cohort preflight failure stops nothing", async () => {
    const fleet = fakeFleet(plan(), { prepare: { [CHARLIE]: "its folder does not validate (Model); run `mono-agent validate` in it" } });
    const result = await runApplyCutover(fleet.deps);
    expect(result).toMatchObject({ ok: false, service: CHARLIE, restarted: 0 });
    expect(!result.ok && result.detail).toMatch(/No service was restarted/u);
    expect(fleet.events.some((event) => event.startsWith("restart") || event === "replace console" || event.startsWith("stage"))).toBe(false);
    expect(stateOf(fleet.journal(), CHARLIE)).toBe("failed");
    expect(stateOf(fleet.journal(), ALPHA)).toBe("pending");
    expect(fleet.journal().phases.at(-1)).toMatchObject({ name: "cutover:failed" });
  });

  it("the first failure stops the sequence: later services stay pending, the console is untouched, earlier ones stay new", async () => {
    const fleet = fakeFleet(plan(), { restart: { [BRAVO]: () => ({ ok: false, detail: "readiness — the worker did not report ready" }) } });
    const result = await runApplyCutover(fleet.deps);
    expect(result).toMatchObject({ ok: false, service: BRAVO, restarted: 1 });
    expect(!result.ok && result.detail).toMatch(/Later services were not restarted\. 1 service was restarted onto the new build/u);
    const journal = fleet.journal();
    expect([stateOf(journal, ALPHA), stateOf(journal, BRAVO), stateOf(journal, CHARLIE), stateOf(journal, "web")])
      .toEqual(["new", "failed", "pending", "pending"]);
    expect(fleet.events).not.toContain("replace console");
  });

  it("fails a restart whose new incarnation reports another build", async () => {
    const fleet = fakeFleet(plan({ agents: [ALPHA], console: false }), {
      restart: { [ALPHA]: (pid) => ({ ok: true, source: { pid, startedAtMs: Date.parse(AT) + 60_000, build: { version: "0.29.0", commit: OLD, sourceState: "clean" } } }) },
    });
    const result = await runApplyCutover(fleet.deps);
    expect(result).toMatchObject({ ok: false, service: ALPHA });
    expect(fleet.journal().services.find((service) => service.id === ALPHA)).toMatchObject({ state: "failed", newPid: 500, detail: expect.stringMatching(/not the target build/u) });
  });

  it("fails when launchd's worker is not the process that reported ready", async () => {
    const fleet = fakeFleet(plan({ agents: [ALPHA], console: false }), {
      restart: { [ALPHA]: () => ({ ok: true, source: { pid: 999, startedAtMs: Date.parse(AT) + 60_000, build: { ...EXPECTED, sourceState: "clean" } } }) },
    });
    expect(await runApplyCutover(fleet.deps)).toMatchObject({ ok: false, service: ALPHA });
    expect(fleet.journal().services.find((service) => service.id === ALPHA)?.detail).toMatch(/not the process that reported ready/u);
  });

  it("a failed console replacement fails the operation after every agent is new", async () => {
    const fleet = fakeFleet(plan(), { consoleOk: false });
    const result = await runApplyCutover(fleet.deps);
    expect(result).toMatchObject({ ok: false, restarted: 3, service: WEB });
    expect(stateOf(fleet.journal(), "web")).toBe("failed");
  });

  it("a re-run touches only the services that are not on the target yet", async () => {
    const onTarget: CutoverAgentState = { state: "running", pid: 101, startId: "start-101", build: { ...EXPECTED, sourceState: "clean" } };
    const fleet = fakeFleet(plan(), { states: { [ALPHA]: onTarget }, console: { state: "running", onTarget: true } });
    expect(await runApplyCutover(fleet.deps)).toEqual({ ok: true, restarted: 2, notRunning: 1, onTarget: 2 });
    expect(fleet.events.filter((event) => event.startsWith("restart") || event === "replace console")).toEqual([`restart ${BRAVO}`, `restart ${CHARLIE}`]);
    expect(stateOf(fleet.journal(), ALPHA)).toBe("on-target");
    expect(stateOf(fleet.journal(), "web")).toBe("on-target");
  });

  it("a stop signal lets the in-flight restart finish, then ends with the rest pending", async () => {
    const stop = new AbortController();
    const fleet = fakeFleet(plan(), { signal: stop.signal, onRestart: (label) => { if (label === ALPHA) stop.abort(); } });
    const result = await runApplyCutover(fleet.deps);
    expect(result).toMatchObject({ ok: false, restarted: 1 });
    expect(!result.ok && result.detail).toMatch(/told to stop/u);
    expect([stateOf(fleet.journal(), ALPHA), stateOf(fleet.journal(), BRAVO), stateOf(fleet.journal(), "web")]).toEqual(["new", "pending", "pending"]);
  });
});

// ---------------------------------------------------------------- real lifecycle

const HOME = "/home/example";

function agentTarget(label: string, cliPath: string): InstanceTarget {
  const folder = label.replace(/^com\.mono-agent\./u, "").replace(/-[0-9a-f]{8}$/u, "");
  const logDir = `${HOME}/.mono-agent/logs`;
  const target: InstanceTarget = {
    cwd: `${HOME}/agents/${folder}`, configPath: `${HOME}/agents/${folder}/mono-agent.config.json`, label,
    registryDir: `${HOME}/.mono-agent/trace-sources`, staleAfterMs: 30_000,
    paths: {
      launchAgentsDir: `${HOME}/Library/LaunchAgents`, logDir,
      plistPath: `${HOME}/Library/LaunchAgents/${label}.plist`,
      stdoutPath: `${logDir}/${label}.out.log`, stderrPath: `${logDir}/${label}.err.log`,
    },
    // resolveInstanceTarget pins the updater's own Node, as it does for the recovery helper.
    nodePath: process.execPath, cliPath, controllerCliPath: cliPath,
    configurationEnvironment: { PATH: "/usr/bin:/bin" }, environment: { PATH: "/usr/bin:/bin", MONO_AGENT_MANAGED_WORKER: "1" },
  };
  return { ...target, expectedSnapshot: snapshotFor(target) };
}

function snapshotFor(target: InstanceTarget): BackgroundSnapshot {
  return {
    schema: "mono-agent.background-snapshot.v1", configPath: target.configPath, configFingerprint: "config-fp",
    dotenvPath: `${target.cwd}/.env`, dotenvFingerprint: "dotenv-fp", identityPath: `${target.cwd}/IDENTITY.md`,
    identityFingerprint: "identity-fp", operationalEnvironmentFingerprint: "env-fp",
  };
}

/** One agent and its helper under a stateful fake launchctl; the trace registry follows the processes. */
function fakeAgentHost(label: string, options: {
  readonly stubbornMain?: boolean; readonly neverReady?: boolean; readonly newBuild?: { readonly version: string; readonly commit: string };
  /** launchd refuses the main job's bootstrap (it stays unloaded). */
  readonly refuseMainBootstrap?: boolean;
  /** A plist write that fails in the stopped window. */
  readonly failWrite?: (path: string) => boolean;
  /** The stopped-window log rotation fails. */
  readonly failRotation?: boolean;
  /** launchd refuses the first helper bootstrap (the replacement helper). */
  readonly refuseHelperBootstrapOnce?: boolean;
} = {}) {
  const target = agentTarget(label, "/home/example/checkout/packages/app/dist/cli.js");
  const helperLabel = label.replace("com.mono-agent.", "com.mono-agent-maintenance.");
  const main: { loaded: boolean; pid?: number } = { loaded: true, pid: 4321 };
  const helper: { loaded: boolean; pid?: number } = { loaded: true };
  const alive = new Set<number>([4321]);
  let clock = Date.parse(AT);
  let nextPid = 7000;
  const calls: string[][] = [];
  const removed: string[] = [];
  // Owner-private plists on disk (in memory): the agent's current pair.
  const helperPlist = `${target.paths.launchAgentsDir}/${helperLabel}.plist`;
  const OLD_MAIN = `<plist><dict><key>Label</key><string>${label}</string><key>Generation</key><string>old</string></dict></plist>\n`;
  const OLD_HELPER = `<plist><dict><key>Label</key><string>${helperLabel}</string><key>Generation</key><string>old</string></dict></plist>\n`;
  const files = new Map<string, string>([[target.paths.plistPath, OLD_MAIN], [helperPlist, OLD_HELPER]]);
  let helperRefused = false;
  // The label's startup approval (a supervised restart approved a newer snapshot).
  const approval: { state: "active" | "parked" | "discarded"; parkedWith?: unknown } = { state: "active" };
  // The runtime the loaded definition points at; another install's restart would change it.
  let loadedCli = `${HOME}/.mono-agent/runtimes/agent-app/old/dist/cli.js`;
  const sources: TraceSourceListItem[] = [traceSource(target, 4321, new Date(clock - 3_600_000).toISOString(), { version: "0.29.0", commit: OLD, sourceState: "clean" })];
  // What launchd loaded at the last main bootstrap: the arguments of the plist written then.
  let bootstrappedArgs: readonly string[] | undefined;
  const print = (pid: number | undefined): string => {
    const args = bootstrappedArgs ?? buildLaunchdProgramArguments({
      label, nodePath: target.nodePath, cliPath: loadedCli, configPath: target.configPath,
      cwd: target.cwd, expectedBackgroundSnapshot: encodeBackgroundSnapshot(target.expectedSnapshot!), expectedManagedRuntimeLaunch: "old-proof",
      stdoutPath: target.paths.stdoutPath, stderrPath: target.paths.stderrPath, environment: target.environment,
    });
    return `gui/501/${label} = {\n\tpath = ${target.paths.plistPath}\n\tprogram = ${args[0]}\n\targuments = {\n${args.map((arg) => `\t\t${arg}`).join("\n")}\n\t}\n`
      + `\tworking directory = ${target.cwd}\n\tstdout path = ${target.paths.stdoutPath}\n\tstderr path = ${target.paths.stderrPath}\n`
      + `${pid === undefined ? "" : `\tpid = ${String(pid)}\n`}}\n`;
  };
  const runner: LaunchctlRunner = async (args) => {
    calls.push([...args]);
    const name = args[0] === "bootstrap" ? args[2] ?? "" : args[1]?.split("/").at(-1) ?? "";
    const isHelper = name.includes("com.mono-agent-maintenance.");
    const state = isHelper ? helper : main;
    if (args[0] === "print") {
      if (!state.loaded) return { code: 113, stdout: "", stderr: "Could not find service" };
      return { code: 0, stdout: isHelper ? `gui/501/${helperLabel} = {\n}\n` : print(state.pid), stderr: "" };
    }
    if (args[0] === "bootout") {
      if (!isHelper && options.stubbornMain === true) return { code: 5, stdout: "", stderr: "Boot-out failed: 5: Input/output error" };
      if (state.pid !== undefined) alive.delete(state.pid);
      state.loaded = false;
      delete state.pid;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "bootstrap") {
      if (!isHelper && options.refuseMainBootstrap === true) return { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
      if (isHelper && options.refuseHelperBootstrapOnce === true && !helperRefused) {
        helperRefused = true;
        return { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
      }
      state.loaded = true;
      if (!isHelper) {
        // launchd loads the definition currently on disk, not a cached one.
        bootstrappedArgs = readLaunchdPlistArguments(files.get(target.paths.plistPath) ?? "") ?? bootstrappedArgs;
        const pid = nextPid++;
        state.pid = pid;
        alive.add(pid);
        if (options.neverReady !== true) sources.push(traceSource(target, pid, new Date(clock).toISOString(), { ...(options.newBuild ?? EXPECTED), sourceState: "clean" }));
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const allowUnattendedStop = vi.fn(async () => false);
  const staged: string[] = [];
  const deps: BackgroundDeps = {
    runner, getuid: () => 501, currentPid: () => 9001,
    now: () => clock, sleep: async (ms) => { clock += ms; },
    listRecordedRuns: async () => ({ totalRuns: 0, runs: [], warnings: [] }),
    listTraceSources: (async (input: { registryDir: string }) => ({ registryDir: input.registryDir, sources: [...sources], warnings: [] })) as unknown as BackgroundDeps["listTraceSources"],
    writeFile: async (path, data) => {
      if (options.failWrite?.(path) === true) throw new Error("No space left on device");
      files.set(path, data);
    },
    mkdir: async () => undefined, rm: async (path) => { removed.push(path); files.delete(path); },
    readLaunchdPlist: async (path) => files.get(path),
    inspectLaunchdLogs: async () => { throw new Error("an explicit restart never inspects logs for an activity gate"); },
    rotateStoppedLaunchdLogs: async () => { if (options.failRotation === true) throw new Error("log rotation failed: No space left on device"); },
    parkApprovedSnapshots: async (_target, rollback) => {
      approval.state = "parked";
      approval.parkedWith = rollback;
      return {
        restore: async () => { approval.state = "active"; },
        discard: async () => { approval.state = "discarded"; },
      };
    },
    invalidateApprovedSnapshots: async () => { approval.state = "discarded"; },
    readLaunchdLogMaintenanceIntent: async () => undefined,
    beginLaunchdLogMaintenanceIntent: async () => undefined,
    markLaunchdLogMaintenanceStopped: async (_paths, intent) => ({ ...intent, phase: "stopped" }),
    markLaunchdLogMaintenanceRestoring: async (_paths, intent) => ({ ...intent, phase: "restoring" }),
    markLaunchdLogMaintenanceStopping: async (_paths, intent) => ({ ...intent, phase: "stopping" }),
    clearLaunchdLogMaintenanceIntent: async () => undefined,
    verifyLaunchdPlist: async () => "plist-identity",
    isAlive: (pid) => alive.has(pid),
    ensureManagedRuntime: async (input) => {
      staged.push(input.currentCliPath);
      return { cliPath: `${HOME}/.mono-agent/runtimes/agent-app/target/dist/cli.js`, nodePath: input.nodePath, installRoot: `${HOME}/.mono-agent/runtimes/agent-app/target`,
        packageVersion: EXPECTED.version, cliSha256: "a".repeat(64), nodeAbi: "137", verificationMode: "fast-reuse", launchProof: "target-proof" };
    },
    inspectManagedRuntimeSourceIdentity: async () => ({ packageVersion: EXPECTED.version, cliSha256: "a".repeat(64) }),
    verifyManagedRuntimeLaunch: async () => ({ installRoot: `${HOME}/.mono-agent/runtimes/agent-app/target`, packageVersion: EXPECTED.version,
      cliSha256: "a".repeat(64), sourceClosureSha256: "a".repeat(64), nodeAbi: process.versions.modules, provenanceDetail: "verified" }),
    acquireLifecycleLock: async () => async () => undefined,
    acquireRuntimePublicationBarrier: async () => ({ path: `${HOME}/.mono-agent/locks/runtime.lock`, ownerPid: 9001, release: async () => undefined }),
    captureSnapshot: async (input) => input.expectedSnapshot ?? snapshotFor(input),
    allowUnattendedStop,
    stdout: () => undefined, stderr: () => undefined, spawnTail: async () => 0,
  };
  return { target, deps: { ...deps, ensureManagedRuntime: memoiseManagedRuntime(deps.ensureManagedRuntime) }, runner, calls, alive, staged,
    allowUnattendedStop, sources, helperLabel, helper, main, removed, clock: () => clock, setLoadedCli: (cli: string) => { loadedCli = cli; },
    files, helperPlist, OLD_MAIN, OLD_HELPER, approval };
}

function traceSource(target: InstanceTarget, pid: number, startedAt: string, build: { readonly version: string; readonly commit: string; readonly sourceState: string }): TraceSourceListItem {
  return {
    schema: "agent-runtime.trace-source.v1", sourceId: `mono-agent-${String(pid)}`, label: "Mono Agent", artifactDir: `${target.cwd}/.mono-agent/artifacts`,
    pid, status: "running", startedAt, updatedAt: startedAt, configPath: target.configPath, health: "running", warnings: [],
    metadata: { reason: "startup-complete", lifecycle: { startupCompleted: true }, channels: {}, backgroundSnapshot: target.expectedSnapshot, build },
  } as unknown as TraceSourceListItem;
}

const REPAIR = { repair: "its definitions match neither what this update stopped nor the replacement it wrote (a write was interrupted); it was left untouched" };

function realLifecycleCutover(host: ReturnType<typeof fakeAgentHost>, p: ApplyPlan, extra: Partial<Parameters<typeof agentCutoverLifecycle>[0]> = {}) {
  let journal = runningJournal(p);
  const lifecycle = agentCutoverLifecycle({
    homeDir: HOME, uid: 501, runner: host.runner, candidateCli: host.target.cliPath, backgroundDeps: host.deps,
    globalSources: async () => host.sources.map((source) => ({ pid: source.pid!, configPath: source.configPath!, health: source.health, metadata: source.metadata as Record<string, unknown> })),
    processStartedAt: async (pid) => (host.alive.has(pid) ? `start-${String(pid)}` : undefined),
    // Folder validation reads real files; the reconstructed target is the fixture's. The
    // planned definition and identity (loaded state, definition, plists) are the real code's.
    reconstructTarget: async () => host.target,
    // No config-selected plugins unless a test says so (the real resolver reads the config).
    resolvePackages: async () => [],
    sleep: async () => undefined,
    verifyOwned: async () => undefined,
    // The stop and replacement evidence digests the plists this fake host keeps.
    readPlist: async (path) => {
      const contents = host.files.get(path);
      if (contents === undefined) throw Object.assign(new Error("absent"), { code: "ENOENT" });
      return { contents };
    },
    ...extra,
  });
  const deps: ApplyCutoverDeps = {
    plan: p, expectedBuild: EXPECTED, now: () => new Date(host.clock()),
    mutate: async (change) => {
      const next = change(journal);
      const parsed = parseApplyJournal(next);
      if (typeof parsed === "string") throw new Error(parsed);
      journal = next;
      return next;
    },
    ...lifecycle,
    processStartedAt: async (pid) => (host.alive.has(pid) ? `start-${String(pid)}` : undefined),
    isAlive: (pid) => host.alive.has(pid),
    inspectConsole: async () => ({ state: "not-running" }),
    replaceConsole: async () => ({ ok: false, detail: "not expected" }),
  };
  return { deps, journal: () => journal };
}

describe("apply cutover — real lifecycle with a fake launchctl", () => {
  it("interrupts a busy agent with the ordinary restart, stages the candidate once and verifies the new incarnation", async () => {
    const host = fakeAgentHost(ALPHA);
    const p = plan({ agents: [ALPHA], console: false });
    const cutover = realLifecycleCutover(host, p);
    const result = await runApplyCutover(cutover.deps);
    expect(result).toEqual({ ok: true, restarted: 1, notRunning: 0, onTarget: 0 });
    // No activity probe is consulted: a busy agent is restarted like `mono-agent restart` would.
    expect(host.allowUnattendedStop).not.toHaveBeenCalled();
    // The closure staged from the attested checkout CLI exactly once (preflight), reused by the lifecycle.
    expect(host.staged).toEqual([host.target.cliPath]);
    const verbs = host.calls.filter((call) => call[0] !== "print").map((call) => `${call[0]} ${(call[1] === "gui/501" ? call[2] : call[1])?.split("/").at(-1) ?? ""}`);
    expect(verbs).toEqual([
      `bootout ${host.helperLabel}`, `bootout ${ALPHA}`, `bootstrap ${host.helperLabel}.plist`, `bootstrap ${ALPHA}.plist`,
    ]);
    expect(cutover.journal().services.find((service) => service.id === ALPHA)).toMatchObject({ state: "new", previousPid: 4321, newPid: 7000, newProcessStartedAt: "start-7000" });
    // launchd now runs the published replacement: the staged target runtime and its launch proof.
    const loaded = (await host.runner(["print", `gui/501/${ALPHA}`])).stdout;
    expect(loaded).toContain(`${HOME}/.mono-agent/runtimes/agent-app/target/dist/cli.js`);
    expect(loaded).toContain("target-proof");
    expect(loaded).not.toContain("old-proof");
  });

  it("creates the agent's log files owner-only before its restart bootstraps it (#1523: no helper repair restart afterwards)", async () => {
    const host = fakeAgentHost(ALPHA);
    const order: string[] = [];
    const runner: LaunchctlRunner = async (args) => {
      if (args[0] === "bootstrap") order.push(`bootstrap ${args[2]?.split("/").at(-1) ?? ""}`);
      return await host.runner(args);
    };
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }), {
      backgroundDeps: { ...host.deps, runner, prepareLaunchdLogFile: async (path) => { order.push(`log ${path.split("/").at(-1) ?? ""}`); } },
    });
    expect(await runApplyCutover(cutover.deps)).toMatchObject({ ok: true, restarted: 1 });
    const firstMain = order.indexOf(`bootstrap ${ALPHA}.plist`);
    expect(order.slice(0, firstMain)).toEqual(expect.arrayContaining([`log ${ALPHA}.out.log`, `log ${ALPHA}.err.log`]));
  });

  it("fails an agent whose new incarnation reports another build", async () => {
    const host = fakeAgentHost(ALPHA, { newBuild: { version: "0.29.0", commit: OLD } });
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    expect(await runApplyCutover(cutover.deps)).toMatchObject({ ok: false, service: ALPHA });
    expect(cutover.journal().services.find((service) => service.id === ALPHA)).toMatchObject({ state: "failed", detail: expect.stringMatching(/not the target build/u) });
  });

  it("an old PID that never exits fails the agent, restores its unchanged helper and stops the sequence", async () => {
    const host = fakeAgentHost(ALPHA, { stubbornMain: true });
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA, BRAVO], console: true }));
    // Only alpha is hosted here; bravo would follow it.
    const inspect = cutover.deps.inspectAgent;
    const result = await runApplyCutover({ ...cutover.deps, inspectConsole: async () => ({ state: "running", onTarget: false }),
      inspectAgent: async (label) => (label === ALPHA ? await inspect(label) : { state: "running", pid: 55 }) });
    expect(result).toMatchObject({ ok: false, service: ALPHA, restarted: 0 });
    // The helper was booted out before the stop, then bootstrapped again from its unchanged definition.
    const helperCalls = host.calls.filter((call) => call[0] !== "print" && (call[1]?.includes(host.helperLabel) === true || call[2]?.includes(host.helperLabel) === true)).map((call) => call[0]);
    expect(helperCalls).toEqual(["bootout", "bootstrap"]);
    expect(host.helper.loaded).toBe(true);
    expect(host.alive.has(4321)).toBe(true);
    const alpha = cutover.journal().services.find((service) => service.id === ALPHA);
    expect(alpha).toMatchObject({ state: "failed", previousPid: 4321, detail: expect.stringMatching(/restart failed: launchctl — Failed to restart/u) });
    expect(cutover.journal().services.find((service) => service.id === BRAVO)?.state).toBe("pending");
    expect(cutover.journal().services.find((service) => service.id === "web")?.state).toBe("pending");
  });

  it("a failed restart keeps both definitions and the recovery helper, and is journaled as having been running", async () => {
    const host = fakeAgentHost(ALPHA, { neverReady: true });
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    expect(await runApplyCutover(cutover.deps)).toMatchObject({ ok: false, service: ALPHA });
    // Only the unready worker was stopped; no definition was removed and the helper stays loaded for retry.
    expect(host.removed.filter((path) => path.endsWith(".plist"))).toEqual([]);
    expect(host.helper.loaded).toBe(true);
    expect(host.main.loaded).toBe(false);
    const alpha = cutover.journal().services.find((service) => service.id === ALPHA);
    expect(alpha).toMatchObject({ state: "failed", previousPid: 4321, wasRunning: true, detail: expect.stringMatching(/restart failed: timeout/u) });
    // The next update's plan picks it up although it is no longer loaded.
    expect(applyRetryLabels({ kind: "valid", journal: cutover.journal() })).toEqual([ALPHA]);
  });

  it("a plist write failure after the stop restores the previous pair byte for byte and reloads both, proven loaded", async () => {
    const host = fakeAgentHost(ALPHA, { failWrite: (path) => path.endsWith(`${host.helperLabel}.plist`) && host.files.get(path) === host.OLD_HELPER && host.files.get(host.target.paths.plistPath) !== host.OLD_MAIN });
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    expect(await runApplyCutover(cutover.deps)).toMatchObject({ ok: false, service: ALPHA, restarted: 0 });
    // The main plist had already been replaced when the helper write failed: both are the previous bytes again.
    expect(host.files.get(host.target.paths.plistPath)).toBe(host.OLD_MAIN);
    expect(host.files.get(host.helperPlist)).toBe(host.OLD_HELPER);
    // Never both unloaded: the previous helper and agent were bootstrapped again and are loaded.
    expect(host.helper.loaded).toBe(true);
    expect(host.main.loaded).toBe(true);
    const verbs = host.calls.filter((call) => call[0] !== "print").map((call) => `${call[0]} ${(call[1] === "gui/501" ? call[2] : call[1])?.split("/").at(-1) ?? ""}`);
    expect(verbs).toEqual([`bootout ${host.helperLabel}`, `bootout ${ALPHA}`, `bootstrap ${host.helperLabel}.plist`, `bootstrap ${ALPHA}.plist`]);
    expect(cutover.journal().services.find((service) => service.id === ALPHA)).toMatchObject({ state: "failed", wasRunning: true, previousPid: 4321 });
    // The startup approval was parked (not revoked) before the rewrite and is back with the old pair.
    expect(host.approval).toMatchObject({ state: "active", parkedWith: { previous: null, replacement: expect.stringMatching(/^[0-9a-f]{64}$/u) } });
  });

  it("a stopped-window log rotation failure reloads the unchanged previous pair and never touches the startup approval", async () => {
    const host = fakeAgentHost(ALPHA, { failRotation: true });
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    expect(await runApplyCutover(cutover.deps)).toMatchObject({ ok: false, service: ALPHA, restarted: 0 });
    expect(host.files.get(host.target.paths.plistPath)).toBe(host.OLD_MAIN);
    expect(host.files.get(host.helperPlist)).toBe(host.OLD_HELPER);
    expect(host.helper.loaded).toBe(true);
    expect(host.main.loaded).toBe(true);
    expect(host.approval.state).toBe("active");
  });

  it("a refused replacement-helper bootstrap restores the previous pair and its parked startup approval", async () => {
    const host = fakeAgentHost(ALPHA, { refuseHelperBootstrapOnce: true });
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    expect(await runApplyCutover(cutover.deps)).toMatchObject({ ok: false, service: ALPHA, restarted: 0 });
    expect(host.files.get(host.target.paths.plistPath)).toBe(host.OLD_MAIN);
    expect(host.files.get(host.helperPlist)).toBe(host.OLD_HELPER);
    expect(host.helper.loaded).toBe(true);
    expect(host.main.loaded).toBe(true);
    expect(host.approval.state).toBe("active");
  });

  it("records the stop evidence (the definitions' digest) under the lifecycle lock, before the first bootout", async () => {
    const host = fakeAgentHost(ALPHA);
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    let bootoutsAtEvidence: number | undefined;
    const mutate = cutover.deps.mutate;
    const result = await runApplyCutover({ ...cutover.deps, mutate: async (change) => {
      const next = await mutate(change);
      if (bootoutsAtEvidence === undefined && next.services.some((service) => service.stoppedDefinition !== undefined)) {
        bootoutsAtEvidence = host.calls.filter((call) => call[0] === "bootout").length;
      }
      return next;
    } });
    expect(result).toMatchObject({ ok: true, restarted: 1 });
    expect(bootoutsAtEvidence).toBe(0);
    expect(cutover.journal().services.find((service) => service.id === ALPHA)).toMatchObject({ state: "new", stoppedDefinition: expect.stringMatching(/^[0-9a-f]{64}$/u) });
  });

  it("stops nothing when the stop evidence cannot be recorded", async () => {
    const host = fakeAgentHost(ALPHA);
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    const mutate = cutover.deps.mutate;
    const result = await runApplyCutover({ ...cutover.deps, mutate: async (change) => {
      const next = change(cutover.journal());
      if (next.services.some((service) => service.stoppedDefinition !== undefined)) throw new Error("No space left on device");
      return await mutate(change);
    } });
    expect(result).toMatchObject({ ok: false, service: ALPHA, restarted: 0 });
    expect(host.calls.filter((call) => call[0] === "bootout")).toEqual([]);
    expect(host.main.loaded).toBe(true);
    expect(cutover.journal().services.find((service) => service.id === ALPHA)?.stoppedDefinition).toBeUndefined();
  });

  it("starts a member an earlier attempt stopped only from exactly the definitions it stopped or wrote", async () => {
    const host = fakeAgentHost(ALPHA, { neverReady: true });
    const first = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    expect(await runApplyCutover(first.deps)).toMatchObject({ ok: false, service: ALPHA });
    const entry = first.journal().services.find((service) => service.id === ALPHA)!;
    expect(entry.stoppedDefinition).toMatch(/^[0-9a-f]{64}$/u);
    expect(host.main.loaded).toBe(false);
    const lifecycle = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    // An unready replacement is stopped with its definitions kept: the replacement digest accepts them, and
    // the check goes on to read the on-disk definition (the real reader; this fake host keeps plists in memory).
    expect(await lifecycle.deps.prepareAgent(ALPHA, { stopped: true, definitions: [entry.stoppedDefinition!, entry.replacementDefinition!] }))
      .toMatch(/stopped definition could not be read/u);
    // Different definitions on disk (an interrupted write): never started and never skipped; it needs repair.
    expect(await lifecycle.deps.prepareAgent(ALPHA, { stopped: true, definitions: ["0".repeat(64)] })).toEqual(REPAIR);
  });

  it("never finishes with a stopped member whose definitions match neither digest: it is named for repair and nothing restarts", async () => {
    const fleet = fakeFleet(plan(undefined, { retry: [BRAVO] }), { states: { [BRAVO]: { state: "not-running" } } });
    // An earlier attempt of this operation stopped it (stop evidence).
    await fleet.deps.mutate((journal) => withApplyService(journal, { id: BRAVO, kind: "agent", label: BRAVO, state: "failed", updatedAt: AT, wasRunning: true, stoppedDefinition: "a".repeat(64) }));
    const prepare = fleet.deps.prepareAgent;
    const seen: unknown[] = [];
    const result = await runApplyCutover({
      ...fleet.deps,
      repairHint: "Repair it with the example CLI.",
      prepareAgent: async (label, options) => {
        if (label !== BRAVO) return await prepare(label, options);
        seen.push(options);
        return REPAIR;
      },
    });
    expect(seen).toEqual([{ stopped: true, definitions: ["a".repeat(64)] }]);
    expect(result).toMatchObject({ ok: false, restarted: 0, detail: expect.stringContaining(`${BRAVO} needs manual repair`) });
    expect(fleet.events.filter((event) => event.startsWith("restart") || event === "replace console")).toEqual([]);
    expect(fleet.journal().services.find((service) => service.id === BRAVO)).toMatchObject({
      state: "needs-repair", wasRunning: true, stoppedDefinition: "a".repeat(64), detail: expect.stringContaining("Repair it with the example CLI."),
    });
  });

  it("accepts its own replacement a refused main bootstrap kept: the retry starts it instead of skipping it as changed", async () => {
    const host = fakeAgentHost(ALPHA, { refuseMainBootstrap: true });
    const first = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    expect(await runApplyCutover(first.deps)).toMatchObject({ ok: false, service: ALPHA });
    const entry = first.journal().services.find((service) => service.id === ALPHA)!;
    // The replacement pair stays on disk (helper loaded, main refused), and both digests are journaled.
    expect(host.files.get(host.target.paths.plistPath)).not.toBe(host.OLD_MAIN);
    expect(host.main.loaded).toBe(false);
    expect(entry.stoppedDefinition).toMatch(/^[0-9a-f]{64}$/u);
    expect(entry.replacementDefinition).toMatch(/^[0-9a-f]{64}$/u);
    expect(entry.replacementDefinition).not.toBe(entry.stoppedDefinition);
    const retry = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    // Only the stop digest: the kept replacement would read as needing repair.
    expect(await retry.deps.prepareAgent(ALPHA, { stopped: true, definitions: [entry.stoppedDefinition!] })).toEqual(REPAIR);
    // With the replacement digest it passes the evidence check (and reads its on-disk definition).
    expect(await retry.deps.prepareAgent(ALPHA, { stopped: true, definitions: [entry.stoppedDefinition!, entry.replacementDefinition!] }))
      .not.toEqual(REPAIR);
  });

  it("records the stop evidence at the stop itself: a failure in staging or preparation records nothing", async () => {
    const host = fakeAgentHost(ALPHA);
    const failing = { ...host, deps: { ...host.deps, ensureManagedRuntime: async () => { throw new Error("runtime staging failed"); } } };
    const cutover = realLifecycleCutover(failing, plan({ agents: [ALPHA], console: false }));
    // The cohort staging happens before the restart; let it pass, so the lifecycle's own staging is what fails.
    expect(await runApplyCutover({ ...cutover.deps, stageCandidate: async () => undefined })).toMatchObject({ ok: false, service: ALPHA });
    expect(host.calls.filter((call) => call[0] === "bootout")).toEqual([]);
    expect(cutover.journal().services.find((service) => service.id === ALPHA)?.stoppedDefinition).toBeUndefined();
  });

  it("a move proves the clone's controls in the staged closure's declared capabilities, before any stop", async () => {
    const declared = (capabilities: readonly string[]) => {
      const host = fakeAgentHost(ALPHA);
      const read: string[] = [];
      const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }), {
        requireCapability: "managed-clone-guard-1",
        readCapabilities: async (runtime) => { read.push(runtime.launchProof); return capabilities; },
      });
      return { host, cutover, read };
    };
    const capable = declared(["source-guard-1", "managed-clone-guard-1"]);
    expect(await runApplyCutover(capable.cutover.deps)).toMatchObject({ ok: true, restarted: 1 });
    // Read from the closure that was actually staged (its launch proof), not from a file name.
    expect(capable.read).toEqual(["target-proof"]);
    const older = declared(["source-guard-1", "managed-settings-operation-1"]);
    expect(await runApplyCutover(older.cutover.deps)).toMatchObject({ ok: false, restarted: 0, detail: expect.stringMatching(/does not declare managed-clone-guard-1/u) });
    expect(older.host.calls.filter((call) => call[0] === "bootout")).toEqual([]);
    expect(older.host.main.loaded).toBe(true);
  });

  it("a move with nothing to restart still stages the base closure and proves its capability", async () => {
    const idle = (capabilities: readonly string[], alwaysStage: boolean) => {
      const host = fakeAgentHost(ALPHA);
      host.main.loaded = false;
      const read: string[] = [];
      const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }), {
        requireCapability: "managed-clone-guard-1",
        readCapabilities: async (runtime) => { read.push(runtime.launchProof); return capabilities; },
      });
      return { deps: { ...cutover.deps, alwaysStage }, read };
    };
    // An in-place update with every service stopped stages nothing.
    const update = idle([], false);
    expect(await runApplyCutover(update.deps)).toMatchObject({ ok: true, restarted: 0, notRunning: 1 });
    expect(update.read).toEqual([]);
    // A move does, and refuses a candidate that does not declare the clone's controls.
    const capable = idle(["managed-clone-guard-1"], true);
    expect(await runApplyCutover(capable.deps)).toMatchObject({ ok: true, restarted: 0, notRunning: 1 });
    expect(capable.read).toEqual(["target-proof"]);
    const older = idle(["source-guard-1"], true);
    expect(await runApplyCutover(older.deps)).toMatchObject({ ok: false, detail: expect.stringMatching(/does not declare managed-clone-guard-1/u) });
  });

  it("reports the real lifecycle's restart sub-steps and the staged runtime's phases as advisory progress", async () => {
    const host = fakeAgentHost(ALPHA);
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    const services: string[] = [];
    const steps: string[] = [];
    const progress: ApplyProgressSink = {
      step: (code) => { steps.push(code); }, count: () => undefined, runtime: () => undefined,
      service: (label, step) => { services.push(`${label === ALPHA ? "alpha" : label} ${step ?? "done"}`); },
    };
    expect(await runApplyCutover({ ...cutover.deps, progress })).toMatchObject({ ok: true, restarted: 1 });
    expect(steps).toEqual(["inspecting", "validating", "staging", "restarting-agents"]);
    expect(services).toEqual(["alpha verifying-runtime", "alpha replacing", "alpha waiting-ready", "alpha verifying", "alpha done"]);
  });

  it("a throwing per-closure staging timing note never fails the real staging", async () => {
    const host = fakeAgentHost(ALPHA);
    const notes: string[] = [];
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }), {
      note: (message) => { notes.push(message); if (message.startsWith("timing stage closure")) throw new Error("log full"); },
    });
    expect(await runApplyCutover(cutover.deps)).toMatchObject({ ok: true, restarted: 1 });
    expect(notes).toContainEqual(expect.stringMatching(/^timing stage closure 1\/1 \d+ms$/u));
  });

  it("parks the startup approval during a successful restart and discards it at commit", async () => {
    const host = fakeAgentHost(ALPHA);
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    expect(await runApplyCutover(cutover.deps)).toMatchObject({ ok: true, restarted: 1 });
    expect(host.approval).toMatchObject({ state: "discarded", parkedWith: expect.objectContaining({ previous: null }) });
  });

  it("a refused main bootstrap keeps the proven-loaded replacement helper and the coherent new definitions (never both unloaded)", async () => {
    const host = fakeAgentHost(ALPHA, { refuseMainBootstrap: true });
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    expect(await runApplyCutover(cutover.deps)).toMatchObject({ ok: false, service: ALPHA, restarted: 0 });
    expect(host.helper.loaded).toBe(true);
    expect(host.main.loaded).toBe(false);
    // Both definitions are the replacement pair (the helper records this install and the new runtime).
    expect(host.files.get(host.target.paths.plistPath)).not.toBe(host.OLD_MAIN);
    expect(host.files.get(host.helperPlist)).not.toBe(host.OLD_HELPER);
    expect(host.files.get(host.helperPlist)).toContain("target-proof");
    expect(host.files.get(host.target.paths.plistPath)).toContain("target-proof");
    // The helper was not booted out after the refusal.
    expect(host.calls.filter((call) => call[0] === "bootout").length).toBe(2);
    const alpha = cutover.journal().services.find((service) => service.id === ALPHA);
    expect(alpha).toMatchObject({ state: "failed", wasRunning: true, detail: expect.stringMatching(/restart failed: launchctl/u) });
    expect(applyRetryLabels({ kind: "valid", journal: cutover.journal() })).toEqual([ALPHA]);
    // The old definitions are gone for good: their parked approvals are discarded, not restored.
    expect(host.approval.state).toBe("discarded");
  });

  it("waits out a recovery helper's bootout → bootstrap under the lifecycle lock, then restarts the agent onto the candidate", async () => {
    const host = fakeAgentHost(ALPHA);
    // Harness run 2: the agent's own helper is mid-pass (it holds the lock), the agent is booted out.
    host.main.loaded = false;
    delete host.main.pid;
    host.alive.delete(4321);
    const requests: unknown[] = [];
    const acquireLifecycleLock: BackgroundDeps["acquireLifecycleLock"] = async (_target, options) => {
      requests.push(options);
      if (requests.length === 1) {
        // The lock is granted only after the helper bootstrapped the agent again (old build, new PID).
        host.main.loaded = true;
        host.main.pid = 5555;
        host.alive.add(5555);
        host.sources.push(traceSource(host.target, 5555, new Date(host.clock()).toISOString(), { version: "0.29.0", commit: OLD, sourceState: "clean" }));
      }
      return async () => undefined;
    };
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }), { backgroundDeps: { ...host.deps, acquireLifecycleLock } });
    expect(await runApplyCutover(cutover.deps)).toEqual({ ok: true, restarted: 1, notRunning: 0, onTarget: 0 });
    expect(cutover.journal().services.find((service) => service.id === ALPHA)).toMatchObject({ state: "new", wasRunning: true, previousPid: 5555, newPid: 7000 });
    // Inspection, the ownership re-proof with the restart's snapshot, and the restart all wait for
    // the lock (bounded) instead of misreading or refusing. (The restart's stopped-window log pass
    // also takes the shared log lock, as before.)
    expect(requests.filter((options) => (options as { purpose?: string } | undefined)?.purpose !== "shared-launchd-logs")).toEqual([
      { purpose: "lifecycle", waitTimeoutMs: CUTOVER_LIFECYCLE_LOCK_WAIT_MS },
      { purpose: "lifecycle", waitTimeoutMs: CUTOVER_LIFECYCLE_LOCK_WAIT_MS },
      { purpose: "lifecycle", waitTimeoutMs: CUTOVER_LIFECYCLE_LOCK_WAIT_MS },
    ]);
  });

  it("re-reads an agent that looks not loaded once before journaling it not-running", async () => {
    const host = fakeAgentHost(ALPHA);
    host.main.loaded = false;
    delete host.main.pid;
    host.alive.delete(4321);
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }), {
      // launchd brings it back while the cutover pauses before its one re-read.
      sleep: async () => {
        host.main.loaded = true;
        host.main.pid = 5555;
        host.alive.add(5555);
        host.sources.push(traceSource(host.target, 5555, new Date(host.clock()).toISOString(), { version: "0.29.0", commit: OLD, sourceState: "clean" }));
      },
    });
    expect(await runApplyCutover(cutover.deps)).toMatchObject({ ok: true, restarted: 1, notRunning: 0 });
    // Truly stopped: still journaled not-running after the re-read, and never started.
    const stopped = fakeAgentHost(ALPHA);
    stopped.main.loaded = false;
    delete stopped.main.pid;
    const second = realLifecycleCutover(stopped, plan({ agents: [ALPHA], console: false }));
    expect(await runApplyCutover(second.deps)).toMatchObject({ ok: true, restarted: 0, notRunning: 1 });
    expect(stopped.calls.filter((call) => call[0] === "bootstrap")).toEqual([]);
  });

  it("stops nothing when the agent's lifecycle lock stays held past the bounded wait", async () => {
    const host = fakeAgentHost(ALPHA);
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }), {
      backgroundDeps: { ...host.deps, acquireLifecycleLock: async () => undefined },
    });
    expect(await runApplyCutover(cutover.deps)).toMatchObject({ ok: false, service: ALPHA, restarted: 0 });
    expect(host.calls.filter((call) => call[0] === "bootout" || call[0] === "bootstrap")).toEqual([]);
    expect(cutover.journal().services.find((service) => service.id === ALPHA)).toMatchObject({ state: "failed", detail: expect.stringMatching(/lifecycle lock stayed held/u) });
  });

  it("leaves an agent untouched when it changed between planning and its restart (re-proved under its lifecycle lock)", async () => {
    const host = fakeAgentHost(ALPHA);
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }));
    const stage = cutover.deps.stageCandidate;
    const result = await runApplyCutover({ ...cutover.deps, stageCandidate: async (agents) => {
      // After the cohort preflight: someone restarts the agent from another install.
      host.setLoadedCli(`${HOME}/.mono-agent/runtimes/agent-app/other-install/dist/cli.js`);
      return await stage(agents);
    } });
    expect(result).toMatchObject({ ok: true, restarted: 0, skipped: 1 });
    expect(host.calls.filter((call) => call[0] === "bootout" || call[0] === "bootstrap")).toEqual([]);
    expect(cutover.journal().services.find((service) => service.id === ALPHA)).toMatchObject({ state: "skipped-changed", previousPid: 4321 });
  });

  it("skips an agent another install took over DURING the build: ownership re-proved under its lifecycle lock, nothing touched", async () => {
    const host = fakeAgentHost(ALPHA);
    // The plan (and the hold's roster check) saw it owned; during the build the owner restarted it
    // from another install, so its recovery helper now names that install's CLI.
    const held: string[] = [];
    const acquireLifecycleLock: BackgroundDeps["acquireLifecycleLock"] = async (target) => {
      held.push(target.label);
      return async () => { held.pop(); };
    };
    const verifyOwned = vi.fn(async (label: string): Promise<OwnershipReproof> => {
      // Re-proved while this agent's lifecycle lock is held.
      expect(held).toEqual([label]);
      return { kind: "elsewhere", detail: "it is now controlled by another install (controlled by a different mono-agent install)" };
    });
    host.setLoadedCli(`${HOME}/.mono-agent/runtimes/agent-app/other-install/dist/cli.js`);
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }), { backgroundDeps: { ...host.deps, acquireLifecycleLock }, verifyOwned });
    expect(await runApplyCutover(cutover.deps)).toEqual({ ok: true, restarted: 0, notRunning: 0, onTarget: 0, skipped: 1 });
    expect(verifyOwned).toHaveBeenCalledWith(ALPHA);
    expect(host.calls.filter((call) => call[0] === "bootout" || call[0] === "bootstrap")).toEqual([]);
    expect(host.staged).toEqual([]);
    expect(cutover.journal().services.find((service) => service.id === ALPHA)).toMatchObject({
      state: "skipped-changed", previousPid: 4321, detail: expect.stringMatching(/left untouched: it is now controlled by another install/u),
    });
  });

  it("re-checks ownership immediately before the stop: a takeover after preparation leaves the agent untouched", async () => {
    const host = fakeAgentHost(ALPHA);
    let owner: OwnershipReproof;
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }), { verifyOwned: async () => owner });
    const stage = cutover.deps.stageCandidate;
    const result = await runApplyCutover({ ...cutover.deps, stageCandidate: async (agents) => {
      owner = { kind: "elsewhere", detail: "it is now controlled by another install (controlled by a different mono-agent install)" };
      return await stage(agents);
    } });
    expect(result).toMatchObject({ ok: true, restarted: 0, skipped: 1 });
    expect(host.calls.filter((call) => call[0] === "bootout" || call[0] === "bootstrap")).toEqual([]);
    expect(cutover.journal().services.find((service) => service.id === ALPHA)).toMatchObject({ state: "skipped-changed", detail: expect.stringMatching(/another install|different mono-agent install/u) });
  });

  it("fails (never skips as changed) a running agent whose ownership cannot be re-proved: unreadable launchd state", async () => {
    const host = fakeAgentHost(ALPHA);
    // The real re-proof against a launchctl that cannot be read: unknown ownership.
    const verifyOwned = serviceOwnershipReproof(`${HOME}/checkout/packages/app/dist/cli.js`, {
      homeDir: HOME, uid: 501, launchctl: async () => ({ code: 5, stdout: "", stderr: "Input/output error" }),
    });
    expect(await verifyOwned(ALPHA)).toMatchObject({ kind: "unprovable" });
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }), { verifyOwned });
    const result = await runApplyCutover(cutover.deps);
    expect(result).toMatchObject({ ok: false, service: ALPHA, restarted: 0, detail: expect.stringMatching(/ownership could not be re-proved.*`mono-agent update` again/u) });
    expect(result).not.toHaveProperty("skipped");
    expect(host.calls.filter((call) => call[0] === "bootout" || call[0] === "bootstrap")).toEqual([]);
    expect(cutover.journal().services.find((service) => service.id === ALPHA)).toMatchObject({ state: "failed" });
  });

  it("fails an agent whose ownership becomes unprovable right before the stop; it is not stopped and stays marked for retry", async () => {
    const host = fakeAgentHost(ALPHA);
    let owner: OwnershipReproof;
    const cutover = realLifecycleCutover(host, plan({ agents: [ALPHA], console: false }), { verifyOwned: async () => owner });
    const stage = cutover.deps.stageCandidate;
    const result = await runApplyCutover({ ...cutover.deps, stageCandidate: async (agents) => {
      owner = { kind: "unprovable", detail: "its ownership could not be re-proved (launchd state could not be read)" };
      return await stage(agents);
    } });
    expect(result).toMatchObject({ ok: false, service: ALPHA, restarted: 0 });
    expect(host.calls.filter((call) => call[0] === "bootout" || call[0] === "bootstrap")).toEqual([]);
    expect(cutover.journal().services.find((service) => service.id === ALPHA)).toMatchObject({
      state: "failed", wasRunning: true, detail: expect.stringMatching(/ownership could not be re-proved.*it was not stopped/u),
    });
  });

  it("stages and restarts with plugins resolved beside the candidate install, the same roots for both", async () => {
    const host = fakeAgentHost(ALPHA);
    const bases: string[] = [];
    const stagedPackages: unknown[] = [];
    const stage = host.deps.ensureManagedRuntime;
    const cutover = realLifecycleCutover({ ...host, deps: { ...host.deps, ensureManagedRuntime: async (input) => { stagedPackages.push(input.additionalPackages); return await stage(input); } } },
      plan({ agents: [ALPHA], console: false }), {
        resolvePackages: async (input) => { bases.push(input.appBase ?? "default"); return [{ packageName: "@example/channel", packageSource: `${HOME}/checkout/node_modules/@example/channel` }]; },
      });
    expect(await runApplyCutover(cutover.deps)).toMatchObject({ ok: true, restarted: 1 });
    expect(new Set(bases)).toEqual(new Set([pathToFileURL(host.target.cliPath).href]));
    // Staging and the lifecycle asked for the same plugin roots; the closure was staged from the candidate.
    expect(stagedPackages.filter((packages) => (packages as unknown[]).length > 0)).toHaveLength(2);
    expect(new Set(host.staged)).toEqual(new Set([host.target.cliPath]));
  });

  it("reads an agent's running build from its own registry when it does not publish to the machine-wide one", async () => {
    const host = fakeAgentHost(ALPHA);
    host.sources.splice(0, host.sources.length, traceSource(host.target, 4321, AT, { ...EXPECTED, sourceState: "clean" }));
    const state = await agentRunningState({
      runner: host.runner, uid: 501, homeDir: HOME, globalSources: async () => [],
      privateRegistryDir: async (definition) => `${definition.cwd}/.mono-agent/trace-sources`,
      readSources: async (dir) => (dir === `${host.target.cwd}/.mono-agent/trace-sources`
        ? host.sources.map((source) => ({ pid: source.pid!, configPath: source.configPath!, health: source.health, metadata: source.metadata as Record<string, unknown> }))
        : undefined),
    }, ALPHA);
    expect(state).toMatchObject({ state: "running", pid: 4321, build: { version: EXPECTED.version, commit: TARGET, sourceState: "clean" } });
  });
});

describe("apply cutover — console taken over during the build", () => {
  it("leaves a console another install took over untouched (skipped-changed) and still restarts the agents", async () => {
    const fleet = fakeFleet(plan(), { console: { state: "changed", detail: "it is no longer controlled by this install (controlled by a different mono-agent install)" } });
    const result = await runApplyCutover(fleet.deps);
    expect(result).toEqual({ ok: true, restarted: 3, notRunning: 1, onTarget: 0, skipped: 1 });
    expect(fleet.events).not.toContain("replace console");
    expect(fleet.journal().services.find((service) => service.id === "web")).toMatchObject({
      state: "skipped-changed", detail: expect.stringMatching(/left untouched: it is no longer controlled by this install/u),
    });
  });
});

describe("apply cutover — retry after a failed update", () => {
  it("fails (never succeeds) when a console left down cannot be inspected; it stays marked for retry", async () => {
    const fleet = fakeFleet(plan({ agents: [], console: true }, { retry: [WEB] }), {
      console: { state: "unknown", detail: "its ownership could not be re-proved (launchd state could not be read)" },
    });
    expect(await runApplyCutover(fleet.deps)).toMatchObject({ ok: false, restarted: 0, detail: expect.stringMatching(/the console could not be inspected: its ownership could not be re-proved/u) });
    expect(fleet.journal().services.find((service) => service.id === "web")).toMatchObject({ state: "failed", wasRunning: true });
    expect(applyRetryLabels({ kind: "valid", journal: { ...fleet.journal(), state: "terminal", outcome: { result: "failed", at: AT }, phases: [...fleet.journal().phases, { name: "terminal", at: AT }] } })).toEqual([WEB]);
  });

  it("starts a console an earlier update's replacement left down (retry), and leaves an ordinary stopped console alone", async () => {
    const fleet = fakeFleet(plan({ agents: [], console: true }, { retry: [WEB] }), { console: { state: "not-running" } });
    expect(await runApplyCutover(fleet.deps)).toMatchObject({ ok: true, restarted: 1, notRunning: 0 });
    expect(fleet.events).toContain("start stopped console");
    expect(fleet.journal().services.find((service) => service.id === "web")).toMatchObject({ wasRunning: true });
    const plain = fakeFleet(plan({ agents: [], console: true }), { console: { state: "not-running" } });
    expect(await runApplyCutover(plain.deps)).toMatchObject({ ok: true, restarted: 0, notRunning: 1 });
    expect(plain.events.filter((event) => event.includes("console"))).toEqual([]);
    // Not selected: not started.
    const unselected = fakeFleet(plan({ agents: [ALPHA], console: false }, { retry: [WEB] }), { console: { state: "not-running" } });
    await runApplyCutover(unselected.deps);
    expect(unselected.events.filter((event) => event.includes("console"))).toEqual([]);
  });

  it("restarts an agent an earlier failed update left stopped, preparing it from its on-disk definition", async () => {
    const stoppedCalls: boolean[] = [];
    const fleet = fakeFleet(plan({ agents: [ALPHA], console: false }, { retry: [ALPHA] }), {
      states: { [ALPHA]: { state: "not-running" } },
    });
    const prepare = fleet.deps.prepareAgent;
    const result = await runApplyCutover({ ...fleet.deps, prepareAgent: async (label, options) => { stoppedCalls.push(options.stopped); return await prepare(label, options); } });
    expect(result).toMatchObject({ ok: true, restarted: 1, notRunning: 0 });
    expect(stoppedCalls).toEqual([true]);
    expect(fleet.journal().services.find((service) => service.id === ALPHA)).toMatchObject({ state: "new", wasRunning: true });
  });

  it("derives the retry list from the previous operation until each agent is new", () => {
    const at = AT;
    const base = runningJournal(plan(undefined, { retry: [CHARLIE] }));
    const previous: ApplyJournal = { ...base, state: "terminal", outcome: { result: "failed", at },
      phases: [...base.phases, { name: "terminal", at }],
      services: [
        { id: ALPHA, kind: "agent", label: ALPHA, state: "new", updatedAt: at, wasRunning: true },
        { id: BRAVO, kind: "agent", label: BRAVO, state: "failed", updatedAt: at, wasRunning: true, previousPid: 102 },
        { id: CHARLIE, kind: "agent", label: CHARLIE, state: "pending", updatedAt: at },
      ] };
    expect(typeof parseApplyJournal(previous)).toBe("object");
    expect(applyRetryLabels({ kind: "valid", journal: previous })).toEqual([BRAVO, CHARLIE]);
    expect(applyRetryLabels({ kind: "absent" })).toEqual([]);
  });
});
