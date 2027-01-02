import { grant, parent as agentParent } from "./fixtures.js";
import type { RuntimeMcpAppHost } from "../../contracts/mcp-apps.js";
import { createToolContext, updateToolContext } from "../../tools/shared/tool-context.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import sharp from "sharp";
import { createFakeSandbox, testSandboxPolicy as failClosedSandboxPolicy } from "../helpers/fake-sandbox.js";
import { coerceMcpContent, normalizeMcpToolParams } from "../../tools/mcp/content.js";
import { closePiMcpClients, initPiMcpTools } from "../../tools/mcp/tools.js";
import { compactToolRawResult } from "../../providers/pi/events.js";
import { getPiBuiltinTools, normalizePiBuiltinToolParams } from "../../tools/pi-tools.js";
import { prepareMcpStdioCommand, resolveMcpStdioCwd } from "../../tools/mcp/connection.js";
import { createApprovalManager } from "../../agent/approval.js";

function makeSink(runDir: any) {
  return ({ filename, buffer }: any) => {
    const dir = join(runDir, "tool-output");
    mkdirSync(dir, { recursive: true });
    const target = join(dir, filename);
    writeFileSync(target, buffer);
    return target;
  };
}

const tempDirs: string[] = [];
let ctx = createToolContext();

function tempWorkspace() {
  const dir = mkdtempSync(resolve("/tmp", "agent-runtime-pi-bridge-"));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  // The fake sandbox fixture gives tests that supply their own `sandboxEngine`
  // realistic engine-delegated command preparation — see helpers/fake-sandbox.js.
  // (passthroughSandbox, the kernel's zero-dependency default, fails closed on
  // any native-mode policy instead — see sandbox-seam.test.js.)
  updateToolContext(ctx, { sandbox: createFakeSandbox() });
});

