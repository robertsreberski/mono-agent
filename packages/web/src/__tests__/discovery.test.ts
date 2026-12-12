import { publishCompactionPreviewCredential } from "@mono-agent/channel-operator";
import { createHmac } from "node:crypto";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  discoverAcpBridgeAgents,
  discoverOperatorAgents,
  discoverWebOperatorAgents,
  isTrustedOperatorBaseUrl,
  operatorBaseUrlFromMetadata,
} from "../discovery.js";
import { OperatorClient } from "../operator-client.js";
import { temporaryRoot } from "./helpers.js";

const cleanup: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(cleanup.splice(0).map(async (path) => rm(path, { recursive: true, force: true })));
});

describe("operator discovery", () => {
  it.skipIf(process.getuid === undefined)("never routes private preview authority by a manifest-provided path, wrong source, or stale endpoint", async () => {
    const root = await temporaryRoot(); cleanup.push(root);
    const registryDir = join(root, "registry"), mirror = join(root, "mirror");
    await mkdir(registryDir); await mkdir(mirror);
    const baseUrl = "http://127.0.0.1:45678/gui", now = new Date().toISOString();
    const scope = { sourceId: "fixture-primary", pid: process.pid, startedAt: now, baseUrl,
      instance: "abcdef01-2345-4678-89ab-cdef01234567" };
    const content = (override: Record<string, unknown> = {}, url = baseUrl) => JSON.stringify({
      schema: "agent-runtime.trace-source.v1", sourceId: scope.sourceId, label: "Fixture source", artifactDir: root,
      pid: scope.pid, startedAt: now, updatedAt: now, status: "running",
      metadata: { channels: { tui: { kind: "running", baseUrl: url, compactionPreviewInstance: scope.instance, compactionPreviewPath: registryDir } } },
      ...override,
    });
    const release = await publishCompactionPreviewCredential(registryDir, scope, baseUrl, Buffer.alloc(32, 7).toString("base64url"));
    try {
      await writeFile(join(mirror, "fixture-primary.json"), content());
      expect((await discoverWebOperatorAgents({ registryDirs: [mirror] }))[0]?.compactionPreviewCredential).toBeUndefined();
      const path = join(registryDir, "fixture-primary.json");
      await writeFile(path, content());
      expect((await discoverWebOperatorAgents({ registryDirs: [mirror, registryDir] }))[0]?.compactionPreviewCredential?.endpoint).toBe(baseUrl);
      expect((await discoverOperatorAgents({ registryDirs: [registryDir] }))[0]?.compactionPreviewCredential).toBeUndefined();
      for (const raw of [content({ sourceId: "fixture-other" }), content({ pid: scope.pid + 1 }), content({}, "http://127.0.0.1:45679/gui"),
        content({ updatedAt: "2000-01-01T00:00:00.000Z" }), content({ status: "stopped" })]) {
        await writeFile(path, raw);
        expect((await discoverWebOperatorAgents({ registryDirs: [registryDir], includeStopped: true }))[0]?.compactionPreviewCredential).toBeUndefined();
      }
    } finally { await release?.(); }
  });

  it("includes stopped identities only when the web console opts in", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const registry = join(base, "registry");
    await mkdir(registry);
    await writeFile(join(registry, "agent-one.json"), JSON.stringify({
      schema: "agent-runtime.trace-source.v1",
      sourceId: "agent-one",
      label: "Agent One",
      artifactDir: join(base, "artifacts"),
      status: "stopped",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      // Even if terminal metadata still carries an endpoint, it is not live.
      metadata: { channels: { tui: { kind: "running", baseUrl: "http://127.0.0.1:5555/gui" } } },
    }));

    const options = { registryDirs: [registry], env: {} };
    expect(await discoverOperatorAgents(options)).toEqual([]);
    expect((await discoverAcpBridgeAgents(options)).sources).toEqual([]);
    expect(await discoverOperatorAgents({ ...options, includeStopped: true })).toEqual([
      { source: expect.objectContaining({ sourceId: "agent-one", status: "stopped", health: "stopped" }) },
    ]);
  });

  it("publishes a canonical, secret-free ACP bridge discovery contract", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const registry = join(base, "registry");
    const workspace = join(base, "workspace");
    await mkdir(registry);
    await mkdir(workspace);
    const configPath = join(base, "mono-agent.config.json");
    await writeFile(configPath, JSON.stringify({
      runtime: { workspace: "workspace" },
      tui: { apiKey: "must-never-leak" },
      mcp: { servers: { private: { env: { TOKEN: "also-secret" } } } },
    }));
    await writeFile(join(registry, "agent-one.json"), JSON.stringify({
      schema: "agent-runtime.trace-source.v1",
      sourceId: "agent-one",
      label: "Agent One",
      artifactDir: join(base, "artifacts"),
      status: "running",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      configPath,
      metadata: {
        channels: {
          tui: {
            kind: "running",
            baseUrl: "http://127.0.0.1:5555/gui",
            acpBridge: {
              schema: "mono-agent.acp-source.v1",
              bridgeVersion: 1,
              protocolVersion: 1,
              installedVersion: "0.18.0",
              workspacePath: workspace,
            },
          },
        },
      },
    }));

    const found = await discoverAcpBridgeAgents({ registryDirs: [registry], env: {} });

    expect(found).toEqual({
      schema: "mono-agent.acp-discovery.v1",
      bridgeVersion: 1,
      protocolVersion: 1,
      sources: [{
        schema: "mono-agent.acp-source.v1",
        bridgeVersion: 1,
        protocolVersion: 1,
        installedVersion: "0.18.0",
        sourceId: "agent-one",
        label: "Agent One",
        health: "running",
        compatible: true,
        workspace: { path: workspace, owner: "agent" },
        ownership: { configuration: "agent", workspace: "agent", mcp: "agent" },
        constraints: {
          promptContent: ["text", "resource_link"],
          clientMcp: false,
          clientFilesystem: false,
          clientTerminal: false,
          attachments: false,
          additionalDirectories: false,
        },
        warnings: [],
      }],
    });
    expect(JSON.stringify(found)).not.toMatch(/must-never-leak|also-secret|apiKey|baseUrl|configPath/u);
  });

  it("marks sources without the current bridge metadata as incompatible", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const registry = join(base, "registry");
    await mkdir(registry);
    const configPath = join(base, "mono-agent.config.json");
    await writeFile(configPath, JSON.stringify({ runtime: { workspace: "." } }));
    await writeFile(join(registry, "older-agent.json"), JSON.stringify({
      schema: "agent-runtime.trace-source.v1",
      sourceId: "older-agent",
      label: "Older Agent",
      artifactDir: join(base, "artifacts"),
      status: "running",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      configPath,
      metadata: {
        channels: {
          tui: { kind: "running", baseUrl: "http://127.0.0.1:5555/gui" },
        },
      },
    }));

    const found = await discoverAcpBridgeAgents({ registryDirs: [registry], env: {} });

    expect(found.sources[0]).toMatchObject({
      sourceId: "older-agent",
      bridgeVersion: 0,
      protocolVersion: 0,
      installedVersion: "unknown",
      compatible: false,
      workspace: { path: base, owner: "agent" },
      warnings: ["bridge_metadata_missing_or_invalid", "workspace_resolved_from_configuration"],
    });
  });

  it("accepts only credential-free loopback HTTP(S) operator URLs", () => {
    expect(isTrustedOperatorBaseUrl("http://127.0.0.1:4321/gui")).toBe(true);
    expect(isTrustedOperatorBaseUrl("https://[::1]:4321/gui")).toBe(true);
    expect(isTrustedOperatorBaseUrl("http://localhost:4321/gui")).toBe(true);
    expect(isTrustedOperatorBaseUrl("http://192.168.1.4:4321/gui")).toBe(false);
    expect(isTrustedOperatorBaseUrl("http://user:pass@127.0.0.1:4321/gui")).toBe(false);
    expect(isTrustedOperatorBaseUrl("file:///tmp/socket")).toBe(false);
  });

  it("extracts only running trusted channel metadata", () => {
    expect(operatorBaseUrlFromMetadata({ channels: { tui: { kind: "running", baseUrl: "http://127.0.0.1:1234/gui/" } } }))
      .toBe("http://127.0.0.1:1234/gui");
    expect(operatorBaseUrlFromMetadata({ channels: { tui: { kind: "failed", baseUrl: "http://127.0.0.1:1234/gui" } } })).toBeUndefined();
    expect(operatorBaseUrlFromMetadata({ channels: { tui: { kind: "running", baseUrl: "http://evil.example/gui" } } })).toBeUndefined();
  });

  it("merges registries, filters stopped agents, and resolves the local API key without exposing it in metadata", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const registry = join(base, "registry");
    await mkdir(registry);
    const configPath = join(base, "mono-agent.config.json");
    await writeFile(configPath, JSON.stringify({ tui: { apiKey: "  secret  " } }));
    const manifest = {
      schema: "agent-runtime.trace-source.v1",
      sourceId: "agent-one",
      label: "Agent One",
      artifactDir: join(base, "artifacts"),
      status: "running",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      configPath,
      metadata: { channels: { tui: { kind: "running", baseUrl: "http://127.0.0.1:5555/gui" } } },
    };
    await writeFile(join(registry, "agent-one.json"), JSON.stringify(manifest));

    const found = await discoverOperatorAgents({ registryDirs: [registry], env: { MONO_AGENT_TUI_API_KEY: "ambient-key" } });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ baseUrl: "http://127.0.0.1:5555/gui", apiKey: "secret", source: { sourceId: "agent-one" } });

    await writeFile(configPath, "{}");
    const shared = await discoverOperatorAgents({ registryDirs: [registry], env: { MONO_AGENT_TUI_API_KEY: " ambient-key " } });
    expect(shared[0]?.apiKey).toBe("ambient-key");
    const keyless = await discoverOperatorAgents({ registryDirs: [registry], env: {} });
    expect(keyless[0]?.apiKey).toBeUndefined();
  });

  it("derives the process-job bearer only from an owner-private advertised state directory", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const registry = join(base, "registry");
    const stateDir = join(base, "process-jobs");
    await mkdir(registry);
    await mkdir(stateDir, { mode: 0o700 });
    const secret = Buffer.alloc(32, 7);
    const secretPath = join(stateDir, "process-jobs-secret");
    await writeFile(secretPath, `${secret.toString("base64url")}\n`, { mode: 0o600 });
    await writeFile(join(registry, "agent-one.json"), JSON.stringify({
      schema: "agent-runtime.trace-source.v1",
      sourceId: "agent-one",
      label: "Agent One",
      artifactDir: join(base, "artifacts"),
      status: "running",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      metadata: {
        channels: {
          tui: {
            kind: "running",
            baseUrl: "http://127.0.0.1:5555/gui",
            processJobs: { stateDir },
          },
        },
      },
    }));

    const expected = createHmac("sha256", secret)
      .update("mono-agent-process-job-operator-v1")
      .digest("base64url");
    await expect(discoverOperatorAgents({ registryDirs: [registry], env: {} }))
      .resolves.toEqual([expect.objectContaining({ processJobsBearer: expected })]);

    await chmod(secretPath, 0o644);
    const permissive = await discoverOperatorAgents({ registryDirs: [registry], env: {} });
    expect(permissive[0]).not.toHaveProperty("processJobsBearer");
  });

  it.each([".env", "agent.production.env"])(
    "resolves only the operator key from the snapshot-selected %s and sends it to /v1/info",
    async (dotenvName) => {
      const base = await temporaryRoot();
      cleanup.push(base);
      const registry = join(base, "registry");
      await mkdir(registry);
      const configPath = join(base, "mono-agent.config.json");
      const dotenvPath = join(base, dotenvName);
      await writeFile(configPath, JSON.stringify({ tui: { apiKey: "legacy-inline" } }), { mode: 0o600 });
      await writeFile(dotenvPath, "MONO_AGENT_TUI_API_KEY=' durable-key '\nOTHER_SECRET=must-stay-unread\n", { mode: 0o600 });
      await writeFile(join(registry, "agent-one.json"), JSON.stringify({
        schema: "agent-runtime.trace-source.v1",
        sourceId: "agent-one",
        label: "Agent One",
        artifactDir: join(base, "artifacts"),
        status: "running",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        configPath,
        metadata: {
          channels: { tui: { kind: "running", baseUrl: "http://127.0.0.1:5555/gui" } },
          backgroundSnapshot: {
            schema: "mono-agent.background-snapshot.v1",
            configPath,
            configFingerprint: "config-proof",
            dotenvPath,
            dotenvFingerprint: "dotenv-proof",
          },
        },
      }));

      const found = await discoverOperatorAgents({ registryDirs: [registry], env: { MONO_AGENT_TUI_API_KEY: "ambient-key" } });
      expect(found[0]).toMatchObject({ apiKey: "durable-key" });
      expect(found[0]?.source.metadata).not.toHaveProperty("apiKey");
      expect(JSON.stringify(found)).not.toContain("must-stay-unread");

      let authorization: string | null = null;
      const client = new OperatorClient({
        baseUrl: found[0]!.baseUrl!,
        apiKey: found[0]!.apiKey!,
        fetchImpl: (async (input, init) => {
          expect(String(input)).toBe("http://127.0.0.1:5555/gui/v1/info");
          authorization = new Headers(init?.headers).get("authorization");
          return Response.json({ schema: 1, capabilities: { cron: { read: true, actions: true } } });
        }) as typeof fetch,
      });
      await expect(client.info()).resolves.toMatchObject({ cron: { read: true, actions: true } });
      expect(authorization).toBe("Bearer durable-key");
    },
  );

  it("does not follow a dotenv symlink advertised by trace metadata", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const registry = join(base, "registry");
    await mkdir(registry);
    const configPath = join(base, "mono-agent.config.json");
    const secretPath = join(base, "secret.env");
    const dotenvPath = join(base, ".env");
    await writeFile(configPath, "{}", { mode: 0o600 });
    await writeFile(secretPath, "MONO_AGENT_TUI_API_KEY=must-not-follow\n", { mode: 0o600 });
    await symlink(secretPath, dotenvPath);
    await writeFile(join(registry, "agent-one.json"), JSON.stringify({
      schema: "agent-runtime.trace-source.v1",
      sourceId: "agent-one",
      label: "Agent One",
      artifactDir: join(base, "artifacts"),
      status: "running",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      configPath,
      metadata: {
        channels: { tui: { kind: "running", baseUrl: "http://127.0.0.1:5555/gui" } },
        backgroundSnapshot: {
          schema: "mono-agent.background-snapshot.v1",
          configPath,
          configFingerprint: "config-proof",
          dotenvPath,
          dotenvFingerprint: "dotenv-proof",
        },
      },
    }));

    const found = await discoverOperatorAgents({ registryDirs: [registry], env: {} });
    expect(found[0]?.apiKey).toBeUndefined();
  });
});
