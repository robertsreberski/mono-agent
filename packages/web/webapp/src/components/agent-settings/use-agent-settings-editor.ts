import { SETTINGS_V2_FIELDS, isSettingsV2Listener } from "../../../../../channel-operator/src/agent-settings-v2.js";
import type { SettingsV2Edit, SettingsV2Group, SettingsV2Intent, SettingsV2Issue, SettingsV2Preview, SettingsV2Snapshot } from "../../../../../channel-operator/src/agent-settings-v2.js";
import type { ManagedSettingsStatus, SettingsSaveRequest, SettingsV2SaveRequest } from "../../../../src/managed-settings.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../../api";
import type { AgentSummary } from "../../types";
import type {
  AgentSettingsChange, AgentSettingsEdit, AgentSettingsIntent, AgentSettingsIssue, AgentSettingsPreview,
  AgentSettingsRoute, AgentSettingsSnapshot, AgentSettingsValue, FieldIdV1,
} from "@mono-agent/channel-operator/agent-settings";

export const unset = { state: "unset" } as const;
export const unknown = { state: "unknown" } as const;
export type EditorRows = readonly AgentSettingsRoute[];
export type DraftValue = AgentSettingsValue | { readonly state: "invalid"; readonly text: string };
export type DraftEdits = Partial<Record<FieldIdV1, DraftValue>>;
type Base = { readonly generation: string | undefined; readonly snapshot: AgentSettingsSnapshot; readonly groups?: readonly SettingsV2Snapshot[] };
/**
 * `notes` is console-only state that belongs to this draft and nothing else (never sent, never reviewed): it is
 * dropped with the draft on discard, save or a rebase onto another revision.
 */
interface Draft { readonly source: string; readonly base: Base; readonly values: DraftEdits; readonly expanded?: ExpandedEdits; readonly notes?: DraftNotes }
export type DraftNotes = Readonly<Record<string, unknown>>;
type ExpandedEdits = Partial<Record<SettingsV2Edit["field"], SettingsV2Edit>>;
interface Flight { readonly expanded?: true; readonly generation: string | undefined; readonly intent: AgentSettingsIntent["kind"]; readonly changes: readonly AgentSettingsChange[]; readonly draft?: Draft; readonly refreshed?: true }
type Notice = "stale" | "expired" | "refused" | "offline" | "automations";
type ReconciliationIntent = Extract<SettingsV2Intent, { kind: "credential-reconcile" }>;
export type ReviewState = { readonly reconciliation?: ReconciliationIntent | undefined } & (
  | { readonly mode: "checking" | Notice; readonly intent: AgentSettingsIntent["kind"] }
  | { readonly mode: "review" | "saving"; readonly result: AgentSettingsPreview; readonly expanded?: SettingsV2Preview });
const countDraft = (draft: Draft | undefined) => Object.keys(draft?.values ?? {}).length + Object.keys(draft?.expanded ?? {}).length;
const draftKeys = (draft: Draft | undefined) => Object.values(draft?.expanded ?? {}).filter((edit): edit is SettingsV2Edit => edit !== undefined);
const draftMatches = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const groupSet = (groups: readonly SettingsV2Group[] | undefined) => (groups ?? []).join(",");
/** Scheduled jobs, Webhook endpoints and Helpers are advertised apart from the groups older consoles read. */
const settingsGroups = (agent: Pick<AgentSummary, "agentSettingsV2Groups" | "agentSettingsV2Cron" | "agentSettingsV2WebhookEndpoints" | "agentSettingsV2Helpers"> | null | undefined): SettingsV2Group[] | undefined =>
  agent?.agentSettingsV2Groups === undefined ? undefined : [...agent.agentSettingsV2Groups, ...(agent.agentSettingsV2Cron ? ["cron" as const] : []),
    ...(agent.agentSettingsV2WebhookEndpoints ? ["webhook-endpoints" as const] : []), ...(agent.agentSettingsV2Helpers ? ["helpers" as const] : [])];
type GroupFailure = "unavailable" | "too-large" | "changed";
type Snapshot = Base & { readonly verifiedId?: string; readonly source: string; readonly groupFailures: Partial<Record<SettingsV2Group, GroupFailure>> };

