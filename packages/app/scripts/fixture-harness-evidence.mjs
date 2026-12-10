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
