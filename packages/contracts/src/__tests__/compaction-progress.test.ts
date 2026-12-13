import { expect, it } from "vitest";
import { parseCompactionProgress } from "../compaction-progress.js";

const dispatch = { operationId: "abcdef01-2345-4678-89ab-cdef01234567", sequence: 6, stage: "summarize", part: "history",
  attempt: 1, summaryIndex: 1, stageStartedAt: 100 };
const measured = { at: 16_000, characters: 700, targetCharacters: 1500 };

it("projects only bounded numeric observations on summary frames", () => {
  const sample = { ...measured, remainingSeconds: 20 };
  expect(parseCompactionProgress({ ...dispatch, sample: { ...sample, delta: "discard", partial: {} }, reasoning: "discard" }))
    .toEqual({ ...dispatch, sample });
  for (const invalid of [{ at: 50 }, { characters: Infinity }, { characters: 0.1 }, { targetCharacters: 0 },
    { targetCharacters: 16_000_001 }, { characters: "500" }]) {
    expect(parseCompactionProgress({ ...dispatch, sample: { ...sample, ...invalid } })).toEqual(dispatch);
  }
  for (const remainingSeconds of [0, 901, 5.2, "10", NaN]) {
    expect(parseCompactionProgress({ ...dispatch, sample: { ...measured, remainingSeconds } })).toEqual({ ...dispatch, sample: measured });
  }
  expect(parseCompactionProgress({ ...dispatch, sample: { ...sample, characters: 1500 } }))
    .toEqual({ ...dispatch, sample: { ...measured, characters: 1500 } });
  expect(parseCompactionProgress({ ...dispatch, stage: "save", sample })).not.toHaveProperty("sample");
  expect(parseCompactionProgress({ ...dispatch, sequence: 65, sample })).toBeUndefined();
});
