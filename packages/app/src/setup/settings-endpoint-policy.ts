import { isAbsolute, relative, sep, basename } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import type { NotifyDestination, SettingsJson } from "@mono-agent/contracts";
import { SETTINGS_V2_CRON_EFFECT_JOBS, type SettingsV2CronChange, type SettingsV2CronRoute, type SettingsV2CronTarget, type SettingsV2Effect,
  type SettingsV2EndpointProjection, type SettingsV2EndpointRow, type SettingsV2Issue } from "@mono-agent/channel-operator";
import { DEFAULT_WEBHOOK_ENDPOINT, isLiteralWebhookPath, isRoutableWebhookEndpointPath, isWebhookPathPattern, isWebhookStatusRoute, loadWebhookAdapterConfig, loadWebhookEndpointSources,
  normalizeWebhookEndpointConfig, parseWebhookListenerConfig, webhookEndpointListSource, webhookEndpointPathsMayOverlap, webhookEndpointRouteKey, webhookStatusBasePath,
  type WebhookEndpointConfig, type WebhookEndpointListSource, type WebhookInvocationMode } from "@mono-agent/trigger-webhook";
import { record } from "./agent-settings-registry.js";
import { cronDestinationLabel, cronDestinations, triggerDestinationIssues, type TriggerRowList } from "./settings-cron-policy.js";
import { captureWebhookStartupInput, readWebhookTriggerFolder } from "./settings-trigger-inputs.js";
import { ENDPOINT_START_KEYS, WEBHOOK_FOLDER_START_KEYS, startEnvironments } from "./settings-trigger-starts.js";

import { folderIssue, folderReviewEvidence, reviewTriggerFolders, type ReviewedTriggerFolder, triggerFolderChanged } from "./settings-trigger-folders.js";

type Env = Readonly<Record<string, string | undefined>>;
export const ENDPOINTS_ENV = "MONO_AGENT_WEBHOOK_ENDPOINTS_JSON";
const FIELD = "webhook.endpoints" as const;
/** Console-authored names stay readable in request metadata, logs and effect parameters. Saved names are kept as written. */
const NEW_ENDPOINT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
/** Names an effect may carry; others are counted, not named. */
const EFFECT_NAME = /^[A-Za-z0-9_.-]{1,64}$/u;
/** The older single-endpoint fields; with `endpoints` and `dir` they decide which endpoints load. */
const LEGACY_FIELDS = ["path", "prompt", "notify", "notifyConversationId", "model", "effort"] as const;
const present = (value: string | undefined) => typeof value === "string" && value.trim() !== "";
const safeValue = (value: string) => value.trim() === value && value !== "" && Buffer.byteLength(value) <= 255 && !/[\p{Cc}\p{Cf}]/u.test(value);
const section = (json: SettingsJson) => record(json.webhook) ?? {};
const rawRows = (json: SettingsJson) => Array.isArray(section(json).endpoints) ? section(json).endpoints as readonly unknown[] : [];
const environments = (durable: Env | null | undefined, live: Env) => startEnvironments(durable, live, ENDPOINT_START_KEYS);

/** The identity a row loads under: its name, or the last segment of its path. Undefined when the loader would refuse it. */
function loadedName(row: unknown): string | undefined {
  try { return normalizeWebhookEndpointConfig(row).name; } catch { return typeof record(row)?.name === "string" ? record(row)!.name as string : undefined; }
}
export const endpointRows: TriggerRowList = { field: FIELD, rows: rawRows, id: loadedName };

/**
 * Whether a config edit touches what decides the endpoints and how they
 * answer: the list, its folder, the older single-endpoint fields, or the
 * listener default every endpoint without its own answer mode inherits.
 */
export function endpointInputsChanged(old: SettingsJson, next: SettingsJson): boolean {
  const a = section(old), b = section(next);
  return ["endpoints", "dir", "defaultMode", ...LEGACY_FIELDS].some((key) => !equal(a[key], b[key]));
}

