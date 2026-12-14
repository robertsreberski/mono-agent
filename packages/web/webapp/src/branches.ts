import { threadAwaitingInput } from "./thread-presentation";
import type { ThreadSummary } from "./types";

export type Branch = NonNullable<ThreadSummary["branch"]>;
export type BranchAction =
  | { kind: "create"; anchorMessageId?: string; mode?: "empty" }
  | { kind: "retry"; mode: Branch["mode"] }
  | { kind: "task"; action: "start" | "cancel" };

export const canBranch = (thread: ThreadSummary | null): thread is ThreadSummary =>
  !!thread && !thread.archivedAt && !thread.trigger && !thread.parentThreadId && !thread.branch;

export function branchStatus(thread: ThreadSummary) {
  const branch = thread.branch;
  if (thread.archivedAt) return { tone: "quiet", label: "Archived" };
  if (branch?.state === "pending" || branch?.state === "dispatched") {
    return { tone: "preparing", label: "Preparing context…" };
  }
  if (branch?.state === "failed" || branch?.state === "unknown") return { tone: "error", label: "Failed · Retry" };
  if (threadAwaitingInput(thread)) return { tone: "attention", label: "Needs input" };
  if (thread.runState.status === "running") return { tone: "running", label: "Agent running" };
  switch (branch?.task.state) {
    case "pending": return { tone: "pending", label: "Task queued" };
    case "held": return { tone: "attention", label: branch.task.heldReason === "failed_before_dispatch"
      ? "Needs input · Start" : "Task held · Start" };
    case "expired": return { tone: "attention", label: "Task expired · Start" };
    case "uncertain": return { tone: "attention", label: "Start unconfirmed" };
  }
  if (thread.runState.status === "failed") return { tone: "error", label: "Run failed" };
  return { tone: "quiet", label: "Idle" };
}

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
