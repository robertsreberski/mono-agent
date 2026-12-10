import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { startTuiAdapter } from "@mono-agent/channel-operator";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import type { AgentResponder } from "@mono-agent/contracts";
import type { ConversationHarnessRuntimeOptionsInput } from "@mono-agent/conversation";
import { createMonoRuntime } from "@mono-agent/turn/host";
import { createWebAgentLogoClient, startWebServer, type WebBootstrap, type WebThreadDetail } from "@mono-agent/web";
import { afterEach, expect, it, vi } from "vitest";
import { createConfiguredAgentResponderForApp } from "../composition/configured-agent.js";
import { createSetAgentLogoRuntimeExtension } from "../request-tools/agent-logo.js";
import { workspaceAgentLogoReader } from "../request-tools/agent-logo-file.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function temporaryWorkspace() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mono-web-logo-")));
  cleanup.push(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, "workspace");
  await mkdir(join(workspace, "generated"), { recursive: true });
  return { root, workspace };
}

it("opens only regular single-link images inside the workspace without following aliases", async () => {
  const { root, workspace } = await temporaryWorkspace();
  await mkdir(join(workspace, "vault"));
  await mkdir(join(workspace, ".mono-agent"));
  await writeFile(join(workspace, "generated", "mark.png"), "image bytes");
  await writeFile(join(workspace, "vault", "private.png"), "image bytes");
  await writeFile(join(workspace, ".mono-agent", "private.png"), "image bytes");
  await writeFile(join(root, "outside.png"), "image bytes");
  await writeFile(join(workspace, "multi.png"), "image bytes");
  await link(join(workspace, "multi.png"), join(workspace, "hard.png"));
  await symlink(join(workspace, "generated", "mark.png"), join(workspace, "alias.png"));
  await symlink(join(workspace, "generated"), join(workspace, "shortcut"));
  await symlink(root, join(workspace, "escape"));
  await writeFile(join(workspace, "big.png"), Buffer.alloc(524289));
  await writeFile(join(workspace, "edge.png"), Buffer.alloc(524288));
  execFileSync("mkfifo", [join(workspace, "not-a-regular-file.png")]);
  const read = workspaceAgentLogoReader(workspace, [join(workspace, "vault")]);
  expect(await read("generated/mark.png")).toEqual(Buffer.from("image bytes"));
  expect(await read(join(workspace, "generated", "mark.png"))).toEqual(Buffer.from("image bytes"));
  expect((await read("edge.png")).length).toBe(524288);
  for (const bad of ["../outside.png", "generated/../generated/mark.png", join(root, "outside.png"), "https://example.test/mark.png",
    "vault/private.png", ".mono-agent/private.png", "multi.png", "hard.png", "shortcut/mark.png", "alias.png", "escape/outside.png",
    "generated", "not-a-regular-file.png", "missing.png"]) {
    await expect(read(bad)).rejects.toThrow(/^Choose an ordinary image file inside this workspace, outside private state\. Links are not allowed\.$/u);
  }
  await expect(read("big.png")).rejects.toThrow("512 KiB (524288 bytes) and 1024×1024 pixels");
});

it("canonicalizes the configured workspace alias without following a link below it", async () => {
  const { root, workspace } = await temporaryWorkspace();
  const alias = join(root, "workspace-alias");
  const mark = join(workspace, "generated", "mark.png");
  const bytes = Buffer.from("synthetic image bytes");
  await symlink(workspace, alias);
  await writeFile(mark, bytes);
  await writeFile(join(workspace, "generated", "private.png"), bytes);
  await symlink(join(workspace, "generated"), join(workspace, "shortcut"));
  await symlink(mark, join(workspace, "shortcut.png"));
  const read = workspaceAgentLogoReader(alias, [join(alias, "generated", "private.png")]);
  for (const path of ["generated/mark.png", join(alias, "generated", "mark.png"), mark]) {
    await expect(read(path)).resolves.toEqual(bytes);
  }
  for (const path of ["shortcut/mark.png", "shortcut.png", "generated/private.png", join(workspace, "generated", "private.png")]) {
    await expect(read(path)).rejects.toThrow("Links are not allowed");
  }
});

