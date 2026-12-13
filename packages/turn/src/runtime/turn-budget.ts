import type { RuntimeTurnBudget } from "../contracts/runtime.js";

// Sparse, truthful budget refresh for delegated Pi-native turns.
//
// A child sees its limits once, at the start of its turn. On a long run that
// snapshot goes stale, so the host keeps one short as-of fact for the first
// tool result placed after a threshold crossing: half, a quarter and a tenth
// of the run's own clock or turn allowance left, plus the response that will
// be the last turn. The fact is projected into this run's later provider
// requests only (see the run driver's `toolResultRequestNote`): the journal,
// runtime events, UI and the parent keep the canonical tool output. Notes
// state only current, already-enforced limits — never instructions.

/** Remaining-fraction thresholds at which one note is due. */
const STAGES = [0.5, 0.25, 0.1] as const;
/** Stage reserved for "the next response is the last turn". */
const LAST_TURN_STAGE = STAGES.length + 1;

/** Tools whose result ends or parks the turn; a note there is never read. */
const TERMINAL_TOOLS = new Set(["AskParent", "FinishSilently", "StructuredOutput"]);

/** Largest |epoch ms| a JavaScript Date can represent. */
const MAX_DATE_MS = 8.64e15;

/** A finite epoch millisecond that `Date#toISOString` can format. */
export function isBudgetTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS;
}

/** Compact, model-readable duration (floors to whole seconds; never negative). */
export function formatBudgetDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1_000));
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function stageOf(fraction: number): number {
  return STAGES.filter((threshold) => fraction <= threshold).length;
}

/**
 * Track one run's budget and return a note only when a new threshold is
 * crossed. `completedTurns` is the runtime's own per-run counter, so earlier
 * runs, siblings and the parent never count toward it.
 * @returns A note producer, or undefined when the run carries no budget.
 */
export function createBudgetNotes(budget: Readonly<RuntimeTurnBudget> | undefined, { maxTurns, startedAt }: {
  maxTurns: unknown;
  startedAt: number;
}): ((now: number, completedTurns: number) => string | null) | undefined {
  if (!budget) return undefined;
  const deadlineAt = isBudgetTime(budget.deadlineAt) && isBudgetTime(startedAt) ? budget.deadlineAt : undefined;
  const totalMs = deadlineAt === undefined ? 0 : deadlineAt - startedAt;
  const turns = Number.isSafeInteger(Number(maxTurns)) && Number(maxTurns) > 0 ? Number(maxTurns) : undefined;
  let timeStage = 0;
  let turnStage = 0;
  return (now, completedTurns) => {
    const remainingMs = deadlineAt === undefined ? undefined : deadlineAt - now;
    const nextTime = totalMs > 0 && remainingMs !== undefined ? stageOf(remainingMs / totalMs) : 0;
    // These results belong to turn `current`; `left` responses can still read them.
    const current = completedTurns + 1;
    const left = turns === undefined ? undefined : turns - current;
    // The final turn's results are never read: the run stops after its tools.
    if (left !== undefined && left < 1) return null;
    const nextTurn = left === undefined ? 0 : left === 1 ? LAST_TURN_STAGE : stageOf(left / turns!);
    if (nextTime <= timeStage && nextTurn <= turnStage) return null;
    if (!isBudgetTime(now)) return null;
    timeStage = Math.max(timeStage, nextTime);
    turnStage = Math.max(turnStage, nextTurn);
    const facts: string[] = [];
    if (remainingMs !== undefined) {
      facts.push(`${formatBudgetDuration(remainingMs)} of turn time left (deadline ${new Date(deadlineAt!).toISOString()})`);
    }
    if (turns !== undefined && left !== undefined) {
      facts.push(left === 1
        ? `${current} of ${turns} turns used; the next response is the last turn, and tools called in it run without their results returning`
        : `${current} of ${turns} turns used, ${left} left`);
    }
    return `[Host budget note as of ${new Date(now).toISOString()}: ${facts.join("; ")}.]`;
  };
}

/**
 * One concise start-of-turn snapshot for hosts without their own turn
 * envelope (the runtime's default subagent runner). Facts only.
 * @returns The snapshot, or undefined when the budget has nothing valid to state.
 */
export function formatBudgetSnapshot(budget: Readonly<RuntimeTurnBudget> | undefined, { maxTurns, now }: {
  maxTurns: unknown;
  now: number;
}): string | undefined {
  if (!budget || !isBudgetTime(now)) return undefined;
  const facts: string[] = [];
  if (isBudgetTime(budget.deadlineAt)) {
    facts.push(`${formatBudgetDuration(budget.deadlineAt - now)} of turn time left (deadline ${new Date(budget.deadlineAt).toISOString()}, set by the ${budget.limitedBy === "job_runtime" ? "job's remaining runtime" : "turn timeout"})`);
  }
  if (isBudgetTime(budget.jobDeadlineAt)) facts.push(`job deadline ${new Date(budget.jobDeadlineAt).toISOString()}`);
  const turns = Number(maxTurns);
  if (Number.isSafeInteger(turns) && turns > 0) {
    facts.push(`at most ${turns} model ${turns === 1 ? "response" : "responses"}; tools called in the last one run without their results returning`);
  }
  if (budget.phase === "wrap_up") facts.push("this is the max-turns wrap-up continuation");
  return facts.length === 0 ? undefined : `[Host budget as of ${new Date(now).toISOString()}: ${facts.join("; ")}.]`;
}

/** Whether a note may ride on this tool's result. */
export function acceptsBudgetNote(toolName: unknown, content: unknown): content is readonly unknown[] {
  return Array.isArray(content) && !TERMINAL_TOOLS.has(String(toolName));
}
