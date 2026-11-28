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
 * Strict: identical mono-agent namespace label set; every such label that had
 * a PID before has the same PID after (no PID before ⇒ not compared, helpers
 * run on a calendar); identical real LaunchAgents name/size/mtime listing;
 * identical real ~/.mono-agent top-level name/type listing. Counts only.
 */
export function compareEvidence(before, after) {
  const problems = [];
  const labels = setDelta(before.mono.map((entry) => entry.label), after.mono.map((entry) => entry.label));
  if (labels.added + labels.removed > 0) {
    problems.push(`mono-agent namespace labels: ${String(labels.added)} added, ${String(labels.removed)} removed`);
  }
  const afterPid = new Map(after.mono.map((entry) => [entry.label, entry.pid]));
  const changedPids = before.mono.filter((entry) => entry.pid !== undefined && afterPid.has(entry.label)
    && afterPid.get(entry.label) !== entry.pid).length;
  if (changedPids > 0) problems.push(`mono-agent namespace labels: ${String(changedPids)} changed PID`);
  for (const [key, name] of [["launchAgents", "real LaunchAgents entries"], ["stateRoot", "real ~/.mono-agent top-level entries"]]) {
    const delta = setDelta(before[key], after[key]);
    if (delta.added + delta.removed > 0) problems.push(`${name}: ${String(delta.added)} added/changed, ${String(delta.removed)} removed/changed`);
  }
  const other = setDelta(before.other, after.other);
  return { problems, informational: { otherLabelsAdded: other.added, otherLabelsRemoved: other.removed } };
}

/** Counts and digests only: the owner's label and file names never enter the output. */
export function summarizeEvidence(snap) {
  const monoLines = snap.mono.map((entry) => `${entry.label}\t${entry.pid === undefined ? "-" : String(entry.pid)}`);
  return {
    strict: {
      monoAgentNamespaceLabels: { count: snap.mono.length, running: snap.mono.filter((entry) => entry.pid !== undefined).length, digest: digest(monoLines) },
      realLaunchAgentsNamesSizesMtimes: { count: snap.launchAgents.length, digest: digest(snap.launchAgents) },
      realMonoAgentTopLevelNamesTypes: { count: snap.stateRoot.length, digest: digest(snap.stateRoot) },
    },
    informational: { otherLoadedGuiLabels: { count: snap.other.length, digest: digest(snap.other) } },
  };
}

/**
 * Console downtime from a series of probes `{ at, ok }` (ordered): the last
 * success before the first failure, the first failure, and the first success
 * after it. `undefined` fields mean "not observed".
 */
export function downtimeFromProbes(probes) {
  const firstFailure = probes.findIndex((probe) => !probe.ok);
  if (firstFailure < 0) return { probes: probes.length, firstFailureAt: undefined, firstSuccessAfterFailureAt: undefined };
  const lastSuccessBefore = probes.slice(0, firstFailure).reverse().find((probe) => probe.ok);
  const recovered = probes.slice(firstFailure).find((probe) => probe.ok);
  return {
    probes: probes.length,
    lastSuccessBeforeFailureAt: lastSuccessBefore?.at,
    firstFailureAt: probes[firstFailure].at,
    firstSuccessAfterFailureAt: recovered?.at,
    ...(recovered?.pid === undefined ? {} : { pidAtFirstSuccessAfterFailure: recovered.pid }),
    downtimeMs: recovered === undefined ? undefined : Date.parse(recovered.at) - Date.parse(probes[firstFailure].at),
  };
}
