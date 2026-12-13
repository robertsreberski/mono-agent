#!/usr/bin/env node
// Offline, paired comparison of a harness change from explicitly listed run
// records. Developer tool only: it reads the manifest named on the command line
// and the run summaries that manifest lists, never scans directories, never
// contacts a provider, and projects only bounded structured fields. Prompts,
// arguments, paths, run/conversation/session ids, model names, raw errors and
// other free text never reach the report, including error messages.
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const MANIFEST_SCHEMA = "mono-agent.harness-comparison.v1";
export const REPORT_SCHEMA = "mono-agent.harness-comparison-report.v1";
const ARMS = ["baseline", "candidate"];
const SLUG = /^[a-z0-9][a-z0-9._-]{0,47}$/u;
const MAX_TRIALS = 2000;
const MAX_RUNS_PER_TRIAL = 50;
const SMALL_SAMPLE = 5;
// Mirrors KNOWN_ARTIFACT_FAILURE_KINDS in packages/observability/src/summary-schema.ts
// (parity-tested). Anything else is reported as a bounded "unclassified_*" label.
export const KNOWN_FAILURE_KINDS = Object.freeze([
  "provider_unavailable", "provider_unavailable_exhausted", "provider_auth", "skipped_capability_mismatch",
  "context_limit", "usage_limit", "process_death", "runtime_error", "cancelled", "cancelled_user",
  "cancelled_stale", "cancelled_shutdown", "cancelled_signal",
]);
// Mirrors RuntimeToolLifecycleTerminalState in packages/turn/src/contracts/events.ts.
export const TOOL_STATES = Object.freeze(["success", "rejected", "error", "exit_nonzero", "timeout", "signal", "cancelled", "interrupted"]);
const STATUSES = ["running", "succeeded", "failed", "cancelled", "interrupted"];
const TOKEN_FIELDS = ["input", "cacheRead", "cacheWrite", "output"];

class ManifestError extends Error {}
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const price = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const bump = (histogram, key, by = 1) => { histogram[key] = (histogram[key] ?? 0) + by; };
const sumOrNull = (values) => values.some((value) => value === null) ? null : values.reduce((sum, value) => sum + value, 0);
const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const round = (value, digits = 6) => value === null ? null : Number(value.toFixed(digits));

/**
 * Same precedence as recordedCost() in packages/observability/src/recorded-cost.ts
 * (parity-tested): an explicit unknown never falls through to a lower-priority
 * price, and absence is not $0. Inference spend only; upkeep receipts are separate.
 */
export function runCost(summary) {
  const cost = isRecord(summary.cost) ? summary.cost : {};
  const usage = isRecord(summary.usage) ? summary.usage : {};
  for (const [record, key, knownKey] of [[cost, "cumulativeUsd", "knownCostUsd"], [cost, "totalUsd", "knownUsd"], [usage, "cost_usd", "known_cost_usd"]]) {
    if (record[key] === null) {
      const known = price(record[knownKey]) ?? price(usage.known_cost_usd);
      return { total: null, ...(known === undefined ? {} : { known }) };
    }
    const total = price(record[key]);
    if (total !== undefined) return { total };
  }
  return { total: undefined };
}

