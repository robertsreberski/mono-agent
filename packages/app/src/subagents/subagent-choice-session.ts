import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { EFFORT_LEVELS } from "@mono-agent/config";
import { isSubagentRoleTurn, type SubagentRoleTurn, ANTIGRAVITY_EFFORT_ORDER, ANTIGRAVITY_MODEL_ID,
  SUBAGENT_ACCESS_LEVELS, SUBAGENT_CAPABILITIES, SUBAGENT_HARD_DENY, SUBAGENT_RESERVED_ALIASES, externalAccess, resolveSubagentRoute, selectionForRoute,
  type SubagentChoiceAdmission, type SubagentChoicePin, type SubagentGrant, type SubagentRoute } from "@mono-agent/contracts";
import { parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";
import { isSubagentUuid, SubagentRecoveryError } from "./subagent-registry-ownership.js";
import type { SubagentRecoveryBinding } from "./subagent-recovery-binding.js";
import type { InstanceUsage, SubagentInstance } from "./types.js";
import { addInstanceUsage, isInstanceUsage } from "./usage.js";

interface Generation { id: string; route: SubagentRoute }
interface Intent extends Generation {
  token: string;
  admission: string;
  phase: "prepared" | "unsent" | "lost_unsent" | "armed" | "wrap_up";
  usage?: InstanceUsage;
}
/** Private field of the existing instance row, never part of a process job or ownership certificate. */
export interface ChoiceSession {
  version: 2;
  pin: SubagentChoicePin;
  generation: Generation;
  pending?: Intent;
  last?: { token: string; nonce: string; usage: InstanceUsage; prior: InstanceUsage };
  fingerprints: string[];
  retire: Generation[];
  /** Recent, immutable admission projections keyed by the exact managed owner.
   * Not authority to resume; older console cards keep their own trusted copy. */
  jobs?: { key: string; turn: SubagentRoleTurn }[];
}
interface RecordWithSession extends SubagentInstance {
  choice?: ChoiceSession;
  recoveryBinding?: SubagentRecoveryBinding;
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const token = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const alias = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/u.test(value);
const exact = (value: unknown, keys: string[]) => !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));
const effort = (value: unknown) => value === undefined || typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
function stale(): never { throw new SubagentRecoveryError("subagent_stale_turn"); }

export function choiceSessionId(record: RecordWithSession, generation: Generation): string {
  return `sub-${digest(["choice.v2", record.conversationId, record.id, record.incarnation, generation.route.harness, generation.id]).slice(0, 40)}`;
}

const strings = (value: unknown) => Array.isArray(value) && value.every((v) => typeof v === "string" && !!v.trim()) && new Set(value).size === value.length;
function validPolicy(policy: SubagentGrant): boolean {
  if (!exact(policy, ["models", "default", "effort", "access", "native"]) || !effort(policy.effort)
    || !Array.isArray(policy.models) || policy.models.length > 32 || !SUBAGENT_ACCESS_LEVELS.includes(policy.access)) return false;
  const names = new Set<string>();
  for (const entry of policy.models) {
    if (!entry || !alias(entry.name) || names.has(entry.name) || SUBAGENT_RESERVED_ALIASES.some((name) => name === entry.name)
      || entry.visibility !== undefined && entry.visibility !== "explicit" || entry.label !== undefined && typeof entry.label !== "string") return false;
    names.add(entry.name);
    const common = ["name", "model", "label", "visibility", "harness"];
    if (entry.harness === "native") {
      if (!exact(entry, [...common, "context1M"]) || typeof entry.context1M !== "boolean"
        || !isDeepStrictEqual(parseMonoRuntimeModelReference(entry.model.reference), entry.model)) return false;
    } else {
      if (entry.harness !== "antigravity-cli" || !exact(entry, [...common, "efforts"]) || typeof entry.model !== "string" || !ANTIGRAVITY_MODEL_ID.test(entry.model)) return false;
      if (entry.efforts !== undefined && (!exact(entry.efforts, [...ANTIGRAVITY_EFFORT_ORDER]) || !Object.keys(entry.efforts).length
        || !Object.values(entry.efforts).every((id) => typeof id === "string" && ANTIGRAVITY_MODEL_ID.test(id))
        || new Set(Object.values(entry.efforts)).size !== Object.keys(entry.efforts).length)) return false;
    }
  }
  const native = policy.native;
  if (!!native !== (policy.default.origin === "parent" || policy.models.some((m) => m.harness === "native"))) return false;
  if (native && (!exact(native, ["allowedTools", "disallowedTools", "mcpServers", "maxTurns"])
    || !strings(native.allowedTools) || !strings(native.disallowedTools) || !strings(native.mcpServers)
    || native.allowedTools.some((tool) => tool === "*" || SUBAGENT_HARD_DENY.includes(tool))
    || native.maxTurns !== undefined && (!Number.isSafeInteger(native.maxTurns) || native.maxTurns < 1))) return false;
  return policy.default.origin === "parent" ? exact(policy.default, ["origin"])
    : policy.default.origin === "alias" && exact(policy.default, ["origin", "alias"]) && names.has(policy.default.alias);
}

