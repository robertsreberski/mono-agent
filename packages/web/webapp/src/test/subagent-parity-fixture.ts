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
 * Edit's change as its canonical `diffExcerpt` beside the edit's own result text.
 */
const agyCalls = (bash: Status): readonly ToolCall[] => [
  { toolCallId: "a-read", toolName: "Read", args: "schedule/frost.ts", result: "export function lastFrost(zone: Zone): Date {", status: "complete", executionMs: 21 },
  { toolCallId: "a-grep", toolName: "Grep", args: "roundToDay", result: "schedule/frost.ts:14:  return roundToDay(raw, \"floor\");", status: "complete", executionMs: 70 },
  { toolCallId: "a-edit", toolName: "Edit", args: "schedule/frost.ts", result: "The file schedule/frost.ts has been updated.", diffExcerpt: `- ${BEFORE}\n+ ${AFTER}`, status: "complete", executionMs: 25 },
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

// "watering-fix, thinking": the same task with the child's thoughts between its steps, shaped as the golden console
// fixtures send them (`thoughts` on the transcript part and on job progress). Fictional code, output and thoughts.
const FROST_SOURCE = "export function lastFrost(zone: Zone): Date {\n  const raw = frostTable[zone];\n  return roundToDay(raw, \"floor\");\n}";
const FROST_TEST = "describe(\"lastFrost\", () => {\n  it(\"rounds a late frost to its own day\", () => {\n    expect(lastFrost(\"7b\")).toEqual(day(\"04-02\"));\n  });\n});";
const CALENDAR_SOURCE = "import { lastFrost } from \"./frost\";\n\nexport const firstWatering = (zone: Zone) =>\n  addDays(lastFrost(zone), 3);";
const EDITED = "The file schedule/frost.ts has been updated.";
export const SETTLED_THOUGHT = "The floor rounding moves a 23:40 frost to the previous day.\n\nBefore changing it, check whether anything else depends on the early day: the calendar adds three days to lastFrost, so it should follow the fix.";
export const LIVE_THOUGHT = "The 7 frost tests pass, including the late-frost case.\n\nWriting the report: one line changed, calendar unaffected beyond the shifted day";
export const THOUGHT_TOOLS = ["Read ×2", "Read", "Grep", "Edit", "Bash"] as const;

/** The child's two thoughts: one settled after the Reads, one after the tests, still arriving while `live`. */
const thoughts = (live: boolean) => [
  { id: "thought-reads", afterTools: 2, revision: 3, text: SETTLED_THOUGHT, status: "complete" as const },
  { id: "thought-report", afterTools: 6, revision: live ? 4 : 5, text: LIVE_THOUGHT, status: live ? "running" as const : "complete" as const },
];

/** A transcript subagent with thoughts, native (structured calls) or Antigravity (host text previews and a diff excerpt). */
export function thoughtfulChat(harness: "native" | "antigravity", live: boolean) {
  const agy = harness === "antigravity";
  const read = (id: string, path: string, result: string, executionMs: number) =>
    ({ toolCallId: id, toolName: "Read", args: agy ? path : { file_path: path }, result, status: "complete", executionMs });
  const calls = [
    read(`${harness}-read-frost`, "schedule/frost.ts", FROST_SOURCE, 18),
    read(`${harness}-read-test`, "schedule/frost.test.ts", FROST_TEST, 16),
    read(`${harness}-read-calendar`, "schedule/calendar.ts", CALENDAR_SOURCE, 14),
    { toolCallId: `${harness}-grep`, toolName: "Grep", args: agy ? "roundToDay" : { pattern: "roundToDay" }, result: "schedule/frost.ts:3:  return roundToDay(raw, \"floor\");\nschedule/tide.ts:9:  return roundToDay(raw, \"nearest\");", status: "complete", executionMs: 64 },
    { toolCallId: `${harness}-edit`, toolName: "Edit", ...(agy ? { args: "schedule/frost.ts", diffExcerpt: `- ${BEFORE}\n+ ${AFTER}` }
      : { args: { file_path: "schedule/frost.ts", old_string: BEFORE, new_string: AFTER } }), result: EDITED, status: "complete", executionMs: 22 },
    { toolCallId: `${harness}-bash`, toolName: "Bash", args: agy ? "pnpm test -- frost" : { command: "pnpm test -- frost" }, result: TEST_OUTPUT, status: "complete", executionMs: 6_400 },
  ];
  const { result: _result, executionMs: _executionMs, costUsd: _costUsd, ...running } = chatSubagent(harness, "running") as Record<string, unknown>;
  return { ...(live ? running : chatSubagent(harness, "complete")), toolCallId: `${harness}-thinking-${live ? "live" : "settled"}`, calls, thoughts: thoughts(live) };
}

/** The same child as a background job card: the same steps as job rows, with their shared input, output and diff. */
export function thoughtfulJob(harness: "native" | "antigravity", live: boolean): Extract<ProcessJobProjection, { kind: "internal" }> {
  const job = parityJob(harness, !live);
  const recent = [
    { id: "j-read-frost", toolName: "Read", argsSummary: "schedule/frost.ts", resultPreview: FROST_SOURCE, status: "complete" as const, executionMs: 18 },
    { id: "j-read-test", toolName: "Read", argsSummary: "schedule/frost.test.ts", resultPreview: FROST_TEST, status: "complete" as const, executionMs: 16 },
    { id: "j-read-calendar", toolName: "Read", argsSummary: "schedule/calendar.ts", resultPreview: CALENDAR_SOURCE, status: "complete" as const, executionMs: 14 },
    { id: "j-grep", toolName: "Grep", argsSummary: "roundToDay", resultPreview: "schedule/frost.ts:3:  return roundToDay(raw, \"floor\");", status: "complete" as const, executionMs: 64 },
    { id: "j-edit", toolName: "Edit", argsSummary: "schedule/frost.ts", resultPreview: EDITED, diffExcerpt: `- ${BEFORE}\n+ ${AFTER}`, status: "complete" as const, executionMs: 22 },
    { id: "j-bash", toolName: "Bash", argsSummary: "pnpm test -- frost", resultPreview: TEST_OUTPUT, status: "complete" as const, executionMs: 6_400 },
  ];
  return { ...job, jobId: `thinking-${harness}-${live ? "live" : "settled"}`,
    subagentProgress: { ...job.subagentProgress!, toolCalls: recent.length, recent, thoughts: thoughts(live) } };
}
