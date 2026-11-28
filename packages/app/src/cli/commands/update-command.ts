import process from "node:process";

import {
  changeUpdatePolicy,
  defaultHostUpdateEnvironment,
  readHostUpdateStatus,
  runHostUpdateCheck,
} from "../../service/update/host-update.js";
import type { HostUpdateEnvironment } from "../../service/update/host-update.js";
import { UPDATE_CHANNELS } from "../../service/update/types.js";
import type { HostUpdateReport, UpdateChannel, UpdateCheckError } from "../../service/update/types.js";

export const UPDATE_USAGE = `Usage: mono-agent update [status] [--json]
       mono-agent update check [--json]
       mono-agent update channel <stable|nightly> [--json]
       mono-agent update console-apply <enable|disable> [--json]
`;

type UpdateInvocation =
  | { readonly action: "help" }
  | { readonly action: "status" | "check"; readonly json: boolean }
  | { readonly action: "channel"; readonly channel: UpdateChannel; readonly json: boolean }
  | { readonly action: "console-apply"; readonly enabled: boolean; readonly json: boolean };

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
  if (action === "console-apply") {
    if (value !== "enable" && value !== "disable") throw new Error("`update console-apply` requires enable or disable.");
    return { action, enabled: value === "enable", json };
  }
  throw new Error(`Unknown update subcommand \`${action}\`.`);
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
  const env = environment ?? await defaultHostUpdateEnvironment();
  switch (invocation.action) {
    case "status": {
      const report = await readHostUpdateStatus(env);
      write(invocation.json ? `${JSON.stringify({ ok: true, operation: "status", ...report })}\n` : renderUpdateReport(report));
      return 0;
    }
    case "check": {
      const outcome = await runHostUpdateCheck(env);
      write(invocation.json
        ? `${JSON.stringify({ ok: outcome.error === null, operation: "check", ...outcome.report })}\n`
        : `${outcome.error === null ? "Update check complete." : `Update check failed: ${outcome.error.message}`}\n`
          + renderUpdateReport(outcome.report));
      return outcome.error === null ? 0 : 1;
    }
    case "channel":
    case "console-apply": {
      try {
        const change = await changeUpdatePolicy(
          env,
          invocation.action === "channel" ? { channel: invocation.channel } : { allowConsoleApply: invocation.enabled },
        );
        const policy = change.policy;
        if (invocation.json) {
          write(`${JSON.stringify({
            ok: true,
            operation: invocation.action,
            channel: policy.channel,
            sourceKind: policy.sourceKind,
            allowConsoleApply: policy.allowConsoleApply,
            enrolled: change.enrolled,
          })}\n`);
        } else if (invocation.action === "channel") {
          write(`Update channel: ${policy.channel}${change.previousChannel === null || change.previousChannel === policy.channel
            ? "" : ` (was ${change.previousChannel})`}.\n`
            + (policy.sourceKind === "npm-install" && policy.channel === "nightly"
              ? "Nightly requires a source checkout (coming with managed clone support).\n" : "")
            + "Nothing was fetched, installed or restarted. Run `mono-agent update check` to refresh.\n");
        } else {
          write(`Console-triggered apply: ${policy.allowConsoleApply ? "enabled" : "disabled"}.\n`
            + "Applying updates is not available in this version; this only records the host's choice.\n");
        }
        return 0;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        write(invocation.json ? `${JSON.stringify({ ok: false, operation: invocation.action, code: "update_policy_failed", message })}\n`
          : `${message}\n`);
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
    lines.push(`Built: unattested (${build.reason} build provenance marker)`);
  }

  if (status.target === null) {
    lines.push(status.lastCheckedAt === null ? "Target: not checked yet — run `mono-agent update check`." : "Target: none for this channel");
  } else {
    const target = status.target;
    const name = target.channel === "nightly" ? "origin/main" : target.ref;
    lines.push(`Target: ${name}${target.commit === undefined ? "" : ` ${target.commit}`}`);
  }
  if (status.availability !== null) lines.push(`Status: ${availabilityLine(status)}`);
  if (status.rollout.targetBuilt === true) {
    lines.push("Rollout: the target is built in this install; running services' builds are not reported yet.");
  }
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
    lines.push(`  ${service.displayName} [${service.ownership}] ${loaded} — ${service.ownershipReason}`);
    if (serviceDetail?.controllerCliPath !== undefined) lines.push(`      controller: ${serviceDetail.controllerCliPath}`);
  }
  lines.push(`Console apply: ${status.allowConsoleApply ? "enabled" : "disabled"}`);
  lines.push(`Apply: unavailable — ${status.apply.reasons[0]?.message ?? "not available"}`);
  return `${lines.join("\n")}\n`;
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
  return "";
}