interface Sources {
  readonly list: WebhookEndpointListSource;
  readonly defaultMode: WebhookInvocationMode;
  /** Whether the listener this start loads is on; undefined when its settings do not load. */
  readonly listener?: boolean;
  readonly inline?: readonly WebhookEndpointConfig[];
  readonly environment?: readonly WebhookEndpointConfig[];
  readonly legacy?: WebhookEndpointConfig;
  readonly folder?: readonly { readonly file?: string; readonly endpoint: WebhookEndpointConfig }[];
  /** The folder this start's loader resolved, as it passes it to the reader. */
  readonly binding?: string;
}
async function sources(json: SettingsJson, env: Env, cwd: string, manifest?: ReviewedTriggerFolder): Promise<Sources> {
  const attempt = async <T>(run: () => Promise<T> | T) => { try { return await run(); } catch { return undefined; } };
  const list = webhookEndpointListSource(json, env);
  const listener = await attempt(() => parseWebhookListenerConfig(json, { ...env }));
  const defaultMode = listener?.defaultMode ?? "sync";
  const { endpoints: _endpoints, ...legacyFields } = section(json);
  const { [ENDPOINTS_ENV]: _list, ...legacyEnv } = env;
  const mode = { MONO_AGENT_WEBHOOK_DEFAULT_MODE: defaultMode };
  let binding: string | undefined;
  const [inline, environment, legacy, folder] = await Promise.all([
    list === "config" ? attempt(async () => (await loadWebhookEndpointSources({ env: mode, json: { webhook: { endpoints: section(json).endpoints } } as SettingsJson })).inline) : undefined,
    list === "environment" ? attempt(async () => (await loadWebhookEndpointSources({ env: { ...mode, [ENDPOINTS_ENV]: env[ENDPOINTS_ENV] }, json: {} })).inline) : undefined,
    list === "legacy" ? attempt(async () => (await loadWebhookEndpointSources({ env: { ...legacyEnv, ...mode }, json: { webhook: legacyFields } as SettingsJson })).inline[0]) : undefined,
    // The folder is read only through the verified, bounded manifest reader,
    // at the path the loader itself resolves from the shell and saved values.
    attempt(async () => (await loadWebhookEndpointSources({ cwd, env: { ...mode, MONO_AGENT_WEBHOOK_DIR: env.MONO_AGENT_WEBHOOK_DIR },
      json: { webhook: { ...(legacyFields.dir === undefined ? {} : { dir: legacyFields.dir }) } } as SettingsJson,
      readFolder: (folder) => { binding = folder.path; return manifest === undefined ? readWebhookTriggerFolder(folder) : manifest.readFolder(folder); } })).folder),
  ]);
  return { list, defaultMode, ...(listener === undefined ? {} : { listener: listener.enabled }), ...(inline === undefined ? {} : { inline }),
    ...(environment === undefined ? {} : { environment }), ...(legacy === undefined ? {} : { legacy }), ...(folder === undefined ? {} : { folder }),
    ...(binding === undefined ? {} : { binding }) };
}
const listed = (s: Sources) => s.list === "environment" ? s.environment : s.list === "config" ? s.inline : s.list === "legacy" ? (s.legacy === undefined ? undefined : [s.legacy]) : [];
interface Loaded extends WebhookEndpointConfig { readonly builtin?: true }
/** The endpoints a start loads, in order; the built-in one while none is defined. Undefined when a source cannot be read. */
function effective(s: Sources): readonly Loaded[] | undefined {
  const rows = listed(s);
  if (rows === undefined || s.folder === undefined) return undefined;
  const merged = [...rows, ...s.folder.map(({ endpoint }) => endpoint)];
  return merged.length ? merged : [{ ...DEFAULT_WEBHOOK_ENDPOINT, mode: s.defaultMode, enabled: true, builtin: true }];
}
const lockedRow = (source: SettingsV2EndpointRow["source"], endpoint: WebhookEndpointConfig, file?: string): SettingsV2EndpointRow | undefined => {
  if (!safeValue(endpoint.name) || !safeValue(endpoint.path) || (file !== undefined && !safeValue(file))) return undefined;
  return { source, name: endpoint.name, path: endpoint.path, enabled: endpoint.enabled, mode: endpoint.mode, ...(file === undefined ? {} : { file }),
    ...(isWebhookPathPattern(endpoint.path) ? { pattern: true as const } : {}) };
};