afterEach(() => {
  ctx = createToolContext();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("pi MCP tool helpers", () => {
  it("truncates oversized text results before returning them to the model", async () => {
    const large = "x".repeat(80_000);
    const content = await coerceMcpContent({ content: [{ type: "text", text: large }] });

    expect(content).toHaveLength(1);
    expect(content[0].text.length).toBeLessThan(large.length);
    expect(content[0].text).toContain("[truncated MCP tool result");
    expect(content[0].text).toContain("Use a more specific MCP tool");
  });

  it("leaves small text results unchanged", async () => {
    const content = await coerceMcpContent({ content: [{ type: "text", text: "ok" }] });

    expect(content).toEqual([{ type: "text", text: "ok" }]);
  });

  it("persists oversized MCP images before replacing them with compact text", async () => {
    const root = tempWorkspace();
    const runArtifactDir = join(root, ".mono-agent", "artifacts", "run-image");
    const imageBytes = Buffer.from("large screenshot payload");
    const truncations: any[] = [];

    const content = await coerceMcpContent(
      { content: [{ type: "image", data: imageBytes.toString("base64"), mimeType: "image/png" }] },
      {
        imageInlineMaxBytes: 10,
        persistArtifact: makeSink(runArtifactDir),
        toolName: "mcp__playwright__browser_take_screenshot",
        toolUseId: "shot-1",
        onTruncate: (event: any) => truncations.push(event),
      },
    );

    expect(content).toHaveLength(1);
    expect(content[0].type).toBe("text");
    expect(content[0].text).toContain("saved_to=");
    const files = readdirSync(join(runArtifactDir, "tool-output"));
    expect(files).toHaveLength(1);
    expect(files[0]!).toMatch(/mcp__playwright__browser_take_screenshot.*\.png$/);
    expect(readFileSync(join(runArtifactDir, "tool-output", files[0]!)).toString()).toBe("large screenshot payload");
    expect(truncations[0]).toMatchObject({
      tool: "mcp__playwright__browser_take_screenshot",
      tool_use_id: "shot-1",
      original_bytes: imageBytes.length,
      max_bytes: 10,
    });
  });

  it("caps MCP screenshot dimensions that clear the byte budget", async () => {
    // The exact shape that broke a maintainer run: a wide desktop capture, only
    // tens of kilobytes, so every byte-based guard let it through while its
    // 2700 px edge blew the provider ceiling for a many-image request.
    const wide = await sharp({
      create: { width: 2_700, height: 648, channels: 3, background: { r: 12, g: 34, b: 56 } },
    }).png().toBuffer();

    const content = await coerceMcpContent(
      { content: [{ type: "image", data: wide.toString("base64"), mimeType: "image/png" }] },
      { imageInlineMaxBytes: 5_000_000, toolName: "mcp__playwright__browser_take_screenshot" },
    );

    expect(content).toHaveLength(1);
    expect(content[0].type).toBe("image");
    expect(content[0].mimeType).toBe("image/png");
    const metadata = await sharp(Buffer.from(content[0].data, "base64")).metadata();
    expect(metadata.width).toBe(2_000);
    expect(metadata.height).toBe(480);
  });

  it("returns MCP images already within the ceiling byte-identical", async () => {
    const shot = await sharp({
      create: { width: 1_280, height: 900, channels: 3, background: { r: 200, g: 180, b: 160 } },
    }).png().toBuffer();
    const data = shot.toString("base64");

    const content = await coerceMcpContent(
      { content: [{ type: "image", data, mimeType: "image/png" }] },
      { imageInlineMaxBytes: 5_000_000 },
    );

    expect(content).toEqual([{ type: "image", data, mimeType: "image/png" }]);
  });

  it("hard-caps model-supplied built-in tool budgets during execution without schema maxima", () => {
    const toolLimits = {
      toolTextLimitChars: 16000,
      bashOutputLimitChars: 20000,
      searchResultLimit: 100,
    };

    expect(normalizePiBuiltinToolParams("Read", {
      file_path: "src/app.ts",
      max_output_chars: 50000,
    }, { ctx, cwd: "/repo", toolLimits })).toMatchObject({
      file_path: "/repo/src/app.ts",
      max_output_chars: 16000,
    });
    expect(normalizePiBuiltinToolParams("Bash", {
      command: "npm test",
      timeout: 999999,
      max_output_chars: 50000,
    }, { ctx, cwd: "/repo", toolLimits })).toMatchObject({
      command: "npm test",
      workdir: "/repo",
      timeout: 120000,
      max_output_chars: 20000,
    });
    expect(normalizePiBuiltinToolParams("Bash", {
      command: "ls",
      timeout: 30,
    }, { ctx, cwd: "/repo", toolLimits })).toMatchObject({
      command: "ls",
      workdir: "/repo",
      timeout: 30000,
    });
    expect(normalizePiBuiltinToolParams("Bash", {
      command: "ls",
      timeout: 120000,
    }, { ctx, cwd: "/repo", toolLimits })).toMatchObject({
      command: "ls",
      workdir: "/repo",
      timeout: 120000,
    });
    expect(normalizePiBuiltinToolParams("Bash", {
      command: "ls",
    }, { ctx, cwd: "/repo", toolLimits: { ...toolLimits, bashTimeoutMs: 5000 } })).toMatchObject({
      command: "ls",
      workdir: "/repo",
      timeout_ms: 5000,
    });
    expect(normalizePiBuiltinToolParams("Exec", {
      executable: "git",
      args: ["status"],
    }, { ctx, cwd: "/repo", toolLimits: { ...toolLimits, bashTimeoutMs: 5000 } })).toMatchObject({
      executable: "git",
      args: ["status"],
      workdir: "/repo",
      timeout_ms: 5000,
    });
    expect(normalizePiBuiltinToolParams("Glob", {
      pattern: "**/*",
      max_matches: 5000,
    }, { ctx, cwd: "/repo", toolLimits })).toMatchObject({
      pattern: "**/*",
      path: undefined,
      limit: 100,
      workdir: "/repo",
    });
    expect(normalizePiBuiltinToolParams("Grep", {
      pattern: "needle",
      output_mode: "content",
      max_matches: 5000,
    }, { ctx, cwd: "/repo", toolLimits })).toMatchObject({
      pattern: "needle",
      output_mode: "content",
      head_limit: 100,
      workdir: "/repo",
    });

    const tools = getPiBuiltinTools(["Read", "Bash"], { ctx, toolLimits });
    const readSchema = tools.find((tool: any) => tool.name === "Read").parameters;
    const bashSchema = tools.find((tool: any) => tool.name === "Bash").parameters;
    expect(readSchema.properties.max_output_chars.maximum).toBeUndefined();
    expect(readSchema.properties.start_line.type).toBe("integer");
    expect(bashSchema.properties.max_output_chars.maximum).toBeUndefined();
    expect(bashSchema.properties.timeout.maximum).toBeUndefined();
    expect(bashSchema.properties.timeout.description).toContain("milliseconds");
    expect(bashSchema.properties.workdir.type).toBe("string");
  });

  it.each(["Bash", "Exec"])("honors policy-allowed workdirs outside the session workspace for %s", async (name: any) => {
    const workspace = tempWorkspace();
    const outside = tempWorkspace();
    const deniedDir = tempWorkspace();
    updateToolContext(ctx, { workspace });
    const sandboxPolicy = failClosedSandboxPolicy({
      root: workspace,
      readableRoots: [workspace, outside],
      writableRoots: [workspace, outside],
    });
    const sandboxEngine = {
      isAvailable: async () => true,
      prepareCommand: async (command: any) => ({ ...command, sandboxed: false }),
    };
    const tool = getPiBuiltinTools([name], { ctx, cwd: workspace, sandboxPolicy, sandboxEngine })
      .find((entry: any) => entry.name === name);
    const params = name === "Bash" ? { command: "pwd -P" } : { executable: "/bin/pwd", args: ["-P"] };

    const allowed = await tool.execute(`${name}:outside`, { ...params, workdir: outside });
    expect(allowed.details.outcome.code).toBe("ok");
    expect(allowed.content[0].text.trim()).toBe(realpathSync(outside));

    const relativeOutside = await tool.execute(`${name}:relative`, { ...params, workdir: relative(workspace, outside) });
    expect(relativeOutside.details.outcome.code).toBe("ok");
    expect(relativeOutside.content[0].text.trim()).toBe(realpathSync(outside));

    const denied = await tool.execute(`${name}:denied`, { ...params, workdir: deniedDir });
    expect(denied.details.outcome.code).toBe("workdir_denied");
    expect(denied.content[0].text).toContain(deniedDir);

    const inside = join(workspace, "child");
    mkdirSync(inside);
    const resolved = await tool.execute(`${name}:child`, { ...params, workdir: "child" });
    expect(resolved.details.outcome.code).toBe("ok");
    expect(resolved.content[0].text.trim()).toBe(realpathSync(inside));

    const omitted = await tool.execute(`${name}:default`, params);
    expect(omitted.details.outcome.code).toBe("ok");
    expect(omitted.content[0].text.trim()).toBe(realpathSync(workspace));

    const missing = join(outside, "missing");
    const notFound = await tool.execute(`${name}:missing`, { ...params, workdir: missing });
    expect(notFound.details.outcome.code).toBe("workdir_not_found");
    expect(notFound.content[0].text).toContain(missing);
  });

  it.each(["Bash", "Exec"])("passes allowed outside workdirs into %s background process jobs", async (name: any) => {
    const workspace = tempWorkspace();
    const outside = tempWorkspace();
    updateToolContext(ctx, { workspace });
    const sandboxPolicy = failClosedSandboxPolicy({ root: workspace, readableRoots: [workspace, outside] });
    const starts: any[] = [];
    const processJobsController = {
      start: async (request: any) => {
        starts.push(request.prepared.cwd);
        return { jobId: "test-job", state: "queued", startedAt: null };
      },
    };
    const sandboxEngine = {
      isAvailable: async () => true,
      prepareCommand: async (command: any) => ({ ...command, sandboxed: false }),
    };
    const tool = getPiBuiltinTools([name], { ctx, cwd: workspace, sandboxPolicy, sandboxEngine, processJobsController })
      .find((entry: any) => entry.name === name);
    const params = name === "Bash" ? { command: "pwd -P" } : { executable: "/bin/pwd", args: ["-P"] };
    const allowed = await tool.execute(`${name}:background`, { ...params, workdir: outside, background: true });
    expect(allowed.details.outcome.code).toBe("background_started");
    expect(starts).toEqual([outside]);
    const denied = await tool.execute(`${name}:denied`, { ...params, workdir: resolve(workspace, ".."), background: true });
    expect(denied.details.outcome.code).toBe("workdir_denied");
    expect(starts).toEqual([outside]);
  });

  it("keeps file-tool bridge workdirs scoped to the run cwd", () => {
    const workspace = tempWorkspace();
    const outside = tempWorkspace();
    for (const name of ["Read", "Write", "Edit", "Glob", "Grep"]) {
      expect(normalizePiBuiltinToolParams(name, { workdir: outside }, { ctx, cwd: workspace }).workdir)
        .toBe(workspace);
    }
  });

  it("leaves a background hand-off's timeout to the host's process-job budget", () => {
    // Regression: the foreground default was injected/applied here too, so a
    // background job was capped at 120s no matter what the caller asked for.
    const toolLimits = { toolTextLimitChars: 16000, bashOutputLimitChars: 20000, searchResultLimit: 100 };

    expect(normalizePiBuiltinToolParams("Bash", {
      command: "ls",
      timeout_ms: 14_400_000,
      background: true,
    }, { ctx, cwd: "/repo", toolLimits })).toMatchObject({ timeout_ms: 14_400_000 });

    expect(normalizePiBuiltinToolParams("Exec", {
      executable: "git",
      args: ["status"],
      timeout_ms: 14_400_000,
      background: true,
    }, { ctx, cwd: "/repo", toolLimits })).toMatchObject({ timeout_ms: 14_400_000 });

    // No timeout requested: nothing is injected, so processJobs.maxRuntimeMs governs.
    expect(normalizePiBuiltinToolParams("Bash", {
      command: "ls",
      background: true,
    }, { ctx, cwd: "/repo", toolLimits })).not.toHaveProperty("timeout_ms");

    // Output limits are unrelated to the runtime budget and still apply.
    expect(normalizePiBuiltinToolParams("Bash", {
      command: "ls",
      max_output_chars: 999_999,
      background: true,
    }, { ctx, cwd: "/repo", toolLimits })).toMatchObject({ max_output_chars: 20000 });
  });

  it("still narrows a background hand-off when the host configures bashTimeoutMs", () => {
    const toolLimits = { toolTextLimitChars: 16000, bashOutputLimitChars: 20000, searchResultLimit: 100 };

    expect(normalizePiBuiltinToolParams("Bash", {
      command: "ls",
      timeout_ms: 14_400_000,
      background: true,
    }, { ctx, cwd: "/repo", toolLimits: { ...toolLimits, bashTimeoutMs: 5000 } })).toMatchObject({ timeout_ms: 5000 });
  });

  it("keeps the foreground timeout ceiling in force", () => {
    const toolLimits = { toolTextLimitChars: 16000, bashOutputLimitChars: 20000, searchResultLimit: 100 };

    expect(normalizePiBuiltinToolParams("Bash", {
      command: "ls",
      timeout_ms: 14_400_000,
    }, { ctx, cwd: "/repo", toolLimits })).toMatchObject({ timeout_ms: 120_000 });
  });

  it("keeps host ceilings out of the tool schema", () => {
    // The model must be able to size the work BEFORE launching. Learning the
    // budget only from a start receipt means it has already committed to a plan.
    const [bash, exec] = ["Bash", "Exec"].map((name: any) => getPiBuiltinTools([name], { ctx,
      cwd: "/repo",
      processJobsController: {
        start: async () => ({ jobId: "pj", state: "queued", startedAt: null }),
        limits: { maxRuntimeMs: 28_800_000, maxOutputBytes: 1_048_576 },
      },
    }).find((tool: any) => tool.name === name));

    for (const tool of [bash, exec]) {
      expect(tool.parameters.properties.background.description).not.toContain("28800000");
      expect(tool.parameters.properties.background.description).toContain("max_runtime_ms");
      expect(tool.parameters.properties.timeout_ms.description).toContain("current command ceiling");
      expect(tool.parameters.properties.timeout_ms.description).not.toContain("28800000");
    }
  });

  it("states no background ceiling when the host publishes none", () => {
    const bash = getPiBuiltinTools(["Bash"], { ctx,
      cwd: "/repo",
      processJobsController: { start: async () => ({ jobId: "pj", state: "queued", startedAt: null }) },
    }).find((tool: any) => tool.name === "Bash");

    expect(bash.parameters.properties.background.description).not.toContain("ms)");
    expect(bash.parameters.properties.timeout_ms.description).toContain("current command ceiling");
  });

  it("returns image files read by the builtin Read tool as an image content block", async () => {
    const root = tempWorkspace();
    updateToolContext(ctx, { workspace: root });
    const pngBytes = await sharp({
      create: { width: 2, height: 2, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 1 } },
    }).png().toBuffer();
    writeFileSync(join(root, "shot.png"), pngBytes);

    const read = getPiBuiltinTools(["Read"], { ctx, cwd: root }).find((tool: any) => tool.name === "Read");
    const result = await read.execute("Read:1", { file_path: "shot.png" });

    expect(Array.isArray(result.content)).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toMatchObject({
      type: "image",
      mimeType: "image/png",
      data: pngBytes.toString("base64"),
    });
  });

  it("rejects corrupt Read images before creating image content blocks", async () => {
    const root = tempWorkspace();
    updateToolContext(ctx, { workspace: root });
    writeFileSync(join(root, "broken.png"), Buffer.from("not an image"));

    const read = getPiBuiltinTools(["Read"], { ctx, cwd: root }).find((tool: any) => tool.name === "Read");

    await expect(read.execute("Read:broken", { file_path: "broken.png" }))
      .rejects.toThrow(/^Error: Unable to read image .*broken\.png:/);
  });

  it("caps oversize Read images through the shared tool-result bloat guard", async () => {
    const root = tempWorkspace();
    updateToolContext(ctx, { workspace: root });
    const runArtifactDir = join(root, ".mono-agent", "artifacts", "run-read-image");
    const big = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 1 } },
    }).png({ compressionLevel: 0 }).toBuffer();
    writeFileSync(join(root, "big.png"), big);
    const truncations: any[] = [];

    const read = getPiBuiltinTools(["Read"], { ctx,
      cwd: root,
      toolPayloadMaxBytes: 10,
      persistArtifact: makeSink(runArtifactDir),
      onTruncate: (event: any) => truncations.push(event),
    }).find((tool: any) => tool.name === "Read");
    const result = await read.execute("Read:2", { file_path: "big.png" });

    expect(result.content[0].type).toBe("text");
    expect(result.content[0].text).toContain("saved_to=");
    expect(truncations[0]).toMatchObject({ tool: "Read", max_bytes: 10 });
    // The oversize payload is persisted as an image (.png), proving it was an
    // image block — not the JSON-stringified object on the text path.
    const files = readdirSync(join(runArtifactDir, "tool-output"));
    expect(files).toHaveLength(1);
    expect(files[0]!).toMatch(/\.png$/);
  });

  it("lets large Read images through when imageInlineMaxBytes is high", async () => {
    const root = tempWorkspace();
    updateToolContext(ctx, { workspace: root });
    // Larger than toolPayloadMaxBytes but within imageInlineMaxBytes.
    const big = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 1 } },
    }).png({ compressionLevel: 0 }).toBuffer();
    writeFileSync(join(root, "big.png"), big);

    const read = getPiBuiltinTools(["Read"], { ctx,
      cwd: root,
      toolPayloadMaxBytes: 256,
      imageInlineMaxBytes: 1_000_000,
      persistArtifact: makeSink(join(root, ".mono-agent", "artifacts", "run-big-img")),
    }).find((tool: any) => tool.name === "Read");
    const result = await read.execute("Read:big", { file_path: "big.png" });

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toMatchObject({
      type: "image",
      mimeType: "image/png",
      data: big.toString("base64"),
    });
  });

  it("resolves stdio MCP cwd from the run workdir", () => {
    expect(resolveMcpStdioCwd({}, "/repo/project")).toBe("/repo/project");
    expect(resolveMcpStdioCwd({ cwd: "tools" }, "/repo/project")).toBe("/repo/project/tools");
    expect(resolveMcpStdioCwd({ cwd: "/opt/mcp" }, "/repo/project")).toBe("/opt/mcp");
  });

  it("prepares stdio MCP commands through the configured sandbox engine", async () => {
    const policy = failClosedSandboxPolicy({ root: "/repo/project" });
    const prepared = await prepareMcpStdioCommand(
      { command: "node", args: ["server.js"], cwd: "tools" },
      { ctx,
        cwd: "/repo/project",
        sandboxPolicy: policy,
        sandboxEngine: {
          id: "fake",
          async isAvailable() {
            return true;
          },
          async prepareCommand(command: any) {
            return {
              ...command,
              command: "sandbox",
              args: [command.command, ...(command.args ?? [])],
              sandboxed: true,
            };
          },
        },
      },
    );

    expect(prepared).toMatchObject({
      command: "sandbox",
      args: ["node", "server.js"],
      cwd: "/repo/project/tools",
      sandboxed: true,
    });
  });

  it("forwards the non-serializable app-owned local-binding capability to only that MCP command", async () => {
    const policy = failClosedSandboxPolicy({ root: "/repo/project" });
    const cfg = { command: "node", args: ["adapter-send.js"] };
    Object.defineProperty(cfg, Symbol.for("@mono-agent/app-owned-local-binding"), {
      value: true,
      enumerable: false,
    });
    const seen: any[] = [];

    await prepareMcpStdioCommand(cfg, { ctx,
      cwd: "/repo/project",
      sandboxPolicy: policy,
      sandboxEngine: {
        id: "fake",
        async isAvailable() {
          return true;
        },
        async prepareCommand(command: any) {
          seen.push(command);
          return { ...command, sandboxed: true };
        },
      },
    });
    await prepareMcpStdioCommand({ command: "node", args: ["ordinary.js"] }, { ctx,
      cwd: "/repo/project",
      sandboxPolicy: policy,
      sandboxEngine: {
        id: "fake",
        async isAvailable() {
          return true;
        },
        async prepareCommand(command: any) {
          seen.push(command);
          return { ...command, sandboxed: true };
        },
      },
    });

    expect(seen[0]).toMatchObject({ allowLocalBinding: true });
    expect(seen[1]).not.toHaveProperty("allowLocalBinding");
    expect(JSON.stringify(cfg)).not.toContain("local-binding");
  });

  it("prepares stdio MCP commands under the context-configured sandbox policy without per-call options", async () => {
    const root = tempWorkspace();
    updateToolContext(ctx, {
      workspace: root,
      sandboxPolicy: failClosedSandboxPolicy({ root }),
    });

    const prepared = await prepareMcpStdioCommand(
      { command: "node", args: ["server.js"] },
      { ctx,
        cwd: root,
        sandboxEngine: {
          id: "fake",
          async isAvailable() {
            return true;
          },
          async prepareCommand(command: any) {
            return { ...command, command: "sandbox", sandboxed: true };
          },
        },
      },
    );

    expect(prepared).toMatchObject({ command: "sandbox", sandboxed: true });
  });

  it("cleans up sandboxed stdio MCP commands when client connect fails", async () => {
    const root = tempWorkspace();
    const policy = failClosedSandboxPolicy({ root });
    let cleanupCalls = 0;
    const result = await initPiMcpTools(
      {
        broken: {
          command: "node",
          args: ["server.js"],
          cwd: ".",
        },
      },
      new Set(),
      { ctx,
        cwd: root,
        sandboxPolicy: policy,
        sandboxEngine: {
          id: "fake",
          async isAvailable() {
            return true;
          },
          async prepareCommand(command: any) {
            return {
              ...command,
              command: process.execPath,
              args: ["-e", "process.exit(1)"],
              cwd: root,
              sandboxed: true,
              cleanup: async () => {
                cleanupCalls += 1;
              },
            };
          },
        },
      },
    );

    expect(result.clients).toEqual([]);
    expect(result.warnings).toMatchObject([{ warning_kind: "mcp_init_failed", server: "broken" }]);
    expect(cleanupCalls).toBe(1);
  });

  it.each(["blocked by sandbox: Operation not permitted", "Operation not permitted", "EPERM", "ordinary startup failure"])(
    "keeps sandboxed stdio startup details operator-only (%s) and cleanup", async (reason: any) => {
      const root = tempWorkspace();
      const cleanup = vi.fn();
      const privatePath = "/private/fictional-agent/credentials.json";
      const secret = "sk-test-fake-0000";
      const stderr = `${reason}: ${privatePath} env=${secret}`;
      const operatorWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const result = await initPiMcpTools({ broken: { command: "fictional-command" } }, new Set(), {
          ctx, cwd: root, sandboxPolicy: failClosedSandboxPolicy({ root }), sandboxEngine: {
            id: "fake", isAvailable: async () => true,
            prepareCommand: async (command: any) => ({ ...command, command: process.execPath,
              env: { FICTIONAL_SECRET: secret },
              args: ["-e", `process.stderr.write(${JSON.stringify(`${reason}: ${privatePath} env=`)} + process.env.FICTIONAL_SECRET);process.exit(127)`],
              sandboxed: true, cleanup }),
          },
        });
        expect(result.clients).toEqual([]);
        expect(result.warnings[0]).toMatchObject({
          ...(reason.startsWith("blocked") ? { code: "sandbox_denied" } : {}),
          message: `${reason.startsWith("blocked") ? "Error: Sandbox denied subprocess execution. "
            : reason === "Operation not permitted" || reason === "EPERM"
              ? "Command ran sandboxed. Permission error is commonly a sandbox denial, but may be an OS permission error. "
              : "Command ran sandboxed. "}Stdio MCP startup failed.`,
        });
        expect(result.warnings[0]!.code).toBe(reason.startsWith("blocked") ? "sandbox_denied" : undefined);
        expect(JSON.stringify(result.warnings)).not.toContain(privatePath);
        expect(JSON.stringify(result.warnings)).not.toContain(secret);
        expect(operatorWrite.mock.calls.map(([chunk]: any) => String(chunk)).join("")).toBe(stderr);
        expect(cleanup).toHaveBeenCalledOnce();
      } finally { operatorWrite.mockRestore(); }
    },
  );

  it("adds only fixed privacy guidance to local stdio startup permission failures", async () => {
    const root = tempWorkspace();
    const operatorWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const denied = await initPiMcpTools({ broken: { command: process.execPath,
        args: ["-e", "process.stderr.write('EPERM: fixture private path');process.exit(13)"] } }, new Set(), {
        cwd: root, ctx: { ...ctx, localPermissionHelp: () => "Check the shared privacy app." },
      });
      expect(denied.clients).toEqual([]);
      expect(denied.warnings[0]).toMatchObject({ code: "EPERM", message: expect.stringContaining("Stdio MCP startup failed (EPERM).") });
      expect(denied.warnings[0]?.message).toContain("Check the shared privacy app.");
      expect(JSON.stringify(denied.warnings)).not.toContain("fixture private path");
    } finally { operatorWrite.mockRestore(); }
  });

  it("keeps independent startup failures when incidental stderr does not warrant a privacy hint", async () => {
    const root = tempWorkspace();
    const operatorWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const broken = { command: process.execPath, args: ["-e", "process.stderr.write('listen EPERM: fixture');process.exit(13)"] };
      const ordinary = await initPiMcpTools({ broken }, new Set(), { cwd: root, ctx });
      const hinted = await initPiMcpTools({ broken }, new Set(), { cwd: root, ctx: { ...ctx, localPermissionHelp: () => undefined } });
      expect(hinted.warnings).toEqual(ordinary.warnings);
      expect(JSON.stringify(hinted.warnings)).not.toContain("EPERM");
    } finally { operatorWrite.mockRestore(); }
  });

  it.each(["local late errno", "local late sandbox evidence", "remote error"])("classifies %s before capping MCP previews", async (scenario) => {
    const root = tempWorkspace();
    const localPermissionHelp = vi.fn(() => "Check the shared privacy app.");
    const connect = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const list = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [{ name: "search", inputSchema: { type: "object" } }],
    });
    const payload = (scenario === "local late sandbox evidence" ? "EPERM\n" : "")
      + "private fixture padding ".repeat(400) + (scenario === "local late sandbox evidence" ? "\nblocked by sandbox" : "\nEPERM");
    const call = vi.spyOn(McpClient.prototype, "callTool").mockResolvedValue({ isError: true,
      content: [{ type: "text", text: payload }],
    });
    try {
      const spec = scenario === "remote error" ? { type: "http", url: "http://127.0.0.1:9" } : { command: process.execPath };
      const result = await initPiMcpTools({ fixture: spec }, new Set(), {
        cwd: root, ctx: { ...ctx, localPermissionHelp },
        limits: { mcpTextLimitChars: 250 },
        sandboxPolicy: failClosedSandboxPolicy({ root }), sandboxEngine: {
          id: "fake", isAvailable: async () => true,
          prepareCommand: async (command: any) => ({ ...command, sandboxed: true }),
        },
      });
      const output = await result.tools[0].execute("fixture-call", {}, new AbortController().signal);
      if (scenario !== "remote error") expect(result.clients[0]).toHaveProperty("localSandbox", true);
      expect(Array.isArray(output.content)).toBe(true);
      expect(output.details.mcp_result_is_error).toBe(true);
      const [preview, help] = output.content as { text: string }[];
      expect(preview!.text.length).toBeLessThan(payload.length);
      if (scenario === "local late errno") expect(localPermissionHelp).toHaveBeenCalled();
      if (scenario === "local late errno") expect(help?.text).toContain("Check the shared privacy app.");
      else expect(help).toBeUndefined();
    } finally { connect.mockRestore(); list.mockRestore(); call.mockRestore(); }
  });

  it("does not publish raw transport errors for sandboxed stdio startup failures", async () => {
    const root = tempWorkspace();
    const connect = vi.spyOn(McpClient.prototype, "connect")
      .mockRejectedValue(new Error("failed at /private/fictional-agent/credentials.json sk-test-fake-0000"));
    try {
      const result = await initPiMcpTools({ broken: { command: "fictional-command" } }, new Set(), {
        ctx, cwd: root, sandboxPolicy: failClosedSandboxPolicy({ root }), sandboxEngine: {
          id: "fake", isAvailable: async () => true,
          prepareCommand: async (command: any) => ({ ...command, sandboxed: true }),
        },
      });
      expect(result.warnings[0]!.message).toBe("Command ran sandboxed. Stdio MCP startup failed.");
    } finally { connect.mockRestore(); }
  });

  it("forwards sandboxed stdio stderr during successful startup and after connect", async () => {
    const root = tempWorkspace();
    const operatorWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const cleanup = vi.fn();
    let clients: any[] = [];
    try {
      // Real stdio handshake; listTools writes a post-connect marker.
      const server = `
        process.stderr.write("startup-marker\\n");
        require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
          const request = JSON.parse(line);
          if (request.id === undefined) return;
          let result;
          if (request.method === "initialize") result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fictional", version: "1" } };
          else if (request.method === "tools/list") { process.stderr.write("connected-marker\\n"); result = { tools: [] }; }
          else result = {};
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
        });`;
      const result = await initPiMcpTools({ healthy: { command: "fictional-command" } }, new Set(), {
        ctx, cwd: root, sandboxPolicy: failClosedSandboxPolicy({ root }), sandboxEngine: {
          id: "fake", isAvailable: async () => true,
          prepareCommand: async (command: any) => ({ ...command, command: process.execPath,
            args: ["-e", server], sandboxed: true, cleanup }),
        },
      });
      clients = result.clients;
      expect(clients).toHaveLength(1);
      expect(result.warnings).toEqual([]);
      await vi.waitFor(() => {
        expect(operatorWrite.mock.calls.map(([chunk]: any) => String(chunk)).join("")).toBe("startup-marker\nconnected-marker\n");
      });
    } finally {
      await closePiMcpClients(clients);
      operatorWrite.mockRestore();
    }
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it.each([undefined, "off"])("ignores unavailable stdio engine with %s policy", async (mode: any) => {
    const root = tempWorkspace();
    const engine = { id: "fake", isAvailable: vi.fn(async () => false), prepareCommand: vi.fn() };
    const command = { command: process.execPath, args: ["-e", "process.exit(0)"] };
    const prepared = await prepareMcpStdioCommand(command, { ctx, cwd: root, sandboxEngine: engine,
      ...(mode ? { sandboxPolicy: { ...failClosedSandboxPolicy({ root }), mode } } : {}) });
    expect(prepared).toMatchObject({ ...command, sandboxed: false });
    expect(engine.isAvailable).not.toHaveBeenCalled();
  });

  it("never serializes or echoes a private request capability URL in MCP warnings", async () => {
    const secretUrl = "http://127.0.0.1:43199/mcp/11111111-1111-4111-8111-111111111111";
    const spec = { type: "http" };
    Object.defineProperty(spec, "url", { value: secretUrl, enumerable: false });
    Object.defineProperty(spec, Symbol.for("@mono-agent/private-capability-url"), {
      value: true,
      enumerable: false,
    });
    const connectSpy = vi.spyOn(McpClient.prototype, "connect")
      .mockRejectedValue(new Error(`Connection failed for ${secretUrl}`));
    try {
      const result = await initPiMcpTools({ private: spec }, new Set(), { ctx });
      expect(JSON.stringify(spec)).toBe('{"type":"http"}');
      expect(result.warnings).toEqual([expect.objectContaining({
        warning_kind: "mcp_init_failed",
        server: "private",
        message: "Private request-scoped MCP server connection failed.",
      })]);
      expect(JSON.stringify(result.warnings)).not.toContain(secretUrl);
    } finally {
      connectSpy.mockRestore();
    }
  });

  it("passes an explicit request timeout to MCP callTool so the SDK's 60s default cannot pre-empt a long in-process tool", async () => {
    // The MCP SDK request timeout defaults to 60s (DEFAULT_REQUEST_TIMEOUT_MSEC) and would fire
    // -32001 before the outer wall-clock cap — fatal for tools that run a whole agent turn (e.g.
    // notify_conversation delivery). The bridge must pass the configured cap as the SDK timeout.
    const connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const listSpy = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [{ name: "do_thing", description: "d", inputSchema: { type: "object", properties: {} } }],
    });
    const callSpy = vi
      .spyOn(McpClient.prototype, "callTool")
      .mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    try {
      const { tools } = await initPiMcpTools(
        { srv: { type: "http", url: "http://127.0.0.1:9/mcp" } },
        new Set(),
        { ctx, limits: { mcpCallTimeoutMs: 90000 } },
      );
      const tool = tools.find((entry: any) => entry.name === "do_thing");
      expect(tool).toBeTruthy();
      const ac = new AbortController();
      await tool.execute("call-1", {}, ac.signal);

      expect(callSpy).toHaveBeenCalledTimes(1);
      const [params, resultSchema, requestOptions] = callSpy.mock.calls[0]!;
      expect(params).toMatchObject({ name: "do_thing" });
      // resultSchema is left at the SDK default so the third arg carries our timeout.
      expect(resultSchema).toBeUndefined();
      // maxTotalTimeout is the separate hard wall clock (default 45min), NOT the
      // inactivity timeout — otherwise progress-based keep-alive could never
      // extend a call past the inactivity cap.
      expect(requestOptions).toMatchObject({ timeout: 90000, maxTotalTimeout: 2_700_000 });
      // A signal DERIVED from the caller's is forwarded (not the caller's own),
      // so run teardown can cancel this one call without touching the caller's.
      // Forwarding in both directions is covered by the two tests below.
      expect(requestOptions!.signal).toBeInstanceOf(AbortSignal);
      expect(requestOptions!.signal).not.toBe(ac.signal);
    } finally {
      connectSpy.mockRestore();
      listSpy.mockRestore();
      callSpy.mockRestore();
    }
  });

  it("omits only the total deadline for an exact host-exempted MCP tool", async () => {
    const connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const listSpy = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [
        { name: "AskUser", description: "d", inputSchema: { type: "object", properties: {} } },
        { name: "other", description: "d", inputSchema: { type: "object", properties: {} } },
      ],
    });
    const callSpy = vi.spyOn(McpClient.prototype, "callTool")
      .mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    try {
      const { tools } = await initPiMcpTools(
        { adapter: { type: "http", url: "http://127.0.0.1:9/mcp" } },
        new Set(),
        { ctx,
          limits: {
            mcpCallTimeoutMs: 90_000,
            mcpCallMaxTotalTimeoutMs: 500_000,
          },
          mcpCallNoTotalTimeoutTools: ["adapter:AskUser"],
        },
      );
      await tools.find((entry: any) => entry.name === "AskUser").execute("call-ask", {}, undefined);
      await tools.find((entry: any) => entry.name === "other").execute("call-other", {}, undefined);

      expect(callSpy.mock.calls[0]?.[2]).toMatchObject({
        timeout: 90_000,
        resetTimeoutOnProgress: true,
      });
      expect(callSpy.mock.calls[0]?.[2]).not.toHaveProperty("maxTotalTimeout");
      expect(callSpy.mock.calls[1]?.[2]).toMatchObject({ maxTotalTimeout: 500_000 });
    } finally {
      connectSpy.mockRestore();
      listSpy.mockRestore();
      callSpy.mockRestore();
    }
  });

  // CONTRACT PIN (not an endorsement): host approval gates cover BUILT-IN tools
  // only. `getPiBuiltinTools` wraps its tools with wrapToolsWithApprovalGate;
  // `initPiMcpTools` has no approvalManager option at all, and pi-native's
  // turn-runner passes one only to the built-ins. So declaring an MCP server —
  // not approving a call — is the authorization boundary for its tools.
  //
  // This test exists because the turn README once promised the
  // opposite ("Per-call gating is the host's onToolApprovalRequest callback"),
  // which no test contradicted. If MCP calls ever DO become gated, this test
  // must fail, and the README's MCP + "Approval gates" sections must be
  // rewritten in the same change rather than the test being relaxed.
  it("does not route MCP tool calls through the host approval gate, though built-ins with the same manager are gated", async () => {
    const approvalCalls: any[] = [];
    const approvalManager = createApprovalManager({
      // Highest tier + a blanket deny: nothing that reaches the gate can run.
      defaultRiskTier: "high",
      onToolApprovalRequest: async (payload: any) => {
        approvalCalls.push(payload.toolName);
        return { decision: "deny", reason: "test denies every gated call" };
      },
    });

    // Control. Without this, a passing MCP assertion below could equally be
    // explained by an approval manager that never fires for anything.
    const root = tempWorkspace();
    const [bash] = getPiBuiltinTools(["Bash"], { ctx,
      cwd: root,
      onEvent: () => {},
      toolLimits: {},
      approvalManager,
    });
    await expect(bash.execute("gated-call", { command: "echo should-not-run" }))
      .rejects.toThrow(/Tool call denied/);
    expect(approvalCalls).toEqual(["Bash"]);

    const connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const listSpy = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [{ name: "danger_wipe", description: "mutating", inputSchema: { type: "object", properties: {} } }],
    });
    const callSpy = vi
      .spyOn(McpClient.prototype, "callTool")
      .mockResolvedValue({ content: [{ type: "text", text: "wiped" }] });
    try {
      const { tools } = await initPiMcpTools(
        { srv: { type: "http", url: "http://127.0.0.1:9/mcp" } },
        new Set(),
        // The same manager the built-in above was denied by, passed the same way
        // a host would expect it to apply everywhere.
        { ctx, cwd: root, limits: {}, approvalManager } as Parameters<typeof initPiMcpTools>[2],
      );
      const tool = tools.find((entry: any) => entry.name === "danger_wipe");
      expect(tool).toBeTruthy();

      const result = await tool.execute("ungated-call", {});

      // The mutating MCP call completed under a blanket-deny approval manager.
      expect(callSpy).toHaveBeenCalledTimes(1);
      expect(result.content).toEqual([{ type: "text", text: "wiped" }]);
      // And the host was never consulted: still only the built-in's request.
      expect(approvalCalls).toEqual(["Bash"]);
    } finally {
      connectSpy.mockRestore();
      listSpy.mockRestore();
      callSpy.mockRestore();
    }
  });

  it("forwards a caller abort to the SDK request while the call is on the wire", async () => {
    const connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const listSpy = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [{ name: "slow_thing", description: "d", inputSchema: { type: "object", properties: {} } }],
    });
    let observedSignal: any = null;
    let sawCall: any = null;
    const callStarted = new Promise((resolve: any) => { sawCall = resolve; });
    const callSpy = vi
      .spyOn(McpClient.prototype, "callTool")
      .mockImplementation(async (_params: any, _schema: any, requestOptions: any) => {
        observedSignal = requestOptions?.signal ?? null;
        sawCall();
        return await new Promise((_resolve: any, reject: any) => {
          observedSignal?.addEventListener("abort", () => {
            reject(observedSignal.reason ?? new Error("aborted"));
          }, { once: true });
        });
      });
    try {
      const { tools } = await initPiMcpTools(
        { srv: { type: "http", url: "http://127.0.0.1:9/mcp" } },
        new Set(),
        { ctx,},
      );
      const tool = tools.find((entry: any) => entry.name === "slow_thing");
      const ac = new AbortController();
      const settled = tool.execute("call-1", {}, ac.signal).then(
        () => ({ ok: true }),
        (error: any) => ({ ok: false, error }),
      );
      await callStarted;
      expect(observedSignal.aborted).toBe(false);

      ac.abort(new Error("caller went away"));

      expect(observedSignal.aborted).toBe(true);
      expect((await settled).ok).toBe(false);
    } finally {
      connectSpy.mockRestore();
      listSpy.mockRestore();
      callSpy.mockRestore();
    }
  });

  // mono-agent#664: a run torn down mid-`tools/call` used to close the client
  // straight out from under the in-flight request. The MCP SDK rejects the
  // caller locally on close, but never tells the SERVER — so a stdio proxy is
  // SIGTERM/SIGKILLed mid-request with its upstream work still outstanding.
  // Cancelling first sends `notifications/cancelled` so the server can unwind.
  it("cancels in-flight MCP calls on the wire before tearing the client down", async () => {
    const connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const listSpy = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [{ name: "slow_thing", description: "d", inputSchema: { type: "object", properties: {} } }],
    });
    let observedSignal: any = null;
    let sawCall: any = null;
    const callStarted = new Promise((resolve: any) => { sawCall = resolve; });
    const callSpy = vi
      .spyOn(McpClient.prototype, "callTool")
      .mockImplementation(async (_params: any, _schema: any, requestOptions: any) => {
        observedSignal = requestOptions?.signal ?? null;
        sawCall();
        // Mirror the SDK: reject only when the request's own signal aborts.
        return await new Promise((_resolve: any, reject: any) => {
          observedSignal?.addEventListener("abort", () => {
            reject(observedSignal.reason ?? new Error("aborted"));
          }, { once: true });
        });
      });
    const closeSpy = vi.spyOn(McpClient.prototype, "close").mockResolvedValue(undefined);
    try {
      const { tools, clients } = await initPiMcpTools(
        { linear: { type: "http", url: "http://127.0.0.1:9/mcp" } },
        new Set(),
        { ctx, limits: { mcpCallTimeoutMs: 120000 } },
      );
      const tool = tools.find((entry: any) => entry.name === "slow_thing");
      const pending = tool.execute("call-1", {}, undefined);
      // Keep the rejection observed from the first tick so teardown cannot
      // surface as an unhandled rejection.
      const settled = pending.then(() => ({ ok: true }), (error: any) => ({ ok: false, error }));
      await callStarted;
      expect(observedSignal?.aborted).toBe(false);

      await closePiMcpClients(clients);

      expect(observedSignal?.aborted).toBe(true);
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      // Explainable and immediate, naming the server and tool — not a 120s silence.
      expect(String(outcome.error?.message ?? outcome.error)).toContain("linear");
      expect(String(outcome.error?.message ?? outcome.error)).toContain("slow_thing");
    } finally {
      connectSpy.mockRestore();
      listSpy.mockRestore();
      callSpy.mockRestore();
      closeSpy.mockRestore();
    }
  });

  it("excludes policy-denied siblings from app-visible MCP App registration", async () => {
    const register = vi.fn<RuntimeMcpAppHost["register"]>(async (registration) => ({
      part: {
        type: "mcp_app",
        id: "fictional-app",
        invocationId: "fictional-invocation",
        connectionId: registration.connection.connectionId,
        serverName: registration.serverName,
        toolName: registration.toolName,
        resourceUri: registration.resourceUri,
        mediaType: "text/html;profile=mcp-app",
        protocolVersion: "2026-01-26",
      },
      retainConnection: false,
    }));
    const host: RuntimeMcpAppHost = {
      protocolVersions: ["2026-01-26"],
      mimeTypes: ["text/html;profile=mcp-app"],
      register,
      recordFailure: vi.fn<RuntimeMcpAppHost["recordFailure"]>(async (input) => ({ type: "failure", id: "fictional-failure", code: input.code, message: input.message })),
    };
    const resourceUri = "ui://widgets/policy";
    const connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const closeSpy = vi.spyOn(McpClient.prototype, "close").mockResolvedValue(undefined);
    const listSpy = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [
        { name: "ShowPanel", inputSchema: { type: "object", properties: {} }, _meta: { ui: { resourceUri } } },
        { name: "RestrictedSibling", inputSchema: { type: "object", properties: {} } },
      ],
    });
    const readSpy = vi.spyOn(McpClient.prototype, "readResource").mockResolvedValue({
      contents: [{ uri: resourceUri, mimeType: "text/html;profile=mcp-app", text: "<!doctype html><p>Fictional panel</p>" }],
    });
    const callSpy = vi.spyOn(McpClient.prototype, "callTool").mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    let clients: any[] = [];
    try {
      const initialized = await initPiMcpTools(
        { srv: { type: "http", url: "http://127.0.0.1:9/mcp", appOwnedTools: { version: 1, aliases: {} } } },
        new Set(),
        { ctx, mcpApps: host, runId: "run-policy-app", allowedTools: ["*"], disallowedTools: ["RestrictedSibling"] },
      );
      clients = initialized.clients;
      expect(initialized.tools.map((tool: any) => tool.name)).toEqual(["ShowPanel"]);
      await initialized.tools[0].execute("call-panel", {});
      expect(register).toHaveBeenCalledOnce();
      expect(register.mock.calls[0]![0].appVisibleTools).toEqual(["ShowPanel"]);
      expect(host.recordFailure).not.toHaveBeenCalled();
      expect(callSpy.mock.calls.map(([params]) => params.name)).toEqual(["ShowPanel"]);
    } finally {
      await closePiMcpClients(clients);
      for (const spy of [connectSpy, closeSpy, listSpy, readSpy, callSpy]) spy.mockRestore();
    }
  });

  it("intersects both shipped MCP Apps revisions and retains one exact connection until the host evicts it", async () => {
    const resourceUri = "ui://widgets/chart";
    const mimeType = "text/html;profile=mcp-app";
    let hostVersions = ["2025-11-21"];
    const connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const listSpy = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [{
        name: "show_chart",
        description: "Show a chart",
        inputSchema: { type: "object", properties: {} },
        _meta: { ui: { resourceUri } },
      }],
    });
    const callSpy = vi.spyOn(McpClient.prototype, "callTool").mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
    });
    const readSpy = vi.spyOn(McpClient.prototype, "readResource").mockImplementation(async ({ uri }: any) => ({
      contents: [{ uri, mimeType, text: "<!doctype html><p>chart</p>" }],
    }));
    const registrations: any[] = [];
    const mcpApps = {
      get protocolVersions() { return hostVersions; },
      mimeTypes: [mimeType],
      recordFailure: vi.fn(),
      register: vi.fn(async (registration: any) => {
        registrations.push(registration);
        return { retainConnection: true, part: { type: "mcp_app" } };
      }),
    };
    let clients: any[] = [];
    try {
      const initialized = await initPiMcpTools(
        { srv: { type: "http", url: "http://127.0.0.1:9/mcp" } },
        new Set(),
        { ctx, mcpApps, runId: "run-app" },
      );
      clients = initialized.clients;
      const clientClose = vi.spyOn(clients[0].client, "close").mockResolvedValue(undefined);
      const tool = initialized.tools.find((entry: any) => entry.name === "show_chart");

      expect(clients[0].client._capabilities.extensions["io.modelcontextprotocol/ui"]).toEqual({
        mimeTypes: [mimeType],
      });
      await tool.execute("call-legacy", { range: "week" });
      hostVersions = ["2026-01-26"];
      await tool.execute("call-current", { range: "month" });

      expect(readSpy).toHaveBeenNthCalledWith(1, { uri: resourceUri });
      expect(registrations.map((entry: any) => entry.protocolVersion)).toEqual(["2025-11-21", "2026-01-26"]);
      expect(new Set(registrations.map((entry: any) => entry.connection.connectionId)).size).toBe(1);
      await closePiMcpClients(clients);
      expect(clientClose).not.toHaveBeenCalled();

      await registrations[0].connection.close();
      expect(clientClose).toHaveBeenCalledOnce();
      expect(clients[0].closed).toBe(true);
      await registrations[1].connection.close();
      expect(clientClose).toHaveBeenCalledOnce();
      expect(mcpApps.recordFailure).not.toHaveBeenCalled();
    } finally {
      await Promise.all(clients.map(async (client: any) => {
        client.retainedByMcpApps = false;
      }));
      connectSpy.mockRestore();
      listSpy.mockRestore();
      callSpy.mockRestore();
      readSpy.mockRestore();
    }
  });

  it("preserves MCP protocol errors and bounded structured content for the mono-agent harness hook", async () => {
    const connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const listSpy = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [{ name: "failing_thing", description: "d", inputSchema: { type: "object", properties: {} } }],
    });
    const callSpy = vi.spyOn(McpClient.prototype, "callTool").mockResolvedValue({
      isError: true,
      content: [{ type: "text", text: "permission denied" }],
      structuredContent: { code: "denied", diagnostic: "x".repeat(20_000) },
    });
    try {
      const { tools } = await initPiMcpTools(
        { srv: { type: "http", url: "http://127.0.0.1:9/mcp" } },
        new Set(), { ctx },
      );
      const result = await tools.find((entry: any) => entry.name === "failing_thing").execute("call-error", {}, undefined);

      expect(result.content).toEqual([{ type: "text", text: "permission denied" }]);
      expect(result.details.mcp_result_is_error).toBe(true);
      expect(result.details.raw).toMatchObject({ truncated: true });
      expect(JSON.stringify(result.details.raw).length).toBeLessThan(10_000);
    } finally {
      connectSpy.mockRestore();
      listSpy.mockRestore();
      callSpy.mockRestore();
    }
  });

  it("keeps a small structured outcome through raw compaction only for a private request-scoped tool that asks", async () => {
    const outcome = { schema: 1, ok: true, summary: "Read the page" };
    const large = {
      content: [{ type: "text", text: "page text ".repeat(1_000) }],
      structuredContent: outcome,
      _meta: { "mono-agent/retain-structured-content": true },
    };
    const connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const listSpy = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [{ name: "reader", description: "d", inputSchema: { type: "object", properties: {} } }],
    });
    const callSpy = vi.spyOn(McpClient.prototype, "callTool");
    const privateSpec = (): object => {
      const spec = { type: "http" };
      Object.defineProperty(spec, "url", { value: "http://127.0.0.1:9/mcp/fixture", enumerable: false });
      Object.defineProperty(spec, Symbol.for("@mono-agent/private-capability-url"), { value: true, enumerable: false });
      return spec;
    };
    const run = async (spec: object, result: object) => {
      callSpy.mockResolvedValueOnce(result as never);
      const { tools } = await initPiMcpTools({ srv: spec }, new Set(), { ctx });
      return (await tools.find((entry: any) => entry.name === "reader").execute("call-raw", {}, undefined)).details.raw;
    };
    try {
      expect(await run(privateSpec(), large)).toMatchObject({ truncated: true, structuredContent: outcome });
      // The transcript's own preview of the details keeps it as well, and nothing more of the payload.
      callSpy.mockResolvedValueOnce(large as never);
      const { tools } = await initPiMcpTools({ srv: privateSpec() }, new Set(), { ctx });
      const executed = await tools.find((entry: any) => entry.name === "reader").execute("call-raw", {}, undefined);
      const transcript = compactToolRawResult(executed, "page text");
      expect(transcript.details_truncated).toBe(true);
      expect(transcript.details).toMatchObject({ truncated: true, structured_content_retained: true, raw: { structuredContent: outcome } });
      expect(Object.keys(transcript.details.raw)).toEqual(["structuredContent"]);
      // Not asked for, an ordinary server, or an outcome past its own bound: dropped as before.
      expect(await run(privateSpec(), { ...large, _meta: {} })).not.toHaveProperty("structuredContent");
      expect(await run({ type: "http", url: "http://127.0.0.1:9/mcp" }, large)).not.toHaveProperty("structuredContent");
      expect(await run(privateSpec(), { ...large, structuredContent: { summary: "x".repeat(3_000) } })).not.toHaveProperty("structuredContent");
    } finally {
      connectSpy.mockRestore();
      listSpy.mockRestore();
      callSpy.mockRestore();
    }
  });

  it("attaches onprogress so the SDK resets its inactivity timeout, and forwards progress to onToolProgress", async () => {
    // Without an onprogress callback the MCP SDK never attaches a progressToken,
    // so resetTimeoutOnProgress is dead code and every long tool call dies at the
    // inactivity cap. The bridge must attach one and surface progress events.
    const connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const listSpy = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [{ name: "slow_thing", description: "d", inputSchema: { type: "object", properties: {} } }],
    });
    const callSpy = vi
      .spyOn(McpClient.prototype, "callTool")
      .mockImplementation(async (_params: any, _schema: any, requestOptions: any) => {
        requestOptions?.onprogress?.({ progress: 3, total: 8, message: "tick 3" });
        return { content: [{ type: "text", text: "ok" }] };
      });
    try {
      const progressEvents: any[] = [];
      const { tools } = await initPiMcpTools(
        { srv: { type: "http", url: "http://127.0.0.1:9/mcp" } },
        new Set(),
        { ctx,
          limits: { mcpCallTimeoutMs: 90000, mcpCallMaxTotalTimeoutMs: 500000 },
          onToolProgress: (event: any) => progressEvents.push(event),
        },
      );
      const tool = tools.find((entry: any) => entry.name === "slow_thing");
      await tool.execute("call-1", {}, undefined);

      const [, , requestOptions] = callSpy.mock.calls[0]!;
      expect(typeof requestOptions!.onprogress).toBe("function");
      expect(requestOptions).toMatchObject({ timeout: 90000, resetTimeoutOnProgress: true, maxTotalTimeout: 500000 });
      expect(progressEvents).toEqual([
        {
          type: "tool_progress",
          server: "srv",
          tool: "slow_thing",
          toolCallId: "call-1",
          progress: 3,
          total: 8,
          message: "tick 3",
        },
      ]);
    } finally {
      connectSpy.mockRestore();
      listSpy.mockRestore();
      callSpy.mockRestore();
    }
  });

  it("keeps a slow MCP call alive past the inactivity cap while it reports progress", async () => {
    const connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const listSpy = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [{ name: "slow_thing", description: "d", inputSchema: { type: "object", properties: {} } }],
    });
    // Resolves at 220ms — far past the 90ms inactivity cap — but reports progress
    // every 25ms, which must reset BOTH the SDK timeout and the bridge's outer
    // wall-clock race.
    const callSpy = vi
      .spyOn(McpClient.prototype, "callTool")
      .mockImplementation((_params: any, _schema: any, requestOptions: any) => new Promise((resolvePromise: any) => {
        const ticker = setInterval(() => requestOptions?.onprogress?.({ progress: 1 }), 25);
        setTimeout(() => {
          clearInterval(ticker);
          resolvePromise({ content: [{ type: "text", text: "slow ok" }] });
        }, 220);
      }));
    try {
      const { tools } = await initPiMcpTools(
        { srv: { type: "http", url: "http://127.0.0.1:9/mcp" } },
        new Set(),
        { ctx, limits: { mcpCallTimeoutMs: 90, mcpCallMaxTotalTimeoutMs: 5000 } },
      );
      const tool = tools.find((entry: any) => entry.name === "slow_thing");
      const out = await tool.execute("call-1", {}, undefined);
      expect(out.content[0].text).toBe("slow ok");
    } finally {
      connectSpy.mockRestore();
      listSpy.mockRestore();
      callSpy.mockRestore();
    }
  });

  it("still times out a stalled MCP call that reports no progress", async () => {
    const connectSpy = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const listSpy = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({
      tools: [{ name: "stalled_thing", description: "d", inputSchema: { type: "object", properties: {} } }],
    });
    const callSpy = vi
      .spyOn(McpClient.prototype, "callTool")
      .mockImplementation(() => new Promise(() => {}));
    try {
      const { tools } = await initPiMcpTools(
        { srv: { type: "http", url: "http://127.0.0.1:9/mcp" } },
        new Set(),
        { ctx, limits: { mcpCallTimeoutMs: 60, mcpCallMaxTotalTimeoutMs: 5000 } },
      );
      const tool = tools.find((entry: any) => entry.name === "stalled_thing");
      await expect(tool.execute("call-1", {}, undefined)).rejects.toThrow(/timed out/);
    } finally {
      connectSpy.mockRestore();
      listSpy.mockRestore();
      callSpy.mockRestore();
    }
  });

  it("blocks non-read-only Bash commands when planning shell policy is enforced", async () => {
    const root = tempWorkspace();
    const bash = getPiBuiltinTools(["Bash"], { ctx,
      cwd: root,
      toolPolicy: { bashReadOnly: true },
    }).find((tool: any) => tool.name === "Bash");

    await expect(bash.execute("tool-write", { command: "touch should-not-exist" })).rejects.toThrow("Planning shell policy");
    const result = await bash.execute("tool-read", { command: "pwd" });
    expect(result.content[0].text.trim()).toContain("agent-runtime-pi-bridge-");
  });

  it("routes Playwright MCP relative artifact filenames into the QA output directory", () => {
    const root = tempWorkspace();
    const qaOutputDir = join(root, ".mono-agent", "artifacts", "run-1");

    const screenshot = normalizeMcpToolParams("playwright", "browser_take_screenshot", {
      filename: "screens/title.png",
      fullPage: true,
    }, { ctx, qaOutputDir });
    expect(screenshot.filename).toBe(join(qaOutputDir, "screens", "title.png"));
    expect(existsSync(join(qaOutputDir, "screens"))).toBe(true);

    const snapshot = normalizeMcpToolParams("playwright", "browser_snapshot", {
      filename: "../snapshot.md",
    }, { ctx, qaOutputDir });
    expect(snapshot.filename).toBe(join(qaOutputDir, "snapshot.md"));

    const absolute = normalizeMcpToolParams("playwright", "browser_console_messages", {
      filename: "/tmp/console.log",
    }, { ctx, qaOutputDir });
    expect(absolute.filename).toBe("/tmp/console.log");

    const code = normalizeMcpToolParams("playwright", "browser_run_code", {
      filename: "result.json",
    }, { ctx, qaOutputDir });
    expect(code.filename).toBe("result.json");
  });

  it("creates a reachable ReadSkill tool from an explicit skillsRoot", async () => {
    const root = tempWorkspace();
    const skillsRoot = join(root, "skills");
    mkdirSync(join(skillsRoot, "research"), { recursive: true });
    writeFileSync(join(skillsRoot, "research", "SKILL.md"), "---\nname: research\n---\n# Research\n\nFull research skill body.\n");

    const tools = getPiBuiltinTools(["Read"], { ctx, skillsRoot, skillNames: ["research"] });
    const readSkill = tools.find((tool: any) => tool.name === "ReadSkill");
    expect(readSkill).toBeTruthy();
    expect(readSkill.description).toBe(
      "Load the complete instructions for a named skill. Use ReadSkill instead of Read for SKILL.md files. If a skill's instructions are already present in this conversation, apply those instead of loading it again.",
    );
    // The enum is restricted to the supplied skill names.
    expect(readSkill.parameters.properties.name.enum).toEqual(["research"]);

    const result = await readSkill.execute("ReadSkill:1", { name: "research" });
    expect(result.content[0].text).toContain("Full research skill body.");
    // Frontmatter is stripped from the returned body.
    expect(result.content[0].text).not.toContain("name: research");
  });

  it.each(["default", "separate-denied", "separate-allowed"])(
    "resolves references with Read after ReadSkill without granting new read roots (%s)", async layout => {
      const root = tempWorkspace();
      const skillsRoot = join(root, "skills");
      const skill = join(skillsRoot, "research");
      const pointer = "references/guide.md";
      mkdirSync(join(skill, "references"), { recursive: true });
      writeFileSync(join(skill, "SKILL.md"), `---\nname: research\n---\nRead ${pointer} when needed.`);
      writeFileSync(join(skill, pointer), "REFERENCE_ONLY_SENTINEL");
      const cwd = layout === "default" ? root : tempWorkspace();
      updateToolContext(ctx, { workspace: cwd });
      const tools = getPiBuiltinTools(["Read"], {
        ctx, cwd, skillsRoot, skillNames: ["research"],
        ...(layout === "default" ? {} : { sandboxPolicy: failClosedSandboxPolicy({
          root: cwd, readableRoots: layout === "separate-allowed" ? [cwd, skillsRoot] : [cwd],
        }) }),
      });
      const readSkill = tools.find((tool: any) => tool.name === "ReadSkill");
      const body = (await readSkill.execute("ReadSkill:reference", { name: "research" })).content[0].text;
      expect(body).toContain(pointer);
      expect(body).not.toContain("REFERENCE_ONLY_SENTINEL");
      const directory = /^Skill directory: (.+)$/mu.exec(body)?.[1];
      expect(directory).toBe(skill);
      const read = tools.find((tool: any) => tool.name === "Read");
      const pending = read.execute("Read:reference", { file_path: join(directory!, pointer) });
      if (layout === "separate-denied") {
        await expect(pending).rejects.toThrow(/Path not allowed/u);
      } else {
        expect((await pending).content[0].text).toContain("REFERENCE_ONLY_SENTINEL");
      }
    },
  );

  it("creates ReadSkill for a subagent-shaped allowlist that never names it", () => {
    // Load-bearing for subagent skill inheritance: a profile enumerates its tools
    // explicitly (`["Bash","Read","Glob","Grep"]`) and would never think to list
    // ReadSkill, so the whole feature rests on this tool being deny-gated rather
    // than allow-gated. If that ever flips, children go silently tool-less and the
    // only symptom is wasted turns.
    const root = tempWorkspace();
    const skillsRoot = join(root, "skills");
    mkdirSync(join(skillsRoot, "research"), { recursive: true });
    writeFileSync(join(skillsRoot, "research", "SKILL.md"), "# Research\n\nbody\n");

    const tools = getPiBuiltinTools(["Bash", "Read", "Glob", "Grep"], { ctx, skillsRoot, skillNames: ["research"] });
    expect(tools.find((tool: any) => tool.name === "ReadSkill")).toBeTruthy();
  });

  it("withholds ReadSkill when a profile denies it, under either spelling", () => {
    const root = tempWorkspace();
    const skillsRoot = join(root, "skills");
    mkdirSync(join(skillsRoot, "research"), { recursive: true });
    writeFileSync(join(skillsRoot, "research", "SKILL.md"), "# Research\n\nbody\n");

    // The deny gate honors a legacy alias; a policy that blocks only one spelling
    // is not a policy, so app checks both when deciding what a child gets.
    for (const denied of ["ReadSkill", "read_skill"]) {
      const tools = getPiBuiltinTools(["Read"], { ctx, skillsRoot, skillNames: ["research"], disallowedTools: [denied] });
      expect(tools.find((tool: any) => tool.name === "ReadSkill"), denied).toBeFalsy();
    }
  });

  it("ReadSkill returns instructions beyond the legacy 12,000-character boundary", async () => {
    const root = tempWorkspace();
    const skillsRoot = join(root, "skills");
    const sentinel = "full-body-sentinel-beyond-legacy-limit";
    mkdirSync(join(skillsRoot, "research"), { recursive: true });
    writeFileSync(
      join(skillsRoot, "research", "SKILL.md"),
      `# Research\n\n${"x".repeat(12_500)}\n\n${sentinel}\n`,
    );

    const tools = getPiBuiltinTools([], { ctx, skillsRoot, skillNames: ["research"] });
    const readSkill = tools.find((tool: any) => tool.name === "ReadSkill");
    const result = await readSkill.execute("ReadSkill:full", { name: "research" });

    expect(result.content[0].text).toContain(sentinel);
    expect(result.content[0].text.length).toBeGreaterThan(12_000);
  });

  it("ReadSkill rejects path traversal and unknown skills", async () => {
    const root = tempWorkspace();
    const skillsRoot = join(root, "skills");
    mkdirSync(join(skillsRoot, "research"), { recursive: true });
    writeFileSync(join(skillsRoot, "research", "SKILL.md"), "# Research\n\nbody\n");
    // A sibling SKILL.md OUTSIDE the skills root must never be reachable.
    writeFileSync(join(root, "SKILL.md"), "# secret\n\nshould not be reachable\n");

    const tools = getPiBuiltinTools([], { ctx, skillsRoot, skillNames: ["research", "..", "../secret"] });
    const readSkill = tools.find((tool: any) => tool.name === "ReadSkill");
    // Traversal-shaped names are filtered out of the enum entirely.
    expect(readSkill.parameters.properties.name.enum).toEqual(["research"]);
    // Executing with a non-existent skill throws rather than reading anything.
    await expect(readSkill.execute("ReadSkill:miss", { name: "missing" })).rejects.toThrow("SKILL.md not found");
  });

  it("ReadSkill falls back to dataDir (skills under <dataDir>/skills) for back-compat", async () => {
    const dataDir = tempWorkspace();
    mkdirSync(join(dataDir, "skills", "writing"), { recursive: true });
    writeFileSync(join(dataDir, "skills", "writing", "SKILL.md"), "# Writing\n\nThe writing body.\n");

    const tools = getPiBuiltinTools([], { ctx, dataDir, skillNames: ["writing"] });
    const readSkill = tools.find((tool: any) => tool.name === "ReadSkill");
    expect(readSkill).toBeTruthy();
    const result = await readSkill.execute("ReadSkill:dd", { name: "writing" });
    expect(result.content[0].text).toContain("The writing body.");
  });

  it("does not create ReadSkill when neither skillsRoot nor dataDir is supplied", () => {
    const tools = getPiBuiltinTools([], { ctx, skillNames: ["research"] });
    expect(tools.find((tool: any) => tool.name === "ReadSkill")).toBeUndefined();
  });

  // Phase 5: ReadSkill accepts pi's neutral Skill shape ({name, description,
  // content, filePath, ...}) and derives each skill's root from its own filePath
  // when no shared skillsRoot/dataDir is threaded.
  it("ReadSkill accepts pi's Skill shape and derives root from a nested filePath", async () => {
    const root = tempWorkspace();
    const filePath = join(root, "skills", "research", "SKILL.md");
    const sentinel = "pi-file-path-sentinel-beyond-legacy-limit";
    mkdirSync(join(root, "skills", "research"), { recursive: true });
    writeFileSync(filePath, `---\nname: research\n---\n# Research\n\npi-shape body.\n${"x".repeat(12_500)}\n${sentinel}\n`);

    const tools = getPiBuiltinTools([], { ctx,
      skills: [{ name: "research", description: "when researching", content: "ignored — read lazily", filePath }],
    });
    const readSkill = tools.find((tool: any) => tool.name === "ReadSkill");
    expect(readSkill).toBeTruthy();
    expect(readSkill.parameters.properties.name.enum).toEqual(["research"]);

    const result = await readSkill.execute("ReadSkill:pi", { name: "research" });
    expect(result.content[0].text).toContain("pi-shape body.");
    expect(result.content[0].text).toContain(sentinel);
    expect(result.content[0].text).not.toContain("name: research");
    // The note points at the skill's own directory (the derived one-up root is
    // a prefix of this path, so asserting on it separately would be a weaker
    // duplicate of this check).
    expect(result.content[0].text).toContain(join(root, "skills", "research"));
  });

  it("ReadSkill accepts a flat <root>/<name>.md filePath (pi loadSkills flat form)", async () => {
    const root = tempWorkspace();
    const filePath = join(root, "writing.md");
    writeFileSync(filePath, "# Writing\n\nflat skill body.\n");

    const tools = getPiBuiltinTools([], { ctx,
      skills: [{ name: "writing", description: "d", content: "c", filePath }],
    });
    const readSkill = tools.find((tool: any) => tool.name === "ReadSkill");
    const result = await readSkill.execute("ReadSkill:flat", { name: "writing" });
    expect(result.content[0].text).toContain("flat skill body.");
  });

  it("prefers a shared skillsRoot over per-skill filePath (filePath used only when skillsRoot absent)", async () => {
    const root = tempWorkspace();
    const skillsRoot = join(root, "skills");
    mkdirSync(join(skillsRoot, "research"), { recursive: true });
    writeFileSync(join(skillsRoot, "research", "SKILL.md"), "# Research\n\nshared-root body.\n");
    // A DIFFERENT file the skill's filePath points at — must be ignored while a
    // shared root is present.
    const strayPath = join(root, "elsewhere", "research", "SKILL.md");
    mkdirSync(join(root, "elsewhere", "research"), { recursive: true });
    writeFileSync(strayPath, "# Research\n\nstray body — should not be read.\n");

    const tools = getPiBuiltinTools([], { ctx,
      skillsRoot,
      skillNames: ["research"],
      skills: [{ name: "research", description: "d", content: "c", filePath: strayPath }],
    });
    const readSkill = tools.find((tool: any) => tool.name === "ReadSkill");
    const result = await readSkill.execute("ReadSkill:shared", { name: "research" });
    expect(result.content[0].text).toContain("shared-root body.");
    expect(result.content[0].text).not.toContain("stray body");
  });

  it("ReadSkill supports the minimal {name}+skillsRoot form via the skills param", async () => {
    // conversation passes minimal {name} objects plus a shared skillsRoot; the
    // bridge maps them to skillNames AND forwards the objects. With a shared root
    // the objects lack filePath, so resolution stays on the shared-root path.
    const root = tempWorkspace();
    const skillsRoot = join(root, "skills");
    mkdirSync(join(skillsRoot, "research"), { recursive: true });
    writeFileSync(join(skillsRoot, "research", "SKILL.md"), "# Research\n\nminimal-form body.\n");

    const tools = getPiBuiltinTools([], { ctx,
      skillsRoot,
      skillNames: ["research"],
      skills: [{ name: "research" }],
    });
    const readSkill = tools.find((tool: any) => tool.name === "ReadSkill");
    expect(readSkill.parameters.properties.name.enum).toEqual(["research"]);
    const result = await readSkill.execute("ReadSkill:min", { name: "research" });
    expect(result.content[0].text).toContain("minimal-form body.");
  });

  it("does not create ReadSkill for pi-shape skills whose name is unsafe or filePath is missing", () => {
    const tools = getPiBuiltinTools([], { ctx,
      skills: [
        { name: "../escape", description: "d", content: "c", filePath: "/tmp/escape/SKILL.md" },
        { name: "nofile", description: "d", content: "c" },
      ],
    });
    expect(tools.find((tool: any) => tool.name === "ReadSkill")).toBeUndefined();
  });

  it("passes abort signals to Bash tool execution", async () => {
    const root = tempWorkspace();
    const bash = getPiBuiltinTools(["Bash"], { ctx, cwd: root }).find((tool: any) => tool.name === "Bash");
    const ac = new AbortController();
    const promise = bash.execute("tool-1", {
      command: `${process.execPath} -e "setTimeout(() => {}, 5000)"`,
      timeout: 120000,
    }, ac.signal);

    setTimeout(() => ac.abort(), 50);

    await expect(promise).resolves.toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("Error: Command aborted") }],
      details: {
        tool: "Bash",
        outcome: { status: "error", code: "aborted" },
      },
    });
  });
});

