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
// Strip binary floating-point noise from final sums only; sub-cent prices keep 12 significant digits.
const clean = (value) => value === null ? null : Number(value.toPrecision(12));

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

const DELEGATION_TOOLS = ["Agent", "AgentManage"];

// Event metrics are counts of positive evidence. They are exact only when the
// companion is complete; otherwise they remain lower bounds and no negative
// claim ("no delegation", "no tool errors") is made from them.
function projectEvents(events) {
  const tools = { calls: 0, errors: 0, states: {} };
  const delegation = { launches: 0, detached: 0, failedAttempts: 0 };
  let toolDefinitionCount = null;
  let malformed = false;
  for (const event of events) {
    if (!isRecord(event)) { malformed = true; continue; }
    if (event.type === "tool_timing") {
      if (typeof event.name !== "string" || typeof event.is_error !== "boolean") { malformed = true; continue; }
      const state = isRecord(event.tool_lifecycle) ? event.tool_lifecycle.state : undefined;
      const known = TOOL_STATES.includes(state);
      // A failed terminal state (e.g. exit_nonzero) can carry is_error:false; count each call once.
      const failed = event.is_error || (known && state !== "success");
      tools.calls += 1;
      if (failed) tools.errors += 1;
      bump(tools.states, known ? state : "unknown");
      if (!DELEGATION_TOOLS.includes(event.name)) continue;
      // A refused or failed delegation call is an attempt, not a proven launch.
      if (failed) { delegation.failedAttempts += 1; continue; }
      const detached = event.code === "background_started";
      // Agent starts a child; AgentManage only continues one unless it receipts a detached start.
      if (event.name === "Agent" || detached) delegation.launches += 1;
      // A detached child owns independent accounting; its spend is never folded into this run.
      if (detached) delegation.detached += 1;
    } else if (event.type === "prompt_cache_diagnostic" && (event.phase === undefined || event.phase === "assistant")) {
      const definitions = count(event.toolDefinitionCount);
      if (definitions !== null) toolDefinitionCount = Math.max(toolDefinitionCount ?? 0, definitions);
    }
  }
  return { tools, delegation, toolDefinitionCount, malformed };
}

async function readEvents(path, recordedCount) {
  let text;
  try { text = await readFile(path, "utf8"); } catch { return { state: "missing_events" }; }
  const events = [];
  let unparsable = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { unparsable = true; }
  }
  const { malformed, ...projection } = projectEvents(events);
  const state = unparsable || malformed ? "malformed_events"
    : recordedCount !== null && recordedCount !== events.length ? "event_count_mismatch" : "complete";
  return { state, ...projection };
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
  const nonEmpty = (value) => typeof value === "string" && value.length > 0;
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
    // Compared for equality only; never emitted. Missing model or effort is unknown.
    route: nonEmpty(summary.model) && nonEmpty(summary.effort) ? `${summary.model}\u0000${summary.effort}` : null,
    events: await readEvents(path.replace(/\.summary\.json$/u, ".events.jsonl"), count(summary.eventCount)),
  };
}