export function parseManifest(raw) {
  if (!isRecord(raw)) throw new ManifestError("Invalid manifest: expected a JSON object.");
  if (raw.schema !== MANIFEST_SCHEMA) throw new ManifestError(`Invalid manifest: schema must be "${MANIFEST_SCHEMA}".`);
  const arms = { baseline: "baseline", candidate: "candidate" };
  if (raw.arms !== undefined) {
    if (!isRecord(raw.arms)) throw new ManifestError("Invalid manifest: arms must be an object.");
    for (const arm of ARMS) {
      if (raw.arms[arm] === undefined) continue;
      if (typeof raw.arms[arm] !== "string" || !SLUG.test(raw.arms[arm])) throw new ManifestError(`Invalid manifest: arms.${arm} must be a lowercase slug.`);
      arms[arm] = raw.arms[arm];
    }
  }
  if (!Array.isArray(raw.trials) || raw.trials.length === 0 || raw.trials.length > MAX_TRIALS) {
    throw new ManifestError(`Invalid manifest: trials must be a non-empty array of at most ${MAX_TRIALS}.`);
  }
  const trials = raw.trials.map((trial, index) => {
    const field = (name) => new ManifestError(`Invalid manifest: trials[${index}].${name}`);
    if (!isRecord(trial)) throw new ManifestError(`Invalid manifest: trials[${index}] must be an object.`);
    if (typeof trial.case !== "string" || !SLUG.test(trial.case)) throw field("case must be a lowercase slug (a-z, 0-9, '.', '_', '-'; max 48).");
    if (!ARMS.includes(trial.arm)) throw field("arm must be \"baseline\" or \"candidate\".");
    const repeat = trial.repeat ?? 1;
    if (!Number.isSafeInteger(repeat) || repeat < 1) throw field("repeat must be a positive integer.");
    if (!Array.isArray(trial.runs) || trial.runs.length === 0 || trial.runs.length > MAX_RUNS_PER_TRIAL
      || !trial.runs.every((path) => typeof path === "string" && path.endsWith(".summary.json"))) {
      throw field(`runs must list 1-${MAX_RUNS_PER_TRIAL} paths ending in .summary.json.`);
    }
    if (trial.verdict !== undefined && trial.verdict !== null && trial.verdict !== "pass" && trial.verdict !== "fail") {
      throw field("verdict must be \"pass\", \"fail\" or null.");
    }
    return { index, case: trial.case, arm: trial.arm, repeat, runs: trial.runs, verdict: trial.verdict ?? null };
  });
  return { arms, trials };
}

function projectEvents(events) {
  const tools = { calls: 0, errors: 0, states: {} };
  const delegation = { calls: 0, detached: 0 };
  let toolDefinitionCount = null;
  for (const event of events) {
    if (!isRecord(event)) continue;
    if (event.type === "tool_timing") {
      tools.calls += 1;
      if (event.is_error === true) tools.errors += 1;
      const state = isRecord(event.tool_lifecycle) ? event.tool_lifecycle.state : undefined;
      bump(tools.states, TOOL_STATES.includes(state) ? state : "unknown");
      if (event.name === "Agent") delegation.calls += 1;
      // A detached child owns independent accounting; its spend is never folded into this run.
      if ((event.name === "Agent" || event.name === "AgentManage") && event.code === "background_started") delegation.detached += 1;
    } else if (event.type === "prompt_cache_diagnostic" && (event.phase === undefined || event.phase === "assistant")) {
      const definitions = count(event.toolDefinitionCount);
      if (definitions !== null) toolDefinitionCount = Math.max(toolDefinitionCount ?? 0, definitions);
    }
  }
  return { tools, delegation, toolDefinitionCount };
}

async function readEvents(path) {
  let text;
  try { text = await readFile(path, "utf8"); } catch { return { state: "missing" }; }
  const events = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { return { state: "malformed" }; }
  }
  return { state: "available", ...projectEvents(events) };
}

function blockerFor(summary) {
  if (summary.status === "succeeded") return null;
  if (KNOWN_FAILURE_KINDS.includes(summary.failureKind)) return summary.failureKind;
  return `unclassified_${summary.status}`;
}