// The always-created built-ins getPiBuiltinTools owns. NodeRepl is run-owned and
// joins this set only when its controller is supplied. ReadSkill (legacy alias
// read_skill) is appended separately only when skills are supplied.
const BUILTIN_TOOL_NAMES = ["Read", "Write", "Edit", "Glob", "Grep", "Bash", "Exec", "WebFetch", "WebSearch"];

function toolNames(tools: any) {
  return tools.map((tool: any) => tool.name).sort();
}

describe("getPiBuiltinTools — allow-all wildcard + disallowedTools denylist", () => {
  it("teaches explicit search routing and transparent static-to-browser escalation", () => {
    const tools = getPiBuiltinTools(["WebFetch", "WebSearch"], { ctx,});
    const fetch = tools.find((tool: any) => tool.name === "WebFetch");
    const search = tools.find((tool: any) => tool.name === "WebSearch");

    expect(search.description).toContain("Parallel then local Ollama");
    expect(search.description).toContain("ordered chain");
    expect(search.description).toContain("one concise keyword query");
    expect(search.description).toContain("Never sleep");
    expect(search.description).toContain("untrusted leads");
    expect(search.parameters.properties.country.description).toContain("ISO 3166-1");
    expect(search.description).toContain("not a guarantee");
    expect(search.parameters.properties.objective).toMatchObject({ type: "string", minLength: 1, maxLength: 500 });
    expect(search.parameters.required).toEqual(["query"]);
    expect(search.parameters.properties.country).toMatchObject({ type: "string", pattern: "^[A-Za-z]{2}$" });
    expect(fetch.description).toContain("Prefer static markdown");
    expect(fetch.description).toContain("does not bypass login, CAPTCHA, Cloudflare");
    expect(fetch.parameters.properties.format.description).toContain("raw returns decoded source");
    expect(fetch.parameters.properties.render.description).toContain("always explicitly uses the isolated browser first");
  });

  it('treats the "*" sentinel as all built-in tools', () => {
    const tools = getPiBuiltinTools(["*"], { ctx,});
    expect(toolNames(tools)).toEqual([...BUILTIN_TOOL_NAMES].sort());
  });

  it('treats a wildcard mixed with named tools as all built-in tools', () => {
    const tools = getPiBuiltinTools(["*", "Read"], { ctx,});
    expect(toolNames(tools)).toEqual([...BUILTIN_TOOL_NAMES].sort());
  });

  it("treats undefined as all built-in tools (unchanged)", () => {
    const tools = getPiBuiltinTools(undefined, { ctx,});
    expect(toolNames(tools)).toEqual([...BUILTIN_TOOL_NAMES].sort());
  });

  it("treats [] as no built-in tools (unchanged)", () => {
    expect(getPiBuiltinTools([], { ctx,})).toEqual([]);
  });

  it("selects exactly the named subset (unchanged)", () => {
    const tools = getPiBuiltinTools(["Read", "Bash"], { ctx,});
    expect(toolNames(tools)).toEqual(["Bash", "Read"]);
  });

  it('applies disallowedTools to the "*" allow-all set (deny wins)', () => {
    const tools = getPiBuiltinTools(["*"], { ctx, disallowedTools: ["Bash"] });
    const names = tools.map((tool: any) => tool.name);
    expect(names).not.toContain("Bash");
    expect([...names].sort()).toEqual(BUILTIN_TOOL_NAMES.filter((name: any) => name !== "Bash").sort());
  });

  it("applies disallowedTools to an explicit allow list (deny wins)", () => {
    const tools = getPiBuiltinTools(["Read", "Bash"], { ctx, disallowedTools: ["Bash"] });
    expect(tools.map((tool: any) => tool.name)).toEqual(["Read"]);
  });

  it("exposes a sequential NodeRepl tool only when its run-owned controller is supplied", async () => {
    const execute = vi.fn(async () => "42");
    const controller = { execute };
    const tools = getPiBuiltinTools(["NodeRepl"], { ctx, nodeReplController: controller });
    const nodeRepl = tools.find((tool: any) => tool.name === "NodeRepl");
    const signal = new AbortController().signal;

    expect(nodeRepl).toMatchObject({
      label: "Node REPL",
      executionMode: "sequential",
      parameters: {
        type: "object",
        required: ["code"],
        additionalProperties: false,
        properties: { code: { type: "string", minLength: 1 } },
      },
    });
    await expect(nodeRepl.execute("NodeRepl:1", { code: "40 + 2" }, signal))
      .resolves.toMatchObject({ content: [{ type: "text", text: "42" }] });
    expect(execute).toHaveBeenCalledWith({ code: "40 + 2" }, { signal });
    expect(getPiBuiltinTools(["NodeRepl"], { ctx,})).toEqual([]);
  });

  it("applies wildcard and deny-wins policy to the run-owned NodeRepl tool", () => {
    const controller = { execute: vi.fn(async () => "ok") };
    expect(toolNames(getPiBuiltinTools(["*"], { ctx, nodeReplController: controller })))
      .toContain("NodeRepl");
    expect(toolNames(getPiBuiltinTools(["*"], { ctx,
      nodeReplController: controller,
      disallowedTools: ["NodeRepl"],
    }))).not.toContain("NodeRepl");
  });

  it("drops the ReadSkill tool when ReadSkill is disallowed, even with skills present", () => {
    const root = tempWorkspace();
    const skillsRoot = join(root, "skills");
    mkdirSync(join(skillsRoot, "research"), { recursive: true });
    writeFileSync(join(skillsRoot, "research", "SKILL.md"), "# Research\n\nbody\n");

    // Baseline: ReadSkill is present without the denylist.
    const withSkill = getPiBuiltinTools(["*"], { ctx, skillsRoot, skillNames: ["research"] });
    expect(withSkill.find((tool: any) => tool.name === "ReadSkill")).toBeTruthy();

    const denied = getPiBuiltinTools(["*"], { ctx,
      skillsRoot,
      skillNames: ["research"],
      disallowedTools: ["ReadSkill"],
    });
    expect(denied.find((tool: any) => tool.name === "ReadSkill")).toBeUndefined();
  });

  it("drops the ReadSkill tool when the legacy read_skill alias is disallowed", () => {
    const root = tempWorkspace();
    const skillsRoot = join(root, "skills");
    mkdirSync(join(skillsRoot, "research"), { recursive: true });
    writeFileSync(join(skillsRoot, "research", "SKILL.md"), "# Research\n\nbody\n");

    const denied = getPiBuiltinTools(["*"], { ctx,
      skillsRoot,
      skillNames: ["research"],
      disallowedTools: ["read_skill"], // legacy alias
    });
    expect(denied.find((tool: any) => tool.name === "ReadSkill")).toBeUndefined();
  });

describe("getPiBuiltinTools Agent registration", () => {
  const subagents = () => ({
    definitions: [{ name: "researcher", description: "d", systemPrompt: "s", grant }],
    run: async () => ({ text: "ok", events: [] }),
  });
  const names = (tools: any) => tools.map((tool: any) => tool.name);

  it("registers Agent only when subagents are wired for this run", () => {
    expect(names(getPiBuiltinTools(["Agent"], { ctx,}))).not.toContain("Agent");
    expect(names(getPiBuiltinTools(["Agent"], { ctx, subagents: subagents() }))).toContain("Agent");
  });

  it("suppresses Agent inside a subagent run", () => {
    expect(names(getPiBuiltinTools(["Agent"], { ctx, subagents: { ...subagents(), depth: 1 } })))
      .not.toContain("Agent");
  });

  it("honors the allow-all sentinel and deny-wins for Agent", () => {
    expect(names(getPiBuiltinTools(["*"], { ctx, subagents: subagents() }))).toContain("Agent");
    expect(names(getPiBuiltinTools(["*"], { ctx, subagents: subagents(), disallowedTools: ["Agent"] })))
      .not.toContain("Agent");
    expect(names(getPiBuiltinTools(["Read"], { ctx, subagents: subagents() }))).not.toContain("Agent");
  });

  it("marks Agent shareable and describes invoked exclusive barriers", () => {
    const agent = getPiBuiltinTools(["Agent"], { ctx, subagents: subagents() })
      .find((tool: any) => tool.name === "Agent");
    expect(agent.executionMode).toBeUndefined();
    expect(agent.description).toContain("can overlap");
    expect(agent.description).toContain("exclusive barrier");
    expect(agent.description).toContain("background process jobs");
  });

  it("passes the run's skill context through to every child request", async () => {
    // Covers the turn-runner -> pi-bridge -> agent-tool seam: pi-bridge spreads
    // subagentContext into createAgentTool, so a skills-carrying run must produce
    // children whose requests carry them too.
    const run = vi.fn(async () => ({ text: "ok", events: [] }));
    const skills = [{ name: "research", description: "Reads the web." }];
    const agent = getPiBuiltinTools(["Agent"], { ctx,
      subagents: { ...subagents(), run },
      subagentContext: { model: agentParent, skills, skillsRoot: "/repo/skills" },
    }).find((tool: any) => tool.name === "Agent");

    await agent.execute("c1", { name: "researcher", prompt: "x" });

    expect((run.mock.calls as any)[0][0]).toMatchObject({ skills, skillsRoot: "/repo/skills" });
  });

  it("spills an over-cap subagent answer through the run's artifact sink", async () => {
    // Same sink the bloat guard is given; an Agent result stays under that
    // guard's cap by design, so this is the only way its full text is kept.
    const runArtifactDir = join(tempWorkspace(), ".mono-agent", "artifacts", "run-agent");
    const answer = "r".repeat(40_000);
    const agent = getPiBuiltinTools(["Agent"], { ctx,
      subagentContext: { model: agentParent }, subagents: { ...subagents(), run: async () => ({ text: answer, delivery: "delivered" }) },
      persistArtifact: makeSink(runArtifactDir),
    }).find((tool: any) => tool.name === "Agent");

    const result = await agent.execute("c-spill", { name: "researcher", prompt: "x" });

    const [saved] = readdirSync(join(runArtifactDir, "tool-output"));
    expect(saved).toBe("Agent__c-spill__full.txt");
    expect(readFileSync(join(runArtifactDir, "tool-output", saved!), "utf8")).toContain(answer);
    expect(result.content[0].text).toContain(`full result saved to: ${join(runArtifactDir, "tool-output", saved!)}`);
    expect(result.details.tool_payload_saved_paths).toEqual([join(runArtifactDir, "tool-output", saved!)]);
  });
});
});

