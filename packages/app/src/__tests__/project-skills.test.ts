import { createHash } from "node:crypto";
import { access, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { initMonoAgentFolder } from "../setup/init.js";
import {
  activeProjectSkillSelections,
  assertManagedProjectSkillInitSafe,
  checkManagedProjectSkills,
  PROJECT_SKILL_MANIFEST_PATH,
  PROJECT_SKILL_VERSION,
  updateManagedProjectSkills,
} from "../skills/project-skills.js";
import { defaultAnswers } from "../setup/wizard/answers.js";

const dirs: string[] = [];
const RETIRED = "mono-agent-configure";
const LEGACY_BODY = "# Legacy managed configure skill\n";

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scaffold(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mono-agent-project-skills-"));
  dirs.push(dir);
  await initMonoAgentFolder({
    dir,
    answers: defaultAnswers({ name: "Skill Test", purpose: "Test managed project skills." }),
  });
  return dir;
}

async function installLegacy(
  dir: string,
  options: { readonly file?: string | false; readonly manifest?: boolean } = {},
): Promise<string> {
  const path = join(dir, "skills", RETIRED, "SKILL.md");
  const manifestPath = join(dir, PROJECT_SKILL_MANIFEST_PATH);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    version: string;
    skills: Record<string, { sha256: string }>;
  };
  manifest.version = "1.2.0";
  if (options.manifest !== false) {
    manifest.skills[RETIRED] = { sha256: createHash("sha256").update(LEGACY_BODY).digest("hex") };
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  if (options.file !== false) {
    await mkdir(join(dir, "skills", RETIRED), { recursive: true });
    await writeFile(path, options.file ?? LEGACY_BODY);
  }
  return path;
}

describe("managed project skills", () => {
  it("scaffolds browser and visuals on demand while selecting only memory", async () => {
    const dir = await scaffold();
    const config = JSON.parse(await readFile(join(dir, "mono-agent.config.json"), "utf8")) as {
      context: { skillsRoot: string; selectedSkills: string[]; skillDisclosure: string };
    };
    expect(config.context).toEqual({
      identityPath: "./IDENTITY.md",
      skillsRoot: "./skills",
      selectedSkills: ["mono-agent-memory"],
      skillDisclosure: "index",
    });
    expect(PROJECT_SKILL_VERSION).toBe("2.5.0");
    expect(await readFile(join(dir, "skills", "mono-agent-visuals", "SKILL.md"), "utf8")).toContain("Use 100% width: no `max-width`, centring or side padding");
    expect((await checkManagedProjectSkills(dir)).ok).toBe(true);
    await expect(access(join(dir, "skills", RETIRED, "SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const memory = await readFile(join(dir, "skills", "mono-agent-memory", "SKILL.md"), "utf8");
    expect(memory).toContain("edit mono-agent.config.json directly");
    expect(memory).not.toContain("ProposeAgentConfiguration");
    expect(memory).toContain("version: 2.0.0");
    const browser = await readFile(join(dir, "skills", "mono-agent-browser", "SKILL.md"), "utf8");
    expect(browser).toMatch(/BrowserStatus.*tab_new.*tabs.*tab_select/u);
    expect(browser).toContain("BrowserHandoff");
    expect(browser).toContain("Never switch modes");
    const visuals = await readFile(join(dir, "skills", "mono-agent-visuals", "SKILL.md"), "utf8");
    expect(visuals).toContain("name: mono-agent-visuals");
    expect(visuals).toContain('class="grid"');
    expect(visuals).toContain('class="chart"');
    expect(visuals).toContain("Bars and charts stop at 640px in the answer and use the full width when the reader expands the visual.");
    expect(visuals).toContain("Let the page be as tall as its content; avoid `100vh`.");
    expect(visuals).toContain("Don't put a non-async module script before a classic `defer` script; embedding changes their run order.");
    expect(visuals).toContain("Use `flowchart TD` so flows read top-down");
    expect(visuals).toContain("Sound starts after a tap");
    expect(visuals).toContain('navigator.wakeLock.request("screen")');
    const manifest = JSON.parse(await readFile(join(dir, PROJECT_SKILL_MANIFEST_PATH), "utf8"));
    expect(manifest.skills["mono-agent-visuals"].sha256).toBe(createHash("sha256").update(visuals).digest("hex"));
  });

  async function previousBundle(version: "2.0.0" | "2.2.0" = "2.0.0") {
    const dir = await scaffold();
    const ledger = join(dir, PROJECT_SKILL_MANIFEST_PATH);
    const manifest = JSON.parse(await readFile(ledger, "utf8"));
    manifest.version = version;
    delete manifest.skills["mono-agent-visuals"];
    const visuals = join(dir, "skills", "mono-agent-visuals");
    await rm(visuals, { recursive: true });
    const browser = join(dir, "skills", "mono-agent-browser");
    if (version === "2.0.0") {
      delete manifest.skills["mono-agent-browser"];
      await rm(browser, { recursive: true });
    }
    await writeFile(ledger, JSON.stringify(manifest));
    return { dir, ledger, browser, visuals };
  }

  it("adds missing skills on explicit upgrade without changing memory or custom selections", async () => {
    const { dir, browser } = await previousBundle();
    const memory = join(dir, "skills", "mono-agent-memory", "SKILL.md");
    const original = await stat(memory);
    const config = join(dir, "mono-agent.config.json");
    const custom = JSON.stringify({ context: { skillsRoot: "./elsewhere", selectedSkills: ["research"] } });
    await writeFile(config, custom);
    expect((await checkManagedProjectSkills(dir)).statuses.map(item => item.status)).toEqual(["ready", "missing", "missing"]);
    await expect(initMonoAgentFolder({ dir })).rejects.toThrow(/install-skill --project --update/u);
    await expect(access(browser)).rejects.toMatchObject({ code: "ENOENT" });
    const result = await updateManagedProjectSkills(dir);
    expect(result.updated).toEqual([
      expect.stringMatching(/mono-agent-browser[\\/]SKILL.md$/u),
      expect.stringMatching(/mono-agent-visuals[\\/]SKILL.md$/u),
    ]);
    expect(result.manifestVersion).toBe(PROJECT_SKILL_VERSION);
    expect(await stat(memory)).toMatchObject({ ino: original.ino, mtimeMs: original.mtimeMs });
    expect(await readFile(config, "utf8")).toBe(custom);
    expect((await updateManagedProjectSkills(dir)).updated).toEqual([]);
  });

  it("adds only visuals to the prior bundle, and reports guide edits as drift", async () => {
    const { dir, browser, visuals } = await previousBundle("2.2.0");
    const browserFile = join(browser, "SKILL.md");
    const original = await stat(browserFile);
    expect((await checkManagedProjectSkills(dir)).statuses.map(item => item.status)).toEqual(["ready", "ready", "missing"]);
    const result = await updateManagedProjectSkills(dir);
    expect(result.ok).toBe(true);
    expect(result.updated).toEqual([expect.stringMatching(/mono-agent-visuals[\\/]SKILL.md$/u)]);
    expect(await stat(browserFile)).toMatchObject({ ino: original.ino, mtimeMs: original.mtimeMs });
    await writeFile(join(visuals, "SKILL.md"), "Custom instructions");
    const drift = await checkManagedProjectSkills(dir);
    expect(drift.statuses).toContainEqual(expect.objectContaining({ name: "mono-agent-visuals", status: "modified" }));
    await expect(updateManagedProjectSkills(dir)).rejects.toThrow(/operator-modified/u);
  });

  it.each(["2.3.0", "2.4.0"])("rewrites only the changed visuals guide from the %s bundle", async (version) => {
    const dir = await scaffold();
    const ledger = join(dir, PROJECT_SKILL_MANIFEST_PATH);
    const manifest = JSON.parse(await readFile(ledger, "utf8"));
    const visualsFile = join(dir, "skills", "mono-agent-visuals", "SKILL.md");
    const older = (await readFile(visualsFile, "utf8")).replace(/version: [\d.]+/u, `version: ${version}`).replace(/ Sound starts after a tap.*$/mu, "");
    await writeFile(visualsFile, older);
    manifest.version = version;
    manifest.skills["mono-agent-visuals"].sha256 = createHash("sha256").update(older).digest("hex");
    await writeFile(ledger, JSON.stringify(manifest));
    const browserFile = join(dir, "skills", "mono-agent-browser", "SKILL.md");
    const original = await stat(browserFile);
    expect((await checkManagedProjectSkills(dir)).statuses.map(item => item.status)).toEqual(["ready", "ready", "stale"]);
    const result = await updateManagedProjectSkills(dir);
    expect(result.updated).toEqual([expect.stringMatching(/mono-agent-visuals[\\/]SKILL.md$/u)]);
    expect(await stat(browserFile)).toMatchObject({ ino: original.ino, mtimeMs: original.mtimeMs });
    expect(await readFile(visualsFile, "utf8")).toContain("Sound starts after a tap");
  });

  it("rolls back the newly added skills if the old manifest cannot be replaced", async () => {
    const { dir, ledger, browser, visuals } = await previousBundle();
    const original = await readFile(ledger, "utf8");
    await expect(updateManagedProjectSkills(dir, {
      beforeActivate: async path => {
        if (path.endsWith(".mono-agent-managed.json")) throw new Error("injected activation failure");
      },
    })).rejects.toThrow(/restored.*retryable/u);
    expect(await readFile(ledger, "utf8")).toBe(original);
    await expect(access(join(browser, "SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(visuals, "SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await updateManagedProjectSkills(dir)).ok).toBe(true);
  });

  it.each(["mono-agent-browser", "Mono-Agent-Browser"])("does not claim a custom %s during upgrade or init", async name => {
    const { dir, ledger } = await previousBundle();
    const original = await readFile(ledger, "utf8");
    const folder = join(dir, "skills", name);
    await mkdir(folder);
    const path = join(folder, "SKILL.md");
    await writeFile(path, "Custom instructions");
    await expect(assertManagedProjectSkillInitSafe(dir)).rejects.toThrow(/collision/u);
    await expect(updateManagedProjectSkills(dir)).rejects.toThrow(/operator-modified/u);
    expect(await readFile(path, "utf8")).toBe("Custom instructions");
    expect(await readFile(ledger, "utf8")).toBe(original);
  });

  it("leaves modified or linked browser instructions untouched", async () => {
    const dir = await scaffold();
    const path = join(dir, "skills", "mono-agent-browser", "SKILL.md");
    await writeFile(path, "Custom instructions");
    await expect(updateManagedProjectSkills(dir)).rejects.toThrow(/operator-modified/u);
    await link(path, join(dir, "linked-skill"));
    await expect(updateManagedProjectSkills(dir)).rejects.toThrow(/one link/u);
    expect(await readFile(path, "utf8")).toBe("Custom instructions");
  });

  it("filters only the retired selector case-insensitively", () => {
    expect(activeProjectSkillSelections([RETIRED, "MONO-AGENT-CONFIGURE", "missing-skill", "mono-agent-memory"]))
      .toEqual(["missing-skill", "mono-agent-memory"]);
  });

  it.each([
    ["retired-managed", {}, false],
    ["retired-missing", { file: false }, false],
    ["retired-modified", { file: "# operator edit\n" }, true],
    ["retired-collision", { manifest: false }, true],
  ] as const)("reports %s and fails closed where required", async (status, options, unsafe) => {
    const dir = await scaffold();
    const path = await installLegacy(dir, options);
    const check = await checkManagedProjectSkills(dir);
    expect(check.statuses.find((entry) => entry.name === RETIRED)?.status).toBe(status);
    expect(check.ok).toBe(false);
    if (unsafe) {
      await expect(updateManagedProjectSkills(dir)).rejects.toThrow(/operator-modified/u);
      expect(await readFile(path, "utf8")).toBe("file" in options ? options.file : LEGACY_BODY);
    }
  });

  it("removes an exact manifest-owned legacy file and rewrites the manifest transactionally", async () => {
    const dir = await scaffold();
    const path = await installLegacy(dir);
    const result = await updateManagedProjectSkills(dir);
    expect(result.ok).toBe(true);
    expect(result.updated).toHaveLength(3);
    expect(result.updated[0]).toMatch(/\/skills\/mono-agent-memory\/SKILL\.md$/u);
    expect(result.removed).toHaveLength(1);
    expect(result.removed[0]).toMatch(/\/skills\/mono-agent-configure\/SKILL\.md$/u);
    expect(result.backupDir).toBeDefined();
    expect(await readFile(join(result.backupDir!, RETIRED, "SKILL.md"), "utf8")).toBe(LEGACY_BODY);
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await checkManagedProjectSkills(dir)).statuses.map((entry) => entry.name)).toEqual([
      "mono-agent-memory", "mono-agent-browser", "mono-agent-visuals",
    ]);
  });

  it("cleans a manifest-only retired entry without claiming a file removal", async () => {
    const dir = await scaffold();
    await installLegacy(dir, { file: false });
    const result = await updateManagedProjectSkills(dir);
    expect(result.ok).toBe(true);
    expect(result.removed).toEqual([]);
  });

  it("refuses init until an exact managed retirement is explicitly migrated", async () => {
    const dir = await scaffold();
    await installLegacy(dir);
    await expect(assertManagedProjectSkillInitSafe(dir)).rejects.toThrow(/install-skill --project --update/u);
  });

  it("rejects a concurrent replacement before retiring the legacy file", async () => {
    const dir = await scaffold();
    const path = await installLegacy(dir);
    await expect(updateManagedProjectSkills(dir, {
      beforeRetire: async () => writeFile(path, "# concurrent operator edit\n"),
    })).rejects.toThrow(/left untouched|restored.*retryable/u);
    expect(await readFile(path, "utf8")).toBe("# concurrent operator edit\n");
  });

  it("restores a retired file when manifest activation fails after deletion", async () => {
    const dir = await scaffold();
    const path = await installLegacy(dir);
    await expect(updateManagedProjectSkills(dir, {
      beforeActivate: async (target) => {
        if (target.endsWith(".mono-agent-managed.json")) throw new Error("injected manifest failure");
      },
    })).rejects.toThrow(/restored.*retryable/u);
    expect(await readFile(path, "utf8")).toBe(LEGACY_BODY);
  });

  it("rejects linked legacy files and symlinked skills parents", async () => {
    const dir = await scaffold();
    const path = await installLegacy(dir);
    await link(path, join(dir, "legacy-link"));
    await expect(checkManagedProjectSkills(dir)).rejects.toThrow(/one link/u);

    const external = await mkdtemp(join(tmpdir(), "mono-agent-external-skills-"));
    dirs.push(external);
    await rm(join(dir, "legacy-link"));
    await rm(join(dir, "skills"), { recursive: true, force: true });
    await symlink(external, join(dir, "skills"), "dir");
    await expect(checkManagedProjectSkills(dir)).rejects.toThrow(/real directory|symbolic link/u);
    expect(await readdir(external)).toEqual([]);
  });
});