/** Validate every derivable key before cleanup, projection or recovery. Never trust a stored filename. */
export function validChoiceSession(record: RecordWithSession): boolean {
  try {
    const state = record.choice!, policy = record.definition.grant;
    if (!isSubagentUuid(record.incarnation) || !record.recoveryBinding || !validPolicy(policy)
      || !exact(state, ["version", "pin", "generation", "pending", "last", "fingerprints", "retire", "jobs"]) || state.version !== 2) return false;
    const pin = state.pin;
    if (!exact(pin, ["folder", "device", "inode", "grant"]) || !token(pin.grant) || !isAbsolute(pin.folder) || pin.folder !== resolve(pin.folder)
      || Buffer.byteLength(pin.folder) > 4096 || /[\p{C}]/u.test(pin.folder) || ![pin.device, pin.inode].every((v) => typeof v === "string" && /^\d{1,32}$/u.test(v))) return false;
    const valid = (g: Generation) => isSubagentUuid(g.id) && effort(g.route.effort)
      && (g.route.harness !== "native" || typeof g.route.context1M === "boolean" && isDeepStrictEqual(parseMonoRuntimeModelReference(g.route.model.reference), g.route.model))
      && isDeepStrictEqual(g.route, resolveSubagentRoute(policy, selectionForRoute(g.route)));
    const generation = (g: Generation) => exact(g, ["id", "route"]) && valid(g);
    if (!generation(state.generation) || choiceSessionId(record, state.generation) !== record.sessionId
      || !Array.isArray(state.fingerprints) || state.fingerprints.length > 500 || !state.fingerprints.every(token) || new Set(state.fingerprints).size !== state.fingerprints.length
      || !Array.isArray(state.retire) || state.retire.length > 3 || !state.retire.every((g) => generation(g) && (g.id !== state.generation.id || ["closed", "expired"].includes(record.status)))) return false;
    if (state.jobs !== undefined && (!Array.isArray(state.jobs) || state.jobs.length > 512
      || !state.jobs.every((job) => exact(job, ["key", "turn"]) && token(job.key) && isSubagentRoleTurn(job.turn)
        && (job.turn.alias === "parent" ? job.turn.source === "native" && policy.default.origin === "parent"
          : policy.models.some((choice) => choice.name === job.turn.alias && choice.harness === job.turn.source)))
      || new Set(state.jobs.map((job) => job.key)).size !== state.jobs.length)) return false;
    if ((record.turns > 0) !== !!state.last || state.last !== undefined && (!exact(state.last, ["token", "nonce", "usage", "prior"]) || !token(state.last.nonce) || !isInstanceUsage(state.last.prior) || !isSubagentUuid(state.last.token) || !isInstanceUsage(state.last.usage))) return false;
    const aggregate: InstanceUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
    if (state.last) {
      if (record.turns === 1 && !isDeepStrictEqual(aggregate, state.last.prior)) return false;
      Object.assign(aggregate, state.last.prior);
      addInstanceUsage(aggregate, state.last.usage, record.turns - 1);
    }
    if (!isDeepStrictEqual(aggregate, record.usage)) return false;
    const intent = state.pending;
    return intent === undefined ? !record.activeTurn && (record.turns > 0 || record.status === "closed" || record.recovery?.reason === "settlement_unknown" && record.recovery.continuity === "unknown")
      : exact(intent, ["id", "route", "token", "admission", "phase", "usage"]) && valid(intent) && intent.token === record.activeTurn?.token && isSubagentUuid(intent.token)
        && intent.token !== state.last?.token && token(intent.admission) && (intent.usage === undefined || ["armed", "wrap_up"].includes(intent.phase) && isInstanceUsage(intent.usage))
        && (intent.phase !== "wrap_up" || SUBAGENT_CAPABILITIES[intent.route.harness].wrapUp)
        && (intent.phase !== "lost_unsent" || SUBAGENT_CAPABILITIES[intent.route.harness].remoteBinding && record.turns > 0 && intent.id === state.generation.id)
        && ["prepared", "unsent", "lost_unsent", "armed", "wrap_up"].includes(intent.phase) && (record.status === "running" || record.status === "queued" && intent.phase === "prepared")
        && (intent.route.harness === state.generation.route.harness) === (intent.id === state.generation.id);
  } catch { return false; }
}

