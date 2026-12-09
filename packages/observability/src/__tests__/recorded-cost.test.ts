import { expect, it } from "vitest";
import { hasRecordedCost, recordedCost, usageFromRecordedEvents, withRecordedReceipt } from "../recorded-cost.js";

it.each([
  { summary: { usage: { cost_usd: 3 } }, expected: { total: 3 } },
  { summary: { usage: { cost_usd: 0 } }, expected: { total: 0 } },
  { summary: { usage: { cost_usd: null } }, expected: { total: null } },
  { summary: { usage: { cost_usd: null, known_cost_usd: 2 } }, expected: { total: null, known: 2 } },
  { summary: { cost: { cumulativeUsd: null, knownCostUsd: 2 }, usage: { cost_usd: 8 } }, expected: { total: null, known: 2 } },
  { summary: { cost: { cumulativeUsd: 2 }, usage: { cost_usd: 2, cost_partial: true } }, expected: { total: 2 } },
  { summary: {}, expected: { total: undefined } },
])("reads complete, unknown and legacy partial recorded costs: $summary", ({ summary, expected }) => {
  expect(recordedCost(summary)).toEqual(expected);
});

it.each([
  { name: "failed-before-provider", summary: { status: "failed", error: "Synthetic pre-provider failure", usage: {} } },
  { name: "running", summary: { status: "running", cost: {} } },
  { name: "legacy", summary: { usage: { input_tokens: 0, output_tokens: 0 } } },
])("keeps omitted $name prices unobserved", ({ summary }) => {
  expect(recordedCost(summary)).toEqual({ total: undefined });
});

it.each([
  { name: "no receipt", events: [{ type: "context_usage", providerCostUsd: 2 }], expected: undefined },
  { name: "receipt without a price", events: [{ type: "cost_accumulated", tokens: { input: 3 } }], expected: undefined },
  { name: "final receipt", events: [{ type: "cost_accumulated", cumulativeUsd: 1.5, tokens: { input: 3 } }],
    expected: { cost_usd: 1.5, input_tokens: 3 } },
  { name: "provisional receipt", events: [{ type: "cost_accumulated", provisional: true, cumulativeUsd: null, knownCostUsd: 1.5 }],
    expected: { cost_usd: null, known_cost_usd: 1.5 } },
  { name: "provisional known zero", events: [{ type: "cost_accumulated", provisional: true, cumulativeUsd: null, knownCostUsd: 0 }],
    expected: { cost_usd: null, known_cost_usd: 0 } },
  { name: "explicit unknown", events: [{ type: "cost_accumulated", cumulativeUsd: null }], expected: { cost_usd: null } },
  { name: "latest wins", events: [{ type: "cost_accumulated", cumulativeUsd: 4 }, { type: "cost_accumulated", provisional: true, cumulativeUsd: null, knownCostUsd: 1 }],
    expected: { cost_usd: null, known_cost_usd: 1 } },
  // A later frame without a price neither erases nor certifies earlier spend:
  // the earlier price is kept as the known floor of an unknown total.
  { name: "later cost-less frame", events: [{ type: "cost_accumulated", cumulativeUsd: 4, tokens: { input: 3 } }, { type: "cost_accumulated", tokens: { input: 5 } }],
    expected: { cost_usd: null, known_cost_usd: 4, input_tokens: 3 } },
])("recovers a recorded run receipt: $name", ({ events, expected }) => {
  expect(usageFromRecordedEvents(events)).toEqual(expected);
});

it.each([
  { result: { cost: {} }, expected: false },
  { result: { usage: { cost_usd: undefined } }, expected: false },
  { result: { usage: { cost_usd: "0.5" } }, expected: false },
  { result: { cost: { cumulativeUsd: undefined } }, expected: false },
  { result: { usage: { cost_usd: 0 } }, expected: true },
  { result: { usage: { cost_usd: null } }, expected: true },
  { result: { cost: { cumulativeUsd: null, knownCostUsd: 0.2 } }, expected: true },
  { result: { cost: { totalUsd: 1 } }, expected: true },
])("treats only recognized cost evidence as a result's own: $result", ({ result, expected }) => {
  expect(hasRecordedCost(result)).toBe(expected);
});

it("resolves both cache-write aliases from the result when it reports either", () => {
  const events = [{ type: "cost_accumulated", provisional: true, cumulativeUsd: null, knownCostUsd: 0.5, tokens: { input: 1, cacheCreationTokens: 10 } }];
  expect(withRecordedReceipt({ cache_write_tokens: 40 }, events)).toMatchObject({ cache_write_tokens: 40, cache_creation_tokens: 40 });
  expect(withRecordedReceipt({ cache_creation_tokens: 40 }, events)).toMatchObject({ cache_write_tokens: 40, cache_creation_tokens: 40 });
  expect(withRecordedReceipt({ input_tokens: 2 }, events)).toMatchObject({ cache_write_tokens: 10, cache_creation_tokens: 10, input_tokens: 2 });
});

it("applies the selected cache-write counter once when the result's two aliases disagree", () => {
  const events = [{ type: "cost_accumulated", cumulativeUsd: 0.5, tokens: { input: 1, cacheCreationTokens: 10 } }];
  expect(withRecordedReceipt({ cache_write_tokens: 40, cache_creation_tokens: 30 }, events))
    .toMatchObject({ cache_write_tokens: 40, cache_creation_tokens: 40 });
  // A malformed alias is no counter: the other one (or the receipt's) stands.
  expect(withRecordedReceipt({ cache_write_tokens: "40", cache_creation_tokens: 30 }, events))
    .toMatchObject({ cache_write_tokens: 30, cache_creation_tokens: 30 });
  expect(withRecordedReceipt({ cache_write_tokens: -1 }, events))
    .toMatchObject({ cache_write_tokens: 10, cache_creation_tokens: 10 });
});

it.each([
  { cost_usd: "0.9" },
  { cost_usd: -1 },
  { cost_usd: Number.NaN },
  { cost_usd: { total: 0.9 } },
])("keeps the recovered cost when the result's own cost is malformed: $cost_usd", (usage) => {
  const events = [{ type: "cost_accumulated", provisional: true, cumulativeUsd: null, knownCostUsd: 0.5, tokens: { input: 1 } }];
  expect(withRecordedReceipt({ ...usage, known_cost_usd: "x", input_tokens: 2 }, events))
    .toEqual({ cost_usd: null, known_cost_usd: 0.5, input_tokens: 2 });
});