async function readRun(path) {
  let text;
  try { text = await readFile(path, "utf8"); } catch { return { problem: "missing_summary" }; }
  let summary;
  try { summary = JSON.parse(text); } catch { return { problem: "malformed_summary" }; }
  if (!isRecord(summary) || typeof summary.runId !== "string" || summary.runId.length === 0
    || !STATUSES.includes(summary.status) || !(typeof summary.durationMs === "number" && Number.isFinite(summary.durationMs) && summary.durationMs >= 0)) {
    return { problem: "malformed_summary" };
  }
  if (summary.status === "running") return { problem: "incomplete_run", runId: summary.runId };
  const usage = isRecord(summary.usage) ? summary.usage : {};
  const capabilities = isRecord(summary.capabilitiesUsed) ? summary.capabilitiesUsed : {};
  const diagnostics = isRecord(summary.diagnostics) ? summary.diagnostics : {};
  const nonEmpty = (value) => typeof value === "string" && value.length > 0 ? value : null;
  return {
    runId: summary.runId,
    status: summary.status,
    blocker: blockerFor(summary),
    durationMs: summary.durationMs,
    tokens: {
      input: count(usage.input_tokens), cacheRead: count(usage.cache_read_tokens),
      cacheWrite: count(usage.cache_write_tokens ?? usage.cache_creation_tokens), output: count(usage.output_tokens),
    },
    cost: runCost(summary),
    upkeep: (Array.isArray(summary.upkeepAccounting) && summary.upkeepAccounting.length > 0) || summary.upkeepAccountingPartial === true,
    failoverAttempts: Array.isArray(summary.failoverHistory) ? summary.failoverHistory.length : 0,
    subagentInvoked: typeof capabilities.subagent_invoked === "boolean" ? capabilities.subagent_invoked : null,
    toolSchemaTokensEstimate: count(diagnostics.context_tool_schema_tokens),
    // Compared for equality only; never emitted.
    route: nonEmpty(summary.model) === null ? null : `${summary.model}\u0000${nonEmpty(summary.effort) ?? ""}`,
    events: await readEvents(path.replace(/\.summary\.json$/u, ".events.jsonl")),
  };
}

function aggregateTrial(trial, runs) {
  const final = runs.at(-1);
  const eventsKnown = runs.every((run) => run.events.state === "available");
  const fromEvents = (pick) => eventsKnown ? runs.reduce((sum, run) => sum + pick(run.events), 0) : null;
  const blockers = {};
  for (const run of runs) if (run.blocker) bump(blockers, run.blocker);
  const toolStates = {};
  if (eventsKnown) for (const run of runs) for (const [state, n] of Object.entries(run.events.tools.states)) bump(toolStates, state, n);
  const delegationCalls = fromEvents((events) => events.delegation.calls);
  const detachedDelegations = fromEvents((events) => events.delegation.detached);
  const delegationObserved = delegationCalls > 0 || runs.some((run) => run.subagentInvoked === true || (run.events.state === "available" && run.events.delegation.calls > 0))
    ? true : delegationCalls === 0 ? false : null;
  const toolErrors = fromEvents((events) => events.tools.errors);
  const earlierFailures = runs.slice(0, -1).filter((run) => run.status !== "succeeded").length;
  const failoverAttempts = runs.reduce((sum, run) => sum + run.failoverAttempts, 0);
  const adversity = earlierFailures > 0 || failoverAttempts > 0 || toolErrors > 0 ? true : toolErrors === 0 ? false : null;
  const recovery = final.status !== "succeeded" ? "not_recovered" : adversity === true ? "recovered" : adversity === false ? "none_needed" : "unknown";
  const priced = runs.every((run) => run.cost.total !== undefined && run.cost.total !== null);
  const explicitUnknown = runs.some((run) => run.cost.total === null);
  const knownFloor = runs.reduce((sum, run) => sum + (run.cost.total ?? run.cost.known ?? 0), 0);
  const estimates = runs.map((run) => run.toolSchemaTokensEstimate).filter((value) => value !== null);
  const definitions = eventsKnown ? runs.map((run) => run.events.toolDefinitionCount).filter((value) => value !== null) : [];
  const routes = runs.map((run) => run.route);
  return {
    verdict: trial.verdict,
    runCount: runs.length,
    runtime: final.status,
    failedRuns: runs.filter((run) => run.status !== "succeeded").length,
    blockers,
    recovery,
    failoverAttempts,
    delegation: { observed: delegationObserved, calls: delegationCalls, detached: detachedDelegations },
    tools: { calls: fromEvents((events) => events.tools.calls), errors: toolErrors, states: eventsKnown ? toolStates : null },
    eventsAvailable: eventsKnown,
    durationMs: runs.reduce((sum, run) => sum + run.durationMs, 0),
    tokens: Object.fromEntries(TOKEN_FIELDS.map((field) => [field, sumOrNull(runs.map((run) => run.tokens[field]))])),
    cost: priced
      ? { state: "priced", usd: round(runs.reduce((sum, run) => sum + run.cost.total, 0)) }
      : { state: explicitUnknown ? "unknown" : "missing", usd: null, knownFloorUsd: round(knownFloor) },
    upkeepRuns: runs.filter((run) => run.upkeep).length,
    toolSchemaTokensEstimate: estimates.length ? Math.max(...estimates) : null,
    toolDefinitionCount: definitions.length ? Math.max(...definitions) : null,
    _route: routes.includes(null) ? null : [...new Set(routes)].sort().join("\u0001"),
  };
}

