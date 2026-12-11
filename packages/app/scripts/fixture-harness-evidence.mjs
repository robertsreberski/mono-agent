// Pure evidence helpers for fixture-update-apply-harness.mjs (no I/O).
// Strict evidence fails a run; informational evidence is printed only.

import { createHash } from "node:crypto";

/** Loaded labels in the mono-agent namespaces (agents, their helpers, console, console helper, updater). */
export function isMonoAgentNamespaceLabel(label) {
  return /^com\.mono-agent\.[^\s]+$/u.test(label)
    || /^com\.mono-agent-maintenance\.[^\s]+$/u.test(label)
    || label === "com.mono-agent-web"
    || label === "com.mono-agent-web-maintenance"
    || label === "com.mono-agent-update";
}

/** `launchctl list` → [{ label, pid }] (pid undefined for "-"). */
export function parseLaunchctlList(stdout) {
  return stdout.split("\n").slice(1).flatMap((line) => {
    const [pid, , label] = line.split("\t");
    if (label === undefined || label.length === 0) return [];
    return [{ label, pid: /^\d+$/u.test(pid ?? "") ? Number(pid) : undefined }];
  });
}

/** Split loaded labels outside the allowlist into strict (namespace, with PIDs) and informational (everything else). */
export function labelEvidence(entries, allowlist) {
  const outside = entries.filter((entry) => !allowlist.includes(entry.label));
  const mono = outside.filter((entry) => isMonoAgentNamespaceLabel(entry.label))
    .map((entry) => ({ label: entry.label, pid: entry.pid }))
    .sort((left, right) => (left.label < right.label ? -1 : left.label > right.label ? 1 : 0));
  const other = outside.filter((entry) => !isMonoAgentNamespaceLabel(entry.label)).map((entry) => entry.label).sort();
  return { mono, other };
}

export function digest(lines) {
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
}

function setDelta(before, after) {
  const left = new Set(before);
  const right = new Set(after);
  return {
    added: [...right].filter((item) => !left.has(item)).length,
    removed: [...left].filter((item) => !right.has(item)).length,
  };
}

/**
 * PIDs are compared only for long-running jobs: main agent labels and the
 * console. Helpers (`com.mono-agent-maintenance.*`, the console helper) and
 * the updater run on a calendar or once, so a helper that happens to run in
 * the window is not a change; those labels are compared by presence only.
 */
export function isPidComparedLabel(label) {
  return /^com\.mono-agent\.[^\s]+$/u.test(label) || label === "com.mono-agent-web";
}

/**
 * Strict: identical mono-agent namespace label set; every PID-compared label
 * (see isPidComparedLabel) keeps its PID: the same PID after, and a label
 * without a PID before still has none after (a stopped agent that became
 * running is a change too); identical real LaunchAgents name/size/mtime
 * listing; identical real ~/.mono-agent top-level name/type listing. Counts only.
 */
export function compareEvidence(before, after) {
  const problems = [];
  const labels = setDelta(before.mono.map((entry) => entry.label), after.mono.map((entry) => entry.label));
  if (labels.added + labels.removed > 0) {
    problems.push(`mono-agent namespace labels: ${String(labels.added)} added, ${String(labels.removed)} removed`);
  }
  const afterPid = new Map(after.mono.map((entry) => [entry.label, entry.pid]));
  // Both directions: PID → other PID or none, and none → PID.
  const changedPids = before.mono.filter((entry) => isPidComparedLabel(entry.label)
    && afterPid.has(entry.label) && afterPid.get(entry.label) !== entry.pid).length;
  if (changedPids > 0) problems.push(`mono-agent namespace labels: ${String(changedPids)} changed PID`);
  for (const [key, name] of [["launchAgents", "real LaunchAgents entries"], ["stateRoot", "real ~/.mono-agent top-level entries"]]) {
    const delta = setDelta(before[key], after[key]);
    if (delta.added + delta.removed > 0) problems.push(`${name}: ${String(delta.added)} added/changed, ${String(delta.removed)} removed/changed`);
  }
  const other = setDelta(before.other, after.other);
  return { problems, informational: { otherLabelsAdded: other.added, otherLabelsRemoved: other.removed } };
}

/**
 * Counts and digests only: the owner's label and file names never enter the
 * output. The strict digest covers what compareEvidence compares: every
 * namespace label, plus the PID of PID-compared labels (main agents and the
 * console). Helper and updater PIDs, and the running count, are informational.
 */
