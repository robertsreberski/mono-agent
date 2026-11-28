import process from "node:process";

import {
  changeUpdatePolicy,
  defaultHostUpdateEnvironment,
  readHostUpdateStatus,
  runHostUpdateCheck,
} from "../../service/update/host-update.js";
import type { HostUpdateEnvironment } from "../../service/update/host-update.js";
import { readApplyJournal, summarizeApplyJournal } from "../../service/update/apply-journal.js";
import type { ApplyOperationSummary } from "../../service/update/apply-journal.js";
import { terminateActiveProcessGroups } from "../../service/update/bounded-process.js";
import { updatePaths } from "../../service/update/policy.js";
import { UPDATE_CHANNELS } from "../../service/update/types.js";
import type { HostUpdateReport, UpdateChannel, UpdateCheckError } from "../../service/update/types.js";

export const UPDATE_USAGE = `Usage: mono-agent update [status] [--json]
       mono-agent update check [--json]
       mono-agent update channel <stable|nightly> [--json]
       mono-agent update console-apply <enable|disable> [--json]
       mono-agent update auto-check <enable|disable> [--json]
`;

type UpdateInvocation =
  | { readonly action: "help" }
  | { readonly action: "status" | "check"; readonly json: boolean }
  | { readonly action: "channel"; readonly channel: UpdateChannel; readonly json: boolean }
  | { readonly action: "console-apply" | "auto-check"; readonly enabled: boolean; readonly json: boolean };

export function parseUpdateArgs(argv: readonly string[]): UpdateInvocation {
  const positionals: string[] = [];
  let json = false;
  for (const token of argv) {
    if (token === "--help" || token === "-h") return { action: "help" };
    if (token === "--json") json = true;
    else if (token.startsWith("-")) throw new Error(`Unsupported update argument: ${token}`);
    else positionals.push(token);
  }
  const [action = "status", value, ...extra] = positionals;
  if (extra.length > 0) throw new Error("Too many update arguments.");
  if (action === "status" || action === "check") {
    if (value !== undefined) throw new Error(`\`update ${action}\` takes no argument.`);
    return { action, json };
  }
  if (action === "channel") {
    if (!(UPDATE_CHANNELS as readonly (string | undefined)[]).includes(value)) {
      throw new Error("`update channel` requires stable or nightly.");
    }
    return { action, channel: value as UpdateChannel, json };
  }
  if (action === "console-apply" || action === "auto-check") {
    if (value !== "enable" && value !== "disable") throw new Error(`\`update ${action}\` requires enable or disable.`);
    return { action, enabled: value === "enable", json };
  }
  throw new Error(`Unknown update subcommand \`${action}\`.`);
}

/**
 * Git children run in their own process groups (so a deadline can end the
 * whole transport), which also detaches them from the terminal's Ctrl-C.
 * Forward SIGINT/SIGTERM to those groups while a check runs; the exit sweep
 * itself is registered by bounded-process on first spawn.
 */
