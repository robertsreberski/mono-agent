import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { cleanupPersistedSandboxArtifacts } from "../service/sandbox/sandbox-settings-cleanup.js";

it("never follows a validly named sandbox directory symlink during persisted cleanup", async () => {
  const target = await mkdtemp(join(tmpdir(), "process-cleanup-target-"));
  const alias = join(tmpdir(), `mono-agent-srt-settings-${randomUUID()}`);
  const protectedPath = join(target, "settings.json");
  await chmod(target, 0o700);
  await writeFile(protectedPath, "protected\n", { mode: 0o600 });
  await symlink(target, alias);

  try {
    await expect(cleanupPersistedSandboxArtifacts(join(alias, "settings.json"))).resolves.toBe(false);
    await expect(readFile(protectedPath, "utf8")).resolves.toBe("protected\n");
  } finally {
    await rm(alias, { force: true });
    await rm(target, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "darwin")("unlinks only the stale socket of the exact recorded directory", async () => {
  const path = await mkdtemp("/private/tmp/mono-srt-");
  const source = join(path, "original.sock");
  const stale = join(path, "srt-mux-123-0.sock");
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(source, resolve));
    await rename(source, stale);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(lstat(stale).then((info) => info.isSocket())).resolves.toBe(true);
    const unrelated = join(path, "keep.txt");
    await writeFile(unrelated, "keep");
    await expect(cleanupPersistedSandboxArtifacts(null, path)).resolves.toBe(false);
    await expect(readFile(unrelated, "utf8")).resolves.toBe("keep");
    await rm(unrelated);
    await expect(cleanupPersistedSandboxArtifacts(null, path)).resolves.toBe(true);
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(path, { recursive: true, force: true });
  }
});
