import { createHash } from "node:crypto";
import { open, opendir } from "node:fs/promises";
import { resolve } from "node:path";
import { ANTIGRAVITY_MODEL_ID, type SubagentHarness } from "@mono-agent/contracts";
import { readBoundedOwnerOnlyFile, syncDirectory } from "../durable-state/private-files.js";
import {
  isSubagentOwnerLink, isSubagentUuid, sameSubagentOwner, SubagentRecoveryError,
  type SubagentOwnerIdentity, type SubagentOwnerResolution,
} from "./subagent-registry-ownership.js";
import type { SubagentRegistryPublication } from "./types.js";

// There is deliberately no executable v1 definition or provider history in this format.
interface Locator { harness: SubagentHarness; generation?: string }
interface Release {
  identity: SubagentOwnerIdentity;
  sequence: number;
  phase: "pending" | "intent" | "confirm" | "finalize" | "acknowledge";
}
export interface RetiredInstance {
  id: string;
  debt?: {
    incarnation?: string;
    sessions: Locator[];
    foreground?: true;
    owner?: Release;
  };
}
export interface Retirement { conversationId: string; instances: RetiredInstance[] }
export const UPGRADE_NOTICE = "Subagent instance closed on upgrade; start a new instance.";
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: unknown, keys: string[]): v is Record<string, unknown> => object(v) && Object.keys(v).every((key) => keys.includes(key));
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
const harness = (value: unknown) => value === "native" || value === "antigravity-cli";
function invalid(): never { throw new SubagentRecoveryError("subagent_owner_unavailable"); }

export function legacySessionId(conversation: string, instance: RetiredInstance, locator: Locator): string {
  const key = locator.generation === undefined ? `${conversation}\0${instance.id}`
    : JSON.stringify(["choice.v1", conversation, instance.id, instance.debt?.incarnation, locator.harness, locator.generation]);
  return `sub-${digest(key).slice(0, 40)}`;
}

/** Validate every field that could authorize release or select a cleanup target. Never follow stored paths. */
export function retirementFromLegacy(rows: unknown[], conversationId: string, validBase: (row: unknown) => boolean): Retirement {
  const instances = rows.map((row): RetiredInstance => {
    if (!object(row) || !validBase(row) || typeof row.id !== "string" || !object(row.definition)) invalid();
    const d = row.definition;
    const turn = object(row.activeTurn) ? row.activeTurn : undefined;
    const incarnation = isSubagentUuid(row.incarnation) ? row.incarnation : undefined;
    const sessions: Locator[] = [];
    const debt: NonNullable<RetiredInstance["debt"]> = { sessions, ...(incarnation ? { incarnation } : {}) };
    const result = { id: row.id, debt };
    if (row.choice !== undefined) {
      const choice = row.choice;
      if (!exact(choice, ["version", "pin", "generation", "pending", "last", "fingerprints", "retire", "jobs"]) || choice.version !== 1
        || !incarnation || !row.recoveryBinding || !object(d.choicePolicy) || !Array.isArray(d.choicePolicy.choices) || d.model || d.antigravity
        || !Array.isArray(choice.retire) || choice.retire.length > 3 || !!turn !== (choice.pending !== undefined)) invalid();
      const approved = d.choicePolicy.choices;
      for (const g of [choice.generation, ...choice.retire, ...(turn ? [choice.pending] : [])]) {
        if (!exact(g, g === choice.pending ? ["id", "route", "token", "admission", "phase", "usage"] : ["id", "route"])
          || !isSubagentUuid(g.id) || !exact(g.route, ["alias", "source", "target", "effort"]) || !harness(g.route.source)
          || g === choice.pending && g.token !== turn?.token) invalid();
        const route = g.route;
        const matches = approved.filter((a) => object(a) && a.name === route.alias);
        if (typeof route.alias !== "string" || typeof route.target !== "string" || matches.length !== 1 || matches[0].source !== route.source) invalid();
        const { model, efforts } = matches[0];
        const target = route.source === "native" ? model?.reference : efforts ? efforts[String(route.effort)] : model;
        if (route.target !== target) invalid();
        if (!sessions.some((old) => old.generation === g.id && old.harness === route.source)) sessions.push({ harness: g.route.source, generation: g.id });
      }
    } else {
      if (d.choicePolicy !== undefined) invalid();
      const cli = d.antigravity;
      if (cli !== undefined && (!exact(cli, ["model", "mode", "rates", "choices"]) || d.model !== undefined
        || !["read-only", "accept-edits", "auto", "skip-permissions"].includes(String(cli.mode))
        || cli.model !== undefined && (typeof cli.model !== "string" || !ANTIGRAVITY_MODEL_ID.test(cli.model)))) invalid();
      sessions.push({ harness: cli === undefined ? "native" : "antigravity-cli" });
    }
    if (row.sessionId !== legacySessionId(conversationId, result, sessions[0]!)) invalid();
    if (row.status === "running" && !turn || turn?.kind === "foreground") debt.foreground = true;
    const link = row.ownerLink;
    let receipt = object(row.ownerReceipt) ? row.ownerReceipt : undefined;
    if (receipt && (receipt.jobId !== receipt.turnToken || !incarnation)) invalid();
    if (turn?.kind === "detached" && !isSubagentOwnerLink(link)) invalid();
    if (link || receipt) {
      if (isSubagentOwnerLink(link) && receipt && (receipt.jobId !== link.jobId || receipt.storeRoot !== link.storeRoot)) {
        if (!receipt.acknowledged) invalid();
        receipt = undefined;
      }
      const owner = isSubagentOwnerLink(link) ? link : receipt;
      if (!owner || !incarnation || !isSubagentUuid(owner.jobId) || typeof owner.storeRoot !== "string") invalid();
      debt.owner = {
        identity: { storeRoot: owner.storeRoot, jobId: owner.jobId, conversationId, instanceId: row.id, instanceIncarnation: incarnation, turnToken: owner.jobId },
        sequence: receipt ? Number(receipt.sequence) : 0,
        phase: !receipt ? "pending" : receipt.acknowledged ? "acknowledge" : receipt.finalized ? "finalize" : "confirm",
      };
    }
    return result;
  });
  return validateRetirement({ conversationId, instances }, conversationId);
}

