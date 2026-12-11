import { request } from "node:http";

import type { WebHostUpdateCheckResult, WebHostUpdateView } from "@mono-agent/web";
import { describe, expect, it } from "vitest";

interface HeldRecord { readonly closedAt?: string; readonly closedBy?: string; readonly held?: boolean; readonly chunks?: number; readonly authorized: boolean; readonly path: string }
interface Provider {
  readonly port: number;
  readonly baseUrl: string;
  arm(): void;
  disarm(): void;
  held(): HeldRecord[];
  waitForHeld(timeoutMs: number): Promise<void>;
  waitForHeldClosed(timeoutMs: number): Promise<void>;
  records(): HeldRecord[];
  close(): Promise<void>;
}
interface LoopbackModule {
  startLoopbackProvider(input: { apiKey: string; chunkIntervalMs?: number }): Promise<Provider>;
}
type Problems = string[];
interface EvidenceModule {
  evaluateFirstUpdate(input: Record<string, unknown>): Problems;
  evaluateNothingToDo(input: Record<string, unknown>): Problems;
  evaluateSubsetUpdate(input: Record<string, unknown>): Problems;
  evaluateManagedCloneEnrollment(input: Record<string, unknown>): Problems;
  evaluateManagedCloneBranch(input: Record<string, unknown>): Problems;
  evaluateCloneLifecycleRefusal(input: Record<string, unknown>): Problems;
  evaluateMoveOffer(input: Record<string, unknown>): Problems;
  evaluateConsoleBlockers(input: Record<string, unknown>): Problems;
  evaluateReassessment(input: Record<string, unknown>): Problems;
  parseConsoleUpdateView(reply: { status?: number; error?: string; body?: unknown }): {
    state: "ready" | "unsupported" | "http" | "malformed"; status?: Record<string, unknown>; reason?: string; detail?: string; checking?: boolean; checkError?: unknown;
  };
  evaluateHandoff(input: Record<string, unknown>): Problems;
  evaluateConsoleMove(input: Record<string, unknown>): Problems;
  evaluatePnpmExecution(input: { records: unknown; expectedVersion: string; privateRoot?: string }): Problems;
}
interface PnpmHelperModule {
  fixturePnpmVersion(pinned: string, hostVersions: readonly string[], compare: (left: string, right: string) => number): string;
  instrumentRootManifest(text: string, packageManager?: string): string;
  instrumentWebManifest(text: string): string;
  pnpmRecorderSource(): string;
}

const loopback = async (): Promise<LoopbackModule> =>
  await import(new URL("../../scripts/fixture-harness-loopback.mjs", import.meta.url).href) as LoopbackModule;
const evidence = async (): Promise<EvidenceModule> =>
  await import(new URL("../../scripts/fixture-harness-evidence.mjs", import.meta.url).href) as EvidenceModule;
const pnpmHelpers = async (): Promise<PnpmHelperModule> =>
  await import(new URL("../../scripts/fixture-harness-pnpm.mjs", import.meta.url).href) as PnpmHelperModule;

function post(port: number, path: string, body: unknown, key = "fixture-key"): { response: Promise<{ status: number; text: string }>; abort: () => void } {
  let abort = (): void => undefined;
  const response = new Promise<{ status: number; text: string }>((resolvePromise, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" } }, (res) => {
      let text = "";
      res.on("data", (part: Buffer) => { text += part.toString("utf8"); });
      res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, text }));
      res.on("error", reject);
    });
    req.on("error", reject);
    abort = () => req.destroy();
    req.end(JSON.stringify(body));
  });
  return { response, abort };
}