/** A freshness proof, not a permission grant. Issued only for clean settled turns. */
export function switchStamp(record: RecordWithSession): string | undefined {
  const state = record.choice;
  if (!state?.last || record.status !== "idle" || record.lastStatus !== "ok" || record.activeTurn || record.recovery || record.pendingQuestion
    || !record.recoveryBinding || state.retire.length || !externalAccess(record.definition.grant) || !record.definition.grant.native) return undefined;
  // This is the settled row's random nonce, not a process/recovery token.
  // stageChoice also compares incarnation, session, logical turn and grant.
  return state.last.nonce;
}

/** Called under the instance transaction before status changes, or to check a detached claim at begin. */
export function stageChoice(record: RecordWithSession, request: SubagentChoiceAdmission | undefined, turnToken: string, queued = false): void {
  const policy = record.definition.grant;
  if (!policy || !request || !isSubagentUuid(turnToken)) stale();
  const state = record.choice;
  if (queued) {
    if (state?.pending?.token !== turnToken || state.pending.admission !== digest(request)) stale();
    return;
  }
  if (state) {
    const expected = request.expected;
    if (!expected || expected.incarnation !== record.incarnation || expected.turns !== record.turns || expected.sessionId !== record.sessionId
      || !isDeepStrictEqual(state.pin, request.pin) || state.pending || state.retire.length || !state.last || state.last.token === turnToken) stale();
  } else if (request.expected || record.turns) stale();
  const route = resolveSubagentRoute(policy, {
    active: state?.generation.route, model: request.requestedModel, effort: request.requestedEffort,
    ...(!state && request.selected.harness === "native" && !request.selected.alias ? { parent: request.selected } : {}),
  });
  if (!isDeepStrictEqual(route, request.selected)) stale();
  const crossing = state && state.generation.route.harness !== route.harness;
  if (crossing) {
    if (request.requestedModel !== route.alias || !request.handoff || !token(request.handoff.from) || !token(request.handoff.digest) || request.handoff.from !== switchStamp(record)) stale();
  } else if (request.handoff !== undefined) stale();
  const candidate = { id: !state || crossing ? randomUUID() : state.generation.id, route };
  if (!state) {
    record.choice = { version: 2, generation: candidate, fingerprints: [], pin: structuredClone(request.pin), retire: [] };
    record.sessionId = choiceSessionId(record, candidate);
  }
  record.choice!.pending = { ...candidate, token: turnToken, admission: digest(request), phase: "prepared" };
}

function pending(record: RecordWithSession, turnToken: string): Intent {
  const intent = record.choice?.pending;
  if (!intent || intent.token !== turnToken || record.activeTurn?.token !== turnToken || record.status !== "running") stale();
  return intent;
}

/** The one irreversible fence, persisted before native mutation or the sole ACP prompt. */
export function armChoice(record: RecordWithSession, turnToken: string, sessionId: string, phase: "main" | "wrap_up", cliSessionId?: string): void {
  const intent = pending(record, turnToken);
  if (record.recovery || choiceSessionId(record, intent) !== sessionId || !["main", "wrap_up"].includes(phase)) stale();
  if (phase === "wrap_up") {
    if (intent.phase !== "armed" || !SUBAGENT_CAPABILITIES[intent.route.harness].wrapUp || cliSessionId !== undefined) stale();
    intent.phase = "wrap_up";
    return;
  }
  if (intent.phase !== "prepared") stale();
  if (SUBAGENT_CAPABILITIES[intent.route.harness].remoteBinding) {
    if (!cliSessionId || cliSessionId.length > 512) stale();
    const seen = record.choice!.fingerprints;
    const fingerprint = digest(cliSessionId);
    const fresh = !record.turns || record.choice!.generation.id !== intent.id;
    if (fresh ? seen.includes(fingerprint) : seen.at(-1) !== fingerprint) stale();
    if (fresh) seen.push(fingerprint);
  } else if (cliSessionId !== undefined) stale();
  intent.phase = "armed";
}