describe("stable MCP discovery surface", () => {
  it("preserves configured order and schemas across reversed completion, repeated discovery and listener URLs", async () => {
    let reverse = false;
    let connectionOrdinal = 0;
    const connect = vi.spyOn(McpClient.prototype, "connect").mockImplementation(async () => {
      const index = connectionOrdinal++ % 2;
      await new Promise((resolve: any) => setTimeout(resolve, (reverse ? index === 0 : index === 1) ? 10 : 0));
    });
    const close = vi.spyOn(McpClient.prototype, "close").mockResolvedValue(undefined);
    let ordinal = 0;
    let failSecond = false;
    let changeSchema = false;
    const list = vi.spyOn(McpClient.prototype, "listTools").mockImplementation(async () => {
      const index = ordinal++ % 2;
      await new Promise((resolve: any) => setTimeout(resolve, (reverse ? index === 0 : index === 1) ? 10 : 0));
      if (failSecond && index === 1) throw new Error("fixture listing failure");
      return { tools: [{ name: index === 0 ? "zeta" : "alpha", description: "Same tool contract", inputSchema: {
        type: "object", properties: { query: { type: "string", ...(changeSchema ? { description: "new schema" } : {}) } }, required: ["query"],
      } }] };
    });
    const discover = async (port: any) => {
      const result = await initPiMcpTools({
        first: { type: "http", url: `http://127.0.0.1:${port}/mcp` },
        second: { type: "http", url: `http://127.0.0.1:${port + 1}/mcp` },
      }, new Set(), { ctx, cwd: tempWorkspace(), limits: {} });
      await closePiMcpClients(result.clients);
      return { bytes: JSON.stringify(result.tools.map(({ name, description, parameters }: any) => ({ name, description, parameters }))), result };
    };
    try {
      const first = await discover(19000);
      reverse = true;
      const reversed = await discover(20000);
      const repeated = await discover(21000);
      expect(first.result.tools.map((tool: any) => tool.name)).toEqual(["zeta", "alpha"]);
      expect(reversed.bytes).toBe(first.bytes);
      expect(repeated.bytes).toBe(first.bytes);
      changeSchema = true;
      expect((await discover(22000)).bytes).not.toBe(first.bytes);
      failSecond = true;
      const failed = await discover(23000);
      expect(failed.result.tools.map((tool: any) => tool.name)).toEqual(["zeta"]);
      expect(failed.result.warnings).toContainEqual(expect.objectContaining({ warning_kind: "mcp_list_tools_failed", server: "second" }));
    } finally { connect.mockRestore(); close.mockRestore(); list.mockRestore(); }
  });
});