it("reports a missing workspace without exposing its path and recovers when created", async () => {
  const { root } = await temporaryWorkspace();
  const workspace = join(root, "created-later");
  const read = workspaceAgentLogoReader(workspace, []);
  await expect(read("mark.png")).rejects.toThrow(/^The configured workspace is unavailable\. Create or reconnect the workspace, then try again\.$/u);
  const bytes = Buffer.from("synthetic image bytes");
  await mkdir(workspace);
  await writeFile(join(workspace, "mark.png"), bytes);
  await expect(read("mark.png")).resolves.toEqual(bytes);
});

it("does not offer the tool on forged ineligible requests, denied policy or a console without the logo grant", async () => {
  const { root, workspace } = await temporaryWorkspace();
  const stateDir = join(root, "console");
  const web = await startWebServer({ host: "127.0.0.1", port: 0, staticDir: root, stateDir, voice: false, discoverImpl: async () => [], discoveryIntervalMs: 0, purgeIntervalMs: 0 });
  cleanup.push(() => web.stop());
  const ownerWeb = { threadId: "thread", turnId: "turn", ownerText: "Update my logo", agentLogo: { schema: 1 } };
  const input: ConversationHarnessRuntimeOptionsInput = { runId: "run", context: {} as never, request: {
    conversationId: "web:thread", userMessage: "Update my logo", metadata: { source: "web", web: ownerWeb }, abortSignal: new AbortController().signal,
  } };
  const legacyIngress = vi.fn<typeof fetch>(async () => Response.json({ error: { code: "invalid_console_tool" } }, { status: 400 }));
  const createClient = vi.fn<typeof createWebAgentLogoClient>((scope) => createWebAgentLogoClient(scope, { stateDir, fetchImpl: legacyIngress }));
  const options = { sourceId: "alpha", workspace, privateRoots: [], policy: { allowedTools: ["*"] }, createClient };
  const extension = createSetAgentLogoRuntimeExtension(options);
  for (const request of [{ ...input.request, metadata: { source: "telegram", web: ownerWeb } },
    { ...input.request, metadata: { source: "web", web: { ...ownerWeb, ownerText: undefined } } },
    { ...input.request, conversationId: "web:wrong-thread" },
    { ...input.request, metadata: { source: "web", web: { ...ownerWeb, trigger: { kind: "cron" } } } },
    { ...input.request, continuation: { toolsDisabled: true } as NonNullable<typeof input.request.continuation> }]) {
    expect((await extension({ ...input, request })).runtimeOptions).toEqual({});
  }
  expect((await createSetAgentLogoRuntimeExtension({ ...options, policy: { allowedTools: ["*"], disallowedTools: ["mcp__mono-agent-agent-logo__*"] } })(input)).runtimeOptions).toEqual({});
  expect(createClient).not.toHaveBeenCalled();
  expect((await extension(input)).runtimeOptions).toEqual({});
  expect(legacyIngress).toHaveBeenCalledTimes(1); // no fallback to the broader JSON grant
  expect(JSON.parse(String(legacyIngress.mock.calls[0]?.[1]?.body))).toEqual({ sourceId: "alpha", threadId: "thread", turnId: "turn", agentLogo: true });
  const actual = createSetAgentLogoRuntimeExtension({ ...options, createClient: (scope) => createWebAgentLogoClient(scope, { stateDir }) });
  expect((await actual(input)).runtimeOptions).toEqual({}); // forged metadata cannot create its own turn
});

