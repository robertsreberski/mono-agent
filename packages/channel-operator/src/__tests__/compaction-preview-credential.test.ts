import { chmod, link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  compactionPreviewCredentialDirectory, compactionPreviewCredentialKeys, publishCompactionPreviewCredential,
  readCompactionPreviewCredential,
} from "../compaction-preview-credential.js";

const scope = { sourceId: "fixture-agent", pid: 7, startedAt: "2030-01-02T03:04:05.000Z",
  baseUrl: "http://localhost:45678/gui", instance: "abcdef01-2345-4678-89ab-cdef01234567" };
const endpoint = "http://127.0.0.1:45678/gui";
const secret = Buffer.alloc(32, 7).toString("base64url");
const posix = it.skipIf(process.getuid === undefined);

posix("binds one bounded private credential to the source, process, actual endpoint and incarnation", async () => {
  const root = await mkdtemp(join(tmpdir(), "fixture-credential-"));
  const release = await publishCompactionPreviewCredential(root, scope, endpoint, secret);
  try {
    const proof = await readCompactionPreviewCredential(root, scope);
    expect(proof?.endpoint).toBe(endpoint);
    expect(proof?.instance).toBe(scope.instance);
    expect(proof?.bearer === compactionPreviewCredentialKeys(secret).bearer).toBe(true);
    expect(proof?.receiptKey === proof?.bearer).toBe(false);
    expect(await proof?.isCurrent()).toBe(true);
    for (const changed of [{ sourceId: "different-agent" }, { pid: 8 }, { startedAt: "2030-01-02T03:04:06.000Z" },
      { baseUrl: "http://localhost:45679/gui" }, { instance: "abcdef02-2345-4678-89ab-cdef01234567" }]) {
      expect(await readCompactionPreviewCredential(root, { ...scope, ...changed })).toBeUndefined();
    }
    for (const wrongEndpoint of ["http://127.0.0.1:45679/gui", "http://localhost:45678/gui", "http://192.0.2.1:45678/gui", "http://127.0.0.1:45678/elsewhere"]) {
      expect(await publishCompactionPreviewCredential(root, scope, wrongEndpoint, secret)).toBeUndefined();
    }
    expect(await publishCompactionPreviewCredential(root, scope, endpoint, secret)).toBeUndefined();
    await release?.();
    expect(await proof?.isCurrent()).toBe(false);
    expect(await readdir(compactionPreviewCredentialDirectory(root))).toEqual([]);
  } finally { await release?.(); await rm(root, { recursive: true, force: true }); }
});

posix("refuses unsafe names and preserves a replacement during old lease cleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "fixture-credential-"));
  const dir = compactionPreviewCredentialDirectory(root), path = join(dir, `${scope.instance}.json`), aside = join(root, "fixture-aside");
  let release: (() => Promise<void>) | undefined;
  try {
    await mkdir(aside, { mode: 0o700 });
    await symlink(aside, dir);
    expect(await publishCompactionPreviewCredential(root, scope, endpoint, secret)).toBeUndefined();
    await rm(dir);
    release = await publishCompactionPreviewCredential(root, scope, endpoint, secret);
    const proof = await readCompactionPreviewCredential(root, scope);
    expect(await proof?.isCurrent()).toBe(true);
    await link(path, join(aside, "link"));
    expect(await readCompactionPreviewCredential(root, scope)).toBeUndefined();
    expect(await proof?.isCurrent()).toBe(false);
    await rm(join(aside, "link"));
    await chmod(path, 0o644);
    expect(await readCompactionPreviewCredential(root, scope)).toBeUndefined();
    await rename(path, join(aside, "original"));
    await symlink(join(aside, "original"), path);
    expect(await readCompactionPreviewCredential(root, scope)).toBeUndefined();
    await rm(path);
    await writeFile(path, "replacement".repeat(500), { mode: 0o600 });
    expect(await readCompactionPreviewCredential(root, scope)).toBeUndefined();
    await release?.();
    expect((await readFile(path, "utf8")).startsWith("replacement")).toBe(true);
  } finally { await release?.(); await rm(root, { recursive: true, force: true }); }
});