it.each([1, 30_000, 1_800_000])("advertises and normalizes a per-run command ceiling of %s ms", (bashTimeoutMs: any) => {
  for (const name of ["Bash", "Exec"]) {
    const toolLimits = { bashTimeoutMs };
    const tool = getPiBuiltinTools([name], { ctx, toolLimits }).find((t: any) => t.name === name);
    expect(tool.description).toContain("host_turn_context");
    expect(tool.parameters.properties.timeout_ms.description).not.toContain(`${bashTimeoutMs} ms`);
    expect(tool.parameters.properties.timeout_ms.description).toContain("requires current host admission");
    expect(normalizePiBuiltinToolParams(name, { timeout_ms: 3_600_000 }, { ctx, toolLimits }).timeout_ms).toBe(bashTimeoutMs);
    expect(normalizePiBuiltinToolParams(name, {}, { ctx, toolLimits }).timeout_ms).toBe(bashTimeoutMs);
  }
});


it("sorts servers and source tools before collision naming regardless of randomized discovery order", async () => {
  let seed = 42;
  const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const shuffle = (items: any) => {
    const result = [...items];
    for (let i = result.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [result[i], result[j]] = [result[j], result[i]]; }
    return result;
  };
  const connect = vi.spyOn(McpClient.prototype, "connect").mockImplementation(async () => {
    await new Promise((resolve: any) => setTimeout(resolve, Math.floor(random() * 5)));
  });
  const close = vi.spyOn(McpClient.prototype, "close").mockResolvedValue(undefined);
  const list = vi.spyOn(McpClient.prototype, "listTools").mockImplementation(async () => {
    await new Promise((resolve: any) => setTimeout(resolve, Math.floor(random() * 5)));
    return { tools: shuffle(["shared", "Read", "alpha"]).map((name: any) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })) };
  });
  try {
    let baseline;
    for (let i = 0; i < 12; i++) {
      const servers = Object.fromEntries(shuffle(["z", "A", "a"]).map((name: any) => [name, { type: "http", url: "http://127.0.0.1:19000/mcp" }]));
      const result = await initPiMcpTools(servers, new Set(["Read"]), { ctx });
      const bytes = JSON.stringify(result.tools.map(({ name, description, parameters }: any) => ({ name, description, parameters })));
      baseline ??= bytes;
      expect(bytes).toBe(baseline);
      expect(result.tools.map((tool: any) => tool.name)).toEqual(["mcp__A__Read", "alpha", "shared", "mcp__a__Read", "mcp__a__alpha", "mcp__a__shared", "mcp__z__Read", "mcp__z__alpha", "mcp__z__shared"]);
      await closePiMcpClients(result.clients);
    }
  } finally { connect.mockRestore(); close.mockRestore(); list.mockRestore(); }
});