export function validateRetirement(value: unknown, conversationId: string): Retirement {
  if (!exact(value, ["conversationId", "instances"]) || value.conversationId !== conversationId || !Array.isArray(value.instances)) invalid();
  const ids = new Set<string>(), jobs = new Set<string>();
  for (const instance of value.instances) {
    if (!exact(instance, ["id", "debt"]) || typeof instance.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(instance.id) || ids.has(instance.id)) invalid();
    ids.add(instance.id);
    const d = instance.debt;
    if (d === undefined) continue;
    if (!exact(d, ["incarnation", "sessions", "foreground", "owner"]) || d.incarnation !== undefined && !isSubagentUuid(d.incarnation)
      || d.foreground !== undefined && d.foreground !== true || !Array.isArray(d.sessions) || !d.sessions.length || d.sessions.length > 5) invalid();
    for (const s of d.sessions) {
      if (!exact(s, ["generation", "harness"]) || !harness(s.harness)
        || (s.generation === undefined ? d.sessions.length !== 1 : !isSubagentUuid(s.generation) || !d.incarnation)) invalid();
    }
    const owner = d.owner;
    if (owner === undefined) continue;
    if (!exact(owner, ["identity", "phase", "sequence"]) || !Number.isSafeInteger(owner.sequence) || Number(owner.sequence) < 0
      || (owner.sequence === 0) !== (owner.phase === "pending") || typeof owner.phase !== "string"
      || !["pending", "intent", "confirm", "finalize", "acknowledge"].includes(owner.phase)) invalid();
    const id = owner.identity;
    if (!exact(id, ["jobId", "storeRoot", "instanceId", "conversationId", "instanceIncarnation", "turnToken"])
      || !isSubagentOwnerLink({ storeRoot: id.storeRoot, jobId: id.jobId }) || !isSubagentUuid(id.jobId) || id.jobId !== id.turnToken
      || id.conversationId !== conversationId || id.instanceId !== instance.id || !d.incarnation || id.instanceIncarnation !== d.incarnation || jobs.has(id.jobId)) invalid();
    jobs.add(id.jobId);
  }
  return value as unknown as Retirement;
}

export type ResolveOwner = (identity: SubagentOwnerIdentity) => Promise<SubagentOwnerResolution>;
export async function publishRetired(instance: RetiredInstance, phase: Exclude<Release["phase"], "pending">,
  publication: SubagentRegistryPublication, resolveOwner?: ResolveOwner): Promise<void> {
  const owner = instance.debt?.owner;
  const { identity, sequence } = publication;
  if (!owner || !sameSubagentOwner(owner.identity, identity) || !Number.isSafeInteger(sequence) || sequence < owner.sequence || sequence < 1) invalid();
  const order = ["pending", "intent", "confirm", "finalize", "acknowledge"];
  if (sequence === owner.sequence && order.indexOf(owner.phase) >= order.indexOf(phase)) return;
  if (phase === "intent") {
    if (owner.phase === "acknowledge" || owner.phase === "finalize") invalid();
    owner.sequence = sequence;
  } else {
    if (owner.sequence !== sequence || order.indexOf(owner.phase) + 1 !== order.indexOf(phase)) invalid();
    if (phase !== "confirm") {
      const proof = await resolveOwner?.(identity);
      if (!publication.released || (proof?.state !== "released" && proof?.state !== "not_admitted")
        || proof.sequence !== sequence || !sameSubagentOwner(proof.identity, identity) || !!proof.neverStarted !== !!publication.neverStarted
        || phase === "acknowledge" && !proof.receiptRecorded) invalid();
    }
  }
  owner.phase = phase;
}

export async function archiveLegacy(directory: string, contents: string, limit: number): Promise<void> {
  // Reject lossy UTF-8 decode rather than claiming an exact archive.
  if (contents.includes("\ufffd")) invalid();
  const archive = resolve(directory, "instances.v1.archive.json");
  try {
    const handle = await open(archive, "wx", 0o600);
    try { await handle.writeFile(contents); await handle.sync(); } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || await readBoundedOwnerOnlyFile(archive, limit, "Legacy archive") !== contents) invalid();
  }
  await syncDirectory(directory);
}

/** Only discover conversation keys here. Reread, validate and commit under that registry's lock. */
export async function sweepLegacy(root: string, limit: number,
  visit: (conversationId: string, status: "legacy" | "pending" | "closed") => Promise<unknown>): Promise<void> {
  const directory = await opendir(root).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") invalid(); });
  if (!directory) return;
  for await (const entry of directory) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/u.test(entry.name)) continue;
    const file = resolve(root, entry.name, "instances.json");
    const text = await readBoundedOwnerOnlyFile(file, limit, "Subagent registry").catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") invalid(); });
    if (text === undefined) continue;
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { invalid(); }
    const first = Array.isArray(raw) ? raw[0] : object(raw) ? raw.retiring : undefined;
    if (first === undefined) continue;
    if (!object(first) || typeof first.conversationId !== "string" || digest(first.conversationId) !== entry.name) invalid();
    const status = Array.isArray(raw) ? "legacy"
      : validateRetirement(first, first.conversationId).instances.some((row) => row.debt) ? "pending" : "closed";
    await visit(first.conversationId, status);
  }
}
