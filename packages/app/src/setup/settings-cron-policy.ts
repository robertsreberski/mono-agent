import { isDeepStrictEqual as equal } from "node:util";
import type { NotifyDestination, SettingsJson } from "@mono-agent/contracts";
import { SETTINGS_V2_CRON_DESTINATIONS, type SettingsV2CronControl, type SettingsV2CronProjection, type SettingsV2CronRow,
  type SettingsV2Effect, type SettingsV2Issue } from "@mono-agent/channel-operator";
import { checkCronJobDefinition, cronJobListSource, loadCronJobSources, normalizeCronJobConfig, type CronJobConfig, type CronJobListSource } from "@mono-agent/trigger-cron";
import { inspectCronControlStore, type CronControlInspection } from "../cron/cron-control-store.js";
import { record } from "./agent-settings-registry.js";
import { readCronTriggerFolder } from "./settings-trigger-inputs.js";

type Env = Readonly<Record<string, string | undefined>>;
export type CronControlInspector = (cwd: string) => Promise<CronControlInspection>;
export const CRON_JOBS_ENV = "MONO_AGENT_CRON_JOBS_JSON";
const FIELD = "cron.jobs" as const;
/** Console-authored IDs stay readable in run IDs, logs and effect parameters. Saved IDs are kept as written. */
const NEW_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const present = (value: string | undefined) => typeof value === "string" && value.trim() !== "";

function bounded(value: string, max = 72): string {
  let out = "", bytes = 0;
  for (const char of value) {
    const size = Buffer.byteLength(char);
    if (bytes + size > max) return `${out}…`;
    out += char; bytes += size;
  }
  return out;
}
const channelNames: Readonly<Record<string, string>> = { telegram: "Telegram", slack: "Slack", messenger: "Messenger", whatsapp: "WhatsApp", a2a: "A2A", web: "Web" };
/** A label from the conversation ID alone: channel, then chat or channel ID. */
export function cronDestinationLabel(value: string): string {
  if (value === "web:new") return "New web conversation";
  const colon = value.indexOf(":");
  const channel = colon > 0 ? value.slice(0, colon) : value;
  const name = Object.hasOwn(channelNames, channel) ? channelNames[channel]! : channel;
  return bounded(colon > 0 ? `${name} · ${value.slice(colon + 1)}` : name);
}
const safeValue = (value: string) => value.trim() === value && value !== "" && Buffer.byteLength(value) <= 512 && !/[\p{Cc}\p{Cf}]/u.test(value);

/** Loaded destinations (O2): what the running agent may message now, plus the web console's new conversation. */
export function cronDestinations(loaded: readonly NotifyDestination[] | undefined): Pick<SettingsV2CronProjection, "destinations" | "inherited"> {
  if (loaded === undefined) return { destinations: "unknown" };
  const values = [...new Set(loaded.map(({ conversationId }) => conversationId))];
  const listed = values.filter(safeValue);
  const all = [...listed, "web:new"];
  // Mirrors inferUniqueNotifyDestination: only a single candidate resolves.
  const inherited = values.length === 1 && listed.length === 1 ? { value: listed[0]!, label: cronDestinationLabel(listed[0]!) } : undefined;
  return { destinations: all.length > SETTINGS_V2_CRON_DESTINATIONS ? "collection-too-large" : all.map((value) => ({ value, label: cronDestinationLabel(value) })),
    ...(inherited === undefined ? {} : { inherited }) };
}

function cronControl(inspection: CronControlInspection | undefined, ids: Iterable<string>): SettingsV2CronControl {
  // Initializing and degraded stores are not evidence; neither is a failed inspection.
  if (inspection === undefined || inspection.status === "degraded" || inspection.status === "initializing") return { state: "unknown" };
  const overrides = inspection.status === "ready" ? inspection.overrides : new Map<string, boolean>();
  const known = [...new Set(ids)].filter((id) => overrides.has(id)).sort();
  return { state: "known", paused: known.filter((id) => overrides.get(id) === false), resumed: known.filter((id) => overrides.get(id) === true) };
}
async function inspect(cwd: string, inspector: CronControlInspector | undefined) {
  try { return await (inspector ?? inspectCronControlStore)(cwd); } catch { return undefined; }
}

