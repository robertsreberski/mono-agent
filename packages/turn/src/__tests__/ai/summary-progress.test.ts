import { setImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream, createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { parseCompactionProgress, type AgentCompactionProgress } from "@mono-agent/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { generateEngineTurnResponse } from "../../execution/pi/run.js";
import { createCompactionProgressReporter } from "../../execution/pi/compaction/compaction-driver.js";
import { observeSummary } from "../../execution/pi/compaction/summary-progress.js";

vi.mock("@earendil-works/pi-ai/providers/all", async original => {
  const pi = await original<typeof import("@earendil-works/pi-ai/providers/all")>();
  return { ...pi, builtinModels: vi.fn(pi.builtinModels) };
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const model = { provider: "openai-codex", model: "gpt-6.1-sol", reference: "openai-codex:gpt-6.1-sol" };
const messages = Array.from({ length: 60 }, () => ["user", "assistant"].map(role => ({ role, content: "x".repeat(2000) }))).flat();
const summaries = (frames: AgentCompactionProgress[]) => frames.filter(frame => frame.stage === "summarize");

it.each([
  { enabled: false, guided: true }, { enabled: true, guided: true }, { enabled: true, guided: false },
])("observes one native Pi manual request with context1M=$enabled and size guidance=$guided", async ({ enabled, guided }) => {
  vi.useFakeTimers({ toFake: ["performance", "Date"] });
  const collection = builtinModels();
  const faux = fauxProvider({ provider: model.provider, api: guided ? "openai-codex-responses" : "openai-responses",
    models: [{ id: model.model, contextWindow: 500_000, maxTokens: 16_000 }] });
  const stream = createAssistantMessageEventStream();
  const dispatch = vi.fn(() => stream);
  // Replace only the endpoint, not Models' auth, lazy stream, result or observers.
  collection.setProvider({ ...faux.provider, streamSimple: dispatch });
  vi.mocked(builtinModels).mockReturnValueOnce(collection);
  const frames: AgentCompactionProgress[] = [];
  const running = generateEngineTurnResponse("system", { model, piResolvedModel: faux.getModel(),
    context1MModels: { [model.reference]: enabled }, manualCompaction: true, effort: "none", messages,
    compaction: { keepRecentTokens: 4000, summaryMaxTokens: 4000 },
    onEvent(event: { progress?: unknown }) { const frame = parseCompactionProgress(event.progress); if (frame) frames.push(frame); },
  });
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ contextWindow: enabled ? 1_000_000 : 500_000 }),
    expect.anything(), expect.objectContaining({ transport: "sse", maxRetries: 0, timeoutMs: 900_000 }));
  const partial = fauxAssistantMessage("unpublished");
  const delta = "fictional ".repeat(20);
  stream.push({ type: "thinking_delta", delta: "hidden".repeat(200), contentIndex: 0, partial });
  for (let i = 0; i < 30; i++) {
    vi.advanceTimersByTime(5_000);
    stream.push({ type: "text_delta", delta, contentIndex: 1, partial });
    await setImmediate();
  }
  const observed = summaries(frames);
  expect(observed.length).toBeGreaterThan(9);
  expect(observed.every(frame => frame.attempt === 1 && frame.stageStartedAt === observed[0]!.stageStartedAt)).toBe(true);
  expect(observed[1]!.sample?.characters).toBe(delta.length);
  expect(observed[1]!.sample?.remainingSeconds).toBeUndefined();
  const latest = observed.at(-1)!.sample!;
  expect(latest.at - observed[1]!.sample!.at).toBeGreaterThan(120_000);
  if (guided) {
    expect(latest.remainingSeconds).toBeGreaterThan(10);
    expect(JSON.stringify(dispatch.mock.calls[0])).toContain(`Visible summary target: at most ${latest.targetCharacters} UTF-16`);
  } else {
    expect(JSON.stringify(dispatch.mock.calls[0])).not.toContain("Visible summary target:");
    expect(latest.characters).toBeGreaterThan(5000);
    expect(observed.every(frame => frame.sample?.remainingSeconds === undefined)).toBe(true);
  }
  expect(JSON.stringify(frames)).not.toMatch(/unpublished|fictional|hidden/u);
  const result = fauxAssistantMessage(delta.repeat(30));
  result.usage = { ...result.usage, input: 1800, output: 1500, totalTokens: 3300 };
  stream.push({ type: "done", message: result, reason: "stop" });
  stream.end(result);
  expect((await running).manualCompaction).toMatchObject({ status: "succeeded", accounting: { requests: [{ output: 1500 }] } });
  expect(dispatch).toHaveBeenCalledOnce();
  expect(frames.slice(-2).map(frame => frame.stage)).toEqual(["validate", "save"]);
});

