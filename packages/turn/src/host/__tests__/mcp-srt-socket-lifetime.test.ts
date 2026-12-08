import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createSandboxPolicy, createSrtSandboxEngine } from "@mono-agent/turn/host/sandbox";
import { createToolContext } from "../../tools/shared/tool-context.js";
import { passthroughSandbox } from "../../agent/sandbox-seam.js";
import { closeConnectedMcpClient, connectMcpClient } from "../../tools/mcp/connection.js";
import { managedSrtInstallRoot } from "../sandbox/managed-identity.js";

it.skipIf(process.platform !== "darwin" || !existsSync(managedSrtInstallRoot()))(
  "keeps the real SRT mux reachable after the bounded MCP wait until the child closes",
  { timeout: 30_000 },
  async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "mcp-srt-lifetime-")));
    const release = join(cwd, "release");
    let connected: Awaited<ReturnType<typeof connectMcpClient>> | undefined;
    try {
      const deepTemp = join(cwd, "long-".repeat(24));
      await mkdir(deepTemp);
      const prepared = await createSrtSandboxEngine().prepareCommand({
        command: process.execPath,
        cwd,
        env: { TMPDIR: deepTemp },
        args: ["-e", [
          "const readline = require('node:readline').createInterface({ input: process.stdin });",
          "readline.on('line', line => {",
          "  const { id, method, params } = JSON.parse(line);",
          "  if (method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: {",
          "    protocolVersion: params.protocolVersion, capabilities: {}, serverInfo: { name: 'fixture', version: '1' },",
          "  } }));",
          "});",
          `const timer = setInterval(() => { if (require('node:fs').existsSync(${JSON.stringify(release)})) clearInterval(timer); }, 20);`,
        ].join("\n")],
      }, createSandboxPolicy({ root: cwd }));
      const socketTemp = prepared.sandboxSocketTempPath!;
      try {
        connected = await connectMcpClient("fixture", {}, {
          ctx: createToolContext({ workspace: cwd, sandbox: { ...passthroughSandbox, prepareCommand: async () => prepared } }),
        });
        const [socketName] = await readdir(socketTemp);
        expect(socketName).toMatch(/^srt-mux-[0-9]+-0\.sock$/u);
        await closeConnectedMcpClient(connected, 1);
        await expect(lstat(prepared.sandboxSettingsPath!)).rejects.toMatchObject({ code: "ENOENT" });
        // The MCP server is held independently of the caller's wait and the
        // mux is still reachable, not merely a surviving directory entry.
        await new Promise<void>((resolve, reject) => {
          const probe = connect(join(socketTemp, socketName!));
          probe.once("error", reject).once("connect", () => { probe.destroy(); resolve(); });
        });
      } finally {
        await writeFile(release, "");
        if (connected !== undefined) await closeConnectedMcpClient(connected, 100);
        await prepared.cleanup?.();
        await expect.poll(() => existsSync(socketTemp), { timeout: 5_000 }).toBe(false);
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