function qualityTransition(before, after) {
  if (before === null || after === null) return "unknown";
  if (before === after) return before === "pass" ? "both_pass" : "both_fail";
  return after === "pass" ? "improved" : "regressed";
}

function armSummary(rows) {
  const verdicts = rows.map((row) => row.verdict).filter((value) => value !== null);
  const blockers = {}; const recovery = {}; const delegation = { observed: 0, notObserved: 0, unknown: 0 };
  for (const row of rows) {
    for (const [key, n] of Object.entries(row.blockers)) bump(blockers, key, n);
    bump(recovery, row.recovery);
    if (row.delegation.observed === true) delegation.observed += 1;
    else if (row.delegation.observed === false) delegation.notObserved += 1;
    else delegation.unknown += 1;
  }
  const withEvents = rows.filter((row) => row.eventsAvailable);
  const estimates = rows.map((row) => row.toolSchemaTokensEstimate).filter((value) => value !== null);
  const definitions = rows.map((row) => row.toolDefinitionCount).filter((value) => value !== null);
  const durations = rows.map((row) => row.durationMs);
  return {
    trials: rows.length,
    verdictPass: verdicts.filter((value) => value === "pass").length,
    verdictKnown: verdicts.length,
    runtimeSucceeded: rows.filter((row) => row.runtime === "succeeded").length,
    blockers, recovery,
    delegation: { ...delegation,
      calls: withEvents.reduce((sum, row) => sum + row.delegation.calls, 0),
      detached: withEvents.reduce((sum, row) => sum + row.delegation.detached, 0),
      eventCoverage: withEvents.length },
    tools: { calls: withEvents.reduce((sum, row) => sum + row.tools.calls, 0), errors: withEvents.reduce((sum, row) => sum + row.tools.errors, 0), eventCoverage: withEvents.length },
    durationMs: { total: durations.reduce((sum, value) => sum + value, 0), median: median(durations) },
    cost: {
      priced: rows.filter((row) => row.cost.state === "priced").length,
      unknown: rows.filter((row) => row.cost.state === "unknown").length,
      missing: rows.filter((row) => row.cost.state === "missing").length,
    },
    upkeepRuns: rows.reduce((sum, row) => sum + row.upkeepRuns, 0),
    toolSchemaTokensEstimate: { median: median(estimates), coverage: estimates.length },
    toolDefinitionCount: { median: median(definitions), coverage: definitions.length },
  };
}

function matchedTotals(pairs, pick) {
  const matched = pairs.filter((pair) => pick(pair.baseline) !== null && pick(pair.candidate) !== null);
  const baseline = matched.reduce((sum, pair) => sum + pick(pair.baseline), 0);
  const candidate = matched.reduce((sum, pair) => sum + pick(pair.candidate), 0);
  return { pairs: matched.length, baseline: round(baseline), candidate: round(candidate), delta: matched.length ? round(candidate - baseline) : null };
}

