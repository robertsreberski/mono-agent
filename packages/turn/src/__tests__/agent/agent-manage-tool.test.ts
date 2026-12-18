import { grant, nativeHost, parent, pin as folder } from "./fixtures.js";
import assert from "node:assert/strict";
import { describe, it, expect, vi } from "vitest";
import { createAgentTool as makeAgent, SUBAGENT_HARD_DENY } from "../../tools/delegation/agent-tool.js";
import { createAgentManageTool } from "../../tools/delegation/agent-manage-tool.js";
import { getPiBuiltinTools } from "../../tools/pi-tools.js";
import { createToolContext } from "../../tools/shared/tool-context.js";

const ctx = createToolContext();
const createAgentTool = (options: Parameters<typeof makeAgent>[0], context: Parameters<typeof makeAgent>[1] = {}) =>
  makeAgent(options, { model: parent, ...context })!;

function setup(overrides: any = {}) {
  const records = new Map();
  const instances: any = {
    list: vi.fn(async () => [...records.values()]),
    get: vi.fn(async (id: any) => records.get(id)),
    create: vi.fn(async (spec: any) => {
      const id = spec.id ?? "critic-1";
      if (records.has(id)) throw new Error("Duplicate instance; Live ids: critic-1");
      const { choice } = spec.claim;
      const record = { ...spec, id, sessionId: "sub-test", sessionsRoot: "/test/sessions", status: "running", turns: 0,
        incarnation: "first", activeTurn: { token: "one" }, choicePin: choice.pin, pendingChoiceRoute: choice.selected, updatedAt: Date.now() - 120_000 };
      records.set(id, record); return record;
    }),
    armChoice: vi.fn(), noteChoice: vi.fn(),
    begin: vi.fn(async (id, _token, _ack, _access, route) => {
      const r = records.get(id);
      if (r.status === "running") throw new Error("busy");
      r.pendingChoiceRoute = route.choice.selected;
      r.activeTurn = { token: "next" }; r.status = "running"; return r;
    }),
    finish: vi.fn(async (id, outcome) => {
      const r = records.get(id); r.choiceRoute = r.pendingChoiceRoute; delete r.pendingChoiceRoute; delete r.activeTurn;
      r.status = "idle"; r.turns++; r.lastStatus = outcome.status; return r;
    }),
    close: vi.fn(async (id: any) => { const r = records.get(id); r.status = "closed"; return r; }),
  };
  const options = { instances, pinChoice: async () => folder, ...overrides,
    run: vi.fn(nativeHost(overrides.run ?? (async () => ({ text: "answer" })))) };
  const context = { parentRunId: "parent", model: parent };
  return { records, instances, options, agent: createAgentTool(options, context), send: presentTool(createAgentManageTool(options, context)) };
}
describe("persistent Agent and AgentManage", () => {
  it("preserves stateless registration and gates persistence and recursion", async () => {
    const options = { run: vi.fn() };
    const agent = createAgentTool(options);
    expect(agent.parameters.properties.persist).toBeUndefined();
    expect(agent.parameters.properties.id).toBeUndefined();
    await expect(agent.execute("a", { prompt: "x", persist: false })).rejects.toThrow(/unavailable/);
    await expect(agent.execute("a", { prompt: "x", id: "a" })).rejects.toThrow(/unavailable/);
    expect(createAgentManageTool(options)).toBeNull();
    expect(createAgentTool({ ...setup().options, depth: 1 })).toBeNull();
    expect(createAgentManageTool({ ...setup().options, depth: 1 })).toBeNull();
    expect(SUBAGENT_HARD_DENY).toContain("AgentManage");
  });
  it("creates, resumes a stored definition, reports turns and closes", async () => {
    const { agent, send, options, instances } = setup();
    const first = await agent.execute("a", { prompt: "first", persist: true, id: "critic-1" });
    expect(first.content[0]!.text).toContain("instance critic-1 · turn 1");
    expect(first.details).toMatchObject({ subagent: { instance: { id: "critic-1", turns: 1, status: "idle" } } });
    const second = await send.execute("b", { id: "critic-1", message: "second", close: true });
    expect(second.content[0].text).toContain("instance critic-1 · turn 2 · closed");
    expect(options.run.mock.calls[1][0]).toMatchObject({ instance: { sessionId: "sub-test", sessionsRoot: "/test/sessions" } });
    expect(options.run.mock.calls[1][0].prompt).toMatch(/turn 2; 2 min.*Prior context is retained\.\n\nsecond/);
    expect(instances.finish).toHaveBeenCalledTimes(2);
    expect(second.details.tool).toBe("AgentManage");
  });
  it("continues the stored profile without resolving general-purpose against the current ceiling", async () => {
    const profile = { name: "writer", description: "Writes", systemPrompt: "Write", grant: { ...grant, access: "auto", native: { ...grant.native, allowedTools: ["Bash"] } } };
    const { agent, send, options } = setup({ definitions: [profile], inline: { allowedTools: ["Bash"] } });
    await agent.execute("a", { prompt: "first", name: "writer", persist: true, id: "writer-1" });
    const result = await send.execute("b", { id: "writer-1", message: "continue" });
    expect(result.details.subagent.status).toBe("ok");
    expect(options.run.mock.calls[1][0].definition.grant.native.allowedTools).toEqual(["Bash"]);
  });
  it("keeps stateless concurrency limits independent across parent turns", async () => {
    let release: any;
    const gate = new Promise((done: any) => { release = done; });
    const options = { maxConcurrent: 1, run: vi.fn(async () => { await gate; return { text: "done", delivery: "delivered" as const }; }) };
    const first = createAgentTool(options, { parentRunId: "one" }).execute("a", { prompt: "a" });
    const second = createAgentTool(options, { parentRunId: "two" }).execute("b", { prompt: "b" });
    try { await vi.waitFor(() => expect(options.run).toHaveBeenCalledTimes(2)); }
    finally { release(); await Promise.all([first, second]); }
  });

  it("shares the per-turn call budget and permits close-only after exhaustion", async () => {
    const { agent, send, options } = setup({ maxPerTurn: 1 });
    await agent.execute("a", { prompt: "first", persist: true });
    await expect(send.execute("b", { id: "critic-1", message: "second" })).rejects.toThrow(/budget/);
    expect((await send.execute("c", { id: "critic-1", close: true })).content[0].text).toContain("closed");
    expect(options.run).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["busy", { failureKind: "session_busy" }],
    ["provider error", { error: "provider failed" }],
    ["continuity loss", { failureKind: "session_continuity_lost", error: "lost" }],
    ["cancelled", { cancelled: true }],
    ["empty", { text: "" }],
  ])("retains the live transcript when message+close returns %s", async (_label: any, outcome: any) => {
    const { agent, send, options, instances } = setup();
    await agent.execute("a", { prompt: "first", persist: true });
    options.run.mockResolvedValueOnce(outcome);
    await send.execute("b", { id: "critic-1", message: "last", close: true });
    expect(instances.close).not.toHaveBeenCalled();
    expect((await instances.get("critic-1")).status).toBe("idle");
  });
  it("retains message+close after thrown errors and cooperative timeouts", async () => {
    const { agent, send, options, instances } = setup({ timeoutMs: 10 });
    await agent.execute("a", { prompt: "first", persist: true });
    options.run.mockRejectedValueOnce(new Error("failed"));
    await send.execute("b", { id: "critic-1", message: "last", close: true });
    options.run.mockImplementationOnce(async ({ abortSignal }: any) => {
      await new Promise((done: any) => abortSignal.addEventListener("abort", done, { once: true }));
      return { text: "partial", cancelled: true };
    });
    await send.execute("c", { id: "critic-1", message: "last", close: true });
    expect(instances.close).not.toHaveBeenCalled();
  });
  it("keeps message+close live when the parent cancels", async () => {
    const { agent, send, options, instances } = setup();
    await agent.execute("a", { prompt: "first", persist: true });
    const controller = new AbortController();
    options.run.mockImplementationOnce(async () => { controller.abort(); return { text: "answer" }; });
    await expect(send.execute("b", { id: "critic-1", message: "last", close: true }, controller.signal)).rejects.toThrow(/aborted/);
    expect(instances.close).not.toHaveBeenCalled();
    expect(instances.finish).toHaveBeenLastCalledWith("critic-1", expect.objectContaining({ status: "cancelled" }), "next");
  });
  it("attributes spilled continuation output to AgentManage", async () => {
    const { agent, options } = setup();
    await agent.execute("a", { prompt: "first", persist: true });
    options.run.mockResolvedValueOnce({ text: "output ".repeat(20_000) });
    const persistArtifact = vi.fn(() => "/artifacts/continued.txt");
    const send = presentTool(createAgentManageTool(options, { parentRunId: "next", persistArtifact }));
    const result = await send.execute("send-id", { id: "critic-1", message: "more" });
    expect(persistArtifact).toHaveBeenCalledWith(expect.objectContaining({ filename: "AgentManage__send-id__full.txt", toolName: "AgentManage", toolUseId: "send-id" }));
    expect(result.details.tool_payload_saved_paths).toContain("/artifacts/continued.txt");
  });

  it("gives a continuation that exhausts maxTurns one checkpoint under the session's prior authority", async () => {
    const maxTurns = { text: null, error: "max turns reached", failureKind: "usage_limit", numTurns: 100, diagnostics: { max_turns_hit: true, turn_count: 100 } };
    const run = vi.fn()
      .mockResolvedValueOnce({ text: "first answer" })
      .mockResolvedValueOnce(maxTurns)
      .mockResolvedValueOnce({ text: "checkpoint: two sections reviewed; nothing changed", numTurns: 1 });
    const { agent, send, instances } = setup({ run });
    await agent.execute("a", { prompt: "Review the outline. Do not edit any files.", persist: true, id: "critic-1" });
    const result = await send.execute("b", { id: "critic-1", message: "Now review the remaining sections." });

    expect(run).toHaveBeenCalledTimes(3);
    const wrap: any = run.mock.calls[2]?.[0];
    expect(wrap.instance).toMatchObject({ id: "critic-1", sessionId: "sub-test" });
    expect(wrap.maxTurns).toBe(3);
    // The continuation message is all the wrap-up repeats; the original
    // assignment and its limits are referenced as still governing.
    expect(wrap.prompt).toContain("Continuation of persistent instance \"critic-1\"");
    expect(wrap.prompt).toContain("Now review the remaining sections.");
    expect(wrap.prompt).toContain("earlier turns, and the assignment and constraints they carry, still apply");
    expect(wrap.prompt).toContain("Make no changes by default");
    expect(wrap.prompt).toContain("If you cannot see that an action is authorized, do not take it");
    expect(wrap.prompt).not.toMatch(/git (status|diff)|Commit work|report file/iu);
    expect(result.details.tool).toBe("AgentManage");
    expect(result.details.subagent.wrapUp).toMatchObject({ status: "ok", turnsUsed: 100 });
    expect(result.content[0].text).toContain("checkpoint: two sections reviewed");
    // One instance turn spans the main run and its single wrap-up.
    expect(instances.finish).toHaveBeenCalledTimes(2);
  });
  it("rejects unknown, busy, closed, duplicate, and invalid requests", async () => {
    const { agent, send, records } = setup();
    await expect(send.execute("a", { id: "unknown", message: "x" })).rejects.toThrow(/Live ids: none/);
    await expect(send.execute("a", { id: "x" })).rejects.toThrow(/message is required/);
    await expect(agent.execute("a", { prompt: "first", id: "x" })).rejects.toThrow(/requires persist/);
    await agent.execute("a", { prompt: "first", persist: true });
    await expect(agent.execute("b", { prompt: "x", persist: true })).rejects.toThrow(/Duplicate/);
    records.get("critic-1").status = "running";
    await expect(send.execute("b", { id: "critic-1", message: "x" })).rejects.toThrow(/busy/);
    records.get("critic-1").status = "expired";
    await expect(send.execute("b", { id: "critic-1", message: "x" })).rejects.toThrow(/expired/);
  });
  it("maps provider busy results without reporting success", async () => {
    const { agent, instances } = setup({ run: vi.fn(async () => ({ failureKind: "session_busy" })) });
    const result = await agent.execute("a", { prompt: "x", persist: true });
    expect(result.details.subagent.status).toBe("busy");
    expect(instances.finish.mock.calls[0][1].status).toBe("busy");
  });
  it.each([
    [["Agent"], [], false], [["*"], ["AgentManage"], false], [["*"], [], true],
  ] as [any, any, any][])("gates persistence at the effective pi tool boundary: %j/%j", async (allowed: any, denied: any, enabled: any) => {
    const { options } = setup();
    const tools = getPiBuiltinTools(allowed, { ctx, disallowedTools: denied, subagents: options });
    const agent = tools.find((tool: any) => tool.name === "Agent");
    expect(agent.parameters.properties.persist !== undefined).toBe(enabled);
    expect(tools.some((tool: any) => tool.name === "AgentManage")).toBe(enabled);
    if (!enabled) {
      expect(agent.description).not.toContain("AgentManage");
      await expect(agent.execute("denied", { prompt: "x", persist: true })).rejects.toThrow(/unavailable/);
    }
  });
  it("documents every AgentManage parameter and every call mode", () => {
    const send = setup().send;
    for (const [name, schema] of Object.entries(send.parameters.properties)) {
      expect(typeof schema.description, `${name} description`).toBe("string");
      expect(schema.description.trim().length, `${name} description`).toBeGreaterThan(0);
    }
    for (const mode of ["Continue:", "Close:", "Stop:", "Inspect:", "Ack:"]) expect(send.description).toContain(mode);
  });
  it("registers AgentManage next to Agent only with a registry", () => {
    const names = (subagents: any) => getPiBuiltinTools(undefined, { ctx, subagents }).map((tool: any) => tool.name);
    expect(names(setup().options)).toContain("AgentManage");
    expect(names({ run: vi.fn() })).not.toContain("AgentManage");
  });
});