interface Sources {
  readonly list: CronJobListSource;
  readonly inline?: readonly CronJobConfig[];
  readonly environment?: readonly CronJobConfig[];
  readonly legacy?: CronJobConfig;
  readonly folder?: readonly { readonly file?: string; readonly job: CronJobConfig }[];
}
const section = (json: SettingsJson) => record(json.cron) ?? {};
async function sources(json: SettingsJson, env: Env, cwd: string): Promise<Sources> {
  const list = cronJobListSource(json, env);
  const attempt = async <T>(run: () => Promise<T>) => { try { return await run(); } catch { return undefined; } };
  const { jobs: _jobs, ...legacyFields } = section(json);
  const { [CRON_JOBS_ENV]: _list, ...legacyEnv } = env;
  const [inline, environment, legacy, folder] = await Promise.all([
    list === "config" ? attempt(async () => (await loadCronJobSources({ env: {}, json: { cron: { jobs: section(json).jobs } } as SettingsJson })).inline) : undefined,
    list === "environment" ? attempt(async () => (await loadCronJobSources({ env: { [CRON_JOBS_ENV]: env[CRON_JOBS_ENV] }, json: {} })).inline) : undefined,
    list === "legacy" ? attempt(async () => (await loadCronJobSources({ env: legacyEnv, json: { cron: legacyFields } as SettingsJson })).inline[0]) : undefined,
    // The folder is read only through the verified, bounded manifest reader.
    attempt(async () => (await loadCronJobSources({ cwd, env: { MONO_AGENT_CRON_DIR: env.MONO_AGENT_CRON_DIR }, json: { cron: { ...(legacyFields.dir === undefined ? {} : { dir: legacyFields.dir }) } } as SettingsJson,
      readFolder: readCronTriggerFolder })).folder),
  ]);
  return { list, ...(inline === undefined ? {} : { inline }), ...(environment === undefined ? {} : { environment }),
    ...(legacy === undefined ? {} : { legacy }), ...(folder === undefined ? {} : { folder }) };
}
/** Jobs the next start would schedule, by ID. Undefined when a source cannot be read. */
function effective(s: Sources): ReadonlyMap<string, CronJobConfig> | undefined {
  const listed = s.list === "environment" ? s.environment : s.list === "config" ? s.inline : s.list === "legacy" ? (s.legacy === undefined ? undefined : [s.legacy]) : [];
  if (listed === undefined || s.folder === undefined) return undefined;
  return new Map([...listed, ...s.folder.map(({ job }) => job)].map((job) => [job.id, job]));
}

const lockedRow = (source: SettingsV2CronRow["source"], job: CronJobConfig, file?: string): SettingsV2CronRow | undefined => {
  if ([job.id, job.expression, job.timezone].some((value) => !safeValue(value)) || Buffer.byteLength(job.id) > 256 || Buffer.byteLength(job.expression) > 256
    || Buffer.byteLength(job.timezone) > 128 || (file !== undefined && (!safeValue(file) || Buffer.byteLength(file) > 255))) return undefined;
  return { source, id: job.id, expression: job.expression, timezone: job.timezone, enabled: job.enabled, ...(file === undefined ? {} : { file }),
    ...(source !== "folder" && job.preflight !== undefined ? { preflight: true as const } : {}) };
};

/** The read-only Scheduled jobs projection: sources, Automations state and destinations. */
export async function cronProjection(json: SettingsJson, env: Env, cwd: string, options: {
  readonly inspect?: CronControlInspector; readonly destinations?: readonly NotifyDestination[] | undefined;
}): Promise<SettingsV2CronProjection> {
  const s = await sources(json, env, cwd);
  const rows = [
    ...(s.environment ?? []).map((job) => lockedRow("environment", job)),
    ...(s.legacy === undefined ? [] : [lockedRow("legacy", s.legacy)]),
    ...(s.folder ?? []).map(({ file, job }) => lockedRow("folder", job, file ?? `${job.id}.md`)),
  ].filter((row): row is SettingsV2CronRow => row !== undefined).slice(0, 128);
  const ids = [...rows.map(({ id }) => id), ...(s.inline ?? []).map(({ id }) => id),
    ...(Array.isArray(section(json).jobs) ? (section(json).jobs as unknown[]).flatMap((row) => typeof record(row)?.id === "string" ? [record(row)!.id as string] : []) : [])];
  return { list: s.list, rows, ...(s.folder === undefined ? { folder: "unavailable" as const } : {}),
    control: cronControl(await inspect(cwd, options.inspect), ids.filter(safeValue)), ...cronDestinations(options.destinations) };
}