export async function compareHarnessTrials({ manifest: manifestPath } = {}) {
  if (typeof manifestPath !== "string" || manifestPath.length === 0) throw new ManifestError("A --manifest path is required; nothing is scanned by default.");
  let text;
  try { text = await readFile(resolve(manifestPath), "utf8"); } catch { throw new ManifestError("Manifest is unreadable."); }
  let raw;
  try { raw = JSON.parse(text); } catch { throw new ManifestError("Manifest is not valid JSON."); }
  const { arms, trials } = parseManifest(raw);
  const base = dirname(resolve(manifestPath));

  const trialProblems = new Map(trials.map((trial) => [trial.index, new Set()]));
  const loaded = new Map();
  const pathOwners = new Map();
  const runOwners = new Map();
  for (const trial of trials) {
    const runs = [];
    for (const listed of trial.runs) {
      const path = isAbsolute(listed) ? listed : resolve(base, listed);
      pathOwners.set(path, [...(pathOwners.get(path) ?? []), trial.index]);
      const run = await readRun(path);
      if (run.runId) runOwners.set(run.runId, [...(runOwners.get(run.runId) ?? []), trial.index]);
      if (run.problem) trialProblems.get(trial.index).add(run.problem);
      else {
        if (run.events.state === "malformed") trialProblems.get(trial.index).add("malformed_events");
        runs.push(run);
      }
    }
    loaded.set(trial.index, runs);
  }
  // A run listed twice (same file or same recorded run) would be counted twice.
  for (const owners of [...pathOwners.values(), ...runOwners.values()]) {
    if (owners.length > 1) for (const owner of owners) trialProblems.get(owner).add("duplicate_run");
  }

  const keys = new Map();
  for (const trial of trials) {
    const key = JSON.stringify([trial.case, trial.repeat]);
    const entry = keys.get(key) ?? { case: trial.case, repeat: trial.repeat, baseline: [], candidate: [] };
    entry[trial.arm].push(trial);
    keys.set(key, entry);
  }
  const exclusions = {};
  const warnings = {};
  const pairs = [];
  for (const entry of [...keys.values()].sort((a, b) => a.case < b.case ? -1 : a.case > b.case ? 1 : a.repeat - b.repeat)) {
    const reasons = new Set();
    for (const arm of ARMS) {
      if (entry[arm].length === 0) reasons.add("unpaired");
      if (entry[arm].length > 1) reasons.add("duplicate_trial");
      for (const trial of entry[arm]) for (const problem of trialProblems.get(trial.index)) {
        if (problem === "malformed_events") bump(warnings, problem); else reasons.add(problem);
      }
    }
    const comparable = reasons.size === 0;
    for (const reason of reasons) bump(exclusions, reason);
    const sides = comparable
      ? Object.fromEntries(ARMS.map((arm) => [arm, aggregateTrial(entry[arm][0], loaded.get(entry[arm][0].index))]))
      : { baseline: null, candidate: null };
    pairs.push({
      case: entry.case, repeat: entry.repeat, comparable, exclusionReasons: [...reasons].sort(),
      ...(comparable ? {
        quality: qualityTransition(sides.baseline.verdict, sides.candidate.verdict),
        routeMatched: sides.baseline._route === null || sides.candidate._route === null ? null : sides.baseline._route === sides.candidate._route,
      } : {}),
      ...sides,
    });
  }
  for (const pair of pairs) for (const arm of ARMS) if (pair[arm]) delete pair[arm]._route;

  const complete = pairs.filter((pair) => pair.comparable);
  const quality = { improved: 0, regressed: 0, both_pass: 0, both_fail: 0, unknown: 0 };
  for (const pair of complete) quality[pair.quality] += 1;
  const tokensOf = (field) => (side) => side.tokens[field];
  const summary = {
    baseline: armSummary(complete.map((pair) => pair.baseline)),
    candidate: armSummary(complete.map((pair) => pair.candidate)),
    quality,
    regressedCases: complete.filter((pair) => pair.quality === "regressed").map((pair) => `${pair.case}#${pair.repeat}`),
    routeMismatchPairs: complete.filter((pair) => pair.routeMatched === false).length,
    routeUnknownPairs: complete.filter((pair) => pair.routeMatched === null).length,
    costUsd: matchedTotals(complete, (side) => side.cost.usd),
    billableTokens: Object.fromEntries(TOKEN_FIELDS.map((field) => [field, matchedTotals(complete, tokensOf(field))])),
    durationMs: matchedTotals(complete, (side) => side.durationMs),
  };
  const caveats = [
    "Observational comparison of recorded runs; differences are not proof that the harness change caused them.",
    "Verdicts come from the manifest's independent acceptance checks; runtime status is reported separately and is not quality.",
    "Costs and billable tokens are summed only over pairs known on both arms; unknown or missing cost is never treated as $0.",
    "Run totals already include synchronous (foreground) child spend; list only top-level runs so nothing is counted twice.",
    "Tool-schema tokens are the runtime's per-request size estimate, not billed tokens.",
  ];
  const detached = summary.baseline.delegation.detached + summary.candidate.delegation.detached;
  if (detached > 0) caveats.push(`${detached} detached delegation(s) observed: their spend and duration are excluded, with no attribution.`);
  const upkeep = summary.baseline.upkeepRuns + summary.candidate.upkeepRuns;
  if (upkeep > 0) caveats.push(`${upkeep} run(s) carried upkeep receipts; upkeep spend is excluded from inference cost.`);
  if (summary.routeMismatchPairs > 0) caveats.push(`${summary.routeMismatchPairs} pair(s) ran on different model/effort routes; treat those deltas as confounded.`);
  if (complete.length < SMALL_SAMPLE) caveats.push(`Only ${complete.length} complete pair(s): too few to generalize; add repeats.`);
  return {
    schema: REPORT_SCHEMA,
    arms,
    coverage: { trials: trials.length, keys: pairs.length, completePairs: complete.length, excludedPairs: pairs.length - complete.length, exclusions, warnings },
    summary,
    pairs,
    caveats,
  };
}