async function withChildGroupForwarding<T>(operation: () => Promise<T>): Promise<T> {
  const onSignal = (signal: NodeJS.Signals): void => {
    terminateActiveProcessGroups();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    return await operation();
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

export async function runUpdateCommand(
  argv: readonly string[],
  environment?: HostUpdateEnvironment,
  write: (text: string) => void = (text) => { process.stdout.write(text); },
): Promise<number> {
  let invocation: UpdateInvocation;
  try {
    invocation = parseUpdateArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (argv.includes("--json")) write(`${JSON.stringify({ ok: false, code: "update_usage", message })}\n`);
    else write(`${message}\n${UPDATE_USAGE}`);
    return 2;
  }
  if (invocation.action === "help") {
    write(UPDATE_USAGE);
    return 0;
  }
  return await withChildGroupForwarding(async () =>
    await executeUpdate(invocation, environment ?? await defaultHostUpdateEnvironment(), write));
}

async function executeUpdate(
  invocation: Exclude<UpdateInvocation, { action: "help" }>,
  env: HostUpdateEnvironment,
  write: (text: string) => void,
): Promise<number> {
  switch (invocation.action) {
    case "status": {
      const report = await readHostUpdateStatus(env, { includeUpdateGuard: true });
      // Read only: a missing or unsafe journal is reported, never created or repaired.
      const applyOperation = summarizeApplyJournal(await readApplyJournal(updatePaths(env.homeDir)));
      write(invocation.json
        ? `${JSON.stringify({ ok: true, operation: "status", ...report, applyOperation })}\n`
        : renderUpdateReport(report) + terminalSafe(renderApplyOperation(applyOperation)));
      return 0;
    }
    case "check": {
      const outcome = await runHostUpdateCheck(env, { trigger: "manual" });
      // Inside the host-wide minimum interval nothing was fetched; the latest result is current.
      const recent = outcome.error?.code === "recently_checked";
      const failed = outcome.error !== null && !recent;
      // The current operation's error is reported separately from the cached status error.
      const checkError = outcome.error === null ? null : {
        code: outcome.error.code,
        message: outcome.error.message,
        ...(outcome.errorDetail === null || recent ? {} : { detail: outcome.errorDetail }),
      };
      const headline = outcome.error === null ? "Update check complete."
        : recent ? outcome.error.message
          : `Update check failed: ${outcome.error.message}${outcome.errorDetail === null ? "" : ` (${outcome.errorDetail})`}`;
      write(invocation.json
        ? `${JSON.stringify({ ok: !failed, operation: "check", checkError, ...outcome.report })}\n`
        : terminalSafe(`${headline}\n`) + renderUpdateReport(outcome.report));
      return failed ? 1 : 0;
    }
    case "channel":
    case "console-apply":
    case "auto-check": {
      try {
        const change = await changeUpdatePolicy(
          env,
          invocation.action === "channel" ? { channel: invocation.channel }
            : invocation.action === "auto-check" ? { autoCheck: invocation.enabled }
              : { allowConsoleApply: invocation.enabled },
        );
        const policy = change.policy;
        if (invocation.json) {
          write(`${JSON.stringify({
            ok: true,
            operation: invocation.action,
            channel: policy.channel,
            sourceKind: policy.sourceKind,
            allowConsoleApply: policy.allowConsoleApply,
            autoCheck: policy.autoCheck !== false,
            enrolled: change.enrolled,
          })}\n`);
        } else if (invocation.action === "channel") {
          write(`Update channel: ${policy.channel}${change.previousChannel === null || change.previousChannel === policy.channel
            ? "" : ` (was ${change.previousChannel})`}.\n`
            + (policy.sourceKind === "npm-install" && policy.channel === "nightly"
              ? "Nightly requires a source checkout (coming with managed clone support).\n" : "")
            + "Nothing was fetched, installed or restarted. Run `mono-agent update check` to refresh.\n");
        } else if (invocation.action === "auto-check") {
          write(`Background update checks by the managed console: ${policy.autoCheck !== false ? "enabled" : "disabled"}.\n`
            + "When enabled, the console checks shortly after it starts and then about every 6 hours; each check makes\n"
            + "outbound requests to the trusted git upstream and the npm registry. Nothing is installed or restarted.\n");
        } else {
          write(`Console-triggered apply: ${policy.allowConsoleApply ? "enabled" : "disabled"}.\n`
            + "Applying updates is not available in this version; this only records the host's choice.\n");
        }
        return 0;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        write(invocation.json ? `${JSON.stringify({ ok: false, operation: invocation.action, code: "update_policy_failed", message })}\n`
          : terminalSafe(`${message}\n`));
        return 1;
      }
    }
  }
}

export function renderUpdateReport(report: HostUpdateReport): string {
  const { status, detail } = report;
  const lines: string[] = [];
  const channelNote = status.channelSource === "policy" ? "" : " (default for this install)";
  lines.push(`Channel: ${status.channel}${channelNote}`);
  if (detail.enrollmentDetail !== undefined) lines.push(`Policy: ${detail.enrollmentDetail}`);
  if (detail.lastErrorDetail !== undefined) lines.push(`Last error detail: ${detail.lastErrorDetail}`);
  const install = status.install;
  const version = install.packageVersion === null ? "unknown version" : `@mono-agent/app ${install.packageVersion}`;
  if (install.sourceKind === "existing-checkout") {
    lines.push(`Install: source checkout ${detail.checkoutRoot ?? detail.packageRoot} (${version})`);
  } else if (install.sourceKind === "npm-install") {
    lines.push(`Install: npm package ${detail.packageRoot} (${version})`);
  } else {
    lines.push(`Install: unsupported (${detail.unsupportedReason ?? "unknown layout"})`);
  }
  const build = install.build;
  if (build.state === "attested") {
    lines.push(`Built: ${build.commit} (${build.sourceState}, ${build.completedAt})`);
  } else if (build.state === "unattested") {
    lines.push(build.reason === "building"
      ? "Built: unattested (a provenance build is in progress)"
      : `Built: unattested (${build.reason} build provenance marker)`);
  }

  if (detail.updateHold !== undefined) {
    const holds = {
      absent: "not present", present: "present for this checkout", "other-checkout": "present for a different checkout",
      unreadable: "unreadable or unsafe",
    };
    lines.push(`Update hold: ${holds[detail.updateHold]}`);
    if (detail.updateHold !== "absent") {
      lines.push("  Scheduled recovery stays off the checkout while held. If no apply is running, the next apply clears the hold once its updater is proven ended.");
    }
  }

  if (status.target === null) {
    lines.push(status.lastCheckedAt === null ? "Target: not checked yet — run `mono-agent update check`." : "Target: none for this channel");
  } else {
    const target = status.target;
    const name = target.channel === "nightly" ? "origin/main" : target.ref;
    const withheld = status.availability === null ? " (last known; not compared — see stale reason)" : "";
    lines.push(`Target: ${name}${target.commit === undefined ? "" : ` ${target.commit}`}${withheld}`);
  }
  if (status.availability !== null) lines.push(`Status: ${availabilityLine(status)}`);
  const rollout = status.rollout.restart;
  if (rollout.state === "target_not_built") lines.push("Rollout: the target is not built in this install yet.");
  else if (rollout.state === "restart_pending") {
    lines.push(`Rollout: the target is built; ${String(rollout.needsRestart)} owned service${rollout.needsRestart === 1 ? "" : "s"} still run${rollout.needsRestart === 1 ? "s" : ""} a different build and need${rollout.needsRestart === 1 ? "s" : ""} a restart.`);
  } else if (rollout.state === "on_target") lines.push("Rollout: every owned running service runs the target.");
  else if (rollout.state === "unknown") lines.push(`Rollout: the target is built; ${String(rollout.unknown)} owned service build${rollout.unknown === 1 ? " is" : "s are"} unknown.`);
  const changes = status.changes;
  if (changes?.kind === "commits") {
    lines.push(`Changes (${changes.from.slice(0, 12)}..${changes.to.slice(0, 12)}, ${String(changes.total)} commit${changes.total === 1 ? "" : "s"}):`);
    for (const commit of changes.commits) lines.push(`  ${commit.commit.slice(0, 12)} ${commit.subject}`);
    if (changes.truncated) lines.push(`  … ${String(changes.total - changes.commits.length)} more not shown`);
  } else if (changes?.kind === "release-notes") {
    lines.push(`Release notes (${changes.version}, ${changes.source === "changelog-at-tag" ? "CHANGELOG.md at tag" : "GitHub release"}):`);
    for (const line of changes.text.split("\n")) lines.push(`  ${line}`);
    if (changes.truncated) lines.push("  … notes truncated");
  } else if (changes?.kind === "unavailable") {
    lines.push(`Changes: ${changes.reason}`);
  }
  lines.push(`Last checked: ${status.lastCheckedAt ?? "never"}${staleLine(status.staleReason, status.error)}`);

  lines.push(status.inventory === "unsupported"
    ? "Services: service inventory is supported on macOS launchd only."
    : status.services.length === 0 ? "Services: none installed" : "Services:");
  for (const service of status.services) {
    const serviceDetail = detail.services.find((entry) => entry.id === service.id);
    const loaded = service.loaded === null ? "load state unknown" : service.loaded ? "loaded" : "not loaded";
    lines.push(`  ${service.displayName} [${service.ownership}${service.ownershipEvidence === "loaded" ? ", live"
      : service.ownershipEvidence === "on-disk" ? ", on disk" : ""}] ${loaded} — ${service.ownershipReason}`);
    lines.push(`      running: ${runningLine(service.runningBuild)}${service.needsRestart ? " — needs restart" : ""}`);
    if (serviceDetail?.controllerCliPath !== undefined) lines.push(`      controller: ${serviceDetail.controllerCliPath}`);
  }
  lines.push(`Console apply: ${status.allowConsoleApply ? "enabled" : "disabled"}`);
  lines.push(`Background checks: ${status.autoCheck ? "enabled (managed console, about every 6 hours)" : "disabled"}`);
  lines.push(`Apply: unavailable — ${status.apply.reasons[0]?.message ?? "not available"}`);
  return terminalSafe(`${lines.join("\n")}\n`);
}

/** One additive block: the last or pending apply operation recorded in the journal. */
export function renderApplyOperation(summary: ApplyOperationSummary): string {
  if (summary.state === "none") return "Last apply operation: none\n";
  if (summary.state === "unreadable") {
    return `Last apply operation: unreadable — ${summary.detail ?? "the apply journal could not be read"}\n`;
  }
  const lines = [
    `${summary.state === "terminal" ? "Last" : "Pending"} apply operation: ${summary.operationId ?? "unknown"}`
      + ` — ${summary.state === "terminal" ? summary.result ?? "finished" : summary.state}`
      + ` (last phase ${summary.lastPhase ?? "unknown"} at ${summary.updatedAt ?? "unknown"})`,
  ];
  for (const service of summary.services ?? []) lines.push(`  ${service.id}: ${service.state}`);
  if (summary.state === "terminal" && summary.detail !== undefined) lines.push(`  detail: ${summary.detail}`);
  if (summary.state === "terminal" && summary.result === "failed" && summary.lastFailedStep !== undefined) {
    lines.push("  The checkout was left where the build stopped, with an invalid build marker; running services were not touched.");
    lines.push("  Recover by running apply again (it rebuilds in place) or by running `pnpm install --frozen-lockfile && pnpm run build` in the checkout.");
  }
  if (summary.state === "submitting" || (summary.state === "terminal" && summary.result === "failed")) {
    lines.push("  runner log: ~/.mono-agent/updates/apply-runner.log");
  }
  return `${lines.join("\n")}\n`;
}

/** Strip terminal controls (except newlines) and bidi overrides from anything printed. */
function terminalSafe(text: string): string {
  return text
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/gu, "")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "");
}

