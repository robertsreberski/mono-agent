import { join } from "node:path";
import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { WebService } from "../service.js";
import { fakeDiscoveredAgent, fakeProcessJob, operatorFetch, temporaryRoot, pendingParentInterruptions } from "./helpers.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for scheduled turn.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("scheduled wake dispatch through the fake operator", () => {
  it("keeps a refused pre-admission launch uncertain and never replays it", async () => {
    const root = await temporaryRoot(); roots.push(root);
    let now = Date.parse("2027-01-02T09:59:00Z");
    let attempts = 0;
    const service = await WebService.create({ stateDir: join(root, "state"), clock: () => new Date(now),
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ turns: () => { attempts += 1; throw new Error("Operator connection unavailable"); } }),
    });
    try {
      const thread = service.createThread("agent-one");
      service.createWakeSchedule(thread.id, { kind: "once", timezone: "UTC", localAt: "2027-01-02T10:00" });
      now += 60_000;
      (service as unknown as { dispatchWakes: () => void }).dispatchWakes();
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "failed");
      expect(service.wakeSchedule(thread.id)?.lastOutcome).toBe("uncertain");
      (service as unknown as { dispatchWakes: () => void }).dispatchWakes();
      expect(attempts).toBe(1);
    } finally { await service.stop(); }
  });

  it("does not replay a failed accepted operator turn", async () => {
    const root = await temporaryRoot(); roots.push(root);
    let now = Date.parse("2027-01-02T09:59:00Z");
    let attempts = 0;
    const service = await WebService.create({ stateDir: join(root, "state"), clock: () => new Date(now),
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ turns: () => { attempts += 1; return "malformed response"; } }),
    });
    try {
      const thread = service.createThread("agent-one");
      service.createWakeSchedule(thread.id, { kind: "once", timezone: "UTC", localAt: "2027-01-02T10:00" });
      now += 60_000;
      (service as unknown as { dispatchWakes: () => void }).dispatchWakes();
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "failed");
      expect(service.wakeSchedule(thread.id)?.lastOutcome).toBe("failed");
      (service as unknown as { dispatchWakes: () => void }).dispatchWakes();
      expect(attempts).toBe(1);
    } finally { await service.stop(); }
  });

  it("launches a keyless ordinary wake with its saved model, retaining transcript and live events", async () => {
    const root = await temporaryRoot(); roots.push(root);
    let now = Date.parse("2027-01-02T09:59:00Z");
    const delivered: Record<string, unknown>[] = [];
    const service = await WebService.create({ stateDir: join(root, "state"), clock: () => new Date(now),
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ onTurn: (body) => delivered.push(body) }),
    });
    try {
      const thread = service.createThread("agent-one", { model: "provider/fallback", effort: "high" });
      const events: string[] = [];
      const unsubscribe = service.subscribe((event) => { if (event.threadId === thread.id) events.push(event.type); });
      service.createWakeSchedule(thread.id, { kind: "once", timezone: "UTC", localAt: "2027-01-02T10:00", message: "Review the sample." });
      now += 60_000;
      (service as unknown as { dispatchWakes: () => void }).dispatchWakes();
      await waitFor(() => delivered.length === 1 && service.store.getThread(thread.id)?.runState.status === "complete");
      const payload = delivered[0]!;
      expect(payload.conversationId).toBe(`web:${thread.id}`);
      expect(payload.text).toContain("<scheduled-user-message>\nReview the sample.\n</scheduled-user-message>");
      expect(payload.processJobWakeDeliveryKey).toBeUndefined();
      const metadata = (payload.metadata as { web: Record<string, unknown> }).web;
      expect(metadata.model).toBe("provider/fallback");
      expect(metadata.userMessageId).toBeUndefined();
      expect((payload.metadata as { tui: Record<string, unknown> }).tui.model).toBe("provider/fallback");
      expect(metadata.effort).toBe("high");
      expect(metadata.consoleProjects).toEqual({ schema: 1 });
      expect(metadata.conversationTitle).toBeUndefined();
      const wake = service.store.getThreadDetail(thread.id)!.messages.flatMap((message) => message.parts)
        .find((part) => part.type === "scheduled-wake");
      expect(wake).toEqual(expect.objectContaining({ message: "Review the sample." }));
      expect(events).toContain("message.changed");
      expect(events).toContain("threads.changed");
      expect(service.wakeSchedule(thread.id)?.state).toBe("completed");
      await waitFor(() => service.wakeSchedule(thread.id)?.lastOutcome === "fired");
      (service as unknown as { dispatchWakes: () => void }).dispatchWakes();
      expect(delivered).toHaveLength(1);
      unsubscribe();
    } finally { await service.stop(); }
  });
});