function measured(source?: Partial<InstanceUsage>): InstanceUsage {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: null, ...source };
  if (!isInstanceUsage(usage)) stale();
  return usage;
}

export function noteChoice(record: RecordWithSession, turnToken: string, observation: { noDelivery?: true; lost?: true; usage?: Partial<InstanceUsage> }): void {
  const intent = pending(record, turnToken);
  if (observation.noDelivery) {
    if (intent.phase !== "prepared" || observation.usage) stale();
    intent.phase = observation.lost && record.turns && record.choice!.generation.id === intent.id ? "lost_unsent" : "unsent";
  } else {
    if (!["armed", "wrap_up"].includes(intent.phase) || !observation.usage) stale();
    intent.usage = measured(observation.usage);
  }
}

export function deferRetire(record: RecordWithSession, generation = record.choice!.generation): void {
  const debt = record.choice!.retire;
  if (!debt.some((entry) => entry.id === generation.id)) debt.push({ id: generation.id, route: generation.route });
}

/** One reducer for foreground finish, managed confirm and restart. A durable
 * arm is necessary for promotion or charging. Its absence rules out task
 * delivery, but does NOT certify that a process preparing it has drained. */
export function settleChoice(record: RecordWithSession, proof: "uncertain" | "released" | "never_started", usage?: Partial<InstanceUsage>): "restore" | "promoted" | "unknown" {
  const state = record.choice;
  if (!state) stale();
  const intent = state.pending;
  if (!intent || intent.token !== record.activeTurn?.token || intent.token === state.last?.token) stale();
  if (proof === "never_started" && !["prepared", "unsent"].includes(intent.phase)) stale();
  delete state.pending;
  if (intent.phase === "prepared" && proof === "uncertain") {
    // Keep the committed generation, last receipt, and all accounting intact.
    // No target session/binding can have been written yet. Consume the intent
    // token and fence recovery; do not make a possibly stale stamp reusable.
    return "unknown";
  }
  if (intent.phase === "prepared" || intent.phase === "unsent" || intent.phase === "lost_unsent") {
    // The local generation is still the committed one, but the prior ACP
    // session can no longer be trusted. No delivery, so no additional charge.
    if (intent.phase === "lost_unsent") {
      record.recovery = { turnToken: intent.token, sequence: record.recovery?.sequence ?? 1, reason: "session_continuity_lost", continuity: "lost" };
      record.lastStatus = "failed";
    }
    if (intent.id !== state.generation.id) deferRetire(record, intent);
    return "restore";
  }
  if (intent.id !== state.generation.id) deferRetire(record);
  state.generation = { id: intent.id, route: intent.route };
  record.sessionId = choiceSessionId(record, state.generation);
  state.last = { token: intent.token, nonce: randomBytes(32).toString("hex"), prior: structuredClone(record.usage), usage: measured(usage ?? intent.usage) };
  addInstanceUsage(record.usage, state.last.usage, record.turns);
  record.turns++;
  return "promoted";
}

/** A newer publication for the same unfinalized token replaces, not adds,
 * the turn receipt. Keep the prior aggregate to preserve unknown-price floors. */
export function replaceChoiceUsage(record: RecordWithSession, turnToken: string, value: Partial<InstanceUsage> | undefined): void {
  if (!record.choice || !value) return;
  const last = record.choice.last;
  if (last?.token !== turnToken || record.activeTurn || !record.turns) stale();
  const next = measured(value);
  if ((["input", "output", "cacheRead", "cacheWrite"] as const).some((key) => next[key] < last.usage[key])
    || (next.costUsd ?? next.knownCostUsd ?? 0) < (last.usage.costUsd ?? last.usage.knownCostUsd ?? 0)) stale();
  last.usage = next;
  record.usage = structuredClone(last.prior);
  addInstanceUsage(record.usage, next, record.turns - 1);
}
