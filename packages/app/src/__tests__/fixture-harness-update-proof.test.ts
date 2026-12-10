import { request } from "node:http";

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
}

const loopback = async (): Promise<LoopbackModule> =>
  await import(new URL("../../scripts/fixture-harness-loopback.mjs", import.meta.url).href) as LoopbackModule;
const evidence = async (): Promise<EvidenceModule> =>
  await import(new URL("../../scripts/fixture-harness-evidence.mjs", import.meta.url).href) as EvidenceModule;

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
});