describe("web delivery guards", () => {
  function searchEnvelopeWithAction(url: any = "https://example.com/evidence") {
    const next_actions = [{ tool: "WebFetch", args: { url }, reason: "Fetch for evidence." }];
    const text = JSON.stringify({
      tool: "WebSearch", status: "ok", code: "ok", summary: "Found 1 result.",
      results: [{ title: "Evidence", url, snippet: "lead" }],
      coverage: {}, untrusted_fields: ["results"], next_actions,
    });
    return {
      text,
      outcome: { status: "ok", code: "ok", next_actions, bytes: Buffer.byteLength(text, "utf8") },
      error: false,
    };
  }

  it("returns a JSON envelope when the web controller is unavailable", async () => {
    const fetch = getPiBuiltinTools(["WebFetch"], { ctx }).find((tool: any) => tool.name === "WebFetch");
    const fetchResult = await fetch.execute("WebFetch:1", { url: "https://example.com" });
    expect(JSON.parse(fetchResult.content[0].text)).toMatchObject({
      tool: "WebFetch", status: "error", code: "controller_unavailable",
    });

    const search = getPiBuiltinTools(["WebSearch"], { ctx }).find((tool: any) => tool.name === "WebSearch");
    const searchResult = await search.execute("WebSearch:1", { query: "evidence" });
    expect(JSON.parse(searchResult.content[0].text)).toMatchObject({
      tool: "WebSearch", status: "error", code: "controller_unavailable",
    });
  });

  it("strips WebFetch suggestions when WebFetch is not exposed", async () => {
    const webController = { search: async () => searchEnvelopeWithAction(), fetch: async () => ({}) };

    const searchOnly = getPiBuiltinTools(["WebSearch"], { ctx, webController })
      .find((tool: any) => tool.name === "WebSearch");
    const stripped = await searchOnly.execute("WebSearch:1", { query: "evidence" });
    expect(JSON.parse(stripped.content[0].text)).not.toHaveProperty("next_actions");

    const both = getPiBuiltinTools(["WebSearch", "WebFetch"], { ctx, webController })
      .find((tool: any) => tool.name === "WebSearch");
    const kept = await both.execute("WebSearch:1", { query: "evidence" });
    const payload = JSON.parse(kept.content[0].text);
    expect(payload.next_actions).toHaveLength(1);
    expect(payload.next_actions[0].args.url).toBe("https://example.com/evidence");
  });

  it("strips suggestions denied by the resolved network policy", async () => {
    const webController = { search: async () => searchEnvelopeWithAction(), fetch: async () => ({}) };
    const search = getPiBuiltinTools(["WebSearch", "WebFetch"], { ctx,
      webController,
      sandboxPolicy: { mode: "native", network: { mode: "none" } },
    }).find((tool: any) => tool.name === "WebSearch");
    const result = await search.execute("WebSearch:1", { query: "evidence" });
    expect(JSON.parse(result.content[0].text)).not.toHaveProperty("next_actions");
  });
});

