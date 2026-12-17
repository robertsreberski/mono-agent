import { armChoice, choiceSessionId, deferRetire, noteChoice, replaceChoiceUsage, settleChoice, stageChoice, switchStamp, validChoiceSession, type ChoiceSession } from "./subagent-choice-session.js";
import { addInstanceUsage, isInstanceUsage } from "./usage.js";
import { EFFORT_LEVELS } from "@mono-agent/config";
import { type SubagentRoleTurn, SUBAGENT_AGENT_DEFAULT, ANTIGRAVITY_EFFORT_ORDER, ANTIGRAVITY_MODEL_ID, antigravityChoiceAllows, antigravityEffortOf } from "@mono-agent/contracts";
import type { SubagentQuestion, SubagentInstance, SubagentRecoverySubject, SubagentRecoveryFacts, SubagentRecoveryInspection, InstanceRoute, InstanceRegistryHandle } from "./types.js";
import { isSubagentVerificationTarget, type SubagentVerificationTarget, type SubagentVerificationDeclaration } from "./subagent-verification-observer.js";
import { newSubagentRecoveryBinding, isSubagentRecoveryBinding, issueRecoveryAcknowledgement, checkRecoveryAcknowledgement, consumeRecoveryAcknowledgement, rebindConsumedAcknowledgement, recoveryToken, type SubagentRecoveryBinding, type SubagentRecoveryAcknowledgement } from "./subagent-recovery-binding.js";
import type { SubagentSalvage } from "./subagent-salvage.js";
import { boundSubagentSalvage } from "./subagent-salvage.js";
import type { DurableSessionSalvage } from "@mono-agent/turn/host/types";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";