/** The environment a projection or policy reads: the saved one (null when unverifiable) and this process's. */
export interface EndpointEnvironmentInput { readonly durable: Env | null | undefined; readonly live: Env }

/** The read-only Webhook endpoints projection: sources, the built-in endpoint and destinations. */
export async function endpointProjection(json: SettingsJson, env: EndpointEnvironmentInput, cwd: string, options: {
  readonly destinations?: readonly NotifyDestination[] | undefined;
}): Promise<SettingsV2EndpointProjection> {
  const [managed, shell] = environments(env.durable, env.live);
  const s = await sources(json, managed, cwd);
  // Each start's winning sources are shown; where this shell's differ, its own are This run only.
  const h = shell === undefined ? undefined : await sources(json, shell, cwd);
  const ownsList = (list: WebhookEndpointListSource) => list === "environment" || list === "legacy";
  const shellList = h !== undefined && ownsList(h.list) && (h.list !== s.list || !equal(h.environment, s.environment) || !equal(h.legacy, s.legacy));
  // Folders are told apart by the path each start's loader read.
  const shellFolder = h !== undefined && h.binding !== s.binding;
  const filed = ({ binding }: Sources) => {
    if (binding === undefined) return (file: string) => file;
    const within = relative(cwd, binding);
    const prefix = within === "" ? "" : within.startsWith("..") || isAbsolute(within) ? basename(binding) : within.split(sep).join("/");
    return (file: string) => { const path = prefix ? `${prefix}/${file}` : file; return safeValue(path) ? path : file; };
  };
  const mark = (row: SettingsV2EndpointRow | undefined, only: boolean) => row === undefined || !only ? row : { ...row, runOnly: true as const };
  const listRows = (from: Sources, only: boolean) => [...(from.environment ?? []).map((endpoint) => mark(lockedRow("environment", endpoint), only)),
    ...(from.legacy === undefined ? [] : [mark(lockedRow("legacy", from.legacy), only)])];
  const folderRows = (from: Sources, only: boolean) => { const name = filed(from);
    return (from.folder ?? []).map(({ file, endpoint }) => mark(lockedRow("folder", endpoint, name(file ?? `${endpoint.name}.md`)), only)); };
  // While nothing defines an endpoint, a start synthesizes one. When only this
  // shell's start does (its own values remove what the managed start loads),
  // the built-in row is This run only and the list source is marked.
  const builtinRow = (from: Sources) => lockedRow("builtin", { ...DEFAULT_WEBHOOK_ENDPOINT, mode: from.defaultMode, enabled: true });
  const managedBuiltin = effective(s)?.[0]?.builtin === true;
  const shellBuiltin = h !== undefined && !managedBuiltin && effective(h)?.[0]?.builtin === true;
  const builtin = managedBuiltin ? [builtinRow(s)] : shellBuiltin ? [mark(builtinRow(h!), true)] : [];
  const candidates = [...listRows(s, false), ...(shellList ? listRows(h!, true) : []), ...folderRows(s, false), ...(shellFolder ? folderRows(h!, true) : []), ...builtin];
  const rows = candidates.filter((row): row is SettingsV2EndpointRow => row !== undefined).slice(0, 128);
  // As for Scheduled jobs, the count stands only when the saved environment was
  // read and each start's own loader accepts exactly the endpoints projected
  // from that start's sources, in order (the built-in one included).
  const accepted = async (from: Sources, start: Env) => {
    const expected = effective(from);
    if (expected === undefined) return false;
    try {
      const { config, refusal } = await captureWebhookStartupInput({ cwd, env: start, json });
      return refusal === undefined && !(config instanceof Error) && equal(config.endpoints, expected.map(({ builtin: _builtin, ...endpoint }) => endpoint));
    } catch { return false; }
  };
  const partial = env.durable === null || rows.length < candidates.length || !await accepted(s, managed) || h !== undefined && !await accepted(h, shell!);
  // This shell's own list is counted only when it is shown as This run only rows (its own list, or the built-in endpoint).
  const runOnlyPartial = h !== undefined && h.list !== "none" && !shellList && !shellBuiltin
    && !(h.list === s.list && equal(h.inline, s.inline) && equal(h.environment, s.environment) && equal(h.legacy, s.legacy));
  // The built-in endpoint carries the list marker only when this shell's inline list source differs; a folder-only
  // difference (the shell's folder is empty) is the folder marker alone.
  const listDiffers = h !== undefined && (h.list !== s.list || !equal(h.inline, s.inline) || !equal(h.environment, s.environment) || !equal(h.legacy, s.legacy));
  const marked = [...(shellList || shellBuiltin && listDiffers ? ["list" as const] : []), ...(shellFolder ? ["folder" as const] : [])];
  return { list: s.list, rows, defaultMode: s.defaultMode, ...(partial ? { partial: true as const } : {}), ...(runOnlyPartial ? { runOnlyPartial: true as const } : {}),
    ...(s.folder === undefined || shellFolder && h!.folder === undefined ? { folder: "unavailable" as const } : {}),
    ...cronDestinations(options.destinations), ...(marked.length ? { runOnly: marked } : {}) };
}

