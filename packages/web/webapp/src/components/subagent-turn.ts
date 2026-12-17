import { isSubagentRoleTurn, type SubagentRoleTurn as RoleTurn } from "@mono-agent/contracts/subagent-presentation";

/** Only structured evidence produced at admission. Labels and task text are untrusted. */
export function roleTurn(value: unknown, runner?: unknown): RoleTurn | undefined {
  return isSubagentRoleTurn(value) && value.source === (runner ?? "native") ? value : undefined;
}
export const roleTurnTitle = (turn: RoleTurn) => turn.fresh
  ? `Approved model ${turn.alias} selected for a fresh session. Earlier conversation is not automatically transferred.`
  : `Approved model ${turn.alias} selected; the conversation continues, and earlier tool results may be available to it.`;

/** A route or source tooltip with the role turn's session note: the alias and session stay off the visible card. */
export const withTurnTitle = (title: string, turn: RoleTurn | undefined) => turn === undefined ? title : `${title}. ${roleTurnTitle(turn)}`;
/** The trusted external-runner badge: host-attested selection, even for a queued or cancelled turn that never ran. */
export const ANTIGRAVITY_RUNNER_TITLE = "Selected Antigravity, run through the official agy over ACP, not the built-in runtime";

export { operatorDelegationText as withoutSwitchStamp } from "@mono-agent/contracts/subagent-presentation";
