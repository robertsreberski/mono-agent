import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";

import { createSandboxPolicy, createSrtSandboxEngine } from "@mono-agent/turn/host/sandbox";
import { managedSrtInstallRoot } from "../sandbox/managed-identity.js";

const execFileAsync = promisify(execFile);

it.skipIf(process.platform !== "darwin" || !existsSync(managedSrtInstallRoot())).each(["none", "all"] as const)(
  "launches real managed SRT with deep host temp paths (network: %s)",
  { timeout: 120_000 },
  async (mode) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "srt-deep-temp-test-")));
    const deepTemp = join(base, "nested-".repeat(16));
    const workspace = join(base, "workspace");
    try {
      await mkdir(deepTemp);
      await mkdir(workspace);
      vi.stubEnv("TMPDIR", deepTemp); // inherited by the enforcement proofs
      const engine = createSrtSandboxEngine();
      const policy = createSandboxPolicy({ root: workspace, network: { mode } });
      const prepared = await engine.prepareCommand({
        command: process.execPath,
        cwd: workspace,
        // SRT must use TEMP when a caller removes TMPDIR, but its sandboxed
        // payload must still get SRT's usual configured temp location.
        env: { TMPDIR: undefined, TEMP: deepTemp, CLAUDE_CODE_TMPDIR: workspace },
        args: ["-e", [
          "const probeDir = process.env.SRT_TEST_SOCKET_TEMP;",
          "if (probeDir) {",
          "  try { require('node:fs').writeFileSync(probeDir + '/unexpected', 'no'); process.exit(41); }",
          "  catch (error) { if (!['EPERM', 'EACCES'].includes(error.code)) throw error; }",
          "}",
          "process.stdout.write(require('node:os').tmpdir());",
        ].join("\n")],
      }, policy);
      const socketTemp = prepared.env?.TMPDIR;
      try {
        const { stdout } = await execFileAsync(prepared.command, [...prepared.args], {
          cwd: prepared.cwd,
          env: { ...process.env, ...prepared.env, SRT_TEST_SOCKET_TEMP: socketTemp },
          timeout: 30_000,
        });
        expect(stdout).toBe(workspace);
        expect(process.env.TMPDIR).toBe(deepTemp);
        expect(socketTemp).toBeDefined();
        const info = await lstat(socketTemp!);
        expect(info.isDirectory()).toBe(true);
        expect(info.mode & 0o777).toBe(0o700);
        expect(info.uid).toBe(process.getuid?.());
        const settings = JSON.parse(await readFile(prepared.sandboxSettingsPath!, "utf8"));
        expect(settings.filesystem.allowWrite).toEqual([workspace]);
        expect(settings.filesystem.allowRead).not.toContain(socketTemp);
      } finally {
        await prepared.cleanup?.();
      }
      await expect(lstat(socketTemp!)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(prepared.sandboxSettingsPath!)).rejects.toMatchObject({ code: "ENOENT" });
      await prepared.cleanup?.();
      if (mode === "none") {
        await expect(engine.isAvailable()).resolves.toBe(true);
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(base, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "darwin" || !existsSync(managedSrtInstallRoot()))(
  "keeps the socket outside the effective SRT 0.0.64 write roots",
  async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "srt-glob-test-")));
    try {
      const engine = createSrtSandboxEngine();
      const command = { command: "/bin/echo", cwd, env: { TMPDIR: join(cwd, "x".repeat(110)) } };
      const primary = "/private/tmp/**";
      const alternate = "/private/var/tmp/**";
      const prepared = await engine.prepareCommand(command, createSandboxPolicy({ root: cwd, writableRoots: [cwd, primary] }));
      try {
        expect(prepared.env?.TMPDIR).toMatch(/^\/private\/var\/tmp\/mono-srt-/u);
        const settings = JSON.parse(await readFile(prepared.sandboxSettingsPath!, "utf8"));
        expect(settings.filesystem.allowWrite).toContain(primary);
      } finally {
        await prepared.cleanup?.();
      }
      await expect(engine.prepareCommand(command, createSandboxPolicy({ root: cwd, writableRoots: [cwd, primary, alternate] })))
        .rejects.toMatchObject({ code: "sandbox_unavailable", message: expect.stringMatching(/outside sandbox writable roots/u) });
      await expect(engine.prepareCommand(command, createSandboxPolicy({ root: cwd, writableRoots: [cwd, "/private/t?p/**"] })))
        .rejects.toMatchObject({ code: "sandbox_unavailable", message: expect.stringMatching(/glob in sandbox writable roots/u) });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