interface EndpointPolicyInput {
  readonly cwd: string;
  /** The saved environment the next start reads; null when it could not be verified. */
  readonly env: Env | null;
  /** This process's environment; a shell-only source stays a source for every check. */
  readonly live: Env;
  readonly undo?: boolean;
}
const START_NAMES = ["managed", "shell"] as const;
const target = (endpoint: WebhookEndpointConfig): SettingsV2CronTarget => endpoint.notify !== true ? { kind: "off" }
  : endpoint.notifyConversationId === undefined ? { kind: "inherited" } : { kind: "chosen", label: cronDestinationLabel(endpoint.notifyConversationId) };
const route = (endpoint: WebhookEndpointConfig): SettingsV2CronRoute => ({ ...(endpoint.model === undefined ? {} : { model: endpoint.model }),
  ...(endpoint.effort === undefined ? {} : { effort: endpoint.effort }) });
const fitsRoute = (value: SettingsV2CronRoute) => Buffer.byteLength(value.model ?? "") <= 256 && Buffer.byteLength(value.effort ?? "") <= 32;
/** Up to three named per-endpoint transitions; the effect's count discloses the rest. */
function transitions<T>(names: readonly string[], part: (name: string) => { readonly before?: T; readonly after: T } | undefined) {
  const list: SettingsV2CronChange<T>[] = [];
  for (const name of names) {
    if (list.length === SETTINGS_V2_CRON_EFFECT_JOBS) break;
    const value = EFFECT_NAME.test(name) ? part(name) : undefined;
    if (value !== undefined) list.push({ name, ...value });
  }
  return { count: names.length, ...(list.length ? { list } : {}) };
}
const named = (names: readonly string[]) => ({ count: names.length, names: names.filter((name) => EFFECT_NAME.test(name)).slice(0, SETTINGS_V2_CRON_EFFECT_JOBS) });

/**
 * One evaluator for Save, every Undo path and offline restore. Endpoint rows
 * follow the adapter's own loader; the console adds literal-path and
 * case-folded route checks only for what it authors.
 */
