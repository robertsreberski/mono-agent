import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

import { readBoundedOwnerOnlyFile, writeJsonAtomic } from "../../durable-state/private-files.js";
import { readApplyJournal } from "./apply-journal.js";
import { readServiceRecord } from "../web/record.js";
import { managedWebPaths } from "../web/web-maintenance-paths.js";
import { createGitRunner, gitChildEnvironment, resolveGitExecutable } from "./git.js";
import type { GitRunner } from "./git.js";
import { assessServiceControlEvidence, createLaunchctlPrinter } from "./inventory.js";
import type { ServiceControlEvidence, UpdateInventoryDeps, WebRecordRead } from "./inventory.js";
import { MANAGED_CLONE_COMMAND, MANAGED_CLONE_LIFECYCLE_REFUSAL, managedCloneBinding, managedCloneLayoutRefusal, managedClonePaths } from "./managed-clone.js";
import { ensurePrivateUpdatesDirectory, isErrno, readUpdatePolicy, updatePaths, verifyUpdateStateChain, withUpdateLock } from "./policy.js";

/**
 * Keeps another mono-agent CLI (typically the npm one on PATH) from silently
 * taking back services the managed clone controls. It is a strict no-op
 * (one policy read, no git or launchd) unless the update policy enrolls the
 * managed clone at its fixed path, or the policy is invalid while the fixed
 * clone checkout exists (then every caller is refused after one lstat, with
 * no git or launchd, until the policy is repaired). Under a clone policy:
 *
 * - the clone's own CLI is exempt only when the fixed CLI resolves to itself
 *   through a verified private layout;
 * - any other caller is refused on a label whose definitions point to the
 *   clone (proven, or recorded but not verifiable), on a label the clone
 *   stopped and retained, and whenever the evidence cannot be read or the
 *   loaded definitions contradict the ones on disk;
 * - a label proven controlled by another install, or with no definitions
 *   at all and no retained entry, is left alone;
 * - the clone's own stop reserves a label only when the evidence identifies
 *   the clone, and refuses (reserving nothing) when it is ambiguous.
 *
 * While a move from the npm installation to the managed clone is unresolved
 * (npm policy, unfinished move journal), every caller but the clone's CLI is
 * refused on the move's transferred and in-flight members: a member it
 * brought up on the clone, is restarting, or has stop evidence. The npm
 * policy does not protect them yet, and the commit never revisits them. The
 * clone's own stop of such a member is refused too until the commit (nothing
 * could retain it). When no unresolved move protects the label, the policy is
 * read again: a commit binds it before the journal ends. This costs an npm
 * host one journal read (and one more policy read); other hosts read nothing
 * more.
 *
 * Read-only commands and foreground runs never come here.
 */

export type ManagedCloneLifecycleCommand = "start" | "restart" | "stop" | "reset" | "compact";

export type ManagedCloneLifecycleDecision =
  /** No managed-clone policy: nothing to guard (ordinary checkout and npm hosts). */
  | { readonly kind: "not-applicable" }
  /** Another CLI, and the label is not the clone's. */
  | { readonly kind: "allowed" }
  | { readonly kind: "refused"; readonly message: string }
  /**
   * The clone's own CLI: allowed. `retain` (stop only): the label points to
   * the clone, so it must be retained before its definitions are removed.
   */
  | { readonly kind: "clone-caller"; readonly cloneCli: string; readonly retain?: boolean };

export interface ManagedCloneGuardInput {
  readonly homeDir: string;
  /** The CLI running this lifecycle command (or the CLI a replacement records as controller). */
  readonly callerCli: string;
  readonly label: string;
  readonly command: ManagedCloneLifecycleCommand;
  readonly uid: number;
  /** Seams for tests; production resolves git, reads launchd and the owner-private files. */
  readonly git?: GitRunner;
  readonly ownership?: Partial<Pick<UpdateInventoryDeps, "launchctl" | "readPlist">> & {
    readonly webRecordRead?: () => Promise<WebRecordRead>;
  };
  /** Tests: read the update policy (default: the owner-private file). */
  readonly readPolicy?: typeof readUpdatePolicy;
}