describe("fixture loopback provider", () => {
  it("answers unarmed completions at once, holds armed ones and records who closed them", async () => {
    const provider = await (await loopback()).startLoopbackProvider({ apiKey: "fixture-key", chunkIntervalMs: 20 });
    try {
      const quick = await post(provider.port, "/v1/chat/completions", { model: "fixture-model", stream: true, messages: [] }).response;
      expect(quick.status).toBe(200);
      expect(quick.text).toContain("data: [DONE]");
      const plain = await post(provider.port, "/v1/chat/completions", { model: "fixture-model", messages: [] }).response;
      expect(JSON.parse(plain.text)).toMatchObject({ choices: [{ message: { content: "ok" } }] });
      expect((await post(provider.port, "/v1/chat/completions", {}, "wrong").response).status).toBe(401);

      provider.arm();
      const held = post(provider.port, "/v1/chat/completions", { model: "fixture-model", stream: true, messages: [] });
      held.response.catch(() => undefined);
      await provider.waitForHeld(5_000);
      await new Promise((resolvePromise) => { setTimeout(resolvePromise, 120); });
      expect(provider.held()[0]!.chunks).toBeGreaterThan(0);
      expect(provider.held()[0]!.closedAt).toBeUndefined();
      held.abort();
      await provider.waitForHeldClosed(5_000);
      expect(provider.held()[0]).toMatchObject({ closedBy: "peer", authorized: true });

      const second = post(provider.port, "/v1/chat/completions", { model: "fixture-model", stream: true, messages: [] });
      second.response.catch(() => undefined);
      await provider.waitForHeld(5_000);
      await provider.close();
      expect(provider.held()[1]).toMatchObject({ closedBy: "server" });
      // Records are secret- and body-free: no body or headers at all, and neither the key nor the submitted model.
      for (const record of provider.records() as unknown as readonly Record<string, unknown>[]) {
        expect(record).not.toHaveProperty("body");
        expect(record).not.toHaveProperty("headers");
      }
      expect(JSON.stringify(provider.records())).not.toContain("fixture-key");
      expect(JSON.stringify(provider.records())).not.toContain("fixture-model");
    } finally {
      await provider.close().catch(() => undefined);
    }
  });
});

const CANDIDATE = { version: "1.2.3", commit: "c".repeat(40) };
const AGENT = "com.mono-agent.fx0123456789abcdef-1a2b3c4d";

function firstUpdate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const journal = {
    state: "terminal", operationId: "op-1", outcome: { result: "succeeded" }, target: { commit: CANDIDATE.commit },
    phases: [{ name: "cutover:ready", at: "2026-01-01T00:00:10.000Z" }, { name: "web:restarting", at: "2026-01-01T00:00:20.000Z" }],
    services: [
      { id: AGENT, state: "new", wasRunning: true, previousPid: 100, newPid: 200, updatedAt: "2026-01-01T00:00:15.000Z" },
      { id: "web", state: "new", previousPid: 300, newPid: 400, newProcessStartedAt: "posix-utc-lstart:x", updatedAt: "2026-01-01T00:00:25.000Z" },
    ],
  };
  return {
    journal, candidate: CANDIDATE, agentLabel: AGENT,
    busy: { disposition: "busy", pid: 100, counts: { turns: 1, jobs: 0, asks: 0 } },
    oldAgent: { pid: 100 }, newAgent: { pid: 200, build: { ...CANDIDATE, sourceState: "clean" } }, oldAgentAlive: false,
    oldConsole: { pid: 300 }, newConsole: { pid: 400, startIdentity: "posix-utc-lstart:x" },
    updateStartedAt: "2026-01-01T00:00:01.000Z",
    held: [{ closedBy: "peer", closedAt: "2026-01-01T00:00:12.000Z" }],
    servedBuild: { ...CANDIDATE, sourceState: "clean" },
    consoleName: "fixture-0123", appearanceBefore: { displayName: "fixture-0123", theme: "ocean" }, appearanceAfter: { displayName: "fixture-0123", theme: "ocean" },
    holdPresent: false, attestation: { state: "attested", commit: CANDIDATE.commit, sourceState: "clean" }, checkoutHead: CANDIDATE.commit,
    ...overrides,
  };
}

