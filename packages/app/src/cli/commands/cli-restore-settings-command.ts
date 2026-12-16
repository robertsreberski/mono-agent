import { SETTINGS_V2_EFFECT_TEXT, settingsV2WebBackendLabel, type SettingsV2Effect } from "@mono-agent/channel-operator";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import type { SettingsRecovery } from "@mono-agent/web";
import { resolveGlobalTraceRegistryDir } from "../../composition/app-config.js";
import { shellQuote } from "../../service/web/presentation.js";
import { createManagedSettingsController } from "../../service/launchd/managed-settings-controller.js";

interface RestoreSettingsTerminal {
  readonly platform: NodeJS.Platform;
  readonly interactive: boolean;
  readonly output: (message: string) => void;
  readonly error: (message: string) => void;
  readonly confirm: (question: string) => Promise<string>;
  readonly controller: () => Pick<ReturnType<typeof createManagedSettingsController>, "previewOwnerRestore" | "restoreForOwner">;
}

const reasonCopy: Record<Extract<SettingsRecovery, { status: "unavailable" }>["reason"], string> = {
  no_confirmed_save: "There is no confirmed settings save to restore for this configuration.",
  restart_not_attempted: "No restart was requested after the save.",
  restart_refused: "The restart was refused before the agent stopped.",
  worker_running: "The agent or another process still owns this configuration. Stop the worker and check again.",
  down_unverified: "The console could not prove the worker stopped.",
  target_changed: "The managed service or its startup inputs no longer match the retained operation.",
  owner_restore_only: "The managed service is unloaded. Check recovery in the owner terminal.",
  restore_not_done: "The config file was not replaced. Review again before restoring.",
  config_changed: "The config file no longer matches the saved revision.",
  backup_missing: "The one-level backup is missing.",
  backup_invalid: "The backup could not be verified.",
  backup_changed: "The backup changed after the save.",
  credential_setup_unfinished: "Token setup is unfinished. Use mono-agent reconcile-credentials in the owner terminal before restoring settings.",
  prior_invalid: "The previous settings did not pass the guarded restore checks. A legacy listener hostname must be set in the agent folder, not restored here.",
  hold_expired: "The Console recovery window has expired.",
  review_expired: "The restore review expired. Review it again before confirming.",
  automations_changed: "Automations changed this job's pause after Review. Review again to see the current state.",
  already_used: "The recovery slot was already used, or the agent loaded the saved settings.",
  controller_unavailable: "The retained operation or restore could not be confirmed.",
  busy: "Another lifecycle operation is in progress. Check again when it finishes.",
};

function defaultTerminal(): RestoreSettingsTerminal {
  return {
    platform: process.platform,
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    output: (text) => { process.stdout.write(text); },
    error: (text) => { process.stderr.write(text); },
    confirm: async (question) => {
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      try { return await terminal.question(question); } finally { terminal.close(); }
    },
    controller: () => createManagedSettingsController({ registryDir: resolveGlobalTraceRegistryDir(process.env) }),
  };
}

/** Bounded, named values for one Scheduled jobs effect; never prompts, commands or raw milliseconds. */
function cronEffectDetail(effect: SettingsV2Effect): string {
  const more = (shown: number) => effect.count !== undefined && effect.count > shown ? ` And ${effect.count - shown} more.` : "";
  const jobs = effect.names?.length ? ` ${effect.names.join(", ")}${effect.count !== undefined && effect.count > effect.names.length ? ` and ${effect.count - effect.names.length} more` : ""}.` : "";
  const unknown = effect.pauseUnknown ? " Pause state unknown, so Automations may still hold some." : "";
  if (effect.code === "trigger-volume-changed" && effect.volume) {
    return effect.pauseUnknown ? ` Jobs set to run: ${effect.volume.before} → ${effect.volume.after}.${unknown}` : ` Enabled jobs: ${effect.volume.before} → ${effect.volume.after}.`;
  }
  const listed = <T>(changes: readonly { readonly name: string; readonly before?: T; readonly after: T }[] | undefined, show: (value: T) => string) =>
    changes === undefined ? effect.count === undefined ? "" : ` ${effect.count} ${effect.count === 1 ? "job" : "jobs"}.`
      : `${changes.map(({ name, before, after }) => ` ${name}: ${before === undefined ? show(after) : `${show(before)} → ${show(after)}`}.`).join("")}${more(changes.length)}`;
  // Without Automations' state these are configured changes, not proof a job runs.
  const configured = effect.pauseUnknown ? " Pause state unknown." : "";
  if (effect.code === "trigger-schedule-changed") return `${listed(effect.schedules, ({ expression, timezone }) => `${expression} (${timezone})`)}${configured}`;
  if (effect.code === "notification-destination-changed") return `${listed(effect.targets, (target) => target.kind === "off" ? "Off" : target.kind === "inherited" ? "Inherited" : target.label)}${configured}`;
  if (effect.code === "trigger-route-changed") return `${listed(effect.routes, ({ model, effort }) => `${model ?? "the agent's model"}${effort === undefined ? "" : `, ${effort} effort`}`)}${configured}`;
  if (effect.code === "cron-override-retained") {
    const state = effect.override === "paused" ? "Paused in Automations" : effect.override === "resumed" ? "Resumed in Automations" : "Paused or resumed in Automations";
    return `${jobs} ${state}${effect.removed ? "; the state stays recorded for the removed job IDs" : ""}. Nothing here clears it.`;
  }
  return `${jobs}${effect.pauseUnknown ? " Pause state unknown." : ""}`;
}

