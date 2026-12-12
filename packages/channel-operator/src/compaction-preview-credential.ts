import { createHmac } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute, join } from "node:path";
import { isCompactionOperationId, isLoopbackHost, normalizeHostForBind } from "@mono-agent/contracts";

const PRIVATE_DIRECTORY = ".compaction-preview";
const MAX_BYTES = 4096;

export interface CompactionPreviewCredentialScope {
  readonly sourceId: string;
  readonly pid: number;
  readonly startedAt: string;
  /** The ordinary operator URL published for this source. */
  readonly baseUrl: string;
  /** Random public incarnation, generated independently of the bearer. */
  readonly instance: string;
}

export interface DiscoveredCompactionPreviewCredential {
  readonly instance: string;
  /** Actual bound loopback literal, not a trace-metadata-provided location. */
  readonly endpoint: string;
  readonly bearer: string;
  readonly receiptKey: string;
  isCurrent(): Promise<boolean>;
}

interface DirectoryIdentity {
  readonly registry: string;
  readonly path: string;
  readonly registryStat: Stats;
  readonly directoryStat: Stats;
  readonly uid: number;
}

export function compactionPreviewCredentialDirectory(registry: string): string {
  return join(registry, PRIVATE_DIRECTORY);
}

/** A localhost listener accepting a request bearer cannot forge a receipt. */
export function compactionPreviewCredentialKeys(secret: string): { bearer: string; receiptKey: string } {
  const derive = (scope: string) => createHmac("sha256", Buffer.from(secret, "base64url"))
    .update(`mono-agent.compaction-preview.v1:${scope}`).digest("base64url");
  return { bearer: derive("request"), receiptKey: derive("receipt") };
}

export const COMPACTION_PREVIEW_CHALLENGE_HEADER = "x-mono-compaction-preview-challenge";
export const COMPACTION_PREVIEW_RECEIPT_HEADER = "x-mono-compaction-preview-receipt";

export function compactionPreviewReceipt(key: string, instance: string, challenge: string, conversationId: string, operationId: string, body: string): string {
  return createHmac("sha256", Buffer.from(key, "base64url"))
    .update(JSON.stringify([instance, challenge, conversationId, operationId])).update("\n").update(body).digest("base64url");
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function safeDirectory(stat: Stats, uid: number, publicRead = false): boolean {
  return stat.isDirectory() && stat.uid === uid && (stat.mode & (publicRead ? 0o022 : 0o077)) === 0;
}

async function directory(registry: string, create: boolean): Promise<DirectoryIdentity | undefined> {
  const uid = process.getuid?.();
  // Without POSIX ownership and no-follow we cannot prove this rendezvous.
  if (uid === undefined || !constants.O_NOFOLLOW || !isAbsolute(registry)) return;
  const registryStat = await lstat(registry);
  if (!safeDirectory(registryStat, uid, true)) return;
  const path = compactionPreviewCredentialDirectory(registry);
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const directoryStat = await lstat(path);
  if (!safeDirectory(directoryStat, uid)) return;
  return { registry, path, registryStat, directoryStat, uid };
}

async function directoryCurrent(dir: DirectoryIdentity): Promise<boolean> {
  const after = await directory(dir.registry, false);
  return after !== undefined && sameFile(after.registryStat, dir.registryStat) && sameFile(after.directoryStat, dir.directoryStat);
}

function safeFile(stat: Stats, uid: number): boolean {
  return stat.isFile() && stat.uid === uid && stat.nlink === 1 && (stat.mode & 0o077) === 0;
}

function operatorUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || value !== value.trim() || value.includes("\\") || Buffer.byteLength(value) > 1024) return;
  try {
    const url = new URL(value);
    if (url.protocol === "http:" && isLoopbackHost(url.hostname) && !url.search && !url.hash && !url.username && !url.password
      && value === `${url.origin}${url.pathname.replace(/\/+$/u, "")}`) return url;
  } catch { /* Invalid/unsupported address. */ }
}

function validScope(scope: CompactionPreviewCredentialScope): boolean {
  return /^[A-Za-z0-9._-]{1,128}$/u.test(scope.sourceId) && !scope.sourceId.includes("..") && isCompactionOperationId(scope.instance)
    && Number.isSafeInteger(scope.pid) && scope.pid > 0 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(scope.startedAt)
    && operatorUrl(scope.baseUrl) !== undefined;
}

