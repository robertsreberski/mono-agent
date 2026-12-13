import { describe, expect, it } from "vitest";

const { acceptsBudgetNote, createBudgetNotes, formatBudgetDuration, formatBudgetSnapshot, isBudgetTime } = await import("../../runtime/turn-budget.js");

const START = Date.UTC(2030, 0, 1, 9, 0, 0);
const HOUR = 3_600_000;

describe("delegated turn budget notes", () => {
  it("are absent for ordinary turns", () => {
    expect(createBudgetNotes(undefined, { maxTurns: 100, startedAt: START })).toBeUndefined();
  });

  it("refresh time once per threshold of the run's own clock, never per tool", () => {
    const note = createBudgetNotes({ deadlineAt: START + 4 * HOUR, limitedBy: "turn_timeout" }, { maxTurns: 1_000, startedAt: START })!;
    expect(note(START + HOUR, 0)).toBeNull();
    const half = note(START + 2 * HOUR, 1);
    expect(half).toBe("[Host budget note as of 2030-01-01T11:00:00.000Z: 2h 0m of turn time left (deadline 2030-01-01T13:00:00.000Z); "
      + "2 of 1000 turns used, 998 left.]");
    expect(note(START + 2 * HOUR + 60_000, 2)).toBeNull();
    expect(note(START + 3 * HOUR, 3)).toContain("1h 0m of turn time left");
    expect(note(START + 3 * HOUR + 1, 4)).toBeNull();
    expect(note(START + 3.7 * HOUR, 5)).toContain("18m 0s of turn time left");
    // All stages spent: no further notes, even near the deadline.
    expect(note(START + 4 * HOUR - 1_000, 6)).toBeNull();
  });

  it("collapses a burst of crossings into one note", () => {
    const note = createBudgetNotes({ deadlineAt: START + 600_000, limitedBy: "job_runtime" }, { maxTurns: 1_000, startedAt: START })!;
    expect(note(START + 590_000, 0)).toContain("10s of turn time left");
    expect(note(START + 595_000, 1)).toBeNull();
  });

  it("counts only this run's turns and flags the last readable response", () => {
    const note = createBudgetNotes({ deadlineAt: START + 10 * HOUR, limitedBy: "turn_timeout" }, { maxTurns: 8, startedAt: START })!;
    const at = START + 1_000;
    expect(note(at, 0)).toBeNull(); // turn 1 of 8: 7 left
    expect(note(at, 3)).toContain("4 of 8 turns used, 4 left");
    expect(note(at, 4)).toBeNull();
    expect(note(at, 5)).toContain("6 of 8 turns used, 2 left");
    expect(note(at, 6)).toContain("7 of 8 turns used; the next response is the last turn, and tools called in it run without their results returning");
    // The final turn's results are never read; no note is spent on them.
    expect(note(at, 7)).toBeNull();
  });

  it("gives a three-turn wrap-up one last-turn note under the original clock", () => {
    // The wrap-up starts with 20 minutes of the original 4-hour turn left.
    const startedAt = START + 4 * HOUR - 20 * 60_000;
    const note = createBudgetNotes({ deadlineAt: START + 4 * HOUR, limitedBy: "turn_timeout", phase: "wrap_up" }, { maxTurns: 3, startedAt })!;
    expect(note(startedAt + 30_000, 0)).toBeNull();
    expect(note(startedAt + 60_000, 1)).toBe("[Host budget note as of 2030-01-01T12:41:00.000Z: 19m 0s of turn time left (deadline 2030-01-01T13:00:00.000Z); "
      + "2 of 3 turns used; the next response is the last turn, and tools called in it run without their results returning.]");
  });

  it("reports an already passed deadline as zero, not negative", () => {
    const note = createBudgetNotes({ deadlineAt: START + 1_000, limitedBy: "turn_timeout" }, { maxTurns: undefined, startedAt: START })!;
    expect(note(START + 5_000, 0)).toContain("0s of turn time left");
  });

  it("skip terminal tools and non-array content without spending a threshold", () => {
    expect(acceptsBudgetNote("AskParent", [])).toBe(false);
    expect(acceptsBudgetNote("FinishSilently", [])).toBe(false);
    expect(acceptsBudgetNote("StructuredOutput", [])).toBe(false);
    expect(acceptsBudgetNote("Read", "text")).toBe(false);
    expect(acceptsBudgetNote("Read", [])).toBe(true);
  });

  it("ignore unrepresentable deadlines and clocks instead of throwing", () => {
    for (const deadlineAt of [8.64e15 + 1, -8.64e15 - 1, Number.MAX_VALUE, Infinity, NaN]) {
      expect(isBudgetTime(deadlineAt)).toBe(false);
      const note = createBudgetNotes({ deadlineAt, limitedBy: "turn_timeout" }, { maxTurns: 4, startedAt: START })!;
      // Turn facts still work; no time fact is invented.
      expect(note(START, 1)).toBe("[Host budget note as of 2030-01-01T09:00:00.000Z: 2 of 4 turns used, 2 left.]");
      expect(formatBudgetSnapshot({ deadlineAt, limitedBy: "turn_timeout", jobDeadlineAt: deadlineAt }, { maxTurns: undefined, now: START })).toBeUndefined();
    }
    const note = createBudgetNotes({ deadlineAt: START + HOUR, limitedBy: "turn_timeout" }, { maxTurns: undefined, startedAt: START })!;
    expect(note(9e15, 0)).toBeNull();
    // A rejected clock reading spends no threshold.
    expect(note(START + 0.6 * HOUR, 0)).toContain("24m 0s of turn time left");
    expect(isBudgetTime(8.64e15)).toBe(true);
  });

  it("give the default runner one factual start snapshot", () => {
    expect(formatBudgetSnapshot(undefined, { maxTurns: 10, now: START })).toBeUndefined();
    expect(formatBudgetSnapshot({ deadlineAt: START + 30 * 60_000, limitedBy: "job_runtime", jobDeadlineAt: START + 31 * 60_000, phase: "wrap_up" }, { maxTurns: 3, now: START }))
      .toBe("[Host budget as of 2030-01-01T09:00:00.000Z: 30m 0s of turn time left (deadline 2030-01-01T09:30:00.000Z, set by the job's remaining runtime); "
        + "job deadline 2030-01-01T09:31:00.000Z; at most 3 model responses; tools called in the last one run without their results returning; "
        + "this is the max-turns wrap-up continuation.]");
    expect(formatBudgetSnapshot({ deadlineAt: START + HOUR, limitedBy: "turn_timeout" }, { maxTurns: 1, now: START }))
      .toBe("[Host budget as of 2030-01-01T09:00:00.000Z: 1h 0m of turn time left (deadline 2030-01-01T10:00:00.000Z, set by the turn timeout); "
        + "at most 1 model response; tools called in the last one run without their results returning.]");
  });

  it("formats durations compactly", () => {
    expect(formatBudgetDuration(-5)).toBe("0s");
    expect(formatBudgetDuration(59_999)).toBe("59s");
    expect(formatBudgetDuration(61_000)).toBe("1m 1s");
    expect(formatBudgetDuration(4 * HOUR + 59 * 60_000)).toBe("4h 59m");
  });
});