it("closes an awaiting instance without running an answer, but keeps a new question open", async () => {
  const first = setup();
  await first.agent.execute("a", { persist: true, id: "critic", prompt: "review" });
  Object.assign(first.records.get("critic"), { status: "awaiting_reply", pendingQuestion: { question: "Scope?" } });
  await first.send.execute("close", { id: "critic", close: true });
  expect(first.options.run).toHaveBeenCalledTimes(1);
  expect(first.instances.close).toHaveBeenCalledWith("critic");

  const second = setup();
  await second.agent.execute("a", { persist: true, id: "critic", prompt: "review" });
  second.options.run.mockResolvedValue({ text: "", question: { question: "Another?" } });
  const result = await second.send.execute("answer", { id: "critic", message: "API", close: true });
  expect(result.details.subagent).toMatchObject({ status: "awaiting_reply", question: { question: "Another?" } });
  expect(second.instances.finish).toHaveBeenLastCalledWith("critic", expect.objectContaining({ status: "awaiting_reply", question: { question: "Another?" } }), "next");
  expect(second.instances.close).not.toHaveBeenCalled();
});

describe("AgentManage recovery boundary", () => {
  it("passes only host access to inspection and never invokes a provider", async () => {
    const f = setup(); const recoveryAccess = { host: true, permitsChildFolder: () => false };
    f.instances.inspect = vi.fn(async () => ({ schema: "mono-agent.subagent-recovery.v1", status: "held" }));
    const send = presentTool(createAgentManageTool(f.options, { recoveryAccess }));
    const result = await send.execute("inspect", { id: "helper", inspect: true });
    expect(result.details).toMatchObject({ executed: false, recovery: { status: "held" } });
    expect(f.instances.inspect).toHaveBeenCalledWith("helper", recoveryAccess);
    expect(f.instances.get).not.toHaveBeenCalled(); expect(f.options.run).not.toHaveBeenCalled();
  });
  it.each([{ message: "next" }, { close: false }, { background: false }, { ack: "token" }, { description: "purpose" }])(
    "rejects mixed inspection semantics %j without execution", async (extra: any) => {
      const f = setup(); f.instances.inspect = vi.fn();
      await expect(presentTool(createAgentManageTool(f.options)).execute("inspect", { id: "helper", inspect: true, ...extra })).rejects.toThrow("inspect must be used alone");
      expect(f.instances.inspect).not.toHaveBeenCalled(); expect(f.options.run).not.toHaveBeenCalled();
    },
  );
  it.each(["subagent_recovery_already_consumed", "subagent_recovery_ack_conflict", "subagent_recovery_ack_stale"])(
    "returns typed %s before busy lookup and never replays a receipt", async (code: any) => {
      const f = setup(); f.instances.checkAcknowledgement = vi.fn(async () => { throw Object.assign(new Error(code), { code }); });
      const request = { id: "helper", ack: "token", message: "exact bytes ", background: true, close: false, description: "purpose" };
      const result = await presentTool(createAgentManageTool(f.options)).execute("ack", request);
      expect(result.details).toEqual({ tool: "AgentManage", recovery: { code }, executed: false });
      expect(f.instances.checkAcknowledgement).toHaveBeenCalledWith("helper", { ack: "token", message: "exact bytes ", background: true, close: false, description: "purpose" }, undefined);
      expect(f.instances.get).not.toHaveBeenCalled(); expect(f.options.run).not.toHaveBeenCalled();
    },
  );
});