export function summarizeEvidence(snap) {
  const strictLines = snap.mono.map((entry) => (isPidComparedLabel(entry.label)
    ? `${entry.label}\t${entry.pid === undefined ? "-" : String(entry.pid)}`
    : entry.label));
  const compared = snap.mono.filter((entry) => isPidComparedLabel(entry.label));
  return {
    strict: {
      monoAgentNamespaceLabels: { count: snap.mono.length, pidCompared: compared.length, pidComparedRunning: compared.filter((entry) => entry.pid !== undefined).length, digest: digest(strictLines) },
      realLaunchAgentsNamesSizesMtimes: { count: snap.launchAgents.length, digest: digest(snap.launchAgents) },
      realMonoAgentTopLevelNamesTypes: { count: snap.stateRoot.length, digest: digest(snap.stateRoot) },
    },
    informational: {
      otherLoadedGuiLabels: { count: snap.other.length, digest: digest(snap.other) },
      monoAgentNamespaceRunningInclHelpers: snap.mono.filter((entry) => entry.pid !== undefined).length,
    },
  };
}

/**
 * Every console outage in an ordered probe series `{ at, ok, pid? }` (pid is
 * launchd's PID sampled right after a successful probe): the last success
 * before it (and its PID), the first failure, and the first success after it
 * (and its PID). An outage still open at the end has no recovery fields.
 */
export function outagesFromProbes(probes) {
  const outages = [];
  let lastSuccess;
  let open;
  for (const probe of probes) {
    if (probe.ok) {
      if (open !== undefined) {
        outages.push({ ...open, firstSuccessAt: probe.at, pidAfter: probe.pid, downtimeMs: Date.parse(probe.at) - Date.parse(open.firstFailureAt) });
        open = undefined;
      }
      lastSuccess = probe;
    } else if (open === undefined && lastSuccess !== undefined) {
      open = { lastSuccessAt: lastSuccess.at, pidBefore: lastSuccess.pid, firstFailureAt: probe.at };
    }
  }
  if (open !== undefined) outages.push(open);
  return outages;
}

/** Web-maintenance status phases that mean the helper stopped (or was stopping/restoring) the console. */
const HELPER_RESTART_PHASES = new Set(["stopping", "stopped", "rotating", "restoring", "complete"]);

/**
 * Classify each outage: `replacement` when it brackets the journal's
 * `web:launch-boundary`; `web-maintenance-pass` when a sampled helper status
 * shows a stop/rotate/restore pass inside it (±slack) while the helper job was
 * running; otherwise `unexplained` (fails the run).
 */
export function classifyOutages(outages, { launchBoundaryAt, helperStatuses = [], helperRunning = [], slackMs = 5_000 }) {
  const boundary = launchBoundaryAt === undefined ? undefined : Date.parse(launchBoundaryAt);
  return outages.map((outage) => {
    const start = Date.parse(outage.lastSuccessAt) - slackMs;
    const end = (outage.firstSuccessAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(outage.firstSuccessAt)) + slackMs;
    const inside = (at) => { const time = Date.parse(at); return time >= start && time <= end; };
    if (boundary !== undefined && boundary >= Date.parse(outage.lastSuccessAt)
      && (outage.firstSuccessAt === undefined || boundary <= Date.parse(outage.firstSuccessAt))) {
      return { ...outage, explanation: "replacement" };
    }
    const pass = helperStatuses.some((status) => HELPER_RESTART_PHASES.has(status.phase) && inside(status.updatedAt ?? status.at));
    const running = helperRunning.some((sample) => inside(sample.at));
    if (pass && running) return { ...outage, explanation: "web-maintenance-pass" };
    return { ...outage, explanation: "unexplained" };
  });
}

/** Last lines of a text, bounded by line count and bytes, each line passed through `scrub`. */
export function boundedTail(text, scrub, maxLines = 40, maxBytes = 8 * 1024) {
  const lines = text.split("\n").filter((line) => line.length > 0).slice(-maxLines).map((line) => scrub(line));
  while (lines.length > 0 && Buffer.byteLength(lines.join("\n")) > maxBytes) lines.shift();
  return lines;
}

