import type { CatalogModel, ProcessJobProjection, ToolCall } from "../types";
import { backgroundSubagentJob } from "./background-subagent-fixtures";

// Simulated state "watering-fix": the same fictional task given to two subagents of the agent Atlas, one on a native
// model and one on an Antigravity model, in the transcript and as background jobs. Fictional code and output only.
export const TASK = "Fix the frost-date rounding in the watering schedule";
const REPORT = "lastFrost now rounds to the nearest day instead of down, so a frost at 23:40 no longer moves watering a day early. One line changed in schedule/frost.ts; the 7 frost tests pass.";
const BEFORE = "  return roundToDay(raw, \"floor\");", AFTER = "  return roundToDay(raw, \"nearest\");";
const TEST_OUTPUT = "✓ schedule/frost.test.ts (7 tests)\n\n Test Files  1 passed (1)\n      Tests  7 passed (7)";
type Status = "running" | "complete";

/** The owning transcript's catalog, as the console supplies it: the native model's name and effort scale. */
export const PARITY_CATALOG: Readonly<Record<string, { readonly models: readonly CatalogModel[] }>> = { morgan: { models: [
  { id: "standard", name: "Atlas Standard", provider: "morgan", providerLabel: "Morgan Cloud", reasoning: true, effortLevels: ["low", "medium", "high", "xhigh"] },
] } };

/** A native child's transcript calls: structured arguments and results. */
const nativeCalls = (bash: Status) => [
  { toolCallId: "n-read", toolName: "Read", args: { file_path: "schedule/frost.ts" }, result: "export function lastFrost(zone: Zone): Date {", status: "complete", executionMs: 18 },
  { toolCallId: "n-grep", toolName: "Grep", args: { pattern: "roundToDay" }, result: "schedule/frost.ts:14:  return roundToDay(raw, \"floor\");", status: "complete", executionMs: 64 },
  { toolCallId: "n-edit", toolName: "Edit", args: { file_path: "schedule/frost.ts", old_string: BEFORE, new_string: AFTER }, result: "The file schedule/frost.ts has been updated.", status: "complete", executionMs: 22 },
  { toolCallId: "n-bash", toolName: "Bash", args: { command: "pnpm test -- frost" }, ...(bash === "complete" ? { result: TEST_OUTPUT, executionMs: 6_400 } : {}), status: bash },
];
/**
 * An Antigravity child's transcript calls as the console store records them: the host's bounded text previews, and an
 * Edit's change as its canonical `diffExcerpt` (no prose result alongside).
 */
const agyCalls = (bash: Status): readonly ToolCall[] => [
  { toolCallId: "a-read", toolName: "Read", args: "schedule/frost.ts", result: "export function lastFrost(zone: Zone): Date {", status: "complete", executionMs: 21 },
  { toolCallId: "a-grep", toolName: "Grep", args: "roundToDay", result: "schedule/frost.ts:14:  return roundToDay(raw, \"floor\");", status: "complete", executionMs: 70 },
  { toolCallId: "a-edit", toolName: "Edit", args: "schedule/frost.ts", diffExcerpt: `- ${BEFORE}\n+ ${AFTER}`, status: "complete", executionMs: 25 },
  { toolCallId: "a-bash", toolName: "Bash", args: "pnpm test -- frost", ...(bash === "complete" ? { result: TEST_OUTPUT, executionMs: 6_900 } : {}), status: bash },
];

/** A transcript subagent part, native or Antigravity, running (requested route only) or complete (executed route). */
export function chatSubagent(harness: "native" | "antigravity", status: Status, cost: Record<string, unknown> = {}) {
  const agy = harness === "antigravity";
  const model = agy ? "gemini-4-hydrogen" : "morgan:standard";
  return { type: "subagent", toolCallId: `${harness}-${status}`, name: "builder", label: TASK, status, ...(agy ? { runner: "antigravity-cli" } : {}),
    args: { prompt: TASK }, ...(status === "complete" ? { result: REPORT, executionMs: agy ? 52_700 : 48_200 } : {}),
    ...(status === "complete" ? { costUsd: agy ? 0.11 : 0.18, ...(agy ? { pricedAs: "google:gemini-4-hydrogen" } : {}) } : {}), ...cost,
    attribution: { requested: { model, effort: "high" }, ...(status === "complete" ? { executed: { model, effort: "high" }, disposition: "requested" } : { disposition: "unknown" }),
      transitions: [], retries: [] },
    calls: agy ? agyCalls(status) : nativeCalls(status) };
}

/**
 * A background job card for each harness, with the same shared step fields on both: a job step carries its input
 * summary only, on every harness (`historicalPreviews` models an older retained card that still has result previews).
 */
export function parityJob(harness: "native" | "antigravity", finished: boolean, historicalPreviews = false): Extract<ProcessJobProjection, { kind: "internal" }> {
  const base = backgroundSubagentJob(finished);
  const agy = harness === "antigravity";
  const model = agy ? "gemini-4-hydrogen" : "morgan:standard";
  const last = finished ? "complete" as const : "running" as const;
  const recent = [
    { id: "j-read", toolName: "Read", argsSummary: "schedule/frost.ts", status: "complete" as const, executionMs: 20, ...(historicalPreviews ? { resultPreview: "export function lastFrost(zone: Zone): Date {" } : {}) },
    { id: "j-grep", toolName: "Grep", argsSummary: "roundToDay", status: "complete" as const, executionMs: 64 },
    { id: "j-edit", toolName: "Edit", argsSummary: "schedule/frost.ts", status: "complete" as const, executionMs: 41, ...(historicalPreviews ? { resultPreview: `- ${BEFORE}\n+ ${AFTER}` } : {}) },
    { id: "j-bash", toolName: "Bash", argsSummary: "pnpm test -- schedule", status: last, ...(finished ? { executionMs: 6_400 } : {}) },
  ];
  const startedAt = new Date(Date.now() - 220_000).toISOString();
  return { ...base, jobId: `parity-${harness}`, summary: "Rework the watering schedule module",
    ...(finished ? {} : { timestamps: { ...base.timestamps, admittedAt: startedAt, startedAt } }),
    subagentProgress: { revision: finished ? 12 : 8, profile: "builder", label: TASK, ...(agy ? { runner: "antigravity-cli" as const, pricedAs: "google:gemini-4-hydrogen" } : {}),
      route: { requested: { model, effort: "high" }, ...(finished ? { executed: { model, effort: "high" }, disposition: "requested" as const } : {}) },
      toolCalls: 4, failedCalls: 0, recent, costUsd: agy ? 0.27 : 0.31,
      ...(finished ? { answerHead: REPORT, answerTruncated: false } : {}) } };
}

/**
 * What the producers send for a completed child, for each harness: a native child reports the route it ran; an
 * Antigravity child only the route it requested (ACP reports no executed model). Job steps are input-only.
 */
export function producerChat(harness: "native" | "antigravity") {
  const chat = chatSubagent(harness, "complete");
  return harness === "native" ? chat : { ...chat, attribution: { requested: { model: "gemini-4-hydrogen", effort: "high" }, disposition: "requested", transitions: [], retries: [] } };
}
export function producerJob(harness: "native" | "antigravity"): Extract<ProcessJobProjection, { kind: "internal" }> {
  const job = parityJob(harness, true);
  return harness === "native" ? job : { ...job, subagentProgress: { ...job.subagentProgress!, route: { requested: { model: "gemini-4-hydrogen", effort: "high" }, disposition: "requested" } } };
}
