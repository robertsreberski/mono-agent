import type { AgentCompactionProgress } from "@mono-agent/contracts";
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai";

/** Only explicit visible-size guidance supports a time-to-target projection. */
export type SummaryTarget = { readonly characters: number; readonly guided: boolean };

type Sample = NonNullable<Extract<AgentCompactionProgress, { stage: "summarize" }>["sample"]>;

/** Each dispatch starts cold. Count only visible UTF-16 units, never blocks or drafts.
 * Spread observations over the text target, with a time cap for slow streams.
 * Neither the clock alone nor the provider's reasoning can emit a sample.
 */
export function summarySampler({ characters: targetCharacters, guided }: SummaryTarget, budget: number, publish: (sample: Sample) => void) {
  if (!Number.isSafeInteger(targetCharacters) || targetCharacters < 1 || targetCharacters > 16_000_000 || budget < 1) return;
  let characters = 0, emitted = 0, lastVolume = 0;
  let lastSample = performance.now(), lastDelta = lastSample;
  let anchor = 0, anchorVolume = 0, intervals = 0, rate = 0;
  return (length: number) => {
    if (emitted >= budget || lastVolume >= targetCharacters || !length) return;
    characters = Math.min(16_000_000, characters + length);
    const now = performance.now();
    const elapsed = now - lastSample;
    const stalled = now - lastDelta >= 30_000;
    lastDelta = now;
    // Reserve the final sample to invalidate any estimate at target overrun.
    if (characters < targetCharacters) {
      if (emitted === budget - 1 || elapsed < 4_000) return;
      if (emitted >= 3 && elapsed < 25_000 && characters - lastVolume < targetCharacters / (budget - 3)) return;
    }

    // Exclude initial latency and don't extrapolate across a silent gap.
    const current = elapsed > 0 ? (characters - lastVolume) / elapsed : 0;
    if (!emitted || stalled || current < rate / 4) {
      anchor = now;
      anchorVolume = characters;
      intervals = rate = 0;
    } else {
      rate = intervals ? 0.65 * rate + 0.35 * current : current;
      intervals++;
    }
    const seconds = rate ? (targetCharacters - characters) / rate / 1000 : 0;
    const confident = guided && intervals >= 2 && now - anchor >= 8_000 && characters - anchorVolume >= 256
      && characters >= targetCharacters * 0.05 && seconds >= 5 && seconds <= 900;
    lastSample = now;
    lastVolume = characters;
    emitted++;
    publish({ at: Date.now(), characters, targetCharacters,
      ...(confident ? { remainingSeconds: Math.round(seconds) } : {}) });
  };
}

/** Pinned Pi completeSimple is exactly streamSimple(...).result(). The stream
 * resolves result independently of iteration. Never await the observer, retry
 * on observation failure, or publish a queued delta after settlement/abort.
 */
export async function observeSummary(stream: AssistantMessageEventStream, signal: AbortSignal | undefined, count: (length: number) => void) {
  let active = true;
  const drain = async () => {
    for await (const event of stream) {
      if (!active || signal?.aborted) return;
      if (event.type === "text_delta" && typeof event.delta === "string") count(event.delta.length);
    }
  };
  void drain().catch(() => undefined);
  try { return await stream.result(); }
  finally { active = false; }
}
