import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WebHostUpdateApplyRequest } from "@mono-agent/web";

import { createConsoleHostUpdate } from "../service/update/console-adapter.js";
import { applyFromConsole, readConsoleApplyOperation } from "../service/update/console-apply.js";
import { clearUpdateHold, writeUpdateHold } from "../service/update/apply-hold.js";
import { APPLY_JOURNAL_SCHEMA, applyPaths, readApplyJournal, withApplyPhase, writeApplyJournal } from "../service/update/apply-journal.js";
import type { ApplyJournal } from "../service/update/apply-journal.js";
import type { ApplyPlan } from "../service/update/apply-plan.js";
import { runApplyPreflight } from "../service/update/apply-preflight.js";
import type { ApplyPreflightInput, ApplyPreflightResult } from "../service/update/apply-preflight.js";
import { reconcileEndedUpdater, UPDATER_LAUNCHD_LABEL } from "../service/update/apply-updater.js";
import { BUILD_LOCK_FILENAME } from "../service/update/build-lock.js";
import { UPDATE_RUNNER_INCOMPATIBLE_DETAIL, UpdateRunnerIncompatibleError } from "../service/update/apply-runner-launch.js";
import { changeUpdatePolicy, readHostUpdateStatus, runHostUpdateCheck } from "../service/update/host-update.js";
import { serviceId } from "../service/update/inventory.js";
import { readUpdatePolicy, updatePaths, UpdateLockBusyError } from "../service/update/policy.js";
import type { HostUpdateReport, UpdateServiceEntry } from "../service/update/types.js";
import { createUpdateFixture } from "./fixtures/update-check-fixture.js";

const absentJob = { code: 113, stdout: "", stderr: "Could not find service" };
const reconcileFixture = (env: Parameters<typeof readHostUpdateStatus>[0]) => reconcileEndedUpdater({
  paths: updatePaths(env.homeDir), runner: env.launchctl, uid: env.uid, now: env.now,
});
const at = "2030-01-02T12:00:00.000Z";
const target = { channel: "stable", version: "1.3.0", commit: "b".repeat(40), checkedAt: at } as const;
const label = "com.mono-agent.atlas-00000001";
const stopped = "com.mono-agent.orchard-00000002";
const elsewhere = "com.mono-agent.beacon-00000003";
const web = "com.mono-agent-web";
const input: WebHostUpdateApplyRequest = {
  confirmed: true, expectedTarget: target, selection: { agents: [serviceId(label)], console: false },
};
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

async function fixture(options: { readonly enroll?: boolean; readonly expired?: boolean } = {}) {
  const f = createUpdateFixture();
  cleanups.push(f.cleanup);
  f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
  const now = new Date(Date.parse(at) + (options.expired === true ? 13 : 1) * 60 * 60_000);
  const launchctl = vi.fn(async (_args: readonly string[]) => ({ code: 0, stdout: "\tpid = 42\n", stderr: "" }));
  const local = f.env({ now: () => now });
  const env = { ...local, platform: "darwin" as const, launchctl };
  if (options.enroll !== false) await changeUpdatePolicy(env, { channel: "stable" });
  const base = await readHostUpdateStatus(local);
  const paths = updatePaths(env.homeDir);
  const cli = join(env.packageRoot, "dist/cli.js");
  const service = (serviceLabel: string, kind: UpdateServiceEntry["kind"], ownership: UpdateServiceEntry["ownership"]): UpdateServiceEntry => ({
    id: serviceId(serviceLabel), kind, ownership, displayName: kind === "web-console" ? "Web console" : "Example agent", ownershipEvidence: "loaded",
    ownershipReason: "Example", loaded: true, runningBuild: { state: "unknown", reason: "build_identity_unavailable" }, needsRestart: true,
  });
  const report: HostUpdateReport = {
    status: {
      ...base.status, channel: "stable", inventory: "launchd", enrollment: options.enroll === false ? "default" : "enrolled",
      target: { channel: target.channel, ref: "v1.3.0", commit: target.commit, version: target.version },
      availability: { state: "available" }, stale: false, lastCheckedAt: at, apply: { available: true, reasons: [] },
      services: [service(label, "agent", "owned"), service(web, "web-console", "owned"), service(elsewhere, "agent", "managed-elsewhere")],
    },
    detail: { ...base.detail, cliPath: cli, services: [label, web, elsewhere].map((name) => ({ id: serviceId(name), label: name, plistPath: `/home/example/${name}.plist` })) },
  };
  const plan: ApplyPlan = {
    schema: "mono-agent.update-apply-plan.v1", operationId: "op-0000000000000001", controllerCli: cli,
    checkoutPath: f.checkout, checkoutIdentity: { root: "1:1", gitDir: "1:2" }, channel: "stable",
    targetCommit: target.commit, targetVersion: target.version, currentCommit: "a".repeat(40), currentBranch: "main", alreadyBuilt: false,
    tools: { node: "/home/example/node", pnpm: ["/home/example/pnpm"], pnpmVersion: "11.18.0", git: "/usr/bin/git" },
    selection: { agents: "all", console: true },
    cohort: [{ kind: "agent", label, id: serviceId(label), helperSourceGuard: true }, { kind: "web-console", label: web, id: serviceId(web), helperSourceGuard: null }],
    notRunning: [stopped], managedElsewhere: [elsewhere],
  };
  const journal: ApplyJournal = {
    schema: APPLY_JOURNAL_SCHEMA, operationId: plan.operationId, checkoutPath: plan.checkoutPath, plan,
    target: { channel: plan.channel, commit: plan.targetCommit, version: target.version }, state: "running",
    createdAt: at, updatedAt: at, phases: [{ name: "submitting", at }, { name: "running", at }], services: [],
    updater: { label: UPDATER_LAUNCHD_LABEL, pid: 42, processStartedAt: "fixture-start" }, outcome: null,
  };
  const reverify = vi.fn(async () => env as typeof env | undefined);
  const read = vi.fn(async () => report);
  const preflight = vi.fn(async (request: ApplyPreflightInput): Promise<ApplyPreflightResult> => ({
    kind: "plan", plan: { ...plan, operationId: request.operationId, selection: request.selection! }, restart: [label], onTarget: [],
  }));
  const materialize = vi.fn(async () => ({ nodePath: "/home/example/node", entryPath: "/home/example/runner.js", launchProof: "example" }));
  const admit = vi.fn(async () => ({ kind: "submitted", reconciled: false }) as const);
  return { env, plan, paths, report, journal, reverify, read, preflight, materialize, admit, launchctl, reconcile: reconcileFixture };
}

