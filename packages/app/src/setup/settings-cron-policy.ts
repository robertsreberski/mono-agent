import { basename, isAbsolute, relative, sep } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import type { NotifyDestination, SettingsJson } from "@mono-agent/contracts";
import { SETTINGS_V2_CRON_DESTINATIONS, SETTINGS_V2_CRON_EFFECT_JOBS, type SettingsV2CronChange, type SettingsV2CronControl, type SettingsV2CronProjection,
  type SettingsV2CronRoute, type SettingsV2CronRow, type SettingsV2CronSchedule, type SettingsV2CronTarget, type SettingsV2Effect, type SettingsV2Field,
  type SettingsV2Issue } from "@mono-agent/channel-operator";
import { checkCronJobDefinition, cronJobListSource, loadCronAdapterConfig, loadCronJobSources, validateCronExpression, MAX_CRON_JOBS, normalizeCronJobConfig, type CronJobConfig, type CronJobListSource } from "@mono-agent/trigger-cron";
import { inspectCronControlStore, type CronControlInspection } from "../cron/cron-control-store.js";
import { channelIdForConversation } from "../delivery/proactive-notify.js";
import { notifyAudienceAllows, type NotifyAudience } from "../delivery/notify-destinations.js";
import { parseSlackAdapterStructure } from "@mono-agent/channel-slack";
import { parseTelegramAdapterStructure } from "@mono-agent/channel-telegram";
import { record } from "./agent-settings-registry.js";
import { readCronTriggerFolder } from "./settings-trigger-inputs.js";
import { captureCandidateTriggerInputs } from "./config-candidate-validation.js";
import { CRON_START_KEYS, managedStartEnvironment, startEnvironments } from "./settings-trigger-starts.js";

import { folderIssue, folderReviewEvidence, reviewTriggerFolders, type ReviewedTriggerFolder } from "./settings-trigger-folders.js";

type Env = Readonly<Record<string, string | undefined>>;
export type CronControlInspector = (cwd: string) => Promise<CronControlInspection>;
export const CRON_JOBS_ENV = "MONO_AGENT_CRON_JOBS_JSON";
const FIELD = "cron.jobs" as const;
/** Console-authored IDs stay readable in run IDs, logs and effect parameters. Saved IDs are kept as written. */
const NEW_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const JOB_NAME = /^[A-Za-z0-9_.-]{1,64}$/u;
const present = (value: string | undefined) => typeof value === "string" && value.trim() !== "";

/** The environment the next managed start reads (see {@link managedStartEnvironment}). */
export const cronStartEnvironment = managedStartEnvironment;
/**
 * The two starts an edit must survive: the next managed start and, when its
 * Cron values differ, a start from this shell, where this process's own Cron
 * values win over the dotenv's, as the CLI loads them.
 */
const environments = (durable: Env | null | undefined, live: Env) => startEnvironments(durable, live, CRON_START_KEYS);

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

