import { isSubagentRoleTurn, type SubagentRoleTurn as RoleTurn } from "@mono-agent/contracts/subagent-presentation";

/** Only structured evidence produced at admission. Labels and task text are untrusted. */
export function roleTurn(value: unknown, runner?: unknown): RoleTurn | undefined {
  return isSubagentRoleTurn(value) && value.source === (runner ?? "native") ? value : undefined;
}
export const roleTurnText = (turn: RoleTurn) => `${turn.alias} · ${turn.fresh ? "fresh session" : "same source"}`;
export const roleTurnTitle = (turn: RoleTurn) => turn.fresh
  ? `Model choice ${turn.alias} selected for a fresh session. Earlier conversation is not automatically transferred.`
  : `Model choice ${turn.alias} selected on the same source. Earlier conversation and tool results may be available.`;

export { operatorDelegationText as withoutSwitchStamp } from "@mono-agent/contracts/subagent-presentation";