/** Evidence could not be read: never a take-over, never a permanent block. */
export const MANAGED_CLONE_UNVERIFIABLE_REFUSAL = "Could not verify whether the managed clone controls this service; nothing was changed."
  + ` Retry, or use \`${MANAGED_CLONE_COMMAND}\` followed by the same command.`;

/** The clone's own stop with ambiguous evidence: no reservation from a guess. */
export const MANAGED_CLONE_STOP_UNVERIFIABLE_REFUSAL = "Could not verify which install controls this service; nothing was changed and nothing was reserved."
  + " Retry; if this persists, restart it with the CLI that should control it, then stop it.";

/**
 * The clone's own stop of a member of an unresolved move: refused until the
 * move commits. Before the commit nothing retains the label for the clone
 * (the npm policy does not), so a stop would remove the only definitions
 * that prove the clone controls it.
 */
export const MANAGED_CLONE_MOVE_STOP_REFUSAL = "This service is being moved to the managed clone and cannot be stopped until the move finishes; nothing was changed."
  + ` Run \`mono-agent update\` to finish the move, then stop it with \`${MANAGED_CLONE_COMMAND}\` followed by the same command.`;

/** Another CLI on a member of an unresolved move to the managed clone. */
export const MANAGED_CLONE_MOVE_REFUSAL = "This service is being moved to the managed clone; nothing was changed."
  + ` Run \`mono-agent update\` to finish the move, or use \`${MANAGED_CLONE_COMMAND}\` followed by the same command.`;

/** The enrolled clone's location fails its proof: nobody is exempt and nothing it may hold is released. */
export const MANAGED_CLONE_LAYOUT_REFUSAL = "The managed clone's location cannot be verified; nothing was changed."
  + " Restore ~/.mono-agent/updates/source/repo (see `update status`), or remove ~/.mono-agent/updates/policy.json to stop using the managed clone.";

const STOPPED_SCHEMA = "mono-agent.managed-clone-stopped.v1";
const MAX_STOPPED_BYTES = 64 * 1024;
const MAX_STOPPED_LABELS = 256;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/u;

export function managedCloneStoppedPath(homeDir: string): { readonly file: string; readonly lock: string } {
  const directory = updatePaths(homeDir).directory;
  return { file: join(directory, "managed-clone-stopped.json"), lock: join(directory, ".managed-clone-stopped.lock") };
}

/**
 * The canonical home and fixed clone CLI a valid managed-clone policy binds;
 * `invalid` when the policy cannot be read although the fixed clone checkout
 * exists (one lstat, no git or launchd); otherwise undefined (no guard).
 */
type GuardPolicy =
  | { readonly kind: "bound"; readonly home: string; readonly cliPath: string }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "npm" }
  | undefined;

async function managedClonePolicy(homeDir: string, readPolicy: typeof readUpdatePolicy = readUpdatePolicy): Promise<GuardPolicy> {
  const paths = updatePaths(homeDir);
  const read = await readPolicy(paths);
  if (read.kind === "valid" && read.policy.sourceKind === "npm-install") return { kind: "npm" };
  if (read.kind === "invalid") {
    let repo: string;
    try { repo = managedClonePaths(await realpath(homeDir)).repo; } catch { return undefined; }
    try {
      await lstat(repo);
    } catch (error) {
      if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return undefined;
    }
    return { kind: "invalid", message: invalidPolicyMessage(paths.policyPath, read.detail) };
  }
  const binding = await managedCloneBinding(homeDir, read);
  return binding === undefined ? undefined : { kind: "bound", home: binding.home, cliPath: binding.paths.cliPath };
}

