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

  it("never shows the parent's opaque switch stamp, in plain text, raw arguments or a JSON string", () => {
    expect(withoutSwitchStamp("switchStamp: s-fictional-1\n<subagent: x> ok")).toBe("<subagent: x> ok");
    expect(withoutSwitchStamp(JSON.stringify("switchStamp: s-fictional-2\n<subagent: x> ok"))).toBe("\"<subagent: x> ok\"");
    expect(withoutSwitchStamp('{"id":"r","handoff":{"from":"s-fictional-3","remaining":["x"]}}')).toBe('{"id":"r","handoff":{"from":"…","remaining":["x"]}}');
    expect(withoutSwitchStamp("Mentions from and switchStamp nowhere.")).toBe("Mentions from and switchStamp nowhere.");
  });
});