function runningLine(build: HostUpdateReport["status"]["services"][number]["runningBuild"]): string {
  if (build.state === "unknown") {
    return build.reason === "not_running" ? "not running" : build.reason === "no_live_source" ? "unknown (no live trace source for this process)"
      : build.reason === "ambiguous_source" ? "unknown (several trace sources claim this process)" : "unknown";
  }
  const identity = [build.version, build.commit?.slice(0, 12), build.sourceState === "dirty" ? "modified" : undefined]
    .filter((part) => part !== undefined).join(" · ");
  const compared = build.matchesTarget === true ? "on target" : build.matchesInstall === true ? "matches this install"
    : build.matchesInstall === false ? "differs from this install" : "not comparable";
  return `${identity} (${compared})`;
}

function availabilityLine(status: HostUpdateReport["status"]): string {
  const availability = status.availability!;
  switch (availability.state) {
    case "up-to-date":
      return "up to date";
    case "available": {
      const changes = status.changes;
      return changes?.kind === "commits"
        ? `update available — ${String(changes.total)} commit${changes.total === 1 ? "" : "s"} behind`
        : `update available — ${status.target?.version ?? status.target?.ref ?? "newer build"}`;
    }
    default:
      return `${availability.state === "unknown" ? "cannot compare" : "no update offered"} — ${availability.message}`;
  }
}

function staleLine(reason: HostUpdateReport["status"]["staleReason"], error: UpdateCheckError | null): string {
  if (reason === null) return "";
  if (reason === "check_failed") return ` (stale: last check failed at ${error?.at ?? "unknown time"}: ${error?.message ?? "unknown error"})`;
  if (reason === "install_changed") return " (stale: this install was rebuilt since; run `mono-agent update check`)";
  if (reason === "inputs_changed") return " (stale: channel, upstream or registry changed since; run `mono-agent update check`)";
  if (reason === "policy_unusable") return " (stale: the update policy does not enroll this install)";
  return "";
}