const dispatch = (service: WebService) => (service as unknown as { dispatchWakes: () => void }).dispatchWakes();

describe("compact-first scheduled wake admission", () => {
  it("reserves compaction, then launches exactly one wake before newly queued live input", async () => {
    const root = await temporaryRoot(); roots.push(root);
    let now = Date.parse("2027-01-02T09:59:00Z");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const service = await WebService.create({ stateDir: join(root, "state"), clock: () => new Date(now),
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ supportsManualCompaction: true,
        onCompact: async (_id, body) => {
          order.push("compact"); expect(body).toMatchObject({ model: "provider/fallback" });
          await gate; return { status: "succeeded", trigger: "manual", operationId: "compact-wake" };
        }, onTurn: (body) => order.push(String(body.text).includes("<scheduled-user-message>") ? "wake" : "queued"),
      }),
    });
    try {
      const thread = service.createThread("agent-one", { model: "provider/fallback" });
      service.createWakeSchedule(thread.id, { kind: "once", timezone: "UTC", localAt: "2027-01-02T10:00",
        compactFirst: true, message: "Review the fictional draft." });
      now += 60_000; dispatch(service);
      await waitFor(() => order.length === 1);
      expect(service.thread(thread.id).thread.compaction?.status).toBe("running");
      expect(service.submitLiveInput(thread.id, "Queued during compaction").disposition).toBe("queued");
      dispatch(service); dispatch(service);
      expect(order).toEqual(["compact"]);
      expect(service.wakeSchedule(thread.id)?.state).toBe("active");
      release();
      await waitFor(() => order.length === 3 && service.store.getThread(thread.id)?.runState.status === "complete");
      expect(order).toEqual(["compact", "wake", "queued"]);
      expect(service.thread(thread.id).messages.flatMap((message) => message.parts)).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "compaction", status: "succeeded" }),
      ]));
      dispatch(service); expect(order).toHaveLength(3);
    } finally { release(); await service.stop(); }
  });

  it("keeps compact-first preparation across a same-generation discovery refresh", async () => {
    const root = await temporaryRoot(); roots.push(root);
    let now = Date.parse("2027-01-02T09:59:00Z");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let compactions = 0; let turns = 0;
    const service = await WebService.create({ stateDir: join(root, "state"), clock: () => new Date(now),
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ supportsManualCompaction: true, onCompact: async () => {
        compactions += 1; await gate;
        return { status: "succeeded", trigger: "manual", operationId: "fictional-refresh-compaction" };
      }, onTurn: () => { turns += 1; } }),
    });
    try {
      const thread = service.createThread("agent-one");
      service.createWakeSchedule(thread.id, { kind: "once", timezone: "UTC", localAt: "2027-01-02T10:00", compactFirst: true });
      now += 60_000; dispatch(service);
      await waitFor(() => compactions === 1);
      await service.refreshAgents();
      release();
      await waitFor(() => turns === 1 && service.store.getThread(thread.id)?.runState.status === "complete");
      dispatch(service);
      expect(compactions).toBe(1); expect(turns).toBe(1);
      expect(service.wakeSchedule(thread.id)?.lastOutcome).toBe("fired");
    } finally { release(); await service.stop(); }
  });

  it.each(["process", "endpoint"])("reprepares after the %s changes during compaction", async (change) => {
    const root = await temporaryRoot(); roots.push(root);
    let now = Date.parse("2027-01-02T09:59:00Z"), agent = fakeDiscoveredAgent();
    let release!: () => void, compactions = 0, turns = 0;
    const compactionsAtTurn: number[] = [];
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const service = await WebService.create({ stateDir: join(root, "state"), clock: () => new Date(now),
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [agent],
      fetchImpl: operatorFetch({ supportsManualCompaction: true, onCompact: async () => {
        compactions += 1; if (compactions === 1) await gate;
        return { status: "succeeded", trigger: "manual", operationId: `generation-${compactions}` };
      }, onTurn: () => { turns += 1; compactionsAtTurn.push(compactions); } }),
    });
    try {
      const thread = service.createThread("agent-one");
      service.createWakeSchedule(thread.id, { kind: "once", timezone: "UTC", localAt: "2027-01-02T10:00", compactFirst: true });
      now += 60_000; dispatch(service); await waitFor(() => compactions === 1);
      agent = change === "process" ? { ...agent, source: { ...agent.source, pid: 456, startedAt: "2027-01-02T10:00:00.000Z" } }
        : { ...agent, baseUrl: "http://127.0.0.1:45124/gui" };
      await service.refreshAgents(); release();
      await waitFor(() => !(service as unknown as { hostWakeReservations: Set<string> }).hostWakeReservations.has(thread.id));
      dispatch(service);
      await waitFor(() => turns === 1 && service.store.getThread(thread.id)?.runState.status === "complete");
      dispatch(service); expect(compactions).toBe(2); expect(turns).toBe(1);
      expect(compactionsAtTurn).toEqual([2]);
    } finally { release(); await service.stop(); }
  });

  it.each(["paused", "deleted", "rescheduled"])("does not launch a %s schedule after compaction", async (change) => {
    const root = await temporaryRoot(); roots.push(root);
    let now = Date.parse("2027-01-02T09:59:00Z");
    let release!: () => void, compactions = 0, turns = 0;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const service = await WebService.create({ stateDir: join(root, "state"), clock: () => new Date(now),
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ supportsManualCompaction: true, onCompact: async () => {
        compactions += 1; await gate;
        return { status: "succeeded", trigger: "manual", operationId: "changed-schedule" };
      }, onTurn: () => { turns += 1; } }),
    });
    try {
      const thread = service.createThread("agent-one");
      service.createWakeSchedule(thread.id, { kind: "once", timezone: "UTC", localAt: "2027-01-02T10:00", compactFirst: true });
      now += 60_000; dispatch(service); await waitFor(() => compactions === 1);
      const revision = service.wakeSchedule(thread.id)!.revision;
      service.changeWakeSchedule(thread.id, revision, change === "deleted" ? { delete: true } : change === "paused" ? { state: "paused" }
        : { definition: { kind: "once", timezone: "UTC", localAt: "2027-01-02T11:00", compactFirst: true } });
      release();
      await waitFor(() => !(service as unknown as { hostWakeReservations: Set<string> }).hostWakeReservations.has(thread.id));
      dispatch(service); expect(turns).toBe(0); expect(compactions).toBe(1);
    } finally { release(); await service.stop(); }
  });

  // `unsupported`: the agent does not advertise manual compaction.
  // `rejected_*`: an agent advertises it but refuses at admission (older agents
  // without durable sessions did this), so only `unsupported` is a skip.
  const wakeCompactionOutcomes = {
    failed: { status: "failed" },
    nothing_to_compact: { status: "skipped", reason: "nothing_to_compact" },
    model_changed: { status: "skipped", reason: "model_changed" },
    unknown: { status: "failed", reason: "outcome_unknown" },
    unsupported: { status: "skipped", reason: "unsupported" },
    rejected_unsupported: { status: "skipped", reason: "unsupported" },
    rejected_busy: { status: "failed", reason: "busy" },
    rejected_failed: { status: "failed", reason: "provider_error" },
  } as const;
  const operatorRejections = {
    rejected_unsupported: [501, "compaction_unsupported"],
    rejected_busy: [409, "compaction_busy"],
    rejected_failed: [500, "compaction_failed"],
  } as const;
  it.each(Object.keys(wakeCompactionOutcomes) as (keyof typeof wakeCompactionOutcomes)[])("still runs once after %s compaction", async (outcome) => {
    const root = await temporaryRoot(); roots.push(root);
    let now = Date.parse("2027-01-02T09:59:00Z");
    let compactions = 0; let turns = 0;
    const service = await WebService.create({ stateDir: join(root, "state"), clock: () => new Date(now),
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ supportsManualCompaction: outcome !== "unsupported", onCompact: () => {
        compactions += 1;
        if (outcome === "unknown") throw new Error("Connection lost");
        if (outcome in operatorRejections) {
          const [status, code] = operatorRejections[outcome as keyof typeof operatorRejections];
          return Response.json({ error: { code, message: "Fictional operator rejection." } }, { status });
        }
        return { status: outcome === "failed" ? "failed" : "skipped", reason: outcome,
          trigger: "manual", operationId: "compact-outcome" };
      }, onTurn: () => { turns += 1; } }),
    });
    try {
      const thread = service.createThread("agent-one");
      service.createWakeSchedule(thread.id, { kind: "once", timezone: "UTC", localAt: "2027-01-02T10:00", compactFirst: true });
      now += 60_000; dispatch(service);
      await waitFor(() => turns === 1 && service.store.getThread(thread.id)?.runState.status === "complete");
      expect(service.wakeSchedule(thread.id)?.lastOutcome).toBe("fired");
      expect(compactions).toBe(outcome === "unsupported" ? 0 : 1);
      const markers = service.thread(thread.id).messages.flatMap((message) => message.parts)
        .filter((part) => part.type === "conversation-marker" && part.kind === "compaction");
      expect(markers).toEqual([expect.objectContaining({ trigger: "manual", ...wakeCompactionOutcomes[outcome] })]);
      dispatch(service); expect(turns).toBe(1);
    } finally { await service.stop(); }
  });

  it("keeps a direct manual unsupported rejection a failure", async () => {
    const root = await temporaryRoot(); roots.push(root);
    const service = await WebService.create({ stateDir: join(root, "state"),
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ supportsManualCompaction: true, onCompact: () =>
        Response.json({ error: { code: "compaction_unsupported", message: "Fictional operator rejection." } }, { status: 501 }) }),
    });
    try {
      await service.refreshAgents();
      const thread = service.createThread("agent-one");
      await expect(service.compactThread(thread.id)).rejects.toMatchObject({ code: "compaction_unsupported" });
      const markers = service.thread(thread.id).messages.flatMap((message) => message.parts)
        .filter((part) => part.type === "conversation-marker" && part.kind === "compaction");
      expect(markers).toEqual([expect.objectContaining({ trigger: "manual", status: "failed", reason: "unsupported" })]);
    } finally { await service.stop(); }
  });

  it("leaves preparation pending across service restart and claims the turn only once", async () => {
    const root = await temporaryRoot(); roots.push(root);
    let now = Date.parse("2027-01-02T09:59:00Z");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let compactions = 0; let turns = 0;
    const options = { stateDir: join(root, "state"), clock: () => new Date(now),
      discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ supportsManualCompaction: true, onCompact: async () => {
        compactions += 1; if (compactions === 1) await gate;
        return { status: "succeeded", trigger: "manual", operationId: `compact-${compactions}` };
      }, onTurn: () => { turns += 1; } }),
    };
    const first = await WebService.create(options);
    const thread = first.createThread("agent-one");
    first.createWakeSchedule(thread.id, { kind: "once", timezone: "UTC", localAt: "2027-01-02T10:00", compactFirst: true });
    now += 60_000; dispatch(first);
    await waitFor(() => compactions === 1);
    await first.stop();
    const second = await WebService.create(options);
    try {
      await waitFor(() => turns === 1 && second.store.getThread(thread.id)?.runState.status === "complete");
      release(); await new Promise((resolve) => setTimeout(resolve, 30));
      dispatch(second); expect(turns).toBe(1); expect(compactions).toBe(2);
    } finally { release(); await second.stop(); }
  });
});


