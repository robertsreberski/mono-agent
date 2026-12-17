import { describe, expect, it } from "vitest";
import { roleTurn, withTurnTitle, withoutSwitchStamp } from "./subagent-turn";

describe("role turn labels", () => {
  it("reads only the exact host shape of a role turn", () => {
    const local = { alias: "local-review", fresh: false, source: "native" as const };
    const external = { alias: "external-review", fresh: true, source: "antigravity-cli" as const };
    expect(roleTurn(local)).toEqual(local);
    expect(roleTurn(external, "antigravity-cli")).toEqual(external);
    for (const invalid of [undefined, "external-review · fresh session", "local-review · same source", { ...local, from: "spoof" },
      { ...local, fresh: "false" }, { ...local, alias: "a".repeat(41) }, external]) expect(roleTurn(invalid)).toBeUndefined();
    // The alias and session boundary only ever reach a tooltip, after the route it belongs to.
    expect(withTurnTitle("Subagent route: Morgan Fast", local)).toBe("Subagent route: Morgan Fast. Approved model local-review selected; the conversation continues, and earlier tool results may be available to it.");
    expect(withTurnTitle("Subagent route: Morgan Fast", undefined)).toBe("Subagent route: Morgan Fast");
  });

  const stamp = "3f".repeat(32);
  it("never shows the parent's switch stamp: the receipt line, host metadata and a handoff's from, raw, encoded or cut off", () => {
    // The receipt's leading line, plain and JSON-encoded once or twice.
    expect(withoutSwitchStamp(`switchStamp: ${stamp}\n<subagent: x> ok`)).toBe("<subagent: x> ok");
    expect(withoutSwitchStamp(JSON.stringify(`switchStamp: ${stamp}\n<subagent: x> ok`))).toBe("\"<subagent: x> ok\"");
    expect(withoutSwitchStamp(JSON.stringify({ content: [{ type: "text", text: `switchStamp: ${stamp}\nok` }] }))).toBe("{\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}");
    expect(withoutSwitchStamp(JSON.stringify(JSON.stringify({ text: `switchStamp: ${stamp}\nok` })))).not.toContain(stamp);
    // Host metadata, pretty-printed or encoded inside a string.
    expect(withoutSwitchStamp(JSON.stringify({ subagent: { selected: "local", switchStamp: stamp } }, null, 2))).not.toContain(stamp);
    expect(withoutSwitchStamp(JSON.stringify(JSON.stringify({ switchStamp: stamp })))).not.toContain(stamp);
    // A handoff's from, even after a brace inside one of its entries, and encoded once.
    const handoff = { id: "r", message: "go", model: "local", handoff: { decisions: ["keep {a} and }"], completed: [], remaining: ["x"], from: stamp } };
    expect(JSON.parse(withoutSwitchStamp(JSON.stringify(handoff)))).toEqual({ id: "r", message: "[task withheld]", model: "local", handoff: {} });
    expect(withoutSwitchStamp(JSON.stringify(JSON.stringify(handoff)))).not.toContain(stamp);
    // Cut off by truncation, mid-stamp.
    expect(withoutSwitchStamp(`{"id":"r","handoff":{"from":"${stamp.slice(0, 20)}`)).not.toContain(stamp.slice(0, 20));
    expect(withoutSwitchStamp(`{"switchStamp":"${stamp.slice(0, 9)}…`)).not.toContain(stamp.slice(0, 9));
    expect(withoutSwitchStamp(`switchStamp: ${stamp.slice(0, 30)}`)).toBe("");
  });

  it("leaves legitimate answers alone: other from values, other hex and prose about stamps", () => {
    for (const text of [
      JSON.stringify({ from: "Lisbon", to: "Porto" }),
      JSON.stringify({ route: { from: stamp, to: "ab" } }),
      JSON.stringify({ handoff: { from: "Lisbon" } }),
      `sha256 ${stamp}`,
      "Mentions from and switchStamp nowhere.",
      "The switchStamp: field is explained below.",
      "switchStamp: explained below",
      JSON.stringify({ switchStamp: "not-a-stamp" }),
    ]) expect(withoutSwitchStamp(text)).toBe(text);
  });
});