/** Bounded, named values for one Webhook endpoints effect; never prompts or raw milliseconds. */
function endpointEffectDetail(effect: SettingsV2Effect): string {
  const more = (shown: number) => effect.count !== undefined && effect.count > shown ? ` And ${effect.count - shown} more.` : "";
  const listed = <T>(changes: readonly { readonly name: string; readonly before?: T; readonly after: T }[] | undefined, show: (value: T) => string) =>
    changes === undefined ? effect.count === undefined ? "" : ` ${effect.count} ${effect.count === 1 ? "endpoint" : "endpoints"}.`
      : `${changes.map(({ name, before, after }) => ` ${name}: ${before === undefined ? show(after) : `${show(before)} → ${show(after)}`}.`).join("")}${more(changes.length)}`;
  const answer = (mode: "sync" | "async") => mode === "sync" ? "while the caller waits" : "later";
  switch (effect.code) {
    case "builtin-endpoint-changed": return effect.builtin === "returns" ? " /webhook/invoke accepts requests again." : " /webhook/invoke stops accepting requests.";
    case "endpoint-path-changed": return listed(effect.paths, (path) => path);
    case "endpoint-mode-changed": return listed(effect.modes, answer);
    case "notification-destination-changed": return listed(effect.targets, (target) => target.kind === "off" ? "Off" : target.kind === "inherited" ? "Inherited" : target.label);
    case "trigger-route-changed": return listed(effect.routes, ({ model, effort }) => `${model ?? "the agent's model"}${effort === undefined ? "" : `, ${effort} effort`}`);
    case "trigger-volume-changed": return effect.volume === undefined ? "" : ` Accepting endpoints: ${effect.volume.before} → ${effect.volume.after}.`;
    default: return effect.names?.length ? ` ${effect.names.join(", ")}${effect.count !== undefined && effect.count > effect.names.length ? ` and ${effect.count - effect.names.length} more` : ""}.` : "";
  }
}