export async function endpointSettingsPolicy(old: SettingsJson, next: SettingsJson, input: EndpointPolicyInput) {
  const issues: SettingsV2Issue[] = [], effects: SettingsV2Effect[] = [];
  // Folder contents and both starts' inputs are bound by candidate validation, never here.
  // A listener default change reaches every endpoint that inherits its answer mode.
  if (!endpointInputsChanged(old, next)) return { issues, effects };
  const issue = (code: SettingsV2Issue["code"]) => { if (!issues.some((entry) => entry.code === code)) issues.push({ code, field: FIELD }); };
  const listChanged = !equal(section(old).endpoints, section(next).endpoints);
  const edit = !input.undo && listChanged;
  if (edit && input.env === null) issue("durable-env-unavailable");
  const starts = startEnvironments(input.env, input.live, triggerFolderChanged("webhook", old, next) ? WEBHOOK_FOLDER_START_KEYS : ENDPOINT_START_KEYS);
  // Only the managed start's own environment list makes config edits ineffective.
  if (edit && present(starts[0][ENDPOINTS_ENV])) issue("environment");
  const binding = await reviewTriggerFolders("webhook", old, next, input, starts);
  const folderProof = folderReviewEvidence(binding.reviews);
  if (binding.issues.length) return { issues: [...issues, ...binding.issues], effects, folderProof };
  const reviews = await Promise.all(starts.map(async (env, i) => ({ before: await sources(old, env, input.cwd, binding.reviews[i]?.prior),
    after: await sources(next, env, input.cwd, binding.reviews[i]?.proposed) })));
  for (const [i, review] of binding.reviews.entries()) {
    if (review === undefined) continue;
    const env = starts[i]!, { before, after } = reviews[i]!;
    const folder = (after.folder ?? []).map(({ endpoint }) => endpoint);
    const all = [...(listed(after) ?? []), ...folder];
    // The full loader checks adapter identity and syntax. In addition, compare
    // newly bound rows with the listener matcher, even if disabled, without
    // retroactively policing overlaps among retained rows.
    let reason: SettingsV2Issue["reason"];
    if (review.applies) {
      const builtin = review.prior.refusal === undefined && effective(before)?.some(({ builtin }) => builtin) === true;
      const reserved = [...all.map(({ path }) => path), ...(builtin ? [DEFAULT_WEBHOOK_ENDPOINT.path] : [])];
      for (const endpoint of folder) {
        if (!isRoutableWebhookEndpointPath(endpoint.path)) { reason = "invalid"; break; }
        const others = all.filter((row) => row !== endpoint);
        if (others.some(({ name, path }) => name === endpoint.name || webhookEndpointRouteKey(path) === webhookEndpointRouteKey(endpoint.path))) {
          reason = "duplicate-endpoint"; break;
        }
        if (others.some(({ path }) => webhookEndpointPathsMayOverlap(endpoint.path, path))
          || builtin && webhookEndpointPathsMayOverlap(endpoint.path, DEFAULT_WEBHOOK_ENDPOINT.path)
          || reserved.some((path) => webhookEndpointPathsMayOverlap(endpoint.path, `${webhookStatusBasePath(path)}/:requestId`))) reason = "path-overlap";
      }
    }
    if (reason === undefined) {
      try { await loadWebhookAdapterConfig({ cwd: input.cwd, env: { ...env }, json: next, readFolder: review.proposed.readFolder }); }
      catch { reason = "invalid"; }
    }
    if (reason !== undefined) issues.push(folderIssue("webhook", i, reason));
  }
  for (const { before, after } of reviews) {
    if (edit && before.list === "legacy" && after.list === "config") issue("endpoint-legacy");
    if (edit && before.list === "config" && after.list === "legacy") issue("endpoint-legacy-revealed");
  }
  // Saved rows by the name they load under; a row is new or changed when it differs from the saved one.
  const prior = new Map(rawRows(old).flatMap((row) => { const name = loadedName(row); return name === undefined ? [] : [[name, row] as const]; }));
  const authored = new Set<unknown>();
  if (edit) {
    const kept = new Set<string>();
    for (const [index, row] of rawRows(next).entries()) {
      const name = loadedName(row);
      const saved = name === undefined ? undefined : prior.get(name);
      if (name !== undefined) kept.add(name);
      if (saved !== undefined && equal(saved, row)) continue;
      // A saved route pattern is kept as written and edited in the agent folder.
      if (saved !== undefined && typeof record(saved)?.path === "string" && isWebhookPathPattern(record(saved)!.path as string)) { issue("endpoint-path-pattern"); continue; }
      let endpoint: WebhookEndpointConfig;
      try { endpoint = normalizeWebhookEndpointConfig(row, index); } catch { issue("invalid-value"); continue; }
      if (saved === undefined && (record(row)?.name !== endpoint.name || !NEW_ENDPOINT_NAME.test(endpoint.name))) { issue("invalid-value"); continue; }
      if (saved !== undefined && equal(record(saved)?.path, record(row)?.path)) continue;
      // New and edited paths are literal segments only, in the listener's own form.
      if (!isLiteralWebhookPath(String(record(row)?.path))) { issue("endpoint-path-pattern"); continue; }
      authored.add(row);
    }
    for (const [name, row] of prior) {
      if (!kept.has(name) && typeof record(row)?.path === "string" && isWebhookPathPattern(record(row)!.path as string)) issue("endpoint-path-pattern");
    }
  }
  // Every start's endpoints, disabled ones included: names are exact, paths are
  // compared as the listener routes them (case-folded, trailing slash ignored),
  // and an authored path must not overlap anything the start loads.
  const rejected = reviews.map(({ after }) => {
    if (!listChanged) return undefined;
    const config = after.list === "config" ? rawRows(next).map((row, index) => { try { return { row, endpoint: normalizeWebhookEndpointConfig(row, index, after.defaultMode) }; } catch { return undefined; } })
      .filter((entry) => entry !== undefined) : undefined;
    const all: { readonly row?: unknown; readonly endpoint: WebhookEndpointConfig }[] = [...(config ?? (listed(after) ?? []).map((endpoint) => ({ endpoint }))),
      ...(after.folder ?? []).map(({ endpoint }) => ({ endpoint }))];
    const key = (path: string) => { try { return webhookEndpointRouteKey(path); } catch { return undefined; } };
    // Only what this edit authors is held to the console's rules: an existing
    // pair that loads today (two paths differing only in case) is never refused.
    let overlap = false;
    for (const { row, endpoint } of all) {
      if (!authored.has(row)) continue;
      const others = all.filter((entry) => entry.endpoint !== endpoint).map((entry) => entry.endpoint);
      if (others.some((other) => other.name === endpoint.name || key(other.path) === key(endpoint.path))) return "duplicate-endpoint" as const;
      if (others.some((other) => webhookEndpointPathsMayOverlap(endpoint.path, other.path)) || isWebhookStatusRoute(endpoint.path, all.map((entry) => entry.endpoint.path))) overlap = true;
    }
    return overlap ? "overlap" as const : undefined;
  });
  if (rejected.some((reason) => reason === "overlap")) issue("endpoint-path-overlap");
  const duplicates = rejected.map((reason) => reason === "duplicate-endpoint" ? reason : undefined);
  // A duplicate in every start is the plain refusal; when the starts differ, a duplicate in one names it.
  if (duplicates.every((reason) => reason !== undefined)) issue("duplicate-endpoint");
  else if (starts.length > 1) {
    const index = duplicates.findIndex((reason) => reason !== undefined);
    if (index >= 0) issues.push({ code: "endpoint-start-rejected", field: FIELD, start: START_NAMES[index]!, reason: "duplicate-endpoint" });
  }
  const result = { issues, effects, folderProof };
  if (issues.length) return result;
  for (const [index, pair] of reviews.entries()) {
    const review = binding.reviews[index];
    if (review === undefined ? index !== 0 : !review.applies && !listChanged && section(old).defaultMode === section(next).defaultMode) continue;
    effects.push(...endpointEffects(pair.before, pair.after, review === undefined ? undefined : START_NAMES[index], review?.prior.refusal !== undefined));
  }
  return result;
}

