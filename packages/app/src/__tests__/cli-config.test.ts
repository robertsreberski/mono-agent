import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { renderConfigView } from "../cli/commands/cli-validate-config-command.js";
import { runCli } from "../cli.js";
import type { ConfigViewSection } from "@mono-agent/config";

const sections: readonly ConfigViewSection[] = [
  {
    id: "runtime",
    label: "Runtime",
    status: "active",
    fields: [
      { id: "runtime.model", label: "Model", value: "ollama:qwen3:8b", source: "json" },
      { id: "runtime.effort", label: "Effort", value: "—", source: "default" },
      { id: "runtime.workspace", label: "Workspace", value: "/work", source: "env" },
      { id: "traceability.heartbeatMs", label: "Heartbeat", value: "10000", source: "json", restatesDefault: true },
    ],
  },
  {
    id: "memory",
    label: "Memory",
    status: "disabled",
    fields: [{ id: "memory.mode", label: "Status", value: "not configured", source: "default" }],
  },
];

describe("renderConfigView", () => {
  it("tags every field with its source layer", () => {
    const out = renderConfigView(sections);
    expect(out).toContain("Runtime");
    expect(out).toMatch(/Model.*ollama:qwen3:8b.*\[json\]/u);
    expect(out).toMatch(/Effort.*\[default\]/u);
    expect(out).toMatch(/Workspace.*\[env\]/u);
    expect(out).toMatch(/Heartbeat.*10000.*same as default.*\[json\]/u);
  });

  it("renders an active section with the ok badge and a disabled one with the off badge", () => {
    const out = renderConfigView(sections);
    // Plain (NO_COLOR) badges are width-equal ASCII tags.
    expect(out).toContain("[ok]   ");
    expect(out).toContain("[off]  ");
    expect(out).toContain("not configured");
  });

  it("marks redacted fields with a secret note", () => {
    const out = renderConfigView([
      {
        id: "memory",
        label: "Memory",
        status: "active",
        fields: [
          { id: "memory.embeddings.apiKey", label: "Embeddings API key", value: "set", source: "env", redacted: true },
        ],
      },
    ]);
    expect(out).toContain("(secret)");
    expect(out).not.toContain("sk-");
  });
});