describe("console update admission", () => {
  it("checks and preflights a real fixture checkout with a fake owned console and no service mutations", async () => {
    const f = createUpdateFixture();
    cleanups.push(f.cleanup);
    f.writePolicy();
    f.writeMarker(f.git(f.checkout, "rev-parse", "HEAD"));
    const commit = f.publish("Synthetic update");
    const record = {
      host: "127.0.0.1", port: 5050, theme: "evergreen", controllerCli: join(f.packageRoot, "dist/cli.js"),
      runtimeNode: "/home/example/node", runtimeCli: "/home/example/runtime/dist/cli.js",
    };
    const args = ["/usr/bin/env", "-i", record.runtimeNode, record.runtimeCli, "web", "run", "--host", record.host,
      "--port", String(record.port), "--theme", record.theme];
    const env = f.env({ platform: "darwin", now: () => new Date(at), inventory: {
      listDirectory: async () => [`${web}.plist`], listLoadedLabels: async () => [web], webRecord: async () => record,
      consoleProcess: { pid: 42, build: { version: "0.27.1", commit: f.git(f.checkout, "rev-parse", "HEAD"), sourceState: "clean" } },
    }, launchctl: async (argv) => {
      expect(argv[0]).toBe("print");
      if (argv[1]?.endsWith(`/${UPDATER_LAUNCHD_LABEL}`)) return absentJob;
      expect(argv[1]).toMatch(/com\.mono-agent-web$/u);
      return { code: 0, stdout: ["\tprogram = /usr/bin/env", "\targuments = {", ...args.map(arg => `\t\t${arg}`), "\t}", "\tpid = 42"].join("\n"), stderr: "" };
    } });
    expect((await runHostUpdateCheck(env)).error).toBeNull();
    expect((await readHostUpdateStatus(env)).status).toMatchObject({ apply: { available: true }, target: { commit } });
    const admit = vi.fn(async () => ({ kind: "submitted", reconciled: false }) as const);
    const result = await applyFromConsole(async () => env, { confirmed: true, selection: { agents: [], console: true }, expectedTarget: { channel: "nightly", commit, checkedAt: at } }, {
      reconcile: reconcileFixture,
      preflight: async (options) => await runApplyPreflight({ ...options, guiDomain: async () => true,
        freeBytes: async () => ({ device: "1", free: 100 * 1024 ** 3 }),
        resolveTools: async () => ({ node: "/home/example/node", pnpm: ["/home/example/pnpm"], pnpmVersion: "11.18.0", git: "/usr/bin/git" }),
      }),
      materialize: async () => ({ nodePath: "/home/example/node", entryPath: "/home/example/runner.js", launchProof: "example" }),
      admit,
    });
    expect(result).toMatchObject({ result: "accepted" });
    expect(admit).toHaveBeenCalledWith(env, expect.objectContaining({ targetCommit: commit, selection: { agents: [], console: true }, cohort: [expect.objectContaining({ kind: "web-console" })] }), expect.anything());
  });

  it("resolves opaque IDs and passes the host's exact plan to the one-shot admission", async () => {
    const f = await fixture();
    const reply = await applyFromConsole(f.reverify, input, f);
    expect(f.preflight).toHaveBeenCalledWith(expect.objectContaining({ env: f.env, selection: { agents: [label], console: false } }));
    const preflight = await f.preflight.mock.results[0]!.value;
    if (preflight?.kind !== "plan") throw new Error("Expected a plan");
    expect(f.materialize).toHaveBeenCalledWith(f.env, preflight.plan);
    expect(f.admit).toHaveBeenCalledWith(f.env, preflight.plan, await f.materialize.mock.results[0]!.value);
    expect(reply).toEqual({ result: "accepted", operationId: preflight.plan.operationId });
    expect(f.reverify).toHaveBeenCalledTimes(2);
  });

  it.each([{ all: true } as const, { agents: [], console: true } as const])("passes all or console-only selection: %j", async (selection) => {
    const f = await fixture();
    await applyFromConsole(f.reverify, { ...input, selection }, f);
    expect(f.preflight).toHaveBeenCalledWith(expect.objectContaining({ selection: { agents: "all" in selection ? "all" : [], console: true } }));
  });

  it("gives path-free refresh guidance for a legacy binding of the same checkout", async () => {
    const f = await fixture();
    const policy = JSON.parse(await readFile(f.paths.policyPath, "utf8"));
    delete policy.packageRoot;
    await writeFile(f.paths.policyPath, JSON.stringify(policy), { mode: 0o600 });
    const response = await applyFromConsole(f.reverify, input, { ...f, read: readHostUpdateStatus });
    expect(response).toMatchObject({ result: "refused", code: "update_preflight_refused", message: expect.stringMatching(/legacy form.*--channel.*from this install/u) });
    expect(JSON.stringify(response)).not.toContain(f.env.packageRoot);
    expect(f.preflight).not.toHaveBeenCalled();
  });

  it("enrolls a default install only if it still has no policy, independently of the echoed target", async () => {
    const f = await fixture({ enroll: false });
    const nightly = { channel: "nightly", commit: target.commit, checkedAt: at } as const;
    f.read.mockResolvedValue({ ...f.report, status: { ...f.report.status, channel: "nightly", target: { ...nightly, ref: "main" } } });
    f.preflight.mockImplementation(async (request) => {
      expect(await readUpdatePolicy(f.paths)).toMatchObject({ kind: "valid", policy: { channel: "nightly", allowConsoleApply: true } });
      const { targetVersion: _, ...plan } = f.plan;
      return { kind: "plan", plan: { ...plan, channel: "nightly", operationId: request.operationId }, restart: [label], onTarget: [] };
    });
    expect(await applyFromConsole(f.reverify, { ...input, expectedTarget: nightly }, f)).toMatchObject({ result: "accepted" });
  });

  it("rejects expired or superseded confirmation before preflighting", async () => {
    const expired = await fixture({ expired: true });
    expect(await applyFromConsole(expired.reverify, input, expired)).toMatchObject({ code: "update_target_changed" });
    expect(expired.preflight).not.toHaveBeenCalled();
    const current = await fixture();
    expect(await applyFromConsole(current.reverify, { ...input, expectedTarget: { ...target, checkedAt: "2030-01-02T11:00:00.000Z" } }, current)).toMatchObject({ code: "update_target_changed" });
    expect(current.preflight).not.toHaveBeenCalled();
  });

  it.each([{ targetVersion: "1.4.0" }, { targetCommit: "c".repeat(40) }])("rejects a stable version or release commit changed upstream: %j", async (changed) => {
    const f = await fixture();
    f.preflight.mockResolvedValue({ kind: "plan", plan: { ...f.plan, ...changed }, restart: [label], onTarget: [] });
    expect(await applyFromConsole(f.reverify, input, f)).toMatchObject({ code: "update_target_changed" });
    expect(f.materialize).not.toHaveBeenCalled();
  });

  it("refuses policy opt-out and lost ownership, including changes while preparing the runner", async () => {
    const f = await fixture();
    f.materialize.mockImplementationOnce(async () => {
      await changeUpdatePolicy(f.env, { allowConsoleApply: false });
      return { nodePath: "/home/example/node", entryPath: "/home/example/runner.js", launchProof: "example" };
    });
    expect(await applyFromConsole(f.reverify, input, f)).toMatchObject({ code: "console_apply_disabled" });
    expect(f.admit).not.toHaveBeenCalled();
    f.preflight.mockClear();
    expect(await applyFromConsole(f.reverify, input, f)).toMatchObject({ code: "console_apply_disabled" });
    expect(f.preflight).not.toHaveBeenCalled();
    await changeUpdatePolicy(f.env, { allowConsoleApply: true });
    f.reverify.mockResolvedValueOnce(f.env).mockResolvedValueOnce(undefined);
    expect(await applyFromConsole(f.reverify, input, f)).toMatchObject({ code: "console_apply_unsupported" });
    expect(f.admit).not.toHaveBeenCalled();
  });

  it("refuses an already active operation and an agent managed elsewhere", async () => {
    const f = await fixture();
    expect(await applyFromConsole(f.reverify, { ...input, selection: { agents: [serviceId(elsewhere)], console: false } }, f)).toMatchObject({ code: "update_preflight_refused" });
    await writeApplyJournal(f.paths, f.journal);
    expect(await applyFromConsole(f.reverify, input, f)).toMatchObject({ code: "update_in_progress" });
    expect(f.preflight).not.toHaveBeenCalled();
  });

  it("admits a managed clone like a source checkout, including its same-SHA move onto main", async () => {
    const f = await fixture();
    const nightly = { channel: "nightly", commit: target.commit, checkedAt: at } as const;
    f.read.mockResolvedValue({ ...f.report, status: {
      ...f.report.status, channel: "nightly", target: { ...nightly, ref: "main" }, availability: { state: "up-to-date" },
      install: { ...f.report.status.install, sourceKind: "updater-managed-clone" },
    } });
    const { targetVersion: _, ...stable } = f.plan;
    const plan = { ...stable, channel: "nightly", sourceKind: "updater-managed-clone", currentBranch: null, alreadyBuilt: true, reattachMain: { from: "a".repeat(40) } } as const;
    f.preflight.mockResolvedValueOnce({ kind: "already-built", restart: [], onTarget: [label], plan });
    expect(await applyFromConsole(f.reverify, { ...input, expectedTarget: nightly }, f)).toMatchObject({ result: "accepted" });
    expect(f.admit).toHaveBeenCalledTimes(1);
    // The admitted plan keeps the clone's source kind and its same-SHA reattach.
    expect(f.admit).toHaveBeenCalledWith(f.env, expect.objectContaining({
      sourceKind: "updater-managed-clone", reattachMain: { from: "a".repeat(40) }, targetCommit: target.commit, alreadyBuilt: true,
    }), expect.anything());
  });

  it("does not materialize for no-op and never exposes raw preflight diagnostics", async () => {
    const f = await fixture();
    f.preflight.mockResolvedValueOnce({ kind: "already-built", plan: { ...f.plan, alreadyBuilt: true }, restart: [], onTarget: [label] });
    expect(await applyFromConsole(f.reverify, input, f)).toEqual({ result: "nothing-to-do" });
    f.preflight.mockResolvedValue({ kind: "refused", refusals: [{ code: "checkout-dirty", message: "private stderr: /home/example/work", services: [label] }] });
    const result = await applyFromConsole(f.reverify, input, f);
    expect(result).toMatchObject({ code: "update_preflight_refused", message: expect.stringContaining("local changes") });
    expect(JSON.stringify(result)).not.toMatch(/stderr|\/home\/example|com\.mono-agent/u);
    expect(f.materialize).not.toHaveBeenCalled();
  });

  it("refuses a stale confirmation: blockers that appeared after the snapshot are all named in fixed text, never their detail", async () => {
    const f = await fixture();
    // The snapshot the browser confirmed said available; by admission the host has two new blockers.
    f.preflight.mockResolvedValue({ kind: "refused", refusals: [
      { code: "checkout-dirty", message: "untracked /home/example/checkout/notes.txt" },
      { code: "inventory-incomplete", message: "Some mono-agent services have unknown ownership.", services: [label], serviceReasons: [{ label, reason: "orphaned controller" }] },
      { code: "pnpm-version-mismatch", message: "pnpm 12.0.0 at /opt/example/bin/pnpm" },
    ] });
    const result = await applyFromConsole(f.reverify, input, f);
    expect(result).toMatchObject({ result: "refused", code: "update_preflight_refused" });
    const message = (result as { message: string }).message;
    for (const text of ["The source checkout has local changes.", "The host could not verify the full service roster.",
      "No compatible pnpm is installed on the host, and the updater cannot install one."]) expect(message).toContain(text);
    expect(JSON.stringify(result)).not.toMatch(/\/home\/example|\/opt\/example|com\.mono-agent|orphaned/u);
    expect(f.materialize).not.toHaveBeenCalled();
    expect(f.admit).not.toHaveBeenCalled();
  });

  it("projects a failed operation's typed cause in fixed text, never the journal's detail", async () => {
    const f = await fixture();
    const failed = (phase: ApplyJournal["phases"][number]): ApplyJournal => ({
      ...f.journal, state: "terminal", updater: { label: UPDATER_LAUNCHD_LABEL },
      phases: [...f.journal.phases, phase, { name: "terminal", at }],
      outcome: { result: "failed", at, detail: "pnpm said https://morgan:PASSCANARY@registry.example.invalid/x" },
    });
    for (const [phase, code] of [
      [{ name: "build:failed", at, detail: "install: pnpm install exited 1" }, "install_failed"],
      [{ name: "build:failed", at, detail: "tools: npm could not download pnpm 11.20.0" }, "build_tool_unavailable"],
      [{ name: "build:failed", at, detail: "verify-plan: the roster changed" }, "plan_changed"],
      [{ name: "web:failed", at, detail: "the console did not come back" }, "update_failed"],
    ] as const) {
      await writeApplyJournal(f.paths, failed(phase));
      const operation = await readConsoleApplyOperation(f.env);
      expect(operation).toMatchObject({ result: "failed", failure: { code, message: expect.any(String), remedy: expect.any(String) } });
      expect(JSON.stringify(operation)).not.toMatch(/PASSCANARY|morgan|registry\.example|exited 1|roster changed/u);
    }
    // Active or succeeded: no failure.
    await writeApplyJournal(f.paths, f.journal);
    expect(await readConsoleApplyOperation(f.env, async () => false)).not.toHaveProperty("failure");
  });

  it.each([
    [".mono-agent-build.json", "The host's current build could not be verified. Run mono-agent update status on the host for details."],
    [BUILD_LOCK_FILENAME, "A build is running on the host, or an interrupted build left its lock. Wait for it to finish, then try again; if it persists, run mono-agent update on the host for recovery steps."],
  ] as const)("refuses to materialize or admit if the runner source stops being attested (%s)", async (file, message) => {
    const f = await fixture();
    f.preflight.mockImplementationOnce(async (request) => {
      // Simulate the marker becoming invalid (or a build lock appearing) as
      // preflight completes. The host must check again before packing dist.
      await writeFile(join(f.plan.checkoutPath, file), "not an attestation\n", { mode: 0o600 });
      return { kind: "plan", plan: { ...f.plan, operationId: request.operationId }, restart: [label], onTarget: [] };
    });
    expect(await applyFromConsole(f.reverify, input, f)).toEqual({ result: "refused", code: "update_preflight_refused", message });
    expect(f.materialize).not.toHaveBeenCalled();
    expect(f.admit).not.toHaveBeenCalled();
  });

  it("only treats an exception from admission as uncertain", async () => {
    const f = await fixture();
    const failure = new Error("Synthetic diagnostic");
    f.preflight.mockRejectedValueOnce(failure);
    await expect(applyFromConsole(f.reverify, input, f)).rejects.toBe(failure);
    f.materialize.mockRejectedValueOnce(failure);
    await expect(applyFromConsole(f.reverify, input, f)).rejects.toBe(failure);
    expect(f.admit).not.toHaveBeenCalled();
    f.admit.mockRejectedValueOnce(failure);
    expect(await applyFromConsole(f.reverify, input, f)).toEqual({ result: "uncertain", diagnostic: failure });
    const outcome = await applyFromConsole(f.reverify, input, {
      ...f, policyLock: async (_path, _label, operation) => { await operation(); throw failure; },
    });
    expect(outcome).toMatchObject({ result: "accepted", diagnostic: failure });
    expect(f.admit).toHaveBeenCalledTimes(2);
  });

  it("refuses before admission when the install's runner predates its isolated runtime", async () => {
    const f = await fixture();
    f.materialize.mockRejectedValueOnce(new UpdateRunnerIncompatibleError());
    expect(await applyFromConsole(f.reverify, input, f))
      .toEqual({ result: "refused", code: "update_preflight_refused", message: UPDATE_RUNNER_INCOMPATIBLE_DETAIL });
    expect(f.admit).not.toHaveBeenCalled();
    expect(await readApplyJournal(f.paths)).toMatchObject({ kind: "absent" });
  });

  it("refuses a policy lock conflict or changed policy without claiming the target changed", async () => {
    const f = await fixture();
    expect(await applyFromConsole(f.reverify, input, {
      ...f, policyLock: async () => { throw new UpdateLockBusyError("Policy"); },
    })).toMatchObject({ code: "update_in_progress" });
    f.materialize.mockImplementationOnce(async () => {
      await changeUpdatePolicy(f.env, { autoCheck: false });
      return { nodePath: "/home/example/node", entryPath: "/home/example/runner.js", launchProof: "example" };
    });
    expect(await applyFromConsole(f.reverify, input, f)).toMatchObject({ code: "update_preflight_refused", message: expect.stringContaining("policy") });
    expect(f.admit).not.toHaveBeenCalled();
  });

  it("rejects an unready adapter definitively and admits only one console preflight at a time", async () => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let preflighting!: () => void;
    const started = new Promise<void>((resolve) => { preflighting = resolve; });
    f.preflight.mockImplementationOnce(async (request) => {
      preflighting();
      await gate;
      return { kind: "already-built", plan: { ...f.plan, operationId: request.operationId, alreadyBuilt: true }, restart: [], onTarget: [label] };
    });
    const adapter = createConsoleHostUpdate({
      consoleProcess: { pid: 42, build: undefined },
      environment: async () => ({ kind: "ready", env: f.env }),
      engine: { read: f.read, check: async () => ({ report: f.report, error: null, errorDetail: null }) },
      applyEngine: f,
    });
    expect(await adapter.apply!(input)).toMatchObject({ code: "update_not_started" });
    expect(f.preflight).not.toHaveBeenCalled();
    adapter.start();
    await expect.poll(async () => await adapter.status().catch(() => undefined)).toMatchObject({ state: "ready" });
    const first = adapter.apply!(input);
    try {
      await started;
      expect(await adapter.apply!(input)).toMatchObject({ code: "update_in_progress" });
      expect(f.preflight).toHaveBeenCalledTimes(1);
    } finally {
      release();
      try { expect(await first).toEqual({ result: "nothing-to-do" }); }
      finally { adapter.stop(); }
    }
    expect(f.admit).not.toHaveBeenCalled();
  });
});