it("keeps optional continuation definitions stable and refuses unavailable operations before instance access", async () => {
  const { options, instances } = setup();
  const context = { persistentExposure: true };
  const unavailable = presentTool(createAgentManageTool({ run: options.run }, context));
  const current = presentTool(createAgentManageTool(options, context));
  const capable = presentTool(createAgentManageTool({ ...options, instances: { ...instances, reserve: vi.fn(), releaseReservation: vi.fn(), inspect: vi.fn(), checkAcknowledgement: vi.fn() }, backgroundSubagentController: {} }, context));
  const definition = ({ name, description, parameters }: any) => JSON.stringify({ name, description, parameters });
  expect(definition(current)).toBe(definition(unavailable)); expect(definition(capable)).toBe(definition(current));
  await expect(unavailable.execute("no", { id: "x", message: "work" })).rejects.toThrow(/unavailable/);
  await expect(current.execute("no", { id: "x", message: "work", background: true })).rejects.toThrow(/unavailable/);
  await expect(current.execute("no", { id: "x", inspect: true })).rejects.toThrow(/unavailable/);
  expect(instances.get).not.toHaveBeenCalled(); expect(options.run).not.toHaveBeenCalled();
});


describe("AgentManage stop", () => {
  it.each([
    [{ message: "next" }, "message"], [{ close: false }, "close"], [{ background: false }, "background"],
    [{ inspect: false }, "inspect"], [{ ack: "token" }, "ack"], [{ jobId: "arbitrary" }, "jobId"],
    [{ message: "next", ack: "token" }, "ack, message"],
  ])("stop rejects unexpected parameters before instance access: %j", async (extra: any, keys: any) => {
    const f = setup();
    const result = await f.send.execute("stop", { id: "helper", stop: true, ...extra });
    const stop = { code: "subagent_stop_unexpected_parameters", instanceId: "helper", jobId: null, stopRequested: false,
      message: `stop takes only id and optional description (unexpected: ${keys}).` };
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: JSON.stringify(stop) }],
      details: { tool: "AgentManage", executed: false, stop } });
    expect(f.instances.get).not.toHaveBeenCalled(); expect(f.options.run).not.toHaveBeenCalled();
  });
  it.each([
    ...[false, undefined, null, "true", 1].map((stop: any) => [{ stop }, "subagent_stop_not_requested", "stop must be exactly true."]),
    ...[undefined, null, 1, "", "Helper", "-helper", "has space", "a".repeat(41)].map((id: any) => [{ id }, "subagent_stop_invalid_id",
      "id must be a string matching ^[a-z0-9][a-z0-9-]{0,39}$ (1-40 lowercase letters, digits or hyphens, starting with a letter or digit)."]),
    ...[null, 1, "a".repeat(81)].map((description: any) => [{ description }, "subagent_stop_invalid_request",
      "description must be a string of at most 80 characters."]),
  ] as [any, any, any][])("stop explains invalid declared parameters before instance access: %j", async (extra: any, code: any, message: any) => {
    const f = setup();
    const params = { id: "helper", stop: true, ...extra };
    const result = await f.send.execute("stop", params);
    const stop = { code, instanceId: typeof params.id === "string" ? params.id : null, jobId: null, stopRequested: false, message };
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: JSON.stringify(stop) }],
      details: { tool: "AgentManage", executed: false, stop } });
    expect(f.instances.get).not.toHaveBeenCalled(); expect(f.options.run).not.toHaveBeenCalled();
  });
  it.each([undefined, "stop", "", "a".repeat(80)])("accepts and ignores description on the real stop path: %j", async (description: any) => {
    const stop = vi.fn();
    const f = setup({ backgroundSubagentController: { stop } });
    const plainMissing = await f.send.execute("plain", { id: "helper", stop: true });
    const describedMissing = await f.send.execute("described", { id: "helper", stop: true, description });
    expect(describedMissing).toEqual(plainMissing);
    expect(describedMissing.details.stop.code).toBe("subagent_stop_instance_not_found");
    f.records.set("helper", { id: "helper", status: "idle", turns: 1, lastStatus: "ok" });
    const plainIdle = await f.send.execute("plain", { id: "helper", stop: true });
    const describedIdle = await f.send.execute("described", { id: "helper", stop: true, description });
    expect(describedIdle).toEqual(plainIdle);
    expect(describedIdle.details.stop.status).toBe("already_idle");
    expect(f.instances.get).toHaveBeenCalledTimes(4);
    expect(f.instances.get).toHaveBeenCalledWith("helper");
    expect(stop).not.toHaveBeenCalled(); expect(f.options.run).not.toHaveBeenCalled();
  });
  it("stop unavailable does not execute", async () => {
    const f = setup();
    const result = await f.send.execute("stop", { id: "helper", stop: true });
    expect(result.details).toEqual({ tool: "AgentManage", executed: false, stop: { code: "subagent_stop_unavailable", instanceId: "helper", jobId: null, stopRequested: false } });
    expect(result.isError).toBe(true); expect(f.options.run).not.toHaveBeenCalled();
  });
  it.each([{}, { description: "stop" }])("resolves only the captured active turn and returns bounded busy evidence: %j", async (extra: any) => {
    const stop = vi.fn(async () => ({ jobId: "owned-token", stopRequested: true, childStillBusy: true, resumable: false, disposition: "cancelled" }));
    const f = setup({ backgroundSubagentController: { stop } });
    f.records.set("helper", { id: "helper", incarnation: "epoch", status: "running", turns: 1, activeTurn: { kind: "detached", token: "owned-token" } });
    const result = await f.send.execute("stop", { id: "helper", stop: true, ...extra });
    expect(f.instances.get).toHaveBeenCalledWith("helper");
    expect(stop).toHaveBeenCalledWith({ instanceId: "helper", instanceIncarnation: "epoch", turnToken: "owned-token" });
    expect(result.details).toEqual({ tool: "AgentManage", executed: false, stop: { instanceId: "helper", jobId: "owned-token", status: "stop_requested", instanceStatus: "running", turns: 1, disposition: "cancelled", stopRequested: true, childStillBusy: true, resumable: false } });
    expect(JSON.parse(result.content[0].text)).toEqual(result.details.stop);
    expect(f.options.run).not.toHaveBeenCalled();
    await expect(f.send.execute("message", { id: "helper", message: "next" })).rejects.toThrow("busy");
    await expect(f.send.execute("close", { id: "helper", close: true })).rejects.toThrow("busy");
  });
  it.each([false, true])("accepts only the exact settled turn certificate (successor=%s)", async (successor: any) => {
    const f = setup();
    f.records.set("helper", { id: "helper", incarnation: "epoch", status: "running", turns: 0, activeTurn: { kind: "detached", token: "owned-token" } });
    f.options.backgroundSubagentController = { stop: async () => {
      f.records.set("helper", { id: "helper", incarnation: "epoch", status: "idle", turns: 1, settledTurnToken: successor ? "successor" : "owned-token" });
      return { jobId: "owned-token", stopRequested: true, childStillBusy: false, resumable: true, disposition: "cancelled" };
    } };
    const result = await presentTool(createAgentManageTool(f.options)).execute("stop", { id: "helper", stop: true });
    if (successor) expect(result).toMatchObject({ isError: true, details: { stop: { code: "subagent_stale_turn" } } });
    else expect(result.details).toEqual({ tool: "AgentManage", executed: false, stop: { instanceId: "helper", jobId: "owned-token", status: "stopped", instanceStatus: "idle", turns: 1, disposition: "cancelled", stopRequested: true, childStillBusy: false, resumable: true } });
    expect(f.options.run).not.toHaveBeenCalled();
  });
  it("bounds controller/storage hangs without claiming acceptance", async () => {
    vi.useFakeTimers();
    try {
      const f = setup({ backgroundSubagentController: { stop: vi.fn(() => new Promise(() => {})) } });
      f.records.set("helper", { id: "helper", incarnation: "epoch", status: "running", turns: 1, activeTurn: { kind: "detached", token: "owned-token" } });
      const result = f.send.execute("stop", { id: "helper", stop: true });
      await vi.advanceTimersByTimeAsync(6000);
      expect(await result).toMatchObject({ isError: true, details: { stop: { code: "subagent_stop_unavailable", stopRequested: "unknown" } } });
    } finally { vi.useRealTimers(); }
  });
  it("preserves a settled false proof when the final registry read exceeds the deadline", async () => {
    vi.useFakeTimers();
    let releaseRead: any;
    let markReadEntered: any;
    let markReadDrained: any;
    const readGate = new Promise((resolve: any) => { releaseRead = resolve; });
    const readEntered = new Promise((resolve: any) => { markReadEntered = resolve; });
    const readDrained = new Promise((resolve: any) => { markReadDrained = resolve; });
    const f = setup({ backgroundSubagentController: { stop: vi.fn(async () => {
      f.records.set("helper", { id: "helper", incarnation: "epoch", status: "idle", turns: 1, settledTurnToken: "owned-token", lastStatus: "ok" });
      return { jobId: "owned-token", stopRequested: false, childStillBusy: false, resumable: true, disposition: "ok" };
    }) } });
    f.records.set("helper", { id: "helper", incarnation: "epoch", status: "running", turns: 0, activeTurn: { kind: "detached", token: "owned-token" } });
    const read = f.instances.get;
    let reads = 0;
    f.instances.get = vi.fn(async (id: any) => {
      reads++;
      if (reads === 2) {
        markReadEntered();
        try { await readGate; } finally { markReadDrained(); }
      }
      return await read(id);
    });
    const result = presentTool(createAgentManageTool(f.options)).execute("stop", { id: "helper", stop: true });
    try {
      await readEntered;
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await result).toMatchObject({ isError: true, details: { stop: { code: "subagent_stop_unavailable", stopRequested: false } } });
    } finally {
      releaseRead();
      await readDrained;
      await vi.runAllTicks();
      vi.useRealTimers();
    }
  });
});

