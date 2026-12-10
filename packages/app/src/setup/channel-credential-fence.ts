import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { lstat, mkdir, realpath, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { SettingsV2Channel } from "@mono-agent/channel-operator";
import { withSettingsJsonLock } from "@mono-agent/contracts";
import { readBoundedOwnerOnlyFile, syncDirectory, writeJsonAtomic } from "../durable-state/private-files.js";

export const CREDENTIAL_RESTART_REFUSAL = "Restart isn’t offered while token setup is unfinished. Review setup under Telegram or Slack first.";
const root = (path: string) => join(dirname(resolve(path)), ".mono-agent", "credential-setup");
const file = (configPath: string) => join(root(configPath), `${createHash("sha256").update(resolve(configPath)).digest("hex")}.pending.json`);
const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

/** Fail closed even when the file is unreadable or is not a regular file. */
export function hasCredentialFence(configPath: string): boolean {
  try { lstatSync(file(configPath)); return true; } catch (error) { return !absent(error); }
}

export interface Fence {
  readonly version: 1;
  readonly id: string;
  readonly card: SettingsV2Channel;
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
  const path = file(configPath);
  const value = JSON.parse(await readBoundedOwnerOnlyFile(path, 8192, "Credential setup fence")) as Partial<Fence>;
  if (value.version !== 1 || typeof value.id !== "string" || !/^[a-f0-9-]{36}$/u.test(value.id)
    || value.card !== "telegram" && value.card !== "slack" || value.configPath !== resolve(configPath)
    || typeof value.dotenvPath !== "string" || resolve(value.dotenvPath) !== value.dotenvPath
    || value.phase !== "publishing" && value.phase !== "verified"
    || typeof value.dotenvParent !== "string" || value.dotenvParent !== await attestDirectory(dirname(value.dotenvPath))) throw new Error("Credential setup fence cannot be verified.");
  return value as Fence;
}

/** This separate lease is held across dotenv + config writes. Config writers
 * can take their own lock under it without re-entering the same lock. */
export async function withCredentialPublication<T>(configPath: string, operation: () => Promise<T>): Promise<T> {
  await prepareRoot(configPath);
  return await withSettingsJsonLock(`${file(configPath)}.transaction`, operation);
}

export async function beginCredentialPublication(configPath: string, dotenvPath: string, card: SettingsV2Channel, canWrite?: () => boolean): Promise<Fence> {
  if (hasCredentialFence(configPath) || canWrite?.() === false) throw new Error("Credential setup is already in progress.");
  const value: Fence = { version: 1, id: randomUUID(), card, configPath: resolve(configPath), dotenvPath,
    dotenvParent: await attestDirectory(dirname(dotenvPath)), phase: "publishing" };
  // Recheck synchronously at admission. Restart verifies the final on-disk
  // marker at acceptance; a restart admitted during the write wins and no
  // credentials may be merged after it has committed.
  if (canWrite?.() === false) throw new Error("A restart already owns the worker.");
  await writeJsonAtomic(file(configPath), value, true, 8192);
  if (canWrite?.() === false) throw new Error("A restart already owns the worker.");
  return value;
}

export async function verifyCredentialPublication(fence: Fence): Promise<void> {
  if ((await readCredentialFence(fence.configPath))?.id !== fence.id) throw new Error("Credential setup changed.");
  await writeJsonAtomic(file(fence.configPath), { ...fence, phase: "verified" }, true, 8192);
}

export async function clearCredentialPublication(fence: Fence): Promise<void> {
  if ((await readCredentialFence(fence.configPath))?.id !== fence.id) throw new Error("Credential setup changed.");
  await unlink(file(fence.configPath));
  await syncDirectory(root(fence.configPath));
}

export async function credentialPendingByChannel(configPath: string) {
  try {
    const fence = await readCredentialFence(configPath);
    if (fence !== undefined) return (channel: SettingsV2Channel) => channel !== fence.card ? undefined
      : fence.phase === "verified" ? "setup-unfinished" as const : "save-not-confirmed" as const;
    return undefined;
  } catch { return () => "save-not-confirmed" as const; }
}
