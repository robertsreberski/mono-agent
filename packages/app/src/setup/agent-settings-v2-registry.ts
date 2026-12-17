import { DEFAULT_SANDBOX_DENY_WRITE } from "@mono-agent/turn/host/sandbox";
import { isDeepStrictEqual as equal } from "node:util";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, SETTINGS_V2_MAX_ROWS, parseSettingsV2Value, settingsV2Rows, type SettingsV2Edit, type SettingsV2Field, type SettingsV2Issue, type SettingsV2Projection, type SettingsV2ReadOptions, type SettingsV2Value } from "@mono-agent/channel-operator";
import type { MonoAgentConfig } from "@mono-agent/config";
import { ANTIGRAVITY_EFFORT_ORDER, mergeSettingsJsonPatch, type SettingsJson, type SettingsJsonValue } from "@mono-agent/contracts";
import { lookup, record, type MutableJson } from "./agent-settings-registry.js";

import { validateAuthoredProviderEndpoint } from "@mono-agent/turn/host/config";
import { isWebhookPathPattern, normalizeWebhookEndpointConfig } from "@mono-agent/trigger-webhook";
import { channelSavedValue } from "./settings-channel-policy.js";
import { settingsProviderRows } from "./settings-provider-rows.js";
import { allModelRoleNames, usesAntigravitySemantics, usesHelperSemantics, usesSubagentAgentDefault } from "./settings-helpers.js";

const searxng = "tools.web.search.searxng.endpoint";
const legacySearxng = "tools.web.search.endpoint";
const ollama = "tools.web.search.ollama.baseUrl";
const browserCommand = "tools.web.fetch.browserCommand";
const endpointOptions = (id: SettingsV2Field, value: string, json: SettingsJson) => ({ trustPublicUrl:
  id === ollama && (new URL(value).origin === "https://ollama.com" || lookup(json, "tools.web.search.ollama.trustPublicUrl") === true) });
function endpointIsSafe(id: SettingsV2Field, raw: unknown, json: SettingsJson) {
  try {
    if (typeof raw !== "string") return false;
    validateAuthoredProviderEndpoint(raw, endpointOptions(id, raw, json));
    const url = new URL(raw);
    if (id === searxng) return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return url.pathname === "/";
  } catch { return false; }
}
function webChain(raw: unknown) {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) { try { return JSON.parse(trimmed) as unknown; } catch { return raw; } }
  return trimmed.split(",").map((item) => item.trim());
}
const hostedKeyBound = (json: SettingsJson, loaded: MonoAgentConfig) => lookup(json, "tools.web.search.ollama.apiKeyEnv") !== undefined || loaded.tools.web?.search.ollama?.apiKeyEnv !== undefined;
export const protectedFields = new Set<SettingsV2Field>(["sandbox.network.mode", "sandbox.network.allowlist", "sandbox.readableRoots", "sandbox.writableRoots", "sandbox.denyWrite"]);
const mcpFields = new Set<SettingsV2Field>(["tools.mcpRequestContextServers", "tools.continuationServers"]);
const pathField = (id: SettingsV2Field) => id === "tools.mcpConfigPath" || id.startsWith("tools.computerUse.")
  || id === browserCommand || id === "tools.web.fetch.render"
  || (id !== "sandbox.denyWrite" && SETTINGS_V2_FIELDS[id][2] === "folders");
const desktopFields = new Set<SettingsV2Field>(["tools.computerUse.backend", "tools.computerUse.command"]);
const unset: SettingsV2Value = { state: "unset" };
const invalid: SettingsV2Value = { state: "invalid" };
const valued = (value: unknown) => ({ state: "value", value });
const oversized = (count: number): SettingsV2Value => ({ state: "oversized", count });
const arrayRows = (raw: unknown): readonly unknown[] | undefined => Array.isArray(raw) ? raw : undefined;
const DEFINITIONS = "subagents.definitions";
const DEFAULTS = "subagents.definitions.defaults.";
const isDefaultsField = (id: SettingsV2Field) => id.startsWith(DEFAULTS);
/** Logical profile rows: the array form itself, or `profiles` of `{ defaults, profiles }`. */
const profileRows = (raw: unknown): readonly unknown[] | undefined => Array.isArray(raw) ? raw
  : record(raw) !== undefined && Array.isArray(record(raw)!.profiles) ? record(raw)!.profiles as readonly unknown[] : undefined;