interface CronPolicyInput {
  readonly cwd: string;
  /** Environment the next start reads (durable when known); null when it could not be verified. */
  readonly env: Env | null;
  /** This process's environment; a shell list also owns the job list here. */
  readonly live: Env;
  readonly inspect?: CronControlInspector;
  readonly undo?: boolean;
}

const destination = (job: CronJobConfig) => job.notify !== true ? "Off" : job.notifyConversationId === undefined ? "Inherited" : cronDestinationLabel(job.notifyConversationId);
const route = (job: CronJobConfig) => bounded(`${job.model ?? "Default"}${job.effort === undefined ? "" : ` · ${job.effort}`}`);
const named = (ids: readonly string[]) => ({ count: ids.length, names: ids.filter((id) => /^[A-Za-z0-9_.-]{1,64}$/u.test(id)).slice(0, 3) });
const rawRows = (json: SettingsJson) => Array.isArray(section(json).jobs) ? section(json).jobs as readonly unknown[] : [];

/** One evaluator for Save, every Undo path and offline restore. Never writes control state. */
export async function cronSettingsPolicy(old: SettingsJson, next: SettingsJson, input: CronPolicyInput) {
  const issues: SettingsV2Issue[] = [], effects: SettingsV2Effect[] = [];
  if (equal(old.cron, next.cron)) return { issues, effects, evidence: "unchanged" };
  const issue = (code: SettingsV2Issue["code"]) => { if (!issues.some((entry) => entry.code === code)) issues.push({ code, field: FIELD }); };
  const listChanged = !equal(section(old).jobs, section(next).jobs);
  const edit = !input.undo && listChanged;
  if (edit && input.env === null) issue("durable-env-unavailable");
  const env = input.env ?? input.live;
  if (edit && (present(env[CRON_JOBS_ENV]) || present(input.live[CRON_JOBS_ENV]))) issue("environment");
  const [before, after] = await Promise.all([sources(old, env, input.cwd), sources(next, env, input.cwd)]);
  if (edit && before.list === "legacy" && after.list === "config") issue("cron-legacy");
  if (edit && before.list === "config" && after.list === "legacy") issue("cron-legacy-revealed");
  if (edit && after.list === "config") {
    const prior = new Map(rawRows(old).flatMap((row) => typeof record(row)?.id === "string" ? [[record(row)!.id as string, row] as const] : []));
    for (const [index, row] of rawRows(next).entries()) {
      const id = record(row)?.id;
      const saved = typeof id === "string" ? prior.get(id) : undefined;
      if (saved !== undefined && equal(saved, row)) continue;
      let job: CronJobConfig;
      try { job = normalizeCronJobConfig(row, index); } catch { issue("invalid-value"); continue; }
      if (saved === undefined && (record(row)?.id !== job.id || !NEW_JOB_ID.test(job.id))) { issue("invalid-value"); continue; }
      const problem = checkCronJobDefinition(job);
      // Time zones follow the same rule as the other settings, then the scheduler's own parser.
      let zone = /^[\w/+-]{1,96}$/u.test(job.timezone);
      try { new Intl.DateTimeFormat("en", { timeZone: job.timezone }); } catch { zone = false; }
      if (problem === "schedule" || !zone) issue("invalid-schedule");
      else if (problem !== undefined) issue("invalid-value");
    }
  }
  // Duplicates are refused even on disabled rows, and across sources that merge.
  const ids = [...(after.list === "config" ? rawRows(next).map((row) => record(row)?.id) : []), ...(after.folder ?? []).map(({ job }) => job.id)]
    .filter((id): id is string => typeof id === "string").map((id) => id.trim());
  if (listChanged && new Set(ids).size !== ids.length) issue("duplicate-job");
  const was = effective(before), now = effective(after);
  const inspection = await inspect(input.cwd, input.inspect);
  const relevant = [...new Set([...(was?.keys() ?? []), ...(now?.keys() ?? []), ...ids])].sort();
  const control = cronControl(inspection, relevant);
  const evidence = JSON.stringify([control, before.folder === undefined, after.folder === undefined]);
  if (issues.length || was === undefined || now === undefined) return { issues, effects, evidence };
  const override = (id: string) => control.state === "known" ? control.paused.includes(id) ? false : control.resumed.includes(id) ? true : undefined : undefined;
  // Unknown control state is not proof of a pause or a resume: fall back to the configured value.
  const runs = (job: CronJobConfig | undefined) => job !== undefined && (override(job.id) ?? job.enabled);
  const emit = (code: SettingsV2Effect["code"], details: Omit<SettingsV2Effect, "code" | "channel"> = {}) => effects.push({ code, channel: "cron", ...details });
  const ordered = [...now.keys()].sort();
  const schedule = ordered.filter((id) => was.has(id) && runs(now.get(id)) && (was.get(id)!.expression !== now.get(id)!.expression || was.get(id)!.timezone !== now.get(id)!.timezone));
  if (schedule.length) {
    const [id] = schedule, a = was.get(id!)!, b = now.get(id!)!;
    emit("trigger-schedule-changed", { ...named(schedule), ...(schedule.length === 1 && [a.expression, b.expression].every((v) => Buffer.byteLength(v) <= 256) && [a.timezone, b.timezone].every((v) => Buffer.byteLength(v) <= 128)
      ? { schedule: { beforeExpression: a.expression, beforeTimezone: a.timezone, afterExpression: b.expression, afterTimezone: b.timezone } } : {}) });
  }
  const retained = (list: readonly string[], removed: boolean) => {
    const states = new Set(list.map((id) => override(id)));
    if (list.length) emit("cron-override-retained", { ...named(list), override: states.size > 1 ? "mixed" : states.has(false) ? "paused" : "resumed", ...(removed ? { removed: true as const } : {}) });
  };
  retained(ordered.filter((id) => !was.has(id) && override(id) !== undefined), false);
  retained([...was.keys()].sort().filter((id) => !now.has(id) && override(id) !== undefined), true);
  const started = ordered.filter((id) => runs(now.get(id)) && !runs(was.get(id)));
  if (started.length) emit("interaction-starts-run", named(started));
  const armed = ordered.filter((id) => runs(now.get(id)) && now.get(id)!.preflight !== undefined && (!runs(was.get(id)) || was.get(id)!.preflight === undefined));
  if (armed.length) emit("preflight-armed", named(armed));
  const delivery = ordered.filter((id) => runs(now.get(id)) && (was.has(id) ? destination(was.get(id)!) !== destination(now.get(id)!) : now.get(id)!.notify === true));
  if (delivery.length) {
    const id = delivery[0]!;
    emit("notification-destination-changed", { ...named(delivery), ...(delivery.length === 1 ? { before: was.has(id) ? bounded(destination(was.get(id)!)) : "Off", after: bounded(destination(now.get(id)!)) } : {}) });
  }
  const routes = ordered.filter((id) => runs(now.get(id)) && (was.has(id) ? route(was.get(id)!) !== route(now.get(id)!) : now.get(id)!.model !== undefined || now.get(id)!.effort !== undefined));
  if (routes.length) {
    const id = routes[0]!;
    emit("trigger-route-changed", { ...named(routes), ...(routes.length === 1 ? { before: was.has(id) ? route(was.get(id)!) : "Default", after: route(now.get(id)!) } : {}) });
  }
  const volume = { before: [...was.values()].filter(runs).length, after: [...now.values()].filter(runs).length };
  if (volume.before !== volume.after) emit("trigger-volume-changed", { volume });
  return { issues, effects, evidence };
}