function aggregateTrial(trial, runs) {
  const final = runs.at(-1);
  const eventsComplete = runs.every((run) => run.events.state === "complete");
  const evidence = (pick) => runs.reduce((sum, run) => sum + (run.events.state === "missing_events" ? 0 : pick(run.events)), 0);
  const blockers = {};
  for (const run of runs) if (run.blocker) bump(blockers, run.blocker);
  const toolStates = {};
  for (const run of runs) for (const [state, n] of Object.entries(run.events.tools?.states ?? {})) bump(toolStates, state, n);
  const launches = evidence((events) => events.delegation.launches);
  const detached = evidence((events) => events.delegation.detached);
  const toolErrors = evidence((events) => events.tools.errors);
  const delegationObserved = launches > 0 || runs.some((run) => run.subagentInvoked === true) ? true : eventsComplete ? false : null;
  const earlierFailures = runs.slice(0, -1).filter((run) => run.status !== "succeeded").length;
  const failoverAttempts = runs.reduce((sum, run) => sum + run.failoverAttempts, 0);
  const adversity = earlierFailures > 0 || failoverAttempts > 0 || toolErrors > 0 ? true : eventsComplete ? false : null;
  const recovery = final.status !== "succeeded" ? "not_recovered" : adversity === true ? "recovered" : adversity === false ? "none_needed" : "unknown";
  const priced = runs.every((run) => typeof run.cost.total === "number");
  const explicitUnknown = runs.some((run) => run.cost.total === null);
  const knownFloor = runs.reduce((sum, run) => sum + (run.cost.total ?? run.cost.known ?? 0), 0);
  // Parent receipts include foreground children only; detached spend is never attributed here.
  const scope = detached > 0 ? "parent_only" : eventsComplete ? "complete" : "unverified";
  const estimates = runs.map((run) => run.toolSchemaTokensEstimate).filter((value) => value !== null);
  const definitions = runs.map((run) => run.events.toolDefinitionCount ?? null).filter((value) => value !== null);
  const routes = runs.map((run) => run.route);
  return {
    verdict: trial.verdict,
    runCount: runs.length,
    runtime: final.status,
    failedRuns: runs.filter((run) => run.status !== "succeeded").length,
    blockers,
    recovery,
    failoverAttempts,
    // When eventsComplete is false, event counts are lower bounds from the readable events.
    eventsComplete,
    delegation: { observed: delegationObserved, launches, detached, failedAttempts: evidence((events) => events.delegation.failedAttempts) },
    tools: { calls: evidence((events) => events.tools.calls), errors: toolErrors, states: toolStates },
    durationMs: runs.reduce((sum, run) => sum + run.durationMs, 0),
    tokens: Object.fromEntries(TOKEN_FIELDS.map((field) => [field, sumOrNull(runs.map((run) => run.tokens[field]))])),
    cost: priced
      ? { state: "priced", usd: runs.reduce((sum, run) => sum + run.cost.total, 0), scope }
      : { state: explicitUnknown ? "unknown" : "missing", usd: null, knownFloorUsd: knownFloor, scope },
    upkeepRuns: runs.filter((run) => run.upkeep).length,
    // Largest per-request estimate across the trial's runs (one request's overhead, not a run total).
    toolSchemaTokensMaxPerRequest: estimates.length ? Math.max(...estimates) : null,
    toolDefinitionsMaxPerRequest: definitions.length ? Math.max(...definitions) : null,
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
  const total = (pick) => rows.reduce((sum, row) => sum + pick(row), 0);
  const estimates = rows.map((row) => row.toolSchemaTokensMaxPerRequest).filter((value) => value !== null);
  const definitions = rows.map((row) => row.toolDefinitionsMaxPerRequest).filter((value) => value !== null);
  const durations = rows.map((row) => row.durationMs);
  const costs = (key, value) => rows.filter((row) => row.cost[key] === value).length;
  return {
    trials: rows.length,
    verdictPass: verdicts.filter((value) => value === "pass").length,
    verdictKnown: verdicts.length,
    runtimeSucceeded: rows.filter((row) => row.runtime === "succeeded").length,
    blockers, recovery,
    // Event counts are exact only for the eventsComplete trials; the rest contribute lower bounds.
    eventsComplete: rows.filter((row) => row.eventsComplete).length,
    delegation: { ...delegation, launches: total((row) => row.delegation.launches), detached: total((row) => row.delegation.detached), failedAttempts: total((row) => row.delegation.failedAttempts) },
    tools: { calls: total((row) => row.tools.calls), errors: total((row) => row.tools.errors) },
    durationMs: { total: total((row) => row.durationMs), median: median(durations) },
    cost: { priced: costs("state", "priced"), unknown: costs("state", "unknown"), missing: costs("state", "missing"), parentOnly: costs("scope", "parent_only"), unverifiedScope: costs("scope", "unverified") },
    upkeepRuns: total((row) => row.upkeepRuns),
    toolSchemaTokensMaxPerRequest: { medianOfTrials: median(estimates), coverage: estimates.length },
    toolDefinitionsMaxPerRequest: { medianOfTrials: median(definitions), coverage: definitions.length },
  };
}

// Totals only over pairs where both arms know the value; with no such pair every total is unknown, not 0.
function matchedTotals(pairs, pick) {
  const matched = pairs.filter((pair) => pick(pair.baseline) !== null && pick(pair.candidate) !== null);
  if (!matched.length) return { pairs: 0, baseline: null, candidate: null, delta: null };
  const baseline = matched.reduce((sum, pair) => sum + pick(pair.baseline), 0);
  const candidate = matched.reduce((sum, pair) => sum + pick(pair.candidate), 0);
  return { pairs: matched.length, baseline: clean(baseline), candidate: clean(candidate), delta: clean(candidate - baseline) };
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
  const trialWarnings = new Map(trials.map((trial) => [trial.index, []]));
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
        if (run.events.state !== "complete") trialWarnings.get(trial.index).push(run.events.state);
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
      for (const trial of entry[arm]) {
        for (const problem of trialProblems.get(trial.index)) reasons.add(problem);
        for (const warning of trialWarnings.get(trial.index)) bump(warnings, warning);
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

  const complete = pairs.filter((pair) => pair.comparable);
  const quality = { improved: 0, regressed: 0, both_pass: 0, both_fail: 0, unknown: 0 };
  for (const pair of complete) quality[pair.quality] += 1;
  const tokensOf = (field) => (side) => side.tokens[field];
  // Cost deltas need a price on both arms and no unattributed (detached or unverifiable) spend.
  const comparableCost = (side) => side.cost.state === "priced" && side.cost.scope === "complete" ? side.cost.usd : null;
  const summary = {
    baseline: armSummary(complete.map((pair) => pair.baseline)),
    candidate: armSummary(complete.map((pair) => pair.candidate)),
    quality,
    regressedCases: complete.filter((pair) => pair.quality === "regressed").map((pair) => `${pair.case}#${pair.repeat}`),
    routeMismatchPairs: complete.filter((pair) => pair.routeMatched === false).length,
    routeUnknownPairs: complete.filter((pair) => pair.routeMatched === null).length,
    costUsd: matchedTotals(complete, comparableCost),
    billableTokens: Object.fromEntries(TOKEN_FIELDS.map((field) => [field, matchedTotals(complete, tokensOf(field))])),
    durationMs: matchedTotals(complete, (side) => side.durationMs),
  };
  for (const pair of complete) for (const arm of ARMS) {
    delete pair[arm]._route;
    pair[arm].cost = { ...pair[arm].cost, ...(pair[arm].cost.usd === null ? { knownFloorUsd: clean(pair[arm].cost.knownFloorUsd) } : { usd: clean(pair[arm].cost.usd) }) };
  }
  const caveats = [
    "Observational comparison of recorded runs; differences are not proof that the harness change caused them.",
    "Verdicts come from the manifest's independent acceptance checks; runtime status is reported separately and is not quality.",
    "Cost and token deltas use only pairs known on both arms; unknown or missing cost is never treated as $0, and a pair-less total is unknown.",
    "Cost is the parent runs' receipts, which include foreground children. Pairs with detached launches (parent-only) or incomplete events (unverified) are left out of the cost delta.",
    "Duration is parent run time; idle gaps and detached work are excluded.",
    "Tool-schema tokens are the runtime's per-request size estimate (largest request per trial), not billed tokens.",
  ];
  if (Object.keys(warnings).length) caveats.push("Some event companions were missing, malformed or did not match the recorded event count; their counts are lower bounds and no negative delegation, tool-error or cost-scope claim is made.");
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
  const usd = (value) => value === null || value === undefined ? "?" : String(value);
  const seconds = (ms) => ms === null || ms === undefined ? "?" : (ms / 1000).toFixed(1);
  const hist = (record) => Object.keys(record).length ? Object.entries(record).sort(([a], [b]) => a < b ? -1 : 1).map(([key, n]) => `${key}=${n}`).join(" ") : "none";
  const signed = (value, format) => value === null ? "?" : `${value >= 0 ? "+" : ""}${format(value)}`;
  const { arms, coverage, summary: s } = report;
  const b = s.baseline; const c = s.candidate;
  // ">=" marks a lower bound: some trials lacked a complete event companion.
  const atLeast = (arm, value) => `${arm.eventsComplete < arm.trials ? ">=" : ""}${value}`;
  const matched = (totals, format, unit = "") => totals.pairs === 0
    ? "unknown (no pair known on both arms)"
    : `baseline ${format(totals.baseline)}${unit}, candidate ${format(totals.candidate)}${unit}, delta ${signed(totals.delta, format)}${unit} over ${totals.pairs} pair(s)`;
  const lines = [
    `Harness comparison (offline, observational): baseline=${arms.baseline} vs candidate=${arms.candidate}`,
    `Pairs: ${coverage.completePairs} complete of ${coverage.keys} case/repeat keys (${coverage.trials} trials); excluded: ${hist(coverage.exclusions)}; event warnings (runs): ${hist(coverage.warnings)}`,
    "",
    "Known outcomes (independent verdicts):",
    `  pass: baseline ${b.verdictPass}/${b.verdictKnown} known, candidate ${c.verdictPass}/${c.verdictKnown} known; ${hist(s.quality)}`,
    `  regressions: ${s.regressedCases.length ? s.regressedCases.join(", ") : "none"}`,
    "Runtime (run status, not quality):",
    `  succeeded: baseline ${b.runtimeSucceeded}/${b.trials}, candidate ${c.runtimeSucceeded}/${c.trials}`,
    `  blockers by run: baseline ${hist(b.blockers)}; candidate ${hist(c.blockers)}`,
    `  recovery: baseline ${hist(b.recovery)}; candidate ${hist(c.recovery)}`,
    `Event evidence complete: baseline ${b.eventsComplete}/${b.trials}, candidate ${c.eventsComplete}/${c.trials}`,
    "Delegation observed (trials yes/no/unknown):",
    ...[["baseline", b], ["candidate", c]].map(([name, arm]) => `  ${name} ${arm.delegation.observed}/${arm.delegation.notObserved}/${arm.delegation.unknown}; launches ${atLeast(arm, arm.delegation.launches)}; detached ${atLeast(arm, arm.delegation.detached)}; failed attempts ${atLeast(arm, arm.delegation.failedAttempts)}`),
    `Tool calls (failed): baseline ${atLeast(b, b.tools.calls)} (${atLeast(b, b.tools.errors)}), candidate ${atLeast(c, c.tools.calls)} (${atLeast(c, c.tools.errors)})`,
    `Parent run duration: ${matched(s.durationMs, seconds, "s")}; median per trial ${seconds(b.durationMs.median)}s vs ${seconds(c.durationMs.median)}s`,
    `Cost USD (priced, complete scope): ${matched(s.costUsd, usd)}`,
    `  not comparable: baseline unknown=${b.cost.unknown} missing=${b.cost.missing} parent-only=${b.cost.parentOnly} unverified=${b.cost.unverifiedScope}; candidate unknown=${c.cost.unknown} missing=${c.cost.missing} parent-only=${c.cost.parentOnly} unverified=${c.cost.unverifiedScope}`,
    ...TOKEN_FIELDS.map((field) => `Billable ${field} tokens: ${matched(s.billableTokens[field], v)}`),
    `Estimated tool-schema tokens, largest request per trial (not billed): median baseline ${v(b.toolSchemaTokensMaxPerRequest.medianOfTrials)} (${b.toolSchemaTokensMaxPerRequest.coverage}/${b.trials}), candidate ${v(c.toolSchemaTokensMaxPerRequest.medianOfTrials)} (${c.toolSchemaTokensMaxPerRequest.coverage}/${c.trials})`,
    `Tool definitions, largest request per trial: median baseline ${v(b.toolDefinitionsMaxPerRequest.medianOfTrials)} (${b.toolDefinitionsMaxPerRequest.coverage}/${b.trials}), candidate ${v(c.toolDefinitionsMaxPerRequest.medianOfTrials)} (${c.toolDefinitionsMaxPerRequest.coverage}/${c.trials})`,
    `Route (model/effort): mismatched pairs ${s.routeMismatchPairs}; unknown ${s.routeUnknownPairs}`,
    "",
    "case#repeat | verdict b->c | runtime b->c | launches b->c | failed tools b->c | duration s b->c | cost USD b->c",
  ];
  const lower = (side, value) => `${side.eventsComplete ? "" : ">="}${value}`;
  const cost = (side) => {
    const amount = side.cost.state === "priced" ? usd(side.cost.usd) : `${side.cost.state}(>=${usd(side.cost.knownFloorUsd)})`;
    return side.cost.scope === "complete" ? amount : `${amount} ${side.cost.scope.replace("_", "-")}`;
  };
  for (const pair of report.pairs) {
    const id = `${pair.case}#${pair.repeat}`;
    if (!pair.comparable) { lines.push(`${id} | excluded: ${pair.exclusionReasons.join(", ")}`); continue; }
    const { baseline: pb, candidate: pc } = pair;
    lines.push(`${id} | ${v(pb.verdict)}->${v(pc.verdict)} (${pair.quality}) | ${pb.runtime}->${pc.runtime} | ${lower(pb, pb.delegation.launches)}->${lower(pc, pc.delegation.launches)} | ${lower(pb, pb.tools.errors)}->${lower(pc, pc.tools.errors)} | ${seconds(pb.durationMs)}->${seconds(pc.durationMs)} | ${cost(pb)}->${cost(pc)}`);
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