export const value = (raw: DraftValue | undefined): string | number | boolean | EditorRows | undefined => raw?.state === "value" ? raw.value : undefined;
export const rows = (state: DraftValue | undefined): EditorRows => { const raw = value(state); return Array.isArray(raw) ? raw : []; };
const plainRoute = ({ model, context1M, effort, attempts }: AgentSettingsRoute) => ({ model, context1M, effort, attempts });
export function sameAuthored(a: DraftValue | undefined, b: DraftValue | undefined): boolean {
  if (a?.state !== b?.state) return false;
  if (a?.state === "invalid" && b?.state === "invalid") return a.text === b.text;
  const l = value(a), r = value(b);
  return Array.isArray(l) && Array.isArray(r)
    ? JSON.stringify(l.map(plainRoute)) === JSON.stringify(r.map(plainRoute)) : l === r;
}
const authored = (snapshot: AgentSettingsSnapshot, field: FieldIdV1) => snapshot.fields.find(({ id }) => id === field)?.saved;
export function reviewedChangesMatch(snapshot: AgentSettingsSnapshot, changes: readonly AgentSettingsChange[]): boolean {
  return changes.length > 0 && changes.every(({ field, after }) => sameAuthored(authored(snapshot, field), after));
}
export function settingsEdits(base: AgentSettingsSnapshot, values: DraftEdits): readonly AgentSettingsEdit[] {
  const edits: AgentSettingsEdit[] = [];
  for (const [k, draft] of Object.entries(values)) {
    const field = k as FieldIdV1;
    if (draft.state === "unset" && field !== "runtime.model") edits.push({ kind: "unset", field });
    if (draft.state !== "value") continue;
    if (field !== "runtime.fallbacks") { edits.push({ kind: "set", field, value: draft.value } as AgentSettingsEdit); continue; }
    const initial = new Map(rows(authored(base, field)).map((row) => [row.handle, row]));
    const next = rows(draft).map(({ handle, model, effort, context1M, attempts }) => {
      if (handle === undefined || !initial.has(handle)) return { model, ...(effort === undefined ? {} : { effort }), ...(context1M === undefined ? {} : { context1M }), ...(attempts === undefined ? {} : { attempts }) };
      const old = initial.get(handle)!;
      return { handle, ...(old.model === model ? {} : { model }), ...(old.effort === effort ? {} : { effort: effort ?? null }),
        ...(old.context1M === context1M ? {} : { context1M: context1M ?? null }), ...(old.attempts === attempts ? {} : { attempts: attempts ?? null }) };
    });
    edits.push({ kind: "routes", field, rows: next });
  }
  return edits;
}
export function reconcileDraft(old: Draft, fresh: Base, useCurrentRoutes = false): Draft | null {
  const values = { ...old.values };
  if (useCurrentRoutes) delete values["runtime.fallbacks"];
  if (values["runtime.fallbacks"]?.state === "value") {
    const oldRows = rows(authored(old.base.snapshot, "runtime.fallbacks"));
    const newRows = rows(authored(fresh.snapshot, "runtime.fallbacks"));
    // Do not guess which row the operator acted on after external changes.
    if (oldRows.length !== newRows.length || oldRows.some((route, index) => JSON.stringify(plainRoute(route)) !== JSON.stringify(plainRoute(newRows[index]!)))) return null;
    values["runtime.fallbacks"] = { state: "value", value: rows(values["runtime.fallbacks"]).map((route) => {
      const i = route.handle === undefined ? -1 : oldRows.findIndex(({ handle }) => handle === route.handle);
      if (i < 0 || newRows[i]?.handle === undefined) return route;
      return { ...route, handle: newRows[i]!.handle };
    }) };
  }
  const { notes: _notes, ...kept } = old;
  return { ...kept, base: fresh, values };
}

/** Replace or remove one source's draft without touching another source's. */
function withDraft(drafts: ReadonlyMap<string, Draft>, source: string, next: Draft | undefined): ReadonlyMap<string, Draft> {
  if (drafts.get(source) === next) return drafts;
  const map = new Map(drafts);
  if (next === undefined) map.delete(source); else map.set(source, next);
  return map;
}

