/**
 * A role turn's model choice and session, as the host labels a turn of a role
 * with several model choices: `<alias> · fresh session` or `<alias> · same source`.
 * Only that exact shape is read; anything else is an ordinary label.
 */
export interface RoleTurn {
  readonly alias: string;
  /** A fresh session: the first turn, or a source change that carried only the parent's handoff. */
  readonly fresh: boolean;
}
const ROLE_TURN = /^([a-z0-9][a-z0-9-]{0,39}) · (fresh session|same source)$/u;
export function roleTurn(label: string | undefined): RoleTurn | undefined {
  const match = label === undefined ? null : ROLE_TURN.exec(label);
  return match === null ? undefined : { alias: match[1]!, fresh: match[2] === "fresh session" };
}
export const roleTurnText = (turn: RoleTurn) => `${turn.alias} · ${turn.fresh ? "fresh session" : "same source"}`;
export const roleTurnTitle = (turn: RoleTurn) => turn.fresh
  ? `Model choice ${turn.alias}, in a fresh session: it saw only this turn's task and any handoff, not earlier conversation.`
  : `Model choice ${turn.alias}, on the same source as the previous turn: earlier conversation and tool results stayed available to it.`;

/**
 * The parent's opaque source-switch stamp is for the parent alone: never shown.
 * Covers the receipt's leading `switchStamp:` line and a handoff's `from` value in raw arguments.
 */
export function withoutSwitchStamp(text: string): string {
  return text.replace(/^switchStamp: \S+\r?\n?/gmu, "").replace(/switchStamp: [^\s"\\]+(?:\\r)?(?:\\n)?/gu, "").replace(/("from"\s*:\s*)"[^"]*"/gu, "$1\"…\"").replace(/(\\"from\\"\s*:\s*)\\"[^"\\]*\\"/gu, "$1\\\"…\\\"");
}