it.each(["injected", "decorated"])("keeps %s completeSimple authoritative, even with both methods", async seam => {
  const faux = fauxProvider({ provider: model.provider, models: [{ id: model.model, contextWindow: 500_000 }] });
  const collection = createModels();
  collection.setProvider(faux.provider);
  const complete = vi.spyOn(collection, "completeSimple").mockResolvedValue(fauxAssistantMessage("Synthetic response."));
  const stream = vi.spyOn(collection, "streamSimple");
  const result = await generateEngineTurnResponse("system", { model, piResolvedModel: faux.getModel(), messages,
    ...(seam === "injected" ? { piResolvedModels: collection } : { piModelsDecorator: () => collection }),
    context1MModels: { [model.reference]: true }, manualCompaction: true, compaction: { keepRecentTokens: 4000 } });
  expect(result.manualCompaction).toMatchObject({ status: "succeeded" });
  expect(complete).toHaveBeenCalledOnce();
  expect(stream).not.toHaveBeenCalled();
});

it("coalesces rapid deltas, expires stalled rates, resets retries and reserves the final stages", () => {
  vi.useFakeTimers({ toFake: ["performance", "Date"] });
  const frames: AgentCompactionProgress[] = [];
  const report = createCompactionProgressReporter(event => {
    frames.push((event as { progress: AgentCompactionProgress }).progress);
    return new Promise(() => {});
  }, "abcdef01-2345-4678-89ab-cdef01234567", "proactive");
  report("prepare");
  for (const part of ["history", "history", "prefix"] as const) {
    const count = report("summarize", part, { characters: 10_000, guided: true })!;
    const latest = () => summaries(frames).at(-1)!;
    expect(latest().sample).toBeUndefined();
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 199; j++) count(1);
      vi.advanceTimersByTime(4_000); count(1);
    }
    expect(latest().sample?.remainingSeconds).toBe(188);
    vi.advanceTimersByTime(40_000); count(100);
    expect(latest().sample?.remainingSeconds).toBeUndefined();
    for (let i = 0; i < 100; i++) { vi.advanceTimersByTime(25_000); count(1); }
    count(10_000);
    expect(latest().sample?.characters).toBeGreaterThan(10_000);
    expect(latest().sample?.remainingSeconds).toBeUndefined();
    report("validate");
  }
  report("save");
  expect(frames.length).toBeLessThanOrEqual(64);
  expect(frames.map(frame => frame.sequence)).toEqual(frames.map((_, i) => i + 1));
  expect(summaries(frames).filter(frame => !frame.sample).map(frame => frame.attempt)).toEqual([1, 2, 1]);
  expect(frames.slice(-2).map(frame => frame.stage)).toEqual(["validate", "save"]);
});

it.each(["aborted", "error"] as const)("keeps the original %s result and ignores late or broken observations", async reason => {
  const stream = createAssistantMessageEventStream();
  const controller = new AbortController();
  const count = vi.fn(() => { throw new Error("observer failed"); });
  const result = observeSummary(stream, controller.signal, count);
  const partial = fauxAssistantMessage("incomplete", { stopReason: reason });
  if (reason === "aborted") controller.abort();
  stream.push({ type: "text_delta", delta: "x", contentIndex: 0, partial });
  await setImmediate();
  stream.push({ type: "error", reason, error: partial });
  stream.end(partial);
  expect(await result).toBe(partial);
  expect(count).toHaveBeenCalledTimes(reason === "aborted" ? 0 : 1);
});