const rowsOf = (id: SettingsV2Field, raw: unknown): readonly unknown[] | undefined => id === "peers"
  ? record(raw) && Object.entries(record(raw)!).map(([alias, row]) => ({ ...record(row), alias })) : id === DEFINITIONS ? profileRows(raw) : arrayRows(raw);
/** Replace `before` with `after` under the settings writer's deep-merge patch. */
function replacement(before: unknown, after: unknown): SettingsJsonValue | undefined {
  const a = record(before), b = record(after);
  if (a === undefined || b === undefined) return after as SettingsJsonValue | undefined;
  return Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => [key, Object.hasOwn(b, key) ? replacement(a[key], b[key]) : undefined])) as SettingsJsonValue;
}
const WIDENING_TOOLS = new Set(["*", "Agent", "AgentManage"]);
const JOB_CAPS: Partial<Record<SettingsV2Field, number>> = { "processJobs.maxActivePerConversation": 8, "processJobs.maxConcurrent": 32 };
const rowOf = (id: SettingsV2Field, raw: unknown) => id === "subagents.models" && typeof raw === "string" ? { model: raw } : record(raw);
/**
 * An Antigravity model's listed efforts travel as `effort=exact-id` cells, in
 * effort order; the file keeps the `{ effort: id }` object the loader reads.
 */
const effortsCell = (value: unknown) => {
  const efforts = record(value);
  return efforts === undefined ? value : ANTIGRAVITY_EFFORT_ORDER.flatMap((effort) => typeof efforts[effort] === "string" ? [`${effort}=${efforts[effort] as string}`] : []);
};
/** The `{ effort: id }` object, or undefined for any malformed, unknown or repeated effort or ID: never a lossy conversion. */
const effortsJson = (cell: unknown): SettingsJsonValue | undefined => {
  if (!Array.isArray(cell) || cell.length === 0) return undefined;
  const pairs = cell.map((entry) => typeof entry === "string" ? /^([a-z]+)=([^=]+)$/u.exec(entry) : null);
  if (pairs.some((pair) => pair === null || !ANTIGRAVITY_EFFORT_ORDER.includes(pair[1]!))) return undefined;
  const efforts = pairs.map((pair) => pair![1]!), ids = pairs.map((pair) => pair![2]!);
  if (new Set(efforts).size !== efforts.length || new Set(ids).size !== ids.length) return undefined;
  return Object.fromEntries(pairs.map((pair) => [pair![1]!, pair![2]!])) as SettingsJsonValue;
};
/** Keys a Cron row may carry that the console neither shows nor edits, but discloses elsewhere. */
const CRON_PROJECTED_KEYS = new Set(["preflight", "preflightTimeoutMs"]);
/** Trigger rows whose unknown keys are kept opaquely, with the refusal naming one. */
type TriggerRows = "cron.jobs" | "webhook.endpoints";
const unknownSetting = { "cron.jobs": "cron-unknown-setting", "webhook.endpoints": "endpoint-unknown-setting" } as const;
const triggerRows = (id: SettingsV2Field): id is TriggerRows => id === "cron.jobs" || id === "webhook.endpoints";
/** The identity a saved endpoint row loads under: its name, or the name the loader derives from its path. */
function endpointName(row: Record<string, unknown> | undefined): string | undefined {
  try { return row === undefined ? undefined : normalizeWebhookEndpointConfig(row).name; } catch { return typeof row?.name === "string" ? row.name : undefined; }
}
/**
 * The first unknown key a saved Cron or endpoint row loses in an edit, compared
 * opaquely: the same key with the same value must be on the row the edit keeps.
 */
function droppedCronKey(saved: readonly unknown[], kept: (index: number) => SettingsJsonValue | undefined, id: TriggerRows = "cron.jobs"): string | undefined {
  const keys = SETTINGS_V2_FIELDS[id][2].keys as Readonly<Record<string, unknown>>;
  for (const [index, raw] of saved.entries()) {
    const row = record(raw);
    if (row === undefined) continue;
    const after = record(kept(index));
    const lost = Object.keys(row).find((key) => !Object.hasOwn(keys, key) && !(id === "cron.jobs" && CRON_PROJECTED_KEYS.has(key)) && (after === undefined || !Object.hasOwn(after, key) || !equal(after[key], row[key])));
    if (lost !== undefined) return /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(lost) ? lost : "unknown";
  }
  return undefined;
}
const own = (raw: unknown, key: string) => record(raw) && Object.hasOwn(record(raw)!, key) ? record(raw)![key] : undefined;