it("round-trips an owner turn through the scripted Pi provider, real MCP, ingress and the built web server", async () => {
  const { root, workspace } = await temporaryWorkspace();
  // Synthetic 1×1 RGBA image, generated for this fixture.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPI3rb/PwAGUALgGSbbtwAAAABJRU5ErkJggg==", "base64");
  await writeFile(join(workspace, "generated", "mark.png"), png);
  const identityPath = join(root, "IDENTITY.md");
  await writeFile(identityPath, "You are a fictional testing agent.");
  const modelId = "claude-haiku-5-5";
  const config = resolveJsonMonoAgentConfig({ cwd: root, json: {
    runtime: { model: `anthropic:${modelId}`, workspace, session: { mode: "continuous", rollover: "none" } },
    context: { identityPath }, tools: { allowedTools: ["SetAgentLogo"] },
  } });
  const faux = fauxProvider({ provider: "anthropic", models: [{ id: modelId }] });
  const models = createModels(); models.setProvider(faux.provider);
  const runtime = createMonoRuntime({ workspace });
  cleanup.push(() => runtime.disposeAllSessions!());
  const stateDir = join(root, "console");
  const logo = createSetAgentLogoRuntimeExtension({ sourceId: "alpha", workspace, privateRoots: [stateDir], policy: config.tools,
    createClient: (scope) => createWebAgentLogoClient(scope, { stateDir }) });
  const responder = await createConfiguredAgentResponderForApp({ config, cwd: root, runtime,
    runtimeOptions: { piResolvedModels: models, compaction: { enabled: false } }, runtimeOptionsForRequest: logo,
  }, {});
  cleanup.push(() => (responder as AgentResponder & { dispose(): Promise<void> }).dispose());
  const operator = await startTuiAdapter({ host: "127.0.0.1", port: 0, responder, info: { label: "Alpha Agent" } });
  cleanup.push(() => operator.stop());
  const web = await startWebServer({ host: "127.0.0.1", port: 0, staticDir: root, stateDir, voice: false, discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [{ baseUrl: operator.baseUrl, source: { schema: "agent-runtime.trace-source.v1", sourceId: "alpha", label: "Alpha Agent",
      artifactDir: config.artifacts.dir, pid: process.pid, status: "running", health: "running", startedAt: "2030-01-02T12:00:00Z", updatedAt: "2030-01-02T12:00:00Z", warnings: [] } }],
  });
  cleanup.push(() => web.stop());
  faux.setResponses([(context) => {
    expect(getCurrentTools(context.messages).map(({ name }) => name)).toContain("SetAgentLogo");
    return fauxAssistantMessage([fauxToolCall("SetAgentLogo", { path: "generated/mark.png" }, { id: "save-logo" })]);
  }, (context) => {
    expect(context.messages.find((item) => item.role === "toolResult")).toMatchObject({ toolCallId: "save-logo", isError: false });
    return fauxAssistantMessage([fauxText("The fictional logo is saved.")]);
  }]);
  const base = `http://127.0.0.1:${web.port}`;
  const post = (path: string, value: object) => fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(value), headers: { "content-type": "application/json" } });
  const created = await post("/api/v1/threads", { sourceId: "alpha" });
  expect(created.status).toBe(201);
  const { thread } = await created.json() as { thread: { id: string } };
  expect((await post(`/api/v1/threads/${thread.id}/turns`, { text: "Set generated/mark.png as your logo." })).status).toBe(202);
  const expected = `/api/v1/agents/alpha/logo/${createHash("sha256").update(png).digest("hex")}`;
  await vi.waitFor(async () => {
    const bootstrap = await (await fetch(`${base}/api/v1/bootstrap`)).json() as WebBootstrap;
    expect(bootstrap.agents[0]?.logoUrl).toBe(expected);
  }, { timeout: 5000 });
  expect(Buffer.from(await (await fetch(`${base}${expected}`)).arrayBuffer())).toEqual(png);
  await vi.waitFor(async () => {
    const detail = await (await fetch(`${base}/api/v1/threads/${thread.id}`)).json() as WebThreadDetail;
    expect(detail.thread.runState.status).toBe("complete");
    expect(JSON.stringify(detail.messages)).toContain("The fictional logo is saved.");
  }, { timeout: 5000 });
  expect((await fetch(`${base}/api/v1/agents/alpha/logo`, { method: "DELETE", headers: { origin: base } })).status).toBe(200);
  expect((await fetch(`${base}${expected}`)).status).toBe(404);
}, 15_000);
