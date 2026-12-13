import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { startTuiAdapter } from "@mono-agent/channel-operator";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { expect, it, vi } from "vitest";
import { OperatorClient } from "../operator-client.js";
import { WebService } from "../service.js";
import { WebStore } from "../store.js";
import { fakeDiscoveredAgent } from "./helpers.js";

it("keeps a silent operator compaction alive and records its success past the parser deadline", async () => {
  const root = await mkdtemp(join(process.cwd(), ".compaction-roundtrip-"));
  const store = await WebStore.open({ stateDir: join(root, "state") });
  let observed: AbortSignal | undefined;
  const operator = await startTuiAdapter({ responder: {
    respond: async () => ({ text: "unused" }),
    compactConversation: async (_id, _options, signal) => {
      observed = signal;
      await new Promise(resolve => setTimeout(resolve, 1500));
      expect(signal?.aborted).toBe(false);
      return { status: "succeeded", trigger: "manual", operationId: "fictional-long-summary" };
    },
  } });
  const previous = getGlobalDispatcher();
  const agent = new Agent();
  setGlobalDispatcher(agent.compose(dispatch => (options, handler) => dispatch({
    ...options, headersTimeout: options.headersTimeout === 0 ? 0 : 100,
  }, handler)));
  try {
    store.replaceAgents([{
      sourceId: "fictional", label: "Fictional agent", status: "online", health: "running",
      supportsAttachments: false, models: [], efforts: [], modelOptions: {},
      runSettings: { config: {}, override: null, effective: { modelSource: "config", effortSource: "config" } },
      updatedAt: "2026-01-15T10:00:00Z",
    }]);
    const thread = store.createThread("fictional");
    const client = new OperatorClient({ baseUrl: operator.baseUrl });
    const result = await client.compactConversation(`web:${thread.id}`);
    store.recordManualCompaction(thread.id, result);
    expect(observed?.aborted).toBe(false);
    expect(store.getThreadDetail(thread.id)?.messages[0]?.parts[0]).toMatchObject({
      type: "conversation-marker", kind: "compaction", status: "succeeded", operationId: "fictional-long-summary",
    });
  } finally {
    setGlobalDispatcher(previous);
    await agent.close();
    await operator.stop();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["absent", "rejected"] as const)(
  "runs a compact-first wake once after a skipped marker when the real operator's agent %s manual compaction", async (mode) => {
    const root = await mkdtemp(join(process.cwd(), ".compaction-wake-roundtrip-"));
    let turns = 0, compactions = 0;
    const operator = await startTuiAdapter({ port: 0, responder: {
      respond: async () => { turns += 1; return { text: "Fictional wake reply" }; },
      // An older agent advertised compaction, then refused it at admission.
      ...(mode === "absent" ? {} : { compactConversation: async () => {
        compactions += 1;
        throw Object.assign(new Error("Manual compaction needs a durable session."), { failureKind: "compaction_unsupported" });
      } }),
    } });
    let now = Date.parse("2027-01-02T09:59:00Z");
    const service = await WebService.create({ stateDir: join(root, "state"), clock: () => new Date(now),
      discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [fakeDiscoveredAgent({ baseUrl: operator.baseUrl })] });
    try {
      await service.refreshAgents();
      const thread = service.createThread("agent-one");
      service.createWakeSchedule(thread.id, { kind: "once", timezone: "UTC", localAt: "2027-01-02T10:00", compactFirst: true });
      now += 60_000;
      (service as unknown as { dispatchWakes: () => void }).dispatchWakes();
      await vi.waitFor(() => {
        expect(turns).toBe(1);
        expect(service.store.getThread(thread.id)?.runState.status).toBe("complete");
      }, { timeout: 5000 });
      expect(service.wakeSchedule(thread.id)?.lastOutcome).toBe("fired");
      expect(compactions).toBe(mode === "absent" ? 0 : 1);
      const markers = service.thread(thread.id).messages.flatMap((message) => message.parts)
        .filter((part) => part.type === "conversation-marker" && part.kind === "compaction");
      expect(markers).toEqual([expect.objectContaining({ trigger: "manual", status: "skipped", reason: "unsupported" })]);
      (service as unknown as { dispatchWakes: () => void }).dispatchWakes();
      expect(turns).toBe(1);
    } finally {
      await service.stop();
      await operator.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
