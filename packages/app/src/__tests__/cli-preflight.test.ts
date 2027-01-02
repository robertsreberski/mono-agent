import { chmod, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { safeRebuildMemoryIndex } from "@mono-agent/memory/bujo";

import { validateMonoAgentFolder } from "../doctor/doctor.js";
import { initMonoAgentFolder } from "../setup/init.js";
import { PROJECT_SKILL_MANIFEST_PATH } from "../skills/project-skills.js";
import { ensureStartable } from "../service/start-preflight.js";
import { parseCliArgs } from "../cli/cli-args.js";

let dir: string;
let cwdSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agent-app-preflight-"));
  cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(dir);
});

afterEach(async () => {
  cwdSpy.mockRestore();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

async function writeConfig(json: Record<string, unknown>): Promise<void> {
  await writeFile(join(dir, "mono-agent.config.json"), JSON.stringify(json, null, 2));
}

async function seedManagedMemory(root: string, tier: "journal" | "bujo", embeddingModel: string): Promise<void> {
  await safeRebuildMemoryIndex({
    root,
    tier,
    embeddings: {
      id: embeddingModel,
      embed: async (texts) => texts.map(() => {
        const vector = new Array<number>(768).fill(0);
        vector[0] = 1;
        return vector;
      }),
    },
    dim: 768,
  });
}

describe("ensureStartable (start/restart preflight gate)", () => {
  it("refuses with code 2 when the config file is missing", async () => {
    const result = await ensureStartable(parseCliArgs(["start"]));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("missing-config");
      expect(result.code).toBe(2);
      if (result.kind === "missing-config") {
        expect(result.configPath).toBe(join(dir, "mono-agent.config.json"));
      }
    }
  });

  it("refuses with code 1 when the config loads but a section errors", async () => {
    // Valid model, but the referenced identity file does not exist → context error.
    await writeConfig({
      runtime: { model: "openai-codex:gpt-6.1-terra" },
      context: { identityPath: "./IDENTITY.md" },
    });

    const result = await ensureStartable(parseCliArgs(["start"]));

    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === "validation") {
      expect(result.code).toBe(1);
      const context = result.report.sections.find((s) => s.id === "context");
      expect(context?.status).toBe("error");
      expect(context?.details.join("\n")).toContain("Identity file is missing");
    } else {
      expect.fail("expected a validation failure");
    }
  });

  it.each([
    ["malformed ledger", "Invalid JSON"],
    ["newer bundle", "is newer than"],
    ["symlinked skills", "real directory"],
    ["group-writable skills", "group/world writable"],
  ] as const)("keeps managed skill inspection advisory with %s", async (problem, reason) => {
    await initMonoAgentFolder({ dir });
    const skills = join(dir, "skills");
    const ledger = join(dir, PROJECT_SKILL_MANIFEST_PATH);
    if (problem === "malformed ledger") {
      await writeFile(ledger, "not JSON");
    } else if (problem === "newer bundle") {
      const manifest = JSON.parse(await readFile(ledger, "utf8"));
      await writeFile(ledger, JSON.stringify({ ...manifest, version: "99.0.0" }));
    } else if (problem === "symlinked skills") {
      const moved = join(dir, "moved-skills");
      await rename(skills, moved);
      await symlink(moved, skills, "dir");
    } else {
      await chmod(skills, 0o770);
    }

    const configPath = join(dir, "mono-agent.config.json");
    const report = await validateMonoAgentFolder({ cwd: dir, configPath, env: {}, liveness: false });
    const context = report.sections.find(section => section.id === "context")!;
    expect(context.status).toBe("waiting");
    expect(context.details.join("\n")).toContain(reason);
    expect(context.details.join("\n")).toContain("mono-agent install-skill --project --check");
    expect(report.structurallyValid).toBe(true);
    expect(await ensureStartable({ configPath }, {}, { cwd: dir })).toEqual({ ok: true });
  });

  it("does not block existing starts solely for duplicate keys", async () => {
    await writeFile(join(dir, "IDENTITY.md"), "# Identity\n");
    await writeFile(join(dir, "mono-agent.config.json"), '{"runtime":{"model":"openai-codex:gpt-6.1-terra"},"context":{"identityPath":"./IDENTITY.md"},"processJobs":{"enabled":false,"enabled":false}}');
    const result = await ensureStartable(parseCliArgs(["start"]));
    expect(result.ok).toBe(true);
  });

  it("passes when the only non-ok sections are waiting, and never hits the network", async () => {
    // bujo + Ollama would normally probe and downgrade to `waiting`; the gate
    // runs with liveness:false, so the probe is skipped entirely.
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await writeFile(join(dir, "IDENTITY.md"), "# Identity\n");
    await seedManagedMemory(join(dir, "mem"), "bujo", "ollama:nomic-embed-text:v1.5");
    await writeConfig({
      runtime: { model: "openai-codex:gpt-6.1-terra" },
      context: { identityPath: "./IDENTITY.md" },
      memory: {
        mode: "bujo",
        path: join(dir, "mem"),
        writeMode: "append-host-summary",
        embeddings: { provider: "ollama", model: "nomic-embed-text:v1.5" },
        llm: { provider: "ollama", model: "nomic-embed-text:v1.5" },
      },
    });

    const result = await ensureStartable(parseCliArgs(["start"]));

    expect(result.ok).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