describe("AgentManage steer", () => {
  const runningRecord = { id: "helper", incarnation: "epoch", status: "running", turns: 1, activeTurn: { kind: "detached", token: "owned-token" } };
  it.each([
    ...[undefined, "", "   ", 7, "a".repeat(8001)].map((steer: any) => [{ steer }, "subagent_steer_invalid_request",
      "steer must be a non-empty string of at most 8000 characters."]),
    [{ steer: "go", id: "NOPE" }, "subagent_steer_invalid_id",
      "id must be a string matching ^[a-z0-9][a-z0-9-]{0,39}$ (1-40 lowercase letters, digits or hyphens, starting with a letter or digit)."],
    ...[["message", "next"], ["close", true], ["stop", true], ["background", true], ["inspect", true], ["ack", "token"], ["description", "label"]]
      .map(([key, value]: any) => [{ steer: "go", [key]: value }, "subagent_steer_unexpected_parameters",
        `steer takes only id and steer (unexpected: ${key}).`]),
  ] as [any, any, any][])("rejects a malformed or multi-mode steer before instance access: %j", async (extra: any, code: any, message: any) => {
    const steer = vi.fn();
    const f = setup({ backgroundSubagentController: { steer } });
    const params = { id: "helper", ...extra };
    const result = await f.send.execute("steer", params);
    const receipt = { code, instanceId: typeof params.id === "string" ? params.id : null, jobId: null, status: "not_applied", applied: false, message };
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: JSON.stringify(receipt) }],
      details: { tool: "AgentManage", executed: false, steer: receipt } });
    expect(f.instances.get).not.toHaveBeenCalled(); expect(steer).not.toHaveBeenCalled(); expect(f.options.run).not.toHaveBeenCalled();
  });
  it("reports an unavailable controller instead of pretending to steer", async () => {
    const f = setup();
    const result = await f.send.execute("steer", { id: "helper", steer: "go" });
    expect(result).toMatchObject({ isError: true, details: { steer: { code: "subagent_steer_unavailable", status: "not_applied", applied: false } } });
    expect(f.options.run).not.toHaveBeenCalled();
  });
  it.each([
    [undefined, "subagent_steer_instance_not_found"],
    [{ id: "helper", status: "idle", turns: 1 }, "subagent_steer_not_running"],
    [{ id: "helper", incarnation: "epoch", status: "running", turns: 1, activeTurn: { kind: "foreground", token: "owned-token" } }, "subagent_steer_foreground_unsupported"],
    [{ id: "helper", incarnation: "epoch", status: "running", turns: 1 }, "subagent_steer_not_running"],
  ])("refuses an unreachable target: %j", async (record: any, code: any) => {
    const steer = vi.fn();
    const f = setup({ backgroundSubagentController: { steer } });
    if (record) f.records.set("helper", record);
    const result = await f.send.execute("steer", { id: "helper", steer: "go" });
    expect(result).toMatchObject({ isError: true, details: { steer: { code, applied: false } } });
    expect(steer).not.toHaveBeenCalled(); expect(f.options.run).not.toHaveBeenCalled();
  });
  it.each([
    ["consumed", "applied", true, undefined],
    ["offered", "pending", false, "not_settled"],
    ["rejected", "not_applied", false, "not_started"],
    ["unsupported", "unsupported", false, "unsupported"],
  ])("maps delivery %s onto an honest receipt", async (delivery: any, status: any, applied: any, reason: any) => {
    const steer = vi.fn(async (_identity: unknown, _text: string, { offerId }: { offerId: string }) => ({
      jobId: "owned-token", offerId, delivery, ...(reason === undefined ? {} : { reason }),
    }));
    const f = setup({ backgroundSubagentController: { steer } });
    f.records.set("helper", { ...runningRecord });
    const result = await f.send.execute("steer", { id: "helper", steer: "prefer the smaller diff" });
    expect(steer).toHaveBeenCalledWith({ instanceId: "helper", instanceIncarnation: "epoch", turnToken: "owned-token" }, "prefer the smaller diff", expect.objectContaining({
      offerId: expect.stringMatching(/^[0-9a-f-]{36}$/u), deadlineAt: expect.any(Number), onOffered: expect.any(Function), signal: expect.any(AbortSignal),
    }));
    expect(result.isError).toBeUndefined();
    expect(result.details).toEqual({ tool: "AgentManage", executed: false, steer: { instanceId: "helper", jobId: "owned-token",
      status, applied, delivery, offerId: steer.mock.calls[0]![2].offerId, ...(reason === undefined ? {} : { reason }) } });
    expect(JSON.parse(result.content[0].text)).toEqual(result.details.steer);
    expect(f.options.run).not.toHaveBeenCalled();
    await expect(f.send.execute("message", { id: "helper", message: "next" })).rejects.toThrow("busy");
    await expect(f.send.execute("close", { id: "helper", close: true })).rejects.toThrow("busy");
  });
  it.each([
    { jobId: "other-token", delivery: "consumed" },
    { jobId: "owned-token", delivery: "delivered" },
    { jobId: "owned-token", delivery: "offered" },
    { jobId: "owned-token", delivery: "offered", offerId: "11111111-1111-4111-8111-111111111111" },
  ])("never trusts a proof that does not describe this turn: %j", async (proof: any) => {
    const f = setup({ backgroundSubagentController: { steer: vi.fn(async () => proof) } });
    f.records.set("helper", { ...runningRecord });
    const result = await f.send.execute("steer", { id: "helper", steer: "go" });
    expect(result).toMatchObject({ isError: true, details: { steer: { code: "subagent_steer_unavailable", applied: false } } });
  });
  it.each([false, true])("bounds a hung controller with a correlatable receipt (offered=%s)", async (offered) => {
    vi.useFakeTimers();
    try {
      const steer = vi.fn((_identity: unknown, _text: string, admission: { offerId: string; signal: AbortSignal; onOffered: () => void }) => {
        if (offered) admission.onOffered();
        return new Promise(() => {});
      });
      const f = setup({ backgroundSubagentController: { steer } });
      f.records.set("helper", { ...runningRecord });
      const result = f.send.execute("steer", { id: "helper", steer: "go" });
      await vi.advanceTimersByTimeAsync(6000);
      const admission = steer.mock.calls[0]![2];
      expect(admission.signal.aborted).toBe(true);
      expect(await result).toMatchObject({ details: { steer: { jobId: "owned-token", offerId: admission.offerId, applied: false,
        ...(offered ? { status: "pending", delivery: "offered", reason: "not_settled" } : { status: "not_applied", code: "subagent_steer_unavailable" }),
      } } });
      expect((await result).isError).toBe(offered ? undefined : true);
    } finally { vi.useRealTimers(); }
  });
  it("offers the steering mode and its limits in the stable description and schema", () => {
    const { send } = setup({ backgroundSubagentController: { steer: vi.fn() } });
    expect(send.parameters.properties.steer).toEqual({ type: "string", minLength: 1, maxLength: 8000,
      description: "Text offered to the instance's in-progress detached turn; use alone with id." });
    expect(send.description).toContain("applied / pending / not_applied / unsupported");
    expect(send.description).toContain("A foreground turn cannot be reached");
    expect(send.description).toContain("stop it, steer it, or wait for its receipt");
  });
});

