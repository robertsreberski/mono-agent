import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createChannelUserCancelReason } from "@mono-agent/contracts";
import { createJsonlRunRecorder } from "@mono-agent/observability";
import type { RunSummary } from "@mono-agent/observability";
import type { RuntimeResult, RuntimeRunOptions } from "@mono-agent/turn/host/types";

import { createConversationHarness } from "../index.js";

const tempDirs: string[] = [];
const model = { sdk: "pi", provider: "faux", model: "fictional", reference: "pi:faux:fictional" } as const;

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixtureDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cancelled-turn-cost-"));
  tempDirs.push(dir);
  await writeFile(join(dir, "IDENTITY.md"), "You are Mono.", "utf8");
  return dir;
}

const provisional = (known: number, input: number) => ({ type: "cost_accumulated", sdk: "pi", model: "faux:fictional", provisional: true,
  cumulativeUsd: null, knownCostUsd: known, tokens: { input, output: 2, cacheReadTokens: 0, cacheCreationTokens: 0 } });

describe("cancelled turn cost receipts", () => {
  it.each(["while the provider still runs", "after the provider settles without usage"])(
    "keeps spend reported before a cancellation in the recorded summary %s",
    async (timing) => {
      const dir = await fixtureDir();
      const controller = new AbortController();
      const forwarded: Array<Record<string, unknown>> = [];
      let releaseProvider!: () => void;
      const providerGate = new Promise<void>((resolve) => { releaseProvider = resolve; });
      let lateEmit: ((event: Record<string, unknown>) => void) | undefined;
      const summaries: Array<Promise<RunSummary>> = [];
      const harness = createConversationHarness({
        identityPath: join(dir, "IDENTITY.md"),
        model,
        recorderFactory: (input) => {
          const recorder = createJsonlRunRecorder({ ...input, artifactDir: join(dir, "artifacts") });
          const finish = recorder.finish.bind(recorder);
          return Object.assign(recorder, { finish: (result: Parameters<typeof finish>[0]) => { const summary = finish(result); summaries.push(summary); return summary; } });
        },
        runtime: {
          async run(_prompt: string, options: RuntimeRunOptions): Promise<RuntimeResult> {
            // Two requests ended and a synchronous child settled before the stop.
            options.onEvent?.(provisional(0.2, 10));
            options.onEvent?.(provisional(0.45, 25));
            lateEmit = options.onEvent;
            controller.abort(createChannelUserCancelReason("Web"));
            if (timing === "while the provider still runs") await providerGate;
            // A cancelled provider may settle without a terminal usage object.
            return { text: null, cancelled: true } as unknown as RuntimeResult;
          },
        },
      });

      const response = harness.run({
        conversationId: "cost:1",
        userMessage: "Synthetic task",
        abortSignal: controller.signal,
        onEvent: (event) => forwarded.push(event as Record<string, unknown>),
      });
      if (timing === "while the provider still runs") {
        await vi.waitFor(() => expect(lateEmit).toBeDefined());
        // A late final receipt after the seal never reopens the cancelled turn.
        lateEmit!({ type: "cost_accumulated", cumulativeUsd: 9, tokens: { input: 99 } });
        // The recorder seals the cancelled turn while the provider is still
        // gated: cancellation never waits for the runtime's final receipt.
        await vi.waitFor(() => expect(summaries.length).toBeGreaterThan(0));
        await expect(summaries[0]).resolves.toMatchObject({ status: "cancelled", usage: { cost_usd: null, known_cost_usd: 0.45 } });
        releaseProvider();
      }
      const settled = await response;

      expect(settled.failure?.kind).toBe("cancelled");
      const summary = settled.metadata.summary as RunSummary;
      expect(summary.status).toBe("cancelled");
      expect(summary.usage).toMatchObject({ cost_usd: null, known_cost_usd: 0.45, input_tokens: 25, output_tokens: 2 });
      const onDisk = JSON.parse(await readFile(summary.artifactPaths[1]!, "utf8")) as RunSummary;
      expect(onDisk.usage).toEqual(summary.usage);
      // The streamed receipts the console persisted say the same thing.
      const receipts = forwarded.filter((event) => event.type === "cost_accumulated");
      expect(receipts.at(-1)).toMatchObject({ cumulativeUsd: null, knownCostUsd: 0.45 });
      expect(receipts.some((event) => event.cumulativeUsd === 9)).toBe(false);
      for (const pending of summaries) await expect(pending).resolves.toMatchObject({ usage: { cost_usd: null, known_cost_usd: 0.45 } });
    },
  );

  it("does not invent spend for a cancelled turn that reported none", async () => {
    const dir = await fixtureDir();
    const controller = new AbortController();
    const harness = createConversationHarness({
      identityPath: join(dir, "IDENTITY.md"),
      model,
      recorderFactory: (input) => createJsonlRunRecorder({ ...input, artifactDir: join(dir, "artifacts") }),
      runtime: {
        async run(): Promise<RuntimeResult> {
          controller.abort(createChannelUserCancelReason("Web"));
          return { text: null, cancelled: true } as unknown as RuntimeResult;
        },
      },
    });
    const settled = await harness.run({ conversationId: "cost:2", userMessage: "Synthetic task", abortSignal: controller.signal });
    expect(settled.failure?.kind).toBe("cancelled");
    expect(settled.metadata.summary).not.toHaveProperty("usage");
  });
});
