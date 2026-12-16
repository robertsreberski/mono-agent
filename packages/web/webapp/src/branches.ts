import { INPUT_REQUIRED, threadAwaitingInput } from "./thread-presentation";
import type { ThreadSummary } from "./types";

export type Branch = NonNullable<ThreadSummary["branch"]>;
export type BranchAction =
  | { kind: "create"; anchorMessageId?: string; mode?: "empty"; title?: string }
  | { kind: "retry"; mode: Branch["mode"] }
  | { kind: "task"; action: "start" | "cancel" };

export const canBranch = (thread: ThreadSummary | null): thread is ThreadSummary =>
  !!thread && !thread.archivedAt && !thread.trigger && !thread.parentThreadId && !thread.branch;

export const BRANCH_TITLE_MAX = 80;
/** The server's rule for a trimmed title: at most 80 UTF-16 units, no NUL or lone surrogate. */
export function branchTitleProblem(title: string): string | undefined {
  if (title.length > BRANCH_TITLE_MAX) return `Titles can be up to ${BRANCH_TITLE_MAX} characters`;
  if (title.includes("\0") || /[\ud800-\udfff]/u.test(title)) return "Remove unsupported characters";
  return undefined;
}

export const BRANCH_IDLE = "Idle";

/**
 * One short status per branch, in the same words wherever the branch appears:
 * its row on the timeline, its row in the sidebar and the line inside it.
 * `quiet` rows draw no dot; an idle branch says nothing at all on screen and
 * keeps the word for its accessible name.
 */
export function branchStatus(thread: ThreadSummary) {
  const branch = thread.branch;
  if (thread.archivedAt) return { tone: "quiet", label: "Archived" };
  if (branch?.state === "pending" || branch?.state === "dispatched") {
    return { tone: "preparing", label: "Preparing context" };
  }
  if (branch?.state === "failed" || branch?.state === "unknown") return { tone: "error", label: "Context failed" };
  // The console's one phrase for a pending question, on every kind of row.
  if (threadAwaitingInput(thread)) return { tone: "attention", label: INPUT_REQUIRED };
  if (thread.runState.status === "running") return { tone: "running", label: "Working" };
  switch (branch?.task.state) {
    case "pending": return { tone: "quiet", label: "Queued" };
    case "held":
      if (branch.task.heldReason === "cancelled_before_dispatch") return { tone: "attention", label: "Start cancelled" };
      return { tone: "attention", label: branch.task.heldReason === "failed_before_dispatch"
      ? "Couldn’t start" : "Waiting for you" };
    case "expired": return { tone: "attention", label: "Waiting for you" };
    case "uncertain": return { tone: "attention", label: "Start unconfirmed" };
  }
  if (thread.runState.status === "failed") return { tone: "error", label: "Failed" };
  return { tone: "quiet", label: BRANCH_IDLE };
}

/** How many branches the owner should look at: a failure, a held start or a question. */
export const branchesNeedingAttention = (rows: readonly ThreadSummary[]) =>
  rows.filter(row => { const { tone } = branchStatus(row); return tone === "attention" || tone === "error"; }).length;

export function groupBranches(rows: readonly ThreadSummary[]) {
  const grouped = new Map<string, ThreadSummary[]>();
  for (const row of rows) {
    if (!row.parentThreadId) continue;
    const group = grouped.get(row.parentThreadId) ?? [];
    group.push(row);
    grouped.set(row.parentThreadId, group);
  }
  return grouped;
}

// Keep assistant-ui's id-bound row contexts. Only the presentation order is
// nested: the store, pagination cursor and read watermarks remain flat.
export function treeOrder(rows: ThreadSummary[]) {
  const groups = groupBranches(rows);
  if (!groups.size) return rows;
  const ids = new Set(rows.map(row => row.id));
  return rows.flatMap(row => row.parentThreadId && ids.has(row.parentThreadId) ? [] : [row, ...(groups.get(row.id) ?? [])]);
}