// Match the sandbox's absolute-or-workspace-relative lookup and normalize
// trailing separators, without resolving, expanding or touching any paths.
function denyWritePatterns(values: readonly string[]): readonly string[] | undefined {
  const normalized: string[] = [];
  for (const raw of values) {
    if (!raw || raw !== raw.trim() || Buffer.byteLength(raw) > 512 || /[\p{Cc}\p{Cf}\\:]/u.test(raw)) return undefined;
    const path = raw.replace(/\/+$/u, "") || "/";
    const body = path.startsWith("/") ? path.slice(1) : path;
    if (body && body.split("/").some((part) => part === "" || part === "." || part === "..")) return undefined;
    normalized.push(path);
  }
  return normalized;
}

type KeyedDigest = (scope: string, value: string) => string;
export function expandedSettingsRegistry(token: KeyedDigest) {
  const providers = settingsProviderRows(token);
  const handle = (rev: string, id: SettingsV2Field, row: number) => token(`v2-row:${id}`, `${rev}:${row}`);
  function value(id: SettingsV2Field, json: SettingsJson, rev: string, handles?: readonly string[], loaded?: MonoAgentConfig): SettingsV2Value {
    const kind = SETTINGS_V2_FIELDS[id][2];
    let raw: unknown = channelSavedValue(id, json);
    if (id === DEFINITIONS && raw !== undefined && !Array.isArray(raw)) raw = profileRows(raw) ?? raw;
    if (id === "providers.piNative.piMaxRetries" && typeof raw === "string" && /^\d+$/u.test(raw.trim())) raw = Number(raw);
    if (id === "providers") return providers.value(raw, rev, loaded);
    if (id === searxng) {
      const legacy = lookup(json, legacySearxng);
      if (legacy !== undefined && !endpointIsSafe(id, legacy, json)) return invalid;
      raw ??= legacy;
    }
    if (raw !== undefined && (id === searxng || id === ollama) && !endpointIsSafe(id, raw, json)) return invalid;
    if (typeof kind === "object" && "chain" in kind && raw !== undefined) raw = webChain(raw);
    if (id === "sandbox.fallback") {
      const allowed = lookup(json, "sandbox.unsafeAllowHostProcess");
      if ((raw === "unsafe-host-process") !== (allowed === true)) return invalid;
    }
    if (raw === undefined) return unset;
    if (settingsV2Rows(kind)) {
      const rows = rowsOf(id, raw);
      if (!rows) return invalid;
      if (rows.length > SETTINGS_V2_MAX_ROWS) return oversized(rows.length);
      const result = [];
      for (const [index, rawRow] of rows.entries()) {
        const row = rowOf(id, rawRow);
        if (!row) return invalid;
        const cells = Object.fromEntries(Object.keys(kind.keys).flatMap((key) => {
          const cell = own(row, key);
          if (cell === undefined) return [];
          if (id === "telegram.topics" && key === "chatId" && typeof cell === "number") return [[key, String(cell)]];
          if (id === "subagents.models" && key === "antigravityEfforts") return [[key, effortsCell(cell)]];
          return [[key, key === "prompt" && typeof cell === "string" ? { bytes: Buffer.byteLength(cell), digest: token("inline-prompt", cell).slice(0, 12) } : cell]];
        }));
        const large = Object.values(cells).find((cell) => Array.isArray(cell) && cell.length > SETTINGS_V2_MAX_ROWS);
        if (Array.isArray(large)) return oversized(large.length);
        // Only the presence of a Cron check is projected; its command stays in the file.
        result.push({ handle: handles?.[index] ?? handle(rev, id, index), cells, ...(id === "cron.jobs" && own(row, "preflight") !== undefined ? { preflight: true } : {}),
          // A route pattern is kept as written; only literal paths are edited here.
          ...(id === "webhook.endpoints" && typeof own(row, "path") === "string" && isWebhookPathPattern(own(row, "path") as string) ? { pattern: true } : {}) });
      }
      if (Buffer.byteLength(JSON.stringify(result)) > 48 * 1024) return oversized(rows.length);
      raw = result;
    } else if (Array.isArray(raw) && raw.length > SETTINGS_V2_MAX_ROWS) return oversized(raw.length);
    try { return parseSettingsV2Value(id, valued(raw)); } catch { return invalid; }
  }
  function project(id: SettingsV2Field, json: SettingsJson, rev: string, loaded: MonoAgentConfig, desktopSupported: boolean, platform = process.platform, options: SettingsV2ReadOptions = {}): SettingsV2Projection {
    if ((id === DEFINITIONS || id === "subagents.models") && (options.subagentAllModels !== true && allModelRoleNames(json).size
      || options.subagentAgentDefault !== true && usesSubagentAgentDefault(json))) {
      return { id, saved: invalid, unavailable: { code: "opaque-value" } };
    }
    // An earlier console would show inherited values as its own defaults.
    // Antigravity CLI cells reach only a console that negotiated them; others see such profiles as opaque.
    if ((id === DEFINITIONS || id === "subagents.models") && options.antigravity !== true && usesAntigravitySemantics(json)) return { id, saved: invalid, unavailable: { code: "opaque-value" } };
    if ((id === DEFINITIONS || id === "subagents.models") && options.helpers !== true && usesHelperSemantics(json)) {
      return { id, saved: invalid, unavailable: { code: "opaque-value" } };
    }
    const saved = value(id, json, rev, undefined, loaded);
    const unavailable: SettingsV2Projection["unavailable"] = saved.state === "oversized" ? { code: "collection-too-large" }
      : saved.state === "invalid" && id !== "sandbox.fallback" ? { code: "opaque-value" }
      : id === ollama && hostedKeyBound(json, loaded) ? { code: "credential-bound" }
      : platform === "win32" && pathField(id) ? { code: "path-platform-unsupported" }
      : platform === "win32" && SETTINGS_V2_FIELDS[id][1] === "background-jobs" ? { code: "platform-unsupported" }
      : desktopFields.has(id) && !desktopSupported ? { code: "desktop-unavailable" }
      : protectedFields.has(id) && lookup(json, "sandbox.mode") === "off" ? { code: "protection-off", target: "sandbox" }
      : id === "tools.conversationSearch.datedSnippets" && (loaded.memory?.mode !== "bujo" || loaded.memory.backend !== "bujo") ? { code: "needs-bujo", target: "memory" }
      : mcpFields.has(id) && lookup(json, "tools.mcpConfigPath") === undefined ? { code: "needs-mcp-file", target: "mcp" }
      : SETTINGS_V2_FIELDS[id][1] === "subagent-instances" && !["Agent", "AgentManage"].every((name) =>
        (loaded.tools.allowedTools.includes("*") || loaded.tools.allowedTools.includes(name)) && !loaded.tools.disallowedTools.includes(name)) ? { code: "needs-agent-tools", target: "tool-policy" }
      : undefined;
    return { id, saved, ...(id === "subagents.definitions" && platform === "win32" ? { promptPathUnavailable: "path-platform-unsupported" as const } : {}), ...(id === "sandbox.denyWrite" ? { defaultTokens: DEFAULT_SANDBOX_DENY_WRITE } : {}), ...(unavailable === undefined ? {} : { unavailable }) };
  }
  function evaluate(json: SettingsJson, rev: string, edits: readonly SettingsV2Edit[], loaded: MonoAgentConfig, desktopSupported: boolean, platform = process.platform, options: SettingsV2ReadOptions = {}) {
    const patch: MutableJson = {};
    const issues: SettingsV2Issue[] = [];
    let providerModelHandles: ReadonlyMap<string, readonly string[]> | undefined;
    const changed = new Map<SettingsV2Field, readonly string[] | undefined>();
    const issue = (field: SettingsV2Field, code: SettingsV2Issue["code"]) => { issues.push({ field, code }); };
    const desktopOff = edits.some((edit) => edit.field === "tools.computerUse.backend" && edit.kind === "unset");
    // Profiles and shared defaults are one `subagents.definitions` value, composed after the loop.
    let profilesNext: { readonly rows: readonly SettingsJsonValue[] | undefined } | undefined;
    const defaultsNext = new Map<string, SettingsJsonValue | undefined>();
    for (const edit of edits) {
      if (desktopOff && edit.field === "tools.computerUse.command") {
        if (edit.kind !== "unset") issue(edit.field, "inapplicable");
        continue;
      }
      const id = edit.field;
      const kind = SETTINGS_V2_FIELDS[id][2];
      const previous = id === DEFINITIONS ? profileRows(lookup(json, id)) ?? lookup(json, id) : lookup(json, id);
      const prior = project(id, json, rev, loaded, desktopSupported, platform, options);
      if (prior.unavailable?.code === "path-platform-unsupported" && edit.kind !== "unset" && !(id === "tools.web.fetch.render" && edit.kind === "set" && edit.value === "never")) { issue(id, "path-platform-unsupported"); continue; }
      if (prior.unavailable?.code === "credential-bound") { issue(id, "credential-bound"); continue; }
      if (prior.unavailable?.code === "desktop-unavailable" && edit.kind !== "unset") { issue(id, "inapplicable"); continue; }
      if (prior.unavailable?.code === "platform-unsupported" && edit.kind !== "unset") { issue(id, "inapplicable"); continue; }
      if (prior.saved.state === "oversized") { issue(id, "collection-too-large"); continue; }
      if (prior.saved.state === "invalid" && id !== "sandbox.fallback") { issue(id, "invalid-value"); continue; }
      if (id === "providers") {
        if (edit.kind !== "rows") { issue(id, "invalid-value"); continue; }
        const result = providers.evaluate(json, rev, edit.rows, loaded);
        if (result.issue !== undefined) { issue(id, result.issue); continue; }
        if (Object.keys(result.patch).length) {
          patch.providers = { ...record(patch.providers), ...result.patch } as SettingsJsonValue;
          changed.set(id, undefined);
          providerModelHandles = result.modelHandles;
        }
        continue;
      }
      let next: SettingsJsonValue | undefined;
      let handles: readonly string[] | undefined;
      if (edit.kind === "rows" && settingsV2Rows(kind)) {
        const old = rowsOf(id, previous) ?? [];
        const byHandle = new Map(old.map((row, i) => [handle(rev, id, i), { row, i }]));
        const entries: { data: SettingsJsonValue; handle: string; i: number }[] = [];
        for (const [i, row] of edit.rows.entries()) {
          const original = row.handle === undefined ? undefined : byHandle.get(row.handle);
          if (row.handle !== undefined && !original) { issue(id, "unknown-row"); continue; }
          const before = original === undefined ? undefined : rowOf(id, original.row);
          const after = { ...before };
          const identity = id === "peers" ? "alias" : id === "telegram.commands" ? "command" : id === "slack.shortcuts" ? "callbackId"
            : id === "slack.homeTab.buttons" ? "actionId" : id === "cron.jobs" ? "id" : "name";
          let bad = false;
          if (platform === "win32" && row.cells.promptPath != null && row.cells.promptPath !== before?.promptPath) {
            issue(id, "path-platform-unsupported"); continue;
          }
          for (const [key, cell] of Object.entries(row.cells)) {
            if (before && key === identity && (id !== "subagents.models" || before.name !== undefined) && cell !== before[key]) { bad = true; break; }
            // Profile prompt sources are mutually exclusive. The other source is
            // deleted only upon an explicit replacement, never by redaction.
            if (cell === null) delete after[key];
            else if (id === "subagents.models" && key === "antigravityEfforts") {
              const efforts = effortsJson(cell);
              if (efforts === undefined) { bad = true; break; }
              // The same efforts keep their written order, so an unchanged row stays unchanged.
              after[key] = equal(effortsCell(before?.[key]), cell) ? before![key] as SettingsJsonValue : efforts;
            } else {
              if (id !== "cron.jobs" && key === "prompt" && !Object.hasOwn(row.cells, "promptPath")) delete after.promptPath;
              if (id !== "cron.jobs" && key === "promptPath" && !Object.hasOwn(row.cells, "prompt")) delete after.prompt;
              after[key] = cell;
            }
          }
          if (bad) { issue(id, "invalid-value"); continue; }
          entries.push({ data: (equal(after, before) ? original?.row : after) as SettingsJsonValue,
            handle: row.handle ?? handle(rev, id, SETTINGS_V2_MAX_ROWS + i), i: original?.i ?? old.length + i });
        }
        if (issues.some((entry) => entry.field === id)) continue;
        if (!kind.ordered) entries.sort((a, b) => a.i - b.i);
        handles = entries.map((entry) => entry.handle);
        if (id === "peers") {
          const aliases = new Set<string>();
          const target: MutableJson = {};
          for (const item of entries) {
            const row = record(item.data);
            const alias = row?.alias;
            if (typeof alias !== "string" || !/^[a-z][a-z0-9-]{0,39}$/u.test(alias) || alias.endsWith("-")
              || ["constructor", "prototype"].includes(alias) || aliases.has(alias)) { issue(id, "invalid-value"); continue; }
            aliases.add(alias);
            const { alias: _alias, ...rest } = row!;
            target[alias] = rest as SettingsJsonValue;
          }
          for (const key of Object.keys(record(previous) ?? {})) if (!aliases.has(key)) target[key] = undefined;
          const applied = Object.fromEntries(Object.entries(target).filter(([, v]) => v !== undefined));
          if (equal(applied, previous ?? {})) continue;
          patch.peers = target as SettingsJsonValue;
          changed.set(id, handles);
          continue;
        }
        next = entries.map((entry) => entry.data);
        if (triggerRows(id)) {
          // Every saved row's unknown keys, compared opaquely with what the edit keeps.
          const lost = droppedCronKey(old, (j) => entries.find((entry) => entry.i === j && byHandle.get(entry.handle)?.i === j)?.data, id);
          if (lost !== undefined) { issues.push({ field: id, code: unknownSetting[id], key: lost }); continue; }
        }
        if (equal(previous ?? [], next)) continue;
        // Never author an empty job or endpoint list: an explicit [] hides the older
        // single-row fields (and the built-in endpoint). Removing the last row unsets
        // the list; policy checks what that reveals.
        if (triggerRows(id) && next.length === 0) next = undefined;
      } else if (edit.kind === "set") {
        next = id === "sandbox.denyWrite" ? denyWritePatterns(edit.value as readonly string[]) : id === "telegram.reactions"
          ? Object.fromEntries(["working", "done", "error"].map((flag) => [flag, (edit.value as readonly string[]).includes(flag)])) : edit.value;
        if (next === undefined) { issue(id, "invalid-value"); continue; }
      } else if (edit.kind !== "unset") { issue(id, "invalid-value"); continue; }
      if (triggerRows(id) && edit.kind !== "rows") {
        // Unset or a whole-list value: a saved row's unknown keys must survive on the row with its identity.
        const rows = Array.isArray(next) ? next.map(record) : [];
        const identity = (row: Record<string, unknown> | undefined) => id === "cron.jobs" ? row?.id : endpointName(row);
        const lost = droppedCronKey(rowsOf(id, previous) ?? [], (j) => {
          const saved = record((rowsOf(id, previous) ?? [])[j]);
          return rows.find((row) => row !== undefined && saved !== undefined && identity(row) === identity(saved)) as SettingsJsonValue | undefined;
        }, id);
        if (lost !== undefined) { issues.push({ field: id, code: unknownSetting[id], key: lost }); continue; }
      }
      if (id === `${DEFAULTS}allowedTools` && Array.isArray(next) && next.some((tool) => WIDENING_TOOLS.has(String(tool)))) { issue(id, "invalid-value"); continue; }
      const cap = JOB_CAPS[id];
      if (cap !== undefined && next !== undefined && (typeof next !== "number" || next < 1 || next > cap)) { issue(id, "invalid-value"); continue; }
      if (id === DEFINITIONS) {
        if (!equal(previous ?? [], next ?? [])) { profilesNext = { rows: next as readonly SettingsJsonValue[] | undefined }; changed.set(id, handles); }
        continue;
      }
      if (isDefaultsField(id)) {
        if (!equal(previous, next)) { defaultsNext.set(id.slice(DEFAULTS.length), next); changed.set(id, handles); }
        continue;
      }
      if (equal(previous, next) && prior.saved.state !== "invalid" && !(id === searxng && lookup(json, legacySearxng) !== undefined)) continue;
      if (id === searxng && lookup(json, legacySearxng) !== undefined) set(patch, legacySearxng, undefined);
      if (id === "tools.computerUse.backend" && next === undefined) {
        set(patch, "tools.computerUse", undefined);
      } else set(patch, id, next);
      if (id === "sandbox.fallback") set(patch, "sandbox.unsafeAllowHostProcess", next === "unsafe-host-process" ? true : undefined);
      changed.set(id, handles);
    }
    if (profilesNext !== undefined || defaultsNext.size > 0) {
      const raw = lookup(json, DEFINITIONS);
      const container = record(raw);
      const profiles = profilesNext !== undefined ? profilesNext.rows ?? [] : profileRows(raw) ?? [];
      const defaults: MutableJson = { ...record(container?.defaults) };
      for (const [key, next] of defaultsNext) { if (next === undefined) delete defaults[key]; else defaults[key] = next; }
      const hasDefaults = Object.keys(defaults).length > 0;
      // The object form is chosen only by setting a shared default; removing the
      // last one returns to the array. Unrelated profile edits keep the form.
      const object = defaultsNext.size > 0 ? hasDefaults : container !== undefined;
      const value: SettingsJsonValue | undefined = object ? { ...container, ...(hasDefaults ? { defaults } : {}), profiles } as SettingsJsonValue
        : profiles.length > 0 || profilesNext?.rows !== undefined ? profiles as SettingsJsonValue : undefined;
      if (object && !hasDefaults && container !== undefined) delete (value as MutableJson).defaults;
      if (!equal(raw, value)) set(patch, DEFINITIONS, replacement(raw, value));
    }
    if ([...changed.keys()].some((field) => field.startsWith("processJobs."))) {
      const jobs = record(lookup(mergeSettingsJsonPatch(json, patch), "processJobs"));
      // An empty block would still count as configured ProcessJobs.
      if (jobs && !Object.keys(jobs).length) set(patch, "processJobs", undefined);
    }
    if ([...changed.keys()].some((field) => field.startsWith("telegram.quietHours."))) {
      const quiet = record(lookup(mergeSettingsJsonPatch(json, patch), "telegram.quietHours"));
      if (quiet && !Object.keys(quiet).length) set(patch, "telegram.quietHours", undefined);
    }
    const candidate = mergeSettingsJsonPatch(json, patch);
    for (const id of changed.keys()) {
      if ((id === searxng || id === ollama) && lookup(candidate, id) !== undefined && !endpointIsSafe(id, lookup(candidate, id), candidate)) issue(id, "invalid-value");
      if (protectedFields.has(id) && lookup(candidate, "sandbox.mode") === "off") issue(id, "inapplicable");
      if (id === "tools.conversationSearch.datedSnippets" && lookup(candidate, id) === true && (loaded.memory?.mode !== "bujo" || loaded.memory.backend !== "bujo")) issue(id, "inapplicable");
      if (id === "tools.computerUse.command" && lookup(candidate, "tools.computerUse.backend") !== "cua-driver" && lookup(candidate, id) !== undefined) issue(id, "inapplicable");
    }
    if (changed.has("tools.computerUse.backend") && lookup(candidate, "tools.computerUse.backend") === undefined && lookup(json, "tools.computerUse.command") !== undefined) changed.set("tools.computerUse.command", undefined);
    const changes = SETTINGS_V2_FIELD_IDS.filter((id) => changed.has(id)).map((id) => ({ field: id, before: value(id, json, rev), after: id === "providers" ? providers.value(candidate.providers, rev, undefined, providerModelHandles) : value(id, candidate, rev, changed.get(id)) }));
    for (const change of changes) if (change.after.state === "oversized") issue(change.field, "collection-too-large");
    return { candidate, patch, changes, issues };
  }
  return { evaluate, value, project };
}

function set(patch: MutableJson, key: string, value: SettingsJsonValue | undefined) {
  const parts = key.split(".");
  let parent = patch;
  for (const part of parts.slice(0, -1)) {
    if (!record(parent[part])) parent[part] = {};
    parent = parent[part] as MutableJson;
  }
  parent[parts.at(-1)!] = value;
}