describe("AgentManage retarget", () => {
  const FABLE = { provider: "anthropic", model: "claude-fable-5-1", reference: "anthropic:claude-fable-5-1" };
  const SOL = { provider: "openai-codex", model: "gpt-5.6-sol", reference: "openai-codex:gpt-5.6-sol" };
  const MODELS = [{ name: "fable", model: FABLE, key: "anthropic:claude-fable-5-1" },
    { name: "sol", model: SOL, key: "openai-codex:gpt-5.6-sol" }];

  /** setup() plus configured model choices, a reservation-capable registry and a detached controller. */
  function retarget(overrides: any = {}, context: any = {}) {
    const started: any[] = [];
    const f = setup({ models: MODELS, ...overrides });
    f.instances.reserve = vi.fn(async (id: any, token: any, _ack: any, _access: any, route: any) => {
      const r = f.records.get(id);
      if (route) r.pendingChoiceRoute = route.choice.selected;
      r.status = "queued"; r.reservation = { token }; return r;
    });
    f.instances.releaseReservation = vi.fn(async (id: any) => { const r = f.records.get(id); r.status = "idle"; delete r.pendingChoiceRoute; delete r.reservation; });
    f.options.backgroundSubagentController ??= { startInternal: vi.fn(async ({ jobId }: any) => { started.push(jobId); return { jobId, state: "queued", startedAt: null }; }) };
    const toolContext = { parentRunId: "parent", ...context };
    return { ...f, started, agent: createAgentTool(f.options, toolContext), send: presentTool(createAgentManageTool(f.options, toolContext)) };
  }

  it("offers model and effort only where the host configured them, without touching the stable description", () => {
    const withModels = retarget().send;
    const withoutModels = setup().send;
    expect(withModels.description).toBe(withoutModels.description);
    expect(withModels.parameters.properties.model).toEqual({ type: "string", enum: ["fable", "sol"],
      description: expect.stringContaining("approved alias") });
    expect(withoutModels.parameters.properties.model).toBeUndefined();
    for (const send of [withModels, withoutModels]) {
      expect(send.parameters.properties.effort.enum).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
      expect(send.parameters.properties.effort.description).toContain("requires message");
    }
  });

  it("runs the next foreground continuation on the new route and persists it on the instance", async () => {
    const events: any[] = [];
    const f = retarget({}, { onEvent: (event: any) => events.push(event), model: FABLE, effort: "medium" });
    await f.agent.execute("a", { prompt: "first", persist: true, id: "critic-1" });
    const result = await f.send.execute("b", { id: "critic-1", message: "second", model: "sol", effort: "high" });
    expect(f.instances.begin.mock.calls.at(-1)[4].choice.selected).toMatchObject({ model: SOL, effort: "high" });
    expect(f.records.get("critic-1").choiceRoute).toMatchObject({ model: SOL, effort: "high" });
    expect(f.options.run.mock.calls[1][0].route).toMatchObject({ model: SOL, effort: "high" });
    expect(result.details.subagent.requested).toEqual({ model: "openai-codex:gpt-5.6-sol", effort: "high" });
    const startedEvent = events.filter((event: any) => event.phase === "agent_started").at(-1);
    expect(startedEvent.subagent.attribution.requested).toEqual({ model: "openai-codex:gpt-5.6-sol", effort: "high" });
    // A later continuation inherits the retained route without repeating it.
    const inherited = await f.send.execute("c", { id: "critic-1", message: "third" });
    expect(f.instances.begin.mock.calls.at(-1)[4].choice.selected).toMatchObject({ model: SOL, effort: "high" });
    expect(inherited.details.subagent.requested).toEqual({ model: "openai-codex:gpt-5.6-sol", effort: "high" });
  });

  it("retargets effort alone and composes with close: true", async () => {
    const f = retarget();
    await f.agent.execute("a", { prompt: "first", persist: true, id: "critic-1" });
    const result = await f.send.execute("b", { id: "critic-1", message: "last", effort: "low", close: true });
    expect(f.instances.begin.mock.calls.at(-1)[4].choice.selected).toMatchObject({ effort: "low" });
    expect(f.records.get("critic-1").definition.model).toBeUndefined();
    expect(result.details.subagent.requested).toEqual({ effort: "low" });
    expect(f.instances.close).toHaveBeenCalledWith("critic-1");
  });

  it("carries the route through a detached continuation and through an acknowledged one", async () => {
    const f = retarget();
    f.instances.checkAcknowledgement = vi.fn(async () => undefined);
    await f.agent.execute("a", { prompt: "first", persist: true, id: "critic-1" });
    f.records.get("critic-1").status = "idle";
    const send = presentTool(createAgentManageTool(f.options, { parentRunId: "parent" }));
    await send.execute("b", { id: "critic-1", message: "detached", background: true, model: "fable" });
    expect(f.instances.reserve.mock.calls[0][4].choice.selected).toMatchObject({ model: FABLE });
    expect(f.records.get("critic-1").pendingChoiceRoute.model).toEqual(FABLE);
    f.records.get("critic-1").status = "idle";
    await send.execute("c", { id: "critic-1", ack: "token", message: "recovered", background: true, effort: "xhigh" });
    expect(f.instances.reserve.mock.calls[1][2]).toMatchObject({ ack: "token", message: "recovered" });
    expect(f.instances.reserve.mock.calls[1][4].choice.selected).toMatchObject({ effort: "xhigh" });
  });

  it("keeps the prior route when the detached start fails after the reservation", async () => {
    const f = retarget({ backgroundSubagentController: { startInternal: vi.fn(async () => { throw new Error("job admission refused"); }) } });
    await f.agent.execute("a", { prompt: "first", persist: true, id: "critic-1" });
    f.records.get("critic-1").status = "idle";
    await expect(f.send.execute("b", { id: "critic-1", message: "detached", background: true, model: "sol" })).rejects.toThrow(/process-job controller is unavailable/);
    expect(f.instances.releaseReservation).toHaveBeenCalled();
    expect(f.records.get("critic-1").choiceRoute.model).toEqual(parent);
  });

  it.each([
    [{ stop: true }, "stop"],
    [{ steer: "go" }, "steer"],
  ])("refuses a retarget on the %s mode without reading the registry", async (mode: any, label: any) => {
    const f = retarget();
    const result = await f.send.execute("x", { id: "critic-1", ...mode, model: "sol" });
    expect(result.isError).toBe(true);
    expect(result.details[label].code).toBe(`subagent_${label}_unexpected_parameters`);
    expect(result.details[label].message).toContain("model");
    expect(f.instances.get).not.toHaveBeenCalled();
    expect(f.instances.begin).not.toHaveBeenCalled();
    expect(f.instances.reserve).not.toHaveBeenCalled();
    expect(f.options.run).not.toHaveBeenCalled();
  });

  it.each([
    [{ inspect: true, model: "sol" }, "inspect must be used alone"],
    [{ inspect: true, effort: "low" }, "inspect must be used alone"],
    [{ close: true, model: "sol" }, "model and effort only apply to a continuation with message"],
    [{ close: true, effort: "low" }, "model and effort only apply to a continuation with message"],
    [{ model: "sol" }, "model and effort only apply to a continuation with message"],
    [{ message: "next", model: "muse" }, 'unknown model "muse". Choices: fable, sol.'],
    [{ message: "next", effort: "turbo" }, 'unknown effort "turbo". Choices: none, minimal, low, medium, high, xhigh, max, ultra.'],
  ])("rejects %j before any turn or registry write", async (params: any, message: any) => {
    const f = retarget();
    f.instances.inspect = vi.fn(async () => ({ schema: "mono-agent.subagent-recovery.v1", status: "held" }));
    await f.agent.execute("a", { prompt: "first", persist: true, id: "critic-1" });
    f.instances.begin.mockClear();
    await expect(f.send.execute("x", { id: "critic-1", ...params })).rejects.toThrow(message);
    expect(f.instances.begin).not.toHaveBeenCalled();
    expect(f.instances.reserve).not.toHaveBeenCalled();
    expect(f.instances.inspect).not.toHaveBeenCalled();
    expect(f.instances.close).not.toHaveBeenCalled();
    expect(f.options.run).toHaveBeenCalledTimes(1);
    expect(f.records.get("critic-1").definition.model).toBeUndefined();
  });

  it("reports an unknown model with Agent's wording when the host configured none", async () => {
    const { send } = setup();
    await expect(send.execute("x", { id: "critic-1", message: "next", model: "sol" })).rejects
      .toThrow('Error: unknown model "sol". Choices: none configured.');
  });
});

