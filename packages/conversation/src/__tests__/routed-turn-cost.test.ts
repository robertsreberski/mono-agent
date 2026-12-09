// A routed turn's cost across attempts, end to end: the provider fallback
// router over a deterministic fake backend, the conversation harness with its
// JSONL run recorder, and the responder's usage_update stream. Every figure and
// model name is fictional.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createChannelUserCancelReason, type AgentStreamEvent } from "@mono-agent/contracts";
import { createJsonlRunRecorder } from "@mono-agent/observability";
import type { RunSummary } from "@mono-agent/observability";
import { createRouterRuntime } from "@mono-agent/turn";
import type { RuntimeResult, RuntimeRunOptions } from "@mono-agent/turn/host/types";

import { createConversationHarness, createConversationResponder } from "../index.js";

const tempDirs: string[] = [];
const PRIMARY = { provider: "faux", model: "fictional-primary", reference: "faux:fictional-primary" };
const BACKUP = { provider: "faux", model: "fictional-backup", reference: "faux:fictional-backup" };
const THIRD = { provider: "faux", model: "fictional-third", reference: "faux:fictional-third" };
const CONFIGURED = { sdk: "pi", ...PRIMARY, reference: `pi:${PRIMARY.reference}` } as const;

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixtureDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "routed-turn-cost-"));
  tempDirs.push(dir);
  await writeFile(join(dir, "IDENTITY.md"), "You are Mono.", "utf8");
  return dir;
}

const tokens = { input: 10, output: 2, cacheReadTokens: 0, cacheCreationTokens: 0 };
const provisional = (model: string, known: number) => ({ type: "cost_accumulated", sdk: "pi", model, provisional: true, cumulativeUsd: null, knownCostUsd: known, tokens });
const receipt = (model: string, cost: number) => ({ type: "cost_accumulated", sdk: "pi", model, cumulativeUsd: cost, tokens });
const usage = (cost: number | null, known?: number) => ({ input_tokens: 10, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0,
  cache_creation_tokens: 0, cost_usd: cost, ...(known === undefined ? {} : { known_cost_usd: known }) });

type Attempt = (options: RuntimeRunOptions) => Promise<Record<string, unknown>>;

/** The router over one scripted fake runtime per attempt. */
function routedRuntime(attempts: Attempt[], chain = [PRIMARY, BACKUP]) {
  let index = 0;
  const runtime = {
    configureTools() {},
    run: async (_prompt: string, options: RuntimeRunOptions) => attempts[index++]!(options),
  };
  return createRouterRuntime({ chain, retry: { backoffMs: 0 }, resolveAttempt: () => ({ runtime: runtime as never }) });
}

/** Attempt 1 spends $0.30 and fails with a retryable provider error. */
const failedPrimary: Attempt = async (options) => {
  options.onEvent?.(provisional(PRIMARY.reference, 0.3));
  options.onEvent?.(receipt(PRIMARY.reference, 0.3));
  return { text: null, error: "Connection error.", failureKind: "provider_unavailable", cancelled: false, model: PRIMARY.reference, events: [], usage: usage(0.3) };
};

