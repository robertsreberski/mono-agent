import { createHash, createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import {
  AGENT_SETTINGS_FIELD_IDS, AGENT_SETTINGS_MAX_EDITS, AGENT_SETTINGS_MAX_FALLBACKS, AGENT_SETTINGS_RESPONSE_BYTES,
  AgentSettingsError, parseAgentSettingsPreviewInput, parseAgentSettingsSaveInput, parseAgentSettingsSaveAndRestartInput,
  type AgentSettingsChange, type AgentSettingsEdit, type AgentSettingsEffect, type AgentSettingsIssue,
  type AgentSettingsPreview, type AgentSettingsPreviewInput, type AgentSettingsService, type AgentSettingsUndoReason,
  type AgentSettingsValue, type FieldIdV1,
} from "@mono-agent/channel-operator";
import {
  findDuplicateJsonKeyPaths, mergeSettingsJsonPatch, readSettingsJsonBackup, restoreGuardedSettingsJson,
  SettingsJsonError, writeSettingsJson, type SettingsJson, type SettingsJsonValue, type GuardedSettingsJsonWrite,
} from "@mono-agent/contracts";
import { resolveConfiguredProviders, resolveJsonMonoAgentConfig, type MonoAgentConfig } from "@mono-agent/config";
import { supportsPiContext1M } from "@mono-agent/turn/ai";
import { isAutodiscoverableProviderId, modelReferenceKey } from "@mono-agent/turn/host/config";
import type { MonoAgentAppConfigInput } from "../composition/app-config.js";
import { resolveAdvertisedModelEffort } from "../providers/model-effort-capabilities.js";
import type { ProviderModelCatalog } from "../providers/provider-model-catalog.js";
import type { RuntimeProvenanceSource } from "../provenance/process-runtime-provenance.js";
import { configCandidateValidator, withConfigCandidate } from "./config-candidate-validation.js";
import {
  fieldAvailability, knownValue, lookup, normalizedScalar, patchLeaf, primaryRaw, primaryRef,
  projectFallbacks, projectedScalar, rawFallbacks, record, reference, settingProjection, unsetValue,
  type MutableJson,
} from "./agent-settings-registry.js";
import { saveAndRestartManagedSettings, type ManagedSettingsRestartWorker } from "./managed-settings-restart.js";

const RECEIPT_MS = 5 * 60_000;
const MAX_RECEIPTS = 16;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const fail = (code: ConstructorParameters<typeof AgentSettingsError>[0]): never => { throw new AgentSettingsError(code); };
const blocked = () => fail("agent_settings_blocked");
const conflict = () => fail("agent_settings_conflict");
const plugins = (j: SettingsJson) => lookup(j, "channels.plugins");

interface Source { readonly json: SettingsJson; readonly digest: string }
interface Candidate {
  readonly json: SettingsJson;
  readonly patch: SettingsJson;
  readonly changes: readonly AgentSettingsChange[];
  readonly issues: readonly AgentSettingsIssue[];
  readonly warnings: readonly AgentSettingsEffect[];
}
interface Reviewed {
  readonly digest: string;
  readonly intent: AgentSettingsPreviewInput["intent"];
  readonly dependencies: string;
  readonly result: string;
  readonly effects: readonly AgentSettingsEffect[];
  readonly expires: number;
  readonly changeCount: number;
  readonly backupDigest?: string;
}
interface OwnerInput extends Pick<MonoAgentAppConfigInput, "cwd" | "configPath" | "env"> {
  readonly loaded: MonoAgentConfig;
  readonly routeInputsKnown: boolean;
  readonly catalog: Pick<ProviderModelCatalog, "lookup" | "isEmbeddingOnly" | "listProviders">;
  readonly provenance: RuntimeProvenanceSource;
  readonly log?: (message: string) => void;
  readonly current?: () => boolean;
  readonly now?: () => number;
  readonly managedRestart?: { readonly worker: ManagedSettingsRestartWorker; readonly sourceId: string };
}

function parseConfigBytes(bytes: Buffer): SettingsJson {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes)) return blocked();
  const value: unknown = JSON.parse(text.trim() ? text : "{}");
  const json = record(value);
  if (json === undefined || findDuplicateJsonKeyPaths(text.trim() ? text : "{}").length > 0) return blocked();
  return json;
}

