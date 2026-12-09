import type { RunRecorder, RunSummary, RuntimeEventLike, RuntimeResultLike } from "./types.js";
import { hasRecordedCost, withRecordedReceipt } from "./recorded-cost.js";

export class NoopRunRecorder implements RunRecorder {
  private readonly runId: string;
  private readonly conversationId: string;
  private readonly isolated: boolean | undefined;
  private readonly startedAt = Date.now();
  private eventCount = 0;
  /**
   * Only the latest priced cost receipt is kept (every receipt is cumulative),
   * plus the latest unpriced one after it, which keeps that price a floor.
   */
  private costEvents: RuntimeEventLike[] = [];
  private terminalPromise: Promise<RunSummary> | undefined;

  constructor(input: { readonly runId: string; readonly conversationId: string; readonly isolated?: boolean }) {
    this.runId = input.runId;
    this.conversationId = input.conversationId;
    this.isolated = input.isolated;
  }

  onEvent(event: RuntimeEventLike): void {
    if (this.terminalPromise !== undefined) return;
    this.eventCount += 1;
    if (event?.type !== "cost_accumulated") return;
    const priced = event.cumulativeUsd === null || (typeof event.cumulativeUsd === "number" && Number.isFinite(event.cumulativeUsd) && event.cumulativeUsd >= 0);
    const latestPriced = this.costEvents[0];
    this.costEvents = priced || latestPriced === undefined ? [event] : [latestPriced, event];
  }

  async start(): Promise<RunSummary> {
    return this.summary("running", undefined, {});
  }

  async prepareFinish(_result: RuntimeResultLike): Promise<void> {}

  async commitFinish(result: RuntimeResultLike): Promise<RunSummary> {
    this.terminalPromise ??= Promise.resolve(
      this.summary(result.cancelled === true ? "cancelled"
        : (typeof result.failureKind === "string" && result.failureKind.trim().length > 0)
          || (typeof result.error === "string" && result.error.trim().length > 0)
          ? "failed" : "succeeded", result.failureKind ?? undefined, result),
    );
    return await this.terminalPromise;
  }

  async finish(result: RuntimeResultLike): Promise<RunSummary> {
    await this.prepareFinish(result);
    return await this.commitFinish(result);
  }

  async fail(error: unknown): Promise<RunSummary> {
    this.terminalPromise ??= Promise.resolve(
      this.summary("failed", error instanceof Error ? error.name : "exception", {}),
    );
    return await this.terminalPromise;
  }

  private summary(status: RunSummary["status"], failureKind: string | undefined, result: RuntimeResultLike): RunSummary {
    // Same terminal rule as the JSONL recorder: the result first, else the
    // run's own latest recorded cost receipt.
    const usage = status === "running" || hasRecordedCost(result) || this.costEvents.length === 0
      ? result.usage : withRecordedReceipt(result.usage, this.costEvents);
    return {
      runId: this.runId,
      conversationId: this.conversationId,
      status,
      ...(failureKind === undefined || failureKind === null || failureKind === "" ? {} : { failureKind }),
      ...(result.cancellationReason === undefined ? {} : { cancellationReason: result.cancellationReason }),
      durationMs: Math.max(0, Date.now() - this.startedAt),
      ...(usage === undefined ? {} : { usage }),
      ...(result.cost === undefined ? {} : { cost: result.cost }),
      ...(result.providerSessionId === undefined ? {} : { providerSessionId: result.providerSessionId }),
      ...(typeof result.isolated === "boolean" ? { isolated: result.isolated } : this.isolated === undefined ? {} : { isolated: this.isolated }),
      eventCount: this.eventCount,
      artifactPaths: [],
      ...(result.runtimeWarnings === undefined ? {} : { runtimeWarnings: result.runtimeWarnings }),
      ...(result.diagnostics === undefined ? {} : { diagnostics: result.diagnostics }),
      ...(result.capabilitiesUsed === undefined ? {} : { capabilitiesUsed: result.capabilitiesUsed }),
    };
  }
}