/** `launchctl print` excerpt: only pid, state, last exit code and runs. */
export function printExcerpt(stdout) {
  const field = (name) => new RegExp(`^\\t${name} = (.+)$`, "mu").exec(stdout)?.[1];
  const runs = field("runs");
  const pid = field("pid");
  return {
    ...(pid === undefined ? {} : { pid: Number(pid) }),
    ...(field("state") === undefined ? {} : { state: field("state") }),
    ...(field("last exit code") === undefined ? {} : { lastExit: field("last exit code") }),
    ...(runs === undefined ? {} : { runs: Number(runs) }),
  };
}

const SECRET_KEY = /token|secret|password|api[-_]?key|authorization|cookie/iu;

/** Scrub a parsed JSON value: every string through `scrub`, secret-named keys redacted, depth and size bounded. */
export function scrubJson(value, scrub, depth = 0) {
  if (depth > 6) return "<truncated>";
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.slice(0, 32).map((item) => scrubJson(item, scrub, depth + 1));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).slice(0, 32).map(([key, item]) =>
      [scrub(key), SECRET_KEY.test(key) ? "<redacted>" : scrubJson(item, scrub, depth + 1)]));
  }
  return value;
}

// ---------------------------------------------------------------- phase-5 update proofs

const time = (at) => (typeof at === "string" ? Date.parse(at) : Number.NaN);

function sameBuild(build, expected) {
  return build !== undefined && build !== null && build.version === expected.version
    && build.commit === expected.commit && build.sourceState === "clean";
}

function describeBuild(build) {
  return build === undefined || build === null ? "none" : `${String(build.version)} ${String(build.commit).slice(0, 12)} ${String(build.sourceState)}`;
}

/**
 * The first `mono-agent update` (no options): the BUSY fixture agent was
 * interrupted and restarted onto the candidate, then the console, and the
 * update left nothing behind. Returns one message per failed assertion.
 */
export function evaluateFirstUpdate(input) {
  const problems = [];
  const { journal, candidate, agentLabel } = input;
  const busy = input.busy ?? {};
  if (busy.disposition !== "busy" || busy.pid !== input.oldAgent?.pid || !(busy.counts?.turns >= 1)) {
    problems.push(`the agent was not proven busy before the update (activity ${String(busy.disposition)}, turns ${String(busy.counts?.turns)})`);
  }
  if (journal?.state !== "terminal" || journal.outcome?.result !== "succeeded") {
    problems.push(`the update did not succeed (journal ${String(journal?.state)}, ${String(journal?.outcome?.result)}: ${String(journal?.outcome?.detail ?? "")})`);
  }
  if (journal?.target?.commit !== candidate.commit) problems.push("the journal's target is not the candidate commit");
  const services = journal?.services ?? [];
  const agentIndex = services.findIndex((service) => service.id === agentLabel);
  const webIndex = services.findIndex((service) => service.id === "web");
  const agent = services[agentIndex];
  const web = services[webIndex];
  if (agent?.state !== "new" || agent.wasRunning !== true) {
    problems.push(`the agent is journaled ${String(agent?.state)}${agent?.wasRunning === true ? "" : " without wasRunning"}, not new (was running)`);
  }
  if (agent?.previousPid !== input.oldAgent?.pid || agent?.newPid === undefined || agent.newPid !== input.newAgent?.pid || agent.newPid === input.oldAgent?.pid) {
    problems.push("the agent's journaled PIDs are not the observed old and new worker PIDs");
  }
  if (input.oldAgentAlive !== false) problems.push("the old agent worker process is still alive");
  if (!sameBuild(input.newAgent?.build, candidate)) {
    problems.push(`the new agent worker's manifest is ${describeBuild(input.newAgent?.build)}, not the candidate (clean)`);
  }
  if (web?.state !== "new" || web.newPid === undefined || web.newPid !== input.newConsole?.pid || web.newPid === input.oldConsole?.pid) {
    problems.push(`the console is journaled ${String(web?.state)} with PIDs that are not the observed old and new console PIDs`);
  }
  if (web?.newProcessStartedAt === undefined || web.newProcessStartedAt !== input.newConsole?.startIdentity) {
    problems.push("the answering console is not the incarnation the journal recorded");
  }
  const webRestarting = (journal?.phases ?? []).find((phase) => phase.name === "web:restarting")?.at;
  if (agentIndex < 0 || webIndex < 0 || agentIndex > webIndex || !(time(agent?.updatedAt) <= time(webRestarting))) {
    problems.push("the console was not replaced after the agent");
  }
  const held = input.held ?? [];
  if (held.length === 0) problems.push("no provider stream was held open");
  for (const record of held) {
    if (record.closedBy !== "peer") problems.push(`a held provider stream was closed by ${String(record.closedBy ?? "nobody")}, not by the agent side`);
    else if (!(time(record.closedAt) >= time(input.updateStartedAt)) || !(time(record.closedAt) <= time(agent?.updatedAt))) {
      problems.push("a held provider stream did not end between the update's start and the agent's restart");
    }
  }
  if (!sameBuild(input.servedBuild, candidate)) problems.push(`the console serves ${describeBuild(input.servedBuild)}, not the candidate (clean)`);
  const before = input.appearanceBefore ?? {};
  const after = input.appearanceAfter ?? {};
  if (before.displayName !== input.consoleName || after.displayName !== before.displayName || after.theme !== before.theme) {
    problems.push("the console's appearance changed across the update");
  }
  if (input.holdPresent !== false) problems.push("the update hold was not cleared");
  const attestation = input.attestation ?? {};
  if (attestation.state !== "attested" || attestation.commit !== candidate.commit || attestation.sourceState !== "clean") {
    problems.push(`the checkout's build marker is ${String(attestation.state)} ${String(attestation.commit ?? "").slice(0, 12)}, not attested at the candidate (clean)`);
  }
  if (input.checkoutHead !== candidate.commit) problems.push("the fixture checkout's HEAD is not the candidate commit");
  return problems;
}

