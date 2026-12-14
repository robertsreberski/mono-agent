import type { AgentAccess, ThreadSummary } from "./types.js";

/**
 * What the agent itself started in a running turn, from the console's live
 * projection. Observation only, never a grant.
 *
 * The projection is unstored and its `revision` only grows within one console
 * process, while thread snapshots reach this page by many paths (events,
 * bootstrap and detail reads, list pages, a Stop's response) and can arrive
 * out of order. So the newest projection seen per thread and turn is kept
 * here, for the whole page, and every reader resolves through it: the open
 * chat's row and every other chat's status line agree, and a stale snapshot
 * never brings back (or hides) what a newer one already said.
 */
const MAX_TURNS = 128;
const book = new Map<string, AgentAccess>();
const keyOf = (threadId: string, turnId: string) => `${threadId}\u0000${turnId}`;

/** The newer of two projections of the same turn; another turn's never replaces it. */
export function newerAgentAccess(held: AgentAccess | undefined, incoming: AgentAccess | undefined): AgentAccess | undefined {
  if (incoming === undefined) return held;
  if (held === undefined) return incoming;
  if (held.turnId !== incoming.turnId) return held;
  return incoming.revision >= held.revision ? incoming : held;
}

/** Record a snapshot's projection for its running turn. Returns whether it was newer. */
export function noteAgentAccess(thread: ThreadSummary | null | undefined): boolean {
  if (!thread || thread.runState.status !== "running" || thread.agentAccess === undefined) return false;
  const turnId = thread.runState.id;
  if (turnId === undefined || thread.agentAccess.turnId !== turnId) return false;
  const key = keyOf(thread.id, turnId);
  const held = book.get(key);
  const next = newerAgentAccess(held, thread.agentAccess);
  if (next === held) return false;
  book.delete(key);
  book.set(key, next!);
  // Bounded: the oldest noted turns go first. A forgotten turn only loses
  // stale-snapshot protection; it never shows anything by itself.
  while (book.size > MAX_TURNS) book.delete(book.keys().next().value!);
  return true;
}

/** The access to show for this thread now: only for its running turn, newest seen first. */
export function agentAccessFor(thread: ThreadSummary | null | undefined): AgentAccess | undefined {
  if (!thread || thread.runState.status !== "running" || thread.runState.id === undefined) return undefined;
  noteAgentAccess(thread);
  const best = book.get(keyOf(thread.id, thread.runState.id));
  return best !== undefined && (best.browser !== undefined || best.chrome !== undefined || best.browserEnd !== undefined || best.computer !== undefined) ? best : undefined;
}

/** Tests only: forget every noted projection. */
export function forgetAgentAccess(): void { book.clear(); }

/** Compact, browser-neutral text for lists and status. */
export function agentAccessText(access: AgentAccess | undefined): string | undefined {
  if (access === undefined) return undefined;
  const parts = [
    ...(access.chrome ? [access.chrome.state === "starting" ? "starting Chrome" : "using Chrome"] : []),
    ...(access.browser ? [access.browser.state === "starting" ? "starting an isolated browser" : "using an isolated browser"] : []),
    ...(access.computer ? [access.computer.state === "starting" ? "starting desktop control" : "using this computer"] : []),
  ];
  return parts.length === 0 ? undefined : `Agent ${parts.join(" and ")}`;
}