/** Automations and the scheduler key a job by its runtime identity: the ID as the adapter trims it. */
const runtimeId = (id: string) => id.trim();
function cronControl(inspection: CronControlInspection | undefined, ids: Iterable<string>): SettingsV2CronControl {
  // Initializing and degraded stores are not evidence; neither is a failed inspection.
  if (inspection === undefined || inspection.status === "degraded" || inspection.status === "initializing") return { state: "unknown" };
  const overrides = inspection.status === "ready" ? inspection.overrides : new Map<string, boolean>();
  const known = [...new Set(ids)].filter((id) => safeValue(id) && overrides.has(id)).sort();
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
  /** The folder this start's loader resolved, as it passes it to the reader. */
  readonly binding?: string;
}
const section = (json: SettingsJson) => record(json.cron) ?? {};
async function sources(json: SettingsJson, env: Env, cwd: string, manifest?: ReviewedTriggerFolder): Promise<Sources> {
  const list = cronJobListSource(json, env);
  const attempt = async <T>(run: () => Promise<T>) => { try { return await run(); } catch { return undefined; } };
  const { jobs: _jobs, ...legacyFields } = section(json);
  const { [CRON_JOBS_ENV]: _list, ...legacyEnv } = env;
  let binding: string | undefined;
  const [inline, environment, legacy, folder] = await Promise.all([
    list === "config" ? attempt(async () => (await loadCronJobSources({ env: {}, json: { cron: { jobs: section(json).jobs } } as SettingsJson })).inline) : undefined,
    list === "environment" ? attempt(async () => (await loadCronJobSources({ env: { [CRON_JOBS_ENV]: env[CRON_JOBS_ENV] }, json: {} })).inline) : undefined,
    list === "legacy" ? attempt(async () => (await loadCronJobSources({ env: legacyEnv, json: { cron: legacyFields } as SettingsJson })).inline[0]) : undefined,
    // The folder is read only through the verified, bounded manifest reader,
    // at the path the loader itself resolves from the shell and saved values.
    attempt(async () => (await loadCronJobSources({ cwd, env: { MONO_AGENT_CRON_DIR: env.MONO_AGENT_CRON_DIR }, json: { cron: { ...(legacyFields.dir === undefined ? {} : { dir: legacyFields.dir }) } } as SettingsJson,
      readFolder: (folder) => { binding = folder.path; return manifest === undefined ? readCronTriggerFolder(folder) : manifest.readFolder(folder); } })).folder),
  ]);
  return { list, ...(inline === undefined ? {} : { inline }), ...(environment === undefined ? {} : { environment }),
    ...(legacy === undefined ? {} : { legacy }), ...(folder === undefined ? {} : { folder }), ...(binding === undefined ? {} : { binding }) };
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

/** The environment a projection or policy reads: the saved one (null when unverifiable) and this process's. */
export interface CronEnvironmentInput { readonly durable: Env | null | undefined; readonly live: Env }
// The two starts' issue names.
const START_NAMES = ["managed", "shell"] as const;

/** The read-only Scheduled jobs projection: sources, Automations state and destinations. */
export async function cronProjection(json: SettingsJson, env: CronEnvironmentInput, cwd: string, options: {
  readonly inspect?: CronControlInspector; readonly destinations?: readonly NotifyDestination[] | undefined;
}): Promise<SettingsV2CronProjection> {
  const [managed, shell] = environments(env.durable, env.live);
  const s = await sources(json, managed, cwd);
  // Each start's winning sources are shown; where this shell's differ, its own are This run only.
  const h = shell === undefined ? undefined : await sources(json, shell, cwd);
  const ownsList = (list: CronJobListSource) => list === "environment" || list === "legacy";
  const shellList = h !== undefined && ownsList(h.list) && (h.list !== s.list || !equal(h.environment, s.environment) || !equal(h.legacy, s.legacy));
  // Folders are told apart by the path each start's loader read, so values
  // that name one folder differently (" cron " and "cron") are one folder.
  const shellFolder = h !== undefined && h.binding !== s.binding;
  // A file is shown with its folder, as the agent folder names it: cron/weekly-digest.md.
  const filed = ({ binding }: Sources) => {
    if (binding === undefined) return (file: string) => file;
    const within = relative(cwd, binding);
    const prefix = within === "" ? "" : within.startsWith("..") || isAbsolute(within) ? basename(binding) : within.split(sep).join("/");
    return (file: string) => { const path = prefix ? `${prefix}/${file}` : file; return safeValue(path) && Buffer.byteLength(path) <= 255 ? path : file; };
  };
  const mark = (row: SettingsV2CronRow | undefined, only: boolean) => row === undefined || !only ? row : { ...row, runOnly: true as const };
  const listRows = (from: Sources, only: boolean) => [...(from.environment ?? []).map((job) => mark(lockedRow("environment", job), only)),
    ...(from.legacy === undefined ? [] : [mark(lockedRow("legacy", from.legacy), only)])];
  const folderRows = (from: Sources, only: boolean) => { const name = filed(from);
    return (from.folder ?? []).map(({ file, job }) => mark(lockedRow("folder", job, name(file ?? `${job.id}.md`)), only)); };
  const candidates = [
    ...listRows(s, false), ...(shellList ? listRows(h!, true) : []),
    ...folderRows(s, false), ...(shellFolder ? folderRows(h!, true) : []),
  ];
  const rows = candidates.filter((row): row is SettingsV2CronRow => row !== undefined).slice(0, 128);
  // The console counts jobs from these rows and the saved config list. That
  // count stands only when the saved environment was read and each start's
  // own loaders and schedule check (candidate validation's trigger gate, which
  // reads its list and folder again) accept exactly the jobs projected from
  // that start's sources, in order: a folder that changed between the two
  // reads is not counted. Otherwise, or when a row is not projected (a value
  // the console does not show, or past the row bound), the count is not
  // verifiable here.
  const accepted = async (from: Sources, start: Env) => {
    const listed = from.list === "environment" ? from.environment : from.list === "config" ? from.inline : from.list === "legacy" ? (from.legacy === undefined ? undefined : [from.legacy]) : [];
    if (listed === undefined || from.folder === undefined) return false;
    try { return equal((await captureCandidateTriggerInputs(cwd, start, json)).configs.cron.jobs, [...listed, ...from.folder.map(({ job }) => job)]); }
    catch { return false; }
  };
  const partial = env.durable === null || rows.length < candidates.length || !await accepted(s, managed) || h !== undefined && !await accepted(h, shell!);
  // The run-only figure counts This run only rows. A list this shell loads is
  // one of them only when it is its own (marked) or the managed start's too;
  // otherwise (the saved config list under a blank override) it is not counted.
  const runOnlyPartial = h !== undefined && h.list !== "none" && !shellList
    && !(h.list === s.list && equal(h.inline, s.inline) && equal(h.environment, s.environment) && equal(h.legacy, s.legacy));
  const ids = [...rows.map(({ id }) => id), ...(s.inline ?? []).map(({ id }) => id),
    ...(Array.isArray(section(json).jobs) ? (section(json).jobs as unknown[]).flatMap((row) => typeof record(row)?.id === "string" ? [record(row)!.id as string] : []) : [])];
  const marked = [...(shellList ? ["list" as const] : []), ...(shellFolder ? ["folder" as const] : [])];
  // The managed start's list is the group's: only its own environment or older
  // list locks the config list. A list only this shell uses is shown This run only.
  return { list: s.list, rows, ...(partial ? { partial: true as const } : {}), ...(runOnlyPartial ? { runOnlyPartial: true as const } : {}), ...(s.folder === undefined || shellFolder && h!.folder === undefined ? { folder: "unavailable" as const } : {}),
    control: cronControl(await inspect(cwd, options.inspect), ids), ...cronDestinations(options.destinations), ...(marked.length ? { runOnly: marked } : {}) };
}

interface CronPolicyInput {
  readonly cwd: string;
  /** The saved environment the next start reads; null when it could not be verified. */
  readonly env: Env | null;
  /** This process's environment; a shell-only source stays a source for every check. */
  readonly live: Env;
  readonly inspect?: CronControlInspector;
  readonly undo?: boolean;
}

const target = (job: CronJobConfig): SettingsV2CronTarget => job.notify !== true ? { kind: "off" } : job.notifyConversationId === undefined ? { kind: "inherited" }
  : { kind: "chosen", label: cronDestinationLabel(job.notifyConversationId) };
const route = (job: CronJobConfig): SettingsV2CronRoute => ({ ...(job.model === undefined ? {} : { model: job.model }), ...(job.effort === undefined ? {} : { effort: job.effort }) });
const named = (ids: readonly string[]) => ({ count: ids.length, names: ids.filter((id) => JOB_NAME.test(id)).slice(0, SETTINGS_V2_CRON_EFFECT_JOBS) });
const rawRows = (json: SettingsJson) => Array.isArray(section(json).jobs) ? section(json).jobs as readonly unknown[] : [];
/** Up to three named per-job transitions; the effect's count discloses the rest. */
function transitions<T>(ids: readonly string[], part: (id: string) => { readonly before?: T; readonly after: T } | undefined) {
  const list: SettingsV2CronChange<T>[] = [];
  for (const id of ids) {
    if (list.length === SETTINGS_V2_CRON_EFFECT_JOBS) break;
    const value = JOB_NAME.test(id) ? part(id) : undefined;
    if (value !== undefined) list.push({ name: id, ...value });
  }
  return { count: ids.length, ...(list.length ? { list } : {}) };
}
const fits = (schedule: SettingsV2CronSchedule) => Buffer.byteLength(schedule.expression) <= 256 && Buffer.byteLength(schedule.timezone) <= 128;
const fitsRoute = (value: SettingsV2CronRoute) => Buffer.byteLength(value.model ?? "") <= 256 && Buffer.byteLength(value.effort ?? "") <= 32;

/** One evaluator for Save, every Undo path and offline restore. Never writes control state. */
export async function cronSettingsPolicy(old: SettingsJson, next: SettingsJson, input: CronPolicyInput) {
  const issues: SettingsV2Issue[] = [], effects: SettingsV2Effect[] = [];
  if (equal(old.cron, next.cron)) return { issues, effects, evidence: "unchanged" };
  const issue = (code: SettingsV2Issue["code"]) => { if (!issues.some((entry) => entry.code === code)) issues.push({ code, field: FIELD }); };
  const listChanged = !equal(section(old).jobs, section(next).jobs);
  const edit = !input.undo && listChanged;
  if (edit && input.env === null) issue("durable-env-unavailable");
  const starts = environments(input.env, input.live);
  // Only the managed start's own environment list makes config edits ineffective;
  // one only this shell uses leaves them in force, checked under both starts below.
  if (edit && present(starts[0][CRON_JOBS_ENV])) issue("environment");
  // The next managed start and, when its Cron values differ, a start from
  // this shell: a collision or a reveal in either refuses the edit.
  const binding = await reviewTriggerFolders("cron", old, next, input, starts);
  const folderProof = folderReviewEvidence(binding.reviews);
  if (binding.issues.length) return { issues: [...issues, ...binding.issues], effects, evidence: folderProof.evidence, folderProof };
  const reviews = await Promise.all(starts.map(async (env, i) => ({ before: await sources(old, env, input.cwd, binding.reviews[i]?.prior),
    after: await sources(next, env, input.cwd, binding.reviews[i]?.proposed) })));
  for (const [i, review] of binding.reviews.entries()) {
    if (review === undefined) continue;
    const env = starts[i]!, { after } = reviews[i]!;
    const ids = [...(after.list === "config" ? (after.inline ?? []) : after.list === "environment" ? (after.environment ?? []) : after.legacy === undefined ? [] : [after.legacy]).map(({ id }) => id),
      ...(after.folder ?? []).map(({ job }) => job.id)];
    if (new Set(ids).size < ids.length || ids.length > MAX_CRON_JOBS) {
      issues.push(folderIssue("cron", i, new Set(ids).size < ids.length ? "duplicate-job" : "too-many-jobs")); continue;
    }
    try {
      const config = await loadCronAdapterConfig({ cwd: input.cwd, env: { ...env }, json: next, readFolder: review.proposed.readFolder });
      if (config.jobs.some(({ id, expression, timezone }) => !validateCronExpression(expression, { hashSeed: id, timezone }).ok)) throw new Error("Invalid schedule");
    } catch { issues.push(folderIssue("cron", i, "invalid")); }
  }
  const rejected = reviews.map(({ after }) => {
    // Duplicates are refused even on disabled rows, and across sources that merge.
    const ids = [...(after.list === "config" ? rawRows(next).map((row) => record(row)?.id) : []), ...(after.folder ?? []).map(({ job }) => job.id)]
      .filter((id): id is string => typeof id === "string").map(runtimeId);
    const listed = after.list === "config" ? rawRows(next).length : after.list === "environment" ? after.environment?.length : after.list === "legacy" ? 1 : 0;
    return listChanged && new Set(ids).size !== ids.length ? "duplicate-job" as const
      : listChanged && listed !== undefined && after.folder !== undefined && listed + after.folder.length > MAX_CRON_JOBS ? "too-many-jobs" as const : undefined;
  });
  for (const { before, after } of reviews) {
    if (edit && before.list === "legacy" && after.list === "config") issue("cron-legacy");
    if (edit && before.list === "config" && after.list === "legacy") issue("cron-legacy-revealed");
  }
  // A duplicate in every start is the plain refusal. When the starts differ,
  // a refusal in one names it; the adapter's own limit is otherwise the full
  // candidate validation's.
  if (rejected.every((reason) => reason === "duplicate-job")) issue("duplicate-job");
  else if (starts.length > 1) {
    const index = rejected.findIndex((reason) => reason !== undefined);
    if (index >= 0) issues.push({ code: "cron-start-rejected", field: FIELD, start: START_NAMES[index]!, reason: rejected[index]! });
  }
  const { before, after } = reviews[0]!;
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
  const controlStarts = binding.reviews.length ? reviews : [reviews[0]!];
  const relevant = [...new Set([...controlStarts.flatMap(({ before, after }) => [...(effective(before)?.keys() ?? []), ...(effective(after)?.keys() ?? [])]), ...rawRows(next).flatMap((row) => typeof record(row)?.id === "string" ? [record(row)!.id as string] : [])])].sort();
  const control = cronControl(await inspect(input.cwd, input.inspect), relevant);
  // Bound into the review and rechecked immediately before publication.
  const cronControlEvidence = JSON.stringify(control);
  const recheck = async () => JSON.stringify(cronControl(await inspect(input.cwd, input.inspect), relevant));
  const evidence = JSON.stringify([control, before.folder === undefined, after.folder === undefined]);
  const result = { issues, effects, evidence, control: { evidence: cronControlEvidence, recheck }, folderProof };
  if (issues.length) return result;
  for (const [index, pair] of reviews.entries()) {
    const review = binding.reviews[index];
    if (review === undefined ? index !== 0 : !review.applies && !listChanged) continue;
    const was = effective(pair.before), now = effective(pair.after);
    if (was === undefined || now === undefined) continue;
    const folderIds = new Set((pair.after.folder ?? []).map(({ job }) => job.id));
    effects.push(...cronEffects(was, now, control, review === undefined ? undefined : START_NAMES[index], folderIds, review?.prior.refusal !== undefined, pair.before.binding !== pair.after.binding));
  }
  return result;
}

function cronEffects(was: ReadonlyMap<string, CronJobConfig>, now: ReadonlyMap<string, CronJobConfig>, control: SettingsV2CronControl,
  start: SettingsV2Effect["start"], folderIds: ReadonlySet<string>, unverifiedPrior: boolean, reloadedFolder: boolean): SettingsV2Effect[] {
  const effects: SettingsV2Effect[] = [];
  const known = control.state === "known";
  const override = (id: string) => control.state === "known" ? control.paused.includes(id) ? false : control.resumed.includes(id) ? true : undefined : undefined;
  // Configured intent and effective state stay apart. Without Automations'
  // state, only the configured value is known, and every effect that depends
  // on whether a job runs says so instead of claiming a definite outcome.
  const intent = (job: CronJobConfig | undefined) => job !== undefined && job.enabled;
  const runs = (job: CronJobConfig | undefined) => job !== undefined && (known ? override(job.id) ?? job.enabled : intent(job));
  const uncertain = known ? {} : { pauseUnknown: true as const };
  const emit = (code: SettingsV2Effect["code"], details: Omit<SettingsV2Effect, "code" | "channel"> = {}) => effects.push({ code, channel: "cron", ...(start === undefined ? {} : { start }), ...details });
  const ordered = [...now.keys()].sort();
  const schedule = ordered.filter((id) => was.has(id) && (start !== undefined || runs(now.get(id))) && (was.get(id)!.expression !== now.get(id)!.expression || was.get(id)!.timezone !== now.get(id)!.timezone));
  if (schedule.length) {
    const { count, list } = transitions<SettingsV2CronSchedule>(schedule, (id) => {
      const a = was.get(id)!, b = now.get(id)!;
      const value = { before: { expression: a.expression, timezone: a.timezone }, after: { expression: b.expression, timezone: b.timezone } };
      return fits(value.before) && fits(value.after) ? value : undefined;
    });
    emit("trigger-schedule-changed", { count, ...(list === undefined ? {} : { schedules: list }), ...uncertain });
  }
  const retained = (list: readonly string[], removed: boolean) => {
    const states = new Set(list.map((id) => override(id)));
    if (list.length) emit("cron-override-retained", { ...named(list), override: states.size > 1 ? "mixed" : states.has(false) ? "paused" : "resumed", ...(removed ? { removed: true as const } : {}) });
  };
  retained(ordered.filter((id) => !was.has(id) && override(id) !== undefined), false);
  retained([...was.keys()].sort().filter((id) => !now.has(id) && override(id) !== undefined), true);
  const started = ordered.filter((id) => runs(now.get(id)) && !runs(was.get(id)));
  if (started.length) emit("interaction-starts-run", { ...named(started), ...uncertain });
  if (start !== undefined) {
    const added = ordered.filter((id) => !was.has(id));
    const removed = [...was.keys()].filter((id) => !now.has(id)).sort();
    if (added.length) emit("folder-jobs-added", named(added));
    if (removed.length) emit("folder-jobs-removed", named(removed));
  }
  const armed = ordered.filter((id) => now.get(id)!.preflight !== undefined && (start !== undefined && folderIds.has(id) &&
    (reloadedFolder || !was.has(id) || !equal(was.get(id)!.preflight, now.get(id)!.preflight)) || runs(now.get(id)) && (!runs(was.get(id)) || was.get(id)!.preflight === undefined)));
  if (armed.length) emit("preflight-armed", { ...named(armed), ...uncertain });
  const delivery = ordered.filter((id) => (start !== undefined || runs(now.get(id))) && (was.has(id) ? !equal(target(was.get(id)!), target(now.get(id)!)) : now.get(id)!.notify === true));
  if (delivery.length) {
    const { count, list } = transitions<SettingsV2CronTarget>(delivery, (id) => ({ ...(was.has(id) ? { before: target(was.get(id)!) } : {}), after: target(now.get(id)!) }));
    emit("notification-destination-changed", { count, ...(list === undefined ? {} : { targets: list }), ...uncertain });
  }
  const routes = ordered.filter((id) => (start !== undefined || runs(now.get(id))) && (was.has(id) ? !equal(route(was.get(id)!), route(now.get(id)!)) : now.get(id)!.model !== undefined || now.get(id)!.effort !== undefined));
  if (routes.length) {
    const { count, list } = transitions<SettingsV2CronRoute>(routes, (id) => {
      const value = { ...(was.has(id) ? { before: route(was.get(id)!) } : {}), after: route(now.get(id)!) };
      return fitsRoute(value.after) && (value.before === undefined || fitsRoute(value.before)) ? value : undefined;
    });
    emit("trigger-route-changed", { count, ...(list === undefined ? {} : { routes: list }), ...uncertain });
  }
  const volume = { before: [...was.values()].filter(runs).length, after: [...now.values()].filter(runs).length };
  if (!unverifiedPrior && volume.before !== volume.after) emit("trigger-volume-changed", { volume, ...uncertain });
  return effects;
}

const pairOf = (value: Record<string, unknown> | undefined) => [value?.notify, value?.notifyConversationId];
/**
 * The audience a candidate config allows at the next start, through the
 * channels' own credential-free structure parsers: the same layering and
 * normalization the adapters apply. Unknown (no list anywhere, or a structure
 * the parser refuses, which full validation reports) leaves the loaded
 * destinations in charge.
 */
function audience(json: SettingsJson, env: Env): NotifyAudience {
  const listed = (section: unknown, keys: readonly string[], names: readonly string[]) =>
    keys.some((key) => record(section)?.[key] !== undefined) || names.some((name) => env[name] !== undefined);
  const parse = <T>(run: () => T) => { try { return run(); } catch { return undefined; } };
  const telegram = listed(json.telegram, ["allowAllChats", "allowedChatIds"], ["MONO_AGENT_TELEGRAM_ALLOW_ALL_CHATS", "MONO_AGENT_TELEGRAM_ALLOWED_CHAT_IDS"])
    ? parse(() => parseTelegramAdapterStructure(json, { ...env })) : undefined;
  const slack = listed(json.slack, ["allowAllChannels", "allowedChannelIds"], ["MONO_AGENT_SLACK_ALLOW_ALL_CHANNELS", "MONO_AGENT_SLACK_ALLOWED_CHANNEL_IDS"])
    ? parse(() => parseSlackAdapterStructure(json, { ...env })) : undefined;
  return { telegram: telegram && { allowAllChats: telegram.allowAllChats, allowedChatIds: telegram.allowedChatIds },
    slack: slack && { allowAllChannels: slack.allowAllChannels, allowedChannelIds: slack.allowedChannelIds } };
}
const audienceFields = { telegram: ["telegram.allowedChatIds", ["allowAllChats", "allowedChatIds"]], slack: ["slack.allowedChannelIds", ["allowAllChannels", "allowedChannelIds"]] } as const;

/** A trigger list whose rows choose where results go: scheduled jobs, or Webhook endpoints. */
export interface TriggerRowList {
  readonly field: "cron.jobs" | "webhook.endpoints";
  readonly rows: (json: SettingsJson) => readonly unknown[];
  /** The identity a saved row is matched by. */
  readonly id: (row: Record<string, unknown>) => string | undefined;
}
const cronList: TriggerRowList = { field: FIELD, rows: rawRows, id: (row) => typeof row.id === "string" ? row.id : undefined };

/**
 * Refuse new result destinations the running agent cannot message, and those
 * outside the audience the candidate allows at the next start: the loaded
 * choices intersected with the saved and drafted allowlist. One the same
 * draft removes names both rows.
 */
export function cronDestinationIssues(old: SettingsJson, next: SettingsJson, loaded: readonly NotifyDestination[] | undefined, env: Env = {}): SettingsV2Issue[] {
  return triggerDestinationIssues(old, next, loaded, env, cronList);
}
export function triggerDestinationIssues(old: SettingsJson, next: SettingsJson, loaded: readonly NotifyDestination[] | undefined, env: Env, list: TriggerRowList): SettingsV2Issue[] {
  if (equal(list.rows(old), list.rows(next))) return [];
  const offered = cronDestinations(loaded).destinations;
  const prior = new Map(list.rows(old).flatMap((row) => { const r = record(row), id = r === undefined ? undefined : list.id(r); return id === undefined ? [] : [[id, r!] as const]; }));
  const before = audience(old, env), after = audience(next, env);
  for (const raw of list.rows(next)) {
    const row = record(raw);
    if (row === undefined) continue;
    const id = list.id(row);
    const saved = id === undefined ? undefined : prior.get(id);
    if (saved !== undefined && equal(pairOf(saved), pairOf(row))) continue;
    // New edits are Off or an explicit, listed destination. Inherited is offered only while saved.
    const value = row.notifyConversationId;
    const listed = typeof value === "string" && Array.isArray(offered) && offered.some((entry) => entry.value === value);
    if (!listed && !(row.notify !== true && (value === undefined || value === saved?.notifyConversationId))) {
      return [{ code: offered === "collection-too-large" && typeof value === "string" ? "collection-too-large" : "destination-unavailable", field: list.field }];
    }
    if (row.notify !== true || typeof value !== "string") continue;
    // A listed destination must still be allowed by the audience the candidate saves.
    const channel = channelIdForConversation(value);
    if ((channel !== "telegram" && channel !== "slack") || notifyAudienceAllows(value, channel, after)) continue;
    const [field, keys] = audienceFields[channel];
    const changed = keys.some((key) => !equal(record(old[channel])?.[key], record(next[channel])?.[key]));
    return changed && notifyAudienceAllows(value, channel, before)
      ? [{ code: "destination-removed", field: list.field }, { code: "destination-removed", field: field as SettingsV2Field }]
      : [{ code: "destination-unavailable", field: list.field }];
  }
  return [];
}