/** A second `mono-agent update` with everything on target: "Nothing to do" and no new operation or job. */
export function evaluateNothingToDo(input) {
  const problems = [];
  if (input.exitCode !== 0 || !/Nothing to do:/u.test(input.stdout ?? "")) problems.push(`the second update did not report "Nothing to do" (exit ${String(input.exitCode)})`);
  if (input.operationBefore !== input.operationAfter) problems.push("the second update started a new operation");
  if (input.updaterLoaded !== false) problems.push("an updater job is loaded after the second update");
  return problems;
}

/**
 * `mono-agent update --agent <fixture agent>` onto a second candidate: only
 * the agent is restarted; the console keeps its PID and its build.
 */
export function evaluateSubsetUpdate(input) {
  const problems = [];
  const { journal, candidate, agentLabel } = input;
  if (journal?.state !== "terminal" || journal.outcome?.result !== "succeeded") {
    problems.push(`the --agent update did not succeed (journal ${String(journal?.state)}, ${String(journal?.outcome?.result)}: ${String(journal?.outcome?.detail ?? "")})`);
  }
  if (journal?.operationId === input.previousOperationId) problems.push("the --agent update did not start a new operation");
  if (journal?.target?.commit !== candidate.commit) problems.push("the --agent update's target is not the second candidate");
  const selection = journal?.plan?.selection;
  if (selection?.console !== false || !Array.isArray(selection?.agents) || selection.agents.length !== 1 || selection.agents[0] !== agentLabel) {
    problems.push("the --agent update's plan does not select exactly the fixture agent");
  }
  // Only the selected agent may have been touched.
  for (const other of (journal?.services ?? []).filter((service) => service.kind === "agent" && service.id !== agentLabel)) {
    if (["restarting", "new", "failed"].includes(other.state)) problems.push(`an unselected agent was touched by the --agent update (${String(other.state)})`);
  }
  const agent = (journal?.services ?? []).find((service) => service.id === agentLabel);
  if (agent?.state !== "new" || agent.previousPid !== input.oldAgentPid || agent.newPid !== input.newAgent?.pid || agent.newPid === input.oldAgentPid) {
    problems.push(`the agent is journaled ${String(agent?.state)} with PIDs that are not the observed old and new worker PIDs`);
  }
  if (!sameBuild(input.newAgent?.build, candidate)) {
    problems.push(`the agent's manifest is ${describeBuild(input.newAgent?.build)}, not the second candidate (clean)`);
  }
  const web = (journal?.services ?? []).find((service) => service.id === "web");
  if (web !== undefined && ["restarting", "new", "failed"].includes(web.state)) problems.push(`the console was touched by an --agent update (${String(web.state)})`);
  if (input.consoleAfter?.pid === undefined || input.consoleAfter.pid !== input.consoleBefore?.pid) problems.push("the console's PID changed during the --agent update");
  if (input.consoleAfter?.servedCommit !== input.consoleBefore?.servedCommit) problems.push("the console's served build changed during the --agent update");
  return problems;
}