it("defers a compact-first wake across disconnection and never duplicates it on reconnection", async () => {
  const root = await temporaryRoot(); roots.push(root);
  let now = Date.parse("2027-01-02T09:59:00Z");
  let online = true; let compactions = 0; let turns = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const service = await WebService.create({ stateDir: join(root, "state"), clock: () => new Date(now),
    discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => online ? [fakeDiscoveredAgent()] : [],
    fetchImpl: operatorFetch({ supportsManualCompaction: true, onCompact: async () => {
      compactions += 1; if (compactions === 1) await gate;
      return { status: "succeeded", operationId: `disconnected-${compactions}`, trigger: "manual" };
    }, onTurn: () => { turns += 1; } }),
  });
  try {
    const thread = service.createThread("agent-one");
    service.createWakeSchedule(thread.id, { kind: "once", timezone: "UTC", localAt: "2027-01-02T10:00", compactFirst: true });
    now += 60_000; dispatch(service);
    await waitFor(() => compactions === 1);
    online = false; await service.refreshAgents(); release();
    await waitFor(() => service.thread(thread.id).thread.compaction === undefined);
    dispatch(service); expect(turns).toBe(0);
    online = true; await service.refreshAgents();
    await waitFor(() => turns === 1 && service.store.getThread(thread.id)?.runState.status === "complete");
    dispatch(service); expect(turns).toBe(1); expect(compactions).toBe(2);
  } finally { release(); await service.stop(); }
});