describe("phase-5 update proofs", () => {
  it("accepts the complete first-update evidence", async () => {
    expect((await evidence()).evaluateFirstUpdate(firstUpdate())).toEqual([]);
  });

  it.each([
    ["an idle agent", { busy: { disposition: "idle", pid: 100, counts: { turns: 0, jobs: 0, asks: 0 } } }, /not proven busy/u],
    ["a surviving old worker", { oldAgentAlive: true }, /still alive/u],
    ["a dirty manifest", { newAgent: { pid: 200, build: { ...CANDIDATE, sourceState: "dirty" } } }, /manifest/u],
    ["a stream the harness closed", { held: [{ closedBy: "server", closedAt: "2026-01-01T00:00:12.000Z" }] }, /closed by server/u],
    ["a stream that ended after the restart", { held: [{ closedBy: "peer", closedAt: "2026-01-01T00:00:16.000Z" }] }, /between/u],
    ["no held stream", { held: [] }, /no provider stream/u],
    ["a changed appearance", { appearanceAfter: { displayName: "fixture-0123", theme: "evergreen" } }, /appearance/u],
    ["a leftover hold", { holdPresent: true }, /hold/u],
    ["an unattested marker", { attestation: { state: "unattested" } }, /build marker/u],
    ["an old served build", { servedBuild: { ...CANDIDATE, commit: "d".repeat(40), sourceState: "clean" } }, /console serves/u],
  ])("refuses %s", async (_name, overrides, message) => {
    const problems = (await evidence()).evaluateFirstUpdate(firstUpdate(overrides));
    expect(problems.some((problem) => message.test(problem))).toBe(true);
  });

  it("refuses a console replaced before the agent and an agent journaled without wasRunning", async () => {
    const base = firstUpdate();
    const journal = base.journal as { services: Record<string, unknown>[]; phases: unknown[] };
    const reordered = { ...journal, services: [journal.services[1], { ...journal.services[0], wasRunning: undefined }] };
    const problems = (await evidence()).evaluateFirstUpdate({ ...base, journal: reordered });
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/after the agent/u), expect.stringMatching(/without wasRunning/u)]));
  });

  it("checks the nothing-to-do run", async () => {
    const { evaluateNothingToDo } = await evidence();
    const ok = { exitCode: 0, stdout: "Nothing to do: origin/main abc is built and every selected running service already runs it.\n", operationBefore: "op-1", operationAfter: "op-1", updaterLoaded: false };
    expect(evaluateNothingToDo(ok)).toEqual([]);
    expect(evaluateNothingToDo({ ...ok, operationAfter: "op-2" })).toEqual([expect.stringMatching(/new operation/u)]);
    expect(evaluateNothingToDo({ ...ok, stdout: "Target: …", exitCode: 1 })).toHaveLength(1);
  });

  it("checks the --agent subset run leaves the console alone", async () => {
    const { evaluateSubsetUpdate } = await evidence();
    const second = { version: "1.2.3", commit: "e".repeat(40) };
    const ok = {
      journal: { state: "terminal", operationId: "op-3", outcome: { result: "succeeded" }, target: { commit: second.commit },
        plan: { selection: { agents: [AGENT], console: false } },
        services: [{ id: AGENT, state: "new", previousPid: 200, newPid: 500 }] },
      previousOperationId: "op-1", candidate: second, agentLabel: AGENT, oldAgentPid: 200,
      newAgent: { pid: 500, build: { ...second, sourceState: "clean" } },
      consoleBefore: { pid: 400, servedCommit: CANDIDATE.commit }, consoleAfter: { pid: 400, servedCommit: CANDIDATE.commit },
    };
    expect(evaluateSubsetUpdate(ok)).toEqual([]);
    expect(evaluateSubsetUpdate({ ...ok, consoleAfter: { pid: 401, servedCommit: second.commit } })).toHaveLength(2);
    const touched = { ...ok, journal: { ...ok.journal, services: [...ok.journal.services, { id: "web", state: "new" }] } };
    expect(evaluateSubsetUpdate(touched)).toEqual([expect.stringMatching(/console was touched/u)]);
    // An unselected agent that was restarted fails the proof (only the requested agent may be touched).
    const other = { ...ok, journal: { ...ok.journal, services: [...ok.journal.services, { id: "com.mono-agent.fx0123456789abcdef-5e6f7a8b", kind: "agent", state: "new" }] } };
    expect(evaluateSubsetUpdate(other)).toEqual([expect.stringMatching(/unselected agent was touched/u)]);
    const everything = { ...ok, journal: { ...ok.journal, plan: { selection: { agents: "all", console: true } } } };
    expect(evaluateSubsetUpdate(everything)).toEqual([expect.stringMatching(/exactly the fixture agent/u)]);
  });

  it("checks the managed clone's enrollment, its branch after each update and the other CLI's refusal", async () => {
    const { evaluateManagedCloneEnrollment, evaluateManagedCloneBranch, evaluateCloneLifecycleRefusal } = await evidence();
    const checkout = "/private/tmp/mono-agent-fixture-0123456789abcdef/.mono-agent/updates/source/repo";
    const upstream = "/private/tmp/mono-agent-fixture-0123456789abcdef/upstream.git";
    const policy = { sourceKind: "updater-managed-clone", checkoutPath: checkout, packageRoot: `${checkout}/packages/app`, channel: "nightly", trustedUpstreams: [upstream] };
    expect(evaluateManagedCloneEnrollment({ policy, checkout, upstream })).toEqual([]);
    expect(evaluateManagedCloneEnrollment({ policy: { ...policy, sourceKind: "existing-checkout" }, checkout, upstream })).toEqual([expect.stringMatching(/not updater-managed-clone/u)]);

    const journal = { plan: { sourceKind: "updater-managed-clone", reattachMain: { from: "a".repeat(40) } } };
    const branch = { journal, expectReattach: true, symbolicRef: "refs/heads/main", localMain: CANDIDATE.commit, candidate: CANDIDATE };
    expect(evaluateManagedCloneBranch(branch)).toEqual([]);
    expect(evaluateManagedCloneBranch({ ...branch, symbolicRef: undefined })).toEqual([expect.stringMatching(/not local main/u)]);
    expect(evaluateManagedCloneBranch({ ...branch, expectReattach: false })).toEqual([expect.stringMatching(/already on main/u)]);
    expect(evaluateManagedCloneBranch({ ...branch, journal: { plan: {} } })).toHaveLength(2);

    const message = "This service is controlled by the managed clone. Use `node \"$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js\"` followed by the same command.";
    const refusal = { what: "stop", exitCode: 1, output: `\u001b[31m✖ ${message}\u001b[39m\nNo LaunchAgent changes were made.\n`, message, pidBefore: 300, pidAfter: 300 };
    expect(evaluateCloneLifecycleRefusal(refusal)).toEqual([]);
    expect(evaluateCloneLifecycleRefusal({ ...refusal, exitCode: 0, pidAfter: undefined })).toHaveLength(2);
    // Killed at the step timeout after printing the refusal is not a refusal.
    expect(evaluateCloneLifecycleRefusal({ ...refusal, exitCode: 128 })).toEqual([expect.stringMatching(/exited 128, not with the refusal's exit code 1/u)]);
    expect(evaluateCloneLifecycleRefusal({ ...refusal, output: "Another lifecycle command is already active." })).toEqual([expect.stringMatching(/fixed managed-clone refusal/u)]);
  });

  it("checks the npm install's offer of the first move", async () => {
    const { evaluateMoveOffer } = await evidence();
    const offer = {
      checkError: null,
      status: { install: { sourceKind: "npm-install" }, apply: { available: true, mode: "first-move" }, target: { channel: "nightly", commit: CANDIDATE.commit }, lastCheckedAt: "2026-01-01T00:00:00.000Z" },
    };
    expect(evaluateMoveOffer({ offer, candidate: CANDIDATE })).toEqual([]);
    expect(evaluateMoveOffer({ offer: { ...offer, checkError: { code: "check_unavailable" } }, candidate: CANDIDATE })).toEqual([expect.stringMatching(/check failed/u)]);
    expect(evaluateMoveOffer({ offer: { ...offer, status: { ...offer.status, apply: { available: true, mode: "update" } } }, candidate: CANDIDATE }))
      .toEqual([expect.stringMatching(/does not offer the first move/u)]);
  });

  it("reads the console's check reply exactly as the web contract shapes it, and says why it has no status", async () => {
    const { evaluateMoveOffer, parseConsoleUpdateView } = await evidence();
    // Typed against the real contract: a drift in the reply's shape fails typecheck here.
    const ready: WebHostUpdateCheckResult = {
      checking: false, checkError: null,
      update: { state: "ready", status: {
        channel: "nightly", channelSource: "policy", enrollment: "enrolled",
        install: { sourceKind: "npm-install", packageVersion: "0.29.1", build: { state: "not-applicable" } },
        target: { channel: "nightly", ref: "main", commit: CANDIDATE.commit },
        relation: null, availability: { state: "unknown", reason: "handoff_candidate", message: "Verified when the move runs." }, changes: null,
        rollout: { targetBuilt: null, restart: { state: "unknown", ownedRunning: 2, onTarget: 0, needsRestart: 0, unknown: 2 } },
        inventory: "launchd", services: [], lastCheckedAt: "2026-01-01T00:00:00.000Z", lastAttemptAt: "2026-01-01T00:00:00.000Z",
        stale: false, staleReason: null, error: null, autoCheck: true, allowConsoleApply: true,
        apply: { available: true, reasons: [], mode: "first-move" },
      } },
    };
    const view = parseConsoleUpdateView({ status: 200, body: ready });
    expect(view).toMatchObject({ state: "ready", checking: false, checkError: null });
    expect(evaluateMoveOffer({ offer: { view, checkError: null, status: view.status }, candidate: CANDIDATE })).toEqual([]);
    // A 200 reply without a status is the console's definite "unsupported" view: one problem naming its reason.
    const unsupported: WebHostUpdateCheckResult = { update: { state: "unsupported", reason: "controller_unverified" }, checking: false, checkError: null };
    const refused = parseConsoleUpdateView({ status: 200, body: unsupported });
    expect(refused).toEqual({ state: "unsupported", reason: "controller_unverified", checking: false, checkError: null });
    expect(evaluateMoveOffer({ offer: { view: refused, checkError: null }, candidate: CANDIDATE }))
      .toEqual(["the console reports its host update view unsupported (controller_unverified), so it offers nothing"]);
    // The status read (no checkError) parses the same way; a 503 and a foreign body are named, never "undefined".
    const read: WebHostUpdateView = { update: ready.update, checking: true };
    expect(parseConsoleUpdateView({ status: 200, body: read })).toMatchObject({ state: "ready", checking: true, checkError: null });
    expect(parseConsoleUpdateView({ status: 503, body: { code: "host_update_not_ready" } })).toEqual({ state: "http", detail: "HTTP 503 host_update_not_ready" });
    expect(parseConsoleUpdateView({ error: "ECONNRESET" })).toEqual({ state: "http", detail: "HTTP ECONNRESET" });
    expect(parseConsoleUpdateView({ status: 200, body: { status: ready.update } })).toMatchObject({ state: "malformed", detail: expect.stringContaining('["status"]') });
  });

  it("requires the console to list an orphaned controller and an occupied location, both typed and path-free, before Move", async () => {
    const { evaluateConsoleBlockers, parseConsoleUpdateView } = await evidence();
    const orphan = "svc_0000000000000007";
    const status: WebHostUpdateView["update"] = { state: "ready", status: {
      channel: "nightly", channelSource: "policy", enrollment: "enrolled",
      install: { sourceKind: "npm-install", packageVersion: "0.29.1", build: { state: "not-applicable" } },
      target: { channel: "nightly", ref: "main", commit: CANDIDATE.commit },
      relation: null, availability: { state: "unknown", reason: "handoff_candidate", message: "Verified when the move runs." }, changes: null,
      rollout: { targetBuilt: null, restart: { state: "unknown", ownedRunning: 2, onTarget: 0, needsRestart: 0, unknown: 2 } },
      inventory: "launchd", services: [], lastCheckedAt: "2026-01-01T00:00:00.000Z", lastAttemptAt: "2026-01-01T00:00:00.000Z",
      stale: false, staleReason: null, error: null, autoCheck: true, allowConsoleApply: true,
      apply: { available: false, mode: "first-move", readinessCheckedAt: "2026-01-01T00:01:00.000Z", reasons: [
        { code: "move_location_occupied", message: "The managed clone's checkout location on the host is occupied, so a move cannot start." },
        { code: "inventory_incomplete", message: "The host could not verify the full service roster.", remedy: "Adopt or stop it, then check again.",
          services: [{ id: orphan, displayName: "fixture-agent-stopped", reason: "orphaned controller: the controller CLI it records no longer exists (its install or checkout was removed)" }] },
      ] },
    } };
    const view = parseConsoleUpdateView({ status: 200, body: { update: status, checking: false, checkError: null } });
    expect(evaluateConsoleBlockers({ view, orphanServiceId: orphan, forbidden: ["/private/tmp/mono-agent-fixture-", "com.mono-agent."] })).toEqual([]);
    const only = (reasons: unknown[]) => parseConsoleUpdateView({ status: 200, body: { update: { ...status, status: { ...status.status, apply: { available: false, reasons } } }, checking: false } });
    expect(evaluateConsoleBlockers({ view: only([]), orphanServiceId: orphan })).toEqual([
      "the console does not list the incomplete roster (inventory_incomplete)", "the console does not list the occupied clone location (move_location_occupied)",
      "the blocked status carries no readinessCheckedAt (readiness was not assessed)",
    ]);
    expect(evaluateConsoleBlockers({ view: only([{ code: "inventory_incomplete", message: "m", services: [{ id: orphan, displayName: "x", reason: "unknown" }] }]), orphanServiceId: orphan }))
      .toEqual(expect.arrayContaining([expect.stringMatching(/not an orphaned controller/u), expect.stringMatching(/no next step/u)]));
    expect(evaluateConsoleBlockers({ view, orphanServiceId: orphan, forbidden: ["fixture-agent-stopped"] })).toEqual(["the HTTP status contains fixture-agent-stopped"]);
    const offered = parseConsoleUpdateView({ status: 200, body: { update: { ...status, status: { ...status.status, apply: { ...status.status.apply, available: true } } }, checking: false } });
    expect(evaluateConsoleBlockers({ view: offered, orphanServiceId: orphan })).toContain("the console offers the move although two blockers exist");
  });

  it("accepts the move offer after the fix only from a readiness assessment newer than the blocked one", async () => {
    const { evaluateReassessment } = await evidence();
    const blocked = { available: false, readinessCheckedAt: "2026-01-01T00:01:00.000Z", reasons: [{ code: "move_location_occupied", message: "m" }] };
    const status = (readinessCheckedAt: string | undefined, reasons: unknown[] = [], commit = CANDIDATE.commit) => ({
      target: { channel: "nightly", ref: "main", commit }, apply: { available: true, mode: "first-move", reasons, ...(readinessCheckedAt === undefined ? {} : { readinessCheckedAt }) },
    });
    const newer = "2026-01-01T00:02:00.000Z";
    // Either the check's own reply or the later offer proves it.
    expect(evaluateReassessment({ blocked, recheck: status(newer), offer: status(undefined), candidate: CANDIDATE })).toEqual([]);
    expect(evaluateReassessment({ blocked, recheck: status(blocked.readinessCheckedAt, blocked.reasons), offer: status(newer), candidate: CANDIDATE })).toEqual([]);
    // A stale offer fails: the old assessment, none at all, leftover reasons, or another target.
    for (const [recheck, offer] of [
      [status(blocked.readinessCheckedAt), status(blocked.readinessCheckedAt)],
      [status(undefined), status(undefined)],
      [status(newer, [{ code: "readiness_pending", message: "m" }]), status(newer, [{ code: "readiness_pending", message: "m" }])],
      [status(newer, [], "f".repeat(40)), status(newer, [], "f".repeat(40))],
    ] as const) {
      expect(evaluateReassessment({ blocked, recheck, offer, candidate: CANDIDATE })).toEqual([expect.stringMatching(/without a readiness assessment newer than the blocked one/u)]);
    }
    expect(evaluateReassessment({ blocked: { ...blocked, readinessCheckedAt: undefined }, recheck: status(newer), offer: status(newer), candidate: CANDIDATE }))
      .toEqual(["the blocked status carries no readinessCheckedAt to compare with"]);
  });

  it("checks what the move proved beyond the first update", async () => {
    const { evaluateHandoff } = await evidence();
    const base = handoff();
    expect(evaluateHandoff(base)).toEqual([]);
    const journal = base.journal as { phases: { name: string; at: string }[]; services: Record<string, unknown>[]; handoff: { plan: Record<string, unknown> } };
    const swapped = [...journal.phases];
    [swapped[3], swapped[4]] = [swapped[4]!, swapped[3]!];
    expect(evaluateHandoff({ ...base, journal: { ...journal, phases: swapped } })).toEqual([expect.stringMatching(/not in the order/u)]);
    expect(evaluateHandoff({ ...base, journal: { ...journal, phases: journal.phases.filter((phase) => phase.name !== "handoff:built") } }))
      .toEqual([expect.stringMatching(/lacks handoff:built/u)]);
    expect(evaluateHandoff({ ...base, cloneExistedBefore: true })).toEqual([expect.stringMatching(/runner's origin/u)]);
    expect(evaluateHandoff({ ...base, controllers: { ...base.controllers as object, console: NPM_CLI } })).toEqual([expect.stringMatching(/console's service record/u)]);
    expect(evaluateHandoff({ ...base, controllers: { ...base.controllers as object, stoppedAgent: CLONE_CLI } })).toEqual([expect.stringMatching(/stopped agent's helper/u)]);
    expect(evaluateHandoff({ ...base, stoppedAgentLoaded: true })).toEqual([expect.stringMatching(/stopped agent was started/u)]);
    expect(evaluateHandoff({ ...base, npmAfter: "changed" })).toEqual([expect.stringMatching(/npm install's package changed/u)]);
    expect(evaluateHandoff({ ...base, shimAfter: "../elsewhere/cli.js" })).toEqual([expect.stringMatching(/shim changed/u)]);
    expect(evaluateHandoff({ ...base, policyAfter: { ...base.policyAfter as object, autoCheck: true } })).toEqual([expect.stringMatching(/autoCheck/u)]);
    expect(evaluateHandoff({ ...base, policyAfter: { ...base.policyAfter as object, sourceKind: "npm-install" } })).toEqual([expect.stringMatching(/policy after the move/u)]);
    expect(evaluateHandoff({ ...base, journal: { ...journal, handoff: { plan: { ...journal.handoff.plan, notRunning: [] } } } }))
      .toEqual([expect.stringMatching(/stopped agent was not planned/u)]);
    expect(evaluateHandoff({ ...base, journal: { ...journal, handoff: undefined } })).toEqual([expect.stringMatching(/not a move/u)]);
  });

  it("checks the console's move: accepted, followed across the console's replacement, then the clone", async () => {
    const { evaluateConsoleMove } = await evidence();
    const polls = [
      { at: "2026-01-01T00:00:05.000Z", status: 200, operationId: "op-move", kind: "move", stage: "creating-clone", result: "active" },
      { at: "2026-01-01T00:00:14.000Z", error: "ECONNREFUSED" },
      { at: "2026-01-01T00:00:16.000Z", status: 200, operationId: "op-move", kind: "move", stage: "restarting-console", result: "succeeded" },
    ];
    const ok = {
      apply: { status: 202, body: { result: "accepted", operationId: "op-move" } }, polls, journal: { operationId: "op-move" },
      launchBoundaryAt: "2026-01-01T00:00:13.000Z", sourceKindAfter: "updater-managed-clone",
    };
    expect(evaluateConsoleMove(ok)).toEqual([]);
    expect(evaluateConsoleMove({ ...ok, polls: polls.slice(0, 2) })).toEqual([
      expect.stringMatching(/after the console restarted/u), expect.stringMatching(/not a succeeded move/u),
    ]);
    expect(evaluateConsoleMove({ ...ok, apply: { status: 409, body: { code: "update_target_changed" } } })).toEqual([expect.stringMatching(/did not accept/u)]);
    expect(evaluateConsoleMove({ ...ok, sourceKindAfter: "npm-install" })).toEqual([expect.stringMatching(/not the managed clone/u)]);
  });
});

const FIXTURE = "/private/tmp/mono-agent-fixture-0123456789abcdef";
const NPM_ROOT = `${FIXTURE}/npm-global/lib/node_modules/@mono-agent/app`;
const NPM_CLI = `${NPM_ROOT}/dist/cli.js`;
const CLONE = `${FIXTURE}/.mono-agent/updates/source/repo`;
const CLONE_CLI = `${CLONE}/packages/app/dist/cli.js`;
const UPSTREAM = `${FIXTURE}/upstream.git`;
const STOPPED = "com.mono-agent.fx0123456789abcdef-5e6f7a8b";
const WEB = "com.mono-agent-web.fixture-0123456789abcdef";

function handoff(): Record<string, unknown> {
  const release = { version: "1.2.3", commit: "a".repeat(40) };
  const at = (second: number): string => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
  const phases = ["submitting", "running", "handoff:reserved", "handoff:published", "handoff:built", "cutover:preflight", "cutover:ready",
    "web:restarting", "web:launch-boundary", "web:new", "handoff:commit-intent", "handoff:committed", "terminal"]
    .map((name, index) => ({ name, at: at(index) }));
  const policy = { sourceKind: "updater-managed-clone", checkoutPath: CLONE, packageRoot: `${CLONE}/packages/app`, channel: "nightly", trustedUpstreams: [UPSTREAM], allowConsoleApply: true, autoCheck: false };
  return {
    journal: {
      operationId: "op-move", phases,
      services: [{ id: AGENT, state: "new" }, { id: STOPPED, state: "not-running" }, { id: "web", state: "new" }],
      handoff: {
        plan: {
          npm: { packageRoot: NPM_ROOT, cliPath: NPM_CLI, version: release.version },
          clone: { repo: CLONE, packageRoot: `${CLONE}/packages/app`, cliPath: CLONE_CLI },
          pins: { endpoint: UPSTREAM, installedVersion: release.version, tagObject: "b".repeat(40), tagCommit: release.commit, mainCommit: CANDIDATE.commit },
          cohort: [{ label: AGENT }, { label: WEB }], managedElsewhere: [], notRunning: [STOPPED],
        },
      },
    },
    npm: { packageRoot: NPM_ROOT, cliPath: NPM_CLI }, clone: { repo: CLONE, cliPath: CLONE_CLI }, upstream: UPSTREAM, release, candidate: CANDIDATE,
    cohortLabels: [WEB, AGENT], stoppedAgentLabel: STOPPED, cloneExistedBefore: false,
    controllers: { agent: CLONE_CLI, console: CLONE_CLI, stoppedAgent: NPM_CLI }, stoppedAgentLoaded: false,
    npmBefore: "f".repeat(32), npmAfter: "f".repeat(32), shimBefore: "../lib/node_modules/@mono-agent/app/dist/cli.js", shimAfter: "../lib/node_modules/@mono-agent/app/dist/cli.js",
    policyBefore: { sourceKind: "npm-install", packageRoot: NPM_ROOT, channel: "nightly", trustedUpstreams: [UPSTREAM], allowConsoleApply: true, autoCheck: false },
    policyAfter: policy, symbolicRef: "refs/heads/main", cloneHead: CANDIDATE.commit,
  };
}

describe("fixture pnpm proofs", () => {
  const privateRoot = "/private/tmp/fixture/.mono-agent/updates/tools/pnpm-11.18.1-abc/package";
  const host = (at: string, version = "11.18.0") => ({ at, userAgent: `pnpm/${version} npm/? node/v24.15.0 darwin arm64`, execPath: "/opt/example/lib/pnpm/bin/pnpm.mjs", pathPnpm: version });
  const own = (at: string) => ({ ...host(at, "11.18.1"), execPath: `${privateRoot}/bin/pnpm.mjs` });

  it("requires top-level and nested calls on exactly the expected pnpm", async () => {
    const { evaluatePnpmExecution } = await evidence();
    expect(evaluatePnpmExecution({ records: [host("top"), host("nested")], expectedVersion: "11.18.0" })).toEqual([]);
    expect(evaluatePnpmExecution({ records: [own("top"), own("nested")], expectedVersion: "11.18.1", privateRoot })).toEqual([]);
    expect(evaluatePnpmExecution({ records: [], expectedVersion: "11.18.0" })).toEqual(["no build recorded which pnpm ran it"]);
    expect(evaluatePnpmExecution({ records: [host("top")], expectedVersion: "11.18.0" })).toEqual(["no nested-level pnpm call was recorded"]);
    // A nested call that fell back to another pnpm on PATH, or a host pnpm where the private copy was planned.
    expect(evaluatePnpmExecution({ records: [own("top"), { ...own("nested"), pathPnpm: "11.18.0" }], expectedVersion: "11.18.1", privateRoot }))
      .toEqual(["a nested `pnpm` lookup from the nested build ran pnpm 11.18.0, not 11.18.1"]);
    expect(evaluatePnpmExecution({ records: [host("top", "11.18.1"), own("nested")], expectedVersion: "11.18.1", privateRoot }))
      .toEqual(["the top build's pnpm is not the updater's private copy"]);
    expect(evaluatePnpmExecution({ records: [own("top"), own("nested")], expectedVersion: "11.18.1" }))
      .toContain("the top build ran a private pnpm although a compatible host pnpm was expected");
  });

  it("chooses a fixture version no host pnpm is compatible with and instruments the builds once", async () => {
    const { fixturePnpmVersion, instrumentRootManifest, instrumentWebManifest, pnpmRecorderSource } = await pnpmHelpers();
    const compare = (left: string, right: string): number => {
      const [a, b] = [left, right].map((version) => version.split(".").map(Number));
      return a![0]! - b![0]! || a![1]! - b![1]! || a![2]! - b![2]!;
    };
    expect(fixturePnpmVersion("11.18.0", ["11.18.0", "12.28.0", "11.20.3"], compare)).toBe("11.20.4");
    expect(fixturePnpmVersion("11.18.0", [], compare)).toBe("11.18.1");
    const root = instrumentRootManifest(instrumentRootManifest(JSON.stringify({ scripts: { build: "node scripts/build.mjs" }, packageManager: "pnpm@11.18.0" }), "pnpm@11.18.1+sha512.abc"));
    expect(JSON.parse(root)).toEqual({ scripts: { build: "node scripts/fixture-record-pnpm.mjs top && node scripts/build.mjs" }, packageManager: "pnpm@11.18.1+sha512.abc" });
    const web = instrumentWebManifest(instrumentWebManifest(JSON.stringify({ scripts: { build: "pnpm --dir webapp run build" } })));
    expect(JSON.parse(web).scripts.build).toBe("node ../../scripts/fixture-record-pnpm.mjs nested && pnpm --dir webapp run build");
    expect(pnpmRecorderSource()).toContain("spawnSync(\"pnpm\", [\"--version\"]");
  });
});