/** Refuse new result destinations that the running agent cannot message. */
export function cronDestinationIssues(old: SettingsJson, next: SettingsJson, loaded: readonly NotifyDestination[] | undefined): SettingsV2Issue[] {
  if (equal(section(old).jobs, section(next).jobs)) return [];
  const offered = cronDestinations(loaded).destinations;
  const prior = new Map(rawRows(old).flatMap((row) => typeof record(row)?.id === "string" ? [[record(row)!.id as string, record(row)!] as const] : []));
  for (const raw of rawRows(next)) {
    const row = record(raw);
    if (row === undefined) continue;
    const saved = typeof row.id === "string" ? prior.get(row.id) : undefined;
    const pair = (value: Record<string, unknown> | undefined) => [value?.notify, value?.notifyConversationId];
    if (saved !== undefined && equal(pair(saved), pair(row))) continue;
    // New edits are Off or an explicit, listed destination. Inherited is offered only while saved.
    const target = row.notifyConversationId;
    const listed = typeof target === "string" && Array.isArray(offered) && offered.some(({ value }) => value === target);
    if (listed || row.notify !== true && (target === undefined || target === saved?.notifyConversationId)) continue;
    return [{ code: offered === "collection-too-large" && typeof target === "string" ? "collection-too-large" : "destination-unavailable", field: FIELD }];
  }
  return [];
}