describe("routed turn cost receipts", () => {
  it("agrees on $0.30 failed + $0.70 succeeded = $1.00 in the result, the stream and the recorded summary", async () => {
    const dir = await fixtureDir();
    const harness = createConversationHarness({
      identityPath: join(dir, "IDENTITY.md"),
      model: CONFIGURED,
      recorderFactory: (input) => createJsonlRunRecorder({ ...input, artifactDir: join(dir, "artifacts") }),
      runtime: routedRuntime([failedPrimary, async (options) => {
        options.onEvent?.(provisional(BACKUP.reference, 0.4));
        options.onEvent?.(receipt(BACKUP.reference, 0.7));
        return { text: "done", error: null, failureKind: null, cancelled: false, model: BACKUP.reference, events: [], usage: usage(0.7) };
      }]) as never,
    });
    const streamed: AgentStreamEvent[] = [];
    let summary: RunSummary | undefined;
    const responder = createConversationResponder({ harness: {
      run: async (request) => {
        const response = await harness.run(request);
        summary = response.metadata.summary as RunSummary;
        return response;
      },
    } });
    await responder.respond({ conversationId: "routed:1", text: "Synthetic task", abortSignal: new AbortController().signal },
      { append: async () => {}, event: async (event) => { streamed.push(event); } });

    const updates = streamed.filter((event) => event.type === "usage_update");
    // Attempt 2's "so far" receipt already carries attempt 1's spend.
    expect(updates.map((event) => [event.model, event.cumulativeUsd, event.knownCostUsd])).toEqual([
      [PRIMARY.reference, null, 0.3],
      [PRIMARY.reference, 0.3, undefined],
      [BACKUP.reference, null, 0.7],
      [BACKUP.reference, 1, undefined],
      [BACKUP.reference, 1, undefined],
    ]);
    expect(summary?.usage).toMatchObject({ cost_usd: 1, input_tokens: 20 });
    const onDisk = JSON.parse(await readFile(summary!.artifactPaths[1]!, "utf8")) as RunSummary;
    expect(onDisk.usage).toEqual(summary!.usage);
  });

  it("keeps attempt 1's spend in a cancelled attempt 2's recorded summary", async () => {
    const dir = await fixtureDir();
    const controller = new AbortController();
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => { releaseProvider = resolve; });
    const summaries: Array<Promise<RunSummary>> = [];
    const forwarded: Array<Record<string, unknown>> = [];
    const harness = createConversationHarness({
      identityPath: join(dir, "IDENTITY.md"),
      model: CONFIGURED,
      recorderFactory: (input) => {
        const recorder = createJsonlRunRecorder({ ...input, artifactDir: join(dir, "artifacts") });
        const finish = recorder.finish.bind(recorder);
        return Object.assign(recorder, { finish: (result: Parameters<typeof finish>[0]) => { const sealed = finish(result); summaries.push(sealed); return sealed; } });
      },
      runtime: routedRuntime([failedPrimary, async (options) => {
        options.onEvent?.(provisional(BACKUP.reference, 0.2));
        controller.abort(createChannelUserCancelReason("Web"));
        await providerGate;
        return { text: null, cancelled: true, model: BACKUP.reference, events: [] } as unknown as RuntimeResult;
      }]) as never,
    });
    const response = harness.run({
      conversationId: "routed:2",
      userMessage: "Synthetic task",
      abortSignal: controller.signal,
      onEvent: (event) => forwarded.push(event as Record<string, unknown>),
    });
    // The cancellation seals the summary while attempt 2 is still running: its
    // latest receipt is the only evidence, and it carries attempt 1's spend.
    await vi.waitFor(() => expect(summaries.length).toBeGreaterThan(0));
    await expect(summaries[0]).resolves.toMatchObject({ status: "cancelled", usage: { cost_usd: null, known_cost_usd: 0.5 } });
    releaseProvider();
    const settled = await response;
    expect(settled.failure?.kind).toBe("cancelled");
    const receipts = forwarded.filter((event) => event.type === "cost_accumulated");
    expect(receipts.at(-1)).toMatchObject({ provisional: true, cumulativeUsd: null, knownCostUsd: 0.5 });
  });

  it("keeps a thrown attempt's streamed spend as unknown in the result, the stream and the recorded summary", async () => {
    const dir = await fixtureDir();
    const forwarded: Array<Record<string, unknown>> = [];
    const harness = createConversationHarness({
      identityPath: join(dir, "IDENTITY.md"),
      model: CONFIGURED,
      recorderFactory: (input) => createJsonlRunRecorder({ ...input, artifactDir: join(dir, "artifacts") }),
      runtime: routedRuntime([failedPrimary, async (options) => {
        options.onEvent?.(provisional(BACKUP.reference, 0.2));
        throw new Error("Connection error.");
      }, async (options) => {
        options.onEvent?.(receipt(THIRD.reference, 0.7));
        return { text: "done", error: null, failureKind: null, cancelled: false, model: THIRD.reference, events: [], usage: usage(0.7) };
      }], [PRIMARY, BACKUP, THIRD]) as never,
    });
    const settled = await harness.run({ conversationId: "routed:3", userMessage: "Synthetic task", abortSignal: new AbortController().signal,
      onEvent: (event) => forwarded.push(event as Record<string, unknown>) });
    const summary = settled.metadata.summary as RunSummary;
    expect(summary.usage).toMatchObject({ cost_usd: null });
    expect((summary.usage as { known_cost_usd?: number }).known_cost_usd).toBeCloseTo(1.2, 12);
    const last = forwarded.filter((event) => event.type === "cost_accumulated").at(-1)!;
    expect(last.cumulativeUsd).toBeNull();
    expect(last.knownCostUsd).toBeCloseTo(1.2, 12);
  });

  it("keeps a cancelled attempt's streamed spend as unknown when the summary is sealed after it returns", async () => {
    const dir = await fixtureDir();
    const controller = new AbortController();
    const harness = createConversationHarness({
      identityPath: join(dir, "IDENTITY.md"),
      model: CONFIGURED,
      recorderFactory: (input) => createJsonlRunRecorder({ ...input, artifactDir: join(dir, "artifacts") }),
      runtime: routedRuntime([failedPrimary, async (options) => {
        options.onEvent?.(provisional(BACKUP.reference, 0.2));
        // The provider stops on its own and settles without a usage object, so
        // the summary is sealed from the returned result, after attempt 2.
        return { text: null, cancelled: true, model: BACKUP.reference, events: [] } as unknown as RuntimeResult;
      }]) as never,
    });
    const settled = await harness.run({ conversationId: "routed:4", userMessage: "Synthetic task", abortSignal: controller.signal });
    expect(controller.signal.aborted).toBe(false);
    const summary = settled.metadata.summary as RunSummary;
    expect(summary).toMatchObject({ status: "cancelled", usage: { cost_usd: null, known_cost_usd: 0.5 } });
    const onDisk = JSON.parse(await readFile(summary.artifactPaths[1]!, "utf8")) as RunSummary;
    expect(onDisk.usage).toMatchObject({ cost_usd: null, known_cost_usd: 0.5 });
  });
});