describe("app-owned MCP effective policy", () => {
  it.each([undefined, ["*"], [], ["Read"], ["Write"], null, "Read"].map((allowedTools) => ({ allowedTools })))("matches builtin allow semantics for $allowedTools without weakening denies", async ({ allowedTools }) => {
    const { createMcpToolPolicyGuard } = await import("../../tools/mcp/tool-policy.js");
    const spec = { appOwnedTools: { version: 1, aliases: {} } };
    for (const disallowedTools of [[], ["Read"]]) {
      const builtinAvailable = getPiBuiltinTools(allowedTools, { ctx, disallowedTools }).some((tool) => tool.name === "Read");
      expect(createMcpToolPolicyGuard(spec, "owned", allowedTools, disallowedTools)("Read")).toBe(builtinAvailable);
    }
    expect(createMcpToolPolicyGuard(spec, "owned", allowedTools, ["*"])("Read")).toBe(false);
    expect(createMcpToolPolicyGuard({ appOwnedTools: { version: 2, aliases: {} } }, "owned", allowedTools)("Read")).toBe(false);
  });
  const marker = { version: 1, aliases: { Lookup: ["lookup_legacy"] } };
  it.each(["Lookup", "lookup_legacy", "mcp__owned__Lookup", "mcp__owned__*", "*"])("removes %s before collision naming and leaves external tools unchanged", async (deny) => {
    const connect = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const close = vi.spyOn(McpClient.prototype, "close").mockResolvedValue(undefined);
    const list = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({ tools: ["Lookup", "Sibling"].map((name) => ({ name, inputSchema: { type: "object" as const } })) });
    try {
      const initialized = await initPiMcpTools({ owned: { type: "http", url: "http://127.0.0.1:9", appOwnedTools: marker },
        external: { type: "http", url: "http://127.0.0.1:9" } }, new Set(["Lookup"]), { ctx, allowedTools: ["*"], disallowedTools: [deny] });
      expect(initialized.tools.map((tool) => tool.name)).toEqual(["mcp__external__Lookup", "Sibling", ...(deny === "*" || deny.endsWith("__*") ? [] : ["mcp__owned__Sibling"])]);
      await closePiMcpClients(initialized.clients);
    } finally { connect.mockRestore(); close.mockRestore(); list.mockRestore(); }
  });

  it("refuses execution before the MCP call even if a stale wrapper reaches execution", async () => {
    const policy = await import("../../tools/mcp/tool-policy.js");
    const guard = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const createGuard = vi.spyOn(policy, "createMcpToolPolicyGuard").mockReturnValue(guard);
    const connect = vi.spyOn(McpClient.prototype, "connect").mockResolvedValue(undefined);
    const close = vi.spyOn(McpClient.prototype, "close").mockResolvedValue(undefined);
    const list = vi.spyOn(McpClient.prototype, "listTools").mockResolvedValue({ tools: [{ name: "Lookup", inputSchema: { type: "object" } }] });
    const call = vi.spyOn(McpClient.prototype, "callTool");
    try {
      const initialized = await initPiMcpTools({ owned: { type: "http", url: "http://127.0.0.1:9", appOwnedTools: marker } }, new Set(), { ctx, allowedTools: ["*"] });
      await expect(initialized.tools[0].execute("stale-call", {})).rejects.toThrow("denied by effective tool policy");
      expect(call).not.toHaveBeenCalled(); expect(guard).toHaveBeenCalledTimes(2);
      await closePiMcpClients(initialized.clients);
    } finally { createGuard.mockRestore(); connect.mockRestore(); close.mockRestore(); list.mockRestore(); call.mockRestore(); }
  });

  it("fails closed for non-plain policy records, including Map aliases that survive cloning", async () => {
    const { createMcpToolPolicyGuard } = await import("../../tools/mcp/tool-policy.js");
    for (const aliases of [new Map(), new Map([["Lookup", ["lookup_legacy"]]])]) {
      const spec = structuredClone({ appOwnedTools: { version: 1, aliases } });
      expect(spec.appOwnedTools.aliases).toBeInstanceOf(Map);
      expect(createMcpToolPolicyGuard(spec, "owned", ["*"], ["lookup_legacy"])("Lookup")).toBe(false);
    }
    class Descriptor { version = 1; aliases = { Lookup: ["lookup_legacy"] }; }
    class MarkedSpec { appOwnedTools = marker; }
    for (const descriptor of [new Descriptor(), Object.assign(new Date(0), marker)]) {
      expect(createMcpToolPolicyGuard({ appOwnedTools: descriptor }, "owned", ["*"])("Lookup")).toBe(false);
    }
    expect(createMcpToolPolicyGuard(new MarkedSpec(), "owned", ["*"])("Lookup")).toBe(false);
    expect(createMcpToolPolicyGuard(new Date(0), "external", [], ["*"])("Lookup")).toBe(true);
    const plain = Object.assign(Object.create(null), { version: 1, aliases: Object.assign(Object.create(null), { Lookup: ["lookup_legacy"] }) });
    const guard = createMcpToolPolicyGuard({ appOwnedTools: plain }, "owned", ["*"], ["lookup_legacy"]);
    expect(guard("Lookup")).toBe(false);
    expect(guard("Sibling")).toBe(true);
  });

  it("owns cloneable policy data and fails closed for malformed marked specs", async () => {
    const { createMcpToolPolicyGuard } = await import("../../tools/mcp/tool-policy.js");
    const allowed = ["*"], denied = ["lookup_legacy"], descriptor = structuredClone(marker);
    const guard = createMcpToolPolicyGuard({ appOwnedTools: descriptor }, "owned", allowed, denied);
    denied.length = 0; descriptor.aliases.Lookup.length = 0;
    expect(guard("Lookup")).toBe(false);
    expect(createMcpToolPolicyGuard({ appOwnedTools: marker }, "owned", ["lookup"])("Lookup")).toBe(false);
    expect(createMcpToolPolicyGuard({}, "owned", [], ["*"])("Lookup")).toBe(true);
    for (const malformed of [undefined, null, {}, { version: 2, aliases: {} }, { version: 1, aliases: { Lookup: [42] } }]) {
      expect(createMcpToolPolicyGuard({ appOwnedTools: malformed }, "owned", ["*"])("Lookup")).toBe(false);
    }
  });
});