export function createAgentSettingsService(input: OwnerInput): AgentSettingsService {
  const processIdentity = { pid: process.pid, startedAt: new Date(performance.timeOrigin).toISOString() };
  const envelope = { version: 1 as const, process: processIdentity };
  const secret = randomBytes(32);
  const token = (scope: string, value: string) => createHmac("sha256", secret).update(`${scope}:${value}`).digest("hex");
  const revision = (digest: string) => token("revision", digest);
  const handles = (digest: string) => (index: number) => token("row", `${digest}:${index}`);
  const now = input.now ?? Date.now;
  const validate = configCandidateValidator({ cwd: input.cwd, env: input.env, configPath: input.configPath }, input.provenance, true);
  const receipts = new Map<string, Reviewed>();
  const path = resolve(input.configPath);
  const source = async (): Promise<Source> => {
    if (input.current?.() === false) return conflict();
    const dir = dirname(path);
    if (await realpath(dir) !== dir) return blocked();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      const directory = await lstat(dir);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_CONFIG_BYTES || (directory.mode & 0o022) !== 0
        || (process.getuid !== undefined && (stat.uid !== process.getuid() || directory.uid !== process.getuid()))) return blocked();
      const bytes = Buffer.alloc(stat.size + 1);
      let count = 0;
      while (count < bytes.length) {
        const { bytesRead } = await file.read(bytes, count, bytes.length - count, count);
        if (bytesRead === 0) break;
        count += bytesRead;
      }
      const after = await lstat(path);
      if (count !== stat.size || stat.size !== after.size || stat.ino !== after.ino || stat.dev !== after.dev
        || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) return conflict();
      const durable = bytes.subarray(0, count);
      return { json: parseConfigBytes(durable), digest: hash(durable) };
    } finally { await file.close(); }
  };
  function identity(request: AgentSettingsPreviewInput | { readonly process: AgentSettingsPreviewInput["process"] }): void {
    if (!equal(request.process, processIdentity) || input.current?.() === false) conflict();
  }
  function catalogScope(base: SettingsJson) {
    let durable: MonoAgentConfig | undefined;
    try { durable = resolveJsonMonoAgentConfig({ cwd: input.cwd, json: base }); } catch { /* Invalid current definitions give no admission authority. */ }
    const definitions = durable === undefined ? undefined : resolveConfiguredProviders(durable);
    const stale = durable === undefined || !equal(durable.providers, input.loaded.providers);
    const allowed = new Set(definitions?.entries.filter((p) => p.enabled !== false).map((p) => p.id));
    const durableProviders = new Set<string>();
    const existing = [primaryRef(base), ...(rawFallbacks(base) ?? []).map((r) => record(r)?.model)];
    for (const raw of existing) {
      if (typeof raw !== "string") continue;
      const ref = reference(raw);
      if (ref !== undefined && definitions?.byId.get(ref.provider)?.enabled !== false) {
        allowed.add(ref.provider);
        durableProviders.add(ref.provider);
      }
    }
    const providers = input.catalog.listProviders();
    const discovered = new Set(providers.filter((p) => p.source === "discovered" && durableProviders.has(p.id)).map((p) => p.id));
    const eligible = providers.filter((p) => allowed.has(p.id) && (p.source !== "discovered" || discovered.has(p.id))).map((p) => p.id);
    // Doctor's static resolver cannot know which zero-config routes startup
    // discovered. Only reuse exact, non-embedding roster evidence for providers
    // already in the durable chain. Never probe or expand the approved roster.
    const hasDiscoveredRoute = (ref: NonNullable<ReturnType<typeof reference>>) => !stale && discovered.has(ref.provider)
      && isAutodiscoverableProviderId(ref.provider) && input.catalog.lookup(ref) !== undefined && !input.catalog.isEmbeddingOnly(ref);
    const canonical = (ref: string) => {
      const parsed = reference(ref);
      if (parsed === undefined) return undefined;
      const found = definitions?.byId.get(parsed.provider)?.models?.find((m) => m.name === parsed.model || m.alias === parsed.model);
      return found === undefined ? modelReferenceKey(parsed) : `${parsed.provider}:${found.name}`;
    };
    return { durable, definitions, stale, eligible, canonical, hasDiscoveredRoute };
  }
  async function undoBase(base: Source) {
    const backupPath = `${path}.bak`;
    const stat = await lstat(backupPath).catch(() => undefined);
    if (stat === undefined) return { reason: "missing" as const };
    if (stat.size > MAX_CONFIG_BYTES * 2) return { reason: "invalid" as const };
    const slot = await readSettingsJsonBackup(path, true);
    if (slot.status !== "ok") return { reason: slot.status === "missing" ? "missing" as const : "invalid" as const };
    if (slot.backup.previousMissing) return { reason: "missing" as const };
    if (slot.backup.intendedSha256 !== base.digest) return { reason: "stale" as const };
    const bytes = Buffer.from(slot.backup.previousBase64, "base64");
    if (hash(bytes) === base.digest || bytes.length > MAX_CONFIG_BYTES) return { reason: "invalid" as const };
    try {
      const json = parseConfigBytes(bytes);
      if (!equal(plugins(base.json), plugins(json))) return { reason: "plugin-declarations-changed" as const };
      return { reason: "eligible" as const, json, bytes, backupDigest: slot.digest };
    } catch { return { reason: "invalid" as const }; }
  }
  function evaluate(base: Source, edits: readonly AgentSettingsEdit[]): Candidate {
    const scope = catalogScope(base.json);
    const patch: MutableJson = {};
    const warnings: AgentSettingsEffect[] = [];
    const issues: AgentSettingsIssue[] = [];
    const beforeRows = projectFallbacks(base.json, handles(base.digest), scope.canonical);
    const before = (id: FieldIdV1): AgentSettingsValue => id === "runtime.fallbacks" ? beforeRows : projectedScalar(id, base.json);
    const deferred: FieldIdV1[] = [];
    let finalRows: readonly SettingsJsonValue[] | undefined;
    let rowHandles: readonly (string | undefined)[] | undefined;
    let primary = primaryRef(base.json);
    let context = lookup(base.json, "runtime.model.context1M");
    const changed = new Set<FieldIdV1>();
    const issue = (code: AgentSettingsIssue["code"], field: FieldIdV1, row?: number) => issues.push({ code, field, ...(row === undefined ? {} : { row }) });
    const warn = (code: AgentSettingsEffect["code"], field: FieldIdV1, row?: number) => warnings.push({ code, field, ...(row === undefined ? {} : { row }) });
    for (const edit of edits) {
      const id = edit.field;
      const prev = before(id);
      if (prev.state === "unknown") { issue(id === "runtime.fallbacks" && (rawFallbacks(base.json)?.length ?? 0) > AGENT_SETTINGS_MAX_FALLBACKS ? "too-many-routes" : "invalid-value", id); continue; }
      if (edit.kind === "routes") {
        const rawRows = rawFallbacks(base.json) ?? [];
        const byHandle = new Map(rawRows.map((row, i) => [handles(base.digest)(i), row]));
        const next: SettingsJsonValue[] = [];
        for (const [index, editRow] of edit.rows.entries()) {
          const old = editRow.handle === undefined ? undefined : record(byHandle.get(editRow.handle));
          if (editRow.handle !== undefined && old === undefined) { issue("unknown-row", id, index); continue; }
          const row: MutableJson = { ...old };
          for (const key of ["model", "effort", "context1M", "attempts"] as const) {
            if (editRow[key] === null) delete row[key];
            else if (editRow[key] !== undefined) row[key] = editRow[key];
          }
          if (editRow.attempts != null && (!Number.isInteger(editRow.attempts) || editRow.attempts < 1 || editRow.attempts > 10)) issue("invalid-value", id, index);
          next.push(row as SettingsJsonValue);
        }
        if (issues.some((i) => i.field === id) || equal(rawRows, next)) continue;
        finalRows = next;
        rowHandles = edit.rows.map((r) => r.handle);
        patchLeaf(patch, base.json, edit.field, finalRows);
      } else {
        const value = edit.kind === "unset" ? undefined : normalizedScalar(edit.field, edit.value);
        if (edit.kind === "set" && value === undefined) { issue("invalid-value", id); continue; }
        if (equal(prev, value === undefined ? unsetValue : knownValue(value))) continue;
        if (id === "runtime.model") primary = value;
        else if (id === "runtime.model.context1M") context = value;
        else patchLeaf(patch, base.json, id, value);
      }
      changed.add(id);
      if (edit.kind !== "unset") deferred.push(id);
    }
    if (changed.has("runtime.model") || changed.has("runtime.model.context1M")) {
      const old = primaryRaw(base.json);
      patchLeaf(patch, base.json, "runtime.model", typeof old === "string" && context === undefined ? primary
        : { model: primary!, context1M: context } as SettingsJsonValue);
      // Merge-patch removes context1M on reset and preserves the primary's raw spelling.
    }
    const json = mergeSettingsJsonPatch(base.json, patch);
    for (const id of deferred) if (fieldAvailability(id, json, unsetValue) !== "editable") issue("inapplicable", id);
    const applicableRoute = (field: FieldIdV1, current: unknown, prior: unknown, afterEffort: unknown, beforeEffort: unknown, afterContext: unknown, beforeContext: unknown, row?: number) => {
      if (typeof current !== "string") return;
      const ref = reference(current);
      if (ref === undefined) { issue("invalid-value", field, row); return; }
      const replacement = current !== prior;
      if (replacement && scope.stale) { issue("catalog-stale", field, row); return; }
      const matches = scope.definitions?.byId.get(ref.provider)?.models?.filter((row) => row.name === ref.model || row.alias === ref.model);
      if (replacement && (matches?.length ?? 0) > 1) { issue("model-ambiguous", field, row); return; }
      if (replacement && (!scope.eligible.includes(ref.provider) || input.catalog.lookup(ref) === undefined || input.catalog.isEmbeddingOnly(ref))) {
        issue("model-unavailable", field, row); return;
      }
      if ((replacement || !equal(afterEffort, beforeEffort)) && afterEffort !== undefined) {
        const capability = scope.durable === undefined ? undefined : resolveAdvertisedModelEffort(ref, {
          ...(scope.durable.providers?.local === undefined ? {} : { localProviders: scope.durable.providers.local }),
        });
        if (afterEffort !== "none" && (capability?.reasoning !== true || !capability.effortLevels?.includes(String(afterEffort)))) issue("effort-unsupported", field, row);
        else if (afterEffort === "none" && capability?.reasoning !== false && !capability?.effortLevels?.includes("none")) issue("effort-unsupported", field, row);
      }
      if ((replacement || !equal(afterContext, beforeContext)) && afterContext !== undefined) {
        if (!supportsPiContext1M(modelReferenceKey(ref)) || scope.definitions?.byId.get(ref.provider)?.type !== undefined || scope.durable === undefined) {
          issue("context-unsupported", field, row);
        } else if (afterContext === true && (replacement || beforeContext !== true)) warn("long-context", field, row);
      }
      if (replacement && typeof prior === "string") {
        if (!scope.stale && reference(prior) !== undefined && input.catalog.lookup(reference(prior)!) === undefined) warn("custom-route-removed", field, row);
        if (ref.provider !== reference(prior)?.provider) warn("provider-changed", field, row);
      }
    };
    const primaryChanged = changed.has("runtime.model");
    if (primaryChanged || changed.has("runtime.effort") || changed.has("runtime.model.context1M")) {
      applicableRoute(primaryChanged ? "runtime.model" : changed.has("runtime.effort") ? "runtime.effort" : "runtime.model.context1M",
        primary, primaryRef(base.json), lookup(json, "runtime.effort"), lookup(base.json, "runtime.effort"), context, lookup(base.json, "runtime.model.context1M"));
      if (primaryChanged) warn("conversation-overrides-kept", "runtime.model");
    }
    const fallbackChanged = changed.has("runtime.fallbacks");
    if (fallbackChanged) {
      const srcRows = rawFallbacks(base.json) ?? [];
      const srcHandles = new Map(srcRows.map((r, i) => [handles(base.digest)(i), record(r)]));
      for (const [i, raw] of (finalRows ?? []).entries()) {
        const row = record(raw)!;
        const handle = rowHandles?.[i];
        const prior = handle === undefined ? undefined : srcHandles.get(handle);
        applicableRoute("runtime.fallbacks", row.model, prior?.model, row.effort, prior?.effort, row.context1M, prior?.context1M, i);
      }
      if (!scope.stale) for (const [handle, prior] of srcHandles) {
        if (typeof prior?.model !== "string" || rowHandles?.includes(handle)) continue;
        const ref = reference(prior.model);
        if (ref !== undefined && input.catalog.lookup(ref) === undefined) warn("custom-route-removed", "runtime.fallbacks");
      }
    }
    if (primaryChanged || fallbackChanged) {
      const seen = new Set<string>();
      if (typeof primary === "string") { const key = scope.canonical(primary); if (key !== undefined) seen.add(key); }
      (rawFallbacks(json) ?? []).forEach((raw, row) => {
        const model = record(raw)?.model;
        const key = typeof model === "string" ? scope.canonical(model) : undefined;
        if (key === undefined) return;
        if (seen.has(key)) issue("duplicate-model", fallbackChanged && row < AGENT_SETTINGS_MAX_FALLBACKS ? "runtime.fallbacks" : "runtime.model", fallbackChanged && row < AGENT_SETTINGS_MAX_FALLBACKS ? row : undefined);
        seen.add(key);
      });
    }
    const extraction = "runtime.session.continuity.upkeep.extractionModel";
    const upkeep = "runtime.session.continuity.upkeep.enabled";
    const continuity = "runtime.session.continuity.enabled";
    if (changed.has(extraction)) applicableRoute(extraction, lookup(json, extraction), lookup(base.json, extraction), undefined, undefined, undefined, undefined);
    if (changed.has("agent.name") && typeof lookup(json, "traceability.sourceLabel") === "string" && String(lookup(json, "traceability.sourceLabel")).trim()) warn("trace-label-kept", "agent.name");
    if (changed.has(continuity) && lookup(json, continuity) === false) warn("continuity-disabled", continuity);
    if (changed.has(upkeep) && lookup(json, upkeep) === true && lookup(json, "runtime.session.continuity.ledgerEnabled") !== true) warn("upkeep-ledger-reading", upkeep);
    if ((changed.has(extraction) || primaryChanged) && lookup(json, upkeep) === true) {
      const before = lookup(base.json, extraction) ?? primaryRef(base.json);
      const after = lookup(json, extraction) ?? primary;
      if (typeof before === "string" && typeof after === "string" && reference(before)?.provider !== reference(after)?.provider) warn("upkeep-provider-changed", changed.has(extraction) ? extraction : "runtime.model");
    }
    const projected = fallbackChanged && finalRows !== undefined
      ? projectFallbacks(json, (i) => rowHandles?.[i] ?? handles(base.digest)(AGENT_SETTINGS_MAX_FALLBACKS + i), scope.canonical)
      : projectFallbacks(json, handles(base.digest), scope.canonical);
    const changes = AGENT_SETTINGS_FIELD_IDS.filter((id) => changed.has(id)).map((id) => ({ field: id, before: before(id), after: id === "runtime.fallbacks" ? projected : projectedScalar(id, json) }) as AgentSettingsChange);
    const unique = <T>(items: readonly T[]) => [...new Map(items.map((item) => [JSON.stringify(item), item])).values()].slice(0, AGENT_SETTINGS_MAX_EDITS);
    return { json, patch, changes, issues: unique(issues), warnings: unique(warnings) };
  }
  const serialized = (json: SettingsJson): string => {
    const text = `${JSON.stringify(json, null, 2)}\n`;
    if (Buffer.byteLength(text) > MAX_CONFIG_BYTES || !equal(json, JSON.parse(text))) return blocked();
    return text;
  };
  const checkHeld = async (base: Source, validatePath: string, json: SettingsJson, reviewed: Reviewed) => {
    if (!equal(plugins(base.json), plugins(json))) return blocked();
    const evidence = await validate(json, validatePath, catalogScope(reviewed.intent.kind === "undo" ? json : base.json).hasDiscoveredRoute).catch(blocked);
    if (evidence !== reviewed.dependencies || input.current?.() === false || now() >= reviewed.expires) return conflict();
  };
  const sanitized = async <T>(mode: "read" | "preview" | "save", work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) {
      if (error instanceof AgentSettingsError) {
        if (mode === "read" && error.code === "agent_settings_blocked") return fail("agent_settings_unavailable");
        throw error;
      }
      if (error instanceof SettingsJsonError && error.code === "config_conflict") return conflict();
      if (error instanceof SettingsJsonError && error.code === "unsafe_config_write") return mode === "read" ? fail("agent_settings_unavailable") : blocked();
      return fail(mode === "save" ? "agent_settings_outcome_unknown" : "agent_settings_unavailable");
    }
  };
  const saveBase = async (reviewed: Reviewed) => {
    const base = await source().catch((error: unknown) => { if (error instanceof AgentSettingsError) throw error; return conflict(); });
    if (base.digest !== reviewed.digest) return conflict();
    return base;
  };
  const saveGuard = (base: Source) => ({ expectedVersion: base.digest, log: input.log ?? console.info });
  const writeEdit = async (base: Source, reviewed: Reviewed, edits: readonly AgentSettingsEdit[], commit?: GuardedSettingsJsonWrite["commit"]) => {
    const initial = evaluate(base, edits);
    if (initial.issues.length || hash(serialized(initial.json)) !== reviewed.result || !equal(initial.warnings, reviewed.effects)) return conflict();
    return await writeSettingsJson({ path, patch: initial.patch, guarded: { ...saveGuard(base),
      ...(commit === undefined ? {} : { commit }),
      validate: async (json, candidatePath) => {
        const current = await source();
        if (current.digest !== base.digest || hash(serialized(json)) !== reviewed.result) return conflict();
        const next = evaluate(current, edits);
        if (next.issues.length || !equal(next.warnings, reviewed.effects)) return conflict();
        commit?.signal.throwIfAborted();
      await checkHeld(current, candidatePath, json, reviewed);
      },
    } });
  };
  let busy = false;
  const managed = input.managedRestart;
  return {
    read: () => sanitized("read", async () => {
      const base = await source();
      const scope = catalogScope(base.json);
      const rows = projectFallbacks(base.json, handles(base.digest), scope.canonical);
      const fields = AGENT_SETTINGS_FIELD_IDS.map((id) => settingProjection(id, base.json, input.loaded, rows, input.routeInputsKnown));
      const undo: AgentSettingsUndoReason = (await undoBase(base)).reason;
      return { ...envelope, revision: revision(base.digest), fields, undo, catalog: scope.stale ? "stale" : "current", eligibleProviders: scope.eligible.filter((id) => Buffer.byteLength(id) <= 128).slice(0, 128) };
    }),
    preview: (raw) => sanitized("preview", async () => {
      const request = parseAgentSettingsPreviewInput(raw);
      identity(request);
      if (busy) return conflict();
      busy = true;
      try {
        const base = await source();
        const rev = revision(base.digest);
        if (request.revision !== rev) return conflict();
        const header = { ...envelope, revision: rev, intent: request.intent.kind };
        const refusal = (code: AgentSettingsIssue["code"]): AgentSettingsPreview => ({ ...header, kind: "blocked", changes: [], issues: [{ code }], warnings: [] });
        const undo = request.intent.kind === "undo" ? await undoBase(base) : undefined;
        if (undo !== undefined && undo.reason !== "eligible") return refusal(undo.reason === "plugin-declarations-changed" ? undo.reason : "undo-unavailable");
        const edits = request.intent.kind === "edit" ? evaluate(base, request.intent.edits) : undefined;
        if (edits?.issues.length) return { ...header, kind: "blocked", changes: edits.changes, issues: edits.issues, warnings: [] };
        if (edits !== undefined && equal(base.json, edits.json)) return { ...header, kind: "no-op", changes: [], issues: [], warnings: [] };
        const candidate = undo?.json ?? edits!.json;
        if (!equal(plugins(base.json), plugins(candidate))) return refusal("plugin-declarations-changed");
        let bytes: string | Buffer, dependencies: string;
        try {
          bytes = undo?.bytes ?? serialized(candidate);
          dependencies = await withConfigCandidate(bytes, (candidatePath) => validate(candidate, candidatePath, catalogScope(undo === undefined ? base.json : candidate).hasDiscoveredRoute));
        } catch { return refusal("candidate-invalid"); }
        if ((await source()).digest !== base.digest) return conflict();
        const expires = now() + RECEIPT_MS;
        const receipt = randomBytes(32).toString("hex");
        const warnings = edits?.warnings ?? [];
        const result = { ...header, kind: "ready", changes: edits?.changes ?? [], issues: [], warnings, receipt, expiresAt: new Date(expires).toISOString() } as const;
        if (Buffer.byteLength(JSON.stringify(result)) > AGENT_SETTINGS_RESPONSE_BYTES) return refusal("candidate-invalid");
        for (const [key, value] of receipts) if (value.expires <= now()) receipts.delete(key);
        if (receipts.size >= MAX_RECEIPTS) receipts.delete(receipts.keys().next().value!);
        receipts.set(receipt, { digest: base.digest, intent: request.intent, dependencies, result: hash(bytes), effects: warnings, expires, changeCount: result.changes.length,
          ...(undo === undefined ? {} : { backupDigest: undo.backupDigest }) });
        return result;
      } finally { busy = false; }
    }),
    save: (raw) => sanitized("save", async () => {
      const request = parseAgentSettingsSaveInput(raw);
      identity(request);
      if (busy) return conflict();
      const reviewed = receipts.get(request.receipt);
      receipts.delete(request.receipt);
      if (reviewed === undefined || reviewed.expires <= now()) return fail("agent_settings_expired");
      busy = true;
      try {
        const base = await saveBase(reviewed);
        if (reviewed.intent.kind === "undo") {
          const undo = await undoBase(base);
          if (undo.reason !== "eligible" || undo.backupDigest !== reviewed.backupDigest || hash(undo.bytes) !== reviewed.result) return conflict();
          const restored = await restoreGuardedSettingsJson(path, undo.bytes, { ...saveGuard(base), expectedBackupDigest: undo.backupDigest,
            validate: async (json, candidatePath) => checkHeld(base, candidatePath, json, reviewed) });
          return { ...envelope, kind: "undone", revision: revision(restored.version), apply: "next-start" };
        }
        const saved = await writeEdit(base, reviewed, reviewed.intent.edits);
        return { ...envelope, kind: "saved", revision: revision(saved.version), apply: "next-start" };
      } finally { busy = false; }
    }),
    ...(managed?.worker.authority.prepareHeld === undefined ? {} : {
      saveAndRestart: (raw, context) => sanitized("save", async () => {
        const request = parseAgentSettingsSaveAndRestartInput(raw);
        identity(request);
        if (busy) return conflict();
        const reviewed = receipts.get(request.receipt);
        if (reviewed === undefined || reviewed.expires <= now()) return fail("agent_settings_expired");
        if (reviewed.intent.kind !== "edit" || reviewed.changeCount === 0) return conflict();
        const edits = reviewed.intent.edits;
        busy = true;
        try {
          return await saveAndRestartManagedSettings({ ...managed, configPath: path, request, context,
            reviewedRevision: revision(reviewed.digest), reviewExpires: reviewed.expires, changeCount: reviewed.changeCount,
            current: () => input.current?.() !== false,
            save: async (commit) => {
              receipts.delete(request.receipt);
              await writeEdit(await saveBase(reviewed), reviewed, edits, commit);
            },
          });
        } finally { busy = false; }
      }),
    }),
  };
}