/**
 * Managed-clone scenario: the hand-made clone at the fixed fixture path was
 * enrolled by its own CLI as the managed clone, trusting the fixture upstream.
 */
export function evaluateManagedCloneEnrollment(input) {
  const problems = [];
  const policy = input.policy;
  if (policy?.sourceKind !== "updater-managed-clone") problems.push(`the clone was enrolled as ${String(policy?.sourceKind)}, not updater-managed-clone`);
  if (policy?.checkoutPath !== input.checkout || policy?.packageRoot !== `${input.checkout}/packages/app`) {
    problems.push("the policy does not bind the clone at its fixed path");
  }
  if (policy?.channel !== "nightly") problems.push(`the clone was enrolled on ${String(policy?.channel)}, not nightly`);
  if (policy?.trustedUpstreams?.length !== 1 || policy.trustedUpstreams[0] !== input.upstream) problems.push("the policy does not trust exactly the fixture upstream");
  return problems;
}

/**
 * Managed-clone scenario, after an update: the clone is on local `main` at
 * the candidate, the plan pinned the managed clone, and it reattached a
 * detached release exactly when one was expected.
 */
export function evaluateManagedCloneBranch(input) {
  const problems = [];
  const plan = input.journal?.plan;
  if (plan?.sourceKind !== "updater-managed-clone") problems.push("the update's plan did not pin the managed clone");
  if (input.expectReattach === true && plan?.reattachMain === undefined) problems.push("the update did not reattach the detached release to main");
  if (input.expectReattach === false && plan?.reattachMain !== undefined) problems.push("the update reattached although the clone was already on main");
  if (input.symbolicRef !== "refs/heads/main") problems.push(`the clone is on ${String(input.symbolicRef ?? "a detached HEAD")}, not local main`);
  if (input.localMain !== input.candidate?.commit) problems.push("the clone's local main is not the candidate commit");
  return problems;
}

/**
 * Managed-clone scenario: a lifecycle command from another CLI on a
 * clone-controlled service was refused with the fixed message, and the
 * service kept running with the same PID.
 */
