import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../cli.js";
import { validateMonoAgentFolder } from "../doctor/doctor.js";
import { initMonoAgentFolder } from "../setup/init.js";
import { BUNDLED_PROJECT_SKILLS, PROJECT_SKILL_MANIFEST_PATH, updateManagedProjectSkills } from "../skills/project-skills.js";
import { installComposerSkill } from "../setup/install-skill.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "install-skill-test-"));
  tempDirs.push(dir);
  return dir;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

describe("installComposerSkill", () => {
  it("installs the bundled skill into both harness skill folders by default", async () => {
    const homeDir = await tempHome();
    const result = await installComposerSkill({ target: "both", force: false, homeDir });

    const claudeDir = join(homeDir, ".claude", "skills", "mono-agent-composer");
    const codexDir = join(homeDir, ".agents", "skills", "mono-agent-composer");
    expect(result.installed).toEqual([claudeDir, codexDir]);
    for (const dir of [claudeDir, codexDir]) {
      expect(await readFile(join(dir, "SKILL.md"), "utf8")).toContain("mono-agent-composer");
      expect(await exists(join(dir, "agents", "openai.yaml"))).toBe(true);
      expect(await exists(join(dir, "references", "config-blueprint.md"))).toBe(true);
      expect(await exists(join(dir, "references", "validation.md"))).toBe(true);
    }
  });

  it("installs into a single target without touching the other", async () => {
    const homeDir = await tempHome();
    await installComposerSkill({ target: "claude", force: false, homeDir });

    expect(await exists(join(homeDir, ".claude", "skills", "mono-agent-composer", "SKILL.md"))).toBe(true);
    expect(await exists(join(homeDir, ".agents"))).toBe(false);
  });

  it("refuses to overwrite an existing install without force", async () => {
    const homeDir = await tempHome();
    await installComposerSkill({ target: "claude", force: false, homeDir });

    await expect(installComposerSkill({ target: "claude", force: false, homeDir })).rejects.toThrow(/--force/u);
    await expect(installComposerSkill({ target: "claude", force: true, homeDir })).resolves.toMatchObject({
      installed: [join(homeDir, ".claude", "skills", "mono-agent-composer")],
    });
  });

  it("fails clearly when the bundled skill source is missing", async () => {
    const homeDir = await tempHome();
    await expect(
      installComposerSkill({ target: "both", force: false, homeDir, sourceDir: join(homeDir, "nowhere") }),
    ).rejects.toThrow(/SKILL\.md/u);
  });
});

describe("runCli install-skill --project --check --json", () => {
  it("emits a flat JSON drift envelope with per-skill state and no ANSI", async () => {
    const projectDir = await tempHome();
    const previousCwd = process.cwd();
    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stdout.write);
    try {
      process.chdir(projectDir);
      // An empty project has no managed skills installed, so drift check reports
      // them missing (ok:false, exit 1) — the cheap induced-failure shape.
      await expect(runCli(["install-skill", "--project", "--check", "--json"])).resolves.toBe(1);
      const out = chunks.join("");
      expect(out).not.toContain(String.fromCharCode(27));
      const parsed = JSON.parse(out) as {
        readonly ok: boolean;
        readonly skills: readonly { readonly name: string; readonly status: string; readonly path: string }[];
      };
      expect(parsed.ok).toBe(false);
      expect(parsed.skills.length).toBeGreaterThan(0);
      expect(parsed.skills.every((skill) => skill.status === "missing")).toBe(true);
      expect(parsed.skills.every((skill) => typeof skill.path === "string")).toBe(true);
    } finally {
      stdoutSpy.mockRestore();
      process.chdir(previousCwd);
    }
  });

  it("lists drift by file in text and validation, retaining the per-skill JSON and error envelopes", async () => {
    const dir = await realpath(await tempHome());
    await initMonoAgentFolder({ dir });
    const name = "mono-agent-visuals";
    await updateManagedProjectSkills(dir, { bundle: {
      ...BUNDLED_PROJECT_SKILLS,
      [name]: { ...BUNDLED_PROJECT_SKILLS[name], "references/change.md": "prior", "references/drop.md": "prior" },
    } });
    const changed = join(dir, "skills", name, "references", "change.md");
    const dropped = join(dir, "skills", name, "references", "drop.md");
    await writeFile(changed, "operator edit");
    const context = async () => (await validateMonoAgentFolder({
      cwd: dir, configPath: join(dir, "mono-agent.config.json"), env: {}, liveness: false, allowFilesystemWrites: false,
    })).sections.find(section => section.id === "context")!;
    const check = async (...flags: string[]) => {
      const previous = process.cwd();
      const out: string[] = [];
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(chunk => { out.push(String(chunk)); return true; });
      try {
        process.chdir(dir);
        expect(await runCli(["install-skill", "--project", "--check", ...flags])).toBe(1);
        return out.join("");
      } finally {
        process.chdir(previous);
        stdout.mockRestore();
      }
    };
    const report = await context();
    expect(report.status).toBe("waiting");
    for (const text of [await check(), report.details.join("\n")]) {
      expect(text).toContain(`${changed}: modified`);
      expect(text).toContain(`${dropped}: stale (no longer bundled`);
    }
    expect(JSON.parse(await check("--json"))).toEqual({
      ok: false,
      skills: Object.keys(BUNDLED_PROJECT_SKILLS).map(key => ({
        name: key, path: join(dir, "skills", key, "SKILL.md"), status: key === name ? "modified" : "ready",
      })),
    });
    await writeFile(join(dir, PROJECT_SKILL_MANIFEST_PATH), "not JSON");
    expect(JSON.parse(await check("--json"))).toEqual({
      ok: false, error: { code: "project-skills-check-failed", message: expect.stringContaining("Invalid JSON") },
    });
    const invalid = await context();
    expect(invalid.status).toBe("error");
    expect(invalid.details.join("\n")).toContain("Invalid JSON");
  });
});