export async function runRestoreSettings(path: string, terminal: RestoreSettingsTerminal = defaultTerminal()): Promise<number> {
  if (terminal.platform !== "darwin" || !terminal.interactive) {
    terminal.error("Settings recovery requires the owner terminal on macOS. Nothing was changed.\n");
    return 1;
  }
  const controller = terminal.controller();
  let candidate;
  try { candidate = await controller.previewOwnerRestore(path); }
  catch { terminal.error(`${reasonCopy.controller_unavailable} Nothing was changed.\n`); return 1; }
  if (candidate === undefined || candidate.review.status !== "ready") {
    terminal.error(`${reasonCopy[candidate?.review.status === "unavailable" ? candidate.review.reason : "no_confirmed_save"]} Nothing was changed.\n`);
    return 1;
  }
  const { review } = candidate;
  terminal.output(`Restore the exact settings saved before ${review.savedAt}. This consumes the single Undo slot and does not start the agent.\n`);
  if (review.effects.length) {
    terminal.output("What undoing allows:\n");
    for (const effect of review.effects) {
      const configured = effect.start === undefined ? undefined : ({ "trigger-schedule-changed": "The configured schedule changes.", "trigger-route-changed": "The configured model route changes.",
        "notification-destination-changed": "The configured result destination changes.", "endpoint-path-changed": "The configured endpoint path changes.",
        "endpoint-mode-changed": "The configured answer mode changes.", "preflight-armed": "A folder job has a check before running. The check runs a command when the job runs.",
      } as Partial<Record<SettingsV2Effect["code"], string>>)[effect.code];
      const message = effect.code === "ollama-credential-required" && effect.strict === true
        ? "Web search is unavailable until a key is bound." : SETTINGS_V2_EFFECT_TEXT[effect.code];
      const channels = { telegram: "Telegram", slack: "Slack", webhook: "Webhook", "openai-api": "OpenAI-compatible API", cron: "Scheduled jobs", "webhook-endpoints": "Webhook endpoints", helpers: "Background work" } as const;
      const start = effect.start === "managed" ? " · Next managed start" : effect.start === "shell" ? " · This run only" : "";
      if (effect.channel === "webhook-endpoints") {
        const lead = effect.code === "interaction-starts-run" ? "A Webhook endpoint can start work." : effect.code === "notification-destination-changed" ? "Webhook endpoint results go to a different destination."
          : effect.code === "trigger-route-changed" ? "A Webhook endpoint uses a different model." : effect.code === "trigger-volume-changed" ? "The number of accepting Webhook endpoints changes."
            : effect.code === "builtin-endpoint-changed" ? effect.builtin === "returns" ? "The built-in Webhook endpoint accepts requests again." : "The built-in Webhook endpoint stops accepting requests." : message;
        terminal.output(`- ${configured ?? lead} ${channels["webhook-endpoints"]}${start}.${endpointEffectDetail(effect)}\n`);
        continue;
      }
      if (effect.channel === "cron") {
        const lead = effect.code === "interaction-starts-run" ? effect.pauseUnknown ? "A scheduled job may start work." : "A scheduled job can start work."
          : !effect.pauseUnknown ? message : effect.code === "preflight-armed" ? "A job with a check may run." : effect.code === "trigger-volume-changed" ? "The number of scheduled jobs set to run changes."
            : effect.code === "trigger-schedule-changed" ? "A scheduled job is set to run at a different time." : effect.code === "notification-destination-changed" ? "Scheduled job results are set to go to a different destination."
              : effect.code === "trigger-route-changed" ? "A scheduled job is set to use a different model." : message;
        terminal.output(`- ${configured ?? lead} ${channels.cron}${start}.${cronEffectDetail(effect)}\n`);
        continue;
      }
      const address = effect.address === undefined ? "" : ` Address: ${effect.address}.`;
      const port = effect.port === undefined ? "" : ` Port: ${effect.port === 0 ? "Automatic" : effect.port}.`;
      const transition = effect.before && effect.after ? ` ${effect.label ? "Default channel: " : ""}${effect.before} → ${effect.after}.` : "";
      const retention = effect.retention;
      const units = (ms: number) => ms % 60_000 === 0 ? `${ms / 60_000} min` : ms % 1000 === 0 ? `${ms / 1000} sec` : `${ms} ms`;
      const limits = retention === undefined ? "" : ` ${units(retention.afterMs)} · ${retention.afterCount} requests instead of ${units(retention.beforeMs)} · ${retention.beforeCount} requests.`;
      const watchdog = effect.pollWatchdog ?? effect.runLimit;
      const watchdogDuration = (ms: number) => ms === 0 ? (effect.pollWatchdog === undefined ? "No limit" : "Off") : units(ms);
      const watchdogTransition = watchdog === undefined ? "" : ` ${watchdogDuration(watchdog.beforeMs)} → ${watchdogDuration(watchdog.afterMs)}.`;
      const detail = effect.channel === undefined ? "" : ` ${channels[effect.channel]}.${address}${port}${transition}${limits}${watchdogTransition}`;
      terminal.output(`- ${message}${detail}${effect.order ? ` Order: ${effect.order.map(settingsV2WebBackendLabel).join(" → ")}.` : ""}${effect.count === undefined ? "" : ` (${effect.count} ${effect.count === 1 ? "folder" : "folders"})`}\n`);
    }
  }
  let confirmed = false;
  try { confirmed = (await terminal.confirm("Type restore to confirm: ")).trim() === "restore"; } catch { /* No confirmation. */ }
  if (!confirmed) { terminal.output("Restore cancelled. Nothing was changed.\n"); return 1; }
  const result = await controller.restoreForOwner(candidate.sourceId, candidate.id, randomUUID(), review.receipt);
  if (result.status === "available") {
    terminal.output(`Restored · Start not requested. Run: mono-agent start --config ${shellQuote(candidate.configPath)}\n`);
    return 0;
  }
  terminal.error(`${reasonCopy[result.reason]} ${result.reason === "controller_unavailable"
    ? "Inspect the config and backup before requesting any further changes." : "No start was requested."}\n`);
  return 1;
}
