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
 * The parent's opaque source-switch stamp is for the parent alone: never shown. The host writes it in exactly three
 * places, and only those are touched, whole, cut off by truncation, or JSON-encoded once or twice:
 * - the receipt's leading `switchStamp: <hex>` line;
 * - a `"switchStamp": "<hex>"` member of host metadata;
 * - the `"from": "<hex>"` member of an AgentManage `handoff` object.
 * The stamp is 64 lowercase hex digits; a shorter run counts only where truncation ends the text. Anything else,
 * including other `from` values, other hex and prose that mentions the word, stays as written.
 */
const HEX = String.raw`(?:[a-f0-9]{64}|[a-f0-9]{0,63}(?=…|$))`;
/** One JSON quote at any escape level: `"`, `\"`, `\\\"`. */
const Q = String.raw`(?:\\*")`;
const LINE_END = String.raw`(?:\r?\n|(?:\\+r)?\\+n)?`;
const RECEIPT = new RegExp(String.raw`(^|\n|")switchStamp: ${HEX}${LINE_END}`, "gu");
const MEMBER = new RegExp(String.raw`(${Q}switchStamp${Q}\s*:\s*${Q})${HEX}`, "gu");
const HANDOFF = new RegExp(String.raw`${Q}handoff${Q}\s*:\s*\{`, "gu");
const FROM = new RegExp(String.raw`(${Q}from${Q}\s*:\s*${Q})${HEX}`, "gu");
const HIDDEN = "…";

/**
 * The end of the object opening at `start` (just past its `{`), or the end of the text when truncation cut it off.
 * `level` is how many backslashes its own quotes carry (0 in raw JSON, 1 once encoded in a string, …), so braces inside
 * its strings never end it early.
 */
function objectEnd(text: string, start: number, level: number): number {
  let depth = 1, quoted = false;
  for (let i = start; i < text.length; i++) {
    let run = 0;
    while (text[i] === "\\") { run++; i++; }
    const char = text[i];
    if (char === undefined) break;
    if (char === "\"") { if (level === 0 ? run % 2 === 0 : run === level) quoted = !quoted; continue; }
    if (run > 0 && level === 0) continue;
    if (!quoted && char === "{") depth++;
    else if (!quoted && char === "}" && --depth === 0) return i;
  }
  return text.length;
}

export function withoutSwitchStamp(text: string): string {
  let out = text.replace(RECEIPT, "$1").replace(MEMBER, `$1${HIDDEN}`);
  for (const match of [...out.matchAll(HANDOFF)].reverse()) {
    const start = match.index + match[0].length;
    const end = objectEnd(out, start, match[0].indexOf("\""));
    out = out.slice(0, start) + out.slice(start, end).replace(FROM, `$1${HIDDEN}`) + out.slice(end);
  }
  return out;
}
