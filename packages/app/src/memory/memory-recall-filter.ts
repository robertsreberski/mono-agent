import type { MemoryLoadOptions } from "@mono-agent/contracts";
import { POSSIBLY_RELEVANT_MAX_LINES, type LlmComplete } from "@mono-agent/memory/bujo";

export const RECALL_FILTER_CANDIDATE_LIMIT = 12;
const WARNING_INTERVAL_MS = 60_000;
const MAX_JSON_PREFIX_CHARS = 2048;
const INSTRUCTIONS = `You select background memories for an assistant. The assistant is about to answer 'message' and already sees the conversation. Pick ONLY candidate lines that add knowledge needed for the answer or action, at most 3. Same topic is not enough. Picking none is normal. Skip lines contradicted by newer lines. Output ONLY JSON: {"pick":[line numbers starting at 1, or empty]}.`;

export interface MemoryRecallFilterOptions {
  readonly llm: LlmComplete;
  readonly timeoutMs: number;
}

type Candidate = { readonly id: string; readonly text: string; readonly createdAt?: string };
type FilterInput = NonNullable<MemoryLoadOptions["recallFilter"]>;
type FilterWarning = Extract<Parameters<NonNullable<MemoryLoadOptions["onWarning"]>>[0], `memory_recall_filter_${string}`>;
type Selection = ReadonlySet<string> | undefined;

interface FilterTurn {
  readonly conversationId: string;
  readonly controller: AbortController;
  readonly selection: Promise<Selection>;
}

/** A filter selection lives with the logical turn, not with a provider attempt or the explicit recall endpoint. */
export class MemoryRecallFilter {
  private readonly turns = new Map<string, FilterTurn>();
  private readonly lastWarning = new Map<FilterWarning, number>();

  constructor(private readonly filter: MemoryRecallFilterOptions) {}

  async select(conversationId: string, turnId: string, query: string, date: string,
    candidates: readonly Candidate[], options: MemoryLoadOptions): Promise<Selection> {
    const input = options.recallFilter;
    input?.abortSignal.throwIfAborted();
    let turn = this.turns.get(turnId);
    if (turn === undefined) {
      const controller = new AbortController();
      const signal = input === undefined ? controller.signal : AbortSignal.any([controller.signal, input.abortSignal]);
      turn = { conversationId, controller, selection: this.complete(query, date, candidates, signal, input, options.onWarning) };
      this.turns.set(turnId, turn);
    }
    const selection = await turn.selection;
    input?.abortSignal.throwIfAborted();
    return selection;
  }

  release(turnId: string): void {
    this.turns.get(turnId)?.controller.abort();
    this.turns.delete(turnId);
  }

  reset(conversationId?: string): void {
    for (const [turnId, turn] of this.turns) {
      if (conversationId === undefined || turn.conversationId === conversationId) this.release(turnId);
    }
  }

  private async complete(query: string, date: string, candidates: readonly Candidate[], signal: AbortSignal,
    input: FilterInput | undefined, onWarning: MemoryLoadOptions["onWarning"]): Promise<Selection> {
    const warn = (code: FilterWarning): undefined => {
      const now = performance.now();
      if (onWarning !== undefined && now - (this.lastWarning.get(code) ?? -Infinity) >= WARNING_INTERVAL_MS) {
        this.lastWarning.set(code, now);
        try { onWarning(code); } catch { /* Diagnostics cannot replace the selection. */ }
      }
      return undefined;
    };
    const prompt = `${INSTRUCTIONS}\n\n${JSON.stringify({
      date,
      ...(input?.previousUser === undefined ? {} : { previous_user: input.previousUser.slice(-300) }),
      ...(input?.previousAssistant === undefined ? {} : { previous_assistant: input.previousAssistant.slice(0, 500) }),
      message: (input?.message ?? query).slice(0, 1000),
      lines: candidates.map((record, index) => {
        const day = /^\d{4}-\d{2}-\d{2}/u.exec(record.createdAt ?? "")?.[0];
        return `${index + 1}. ${day === undefined ? "" : `(${day}) `}${record.text.slice(0, 260)}`;
      }),
    })}`;
    const controller = new AbortController();
    const deadline = performance.now() + this.filter.timeoutMs;
    const stop = Symbol();
    let timedOut = false;
    let stopWaiting: (value: typeof stop) => void = () => {};
    const stopped = new Promise<typeof stop>((resolve) => { stopWaiting = resolve; });
    const cancel = (): void => {
      stopWaiting(stop);
      controller.abort();
    };
    signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => { timedOut = true; cancel(); }, this.filter.timeoutMs);
    try {
      if (signal.aborted) return undefined;
      // Abort releases the caller even when the provider never settles. The
      // race also observes late provider rejections without publishing them.
      const answer = await Promise.race([stopped,
        this.filter.llm.complete(prompt, { label: "recall:filter", abortSignal: controller.signal })]);
      if (signal.aborted) return undefined;
      if (timedOut || performance.now() >= deadline) return warn("memory_recall_filter_timeout");
      const pick = answer === stop ? undefined : parsePick(answer, candidates.length);
      return pick === undefined ? warn("memory_recall_filter_invalid_answer")
        : new Set(pick.map((index) => candidates[index - 1]!.id));
    } catch {
      if (signal.aborted) return undefined;
      return warn(timedOut || performance.now() >= deadline ? "memory_recall_filter_timeout" : "memory_recall_filter_failed");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
  }
}

function parsePick(answer: string, count: number): readonly number[] | undefined {
  const prefix = answer.slice(0, MAX_JSON_PREFIX_CHARS);
  const first = prefix.indexOf("{");
  if (first < 0) return undefined;
  // Match exactly one key (including no repeated `pick` keys), then let JSON
  // parse its bounded array. The first object must be valid; suffix text is ignored.
  const object = /^\{[ \r\n\t]*"pick"[ \r\n\t]*:[ \r\n\t]*\[[^\][{}]*\][ \r\n\t]*\}/u.exec(prefix.slice(first))?.[0];
  if (object === undefined) return undefined;
  try {
    const { pick } = JSON.parse(object) as { pick: unknown[] };
    return pick.length <= POSSIBLY_RELEVANT_MAX_LINES && pick.every((index): index is number =>
      typeof index === "number" && Number.isInteger(index) && index >= 1 && index <= count)
      && new Set(pick).size === pick.length ? pick : undefined;
  } catch { return undefined; }
}