export function formatComparison(report) {
  const v = (value) => value === null || value === undefined ? "?" : String(value);
  const usd = (value) => value === null || value === undefined ? "?" : value.toFixed(4);
  const seconds = (ms) => ms === null || ms === undefined ? "?" : (ms / 1000).toFixed(1);
  const hist = (record) => Object.keys(record).length ? Object.entries(record).sort(([a], [b]) => a < b ? -1 : 1).map(([key, n]) => `${key}=${n}`).join(" ") : "none";
  const signed = (value, format) => value === null ? "?" : `${value >= 0 ? "+" : ""}${format(value)}`;
  const { arms, coverage, summary: s } = report;
  const b = s.baseline; const c = s.candidate;
  const lines = [
    `Harness comparison (offline, observational): baseline=${arms.baseline} vs candidate=${arms.candidate}`,
    `Pairs: ${coverage.completePairs} complete of ${coverage.keys} case/repeat keys (${coverage.trials} trials); excluded: ${hist(coverage.exclusions)}; warnings: ${hist(coverage.warnings)}`,
    "",
    "Known outcomes (independent verdicts):",
    `  pass: baseline ${b.verdictPass}/${b.verdictKnown} known, candidate ${c.verdictPass}/${c.verdictKnown} known; ${hist(s.quality)}`,
    `  regressions: ${s.regressedCases.length ? s.regressedCases.join(", ") : "none"}`,
    "Runtime (run status, not quality):",
    `  succeeded: baseline ${b.runtimeSucceeded}/${b.trials}, candidate ${c.runtimeSucceeded}/${c.trials}`,
    `  blockers by run: baseline ${hist(b.blockers)}; candidate ${hist(c.blockers)}`,
    `  recovery: baseline ${hist(b.recovery)}; candidate ${hist(c.recovery)}`,
    "Delegation observed (trials yes/no/unknown; Agent calls; detached):",
    `  baseline ${b.delegation.observed}/${b.delegation.notObserved}/${b.delegation.unknown}; calls ${b.delegation.calls}; detached ${b.delegation.detached} (event coverage ${b.delegation.eventCoverage}/${b.trials})`,
    `  candidate ${c.delegation.observed}/${c.delegation.notObserved}/${c.delegation.unknown}; calls ${c.delegation.calls}; detached ${c.delegation.detached} (event coverage ${c.delegation.eventCoverage}/${c.trials})`,
    `Tool calls (errors): baseline ${b.tools.calls} (${b.tools.errors}), candidate ${c.tools.calls} (${c.tools.errors}); event coverage ${b.tools.eventCoverage}/${b.trials} and ${c.tools.eventCoverage}/${c.trials}`,
    `Duration s (sum of run durations over ${s.durationMs.pairs} pairs): baseline ${seconds(s.durationMs.baseline)}, candidate ${seconds(s.durationMs.candidate)}, delta ${signed(s.durationMs.delta, seconds)}; median per trial ${seconds(b.durationMs.median)} vs ${seconds(c.durationMs.median)}`,
    `Cost USD over ${s.costUsd.pairs} pairs priced on both arms: baseline ${usd(s.costUsd.baseline)}, candidate ${usd(s.costUsd.candidate)}, delta ${signed(s.costUsd.delta, usd)}`,
    `  unpriced trials: baseline unknown=${b.cost.unknown} missing=${b.cost.missing}; candidate unknown=${c.cost.unknown} missing=${c.cost.missing}`,
    `Billable tokens (pairs known on both arms) input/cacheRead/cacheWrite/output: baseline ${TOKEN_FIELDS.map((f) => v(s.billableTokens[f].baseline)).join("/")}, candidate ${TOKEN_FIELDS.map((f) => v(s.billableTokens[f].candidate)).join("/")} (pairs ${TOKEN_FIELDS.map((f) => s.billableTokens[f].pairs).join("/")})`,
    `Estimated tool-schema tokens per request (not billed): median baseline ${v(b.toolSchemaTokensEstimate.median)} (${b.toolSchemaTokensEstimate.coverage}/${b.trials}), candidate ${v(c.toolSchemaTokensEstimate.median)} (${c.toolSchemaTokensEstimate.coverage}/${c.trials}); tool definitions median ${v(b.toolDefinitionCount.median)} (${b.toolDefinitionCount.coverage}/${b.trials}) vs ${v(c.toolDefinitionCount.median)} (${c.toolDefinitionCount.coverage}/${c.trials})`,
    `Route (model/effort) mismatched pairs: ${s.routeMismatchPairs}; unknown: ${s.routeUnknownPairs}`,
    "",
    "case#repeat | verdict b->c | runtime b->c | delegation calls b->c | tool errors b->c | duration s b->c | cost USD b->c",
  ];
  const cost = (side) => side.cost.state === "priced" ? usd(side.cost.usd) : `${side.cost.state}(>=${usd(side.cost.knownFloorUsd)})`;
  for (const pair of report.pairs) {
    const id = `${pair.case}#${pair.repeat}`;
    if (!pair.comparable) { lines.push(`${id} | excluded: ${pair.exclusionReasons.join(", ")}`); continue; }
    const { baseline: pb, candidate: pc } = pair;
    lines.push(`${id} | ${v(pb.verdict)}->${v(pc.verdict)} (${pair.quality}) | ${pb.runtime}->${pc.runtime} | ${v(pb.delegation.calls)}->${v(pc.delegation.calls)} | ${v(pb.tools.errors)}->${v(pc.tools.errors)} | ${seconds(pb.durationMs)}->${seconds(pc.durationMs)} | ${cost(pb)}->${cost(pc)}`);
  }
  lines.push("", ...report.caveats.map((caveat) => `Note: ${caveat}`));
  return lines.join("\n");
}

const USAGE = "Usage: compare-harness-trials.mjs --manifest path [--json]";
async function main(argv) {
  let manifest; let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--json") json = true;
    else if (argv[index] === "--manifest" && argv[index + 1] && !argv[index + 1].startsWith("--") && manifest === undefined) manifest = argv[++index];
    else throw new ManifestError(USAGE);
  }
  if (manifest === undefined) throw new ManifestError(USAGE);
  const report = await compareHarnessTrials({ manifest });
  process.stdout.write(`${json ? JSON.stringify(report, null, 2) : formatComparison(report)}\n`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // Only fixed, script-authored messages are printed; unexpected errors are not echoed.
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof ManifestError ? error.message : "Comparison failed unexpectedly."}\n`);
    process.exitCode = 1;
  });
}