function matchesBoundEndpoint(baseUrl: string, endpoint: unknown): endpoint is string {
  const advertised = operatorUrl(baseUrl), bound = operatorUrl(endpoint);
  if (!advertised || !bound || isIP(normalizeHostForBind(bound.hostname)) === 0) return false;
  return advertised.port === bound.port && advertised.pathname === bound.pathname
    && (advertised.hostname === bound.hostname || advertised.hostname === "localhost");
}

function validBearer(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value) && Buffer.from(value, "base64url").toString("base64url") === value;
}

/** A lease is incarnation-named and exclusively created; no shared pointer is replaced or unlinked. */
export async function publishCompactionPreviewCredential(
  registryDir: string, scope: CompactionPreviewCredentialScope, endpoint: string, secret: string,
): Promise<(() => Promise<void>) | undefined> {
  if (!validScope(scope) || !matchesBoundEndpoint(scope.baseUrl, endpoint) || !validBearer(secret)) return;
  let release: (() => Promise<void>) | undefined;
  try {
    const dir = await directory(registryDir, true);
    if (!dir) return;
    const path = join(dir.path, `${scope.instance}.json`);
    // wx preserves an existing incarnation's ownership; don't delete it on failure.
    const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let owned: Stats;
    try { owned = await handle.stat(); }
    catch { await handle.close().catch(() => undefined); return; }
    let published: Stats | undefined;
    let released: Promise<void> | undefined;
    release = () => released ??= (async () => {
      try {
        if (await directoryCurrent(dir)) {
          const named = await lstat(path);
          if (sameFile(owned, named) && (published === undefined
            || (named.size === published.size && named.mtimeMs === published.mtimeMs))) await unlink(path);
        }
      } catch { /* A missing/replaced/unsafe name is not ours to unlink. */ }
      finally { await handle.close().catch(() => undefined); }
    })();
    if (!safeFile(owned, dir.uid) || !await directoryCurrent(dir)) { await release(); return; }
    // Advisory rendezvous; no fsync. A crash remnant cannot prove a future listener.
    await handle.writeFile(JSON.stringify({ version: 1, ...scope, endpoint, secret }), "utf8");
    published = await handle.stat();
    if (!await directoryCurrent(dir) || !sameFile(owned, await lstat(path))) { await release(); return; }
    return release;
  } catch {
    await release?.();
    return;
  }
}

/** Read only a fixed incarnation entry under a trusted discovery registry, never a path from a manifest. */
export async function readCompactionPreviewCredential(
  registryDir: string, scope: CompactionPreviewCredentialScope,
): Promise<DiscoveredCompactionPreviewCredential | undefined> {
  if (!validScope(scope)) return;
  try {
    const dir = await directory(registryDir, false);
    if (!dir) return;
    const path = join(dir.path, `${scope.instance}.json`);
    const before = await lstat(path);
    if (!safeFile(before, dir.uid) || before.size <= 0 || before.size > MAX_BYTES) return;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      const opened = await handle.stat();
      if (!safeFile(opened, dir.uid) || !sameFile(opened, before) || opened.size !== before.size) return;
      bytes = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) return;
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (!safeFile(after, dir.uid) || !sameFile(after, before) || after.size !== before.size
        || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return;
    } finally { await handle.close(); }
    const named = await lstat(path);
    if (!await directoryCurrent(dir) || !sameFile(named, before) || !safeFile(named, dir.uid)
      || named.size !== before.size || named.mtimeMs !== before.mtimeMs || named.ctimeMs !== before.ctimeMs) return;
    const decoded = bytes.toString("utf8");
    if (!Buffer.from(decoded, "utf8").equals(bytes)) return;
    const body = JSON.parse(decoded) as Record<string, unknown> | null;
    if (!body || Object.keys(body).length !== 8 || body.version !== 1 || body.sourceId !== scope.sourceId || body.pid !== scope.pid
      || body.startedAt !== scope.startedAt || body.baseUrl !== scope.baseUrl || body.instance !== scope.instance
      || !matchesBoundEndpoint(scope.baseUrl, body.endpoint) || !validBearer(body.secret)) return;
    return { instance: scope.instance, endpoint: body.endpoint, ...compactionPreviewCredentialKeys(body.secret),
      async isCurrent() {
        try {
          const current = await lstat(path);
          return await directoryCurrent(dir) && safeFile(current, dir.uid) && sameFile(current, before)
            && current.size === before.size && current.ctimeMs === before.ctimeMs && current.mtimeMs === before.mtimeMs;
        } catch { return false; }
      },
    };
  } catch { return; }
}