export function evaluateCloneLifecycleRefusal(input) {
  const problems = [];
  const output = String(input.output ?? "").replace(/\u001b\[[0-9;]*m/gu, "");
  // The refusal exits 1; 0 is a success and anything else (128: killed at the step timeout) is not a refusal.
  if (input.exitCode === 0) problems.push(`${input.what} from another CLI succeeded instead of being refused`);
  else if (input.exitCode !== 1) problems.push(`${input.what} from another CLI exited ${String(input.exitCode)}, not with the refusal's exit code 1`);
  if (!output.includes(input.message)) problems.push(`${input.what} from another CLI did not print the fixed managed-clone refusal`);
  if (input.pidBefore === undefined || input.pidAfter !== input.pidBefore) {
    problems.push(`${input.what} from another CLI changed the service (PID ${String(input.pidBefore)} → ${String(input.pidAfter)})`);
  }
  return problems;
}

/**
 * The console's host-update reply (`GET /api/v1/host/update` or `POST
 * /api/v1/host/update/check`, `WebHostUpdateView`/`WebHostUpdateCheckResult`):
 * `{ update: { state: "ready", status } | { state: "unsupported", reason },
 * checking, checkError? }`. Returns what the console said, including why it
 * has no status, so a transcript never reduces it to "undefined".
 */
export function parseConsoleUpdateView(reply) {
  if (reply?.status !== 200) return { state: "http", detail: `HTTP ${String(reply?.status ?? reply?.error)}${typeof reply?.body?.code === "string" ? ` ${reply.body.code}` : ""}` };
  const body = reply.body;
  const update = body?.update;
  const checkError = body?.checkError ?? null;
  if (update?.state === "ready" && update.status !== null && typeof update.status === "object") {
    return { state: "ready", status: update.status, checking: body.checking === true, checkError };
  }
  if (update?.state === "unsupported") return { state: "unsupported", reason: String(update.reason), checking: body.checking === true, checkError };
  return { state: "malformed", detail: `top-level keys ${JSON.stringify(Object.keys(body ?? {}))}, update.state ${String(update?.state)}` };
}

/**
 * npm-handoff scenarios, before the move: the npm install's status offers
 * the first move (nightly, Update all) against the candidate on `main`.
 * `offer` is `{ checkError, status }` from `update status --json` or the
 * console's check reply.
 */
export function evaluateMoveOffer(input) {
  const problems = [];
  const { offer, candidate } = input;
  // From the console: a reply that carries no status says why, as one problem.
  const view = offer?.view;
  if (view !== undefined && view.state !== "ready") {
    return [view.state === "unsupported"
      ? `the console reports its host update view unsupported (${view.reason}), so it offers nothing`
      : `the console's host update reply is not a status (${view.detail})`];
  }
  if (offer?.checkError !== null && offer?.checkError !== undefined) problems.push(`the npm install's check failed (${String(offer.checkError.code)})`);
  const status = offer?.status;
  if (status?.install?.sourceKind !== "npm-install") problems.push(`the status reports a ${String(status?.install?.sourceKind)} install, not npm-install`);
  if (status?.apply?.mode !== "first-move" || status.apply.available !== true) {
    problems.push(`the status does not offer the first move (mode ${String(status?.apply?.mode)}, available ${String(status?.apply?.available)})`);
  }
  if (status?.target?.channel !== "nightly" || status.target.commit !== candidate?.commit) problems.push("the offered target is not the candidate on nightly main");
  if (typeof status?.lastCheckedAt !== "string") problems.push("the offer has no check time to confirm");
  return problems;
}

/**
 * npm-handoff-console, readiness before Move: with an orphaned controller
 * (the stopped agent's helper records a removed CLI) and an occupied clone
 * location, the console must not offer the move and must list BOTH reasons
 * in fixed, typed text: `inventory_incomplete` naming exactly that service
 * (opaque id) as an orphaned controller, with a next step, and
 * `move_location_occupied`. `forbidden` are strings (fixture paths, raw
 * labels) that must not appear anywhere in the HTTP status.
 */
export function evaluateConsoleBlockers(input) {
  const { view, orphanServiceId, forbidden = [] } = input;
  if (view?.state !== "ready") return [`the console's blocked status is not a status (${String(view?.state)}${view?.detail === undefined ? "" : ` ${view.detail}`})`];
  const problems = [];
  const apply = view.status?.apply;
  if (apply?.available !== false) problems.push("the console offers the move although two blockers exist");
  const reasons = Array.isArray(apply?.reasons) ? apply.reasons : [];
  const inventory = reasons.find((reason) => reason?.code === "inventory_incomplete");
  if (inventory === undefined) problems.push("the console does not list the incomplete roster (inventory_incomplete)");
  else {
    const named = Array.isArray(inventory.services) ? inventory.services.find((service) => service?.id === orphanServiceId) : undefined;
    if (named === undefined) problems.push("the incomplete-roster reason does not name the orphaned service");
    else if (typeof named.reason !== "string" || !named.reason.startsWith("orphaned controller")) problems.push(`the orphaned service's reason is ${JSON.stringify(named.reason)}, not an orphaned controller`);
    if (typeof inventory.remedy !== "string" || inventory.remedy.length === 0) problems.push("the incomplete-roster reason has no next step");
  }
  if (!reasons.some((reason) => reason?.code === "move_location_occupied")) problems.push("the console does not list the occupied clone location (move_location_occupied)");
  if (!isTimestamp(apply?.readinessCheckedAt)) problems.push("the blocked status carries no readinessCheckedAt (readiness was not assessed)");
  const wire = JSON.stringify(view.status ?? {});
  for (const value of forbidden) if (value.length > 0 && wire.includes(value)) problems.push(`the HTTP status contains ${value}`);
  return problems;
}

const isTimestamp = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));

/**
 * npm-handoff-console, after the blockers are fixed: the console really
 * assessed readiness again. Either the POST check's own reply, or a later
 * GET, must carry the candidate with an explicitly empty reasons list and a
 * `readinessCheckedAt` newer than the blocked status's. A stale offer (an
 * old assessment, or none) fails, whatever Apply would later do.
 */