describe("runCli config", () => {
  it("prints JSON-sourced secret warnings without leaking the value", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-app-cli-config-"));
    const previousCwd = process.cwd();
    const previousMonoAgentEnv = new Map<string, string>();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("MONO_AGENT_")) {
        previousMonoAgentEnv.set(key, process.env[key] ?? "");
        delete process.env[key];
      }
    }

    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stdout.write);

    try {
      process.chdir(dir);
      await writeFile(join(dir, "IDENTITY.md"), "# Identity\n");
      const configPath = join(dir, "mono-agent.config.json");
      await writeFile(
        configPath,
        JSON.stringify({
          runtime: { model: "openai-codex:gpt-5.5" },
          context: { identityPath: "./IDENTITY.md" },
          memory: {
            mode: "journal",
            path: "./memory",
            embeddings: {
              provider: "openai",
              model: "text-embedding-3-small",
              apiKey: "sk-json-secret",
            },
          },
        }, null, 2),
      );

      await expect(runCli(["config", "--config", configPath])).resolves.toBe(0);

      const out = chunks.join("");
      expect(out).toContain("[WARN] memory.embeddings.apiKey is a secret read from mono-agent.config.json");
      expect(out).toContain("memory.embeddings.apiKeyEnv");
      expect(out).not.toContain("MONO_AGENT_MEMORY_EMBEDDINGS_API_KEY");
      expect(out).not.toContain("sk-json-secret");
    } finally {
      stdoutSpy.mockRestore();
      process.chdir(previousCwd);
      for (const key of Object.keys(process.env)) {
        if (key.startsWith("MONO_AGENT_")) {
          delete process.env[key];
        }
      }
      for (const [key, value] of previousMonoAgentEnv) {
        process.env[key] = value;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("prints removed memory key warnings without leaking ignored values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-app-cli-config-"));
    const previousCwd = process.cwd();
    const previousMonoAgentEnv = new Map<string, string>();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("MONO_AGENT_")) {
        previousMonoAgentEnv.set(key, process.env[key] ?? "");
        delete process.env[key];
      }
    }

    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stdout.write);

    try {
      process.chdir(dir);
      await writeFile(join(dir, "IDENTITY.md"), "# Identity\n");
      const configPath = join(dir, "mono-agent.config.json");
      await writeFile(
        configPath,
        JSON.stringify({
          runtime: { model: "openai-codex:gpt-5.5" },
          context: { identityPath: "./IDENTITY.md" },
          memory: {
            mode: "bujo",
            path: "./memory",
            embeddings: { provider: "ollama", model: "nomic-embed-text:v1.5" },
            llm: { provider: "ollama", model: "qwen3.6:latest" },
            reflection: { cron: "ignored-secret-cron" },
            migration: { enabled: false },
          },
        }, null, 2),
      );

      await expect(runCli(["config", "--config", configPath])).resolves.toBe(0);

      const out = chunks.join("");
      expect(out).toContain("[WARN] memory.reflection is removed and ignored");
      expect(out).toContain("[WARN] memory.migration is removed and ignored");
      expect(out).not.toContain("ignored-secret-cron");
    } finally {
      stdoutSpy.mockRestore();
      process.chdir(previousCwd);
      for (const key of Object.keys(process.env)) {
        if (key.startsWith("MONO_AGENT_")) {
          delete process.env[key];
        }
      }
      for (const [key, value] of previousMonoAgentEnv) {
        process.env[key] = value;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("emits a flat JSON envelope with redacted secrets and no ANSI in --json mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-app-cli-config-"));
    const previousCwd = process.cwd();
    const previousMonoAgentEnv = new Map<string, string>();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("MONO_AGENT_")) {
        previousMonoAgentEnv.set(key, process.env[key] ?? "");
        delete process.env[key];
      }
    }

    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stdout.write);

    try {
      process.chdir(dir);
      await writeFile(join(dir, "IDENTITY.md"), "# Identity\n");
      const configPath = join(dir, "mono-agent.config.json");
      await writeFile(
        configPath,
        JSON.stringify({
          runtime: { model: "openai-codex:gpt-5.5" },
          context: { identityPath: "./IDENTITY.md" },
          memory: {
            mode: "journal",
            path: "./memory",
            embeddings: { provider: "openai", model: "text-embedding-3-small", apiKey: "sk-json-secret" },
          },
        }, null, 2),
      );

      await expect(runCli(["config", "--config", configPath, "--json"])).resolves.toBe(0);

      const out = chunks.join("");
      // stdout is exactly one JSON object; no ANSI escape sequences.
      expect(out).not.toMatch(/\u001b\[/u);
      expect(out).not.toContain("sk-json-secret");
      const parsed = JSON.parse(out) as {
        readonly ok: boolean;
        readonly config: readonly { readonly id: string; readonly fields: readonly { readonly id: string; readonly value: string; readonly redacted?: boolean }[] }[];
        readonly channels: readonly unknown[];
        readonly channelStatus: readonly unknown[];
        readonly warnings: readonly string[];
      };
      expect(parsed.ok).toBe(true);
      expect(Array.isArray(parsed.config)).toBe(true);
      expect(Array.isArray(parsed.channels)).toBe(true);
      expect(Array.isArray(parsed.channelStatus)).toBe(true);
      // The secret warning still travels, but inside the JSON payload, not on stdout prose.
      expect(parsed.warnings.some((warning) => warning.includes("memory.embeddings.apiKey"))).toBe(true);
      // The redacted apiKey field never carries the raw secret.
      const secretField = parsed.config
        .flatMap((section) => section.fields)
        .find((field) => field.id === "memory.embeddings.apiKey");
      expect(secretField?.redacted).toBe(true);
      expect(secretField?.value).not.toContain("sk-json-secret");
    } finally {
      stdoutSpy.mockRestore();
      process.chdir(previousCwd);
      for (const key of Object.keys(process.env)) {
        if (key.startsWith("MONO_AGENT_")) delete process.env[key];
      }
      for (const [key, value] of previousMonoAgentEnv) process.env[key] = value;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("emits an ok:false error envelope and exit 1 for a broken config file in --json mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-app-cli-config-"));
    const previousCwd = process.cwd();
    const previousMonoAgentEnv = new Map<string, string>();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("MONO_AGENT_")) {
        previousMonoAgentEnv.set(key, process.env[key] ?? "");
        delete process.env[key];
      }
    }

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stdout.write);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stderr.write);

    try {
      process.chdir(dir);
      const configPath = join(dir, "mono-agent.config.json");
      await writeFile(configPath, "{ this is not valid json", "utf8");

      await expect(runCli(["config", "--config", configPath, "--json"])).resolves.toBe(1);

      const out = stdoutChunks.join("");
      const parsed = JSON.parse(out) as { readonly ok: boolean; readonly error: { readonly code: string; readonly message: string } };
      expect(parsed.ok).toBe(false);
      expect(parsed.error.code).toBe("config-invalid");
      expect(typeof parsed.error.message).toBe("string");
      expect(parsed.error).not.toHaveProperty("migrations");
      // JSON mode keeps stdout pure JSON; no human error prose leaks onto stdout.
      expect(out).not.toMatch(/\u001b\[/u);
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      process.chdir(previousCwd);
      for (const key of Object.keys(process.env)) {
        if (key.startsWith("MONO_AGENT_")) delete process.env[key];
      }
      for (const [key, value] of previousMonoAgentEnv) process.env[key] = value;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("shows every config migration in validate and config, in text and JSON", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-app-cli-config-"));
    const previousCwd = process.cwd();
    const configPath = join(dir, "mono-agent.config.json");
    const base = {
      runtime: { model: "openai-codex:gpt-6.1-terra" },
      context: { identityPath: "IDENTITY.md" },
    };
    const original = JSON.stringify({
      ...base,
      runtime: { ...base.runtime, permissionMode: "fictional-permission", executionMode: "fictional-mode" },
      memory: { llm: { executionMode: "fictional-llm-mode" } },
      observability: { exporters: [{ headers: { authorization: "Bearer fictional-export-token" } }] },
      providers: { piNative: { piSessionsRoot: "./fictional-sessions" } },
      tools: { web: { search: { backend: "auto" } } },
    });
    const expected = [
      ["runtime.permissionMode", "runtime.permissionMode", "configure `sandbox`"],
      ["runtime.executionMode", "runtime.executionMode", "Delete the key"],
      ["memory.llm.executionMode", "memory.llm.executionMode", "Delete the key"],
      ["observability", "observability.exporters", "Remove the active exporter block"],
      ["providers.piNative.piSessionsRoot", "providers.piNative.piSessionsRoot", "move the value there"],
      ["tools.web.search.backend", "tools.web.search.backend", 'use ["codex","keyless"]'],
    ] as const;
    const assertDetails = (details: readonly string[]) => {
      expect(details).toHaveLength(expected.length);
      expected.forEach(([, field, remedy], index) => {
        expect(details[index]).toContain(field);
        expect(details[index]).toContain(remedy);
      });
    };
    const out: string[] = [];
    const err: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { out.push(String(chunk)); return true; });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { err.push(String(chunk)); return true; });
    const run = async (command: "validate" | "config", json: boolean, code: number) => {
      out.length = err.length = 0;
      const args = command === "validate" ? ["--consumer", dir] : ["--config", configPath];
      const actual = await runCli([command, ...args, ...(json ? ["--json"] : [])]);
      const output = { stdout: out.join(""), stderr: err.join("") };
      expect(actual, `${command}: ${output.stdout}${output.stderr}`).toBe(code);
      return output;
    };
    try {
      process.chdir(dir);
      await writeFile(join(dir, "IDENTITY.md"), "# Atlas\n");
      await writeFile(configPath, original);
      for (const command of ["validate", "config"] as const) {
        const text = await run(command, false, 1);
        const json = await run(command, true, 1);
        for (const output of [text.stdout, text.stderr, json.stdout, json.stderr]) {
          expect(output).not.toContain("fictional-");
        }
        const lines = (command === "validate" ? text.stdout : text.stderr).split("\n");
        assertDetails(lines.filter((line) => expected.some(([, field]) => line.includes(field))));
        const report = JSON.parse(json.stdout);
        expect(report.ok).toBe(false);
        if (command === "validate") {
          const core = report.sections.find((section: { id: string }) => section.id === "core");
          expect(core.status).toBe("error");
          assertDetails(core.details);
        } else {
          expect(report.error.code).toBe("config-invalid");
          expect(report.error.migrations.map((migration: { path: string }) => migration.path))
            .toEqual(expected.map(([path]) => path));
          assertDetails(report.error.migrations.map((migration: { message: string }) => migration.message));
        }
      }
      expect(await readFile(configPath, "utf8")).toBe(original);
      expect((await readdir(dir)).sort()).toEqual(["IDENTITY.md", "mono-agent.config.json"]);

      await writeFile(configPath, JSON.stringify({
        ...base,
        runtime: { ...base.runtime, session: { root: "./fictional-sessions" } },
        tools: { web: { search: { backend: ["codex", "keyless"] } } },
      }));
      for (const command of ["validate", "config"] as const) {
        expect(JSON.parse((await run(command, true, 0)).stdout).ok).toBe(true);
      }
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      process.chdir(previousCwd);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects unknown keys instead of silently ignoring stale config blocks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-app-cli-config-"));
    const previousCwd = process.cwd();
    const previousMonoAgentEnv = new Map<string, string>();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("MONO_AGENT_")) {
        previousMonoAgentEnv.set(key, process.env[key] ?? "");
        delete process.env[key];
      }
    }

    const chunks: string[] = [];
    const errorChunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stdout.write);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      errorChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stderr.write);

    try {
      process.chdir(dir);
      await writeFile(join(dir, "IDENTITY.md"), "# Identity\n");
      const configPath = join(dir, "mono-agent.config.json");
      await writeFile(
        configPath,
        JSON.stringify({
          runtime: { model: "openai-codex:gpt-5.5" },
          context: { identityPath: "./IDENTITY.md" },
          console: { enabled: true, port: 4400 },
          traceability: {
            heartbeatMs: 10000,
            staleAfterMs: 30000,
            heartBeatMs: 10000,
          },
        }, null, 2),
      );

      await expect(runCli(["config", "--config", configPath])).resolves.toBe(1);

      const out = chunks.join("");
      const errors = errorChunks.join("");
      expect(out).toBe("");
      expect(errors).toContain("unknown keys: console, traceability.heartBeatMs");
      expect(errors).toContain("unknown keys are not ignored");
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      process.chdir(previousCwd);
      for (const key of Object.keys(process.env)) {
        if (key.startsWith("MONO_AGENT_")) {
          delete process.env[key];
        }
      }
      for (const [key, value] of previousMonoAgentEnv) {
        process.env[key] = value;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