function invalidPolicyMessage(policyPath: string, detail: string): string {
  return `The update policy (${policyPath}) is invalid (${detail}) and a managed clone exists, so whether it controls this service cannot be verified; nothing was changed.`
    + ` Repair the policy, or remove it and re-enroll the clone with \`${MANAGED_CLONE_COMMAND} update status --channel <stable|nightly>\`.`;
}

/** The fixed CLI is the clone only when its private layout is proven and it resolves to itself. */
async function verifiedCloneCli(home: string, cliPath: string, git: GitRunner | undefined): Promise<boolean> {
  if (await managedCloneLayoutRefusal(home, git) !== undefined) return false;
  try {
    return await realpath(cliPath) === cliPath;
  } catch {
    return false;
  }
}

async function defaultGit(homeDir: string): Promise<GitRunner | undefined> {
  const executable = await resolveGitExecutable();
  return executable === undefined ? undefined : createGitRunner(executable, gitChildEnvironment(process.env, homeDir));
}

async function defaultWebRecordRead(homeDir: string): Promise<WebRecordRead> {
  const read = await readServiceRecord(managedWebPaths(homeDir).recordPath);
  if (read.kind !== "valid") return { kind: read.kind };
  const record = read.record;
  return {
    kind: "valid",
    binding: {
      host: record.host,
      port: record.port,
      ...(record.theme === undefined ? {} : { theme: record.theme }),
      ...(record.name === undefined ? {} : { name: record.name }),
      ...(record.controllerCli === undefined ? {} : { controllerCli: record.controllerCli }),
      ...(record.runtimeCli === undefined ? {} : { runtimeCli: record.runtimeCli }),
      ...(record.runtimeNode === undefined ? {} : { runtimeNode: record.runtimeNode }),
    },
  };
}

export async function managedCloneLifecycleGuard(input: ManagedCloneGuardInput): Promise<ManagedCloneLifecycleDecision> {
  const policy = await managedClonePolicy(input.homeDir, input.readPolicy);
  if (policy?.kind !== "npm") return await decideUnder(input, policy);
  const moving = await unresolvedMoveDecision(input);
  if (moving.kind !== "not-applicable") return moving;
  // No unresolved move protects the label. A move commits by binding the
  // policy to the clone BEFORE its journal ends, so a journal read as ended
  // after an npm policy read may belong to a commit in between: the policy
  // is read again, and a changed one decides instead (5a's guard).
  const again = await managedClonePolicy(input.homeDir, input.readPolicy);
  return again?.kind === "npm" ? moving : await decideUnder(input, again);
}