export function evaluateReassessment(input) {
  const { blocked, recheck, offer, candidate } = input;
  const before = blocked?.readinessCheckedAt;
  if (!isTimestamp(before)) return ["the blocked status carries no readinessCheckedAt to compare with"];
  const fresh = (status) => status?.target?.commit === candidate?.commit && Array.isArray(status?.apply?.reasons) && status.apply.reasons.length === 0
    && isTimestamp(status.apply.readinessCheckedAt) && Date.parse(status.apply.readinessCheckedAt) > Date.parse(before);
  if (fresh(recheck) || fresh(offer)) return [];
  const seen = (status) => `${String(status?.apply?.readinessCheckedAt ?? "none")} with ${String(status?.apply?.reasons?.length ?? "no")} reasons`;
  return [`the console offered the move without a readiness assessment newer than the blocked one (${before}): the check carried ${seen(recheck)}, the offer ${seen(offer)}`];
}

const MOVE_PHASES = [
  "running", "handoff:reserved", "handoff:published", "handoff:built", "cutover:preflight",
  "web:restarting", "handoff:commit-intent", "handoff:committed", "terminal",
];

/**
 * npm-handoff scenarios, after the move (on top of evaluateFirstUpdate):
 * the runner came from the npm install (the clone did not exist when it was
 * admitted, and it created the clone), the clone was built before anything
 * stopped, the controllers were rewritten to the clone's CLI, the stopped
 * agent was skipped and stays on npm, the npm install and its `mono-agent`
 * shim are unchanged, and the policy now binds the clone keeping its opt-outs.
 */
export function evaluateHandoff(input) {
  const problems = [];
  const { journal, npm, clone, upstream, release, candidate } = input;
  const plan = journal?.handoff?.plan;
  if (plan === undefined) return ["the operation is not a move to the managed clone (no handoff record)"];
  if (plan.npm?.cliPath !== npm.cliPath || plan.npm?.packageRoot !== npm.packageRoot) problems.push("the move did not record the fixture npm install as its incumbent and runner source");
  if (plan.clone?.repo !== clone.repo || plan.clone?.cliPath !== clone.cliPath) problems.push("the move did not target the fixed managed-clone path");
  const pins = plan.pins ?? {};
  if (pins.endpoint !== upstream) problems.push("the move did not pin the fixture upstream");
  if (pins.mainCommit !== candidate.commit) problems.push("the move did not pin the candidate as main");
  if (pins.tagCommit !== release.commit || pins.installedVersion !== release.version) problems.push("the move did not pin the npm install's release tag as its floor");
  const cohort = (plan.cohort ?? []).map((service) => service.label).sort();
  if (JSON.stringify(cohort) !== JSON.stringify([...input.cohortLabels].sort())) {
    problems.push(`the frozen cohort is ${cohort.join(", ") || "empty"}, not exactly the running agent and the console`);
  }
  if (JSON.stringify(plan.notRunning ?? []) !== JSON.stringify([input.stoppedAgentLabel])) problems.push("the stopped agent was not planned as not running");
  if ((plan.managedElsewhere ?? []).length !== 0) problems.push("the move planned services as managed elsewhere");
  const stopped = (journal.services ?? []).find((service) => service.id === input.stoppedAgentLabel);
  if (stopped?.state !== "not-running") problems.push(`the stopped agent is journaled ${String(stopped?.state)}, not not-running`);

  // Runner origin and build before stop: the journal's own phase order.
  const phases = journal.phases ?? [];
  const positions = MOVE_PHASES.map((name) => phases.findIndex((phase) => phase.name === name));
  const missing = MOVE_PHASES.filter((_, index) => positions[index] < 0);
  if (missing.length > 0) problems.push(`the move's journal lacks ${missing.join(", ")}`);
  else if (positions.some((position, index) => index > 0 && position <= positions[index - 1])) {
    problems.push(`the move's phases are not in the order ${MOVE_PHASES.join(" → ")}`);
  }
  if (input.cloneExistedBefore !== false) problems.push("the managed clone's path existed before the move, so the runner's origin is not proven");

  const controllers = input.controllers ?? {};
  if (controllers.agent !== clone.cliPath) problems.push(`the moved agent's helper names ${String(controllers.agent)} as controller, not the clone's CLI`);
  if (controllers.console !== clone.cliPath) problems.push(`the console's service record names ${String(controllers.console)} as controller, not the clone's CLI`);
  if (controllers.stoppedAgent !== npm.cliPath) problems.push(`the stopped agent's helper names ${String(controllers.stoppedAgent)} as controller, not the npm CLI`);
  if (input.stoppedAgentLoaded !== false) problems.push("the stopped agent was started by the move");

  if (input.npmBefore === undefined || input.npmAfter !== input.npmBefore) problems.push("the npm install's package changed during the move");
  if (input.shimBefore === undefined || input.shimAfter !== input.shimBefore) problems.push("the npm `mono-agent` shim changed during the move");

  problems.push(...evaluateManagedCloneEnrollment({ policy: input.policyAfter, checkout: clone.repo, upstream }).map((problem) => `policy after the move: ${problem}`));
  for (const key of ["allowConsoleApply", "autoCheck"]) {
    if (input.policyAfter?.[key] !== input.policyBefore?.[key]) problems.push(`the move changed the policy's ${key}`);
  }
  if (input.symbolicRef !== "refs/heads/main") problems.push(`the clone is on ${String(input.symbolicRef ?? "a detached HEAD")}, not local main`);
  if (input.cloneHead !== candidate.commit) problems.push("the clone's HEAD is not the candidate commit");
  return problems;
}

