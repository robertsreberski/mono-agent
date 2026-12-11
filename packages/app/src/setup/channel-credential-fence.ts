import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { lstat, mkdir, realpath, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { SETTINGS_V2_CREDENTIAL_CHANNELS, isSettingsV2Listener, type SettingsV2CredentialChannel } from "@mono-agent/channel-operator";
import { shellQuote } from "../service/web/presentation.js";
import { withSettingsJsonLock } from "@mono-agent/contracts";
import { readBoundedOwnerOnlyFile, syncDirectory, writeJsonAtomic } from "../durable-state/private-files.js";

export const CREDENTIAL_RESTART_REFUSAL = "Restart isn’t offered while token setup is unfinished. Check Capabilities or use the owner terminal.";
const root = (path: string) => join(dirname(resolve(path)), ".mono-agent", "credential-setup");
export const credentialFencePath = (configPath: string) => join(root(configPath), `${createHash("sha256").update(resolve(configPath)).digest("hex")}.pending.json`);
const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

/** Fail closed even when the file is unreadable or is not a regular file. */
export function hasCredentialFence(configPath: string): boolean {
  try { lstatSync(credentialFencePath(configPath)); return true; } catch (error) { return !absent(error); }
}

export interface Fence {
  readonly version: 1;
  readonly id: string;
  readonly card: SettingsV2CredentialChannel;
  readonly configPath: string;
  readonly dotenvPath: string;
  readonly dotenvParent: string;
  readonly phase: "publishing" | "verified";
}
async function attestDirectory(path: string, privateDirectory = false) {
  const entry = await lstat(path, { bigint: true });
  const forbidden = privateDirectory ? 0o077n : 0o022n;
  if (!entry.isDirectory() || (entry.mode & forbidden) !== 0n || await realpath(path) !== path
    || process.getuid !== undefined && entry.uid !== BigInt(process.getuid())) throw new Error("Credential setup directory is not trusted.");
  return `${entry.dev}:${entry.ino}`;
}
async function prepareRoot(configPath: string) {
  const dir = root(configPath);
  await attestDirectory(dirname(resolve(configPath)));
  for (const path of [dirname(dir), dir]) {
    try { await mkdir(path, { mode: 0o700 }); await syncDirectory(dirname(path)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    await attestDirectory(path, path === dir);
  }
  return dir;
}
export async function readCredentialFence(configPath: string): Promise<Fence | undefined> {
  if (!hasCredentialFence(configPath)) return undefined;
  await attestDirectory(root(configPath), true);
  const path = credentialFencePath(configPath);
  const value = JSON.parse(await readBoundedOwnerOnlyFile(path, 8192, "Credential setup fence")) as Partial<Fence>;
  if (value.version !== 1 || typeof value.id !== "string" || !/^[a-f0-9-]{36}$/u.test(value.id)
    || !SETTINGS_V2_CREDENTIAL_CHANNELS.some((card) => card === value.card) || value.configPath !== resolve(configPath)
    || typeof value.dotenvPath !== "string" || resolve(value.dotenvPath) !== value.dotenvPath
    || value.phase !== "publishing" && value.phase !== "verified"
    || typeof value.dotenvParent !== "string" || value.dotenvParent !== await attestDirectory(dirname(value.dotenvPath))) throw new Error("Credential setup fence cannot be verified.");
  return value as Fence;
}

/** Only a verified listener-local marker may let the rest of the agent start. */
export async function credentialFenceBlocksAgentStart(configPath: string): Promise<boolean> {
  try {
    const fence = await readCredentialFence(configPath);
    return fence !== undefined && !isSettingsV2Listener(fence.card);
  } catch { return true; }
}

/** A held managed start may only create a worker, never replace one. */
export async function credentialFenceBlocksManagedStart(configPath: string, command: "start" | "restart", isCold: () => Promise<boolean>): Promise<boolean> {
  if (!hasCredentialFence(configPath)) return false;
  if (command === "restart" || await credentialFenceBlocksAgentStart(configPath)) return true;
  return !await isCold().catch(() => false);
}

/** This separate lease is held across dotenv + config writes. Config writers
 * can take their own lock under it without re-entering the same lock. */
export async function withCredentialPublication<T>(configPath: string, operation: () => Promise<T>): Promise<T> {
  await prepareRoot(configPath);
  return await withSettingsJsonLock(`${credentialFencePath(configPath)}.transaction`, operation);
}

export async function beginCredentialPublication(configPath: string, dotenvPath: string, card: SettingsV2CredentialChannel, canWrite?: () => boolean): Promise<Fence> {
  if (hasCredentialFence(configPath) || canWrite?.() === false) throw new Error("Credential setup is already in progress.");
  const value: Fence = { version: 1, id: randomUUID(), card, configPath: resolve(configPath), dotenvPath,
    dotenvParent: await attestDirectory(dirname(dotenvPath)), phase: "publishing" };
  // Recheck synchronously at admission. Restart verifies the final on-disk
  // marker at acceptance; a restart admitted during the write wins and no
  // credentials may be merged after it has committed.
  if (canWrite?.() === false) throw new Error("A restart already owns the worker.");
  await writeJsonAtomic(credentialFencePath(configPath), value, true, 8192);
  if (canWrite?.() === false) {
    // This transaction still owns the lease and has not attempted the merge.
    await clearCredentialPublication(value);
    throw new Error("A restart already owns the worker.");
  }
  return value;
}

export async function verifyCredentialPublication(fence: Fence): Promise<void> {
  if ((await readCredentialFence(fence.configPath))?.id !== fence.id) throw new Error("Credential setup changed.");
  await writeJsonAtomic(credentialFencePath(fence.configPath), { ...fence, phase: "verified" }, true, 8192);
}

export async function clearCredentialPublication(fence: Fence, assertCurrent?: () => void): Promise<void> {
  if ((await readCredentialFence(fence.configPath))?.id !== fence.id) throw new Error("Credential setup changed.");
  assertCurrent?.();
  await unlink(credentialFencePath(fence.configPath));
  await syncDirectory(root(fence.configPath));
}

export async function credentialPendingByChannel(configPath: string) {
  try {
    const fence = await readCredentialFence(configPath);
    if (fence !== undefined) return (channel: SettingsV2CredentialChannel) => channel !== fence.card ? undefined
      : fence.phase === "verified" ? "setup-unfinished" as const : "save-not-confirmed" as const;
    return undefined;
  } catch { return () => "credential-fence-unreadable" as const; }
}

export const credentialReconcileCommand = (configPath: string, card: SettingsV2CredentialChannel) =>
  `mono-agent reconcile-credentials --config ${shellQuote(configPath)} --card ${card}`;

export function credentialFenceRepairInstructions(configPath: string): string {
  return `Token setup fence: ${credentialFencePath(configPath)}\nStop the agent and any credential writes. In the owner terminal, verify the selected dotenv has the intended tokens, then disable the channel in the source that owns activation if you cannot verify them. Back up the unreadable fence and remove only that file. Do not remove any token or configuration file. Validate the folder before starting again.`;
}

export async function credentialStartupRefusal(configPath: string, command?: "start" | "restart"): Promise<string> {
  const fence = await readCredentialFence(configPath).catch(() => undefined);
  if (fence === undefined) return `Token setup could not be verified. ${credentialFenceRepairInstructions(configPath)}`;
  const listener = isSettingsV2Listener(fence.card);
  const reconcile = `In the owner terminal (from the agent's start directory), run: ${credentialReconcileCommand(configPath, fence.card)}`;
  if (listener && command === "start") {
    return `Bearer setup is unfinished. Managed start is held if the service is running, loaded even without a running worker, or its state cannot be confirmed. ${reconcile}\nReconcile the bearer, or run mono-agent stop first to unload the service before trying a cold start.`;
  }
  return `${listener ? "Bearer" : "Token"} setup is unfinished. ${reconcile}`;
}
