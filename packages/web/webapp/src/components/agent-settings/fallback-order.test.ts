import type { AgentSettingsRoute } from "@mono-agent/channel-operator/agent-settings";
import { expect, it } from "vitest";
import { restoreRoute } from "./AgentSettingsField";
import { labelReviewWarning, movedFrom } from "./AgentSettingsReview";

const route = (name: string): AgentSettingsRoute => ({ model: `morgan:${name}`, handle: name.repeat(64).slice(0, 64) });
const [a, b, c] = [route("a"), route("b"), route("c")];
const key = (row: AgentSettingsRoute) => row.handle ?? row.model;
const names = (list: readonly AgentSettingsRoute[]) => list.map(({ model }) => model.slice(-1)).join("");

it("restores a removed route before the next saved route that is still listed", () => {
  expect(names(restoreRoute([c], [a, b, c], b, key))).toBe("bc");
  expect(names(restoreRoute([b, c], [a, b, c], a, key))).toBe("abc");
  expect(names(restoreRoute([a], [a, b, c], c, key))).toBe("ac");
  // Reordered by the operator: the restored row still lands before its saved successor.
  expect(names(restoreRoute([c, a], [a, b, c], b, key))).toBe("bca");
  expect(names(restoreRoute([], [a, b, c], b, key))).toBe("b");
});

it("labels a route as moved only when its order among kept routes changed", () => {
  // Removing the first route shifts the others up, but nothing moved.
  expect([0, 1].map((i) => movedFrom([a, b, c], [b, c], i))).toEqual([undefined, undefined]);
  // Adding a route above does not move the kept ones either.
  const added = { model: "morgan:new" };
  expect([1, 2].map((i) => movedFrom([a, b], [added, a, b], i))).toEqual([undefined, undefined]);
  // A swap reports each row's saved position.
  expect([0, 1, 2].map((i) => movedFrom([a, b, c], [b, a, c], i))).toEqual([2, 1, undefined]);
});


it("retains fallback row context without labeling agent-wide warnings as a route", () => {
  expect(labelReviewWarning(1, "The provider changes.")).toBe("Fallback 2: The provider changes.");
  expect(labelReviewWarning(undefined, "The provider changes.")).toBe("The provider changes.");
});