/**
 * npm-handoff-console: the same-Origin HTTP driver's check, confirmation and
 * progress polls. The move must be accepted, and the same operation must be
 * followed to success across the console's replacement (a poll answered after
 * the launch boundary), by a console that then reports the managed clone.
 */
export function evaluateConsoleMove(input) {
  const problems = [];
  const { apply, polls = [], journal, launchBoundaryAt } = input;
  if (apply?.status !== 202 || apply.body?.result !== "accepted" || apply.body.operationId !== journal?.operationId) {
    problems.push(`the console did not accept the move as the journaled operation (HTTP ${String(apply?.status)}, ${String(apply?.body?.result ?? apply?.body?.code)})`);
  }
  const ours = polls.filter((poll) => poll.operationId !== undefined && poll.operationId === journal?.operationId);
  const boundary = time(launchBoundaryAt);
  if (!ours.some((poll) => time(poll.at) < boundary && poll.result === "active")) problems.push("no progress poll followed the active move before the console restarted");
  if (!ours.some((poll) => time(poll.at) > boundary)) problems.push("no progress poll reached the same operation after the console restarted");
  const last = ours.at(-1);
  if (last?.result !== "succeeded" || last.kind !== "move") problems.push(`the console's last progress is ${String(last?.kind)} ${String(last?.result)}, not a succeeded move`);
  if (input.sourceKindAfter !== "updater-managed-clone") problems.push(`the console reports a ${String(input.sourceKindAfter)} install after the move, not the managed clone`);
  return problems;
}

/**
 * Which pnpm a fixture build actually ran. Each record is written by the
 * candidate commit's build scripts: `top` by the root build (run by the
 * updater's own pnpm argv) and `nested` by packages/web's build (run by the
 * root build's nested `pnpm -r` through PATH); `pathPnpm` is what a further
 * `pnpm --version` lookup on that PATH ran. Every one must be the expected
 * version; for the updater's private copy each executing pnpm must be the
 * one under `privateRoot`, and otherwise none may be.
 */
export function evaluatePnpmExecution(input) {
  const { records, expectedVersion, privateRoot } = input;
  const problems = [];
  if (!Array.isArray(records) || records.length === 0) return ["no build recorded which pnpm ran it"];
  for (const at of ["top", "nested"]) {
    if (!records.some((record) => record?.at === at)) problems.push(`no ${at}-level pnpm call was recorded`);
  }
  for (const record of records) {
    const agent = typeof record?.userAgent === "string" ? /^pnpm\/(\S+) /u.exec(record.userAgent)?.[1] : undefined;
    if (agent !== expectedVersion) problems.push(`the ${String(record?.at)} build ran under pnpm ${String(agent)}, not ${expectedVersion}`);
    if (record?.pathPnpm !== expectedVersion) problems.push(`a nested \`pnpm\` lookup from the ${String(record?.at)} build ran pnpm ${String(record?.pathPnpm)}, not ${expectedVersion}`);
    const execPath = typeof record?.execPath === "string" ? record.execPath : "";
    const isPrivate = execPath.includes("/.mono-agent/updates/tools/pnpm-");
    if (privateRoot !== undefined && !execPath.startsWith(`${privateRoot}/`)) problems.push(`the ${String(record?.at)} build's pnpm is not the updater's private copy`);
    if (privateRoot === undefined && isPrivate) problems.push(`the ${String(record?.at)} build ran a private pnpm although a compatible host pnpm was expected`);
  }
  return [...new Set(problems)];
}