function presentTool(value: ReturnType<typeof createAgentManageTool>) {
  assert.ok(value);
  return value;
}

describe("explicit source selection and parent handoff", () => {
  const model = { provider: "example", model: "local", reference: "example:local" };
  const role = { name: "reviewer", systemPrompt: "Review the changes.", description: "Review", grant: { ...grant,
    native: { ...grant.native, allowedTools: ["Read"], mcpServers: ["example"] }, default: { origin: "alias", alias: "inside" }, effort: "low", models: [
      { name: "inside", harness: "native", context1M: false, model },
      { name: "outside", harness: "antigravity-cli", model: "sample", efforts: { low: "sample-low", high: "sample-high" } },
    ] } };
  const pin = { folder: "/fiction/work", device: "1", inode: "2", grant: "a".repeat(64) };
  const stamp = "c".repeat(64);
  const handoff = { from: stamp, decisions: ["Use the stable type."], completed: [], remaining: ["Check the example."] };
  const request = { id: "critic-1", model: "outside", message: "Review now.", handoff };
  function ready() {
    const context = setup({ definitions: [role], models: [{ name: "inside", model, key: model.reference }], pinChoice: vi.fn(async () => pin) });
    const { instances, records } = context;
    const record = { id: request.id, name: role.name, definition: role, systemPrompt: role.systemPrompt, turns: 2, status: "idle", lastStatus: "ok", lastAnswerHead: "previous-answer-canary",
      choiceRoute: { alias: "inside", model, harness: "native", context1M: false, origin: "alias", effort: "low" },
        choicePin: pin, switchStamp: stamp, sessionId: "previous-session", incarnation: "instance", updatedAt: Date.now() };
    records.set(record.id, record);
    Object.assign(instances, { armChoice: vi.fn(), noteChoice: vi.fn(), begin: vi.fn(async () => ({ ...record, activeTurn: { token: "token" }, sessionId: "fresh", choiceFresh: true })) });
    return context;
  }
  it("one-shot defaults and overrides are disjoint; no CLI inheritance of native grants", async () => {
    const { agent, options } = ready();
    expect(agent.description).toContain("outside [antigravity-cli]");
    await agent.execute("one", { name: role.name, prompt: "Check it." });
    await agent.execute("two", { name: role.name, prompt: "Check again.", model: "outside", effort: "high", workdir: pin.folder });
    expect(options.run.mock.calls[0][0].route).toMatchObject({ model, effort: "low" });
    const remote = options.run.mock.calls[1][0].route;
    expect(remote).toMatchObject({ harness: "antigravity-cli", exactId: "sample-high", effort: "high" });
    for (const key of ["allowedTools", "disallowedTools", "mcpServerNames", "maxTurns"]) expect(remote).not.toHaveProperty(key);
    await expect(agent.execute("bad", { name: role.name, prompt: "Review.", ...{ handoff } })).rejects.toThrow();
  });
  it("uses structured untrusted data only, omits prior answer, stamp and continuity claims", async () => {
    const { send, options, instances } = ready();
    const response = await send.execute("switch", request);
    expect(response.details.subagent).toMatchObject({ runner: "antigravity-cli", fresh: true, selected: { exactId: "sample-low" } });
    expect(instances.begin.mock.calls[0][4]).toMatchObject({ choice: { handoff: { from: stamp, digest: expect.stringMatching(/^[a-f0-9]{64}$/u) } } });
    const run = options.run.mock.calls[0][0];
    expect(run.instance.sessionId).toBe("fresh");
    expect(run.prompt).toContain("BEGIN HANDOFF");
    expect(run.prompt).toContain("Use the stable type.");
    for (const text of [stamp, "previous-answer-canary", "previous-session", "Prior context is retained"]) expect(run.prompt).not.toContain(text);
    expect(run.prompt).toContain("Review now.");
    expect(send.parameters.properties.model?.description).toMatch(/requires an explicit model and fresh handoff/u);
    expect(send.parameters.properties.effort.description).not.toContain("keeps its full prior context");
  });
  it("does not upgrade a legacy instance in place when its saved role adopts explicit grants", async () => {
    const { send, instances, records, options } = ready();
    const record = records.get(request.id);
    const { grant: _policy, ...legacyRole } = role;
    record.definition = { ...legacyRole, model };
    await expect(send.execute("continue", { id: request.id, message: "Continue." })).rejects.toThrow(/grant is unavailable/u);
    expect(instances.begin).not.toHaveBeenCalled();
    expect(options.run).not.toHaveBeenCalled();
  });
  it("refuses stale, implicit, same-source, oversized and unsafe transfer before reservation", async () => {
    const { send, instances, options, records } = ready();
    for (const change of [{ message: "go! ".repeat(995), handoff: { ...handoff, completed: Array(8).fill("see! ".repeat(102)), remaining: ["go! ".repeat(100)] } },
      { handoff: undefined }, { model: "inside" }, { model: undefined }, { message: "x".repeat(4097) }, { ack: "no" }, { inspect: true }, { stop: true },
      ...[{ from: "b".repeat(64) }, { remaining: [] }, { raw: "unrecognized" }, { decisions: ["token=not-real"] }, { completed: ["/home/example/.env"] },
        { completed: ["assistant: old reply"] }, { remaining: ["é".repeat(257)] },
        { completed: ['{"role":"assistant"}'] }, { decisions: ['{"client_secret":"fictional"}'] },
        { completed: ["Use https://example:fictional@example.invalid/"] }, { completed: ["Header authorization: Basic fictional"] },
        { decisions: ["first\u2028second"] }, { decisions: ["a".repeat(24)] }, { remaining: [stamp] }, { completed: Array(9).fill("too many") },
        { completed: Array(8).fill("x".repeat(510)), remaining: Array(8).fill("y".repeat(510)) }].map((fields) => ({ handoff: { ...handoff, ...fields } }))]) {
      await expect(send.execute("bad", { ...request, ...change } as never)).rejects.toThrow();
    }
    records.get(request.id).pendingQuestion = { question: "untrusted question" };
    await expect(send.execute("bad", request)).rejects.toThrow();
    expect(instances.begin).not.toHaveBeenCalled(); expect(options.run).not.toHaveBeenCalled();
  });
});
