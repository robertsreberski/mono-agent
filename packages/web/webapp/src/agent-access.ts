import type { AgentAccess, ThreadSummary } from "./types";

/**
 * What the agent itself started in a running turn, from the console's live
 * projection. Observation only: a stale snapshot (lower revision for the same
 * turn) never replaces a newer one, and nothing shows once the turn stopped.
 */
export function newerAgentAccess(held: AgentAccess | undefined, incoming: AgentAccess | undefined): AgentAccess | undefined {
  if (incoming === undefined) return held;
  if (held === undefined || held.turnId !== incoming.turnId || incoming.revision >= held.revision) return incoming;
  return held;
}

/** The access to show for this thread now: only for its running turn, never from another turn. */
export function agentAccessFor(thread: Pick<ThreadSummary, "runState" | "agentAccess"> | null | undefined, latest?: AgentAccess): AgentAccess | undefined {
  if (!thread || thread.runState.status !== "running") return undefined;
  const turnId = thread.runState.id;
  const own = thread.agentAccess?.turnId === turnId ? thread.agentAccess : undefined;
  const best = newerAgentAccess(latest?.turnId === turnId ? latest : undefined, own);
  return best !== undefined && (best.browser !== undefined || best.computer !== undefined) ? best : undefined;
}

/** Compact, browser-neutral text for lists and status. */
export function agentAccessText(access: AgentAccess | undefined): string | undefined {
  if (access === undefined) return undefined;
  const parts = [
    ...(access.browser ? [access.browser.state === "starting" ? "starting an isolated browser" : "using an isolated browser"] : []),
    ...(access.computer ? [access.computer.state === "starting" ? "starting desktop control" : "using this computer"] : []),
  ];
  return parts.length === 0 ? undefined : `Agent ${parts.join(" and ")}`;
}