it.each(["scheduled", "process-job"] as const)("leaves pending interruption context for explicit input when a %s wake runs first", async (trigger) => {
  const root = await temporaryRoot(); roots.push(root);
  let now = Date.parse("2027-01-02T09:59:00Z"); const delivered: Record<string, unknown>[] = [];
  const service = await WebService.create({ stateDir: join(root, "state"), clock: () => new Date(now),
    discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [fakeDiscoveredAgent()],
    fetchImpl: operatorFetch({ onTurn: (body) => delivered.push(body) }) });
  try {
    const thread = service.createThread("agent-one");
    const old = service.store.beginTurn({ threadId: thread.id, text: "Fictional old request", attachmentIds: [] });
    service.store.markTurnDispatchStarted(old.turnId, "fictional-old-generation");
    service.store.failTurn(old.turnId, { message: "Fictional process loss", code: "agent_connection_lost" });
    service.store.reconcileParentInterruptions("agent-one", "fictional-current-generation");
    if (trigger === "scheduled") {
      service.createWakeSchedule(thread.id, { kind: "once", timezone: "UTC", localAt: "2027-01-02T10:00" });
      now += 60_000; (service as unknown as { dispatchWakes(): void }).dispatchWakes();
    } else {
      const processJob = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
      await service.deliverNotification({ sourceId: "agent-one", triggerKind: "job", threadId: thread.id,
        deliveryKey: processJob.wake.deliveryKey, processJob, wakePrompt: "Inspect the fictional completed worker result" });
    }
    await waitFor(() => delivered.length === 1 && service.store.getThread(thread.id)?.runState.status === "complete");
    expect(delivered[0]!.text).not.toContain("The turn was not replayed");
    expect(pendingParentInterruptions(service.store, "agent-one")).toHaveLength(1);
    await service.startTurn(thread.id, { text: "Fictional explicit next request" });
    await waitFor(() => delivered.length === 2 && service.store.getThread(thread.id)?.runState.status === "complete");
    expect(delivered[1]!.text).toContain("The turn was not replayed");
    expect(delivered[1]!.text).not.toContain("Some messages sent during the previous turn");
    expect(pendingParentInterruptions(service.store, "agent-one")).toHaveLength(0);
  } finally { await service.stop(); }
});
