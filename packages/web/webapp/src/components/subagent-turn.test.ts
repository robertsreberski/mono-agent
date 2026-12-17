import { describe, expect, it } from "vitest";
import { roleTurn, roleTurnText, withoutSwitchStamp } from "./subagent-turn";

describe("role turn labels", () => {
  it("reads only the exact host shape of a role turn", () => {
    expect(roleTurn("external-review · fresh session")).toEqual({ alias: "external-review", fresh: true });
    expect(roleTurn("local-review · same source")).toEqual({ alias: "local-review", fresh: false });
    for (const label of [undefined, "Fictional summary", "Local Review · fresh session", "local-review · fresh session!", "a · b · same source", " local · same source"]) {
      expect(roleTurn(label)).toBeUndefined();
    }
    expect(roleTurnText({ alias: "local", fresh: false })).toBe("local · same source");
  });

  const stamp = "3f".repeat(32);
  it("never shows the parent's switch stamp: the receipt line, host metadata and a handoff's from, raw, encoded or cut off", () => {
    // The receipt's leading line, plain and JSON-encoded once or twice.
    expect(withoutSwitchStamp(`switchStamp: ${stamp}\n<subagent: x> ok`)).toBe("<subagent: x> ok");
    expect(withoutSwitchStamp(JSON.stringify(`switchStamp: ${stamp}\n<subagent: x> ok`))).toBe("\"<subagent: x> ok\"");
    expect(withoutSwitchStamp(JSON.stringify({ content: [{ type: "text", text: `switchStamp: ${stamp}\nok` }] }))).toBe("{\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}");
    expect(withoutSwitchStamp(JSON.stringify(JSON.stringify({ text: `switchStamp: ${stamp}\nok` })))).not.toContain(stamp);
    // Host metadata, pretty-printed or encoded inside a string.
    expect(withoutSwitchStamp(JSON.stringify({ subagent: { selected: "local", switchStamp: stamp } }, null, 2))).toContain("\"switchStamp\": \"…\"");
    expect(withoutSwitchStamp(JSON.stringify(JSON.stringify({ switchStamp: stamp })))).toBe(JSON.stringify(JSON.stringify({ switchStamp: "…" })));
    // A handoff's from, even after a brace inside one of its entries, and encoded once.
    const handoff = { id: "r", message: "go", model: "local", handoff: { decisions: ["keep {a} and }"], completed: [], remaining: ["x"], from: stamp } };
    expect(withoutSwitchStamp(JSON.stringify(handoff))).toBe(JSON.stringify({ ...handoff, handoff: { ...handoff.handoff, from: "…" } }));
    expect(withoutSwitchStamp(JSON.stringify(JSON.stringify(handoff)))).not.toContain(stamp);
    // Cut off by truncation, mid-stamp.
    expect(withoutSwitchStamp(`{"id":"r","handoff":{"from":"${stamp.slice(0, 20)}`)).toBe("{\"id\":\"r\",\"handoff\":{\"from\":\"…");
    expect(withoutSwitchStamp(`{"switchStamp":"${stamp.slice(0, 9)}…`)).toBe("{\"switchStamp\":\"……");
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