async function decideUnder(input: ManagedCloneGuardInput, policy: Exclude<GuardPolicy, { readonly kind: "npm" }>): Promise<ManagedCloneLifecycleDecision> {
  if (policy === undefined) return { kind: "not-applicable" };
  if (policy.kind === "invalid") return { kind: "refused", message: policy.message };
  const git = input.git ?? await defaultGit(input.homeDir);
  const verified = await verifiedCloneCli(policy.home, policy.cliPath, git);
  // With an unverified layout nothing is followed through symlinks: the
  // fixed path is compared literally, never as a resolved checkout.
  const identity = async (path: string): Promise<string> => path;
  const assess = async (): Promise<{ readonly evidence: ServiceControlEvidence; readonly pointsToClone: boolean }> => {
    const evidence = await assessServiceControlEvidence(policy.cliPath, {
      homeDir: input.homeDir,
      uid: input.uid,
      launchctl: input.ownership?.launchctl ?? createLaunchctlPrinter(),
      webRecordRead: input.ownership?.webRecordRead ?? (async () => await defaultWebRecordRead(input.homeDir)),
      ...(input.ownership?.readPlist === undefined ? {} : { readPlist: input.ownership.readPlist }),
      ...(verified ? {} : { canonicalPath: identity }),
    }, input.label);
    const pointsToClone = evidence.kind === "owned"
      || (evidence.kind === "recorded-unverified" && await recordsClone(evidence.controllerCli, policy.cliPath, verified));
    return { evidence, pointsToClone };
  };
  if (verified && await canonicalOr(input.callerCli) === policy.cliPath) {
    // Only a stop removes the definitions that prove control, so only it needs
    // the evidence: it reserves exactly what the evidence identifies as the
    // clone's, and refuses (reserving nothing) when that cannot be told.
    if (input.command !== "stop") return { kind: "clone-caller", cloneCli: policy.cliPath };
    const { evidence, pointsToClone } = await assess();
    if (evidence.kind === "unverifiable") return { kind: "refused", message: MANAGED_CLONE_STOP_UNVERIFIABLE_REFUSAL };
    return { kind: "clone-caller", cloneCli: policy.cliPath, retain: pointsToClone };
  }
  const { evidence, pointsToClone } = await assess();
  const message = verified ? MANAGED_CLONE_LIFECYCLE_REFUSAL : MANAGED_CLONE_LAYOUT_REFUSAL;
  if (pointsToClone) return { kind: "refused", message };
  // Proven controlled by another install: a retained binding never claims it.
  if (evidence.kind === "managed-elsewhere") return { kind: "allowed" };
  if (evidence.kind === "unverifiable") return { kind: "refused", message: verified ? MANAGED_CLONE_UNVERIFIABLE_REFUSAL : message };
  return await retainedRefusal(input.homeDir, input.label, message) ?? { kind: "allowed" };
}

/**
 * Under an npm policy: refuse every caller but the clone's CLI on a member
 * an unresolved move transferred or is transferring. An unreadable journal
 * refuses only while the managed clone's reservation exists (a move may be
 * running); otherwise there is nothing to protect.
 */
async function unresolvedMoveDecision(input: ManagedCloneGuardInput): Promise<ManagedCloneLifecycleDecision> {
  const read = await readApplyJournal(updatePaths(input.homeDir));
  if (read.kind === "absent") return { kind: "not-applicable" };
  if (read.kind === "invalid") {
    let container: string;
    try { container = managedClonePaths(await realpath(input.homeDir)).container; } catch { return { kind: "not-applicable" }; }
    try {
      await lstat(container);
    } catch (error) {
      if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return { kind: "not-applicable" };
    }
    return { kind: "refused", message: MANAGED_CLONE_UNVERIFIABLE_REFUSAL };
  }
  const journal = read.journal;
  if (journal.handoff === undefined || journal.state === "terminal") return { kind: "not-applicable" };
  const member = journal.services.find((service) => service.label === input.label);
  const moving = member !== undefined && (member.state === "new" || member.state === "restarting" || member.stoppedDefinition !== undefined);
  if (!moving) return { kind: "not-applicable" };
  if (await canonicalOr(input.callerCli) !== journal.handoff.plan.clone.cliPath) return { kind: "refused", message: MANAGED_CLONE_MOVE_REFUSAL };
  return input.command === "stop" ? { kind: "refused", message: MANAGED_CLONE_MOVE_STOP_REFUSAL } : { kind: "allowed" };
}

async function recordsClone(controllerCli: string, cloneCli: string, verified: boolean): Promise<boolean> {
  if (controllerCli === cloneCli) return true;
  return verified && await canonicalOr(controllerCli) === cloneCli;
}

/** Unclaimed, absent or unverified-foreign: refused only while the clone retains the label (or the record cannot be read). */
async function retainedRefusal(homeDir: string, label: string, message: string): Promise<ManagedCloneLifecycleDecision | undefined> {
  const stopped = await readManagedCloneStopped(homeDir);
  if (stopped === "unreadable") return { kind: "refused", message: unreadableRecordMessage(homeDir) };
  return stopped.includes(label) ? { kind: "refused", message } : undefined;
}

async function canonicalOr(path: string): Promise<string> {
  try { return await realpath(path); } catch { return path; }
}