describe("console progress projection", () => {
  it("reconstructs pending services from the plan, then projects only path-free progress and outcomes", async () => {
    const f = await fixture();
    await writeApplyJournal(f.paths, f.journal);
    expect(await readConsoleApplyOperation(f.env)).toMatchObject({ result: "active", services: [
      { id: serviceId(label), state: "pending" }, { id: serviceId(web), state: "pending" },
      { id: serviceId(stopped), state: "not-running" }, { id: serviceId(elsewhere), state: "skipped-managed-elsewhere" },
    ] });
    const restarting = withApplyPhase(f.journal, "web:restarting", at, {
      services: [{ id: "web", kind: "web", label: web, state: "restarting", updatedAt: at, previousPid: 48, detail: "private /home/example/work" }],
    });
    await writeApplyJournal(f.paths, restarting);
    expect(await readConsoleApplyOperation(f.env)).toMatchObject({ stage: "restarting-console", result: "active" });
    await writeApplyJournal(f.paths, withApplyPhase(restarting, "terminal", at, { state: "terminal", outcome: { result: "failed", at, detail: "subprocess /home/example/log" } }));
    const failure = await readConsoleApplyOperation(f.env);
    expect(failure).toMatchObject({ result: "failed", operationId: f.plan.operationId });
    expect(JSON.stringify(failure)).not.toMatch(/subprocess|previousPid|\/home\/example|com\.mono-agent/u);
    expect(await readConsoleApplyOperation({ ...f.env, packageRoot: "/home/example/other" })).toBe(null);
  });

  it("reports a proven ended updater as interrupted without modifying its journal", async () => {
    const f = await fixture();
    await writeApplyJournal(f.paths, f.journal);
    f.launchctl.mockResolvedValue({ code: 0, stdout: "\tstate = not running\n\tlast exit code = 1\n", stderr: "" });
    const path = applyPaths(f.paths).journalPath;
    const disk = await readFile(path, "utf8");
    expect(await readConsoleApplyOperation(f.env)).toMatchObject({ result: "interrupted", recoveryRequired: true });
    expect(await readFile(path, "utf8")).toBe(disk);
    f.launchctl.mockResolvedValue({ code: 1, stdout: "", stderr: "Unknown state" });
    expect(await readConsoleApplyOperation(f.env)).toMatchObject({ result: "active" });
    expect(await applyFromConsole(f.reverify, input, f)).toMatchObject({ code: "update_in_progress" });
    f.launchctl.mockResolvedValue(absentJob);
    const foreign = { checkoutPath: f.plan.checkoutPath, operationId: "op-0000000000000099", createdAt: at };
    await writeUpdateHold(f.paths, foreign);
    expect(await applyFromConsole(f.reverify, input, f)).toMatchObject({ code: "update_preflight_refused" });
    expect(await readFile(path, "utf8")).toBe(disk);
    expect(f.preflight).not.toHaveBeenCalled();
    expect(await clearUpdateHold(f.paths, foreign.operationId)).toBe(true);
    await writeUpdateHold(f.paths, { ...foreign, operationId: f.journal.operationId });
    expect(await applyFromConsole(f.reverify, input, f)).toMatchObject({ result: "accepted" });
    expect(await readConsoleApplyOperation(f.env)).toMatchObject({ result: "interrupted", recoveryRequired: false });
    expect(await readApplyJournal(f.paths)).toMatchObject({ kind: "valid", journal: { state: "terminal", outcome: { result: "abandoned" } } });
    await expect(readFile(f.paths.holdPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([[{ agents: [], console: true }, web], [{ agents: [label], console: false }, label]] as const)(
    "projects only the selected service for a subset, even after the runner recorded other rows: %j", async (selection, selected) => {
      const f = await fixture();
      await writeApplyJournal(f.paths, { ...f.journal, plan: { ...f.plan, selection }, services: [
        { id: elsewhere, label: elsewhere, kind: "agent", state: "skipped-managed-elsewhere", updatedAt: at },
        { id: web, label: web, kind: "web", state: "restarting", updatedAt: at },
        { id: label, label, kind: "agent", state: "new", updatedAt: at },
      ] });
      const progress = await readConsoleApplyOperation(f.env);
      expect(progress).toMatchObject({ services: [expect.objectContaining({ id: serviceId(selected) })] });
    },
  );

  it("projects SHA-256, stopped retries, wasRunning and skipped-changed without leaking journal fields", async () => {
    const f = await fixture();
    const commit = "0123abcd".repeat(8);
    const retryPlan = { ...f.plan, targetCommit: commit, retry: [stopped, web] };
    const journal = { ...f.journal, plan: retryPlan, target: { channel: "stable", commit, version: target.version } } as const;
    await writeApplyJournal(f.paths, journal);
    expect(await readConsoleApplyOperation(f.env)).toMatchObject({ target: { commit }, services: expect.arrayContaining([
      { id: serviceId(stopped), kind: "agent", displayName: "orchard", state: "pending" },
      { id: serviceId(web), kind: "web-console", displayName: "Web console", state: "pending" },
    ]) });
    await writeApplyJournal(f.paths, withApplyPhase(journal, "terminal", at, { state: "terminal", outcome: { result: "failed", at }, services: [
      { id: stopped, kind: "agent", label: stopped, state: "skipped-changed", updatedAt: at, wasRunning: true },
      { id: label, kind: "agent", label, state: "failed", updatedAt: at, wasRunning: true },
      { id: "web", kind: "web", label: web, state: "failed", updatedAt: at, wasRunning: true },
    ] }));
    const progress = await readConsoleApplyOperation(f.env);
    expect(progress).toMatchObject({ result: "failed", retryServiceIds: expect.arrayContaining([serviceId(label), serviceId(stopped), serviceId(web)]),
      services: expect.arrayContaining([expect.objectContaining({ id: serviceId(stopped), state: "skipped-changed" })]) });
    expect(JSON.stringify(progress)).not.toContain("wasRunning");
    await writeApplyJournal(f.paths, { ...journal, plan: { ...retryPlan, selection: { agents: "all", console: false } } });
    expect(JSON.stringify((await readConsoleApplyOperation(f.env)))).not.toContain(serviceId(web));
  });

  it("coalesces concurrent progress reads and reuses a probe only for the same fresh journal revision", async () => {
    const f = await fixture();
    await writeApplyJournal(f.paths, f.journal);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.launchctl.mockImplementationOnce(async () => {
      await gate;
      return { code: 0, stdout: "\tpid = 42\n", stderr: "" };
    });
    let now = Date.parse(at);
    const adapter = createConsoleHostUpdate({
      consoleProcess: { pid: 42, build: undefined },
      environment: async () => ({ kind: "ready", env: f.env }),
      engine: { read: f.read, check: async () => ({ report: f.report, error: null, errorDetail: null }) },
      clock: () => now,
    });
    adapter.start();
    try {
      await expect.poll(async () => await adapter.status().catch(() => undefined)).toMatchObject({ state: "ready" });
      const reads = Array.from({ length: 5 }, () => adapter.operation!());
      try { await expect.poll(() => f.launchctl.mock.calls.length).toBe(1); }
      finally { release(); await Promise.all(reads); }
      expect(await Promise.all(reads)).toEqual(Array(5).fill(expect.objectContaining({ result: "active" })));
      expect(f.launchctl).toHaveBeenCalledTimes(1);
      now += 1_000;
      expect(await adapter.operation!()).toMatchObject({ result: "active" });
      expect(f.launchctl).toHaveBeenCalledTimes(1);

      const later = new Date(Date.parse(at) + 1_000).toISOString();
      await writeApplyJournal(f.paths, withApplyPhase(f.journal, "build:hold", later));
      expect(await adapter.operation!()).toMatchObject({ updatedAt: later, stage: "building" });
      expect(f.launchctl).toHaveBeenCalledTimes(2);

      now += 1_501;
      expect(await adapter.operation!()).toMatchObject({ updatedAt: later, stage: "building" });
      expect(f.launchctl).toHaveBeenCalledTimes(3);
    } finally { adapter.stop(); }
  });

  it("flips rows and progress segments step by step as successive journal snapshots arrive", async () => {
    const f = await fixture();
    const alive = async () => false;
    const later = (seconds: number) => new Date(Date.parse(at) + seconds * 1_000).toISOString();
    let journal = f.journal;
    const snapshot = async (change: (current: ApplyJournal) => ApplyJournal) => {
      journal = change(journal);
      await writeApplyJournal(f.paths, journal);
      return await readConsoleApplyOperation(f.env, alive);
    };
    const segments = (operation: Awaited<ReturnType<typeof readConsoleApplyOperation>>) =>
      operation !== null && operation !== "unreadable" ? Object.fromEntries(operation.progress!.segments.map((entry) => [entry.id, `${entry.state} ${String(entry.completed)}/${String(entry.total)}`])) : {};

    const started = await snapshot((current) => current);
    expect(started).toMatchObject({ startedAt: at, progress: { phase: "build", detailed: false, step: { code: "verifying-plan", completed: 0, total: 6 } } });
    expect(segments(started)).toEqual({ prepare: "done 1/1", build: "active 0/6", preflight: "pending 0/null", agents: "pending 0/1", console: "pending 0/6" });

    const built = await snapshot((current) => ["build:verified-plan", "build:hold", "build:checkout", "build:install"].reduce(
      (next, name, index) => withApplyPhase(next, name as ApplyJournal["phases"][number]["name"], later(index + 1)), current));
    expect(built).toMatchObject({ stage: "building", progress: { phase: "build", step: { code: "building", completed: 4, total: 6, since: later(4) } } });

    const preflight = await snapshot((current) => withApplyPhase(withApplyPhase(withApplyPhase(current, "build:build", later(5)), "build:attested", later(6)),
      "cutover:preflight", later(7), { services: [
        { id: label, kind: "agent", label, state: "pending", updatedAt: later(7) },
        { id: "web", kind: "web", label: web, state: "pending", updatedAt: later(7) },
      ] }));
    expect(preflight).toMatchObject({ progress: { phase: "preflight", detailed: false, step: { code: "checking-services", since: later(7) } } });
    expect(segments(preflight)).toMatchObject({ build: "done 6/6", preflight: "active 0/null", agents: "pending 0/1" });

    const restarting = await snapshot((current) => withApplyPhase(current, "cutover:ready", later(30), {
      services: [{ id: label, kind: "agent", label, state: "restarting", updatedAt: later(31), wasRunning: true }, current.services[1]!],
    }));
    expect(restarting).toMatchObject({ stage: "restarting-services", progress: { phase: "agents", step: { code: "restarting-agents", completed: 0, total: 1 } },
      services: expect.arrayContaining([{ id: serviceId(label), kind: "agent", displayName: "atlas", state: "restarting", since: later(31) }]) });
    expect(segments(restarting)).toMatchObject({ preflight: "done 1000/1000", agents: "active 0/1" });

    const consoleRestart = await snapshot((current) => withApplyPhase(current, "web:restarting", later(40), { services: [
      { id: label, kind: "agent", label, state: "new", updatedAt: later(38), newPid: 900, wasRunning: true },
      { id: "web", kind: "web", label: web, state: "restarting", updatedAt: later(40), wasRunning: true },
    ] }));
    expect(consoleRestart).toMatchObject({ stage: "restarting-console", progress: { phase: "console", step: { code: "replacing-console" } } });
    expect(segments(consoleRestart)).toMatchObject({ agents: "done 1/1", console: "active 0/2" });
    expect(consoleRestart !== null && consoleRestart !== "unreadable" && consoleRestart.progress!.segments.find((entry) => entry.id === "agents")).toMatchObject({ startedAt: later(30), endedAt: later(38) });

    const done = await snapshot((current) => withApplyPhase(withApplyPhase(current, "web:new", later(60), { services: [current.services[0]!,
      { id: "web", kind: "web", label: web, state: "new", updatedAt: later(60), newPid: 901, wasRunning: true }] }), "terminal", later(61), {
      state: "terminal", outcome: { result: "succeeded", at: later(61) } }));
    expect(done).toMatchObject({ result: "succeeded", progress: { phase: "done", detailed: false } });
    expect(done).not.toHaveProperty("progress.step");
    expect(segments(done)).toMatchObject({ prepare: "done 1/1", build: "done 6/6", preflight: "done 1000/1000", agents: "done 1/1", console: "done 6/6" });
  });

  it("refines the view with this operation's advisory sub-steps, and ignores a missing, foreign or malformed progress file", async () => {
    const f = await fixture();
    const alive = async () => false;
    const later = (seconds: number) => new Date(Date.parse(at) + seconds * 1_000).toISOString();
    const preflight = withApplyPhase(withApplyPhase(f.journal, "build:attested", later(1)), "cutover:preflight", later(2), { services: [
      { id: label, kind: "agent", label, state: "pending", updatedAt: later(2) },
      { id: "web", kind: "web", label: web, state: "pending", updatedAt: later(2) },
    ] });
    await writeApplyJournal(f.paths, preflight);
    const progressFile = applyPaths(f.paths).progressPath;
    const file = (operationId: string, step: object, services: object = {}, attempt: object = { phase: 1, at }) => JSON.stringify({
      schema: "mono-agent.update-apply-progress.v1", operationId, attempt, updatedAt: later(3), step, services,
    });
    // Journal only: no file, a foreign operation, or a malformed file.
    expect(await readConsoleApplyOperation(f.env, alive)).toMatchObject({ progress: { detailed: false, step: { code: "checking-services" } } });
    for (const body of [file("op-ffffffffffffffff", { code: "validating", since: later(3), completed: 1, total: 2 }), "{ not json", JSON.stringify({ schema: "other" }),
      // The same operation, another runner attempt (not this journal's `running` phase).
      file(f.plan.operationId, { code: "validating", since: later(3), completed: 1, total: 2 }, {}, { phase: 1, at: later(-60) }),
      file(f.plan.operationId, { code: "validating", since: later(3), completed: 1, total: 2 }, {}, { phase: 0, at })]) {
      await writeFile(progressFile, body, { mode: 0o600 });
      const view = await readConsoleApplyOperation(f.env, alive);
      expect(view).toMatchObject({ progress: { detailed: false, step: { code: "checking-services" } } });
      expect(view !== null && view !== "unreadable" && view.progress!.segments.find((entry) => entry.id === "preflight")).toMatchObject({ state: "active", total: null });
    }
    await writeFile(progressFile, file(f.plan.operationId, { code: "validating", since: later(3), completed: 1, total: 2 }), { mode: 0o600 });
    const validating = await readConsoleApplyOperation(f.env, alive);
    expect(validating).toMatchObject({ progress: { phase: "preflight", detailed: true, step: { code: "validating", since: later(3), completed: 1, total: 2 } } });
    // A third for inspecting, half of validating: half way through the preflight.
    expect(validating !== null && validating !== "unreadable" && validating.progress!.segments.find((entry) => entry.id === "preflight")).toMatchObject({ completed: 500, total: 1000 });

    const restarting = withApplyPhase(preflight, "cutover:ready", later(10), { services: [
      { id: label, kind: "agent", label, state: "restarting", updatedAt: later(11), wasRunning: true }, preflight.services[1]!,
    ] });
    await writeApplyJournal(f.paths, restarting);
    await writeFile(progressFile, file(f.plan.operationId, { code: "restarting-agents", since: later(10), completed: 0, total: 1 },
      { [label]: { step: "waiting-ready", since: later(14) }, "com.mono-agent.unheard-00000009": { step: "dancing", since: later(14) } }), { mode: 0o600 });
    const sub = await readConsoleApplyOperation(f.env, alive);
    expect(sub).toMatchObject({ services: expect.arrayContaining([expect.objectContaining({ id: serviceId(label), state: "restarting", step: "waiting-ready", since: later(14) })]) });
    expect(JSON.stringify(sub)).not.toMatch(/com\.mono-agent|dancing|\/home\/example/u);

    // An ended operation is projected from the journal alone.
    await writeApplyJournal(f.paths, withApplyPhase(restarting, "terminal", later(20), { state: "terminal", outcome: { result: "failed", at: later(20) } }));
    const ended = await readConsoleApplyOperation(f.env, alive);
    expect(ended).toMatchObject({ result: "failed", progress: { phase: "done", detailed: false } });
    expect(ended !== null && ended !== "unreadable" && ended.services.find((row) => row.id === serviceId(label))).not.toHaveProperty("step");
  });

  it("an update that ended without recording a failure leaves no part active and no row current", async () => {
    const f = await fixture();
    const later = (seconds: number) => new Date(Date.parse(at) + seconds * 1_000).toISOString();
    const segments = (operation: Awaited<ReturnType<typeof readConsoleApplyOperation>>) =>
      operation !== null && operation !== "unreadable" ? Object.fromEntries(operation.progress!.segments.map((entry) => [entry.id, entry.state])) : {};
    // Killed while building: no `build:failed`, no terminal entry; launchd proves the updater ended.
    const building = withApplyPhase(withApplyPhase(f.journal, "build:verified-plan", later(1)), "build:hold", later(2));
    await writeApplyJournal(f.paths, building);
    const killed = await readConsoleApplyOperation(f.env, async () => true);
    expect(killed).toMatchObject({ result: "interrupted", progress: { phase: "done", detailed: false } });
    expect(killed).not.toHaveProperty("progress.step");
    expect(segments(killed)).toEqual({ prepare: "done", build: "failed", preflight: "pending", agents: "pending", console: "pending" });
    // Killed mid-restart: the agents part failed, the console was never reached.
    const restarting = withApplyPhase(withApplyPhase(withApplyPhase(building, "build:attested", later(3)), "cutover:preflight", later(4)), "cutover:ready", later(5), {
      services: [{ id: label, kind: "agent", label, state: "restarting", updatedAt: later(6), wasRunning: true },
        { id: "web", kind: "web", label: web, state: "pending", updatedAt: later(4) }],
    }, "2 to restart");
    await writeApplyJournal(f.paths, restarting);
    const midway = await readConsoleApplyOperation(f.env, async () => true);
    expect(midway).toMatchObject({ result: "interrupted", progress: { phase: "done" } });
    expect(segments(midway)).toEqual({ prepare: "done", build: "done", preflight: "done", agents: "failed", console: "pending" });
    // Killed in the preflight.
    await writeApplyJournal(f.paths, withApplyPhase(withApplyPhase(building, "build:attested", later(3)), "cutover:preflight", later(4)));
    expect(segments(await readConsoleApplyOperation(f.env, async () => true))).toMatchObject({ build: "done", preflight: "failed", agents: "pending" });
    // Killed between the build and the preflight.
    await writeApplyJournal(f.paths, withApplyPhase(building, "build:attested", later(3)));
    expect(segments(await readConsoleApplyOperation(f.env, async () => true))).toMatchObject({ build: "done", preflight: "pending", agents: "pending" });
    // The same journal while the updater runs: the host is proving its build before the preflight.
    expect(await readConsoleApplyOperation(f.env, async () => false)).toMatchObject({ result: "active",
      progress: { phase: "preflight", step: { code: "checking-services", since: later(3) } } });
  });

  it("never counts a skip stamped in the ready millisecond as a restart unless the ready count proves it", async () => {
    const f = await fixture();
    const later = (seconds: number) => new Date(Date.parse(at) + seconds * 1_000).toISOString();
    const juniper = "com.mono-agent.juniper-00000004";
    const preflight = withApplyPhase(withApplyPhase(f.journal, "build:attested", later(1)), "cutover:preflight", later(2));
    const agentsSegment = async (journal: ApplyJournal) => {
      await writeApplyJournal(f.paths, journal);
      const view = await readConsoleApplyOperation(f.env, async () => false);
      return view !== null && view !== "unreadable" ? view.progress!.segments.find((entry) => entry.id === "agents") : undefined;
    };
    const ready = (detail: string | undefined, juniperState: "skipped-changed") => withApplyPhase(preflight, "cutover:ready", later(5), { services: [
      { id: label, kind: "agent", label, state: "restarting", updatedAt: later(6), wasRunning: true },
      { id: juniper, kind: "agent", label: juniper, state: juniperState, updatedAt: later(5) },
      { id: "web", kind: "web", label: web, state: "pending", updatedAt: later(2) },
    ] }, detail);
    // Skipped in the preflight, journaled in the same millisecond as the ready point: atlas and the console restart.
    expect(await agentsSegment(ready("2 to restart", "skipped-changed"))).toMatchObject({ state: "active", completed: 0, total: 1 });
    // Skipped during the restarts, in that same millisecond: the ready count says it was in the sequence (done).
    expect(await agentsSegment(ready("3 to restart", "skipped-changed"))).toMatchObject({ state: "active", completed: 1, total: 2 });
    // No count to decide by: a conservative total, never a restart claimed done.
    expect(await agentsSegment(ready(undefined, "skipped-changed"))).toMatchObject({ completed: 0, total: 1 });
    // A skip strictly after the ready point was a restart-time skip; strictly before, a preflight skip.
    const after = ready(undefined, "skipped-changed");
    expect(await agentsSegment({ ...after, services: after.services.map((row) => (row.id === juniper ? { ...row, updatedAt: later(7) } : row)) }))
      .toMatchObject({ completed: 1, total: 2 });
    expect(await agentsSegment({ ...after, services: after.services.map((row) => (row.id === juniper ? { ...row, updatedAt: later(3) } : row)) }))
      .toMatchObject({ completed: 0, total: 1 });
  });

  it("distinguishes an unreadable journal from no operation", async () => {
    const f = await fixture();
    expect(await readConsoleApplyOperation(f.env)).toBeNull();
    await writeApplyJournal(f.paths, f.journal);
    await writeFile(applyPaths(f.paths).journalPath, "not a journal");
    expect(await readConsoleApplyOperation(f.env)).toBe("unreadable");
  });
});