/** One workspace draft per source; uncertainty is separately retained by source, not a replay queue. */
export function useAgentSettingsEditor(agent: AgentSummary | null | undefined, active: boolean, source = agent?.sourceId,
  apply?: { readonly waiting: boolean; readonly verifiedId: string | undefined }) {
  // The writer and the retained status share one read fence. Discovery may
  // still report the old process online, or never change generation at all.
  const paused = apply?.waiting === true;
  const verifiedId = apply?.verifiedId;
  const generation = agent?.generation;
  const advertised = settingsGroups(agent);
  const groupKey = groupSet(advertised === undefined || !agent?.agentSettingsV2Cron && !agent?.agentSettingsV2WebhookEndpoints ? advertised
    : [...advertised.filter((group) => group !== "helpers"), "trigger-folders", ...(agent?.agentSettingsV2Helpers ? ["helpers" as const] : [])]);
  const hasBasic = agent?.agentSettingsVersion === 1;
  const canSubmit = agent?.status === "online" && (agent.agentSettingsVersion === 1 || groupKey.length > 0);
  const owner = useRef({ source, generation, canSubmit, active, groupKey, hasBasic, paused, verifiedId });
  owner.current = { source, generation, canSubmit, active, groupKey, hasBasic, paused, verifiedId };
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(() => new Map());
  const [uncertain, setUncertain] = useState<ReadonlyMap<string, Flight>>(() => new Map());
  const [pending, setPending] = useState<string>();
  const [review, setReview] = useState<ReviewState>();
  const [issues, setIssues] = useState<readonly AgentSettingsIssue[]>([]);
  const [expandedIssues, setExpandedIssues] = useState<readonly SettingsV2Issue[]>([]);
  const [error, setError] = useState(false);
  const [savingSource, setSavingSource] = useState<string>();
  const [completion, setCompletion] = useState<{ readonly source: string; readonly generation: string | undefined; readonly kind: "saved" | "undone" | "match"; readonly dismissed?: true; readonly providers?: true; readonly fields: readonly FieldIdV1[] }>();
  const [settled, setSettled] = useState(0);
  const call = useRef(0);
  const readCall = useRef(0);
  const writeInFlight = useRef(false);

  const flight = source === undefined ? undefined : uncertain.get(source);
  const visibleDraft = source === undefined ? undefined : drafts.get(source);
  const draft = visibleDraft ?? flight?.draft;
  const discardableCount = visibleDraft === undefined || flight !== undefined ? 0 : countDraft(visibleDraft);
  const reloadLossRisk = drafts.size > 0 || uncertain.size > 0 || savingSource !== undefined;
  const view = snapshot?.source === source && !paused && snapshot?.verifiedId === verifiedId ? snapshot : undefined;
  const current = view?.generation === generation ? view : undefined;
  const changes = draft?.values ?? {};
  const expanded = draft?.expanded ?? {};
  const count = countDraft(draft);
  const expandedUnavailable = draftKeys(draft).some(({ field }) => current?.groupFailures[SETTINGS_V2_FIELDS[field][0]] !== undefined);
  const drift = draft !== undefined && current !== undefined && (draft.base.generation !== generation || draft.base.snapshot.revision !== current.snapshot.revision);
  const complete = completion && completion.source === source && completion.generation === generation ? completion : undefined;
  const latest = useRef({ flight }); latest.current = { flight };
  const sameOwner = (id: string, gen: string | undefined) => owner.current.canSubmit && owner.current.source === id && owner.current.generation === gen && owner.current.groupKey === groupKey && owner.current.hasBasic === hasBasic;
  const load = useCallback(async (explicit = false, signal?: AbortSignal) => {
    const canRead = () => source !== undefined && owner.current.active && !owner.current.paused
      && owner.current.verifiedId === verifiedId && sameOwner(source, generation);
    if (source === undefined || !canSubmit || !canRead()) return;
    const sequence = ++readCall.current;
    const sampledFlight = latest.current.flight;
    const isLatest = () => sequence === readCall.current && !signal?.aborted && canRead();
    setPending(source);
    setError(false);
    try {
      const groups = groupKey ? groupKey.split(",") as SettingsV2Group[] : [];
      const [basic, settledGroups] = await Promise.all([hasBasic ? api.agentSettings(source, signal) : undefined, Promise.allSettled(groups.map((group) => api.agentSettingsV2(source, group, signal)))]);
      if (!isLatest()) return;
      let anchor: Pick<AgentSettingsSnapshot, "revision" | "process"> | undefined = basic;
      const expandedGroups: SettingsV2Snapshot[] = [];
      const groupFailures: Snapshot["groupFailures"] = {};
      for (const [i, result] of settledGroups.entries()) {
        const id = groups[i]!;
        // This is an optional negotiated read, not part of legacy discovery.
        if (id === "trigger-folders" && (result.status === "rejected" || result.value.fields.some((field) => field.folderBinding === undefined))) continue;
        if (result.status === "rejected") {
          groupFailures[id] = result.reason instanceof ApiError && result.reason.code === "agent_settings_response_too_large" ? "too-large" : "unavailable";
        } else {
          const group = result.value;
          if (group.group !== id || (anchor !== undefined && (group.revision !== anchor.revision || group.process.pid !== anchor.process.pid || group.process.startedAt !== anchor.process.startedAt))) {
            groupFailures[id] = "changed";
          } else { anchor ??= group; expandedGroups.push(group); }
        }
      }
      // V2-only workers supply the identity and revision via a negotiated group.
      // The editor's shared presentation base does not imply v1 wire authority.
      const next = basic ?? (anchor && { version: 1 as const, revision: anchor.revision, process: anchor.process, fields: [], undo: "invalid" as const,
        catalog: "current" as const, eligibleProviders: agent?.providers?.filter(({ configured }) => configured).map(({ id }) => id) ?? [] });
      if (!next) { setError(true); return; }
      setSnapshot({ source, generation, verifiedId, snapshot: next, groups: expandedGroups, groupFailures });
      if (explicit && sampledFlight !== undefined && latest.current.flight === sampledFlight) {
        const matched = !sampledFlight.expanded && sampledFlight.intent === "edit" && reviewedChangesMatch(next, sampledFlight.changes);
        setUncertain((current) => {
          if (current.get(source) !== sampledFlight) return current;
          const map = new Map(current);
          if (matched) map.delete(source); else map.set(source, { ...sampledFlight, refreshed: true });
          return map;
        });
        if (matched) {
          setCompletion({ source, generation, kind: "match", fields: sampledFlight.changes.map(({ field }) => field) });
        }
      }
      setReview((prior) => prior?.mode === "review" && prior.result.revision !== next.revision ? { mode: "stale", intent: prior.result.intent, reconciliation: prior.reconciliation } : prior);
    } catch { if (isLatest()) setError(true); }
    finally { if (isLatest()) setPending(undefined); }
  }, [source, generation, canSubmit, groupKey, hasBasic, agent?.providers, verifiedId]);

  useEffect(() => {
    ++call.current;
    setReview((prior) => prior?.mode === "saving" ? prior : undefined);
    setIssues([]);
    setExpandedIssues([]);
  }, [active, canSubmit, generation, source, load]);
  useEffect(() => {
    ++readCall.current;
    setPending(undefined);
    if (paused) {
      ++call.current;
      setReview(prior => prior?.mode === "saving" ? prior : undefined);
      setSnapshot(undefined);
      setError(false);
      return;
    }
    if (!active || !canSubmit) return;
    const controller = new AbortController();
    void load(false, controller.signal);
    return () => { ++readCall.current; controller.abort(); };
  }, [active, canSubmit, generation, source, load, paused]);
  useEffect(() => {
    if (review?.mode !== "review" || review.result.kind !== "ready") return;
    const result = review.result;
    const timer = window.setTimeout(() => setReview({ mode: "expired", intent: result.intent, reconciliation: review.reconciliation }), Math.max(0, Date.parse(result.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [review]);

  const closeReview = () => { if (!writeInFlight.current) { ++call.current; setReview(undefined); } };
  const discard = useCallback(() => {
    ++call.current; ++readCall.current; setPending(undefined); setReview(undefined); setIssues([]); setExpandedIssues([]);
    if (source !== undefined) setDrafts((prior) => withDraft(prior, source, undefined));
  }, [source]);
  const change = (field: FieldIdV1, next?: DraftValue) => {
    if (!hasBasic || source === undefined || writeInFlight.current || flight !== undefined) return;
    ++call.current;
    // Drafts are keyed by source: editing one agent never replaces another's unsaved draft.
    setDrafts((prior) => {
      const existing = prior.get(source);
      const base = existing?.base ?? current ?? view;
      if (base === undefined) return prior;
      const nextValues = { ...existing?.values };
      if (next === undefined || sameAuthored(next, authored(base.snapshot, field))) delete nextValues[field];
      else nextValues[field] = next;
      const nextDraft = { ...existing, source, base, values: nextValues };
      return withDraft(prior, source, countDraft(nextDraft) ? nextDraft : undefined);
    });
    setReview(undefined);
    setIssues((prior) => prior.filter((issue) => issue.field !== field));
  };
  /** `notes` replaces this draft's console-only notes; without it they stay as they are. */
  const changeExpanded = (field: SettingsV2Edit["field"], edit?: SettingsV2Edit, notes?: DraftNotes) => {
    if (source === undefined || writeInFlight.current || flight !== undefined) return;
    ++call.current;
    setDrafts((prior) => {
      const existing = prior.get(source);
      const base = existing?.base ?? current ?? view;
      if (!base?.groups?.length) return prior;
      const next = { ...existing?.expanded };
      const saved = base.groups.flatMap((group) => group.fields).find((item) => item.id === field)?.saved;
      if (edit === undefined || (edit.kind === "unset" && saved?.state === "unset")
        || (edit.kind === "set" && saved?.state === "value" && draftMatches(edit.value, saved.value))) delete next[field];
      else next[field] = edit;
      const kept = notes ?? existing?.notes;
      const updated = { source, base, expanded: next, values: existing?.values ?? {}, ...(kept === undefined ? {} : { notes: kept }) };
      return withDraft(prior, source, countDraft(updated) ? updated : undefined);
    });
    setReview(undefined);
    setExpandedIssues((prior) => prior.filter((issue) => issue.field !== field));
  };
  const refresh = () => { if (!writeInFlight.current) { closeReview(); void load(true); } };
  const acceptReconciliation = (useCurrentRoutes = false) => {
    if (source === undefined || current === undefined || !canSubmit || writeInFlight.current || flight !== undefined && !flight.refreshed) return;
    if (draft !== undefined) {
      // Row handles are bound to an exact revision. Do not silently rebase a
      // draft with expanded edits over another writer's changes.
      if (drift && draftKeys(draft).length) return;
      const next = reconcileDraft(draft, current, useCurrentRoutes);
      if (next === null) return;
      setDrafts((prior) => withDraft(prior, source, countDraft(next) ? next : undefined));
    }
    ++readCall.current;
    setPending(undefined);
    if (flight) setUncertain((prior) => { const next = new Map(prior); next.delete(source); return next; });
    setReview(undefined);
  };
  const reviewChanges = async (rawIntent: AgentSettingsIntent["kind"] | "subagents-enable" | ReconciliationIntent = "edit") => {
    if (source === undefined || current === undefined || !canSubmit || !active || writeInFlight.current || flight !== undefined || drift || expandedUnavailable) return;
    const intent = rawIntent === "undo" ? "undo" : "edit";
    const reconciliation = typeof rawIntent === "string" ? undefined : rawIntent;
    const undo = current.groups?.[0]?.undo ?? current.snapshot.undo;
    if (intent === "undo" && (count !== 0 || !["eligible", "requires-v2-review"].includes(undo))) return;
    if ((rawIntent === "subagents-enable" || typeof rawIntent !== "string") && count) return;
    const sequence = ++call.current;
    setIssues([]);
    setExpandedIssues([]);
    if (rawIntent === "edit") {
      if (count === 0 || draft === undefined) return;
      const invalid = Object.entries(draft.values).flatMap(([field, next]) => next.state === "invalid" ? [{ field: field as FieldIdV1, code: "invalid-value" as const }] : []);
      if (invalid.length) {
        setIssues(invalid);
        setReview({ mode: "review", result: { version: 1, revision: current.snapshot.revision, process: current.snapshot.process, kind: "blocked", intent, changes: [], issues: invalid, warnings: [] } });
        return;
      }
    }
    setReview({ mode: "checking", intent, reconciliation });
    const { version, revision, process } = current.snapshot;
    try {
      const basic = draft === undefined ? [] : settingsEdits(draft.base.snapshot, draft.values);
      const useV2 = !hasBasic || (rawIntent !== "edit" ? Boolean(current.groups?.length)
        : draftKeys(draft).length > 0 || (Boolean(current.groups?.length) && Object.keys(current.groupFailures).length === 0));
      // Keep older scopes unchanged. Folders are negotiated by a successful
      // optional read, not advertised in legacy console discovery.
      const groups = advertised !== undefined && current.groups?.some(({ group }) => group === "trigger-folders")
        ? [...advertised, "trigger-folders" as const] : advertised;
      const extended = useV2 ? await api.previewAgentSettingsV2(source, { version: 2, revision, process,
        ...(groups === undefined ? {} : { groups }),
        intent: rawIntent === "edit" ? { kind: "edit", edits: draftKeys(draft), basic } : typeof rawIntent === "string" ? { kind: rawIntent } : rawIntent }) : undefined;
      const result: AgentSettingsPreview = extended === undefined ? await api.previewAgentSettings(source, { version, revision, process, intent: intent === "undo" ? { kind: "undo" } : { kind: "edit", edits: basic } })
        : { ...extended, version: 1, intent, changes: extended.basicChanges, issues: extended.basicIssues };
      if (sequence !== call.current || !sameOwner(source, generation) || !owner.current.active) return;
      setIssues(result.issues);
      setExpandedIssues(extended?.issues ?? []);
      setReview({ mode: "review", result, reconciliation, ...(extended === undefined ? {} : { expanded: extended }) });
    } catch (error) {
      if (sequence !== call.current || !sameOwner(source, generation) || !owner.current.active) return;
      if (error instanceof ApiError && ["agent_settings_request_too_large", "agent_settings_prompt_too_large", "agent_settings_collection_too_large", "agent_settings_response_too_large"].includes(error.code ?? "")) {
        const code = error.code === "agent_settings_prompt_too_large" ? "prompt-too-large" : error.code === "agent_settings_collection_too_large" ? "collection-too-large" : error.code === "agent_settings_request_too_large" ? "request-too-large" : "response-too-large";
        setExpandedIssues([{ code }]);
        setReview({ mode: "review", result: { version: 1, revision, process, kind: "blocked", intent, changes: [], issues: [], warnings: [] }, reconciliation });
        return;
      }
      setReview({ mode: error instanceof ApiError && error.code === "agent_settings_conflict" ? "stale" : "refused", intent, reconciliation });
    }
  };
  const save = async (compound?: (input: SettingsSaveRequest | SettingsV2SaveRequest) => Promise<ManagedSettingsStatus | null>) => {
    if (source === undefined || current === undefined || !canSubmit || !active || writeInFlight.current || flight !== undefined || drift || review?.mode !== "review" || review.result.kind !== "ready") return;
    const result = review.result;
    const reconciliation = review.reconciliation;
    if (result.revision !== current.snapshot.revision || Date.now() >= Date.parse(result.expiresAt)) { setReview({ mode: "expired", intent: result.intent, reconciliation }); return; }
    ++readCall.current;
    setPending(undefined);
    writeInFlight.current = true;
    setSavingSource(source);
    const extended = review.expanded;
    setReview({ mode: "saving", result, reconciliation, ...(extended === undefined ? {} : { expanded: extended }) });
    // The saving sheet belongs to this write; never leave it over another owner.
    const clearSaving = () => setReview((prior) => prior?.mode === "saving" && prior.result === result ? undefined : prior);
    const packet: Flight = { generation, intent: result.intent, changes: result.changes,
      ...(extended === undefined ? (draft === undefined ? {} : { draft }) : { expanded: true }) };
    const settleUnknown = () => {
      setUncertain((prior) => new Map(prior).set(source, packet));
      // Move the immutable submitted copy into recovery, not the discardable
      // workspace draft. A Refresh must never clear a later unsent edit.
      setDrafts((prior) => prior.get(source) === draft ? withDraft(prior, source, undefined) : prior);
      clearSaving();
    };
    try {
      const confirm = { version: extended?.version ?? result.version, process: result.process, receipt: result.receipt, confirmed: true } as const;
      if (compound !== undefined && result.intent !== "edit") { settleUnknown(); return; }
      const operation = compound === undefined ? undefined : await compound({ ...confirm, revision: result.revision, expiresAt: result.expiresAt });
      if (operation?.save.kind === "not_done") { clearSaving(); return; }
      const receipt = compound === undefined ? confirm.version === 2 ? await api.saveAgentSettingsV2(source, { ...confirm, version: 2 }) : await api.saveAgentSettings(source, { ...confirm, version: 1 })
        : operation?.save.kind === "committed" ? { kind: "saved" as const } : undefined;
      if (receipt?.kind !== (result.intent === "undo" ? "undone" : "saved") || (compound === undefined && !sameOwner(source, generation))) { settleUnknown(); return; }
      setDrafts((prior) => prior.get(source) === draft ? withDraft(prior, source, undefined) : prior);
      setReview(undefined);
      setIssues([]);
      setExpandedIssues([]);
      if (compound === undefined) {
        setCompletion({ source, generation, kind: receipt.kind, fields: result.changes.map(({ field }) => field),
          ...(receipt.kind === "saved" && extended?.changes.some(({ field }) => field === "providers") ? { providers: true } : {}) });
        setSettled((previous) => previous + 1);
        await load();
      } else setCompletion(prior => prior?.source === source ? undefined : prior);
    } catch (error) {
      const mode = error instanceof ApiError ? { agent_settings_conflict: "stale", agent_settings_expired: "expired", agent_settings_automations_changed: "automations", agent_settings_blocked: "refused", agent_settings_unsupported: "refused", agent_settings_invalid: "refused" }[error.code ?? ""] as Notice | undefined : undefined;
      // Automations' state changed, not the file: refresh the projection in place, keeping the edits.
      if (mode === "automations" && sameOwner(source, generation)) void load();
      if (mode === undefined || !sameOwner(source, generation)) settleUnknown();
      else if (owner.current.source === source) setReview({ mode, intent: result.intent, reconciliation });
      else clearSaving();
    } finally { writeInFlight.current = false; setSavingSource(undefined); }
  };
  const reconcilePossible = draft === undefined || current === undefined || (!drift || !draftKeys(draft).length) && reconcileDraft(draft, current) !== null;
  const ownReview = review?.mode === "saving" && savingSource !== source ? undefined : review;
  const groups = (draft?.base.groups ?? view?.groups ?? []).filter(({ group }) => current?.groupFailures[group] === undefined).map((baseline) => {
    // A bearer write does not touch the draft's config revision. Refresh live
    // listener evidence and dotenv ownership in place, Automations' pause
    // state for Scheduled jobs, and the folder, environment and built-in
    // sources beside Webhook endpoints (a folder member changes without the
    // config file), but never rebase edits onto a different config revision
    // or a different process generation.
    const group = current?.groups?.find(({ group, revision }) => group === baseline.group && revision === baseline.revision);
    return (isSettingsV2Listener(baseline.group) || baseline.group === "cron" || baseline.group === "webhook-endpoints" || baseline.group === "trigger-folders") && !drift && group !== undefined ? group : baseline;
  });
  return { source, snapshot: draft?.base.snapshot ?? view?.snapshot, current: current?.snapshot, groups,
    groupFailures: current?.groupFailures ?? {}, expandedUnavailable, undo: current?.groups?.[0]?.undo ?? current?.snapshot.undo, expanded, notes: draft?.notes, expandedIssues, changeExpanded, changes, count, discardableCount, reloadLossRisk, drift, issues, review: ownReview,
    saving: savingSource === source && savingSource !== undefined, flight, complete, settled, error, loading: pending === source && pending !== undefined,
    canSubmit: canSubmit && !paused, reconcilePossible, change, discard, closeReview, refresh, acceptReconciliation, reviewChanges, save,
    dismiss: () => setCompletion((prior) => prior === undefined ? undefined : { ...prior, dismissed: true }) };
}
export type AgentSettingsEditor = ReturnType<typeof useAgentSettingsEditor>;