function unreadableRecordMessage(homeDir: string): string {
  return `The managed clone's stopped-service record (${managedCloneStoppedPath(homeDir).file}) is unreadable; nothing was changed.`
    + " Repair it, or remove it once every service the managed clone stopped has been started again with"
    + ` \`${MANAGED_CLONE_COMMAND}\`.`;
}

export class ManagedCloneRetentionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManagedCloneRetentionError";
  }
}

/**
 * Before the clone's own CLI removes the definitions that prove it controls
 * a label (stop), retain the label durably, under the caller's lifecycle
 * lock. Throws (and the caller must not stop) when it cannot be saved: an
 * unreadable record is never rebuilt from partial knowledge and a full
 * record never silently drops an entry.
 */
export async function retainManagedCloneStop(homeDir: string, label: string, decision: ManagedCloneLifecycleDecision): Promise<void> {
  if (decision.kind !== "clone-caller" || decision.retain !== true) return;
  if (!LABEL.test(label)) throw new ManagedCloneRetentionError("The service label cannot be retained for the managed clone.");
  await mutateStopped(homeDir, (labels) => {
    if (labels.includes(label)) return undefined;
    if (labels.length >= MAX_STOPPED_LABELS) {
      throw new ManagedCloneRetentionError(`The managed clone's stopped-service record is full (${String(MAX_STOPPED_LABELS)} services); nothing was changed. Start or remove stopped services with \`${MANAGED_CLONE_COMMAND}\` first.`);
    }
    return [...labels, label].sort();
  });
}

/**
 * After the clone's own CLI started or restarted a label, its definitions
 * prove control again, so a retained entry is dropped. Throws on an
 * unreadable record (the caller reports it; the entry stays retained).
 */
export async function releaseManagedCloneStop(homeDir: string, label: string, decision: ManagedCloneLifecycleDecision): Promise<void> {
  if (decision.kind !== "clone-caller") return;
  await mutateStopped(homeDir, (labels) => (labels.includes(label) ? labels.filter((entry) => entry !== label) : undefined));
}

async function mutateStopped(homeDir: string, change: (labels: readonly string[]) => readonly string[] | undefined): Promise<void> {
  const apply = async (): Promise<readonly string[] | undefined> => {
    const current = await readManagedCloneStopped(homeDir);
    if (current === "unreadable") throw new ManagedCloneRetentionError(unreadableRecordMessage(homeDir));
    return change(current);
  };
  // The common case (nothing to change) writes nothing and takes no lock.
  if (await apply() === undefined) return;
  await ensurePrivateUpdatesDirectory(updatePaths(homeDir));
  const { file, lock } = managedCloneStoppedPath(homeDir);
  await withUpdateLock(lock, "The managed clone's stopped-service record", async () => {
    const labels = await apply();
    if (labels === undefined) return;
    await writeJsonAtomic(file, { schema: STOPPED_SCHEMA, labels }, true, MAX_STOPPED_BYTES);
  });
}

/** Labels the clone stopped and retains; `unreadable` for anything but an absent or exact record. */
export async function readManagedCloneStopped(homeDir: string): Promise<readonly string[] | "unreadable"> {
  const paths = updatePaths(homeDir);
  let text: string;
  try {
    await verifyUpdateStateChain(paths);
    text = await readBoundedOwnerOnlyFile(managedCloneStoppedPath(homeDir).file, MAX_STOPPED_BYTES, "Managed clone stopped-service record");
  } catch (error) {
    return isErrno(error, "ENOENT") ? [] : "unreadable";
  }
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return "unreadable";
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length !== 2 || record.schema !== STOPPED_SCHEMA || !Array.isArray(record.labels)
      || record.labels.length > MAX_STOPPED_LABELS || new Set(record.labels).size !== record.labels.length
      || !record.labels.every((label: unknown) => typeof label === "string" && LABEL.test(label))) return "unreadable";
    return record.labels as string[];
  } catch {
    return "unreadable";
  }
}
