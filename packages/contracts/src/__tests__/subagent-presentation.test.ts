import { describe, expect, it } from "vitest";
import { operatorDelegationArguments, operatorDelegationText, operatorDelegationValue } from "../subagent-presentation.js";

const stamp = "c1".repeat(32);
const transfer = { from: stamp, decisions: ['only "} / {'], completed: [], remaining: ["private note"] };

describe("delegation operator copies", () => {
  it("strips structured transfer fields and stamp metadata without touching real reports or provider state", () => {
    const source = { args: { message: "private task", handoff: transfer, id: "helper" },
      result: [{ text: `switchStamp: ${stamp}\nReport: ${stamp}` }, { recovery: { turns: 2, switchStamp: stamp } }],
      unrelated: { from: stamp }, handoff: { from: "Lisbon" } };
    expect(operatorDelegationValue(source)).toEqual({ args: { id: "helper", message: "[task withheld]" }, result: [{ text: `Report: ${stamp}` }, { recovery: { turns: 2 } }],
      unrelated: { from: stamp }, handoff: { from: "Lisbon" } });
    expect(source.args.handoff.from).toBe(stamp);
    expect(source.result[0]!.text).toContain("switchStamp");
    const circular: { next?: unknown } = {};
    circular.next = circular;
    expect(operatorDelegationValue(circular)).toBe("…");
  });
  it("handles old encoded JSON, internal braces, truncated stamps, and valid adjacent from values", () => {
    let encoded = JSON.stringify({ handoff: { ...transfer, from: undefined, decisions: [...transfer.decisions, stamp] }, report: { from: stamp } });
    for (let i = 0; i < 4; i++) {
      const safe = operatorDelegationText(encoded);
      expect(safe).not.toContain("private note");
      expect(safe.split(stamp)).toHaveLength(2); // report only
      encoded = JSON.stringify(encoded);
    }
    for (const prefix of ['{"handoff":{"from":"', '{"switchStamp":"', 'switchStamp: ']) {
      for (const suffix of ["", "…", "...", "\n[truncated raw tool result]"]) {
        expect(operatorDelegationText(prefix + stamp.slice(0, 17) + suffix)).not.toContain(stamp.slice(0, 12));
      }
    }
    expect(operatorDelegationText('Valid {"handoff":{"from":"ab"}} report')).toBe('Valid {"handoff":{"from":"ab"}} report');
  });
  it("covers both argument orders, encoded copies and old argument heads clipped before the stamp", () => {
    for (const input of [{ message: "private task", handoff: transfer }, { handoff: transfer, message: "private task" }]) {
      let text = JSON.stringify(input);
      for (let depth = 0; depth < 4; depth++) {
        expect(operatorDelegationText(text)).not.toMatch(/c1c1c1c1|private/u);
        text = JSON.stringify(text);
      }
    }
    const head = '{"id":"helper","message":"private task';
    expect(operatorDelegationArguments(head)).toBe("…");
    expect(operatorDelegationArguments({ $monoToolPayload: 1, preview: head, seal: "seal" })).toMatchObject({ preview: "…", seal: "seal" });
    expect(operatorDelegationText(head)).toBe(head); // only an arguments head is ambiguous
  });
  it("walks disjoint and nested adversarial handoff prefixes without repeatedly rebuilding suffixes", () => {
    const deep = '{"handoff":'.repeat(50_000) + `{"from":"${stamp}"}` + "}".repeat(50_000);
    const many = (`{"handoff":{"from":"${stamp}"}}`).repeat(10_000);
    expect(operatorDelegationText(deep)).not.toContain(stamp);
    expect(operatorDelegationText(many)).not.toContain(stamp);
    expect(operatorDelegationText("\\".repeat(400_000) + `"switchStamp":"${stamp}"`)).not.toContain(stamp);
  }, 2_500);
});