import type { MonoAgentConfig } from "@mono-agent/config";
import { parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";
import { type RuntimeModelReference } from "@mono-agent/turn/host/types";

import { acquireSqliteLease } from "../durable-state/sqlite-lease.js";
import { ensureOwnerOnlyDirectory, readBoundedOwnerOnlyFile, writeJsonAtomic } from "../durable-state/private-files.js";

import { isSubagentUuid, isSubagentTurnIntent, isSubagentRecoveryFence, isSubagentOwnerLink, sameSubagentOwner, SubagentRecoveryError, type SubagentRecoveryFence, type SubagentOwnerLink, type SubagentOwnerIdentity, type SubagentOwnerResolution, type SubagentKnownOwner } from "./subagent-registry-ownership.js";
interface PreProviderState {
  turnToken: string;
  model: RuntimeModelReference | null;
  effort: string | null;
  /** Antigravity CLI instances: the model selected before this turn. */
  antigravityModel?: string | null;
  recovery?: SubagentRecoveryFence;
  recoveryBinding?: SubagentRecoveryBinding;
}
interface StoredSubagentInstance extends SubagentInstance { choice?: ChoiceSession; createdForAdmission?: boolean; preProvider?: PreProviderState; verificationTarget?: SubagentVerificationTarget; recoveryBinding?: SubagentRecoveryBinding; ownerLink?: SubagentOwnerLink; ownerReceipt?: { jobId: string; storeRoot: string; turnToken: string; sequence: number; finalized: boolean; acknowledged: boolean } }

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/u;
const DAY = 86_400_000;
export const SUBAGENT_REGISTRY_MAX_BYTES = 16 * 1024 * 1024;
export const SUBAGENT_TERMINAL_MAX_COUNT = 64;
const OUTCOMES = ["ok", "failed", "empty", "timeout", "cancelled", "busy", "interrupted", "awaiting_reply"];

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const keys = (value: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(value).every((key) => allowed.includes(key));
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const strings = (value: unknown): boolean => Array.isArray(value) && value.every(text) && new Set(value).size === value.length;
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function validQuestion(value: unknown): value is SubagentQuestion {
  return object(value) && keys(value, ["question", "options"])
    && text(value.question) && value.question === value.question.trim() && value.question.length <= 2000
    && (value.options === undefined || (Array.isArray(value.options) && value.options.length >= 2 && value.options.length <= 5
      && value.options.every((option) => text(option) && option === option.trim() && option.length <= 200)
      && new Set(value.options).size === value.options.length));
}
/** A stored route must be a self-consistent runtime reference: the parsed `reference` is the authority. */
function validModelReference(value: unknown): value is RuntimeModelReference {
  if (!object(value) || !keys(value, ["provider", "model", "reference"])
    || !text(value.provider) || !text(value.model) || !text(value.reference)) return false;
  try {
    const parsed = parseMonoRuntimeModelReference(String(value.reference));
    return parsed.provider === value.provider && parsed.model === value.model;
  } catch { return false; }
}

/**
 * Persist a caller-supplied route on the stored definition, inside the turn's
 * own transaction. Deliberately applied AFTER acknowledgement consumption: the
 * recovery digest covers [systemPrompt, definition], so mutating the definition
 * first would make every acknowledged continuation stale. The route is
 * therefore intentionally OUTSIDE the digest — single-use consumption already
 * prevents replaying one acknowledgement on a differently routed turn.
 *
 * Detached reservation defers the route until `begin`. The pre-provider snapshot
 * stays reversible until durable owner settlement proves the provider started.
 */
function applyRoute(record: StoredSubagentInstance, route: InstanceRoute | undefined): void {
  if (!route || (route.model === undefined && route.effort === undefined && route.antigravityModel === undefined)) return;
  const antigravity = record.definition.antigravity;
  if (antigravity !== undefined) {
    // Only an approved model of the instance's own profile, at its own effort; never a built-in route or a mode.
    if (route.model !== undefined) throw new Error("An Antigravity CLI instance takes no built-in model route.");
    const model = route.antigravityModel ?? antigravity.model;
    const approved = antigravity.choices === undefined ? model === antigravity.model : antigravity.choices.some((choice) => antigravityChoiceAllows(choice, model));
    if (!approved || (model !== undefined && !ANTIGRAVITY_MODEL_ID.test(model))) throw new Error("Subagent route must be one of the instance's approved Antigravity CLI models.");
    const runsAt = model === undefined ? undefined : antigravityEffortOf(antigravity.choices, model);
    // A route naming a model is complete: its effort (or none) replaces the old one, which never carries over to another model.
    const effort = route.antigravityModel !== undefined ? route.effort : route.effort ?? record.definition.effort;
    if (effort !== undefined && (!ANTIGRAVITY_EFFORTS.includes(effort) || (runsAt !== undefined && effort !== runsAt))) {
      throw new Error("Subagent route effort does not fit its Antigravity CLI model.");
    }
    const { effort: _effort, ...definition } = record.definition;
    record.definition = { ...definition, ...(effort === undefined ? {} : { effort }),
      antigravity: { ...antigravity, ...(model === undefined ? {} : { model }) } };
    return;
  }
  if (route.antigravityModel !== undefined) throw new Error("Only an Antigravity CLI instance takes an Antigravity model route.");
  if (route.model !== undefined && !validModelReference(route.model)) throw new Error("Subagent route model must be a runtime model reference.");
  if (route.effort !== undefined && (typeof route.effort !== "string" || !(EFFORT_LEVELS as readonly string[]).includes(route.effort))) {
    throw new Error(`Subagent route effort must be one of ${EFFORT_LEVELS.join(", ")}.`);
  }
  record.definition = { ...record.definition,
    ...(route.model === undefined ? {} : { model: structuredClone(route.model) }),
    ...(route.effort === undefined ? {} : { effort: route.effort }) };
}

const ANTIGRAVITY_EFFORTS: readonly string[] = ["none", "low", "medium", "high", "xhigh", "max"];

/**
 * An Antigravity CLI definition carries its operator authorization (mode,
 * approved choices or a pin, rates) and its current route (`model`, `effort`):
 * no built-in model, tools, servers or turns.
 */
function validAntigravityDefinition(d: Record<string, unknown>): boolean {
  const a = d.antigravity;
  if (!object(a) || !keys(a, ["model", "mode", "rates", "choices"]) || !["read-only", "accept-edits", "auto", "skip-permissions"].includes(String(a.mode))) return false;
  if (a.model !== undefined && (typeof a.model !== "string" || !ANTIGRAVITY_MODEL_ID.test(a.model))) return false;
  if (a.rates !== undefined && !validModelReference(a.rates)) return false;
  if (a.choices !== undefined && (!Array.isArray(a.choices) || a.choices.length === 0 || a.choices.length > 32 || a.rates !== undefined
    || !a.choices.every((choice: unknown) => object(choice) && keys(choice, ["name", "model", "label", "rates", "efforts"]) && typeof choice.name === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/u.test(choice.name)
      && typeof choice.model === "string" && ANTIGRAVITY_MODEL_ID.test(choice.model) && (choice.label === undefined || (typeof choice.label === "string" && choice.label.length <= 80))
      // `rates` only on records an earlier draft wrote; nothing reads it.
      && (choice.rates === undefined || validModelReference(choice.rates)) && validChoiceEfforts(choice))
    || !a.choices.some((choice: Record<string, unknown>) => antigravityChoiceAllows(choice as never, a.model as string | undefined)))) return false;
  if (d.effort !== undefined && !ANTIGRAVITY_EFFORTS.includes(String(d.effort))) return false;
  return ["model", "allowedTools", "disallowedTools", "mcpServerNames", "maxTurns"].every((key) => d[key] === undefined);
}

/** A model's supported efforts, each mapped to a distinct exact ID, or none on an exact ID. */
function validChoiceEfforts(choice: Record<string, unknown>): boolean {
  if (choice.efforts === undefined) return true;
  if (!object(choice.efforts)) return false;
  const entries = Object.entries(choice.efforts);
  return entries.length > 0 && entries.every(([effort, exact]) => ANTIGRAVITY_EFFORT_ORDER.includes(effort) && typeof exact === "string" && ANTIGRAVITY_MODEL_ID.test(exact))
    && new Set(entries.map(([, exact]) => exact)).size === entries.length;
}

function restoreNeverStarted(record: StoredSubagentInstance): void {
  const prior = record.preProvider;
  if (prior) {
    if (record.activeTurn?.token !== prior.turnToken) throw new SubagentRecoveryError("subagent_stale_turn");
    const { model: _model, effort: _effort, ...definition } = record.definition;
    record.definition = { ...definition,
      ...(prior.model === null ? {} : { model: structuredClone(prior.model) }),
      ...(prior.effort === null ? {} : { effort: prior.effort }) };
    // A never-started Antigravity turn also gives back the model it had selected.
    if (definition.antigravity !== undefined && prior.antigravityModel !== undefined) {
      const { model: _selected, ...antigravity } = definition.antigravity;
      record.definition = { ...record.definition, antigravity: { ...antigravity, ...(prior.antigravityModel === null ? {} : { model: prior.antigravityModel }) } };
    }
    if (prior.recovery) record.recovery = structuredClone(prior.recovery);
    else delete record.recovery;
    if (prior.recoveryBinding) record.recoveryBinding = structuredClone(prior.recoveryBinding);
    else delete record.recoveryBinding;
    delete record.preProvider;
  }
}

function validRecord(value: unknown, conversationId: string, sessionsRoot: string): value is StoredSubagentInstance {
  if (!object(value) || !keys(value, ["id", "conversationId", "name", "systemPrompt", "definition", "sessionId", "sessionsRoot", "status", "turns", "usage", "createdAt", "updatedAt", "lastStatus", "lastAnswerHead", "pendingQuestion", "reservation", "incarnation", "activeTurn", "recovery", "ownerLink", "ownerReceipt", "recoveryBinding", "verificationTarget", "createdForAdmission", "preProvider", "choice"])) return false;
  if (value.preProvider !== undefined && (!object(value.preProvider)
    || !keys(value.preProvider, ["turnToken", "model", "effort", "antigravityModel", "recovery", "recoveryBinding"])
    || value.preProvider.antigravityModel !== undefined && value.preProvider.antigravityModel !== null && (typeof value.preProvider.antigravityModel !== "string" || !ANTIGRAVITY_MODEL_ID.test(value.preProvider.antigravityModel))
    || !isSubagentUuid(value.preProvider.turnToken)
    || value.preProvider.model !== null && !validModelReference(value.preProvider.model)
    || value.preProvider.effort !== null && (typeof value.preProvider.effort !== "string" || !(EFFORT_LEVELS as readonly string[]).includes(value.preProvider.effort))
    || value.preProvider.recovery !== undefined && !isSubagentRecoveryFence(value.preProvider.recovery)
    || value.preProvider.recoveryBinding !== undefined && !isSubagentRecoveryBinding(value.preProvider.recoveryBinding)
    || !object(value.activeTurn) || value.activeTurn.token !== value.preProvider.turnToken
    || (value.choice === undefined && value.activeTurn.kind !== "detached") || value.status !== "running")) return false;
  if (value.createdForAdmission !== undefined && value.createdForAdmission !== true) return false;
  if (value.verificationTarget !== undefined && !isSubagentVerificationTarget(value.verificationTarget)) return false;
  if (value.recoveryBinding !== undefined && !isSubagentRecoveryBinding(value.recoveryBinding)) return false;
  if (value.ownerReceipt !== undefined && (!object(value.ownerReceipt) || !keys(value.ownerReceipt, ["jobId", "storeRoot", "turnToken", "sequence", "finalized", "acknowledged"])
    || !isSubagentOwnerLink({ jobId: value.ownerReceipt.jobId, storeRoot: value.ownerReceipt.storeRoot }) || typeof value.ownerReceipt.finalized !== "boolean" || typeof value.ownerReceipt.acknowledged !== "boolean"
    || (value.ownerReceipt.acknowledged && !value.ownerReceipt.finalized)
    || !isSubagentUuid(value.ownerReceipt.jobId) || !isSubagentUuid(value.ownerReceipt.turnToken)
    || !integer(value.ownerReceipt.sequence) || value.ownerReceipt.sequence < 1)) return false;
  if (value.incarnation !== undefined && !isSubagentUuid(value.incarnation)) return false;
  if (value.activeTurn !== undefined && (!isSubagentTurnIntent(value.activeTurn) || value.incarnation === undefined || !["running", "queued"].includes(String(value.status)))) return false;
  if (value.recovery !== undefined && (!isSubagentRecoveryFence(value.recovery) || value.incarnation === undefined)) return false;
  if (value.ownerLink !== undefined && (!isSubagentOwnerLink(value.ownerLink) || !isSubagentTurnIntent(value.activeTurn) || value.activeTurn.kind !== "detached")) return false;
  if (value.reservation !== undefined && (!object(value.reservation) || !keys(value.reservation, ["token"])
    || typeof value.reservation.token !== "string" || !/^[a-f0-9-]{36}$/u.test(value.reservation.token))) return false;
  if (value.status === "queued" && value.reservation === undefined) return false;
  if (isSubagentTurnIntent(value.activeTurn) && value.activeTurn.kind === "detached"
    && (!object(value.reservation) || value.reservation.token !== value.activeTurn.token)) return false;
  if (isSubagentOwnerLink(value.ownerLink) && isSubagentTurnIntent(value.activeTurn) && value.ownerLink.jobId !== value.activeTurn.token) return false;
  if (value.status === "queued" && isSubagentTurnIntent(value.activeTurn) && value.activeTurn.kind !== "detached") return false;
  const d = value.definition;
  const usage = value.usage;
  if (!text(value.id) || !ID.test(value.id) || value.conversationId !== conversationId
    || (value.choice === undefined && value.sessionId !== subagentInstanceSessionId(conversationId, value.id)) || value.sessionsRoot !== sessionsRoot
    || typeof value.status !== "string" || !text(value.name) || !text(value.systemPrompt) || !["queued", "idle", "running", "awaiting_reply", "closed", "expired"].includes(String(value.status))
    || (value.pendingQuestion !== undefined && !validQuestion(value.pendingQuestion))
    || (value.status === "awaiting_reply" && value.pendingQuestion === undefined)
    || !integer(value.turns) || !integer(value.createdAt) || !integer(value.updatedAt) || value.updatedAt < value.createdAt
    || (value.lastStatus !== undefined && (typeof value.lastStatus !== "string" || !OUTCOMES.includes(value.lastStatus)))
    || (value.lastAnswerHead !== undefined && (typeof value.lastAnswerHead !== "string" || value.lastAnswerHead.length > 300))
    || !isInstanceUsage(usage)
    || !object(d) || !keys(d, ["name", "description", "systemPrompt", "model", "effort", "allowedTools", "disallowedTools", "mcpServerNames", "maxTurns", "timeoutMs", "antigravity", "choicePolicy"])
    || d.name !== value.name || d.systemPrompt !== value.systemPrompt || !text(d.description)) return false;
  if ((value.choice !== undefined || d.choicePolicy !== undefined) && !validChoiceSession(value as unknown as StoredSubagentInstance)) return false;
  if (d.model !== undefined && !validModelReference(d.model)) return false;
  if (d.antigravity !== undefined && !validAntigravityDefinition(d)) return false;
  if (d.effort !== undefined && (typeof d.effort !== "string" || !(EFFORT_LEVELS as readonly string[]).includes(d.effort))) return false;
  for (const key of ["allowedTools", "disallowedTools", "mcpServerNames"]) if (d[key] !== undefined && !strings(d[key])) return false;
  for (const key of ["allowedTools", "disallowedTools", "mcpServerNames"]) {
    if (Array.isArray(d[key]) && d[key].some((item: string) => !/^[A-Za-z0-9_.*-]+$/u.test(item))) return false;
  }
  if (Array.isArray(d.allowedTools) && d.allowedTools.some((tool) => ["*", "Agent", "AgentManage", "AskUser", "SlackSendMessage", "TelegramSendMessage", "TelegramSendFile"].includes(tool))) return false;
  for (const key of ["maxTurns", "timeoutMs"]) if (d[key] !== undefined && (!integer(d[key]) || d[key] === 0)) return false;
  return true;
}

/** The persistent capability requires both halves of its effective built-in policy. */
export function persistentSubagentsEnabled(config: Pick<MonoAgentConfig, "subagents" | "tools">): boolean {
  return config.subagents?.enabled === true && config.subagents.instances?.enabled !== false
    && ["Agent", "AgentManage"].every((name) => (config.tools.allowedTools.includes("*") || config.tools.allowedTools.includes(name))
      && !config.tools.disallowedTools.includes(name));
}
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
export const subagentConversationRoot = (root: string, conversationId: string): string => resolve(root, hash(conversationId));
export const subagentInstanceSessionId = (conversationId: string, id: string): string => `sub-${hash(`${conversationId}\0${id}`).slice(0, 40)}`;
export const isLiveSubagentInstance = (record: SubagentInstance): boolean => record.status === "queued" || record.status === "idle" || record.status === "running" || record.status === "awaiting_reply";
export function subagentInstancesRoot(config: Pick<MonoAgentConfig, "subagents" | "artifacts">): string {
  return config.subagents?.instances?.root ?? resolve(config.artifacts.dir, "..", "subagents");
}

const jobProofKey = (id: SubagentOwnerIdentity) => hash(JSON.stringify([id.storeRoot, id.jobId, id.conversationId, id.instanceId, id.instanceIncarnation, id.turnToken]));

/** Passive join against an atomic, bounded snapshot, without opening a drive,
 * taking an owner lock, observing recovery, or creating missing state. */
async function readRoleTurns(root: string, ids: readonly SubagentOwnerIdentity[]): Promise<ReadonlyMap<string, SubagentRoleTurn>> {
  const result = new Map<string, SubagentRoleTurn>();
  const conversationId = ids[0]?.conversationId;
  if (!conversationId || ids.some((id) => id.conversationId !== conversationId)) return result;
  const directory = subagentConversationRoot(root, conversationId);
  const text = await readBoundedOwnerOnlyFile(resolve(directory, "instances.json"), SUBAGENT_REGISTRY_MAX_BYTES, "Subagent instance registry");
  const rows: unknown = JSON.parse(text);
  if (!Array.isArray(rows) || !rows.every((row) => validRecord(row, conversationId, resolve(directory, "sessions")))) return result;
  const records = new Map(rows.map((row) => [row.id, row]));
  if (records.size !== rows.length) return result;
  for (const id of ids) {
    const record = records.get(id.instanceId);
    if (!record || record.incarnation !== id.instanceIncarnation || id.jobId !== id.turnToken) continue;
    const key = jobProofKey(id);
    const turn = record.choice?.jobs?.find((job) => job.key === key)?.turn;
    if (turn) result.set(id.jobId, turn);
  }
  return result;
}

// Serialize callers in this process before taking the cross-process file lock.
const tails = new Map<string, Promise<void>>();
const turns = new Map<string, { release(): Promise<void>; token?: string }>();
async function serialize<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const previous = tails.get(path) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((done) => { release = done; });
  tails.set(path, next);
  await previous;
  try { return await fn(); } finally {
    release();
    if (tails.get(path) === next) tails.delete(path);
  }
}

/** JSON owns the records; OS-released SQLite file locks protect mutations and active turns across crashes. */
export function createSubagentInstanceRegistry(options: {
  root: string;
  maxPerConversation?: number;
  idleTtlMs?: number;
  maxTurns?: number;
  now?: () => number;
  writeRegistry?: typeof writeJsonAtomic;
  /** This capability only resolves already registered/owned roots; never open a root from a record. */
  resolveOwner?: (identity: SubagentOwnerIdentity) => Promise<SubagentOwnerResolution>;
  /** Conservative conversation-wide retained-root index, including after registry reset. */
  checkOwnerIndex?: (conversationId: string, known: readonly SubagentKnownOwner[]) => Promise<"clear" | "held" | "unavailable">;
  ownerForReservation?: (jobId: string) => SubagentOwnerLink;
  /** Current request capability only; never persisted or reconstructed from an old policy. */
  authorizeRecovery?: (subject: SubagentRecoverySubject, access: unknown) => Promise<boolean | "unavailable">;
  registerVerification?: (declaration: SubagentVerificationDeclaration, access: unknown) => Promise<SubagentVerificationTarget>;
  observeRecovery?: (subject: SubagentRecoverySubject, access: unknown) => Promise<SubagentRecoveryFacts>;
  refreshOwner?: (identity: SubagentOwnerIdentity) => Promise<void>;
  authorizeClosure?: (subject: SubagentRecoverySubject) => Promise<boolean>;
  retireSession: (sessionId: string, sessionsRoot: string) => Promise<unknown>;
  salvageSession?: (sessionId: string, sessionsRoot: string) => Promise<DurableSessionSalvage>;
}): { open(conversationId: string, access?: { existingOnly?: boolean }): Promise<InstanceRegistryHandle>; roleTurns(ids: readonly SubagentOwnerIdentity[]): Promise<ReadonlyMap<string, SubagentRoleTurn>> } {
  const now = options.now ?? Date.now;
  return {
    roleTurns: (ids) => readRoleTurns(options.root, ids),
    async open(conversationId, access) {
      const directory = subagentConversationRoot(options.root, conversationId);
      const sessionsRoot = resolve(directory, "sessions");
      // Per-loaded-record observation only; never erase a durable certificate
      // because its service is unavailable or its safely retained job is gone.
      const awaitingReceiptAcknowledgement = new WeakSet<StoredSubagentInstance>();
      const receiptHeld = (record: StoredSubagentInstance): boolean => record.ownerReceipt !== undefined
        && (!record.ownerReceipt.acknowledged || awaitingReceiptAcknowledgement.has(record));
      const file = resolve(directory, "instances.json");
      const turnPath = (id: string): string => resolve(directory, "turn-locks", id);
      const acquirePrivateLock = async (path: string) => {
        try { return await acquireSqliteLease(path); }
        catch {
          // Admission errors reach native tool results. Filesystem/lock errors
          // include the private registry path; never disclose it to the model.
          // Failure grants neither a reservation nor acknowledgement consumption.
          throw new SubagentRecoveryError("subagent_owner_unavailable");
        }
      };
      const privateRegistryIo = async <T>(operation: () => Promise<T>): Promise<T> => {
        try { return await operation(); }
        catch {
          // Owner-only directory, read and write failures can contain the
          // private registry pathname. Preserve the durable bytes and expose
          // only the typed unavailable result to native tool/model input.
          throw new SubagentRecoveryError("subagent_owner_unavailable");
        }
      };
      const readPrivateRegistry = async (): Promise<string | undefined> => {
        try { return await readBoundedOwnerOnlyFile(file, SUBAGENT_REGISTRY_MAX_BYTES, "Subagent instance registry"); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw new SubagentRecoveryError("subagent_owner_unavailable");
        }
      };
      const retire = async (record: StoredSubagentInstance): Promise<void> => {
        if (record.choice) { deferRetire(record); return; }
        try { await options.retireSession(record.sessionId, sessionsRoot); } catch { /* Terminal record stays retired even if provider cleanup fails. */ }
      };
      const retireForReuse = async (sessionId: string): Promise<void> => {
        await privateRegistryIo(async () => await options.retireSession(sessionId, sessionsRoot));
      };
      const publish = async (records: StoredSubagentInstance[]): Promise<void> => {
        for (const record of records) if (!validRecord(record, conversationId, sessionsRoot)) throw new Error("Invalid subagent instance registry record.");
        const terminal = records.filter((record) => !record.choice?.retire.length && !isLiveSubagentInstance(record) && !record.activeTurn && !record.recovery && (!receiptHeld(record))).sort((a, b) => a.updatedAt - b.updatedAt);
        const bytes = (): number => Buffer.byteLength(`${JSON.stringify(records, null, 2)}\n`, "utf8");
        // Leave headroom for recovery fences, questions, cleanup debt and usage even at the storage limit.
        const ceiling = SUBAGENT_REGISTRY_MAX_BYTES - records.filter((row) => row.choice && row.activeTurn).length * 65536;
        while (terminal.length > SUBAGENT_TERMINAL_MAX_COUNT || (terminal.length > 0 && bytes() > ceiling)) {
          records.splice(records.indexOf(terminal.shift()!), 1);
        }
        if (bytes() > ceiling) throw new Error("Subagent instance registry exceeds its 16 MiB safety limit.");
        await privateRegistryIo(async () => await (options.writeRegistry ?? writeJsonAtomic)(file, records, true, SUBAGENT_REGISTRY_MAX_BYTES));
      };
      const discharge = async (records: StoredSubagentInstance[]) => {
        let changed = false;
        for (const record of records) {
          if (!record.choice?.retire.length || record.activeTurn || receiptHeld(record)) continue;
          for (const old of [...record.choice.retire]) {
            try { await retireForReuse(choiceSessionId(record, old)); } catch { continue; }
            record.choice.retire.splice(record.choice.retire.indexOf(old), 1);
            changed = true;
          }
        }
        if (changed) await publish(records);
      };
      const assertCanDrive = async (record: StoredSubagentInstance, recoveryAccess?: unknown): Promise<void> => {
        if (record.activeTurn?.kind === "detached" && !turns.has(turnPath(record.id))) throw new SubagentRecoveryError("subagent_owner_unavailable");
        if (receiptHeld(record)) throw new SubagentRecoveryError("subagent_owner_unavailable");
        if (record.recovery?.certifiedTimeout) {
          await authorizeRecovery(record, recoveryAccess);
          return;
        }
        if (record.recovery) throw new SubagentRecoveryError("subagent_recovery_required");
      };
      const profileOf = (record: StoredSubagentInstance): unknown => [record.systemPrompt, record.definition,
        ...(record.choice ? [record.incarnation, record.choice.pin, record.choice.generation.id] : [])];
      const subjectOf = (record: StoredSubagentInstance): SubagentRecoverySubject => {
        const receipt = record.ownerReceipt;
        const link = record.ownerLink ?? (!record.activeTurn && receipt && (!record.recovery || receipt.turnToken === record.recovery.turnToken) ? receipt : undefined);
        const turnToken = record.activeTurn?.token ?? receipt?.turnToken;
        return { conversationId, instanceId: record.id, ...(record.verificationTarget ? { verification: record.verificationTarget } : {}), ...(record.incarnation ? { incarnation: record.incarnation } : {}),
          ...(link && turnToken && record.incarnation ? { owner: { jobId: link.jobId, storeRoot: link.storeRoot,
            conversationId, instanceId: record.id, instanceIncarnation: record.incarnation, turnToken } } : {}) };
      };
      const authorizeRecovery = async (record: StoredSubagentInstance, access: unknown, includeOwner = true): Promise<void> => {
        if (!options.authorizeRecovery) throw new SubagentRecoveryError("subagent_recovery_policy_unavailable");
        const subject = subjectOf(record);
        const { owner: _owner, ...withoutOwner } = subject;
        const verdict = await options.authorizeRecovery(includeOwner ? subject : withoutOwner, access).catch(() => "unavailable" as const);
        if (verdict === "unavailable") throw new SubagentRecoveryError("subagent_recovery_policy_unavailable");
        if (!verdict) throw new SubagentRecoveryError("subagent_recovery_policy_denied");
      };
      const assertAcknowledgement = async (record: StoredSubagentInstance, acknowledgement: SubagentRecoveryAcknowledgement, access: unknown): Promise<void> => {
        await authorizeRecovery(record, access, false);
        checkRecoveryAcknowledgement(record.recoveryBinding, acknowledgement, profileOf(record));
        await authorizeRecovery(record, access);
        if (!record.incarnation || !record.recovery || recoveryToken(record.incarnation, record.recovery) !== acknowledgement.ack) throw new SubagentRecoveryError("subagent_recovery_ack_stale");
        if (record.activeTurn || (receiptHeld(record))) throw new SubagentRecoveryError("subagent_ownership_held");
        if (record.recovery.continuity !== "retained") throw new SubagentRecoveryError("subagent_recovery_not_retained");
        if (subjectOf(record).owner && acknowledgement.background !== true) throw new SubagentRecoveryError("subagent_recovery_background_required");
      };
      const restore = async (record: StoredSubagentInstance) => {
        const lost = record.choice && record.recovery?.reason === "session_continuity_lost" && record.recovery.turnToken === record.activeTurn?.token ? record.recovery : undefined;
        restoreNeverStarted(record);
        if (lost) record.recovery = lost;
        record.status = record.pendingQuestion ? "awaiting_reply" : "idle";
        delete record.activeTurn; delete record.ownerLink; delete record.reservation;
        if (record.createdForAdmission) { delete record.createdForAdmission; record.status = "closed"; await retire(record); }
      };
      const reconcileOwner = async (record: StoredSubagentInstance, abandoned = false): Promise<void> => {
        if (!record.ownerLink || !record.activeTurn || !record.incarnation || !options.resolveOwner) return;
        const identity: SubagentOwnerIdentity = { ...record.ownerLink, conversationId, instanceId: record.id,
          instanceIncarnation: record.incarnation, turnToken: record.activeTurn.token };
        const proof = await options.resolveOwner(identity).catch(() => ({ state: "unavailable" as const }));
        if (proof.state === "orphaned") {
          // Requires both the held OS turn lock and the healthy registered root
          // owner's absence verdict. Never roll back routes/acknowledgements or
          // grant continuity from missing bytes: this job may have run and aged out.
          if (!abandoned || turns.has(turnPath(record.id)) || !sameSubagentOwner(identity, proof.identity)) return;
          if (settleChoice(record, "uncertain") === "restore") { await restore(record); return; }
          record.recovery = { turnToken: identity.turnToken,
            sequence: record.recovery?.turnToken === identity.turnToken ? record.recovery.sequence : 1,
            reason: "settlement_unknown", continuity: "unknown" };
          record.recoveryBinding = newSubagentRecoveryBinding();
          record.status = record.pendingQuestion ? "awaiting_reply" : "idle";
          record.lastStatus = "interrupted";
          record.updatedAt = now();
          delete record.preProvider;
          delete record.activeTurn; delete record.ownerLink; delete record.reservation;
          if (!record.choice && record.createdForAdmission) { record.status = "closed"; delete record.pendingQuestion; await retire(record); }
          delete record.createdForAdmission;
          return;
        }
        if ((proof.state !== "released" && proof.state !== "not_admitted") || !sameSubagentOwner(identity, proof.identity)
          || !Number.isSafeInteger(proof.sequence) || proof.sequence < 1) return;
        if (record.choice && ((record.ownerReceipt?.turnToken === identity.turnToken && record.ownerReceipt.sequence > proof.sequence)
          || (record.recovery?.turnToken === identity.turnToken && record.recovery.sequence > proof.sequence))) return;
        // Joining a released job after a restart must preserve its certificate
        // hold, even when the admitted task never crossed its delivery fence.
        if (record.choice && proof.receiptPending) record.ownerReceipt = { ...record.ownerLink, turnToken: identity.turnToken,
          sequence: proof.sequence, finalized: !!proof.receiptRecorded, acknowledged: false };
        if (proof.neverStarted || record.choice?.pending && !["armed", "wrap_up"].includes(record.choice.pending.phase)) {
          settleChoice(record, proof.neverStarted ? "never_started" : "released");
          await restore(record);
          return;
        }
        const fence: SubagentRecoveryFence = { turnToken: identity.turnToken, sequence: proof.sequence,
          reason: proof.reason ?? "settlement_unknown", continuity: proof.continuity,
          ...(proof.certifiedTimeout && proof.reason === "timeout" && proof.continuity === "retained" && !proof.receiptPending ? { certifiedTimeout: true } : {}) };
        if (!isSubagentRecoveryFence(fence)) return;
        if (record.recovery && (record.recovery.turnToken !== fence.turnToken || record.recovery.sequence > fence.sequence
          || (record.recovery.sequence === fence.sequence && (record.recovery.reason !== fence.reason || record.recovery.continuity !== fence.continuity)))) return;
        settleChoice(record, "released", proof.usage);
        if (proof.resumeAfterStop === true && proof.continuity === "retained" && !proof.receiptPending
          && (!record.recovery || record.recovery.turnToken === identity.turnToken)) delete record.recovery;
        else record.recovery = fence;
        record.status = record.pendingQuestion ? "awaiting_reply" : "idle";
        record.lastStatus = "interrupted";
        delete record.preProvider; delete record.createdForAdmission;
        delete record.activeTurn;
        delete record.ownerLink;
        delete record.reservation;
      };
      const transaction = async <T>(operation: (records: StoredSubagentInstance[]) => Promise<T>, admit = false): Promise<T> => serialize(directory, async () => {
        await privateRegistryIo(async () => await ensureOwnerOnlyDirectory(directory));
        const lock = await acquirePrivateLock(resolve(directory, "registry-lock"));
        try {
          let records: StoredSubagentInstance[];
          const contents = await readPrivateRegistry();
          if (contents === undefined) {
            if (access?.existingOnly) throw new SubagentRecoveryError("subagent_owner_unavailable");
            records = [];
          } else {
            const raw: unknown = await privateRegistryIo(async () => JSON.parse(contents));
            if (!Array.isArray(raw)) throw new Error("Invalid subagent instance registry.");
            records = raw as StoredSubagentInstance[];
          }
          const ids = new Set<string>();
          for (const record of records) {
            if (!validRecord(record, conversationId, sessionsRoot) || ids.has(record.id)) {
              throw new Error("Invalid subagent instance registry record.");
            }
            ids.add(record.id);
          }
          // Validate the complete snapshot before recovery can retire any session.
          for (const record of records) {
            if (record.ownerReceipt && record.incarnation && options.resolveOwner) {
              const receipt = record.ownerReceipt;
              const identity: SubagentOwnerIdentity = { storeRoot: receipt.storeRoot, jobId: receipt.jobId, conversationId,
                instanceId: record.id, instanceIncarnation: record.incarnation, turnToken: receipt.turnToken };
              const proof = await options.resolveOwner(identity).catch(() => ({ state: "unavailable" as const }));
              if (proof.state === "held" || (proof.state === "released" && (proof.receiptPending || proof.sequence !== receipt.sequence || !sameSubagentOwner(identity, proof.identity)))) awaitingReceiptAcknowledgement.add(record);
              if (proof.state === "released" && !proof.receiptPending && proof.sequence === receipt.sequence && sameSubagentOwner(identity, proof.identity)) { receipt.finalized = true; receipt.acknowledged = true; }
            }
            if (["queued", "running"].includes(record.status) && !turns.has(turnPath(record.id))) {
              try {
                const abandoned = await acquireSqliteLease(turnPath(record.id));
                try {
                  if (record.activeTurn?.kind === "detached") {
                    // No OS turn lock alone is not proof of cleanup/publication.
                    await reconcileOwner(record, true);
                  } else {
                    if (settleChoice(record, "uncertain") === "restore") { await restore(record); continue; }
                    delete record.preProvider; delete record.createdForAdmission;
                    record.incarnation ??= randomUUID();
                    record.recovery = { turnToken: record.activeTurn?.token ?? randomUUID(), sequence: 1,
                      reason: "settlement_unknown", continuity: "unknown" };
                    record.status = record.pendingQuestion ? "awaiting_reply" : "idle";
                    record.lastStatus = "interrupted";
                    delete record.reservation;
                    delete record.activeTurn;
                  }
                } finally { await abandoned.release(); }
              } catch (error) {
                if (!String(error).includes("already owned by another live process")) {
                  throw new SubagentRecoveryError("subagent_owner_unavailable");
                }
              }
            }
            if ((!receiptHeld(record)) && !record.activeTurn && !record.recovery && ["idle", "awaiting_reply"].includes(record.status) && record.updatedAt + (options.idleTtlMs ?? DAY) < now()) {
              record.status = "expired";
              delete record.pendingQuestion;
              record.updatedAt = now();
              await retire(record);
            }
          }
          records = records.filter((record) => record.choice?.retire.length || isLiveSubagentInstance(record) || record.activeTurn || record.recovery || (receiptHeld(record)) || record.updatedAt + DAY >= now());
          // Persist recovery even when the requested operation is refused.
          await publish(records);
          await discharge(records);
          const result = await operation(records);
          await publish(records);
          await discharge(records);
          // Explicit projection: private owner roots never enter runtime handles.
          const project = (value: unknown): unknown => {
            if (Array.isArray(value)) return value.map(project);
            if (value && typeof value === "object" && "sessionId" in value) {
              const { choice, ownerLink: _owner, ownerReceipt: _receipt, recoveryBinding: _binding, verificationTarget: _verification, createdForAdmission: _newAdmission, preProvider: _preProvider, ...publicRecord } = value as StoredSubagentInstance;
              const row = value as StoredSubagentInstance;
              const stamp = choice && !receiptHeld(row) && row.turns < (options.maxTurns ?? 60) ? switchStamp(row) : undefined;
              const candidate = admit ? choice?.pending : undefined;
              return structuredClone({ ...publicRecord,
                ...(choice?.pending ? { pendingChoiceRoute: choice.pending.route } : {}),
                ...(choice ? { choicePin: choice.pin, choiceRoute: candidate?.route ?? choice.generation.route } : {}),
                ...(candidate ? { sessionId: choiceSessionId(row, candidate), choiceFresh: !row.turns || candidate.id !== choice!.generation.id } : {}),
                ...(stamp ? { switchStamp: stamp } : {}),
                ...(_receipt ? { settledTurnToken: _receipt.turnToken } : {}),
                ...(publicRecord.recovery || (_receipt && !_receipt.acknowledged) ? { recoveryBlocked: true } : {}),
                ...(_receipt && publicRecord.recovery?.turnToken === _receipt.turnToken ? { recoveryJobId: _receipt.jobId } : {}) });
            }
            return structuredClone(value);
          };
          return project(result) as T;
        } finally { await lock.release(); }
      });
      const required = (records: StoredSubagentInstance[], id: string): StoredSubagentInstance => {
        const record = records.find((entry) => entry.id === id);
        if (!record || !isLiveSubagentInstance(record)) throw new Error(`Unknown, closed or expired subagent instance "${id}". Live ids: ${records.filter(isLiveSubagentInstance).map((entry) => entry.id).join(", ") || "none"}.`);
        return record;
      };
      const salvageRecord = async (record: StoredSubagentInstance, identity: SubagentOwnerIdentity): Promise<SubagentSalvage | undefined> => {
        const receipt = record.ownerReceipt;
        if (!options.salvageSession || record.activeTurn || receiptHeld(record)
          || record.choice && record.choice.last?.token !== identity.turnToken
          || !receipt?.acknowledged || !record.incarnation || !record.recovery
          || record.recovery.continuity !== "unknown" || record.recovery.turnToken !== identity.turnToken
          || !sameSubagentOwner(identity, { jobId: receipt.jobId, storeRoot: receipt.storeRoot,
            conversationId, instanceId: record.id, instanceIncarnation: record.incarnation, turnToken: receipt.turnToken })) return undefined;
        try { return boundSubagentSalvage(await options.salvageSession(record.sessionId, sessionsRoot)); }
        catch { return undefined; }
      };
      const handle: InstanceRegistryHandle = {
        salvageReleased: (identity) => transaction(async (records) => {
          const record = records.find((entry) => entry.id === identity.instanceId);
          return record ? await salvageRecord(record, identity) : undefined;
        }),
        checkAcknowledgement: (id, acknowledgement, access) => transaction(async (records) => {
          const record = records.find((entry) => entry.id === id);
          if (!record) throw new SubagentRecoveryError("subagent_recovery_ack_stale");
          await authorizeRecovery(record, access, false);
          checkRecoveryAcknowledgement(record.recoveryBinding, acknowledgement, profileOf(record));
        }),
        inspect: (id, access) => transaction(async (records): Promise<SubagentRecoveryInspection> => {
          const record = required(records, id);
          const subject = subjectOf(record);
          const stamp = !receiptHeld(record) && record.turns < (options.maxTurns ?? 60) ? switchStamp(record) : undefined;
          const base = { ...(record.choice ? { choiceRoute: record.choice.generation.route, turns: record.turns, usage: record.usage,
            ...(record.choice.last ? { lastTurnUsage: record.choice.last.usage } : {}),
            ...(record.choice.pending ? { pendingChoiceRoute: record.choice.pending.route } : {}) } : {}), schema: "mono-agent.subagent-recovery.v1" as const, instanceId: record.id,
            ...(record.incarnation ? { incarnation: record.incarnation } : {}), ...(subject.owner ? { jobId: subject.owner.jobId } : {}),
            ...(record.recovery ? { recovery: structuredClone(record.recovery) } : {}), parentVerificationRequired: true as const };
          if (record.activeTurn || (receiptHeld(record))) {
            if (subject.owner) await options.refreshOwner?.(subject.owner).catch(() => undefined);
            return { ...base, status: "held" };
          }
          try { await authorizeRecovery(record, access); } catch (error) {
            const unavailable = error instanceof SubagentRecoveryError && error.code === "subagent_recovery_policy_unavailable";
            // An unavailable policy honours no verification contract: the parent
            // is not asked to verify when no acknowledgement can follow.
            return { ...base, parentVerificationRequired: !unavailable, status: unavailable ? "observation_policy_unavailable" : "observation_policy_denied" };
          }
          const facts = subject.owner && options.observeRecovery ? await options.observeRecovery(subject, access) : undefined;
          if (record.recovery?.certifiedTimeout) return { ...base, ...(facts ? { facts } : {}), parentVerificationRequired: false, status: "ready", resumable: true };
          if (facts && facts.status !== "observed") return { ...base, parentVerificationRequired: facts.status !== "observation_unavailable", facts, status: facts.status };
          if (facts && record.recovery) {
            if (record.recovery.sequence === Number.MAX_SAFE_INTEGER) throw new SubagentRecoveryError("subagent_recovery_ack_stale");
            record.recovery = { ...record.recovery, sequence: record.recovery.sequence + 1 }; base.recovery = structuredClone(record.recovery);
          }
          const ack = record.recovery?.continuity === "retained" && record.incarnation
            ? issueRecoveryAcknowledgement(record.recoveryBinding ??= newSubagentRecoveryBinding(), record.incarnation, record.recovery, profileOf(record)) : undefined;
          const salvage = subject.owner ? await salvageRecord(record, subject.owner) : undefined;
          return { ...base, ...(stamp ? { switchStamp: stamp } : {}), ...(facts ? { facts } : {}), ...(salvage ? { salvage } : {}), status: ack ? "ready" : !subject.owner ? "structured_job_recovery_unavailable" : record.recovery ? "ready" : "not_required", ...(ack ? { ack } : {}) };
        }),
        verifyOwner: (identity) => transaction(async (records) => {
          const record = records.find((entry) => entry.id === identity.instanceId);
          if (!record?.ownerLink || !record.activeTurn || !record.incarnation || !sameSubagentOwner(identity, {
            ...record.ownerLink, conversationId, instanceId: record.id, instanceIncarnation: record.incarnation, turnToken: record.activeTurn.token,
          })) throw new SubagentRecoveryError("subagent_stale_turn");
          const state = record.choice;
          const launch = state?.pending && { profile: record.name, route: state.pending.route, fresh: !record.turns || state.pending.id !== state.generation.id };
          if (state && launch && launch.route.alias !== SUBAGENT_AGENT_DEFAULT) {
            const jobs = state.jobs ??= [];
            const key = jobProofKey(identity);
            if (!jobs.some((job) => job.key === key)) {
              jobs.push({ key, turn: { alias: launch.route.alias, source: launch.route.source, fresh: launch.fresh } });
              if (jobs.length > 512) jobs.shift();
            }
          }
          return { retained: record.recoveryBinding?.consumed?.turnToken === record.activeTurn.token,
            ...(launch ? { launch } : {}),
            ...(record.verificationTarget ? { verification: structuredClone(record.verificationTarget) } : {}) };
        }),
        publishOwned: async (phase, publication) => {
          let released: { release(): Promise<void> } | undefined;
          try { await transaction(async (records) => {
            const identity = publication.identity;
            const record = records.find((entry) => entry.id === identity.instanceId);
            if (phase === "acknowledge") {
              // The job durably copied this exact settled certificate before the
              // registry may discard it. A missing/replaced row needs no mutation:
              // this is positive job-held proof, never authority from absence.
              const proof = await options.resolveOwner?.(identity);
              if ((proof?.state !== "released" && proof?.state !== "not_admitted") || !proof.receiptRecorded || proof.sequence !== publication.sequence
                || !publication.released || !sameSubagentOwner(identity, proof.identity)) throw new SubagentRecoveryError("subagent_owner_unavailable");
              if (!record || record.incarnation !== identity.instanceIncarnation) return;
              const receipt = record.ownerReceipt;
              if (record.activeTurn || !receipt || receipt.jobId !== identity.jobId || receipt.storeRoot !== identity.storeRoot
                || receipt.turnToken !== identity.turnToken || receipt.sequence !== publication.sequence) return; // Never mutate a newer turn/receipt.
              if (!receipt.finalized) throw new SubagentRecoveryError("subagent_stale_turn");
              receipt.acknowledged = true;
              return;
            }
            if (!record || record.incarnation !== identity.instanceIncarnation || record.conversationId !== identity.conversationId) throw new SubagentRecoveryError("subagent_stale_turn");
            if (phase === "finalize") {
              const receipt = record.ownerReceipt;
              if (!publication.released || record.activeTurn || !receipt || receipt.jobId !== identity.jobId || receipt.storeRoot !== identity.storeRoot
                || receipt.turnToken !== identity.turnToken || receipt.sequence !== publication.sequence) throw new SubagentRecoveryError("subagent_stale_turn");
              const proof = await options.resolveOwner?.(identity);
              if ((proof?.state !== "released" && proof?.state !== "not_admitted") || proof.sequence !== receipt.sequence || !sameSubagentOwner(identity, proof.identity)
                || Boolean(publication.neverStarted) !== Boolean(proof.neverStarted)) throw new SubagentRecoveryError("subagent_owner_unavailable");
              receipt.finalized = true;
              return;
            }
            if (record.ownerReceipt?.jobId === identity.jobId && record.ownerReceipt.storeRoot === identity.storeRoot && record.ownerReceipt.turnToken === identity.turnToken
              && record.ownerReceipt.sequence >= publication.sequence) return;
            // Before true settlement stored a parent stop's final disposition
            // atomically, an older release of this exact turn could land with the
            // grace's provisional unknown continuity and drop the active turn. Only
            // the job's newer retained stop certificate for that same unfinalized
            // receipt may lift that provisional recovery; turns and usage were
            // already counted. Anything else remains stale and fails closed.
            const receipt = record.ownerReceipt;
            if (!record.activeTurn && receipt && receipt.jobId === identity.jobId && receipt.storeRoot === identity.storeRoot
              && receipt.turnToken === identity.turnToken && receipt.sequence < publication.sequence && !receipt.finalized && !receipt.acknowledged
              && (!record.choice || record.choice.last?.token === identity.turnToken)
              && publication.released && !publication.neverStarted && publication.disposition.resumeAfterStop === true
              && publication.disposition.continuity === "retained" && record.recovery?.turnToken === identity.turnToken
              && record.recovery.continuity === "unknown") {
              if (phase === "intent") return;
              replaceChoiceUsage(record, identity.turnToken, publication.outcome?.usage);
              const question = publication.outcome?.question;
              if (publication.disposition.status === "awaiting_reply" && question) {
                if (!validQuestion(question)) throw new Error("Invalid subagent question.");
                record.pendingQuestion = structuredClone(question);
                record.status = "awaiting_reply";
              }
              delete record.recovery;
              record.ownerReceipt = { ...receipt, sequence: publication.sequence };
              record.lastStatus = publication.disposition.status;
              record.updatedAt = now();
              return;
            }
            if (!record.activeTurn || !record.ownerLink || !sameSubagentOwner(identity, { ...record.ownerLink,
              conversationId, instanceId: record.id, instanceIncarnation: record.incarnation, turnToken: record.activeTurn.token })) throw new SubagentRecoveryError("subagent_stale_turn");
            const disposition = publication.disposition;
            if (!publication.neverStarted && disposition.reason && !disposition.resumeAfterStop) record.recovery = { turnToken: identity.turnToken, sequence: publication.sequence,
              reason: disposition.reason, continuity: disposition.continuity,
              ...(disposition.certifiedTimeout && publication.released && phase === "confirm" ? { certifiedTimeout: true } : {}) };
            if (phase === "intent") return;
            record.ownerReceipt = { jobId: identity.jobId, storeRoot: identity.storeRoot, turnToken: identity.turnToken, sequence: publication.sequence, finalized: false, acknowledged: false };
            if (!publication.released) return;
            // A successful self-close discards state without reading the
            // verification workdir or disclosing observation results, so it
            // never requires verification-target authorization either.
            if (disposition.resumeAfterStop && disposition.continuity === "retained"
              && record.recovery?.turnToken === identity.turnToken) delete record.recovery;
            const settlement = settleChoice(record, publication.neverStarted ? "never_started" : "released", publication.outcome?.usage);
            if (publication.neverStarted || settlement === "restore") {
              released = turns.get(turnPath(record.id));
              await restore(record);
              return;
            }
            if (record.choice && disposition.status === "busy") record.recovery = { turnToken: identity.turnToken, sequence: publication.sequence, reason: "settlement_unknown", continuity: "unknown" };
            const wasRunning = record.status === "running";
            const question = publication.outcome?.question;
            if (disposition.status === "awaiting_reply" && question) {
              if (!validQuestion(question)) throw new Error("Invalid subagent question.");
              record.pendingQuestion = structuredClone(question);
            } else if (disposition.status === "ok") delete record.pendingQuestion;
            record.status = record.pendingQuestion ? "awaiting_reply" : "idle";
            record.turns += !record.choice && wasRunning && disposition.status !== "busy" ? 1 : 0;
            record.updatedAt = now();
            record.lastStatus = disposition.status;
            if (!record.choice && disposition.status !== "busy") addInstanceUsage(record.usage, publication.outcome?.usage, Math.max(0, record.turns - 1));
            released = turns.get(turnPath(record.id));
            delete record.preProvider; delete record.createdForAdmission;
            delete record.activeTurn; delete record.ownerLink; delete record.reservation;
            if (disposition.status === "ok" && disposition.closeAfterSuccess && !record.recovery) {
              record.status = "closed"; delete record.pendingQuestion; await retire(record);
            }
          }); } finally {
            if (released && turns.get(turnPath(publication.identity.instanceId)) === released) {
              await released.release(); turns.delete(turnPath(publication.identity.instanceId));
            }
          }
        },
        list: () => transaction(async (records) => records.sort((a, b) => Number(isLiveSubagentInstance(b)) - Number(isLiveSubagentInstance(a)))),
        get: (id) => transaction(async (records) => records.find((record) => record.id === id)),
        create: async (spec, access) => {
          let acquired: { path: string; release(): Promise<void> } | undefined;
          try { return await transaction(async (records) => {
          const { verification, claim, ...retainedSpec } = spec;
          if (!!spec.definition.choicePolicy !== !!claim) throw new SubagentRecoveryError("subagent_stale_turn");
          if (verification && !options.registerVerification) throw new SubagentRecoveryError("subagent_recovery_policy_unavailable");
          const verificationTarget = verification ? await options.registerVerification!(verification, access) : undefined;
          const index = await options.checkOwnerIndex?.(conversationId, records.map((record) => ({ instanceId: record.id, ...(record.incarnation === undefined ? {} : { incarnation: record.incarnation }), ...(record.reservation === undefined ? {} : { jobId: record.reservation.token }) }))).catch(() => "unavailable" as const);
          if (index && index !== "clear") throw new SubagentRecoveryError(index === "held" ? "subagent_ownership_held" : "subagent_owner_unavailable");
          if (records.some((record) => (receiptHeld(record)) || (record.activeTurn?.kind === "detached" && !turns.has(turnPath(record.id))))) throw new SubagentRecoveryError("subagent_owner_unavailable");
          const live = records.filter(isLiveSubagentInstance);
          const suffix = ` Live ids: ${live.map((record) => record.id).join(", ") || "none"}.`;
          if (live.length >= (options.maxPerConversation ?? 8)) throw Object.assign(new Error("Subagent live instance capacity reached."),
            { code: "subagent_instance_capacity", occupancy: live.length, limit: options.maxPerConversation ?? 8 });
          let id = spec.id;
          if (id === undefined) {
            const prefix = spec.name.toLowerCase().replace(/[^a-z0-9-]/gu, "-").replace(/^-+/u, "").slice(0, 30) || "agent";
            let index = 1;
            while (records.some((record) => record.id === `${prefix}-${index}`)) index++;
            id = `${prefix}-${index}`;
          }
          if (!ID.test(id)) throw new Error("Instance id must be lowercase kebab-case, 1–40 characters.");
          const previous = records.find((record) => record.id === id);
          if (previous && previous.status !== "closed") throw new Error(`Duplicate subagent instance "${id}".${suffix}`);
          if (previous) {
            if (receiptHeld(previous) || previous.choice?.retire.length) throw new SubagentRecoveryError("subagent_owner_unavailable");
            // A reused id has the same durable session key: require successful cleanup before creating it.
            await retireForReuse(previous.sessionId);
            records.splice(records.indexOf(previous), 1);
          }
          // Retention may have removed an earlier record with this deterministic session id.
          if (!previous) await retireForReuse(subagentInstanceSessionId(conversationId, id));
          const record: StoredSubagentInstance = { ...structuredClone(retainedSpec), ...(verificationTarget ? { verificationTarget } : {}), id, incarnation: randomUUID(), recoveryBinding: newSubagentRecoveryBinding(), conversationId, sessionId: subagentInstanceSessionId(conversationId, id), sessionsRoot,
            status: "idle", turns: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }, createdAt: now(), updatedAt: now() };
          if (claim) {
            const token = claim.reservation ?? randomUUID();
            stageChoice(record, claim.choice, token);
            const path = turnPath(id);
            const held = await acquirePrivateLock(path);
            acquired = { path, release: () => held.release() };
            turns.set(path, { release: () => held.release(), token });
            record.status = claim.reservation ? "queued" : "running";
            record.activeTurn = { kind: claim.reservation ? "detached" : "foreground", token, settlementPending: true };
            record.createdForAdmission = true;
            if (claim.reservation) {
              record.reservation = { token };
              if (options.ownerForReservation) record.ownerLink = options.ownerForReservation(token);
            }
          }
          records.push(record);
          return record;
          }, true); } catch (error) {
            if (acquired) { turns.delete(acquired.path); await acquired.release(); }
            throw error;
          }
        },
        armChoice: (id, token, sessionId, phase, cliSessionId) => transaction(async (records) => {
          if (!turns.has(turnPath(id))) throw new SubagentRecoveryError("subagent_stale_turn");
          armChoice(required(records, id), token, sessionId, phase, cliSessionId);
        }),
        noteChoice: (id, token, observation) => transaction(async (records) => {
          if (!turns.has(turnPath(id))) throw new SubagentRecoveryError("subagent_stale_turn");
          noteChoice(required(records, id), token, observation);
        }),
        reserve: async (id, token, acknowledgement, access, route, createdForAdmission) => {
          let acquired: { release(): Promise<void> } | undefined;
          try { return await transaction(async (records) => {
            const record = required(records, id);
            if (acknowledgement) await assertAcknowledgement(record, acknowledgement, access);
            else await assertCanDrive(record, access);
            if (["queued", "running"].includes(record.status)) throw new Error(`Subagent instance "${id}" is busy.`);
            if (record.turns >= (options.maxTurns ?? 60)) throw new Error(`Subagent instance "${id}" reached maxTurns.`);
            if (record.choice && (createdForAdmission || !route?.choice || Object.keys(route).length !== 1)) throw new SubagentRecoveryError("subagent_stale_turn");
            stageChoice(record, route?.choice, token);
            acquired = await acquirePrivateLock(turnPath(id));
            turns.set(turnPath(id), { release: () => acquired!.release(), token });
            // Reservation is reversible: recovery acknowledgement and route change
            // are applied only when the child actually enters begin().
            if (createdForAdmission) record.createdForAdmission = true;
            record.status = "queued";
            record.reservation = { token };
            record.incarnation ??= randomUUID();
            record.activeTurn = { token, kind: "detached", settlementPending: true };
            if (options.ownerForReservation) record.ownerLink = options.ownerForReservation(token);
            record.updatedAt = now();
            return record;
          }, true); } catch (error) {
            if (acquired) { await acquired.release(); turns.delete(turnPath(id)); }
            throw error;
          }
        },
        releaseReservation: async (id, token) => {
          let released: { release(): Promise<void> } | undefined;
          try { await transaction(async (records) => {
            const record = records.find((entry) => entry.id === id);
            if (record?.status !== "queued" || record.reservation?.token !== token) return;
            // A linked admission can only be released by exact owner proof, not a failed caller.
            if (record.ownerLink) {
              await reconcileOwner(record);
              if (record.activeTurn) throw new SubagentRecoveryError("subagent_owner_unavailable");
              released = turns.get(turnPath(id));
              return; // Reconciliation already restored/retired the exact admission.
            }
            released = turns.get(turnPath(id));
            settleChoice(record, "never_started");
            restoreNeverStarted(record);
            delete record.activeTurn;
            record.status = record.pendingQuestion ? "awaiting_reply" : "idle";
            delete record.reservation;
            if (record.createdForAdmission) { delete record.createdForAdmission; record.status = "closed"; await retire(record); }
          }); } finally {
            if (released && turns.get(turnPath(id)) === released) {
              try { await released.release(); } finally { turns.delete(turnPath(id)); }
            }
          }
        },
        begin: async (id, token, acknowledgement, access, route) => {
          let acquired: { release(): Promise<void> } | undefined;
          try { return await transaction(async (records) => {
          const record = required(records, id);
          if (token !== undefined && (record.status !== "queued" || record.reservation?.token !== token)) throw new SubagentRecoveryError("subagent_stale_turn");
          if (acknowledgement && record.status !== "queued") await assertAcknowledgement(record, acknowledgement, access);
          else if (acknowledgement) checkRecoveryAcknowledgement(record.recoveryBinding, acknowledgement, profileOf(record));
          else if (record.status !== "queued" || record.reservation?.token !== token) await assertCanDrive(record, access);
          if (record.status === "running" || (record.status === "queued" && record.reservation?.token !== token)) throw new Error(`Subagent instance "${id}" is busy.`);
          if (record.turns >= (options.maxTurns ?? 60)) throw new Error(`Subagent instance "${id}" reached maxTurns; close it and create another.`);
          const turnToken = token ?? randomUUID();
          if (record.choice && (!route?.choice || Object.keys(route).length !== 1)) throw new SubagentRecoveryError("subagent_stale_turn");
          stageChoice(record, route?.choice, turnToken, record.status === "queued");
          const lock = record.status === "queued" ? turns.get(turnPath(id)) : await acquirePrivateLock(turnPath(id));
          if (!lock) throw new Error("Subagent reservation ownership was lost.");
          acquired = lock;
          turns.set(turnPath(id), record.choice ? { token: turnToken, release: () => lock.release() } : lock);
          if (record.choice || token !== undefined && record.ownerLink && record.activeTurn?.kind === "detached") {
            record.preProvider = { turnToken,
              model: record.definition.model ? structuredClone(record.definition.model) : null,
              effort: record.definition.effort ?? null,
              ...(record.definition.antigravity === undefined ? {} : { antigravityModel: record.definition.antigravity.model ?? null }),
              ...(record.recovery ? { recovery: structuredClone(record.recovery) } : {}),
              ...(record.recoveryBinding ? { recoveryBinding: structuredClone(record.recoveryBinding) } : {}) };
          }
          if (record.recovery?.certifiedTimeout) delete record.recovery;
          record.incarnation ??= randomUUID();
          record.activeTurn ??= { token: turnToken, kind: "foreground", settlementPending: true };
          if (acknowledgement) {
            consumeRecoveryAcknowledgement(record.recoveryBinding!, acknowledgement, profileOf(record), record.activeTurn.token);
            delete record.recovery;
          }
          if (!record.choice) applyRoute(record, route);
          if (acknowledgement && route) rebindConsumedAcknowledgement(record.recoveryBinding!, acknowledgement, profileOf(record));
          record.status = "running";
          record.updatedAt = now();
          return record;
          }, true); } catch (error) {
            if (acquired) { await acquired.release(); turns.delete(turnPath(id)); }
            throw error;
          }
        },
        markAwaiting: (id, question, choiceTurnToken) => transaction(async (records) => {
          const record = required(records, id);
          if (record.choice || choiceTurnToken !== undefined) {
            const pending = record.choice?.pending;
            if (!pending || choiceTurnToken !== pending.token || pending.route.source !== "native" || !["armed", "wrap_up"].includes(pending.phase)) {
              throw new SubagentRecoveryError("subagent_stale_turn");
            }
          }
          if (record.status !== "running" || !turns.has(turnPath(id))) throw new Error(`Subagent instance "${id}" has no turn owned by this process.`);
          if (!validQuestion(question)) throw new Error("Invalid subagent question.");
          record.pendingQuestion = structuredClone(question);
          record.updatedAt = now();
          return record;
        }),
        finish: async (id, outcome, token) => {
          const candidate = turns.get(turnPath(id));
          const owned = candidate?.token === token ? candidate : undefined;
          try { return await transaction(async (records) => {
          const record = required(records, id);
          const lock = turns.get(turnPath(id));
          if ((record.choice ? record.activeTurn?.token : record.reservation?.token) !== token) throw new Error("Subagent turn ownership changed.");
          if (record.status !== "running" || !lock) throw new Error(`Subagent instance "${id}" has no turn owned by this process.`);
          if (record.ownerLink) throw new SubagentRecoveryError("subagent_ownership_held");
          const settlement = settleChoice(record, "uncertain", outcome.usage);
          if (settlement === "restore") { await restore(record); return record; }
          delete record.preProvider; delete record.createdForAdmission;
          if (settlement === "unknown" || record.choice && outcome.status === "busy") record.recovery = { turnToken: record.activeTurn!.token, sequence: 1, reason: "settlement_unknown", continuity: "unknown" };
          else if (!["ok", "awaiting_reply", "busy"].includes(outcome.status)) {
            record.recovery = { turnToken: record.activeTurn!.token, sequence: 1,
              reason: outcome.failureKind ?? (["timeout", "cancelled", "empty", "interrupted"].includes(outcome.status) ? outcome.status as "timeout" | "cancelled" | "empty" | "interrupted" : "failed"),
              continuity: outcome.failureKind === "session_continuity_lost" ? "lost" : (outcome.status === "failed" || outcome.certifiedTimeout === true && outcome.status === "timeout") && outcome.continuity?.state === "retained" && outcome.continuity.turnToken === record.activeTurn!.token ? "retained" : "unknown",
              ...(outcome.certifiedTimeout === true && outcome.status === "timeout" && outcome.failureKind !== "session_continuity_lost" && outcome.continuity?.state === "retained" && outcome.continuity.turnToken === record.activeTurn!.token ? { certifiedTimeout: true as const } : {}) };
          }
          delete record.activeTurn;
          if (outcome.status === "awaiting_reply") {
            if (!validQuestion(outcome.question)) throw new Error("Invalid subagent question.");
            record.pendingQuestion = structuredClone(outcome.question);
          } else if (outcome.status === "ok") delete record.pendingQuestion;
          record.status = record.pendingQuestion ? "awaiting_reply" : "idle";
          delete record.reservation;
          record.turns += record.choice || outcome.status === "busy" ? 0 : 1;
          record.updatedAt = now();
          record.lastStatus = outcome.status;
          record.lastAnswerHead = (outcome.answerHead ?? "").slice(0, 300);
          if (!record.choice && outcome.status !== "busy") addInstanceUsage(record.usage, outcome.usage, Math.max(0, record.turns - 1));
          return record;
          }); } finally {
            // A failed read, recovery write, or final publication must not strand
            // our process lock. A durable running record is then recoverable.
            if (owned && turns.get(turnPath(id)) === owned) {
              try { await owned.release(); } finally { turns.delete(turnPath(id)); }
            }
          }
        },
        fence: (id, outcome, turnToken) => transaction(async (records) => {
          const record = required(records, id);
          if (!record.activeTurn && record.recovery?.turnToken === turnToken) return;
          if (!record.activeTurn || !turns.has(turnPath(id)) || record.ownerLink || (turnToken && record.activeTurn.token !== turnToken)) throw new SubagentRecoveryError("subagent_stale_turn");
          record.recovery = { turnToken: record.activeTurn.token, sequence: record.recovery?.sequence ?? 1, reason: outcome.status, continuity: "unknown" };
          // Keep the active intent/lock: reporting a timeout is not provider settlement.
        }),
        close: (id, access) => transaction(async (records) => {
          const record = required(records, id);
          // Closure discards state: it neither reads the verification workdir
          // nor discloses observation results, so it never requires
          // verification-target authorization. The access parameter stays for
          // handle signature compatibility.
          void access;
          if (record.activeTurn?.kind === "detached" && !turns.has(turnPath(id))) throw new SubagentRecoveryError("subagent_owner_unavailable");
          if (["queued", "running"].includes(record.status)) throw new Error(`Subagent instance "${id}" is busy.`);
          if (receiptHeld(record)) throw new SubagentRecoveryError("subagent_owner_unavailable");
          record.status = "closed";
          delete record.pendingQuestion;
          delete record.recovery;
          record.updatedAt = now();
          await retire(record);
          return record;
        }),
      };
      await handle.list();
      return handle;
    },
  };
}