function endpointEffects(before: Sources, after: Sources, start: SettingsV2Effect["start"], unverifiedPrior: boolean): SettingsV2Effect[] {
  const effects: SettingsV2Effect[] = [];
  const was = effective(before), now = effective(after);
  if (was === undefined || now === undefined) return effects;
  // Effects describe what accepts requests: an enabled endpoint on a listener that is on.
  const accepting = (list: readonly Loaded[], listener: boolean | undefined) => new Map(list.filter((endpoint) => endpoint.enabled && listener === true).map((endpoint) => [endpoint.name, endpoint]));
  const a = accepting(was, before.listener), b = accepting(now, after.listener);
  const emit = (code: SettingsV2Effect["code"], details: Omit<SettingsV2Effect, "code" | "channel"> = {}) => effects.push({ code, channel: "webhook-endpoints", ...(start === undefined ? {} : { start }), ...details });
  const builtinBefore = [...a.values()].some(({ builtin }) => builtin), builtinAfter = [...b.values()].some(({ builtin }) => builtin);
  const atDefault = (map: ReadonlyMap<string, Loaded>) => [...map.values()].some(({ path, builtin }) => !builtin && webhookEndpointRouteKey(path) === DEFAULT_WEBHOOK_ENDPOINT.path);
  if (!unverifiedPrior && builtinBefore && !builtinAfter && (start !== undefined || !atDefault(b))) emit("builtin-endpoint-changed", { builtin: "replaced" });
  if (!unverifiedPrior && builtinAfter && !builtinBefore && (start !== undefined || !atDefault(a))) emit("builtin-endpoint-changed", { builtin: "returns" });
  const ordered = [...b.keys()].filter((name) => !b.get(name)!.builtin).sort();
  // Binding changes also disclose configuration differences for loaded rows
  // that are disabled. Accepting/stopping and volume remain effective only.
  const oldRows = start === undefined ? a : new Map(was.map((row) => [row.name, row]));
  const nextRows = start === undefined ? b : new Map(now.map((row) => [row.name, row]));
  const loaded = [...nextRows.keys()].filter((name) => !nextRows.get(name)!.builtin).sort();
  const kept = loaded.filter((name) => oldRows.has(name) && !oldRows.get(name)!.builtin);
  const started = ordered.filter((name) => !a.has(name) || a.get(name)!.builtin);
  if (started.length) emit("interaction-starts-run", named(started));
  if (start !== undefined && !unverifiedPrior) {
    const stopped = [...a].filter(([name, row]) => !row.builtin && (!b.has(name) || b.get(name)!.builtin)).map(([name]) => name).sort();
    if (stopped.length) emit("folder-endpoints-stopped", named(stopped));
  }
  const moved = kept.filter((name) => webhookEndpointRouteKey(oldRows.get(name)!.path) !== webhookEndpointRouteKey(nextRows.get(name)!.path));
  if (moved.length) {
    const { count, list } = transitions<string>(moved, (name) => { const value = { before: oldRows.get(name)!.path, after: nextRows.get(name)!.path };
      return safeValue(value.before) && safeValue(value.after) ? value : undefined; });
    emit("endpoint-path-changed", { count, ...(list === undefined ? {} : { paths: list }) });
  }
  // The built-in endpoint inherits the listener default too.
  const answered = [...kept, ...(builtinBefore && builtinAfter ? [DEFAULT_WEBHOOK_ENDPOINT.name] : [])].filter((name) => oldRows.get(name)!.mode !== nextRows.get(name)!.mode);
  if (answered.length) {
    const { count, list } = transitions<"sync" | "async">(answered, (name) => ({ before: oldRows.get(name)!.mode, after: nextRows.get(name)!.mode }));
    emit("endpoint-mode-changed", { count, ...(list === undefined ? {} : { modes: list }) });
  }
  const delivery = loaded.filter((name) => kept.includes(name) ? !equal(target(oldRows.get(name)!), target(nextRows.get(name)!)) : nextRows.get(name)!.notify === true);
  if (delivery.length) {
    const { count, list } = transitions<SettingsV2CronTarget>(delivery, (name) => ({ ...(kept.includes(name) ? { before: target(oldRows.get(name)!) } : {}), after: target(nextRows.get(name)!) }));
    emit("notification-destination-changed", { count, ...(list === undefined ? {} : { targets: list }) });
  }
  const routes = loaded.filter((name) => kept.includes(name) ? !equal(route(oldRows.get(name)!), route(nextRows.get(name)!)) : nextRows.get(name)!.model !== undefined || nextRows.get(name)!.effort !== undefined);
  if (routes.length) {
    const { count, list } = transitions<SettingsV2CronRoute>(routes, (name) => {
      const value = { ...(kept.includes(name) ? { before: route(oldRows.get(name)!) } : {}), after: route(nextRows.get(name)!) };
      return fitsRoute(value.after) && (value.before === undefined || fitsRoute(value.before)) ? value : undefined;
    });
    emit("trigger-route-changed", { count, ...(list === undefined ? {} : { routes: list }) });
  }
  if (!unverifiedPrior && a.size !== b.size) emit("trigger-volume-changed", { volume: { before: a.size, after: b.size } });
  return effects;
}

/** Refuse new result destinations the running agent cannot message, as for Scheduled jobs. */
export function endpointDestinationIssues(old: SettingsJson, next: SettingsJson, loaded: readonly NotifyDestination[] | undefined, env: Env): SettingsV2Issue[] {
  return triggerDestinationIssues(old, next, loaded, env, endpointRows);
}
