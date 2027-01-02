import { createHash } from "node:crypto";
import { access, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { initMonoAgentFolder } from "../setup/init.js";
import {
  activeProjectSkillSelections,
  assertManagedProjectSkillInitSafe,
  BUNDLED_PROJECT_SKILLS,
  checkManagedProjectSkills,
  PROJECT_SKILL_MANIFEST_PATH,
  PROJECT_SKILL_VERSION,
  updateManagedProjectSkills,
} from "../skills/project-skills.js";
import { defaultAnswers } from "../setup/wizard/answers.js";
import * as projectSkills from "../skills/project-skills.js";

const dirs: string[] = [];
const RETIRED = "mono-agent-configure";
const LEGACY_BODY = "# Legacy managed configure skill\n";

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const VISUALS = "mono-agent-visuals";
const VISUAL_REFERENCES = ["data-visual", "deck", "infographic", "interactive-guide", "lesson"].map((name) => `references/${name}.md`);
// Bundles up to 2.5.0 shipped the visuals guide as one file: the same skills, visuals without references.
// Updated and checked paths are canonical (a temporary folder may sit behind a symlink): compare below `skills/`.
const inSkills = (file: string) => file.slice(file.lastIndexOf("/skills/") + "/skills/".length);
const inVisuals = (file: string) => inSkills(file).slice(VISUALS.length + 1);
const singleFile = { bundle: { ...BUNDLED_PROJECT_SKILLS, [VISUALS]: { "SKILL.md": BUNDLED_PROJECT_SKILLS[VISUALS]["SKILL.md"] } } };

async function scaffold(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mono-agent-project-skills-"));
  dirs.push(dir);
  await initMonoAgentFolder({
    dir,
    answers: defaultAnswers({ name: "Skill Test", purpose: "Test managed project skills." }),
  });
  return dir;
}

async function v1Ledger(dir: string, version: string) {
  // A v1 ledger belongs to a bundle that never carried reference files.
  await rm(join(dir, "skills", VISUALS, "references"), { recursive: true, force: true });
  const skills: Record<string, { sha256: string }> = {};
  for (const name of ["mono-agent-memory", "mono-agent-browser", "mono-agent-visuals"]) {
    const bytes = await readFile(join(dir, "skills", name, "SKILL.md"));
    skills[name] = { sha256: createHash("sha256").update(bytes).digest("hex") };
  }
  return { schema: "mono-agent.managed-project-skills.v1", version, skills };
}

async function installLegacy(
  dir: string,
  options: { readonly file?: string | false; readonly manifest?: boolean } = {},
): Promise<string> {
  const path = join(dir, "skills", RETIRED, "SKILL.md");
  const manifestPath = join(dir, PROJECT_SKILL_MANIFEST_PATH);
  // Exercise active replacement alongside retirement with truly older bytes.
  for (const name of ["mono-agent-memory", "mono-agent-browser", "mono-agent-visuals"]) {
    await writeFile(join(dir, "skills", name, "SKILL.md"), `# Earlier ${name} instructions\n`);
  }
  const manifest = await v1Ledger(dir, "1.2.0");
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
    expect(PROJECT_SKILL_VERSION).toBe("2.6.0");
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
    // The visuals guide's split leaves the other two skills byte for byte as bundle 2.5.0 shipped them.
    expect(createHash("sha256").update(memory).digest("hex")).toBe("b7dfe73d1d0dd99f0494fabe349a2b618635f050386910d602e9f2c70194e8d6");
    expect(createHash("sha256").update(browser).digest("hex")).toBe("a5edf62b79dc9de7e59b425d2d64886617945f2799e5fa28b0a56896ebc17d34");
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
    // A core that writes a data visual on its own, and one reference file per kind of visual, named in its form table.
    expect((await readdir(join(dir, "skills", VISUALS, "references"))).sort()).toEqual(VISUAL_REFERENCES.map((path) => path.slice("references/".length)));
    expect(visuals.split("\n").length).toBeLessThanOrEqual(200);
    for (const heading of ["## 1. Choose the form", "## 2. Plan in three lines", "## 3. Rules for every page", "## 4. The kit", "## 5. Data examples", "## 6. Publishing", "## 7. Check before you send"]) {
      expect(visuals).toContain(heading);
    }
    expect(visuals.match(/```html/gu)).toHaveLength(2);
    expect(visuals).toContain("`skills/mono-agent-visuals/references/<name>.md`");
    expect(visuals).toContain("If it cannot be read, carry on with this core alone.");
    const titles = { "data-visual": "Data visual", infographic: "Infographic", deck: "Deck", lesson: "Lesson", "interactive-guide": "Interactive guide" };
    for (const [slug, title] of Object.entries(titles)) {
      expect(visuals).toMatch(new RegExp(`\\| ${title} \\| [^|]+ \\| \`references/${slug}\\.md\` \\|`, "u"));
      const reference = await readFile(join(dir, "skills", VISUALS, "references", `${slug}.md`), "utf8");
      // A complete file: its own title, no front matter, an example, and no pointer to another reference.
      expect(reference.startsWith(`# ${title}\n\n`)).toBe(true);
      expect(reference).toContain("```html");
      expect(reference).toContain("SKILL.md");
      expect(reference).not.toMatch(/references\//u);
      expect(reference).toBe(BUNDLED_PROJECT_SKILLS[VISUALS][`references/${slug}.md` as "SKILL.md"]);
    }
    const manifest = JSON.parse(await readFile(join(dir, PROJECT_SKILL_MANIFEST_PATH), "utf8"));
    expect(manifest.schema).toBe("mono-agent.managed-project-skills.v2");
    expect(manifest.skills["mono-agent-visuals"].files["SKILL.md"]).toBe(createHash("sha256").update(visuals).digest("hex"));
    expect(Object.keys(manifest.skills[VISUALS].files).sort()).toEqual(["SKILL.md", ...VISUAL_REFERENCES]);
  });

  it("checks a clean v1 installation read-only and migrates just the ledger once", async () => {
    const dir = await scaffold();
    // A bundle whose skills are all single files, as every bundle a v1 ledger records was.
    const { managedProjectSkillFiles, assertManagedProjectSkillInitSafe: initSafe } = projectSkills;
    vi.spyOn(projectSkills, "managedProjectSkillFiles").mockImplementation(() => managedProjectSkillFiles(singleFile));
    vi.spyOn(projectSkills, "assertManagedProjectSkillInitSafe").mockImplementation((root) => initSafe(root, singleFile));
    const path = join(dir, PROJECT_SKILL_MANIFEST_PATH);
    const ledger = await v1Ledger(dir, "2.5.0");
    const original = JSON.stringify(ledger);
    await writeFile(path, original);
    const cores = async () => Promise.all(Object.keys(ledger.skills).map(async name => {
      const file = join(dir, "skills", name, "SKILL.md");
      const { ino, mtimeNs } = await stat(file, { bigint: true });
      return { ino, mtimeNs, bytes: await readFile(file) };
    }));
    const before = await cores();
    const prior = await stat(path, { bigint: true });
    expect((await checkManagedProjectSkills(dir, singleFile)).ok).toBe(true);
    await initMonoAgentFolder({ dir });
    expect(await stat(path, { bigint: true })).toMatchObject({ ino: prior.ino, mtimeNs: prior.mtimeNs });
    const update = await updateManagedProjectSkills(dir, singleFile);
    expect(update).toMatchObject({ ok: true, updated: [], removed: [] });
    expect(await readdir(update.backupDir!)).toEqual([".mono-agent-managed.json"]);
    expect(await readFile(join(update.backupDir!, ".mono-agent-managed.json"), "utf8")).toBe(original);
    expect(JSON.parse(await readFile(path, "utf8")).schema).toBe("mono-agent.managed-project-skills.v2");
    const migrated = await stat(path, { bigint: true });
    expect((await updateManagedProjectSkills(dir, singleFile)).backupDir).toBeUndefined();
    expect(await stat(path, { bigint: true })).toMatchObject({ ino: migrated.ino, mtimeNs: migrated.mtimeNs });
    expect(await cores()).toEqual(before);
  });

  it.each(["2.0.0", "2.1.0", "2.2.0", "2.3.0", "2.4.0", "2.5.0"])(
    "reconciles v1 %s with retirement and preserves every current core", async version => {
      const dir = await scaffold();
      const browser = join(dir, "skills", "mono-agent-browser", "SKILL.md");
      const visuals = join(dir, "skills", "mono-agent-visuals", "SKILL.md");
      if (version === "2.1.0") await writeFile(browser, "# Previous browser instructions\n");
      if (["2.3.0", "2.4.0"].includes(version)) await writeFile(visuals, "# Previous visuals instructions\n");
      const manifest = await v1Ledger(dir, version);
      if (version === "2.0.0") {
        delete manifest.skills["mono-agent-browser"];
        await rm(browser);
      }
      if (version < "2.3.0") {
        delete manifest.skills["mono-agent-visuals"];
        await rm(visuals);
      }
      const retired = join(dir, "skills", RETIRED, "SKILL.md");
      await mkdir(join(dir, "skills", RETIRED));
      await writeFile(retired, LEGACY_BODY);
      manifest.skills[RETIRED] = { sha256: createHash("sha256").update(LEGACY_BODY).digest("hex") };
      await writeFile(join(dir, PROJECT_SKILL_MANIFEST_PATH), JSON.stringify(manifest));
      const current = [join(dir, "skills", "mono-agent-memory", "SKILL.md")];
      if (version >= "2.2.0") current.push(browser);
      if (version === "2.5.0") current.push(visuals);
      const metadata = async () => Promise.all(current.map(async path => {
        const { ino, mtimeNs } = await stat(path, { bigint: true });
        return { ino, mtimeNs, contents: await readFile(path, "utf8") };
      }));
      const before = await metadata();
      const result = await updateManagedProjectSkills(dir);
      expect(result.ok).toBe(true);
      // Every older bundle also lacks the visuals guide's five reference files.
      expect(result.updated).toHaveLength(3 - current.length + VISUAL_REFERENCES.length);
      expect(result.removed).toEqual([expect.stringContaining(`${RETIRED}/SKILL.md`)]);
      expect(await metadata()).toEqual(before);
    },
  );

  async function previousBundle(version: "2.0.0" | "2.2.0" = "2.0.0") {
    const dir = await scaffold();
    const ledger = join(dir, PROJECT_SKILL_MANIFEST_PATH);
    const manifest = await v1Ledger(dir, version);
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
    expect(result.updated.map(inSkills).sort()).toEqual([
      "mono-agent-browser/SKILL.md", `${VISUALS}/SKILL.md`, ...VISUAL_REFERENCES.map((path) => `${VISUALS}/${path}`),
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
    expect(result.updated.map(inVisuals).sort()).toEqual(["SKILL.md", ...VISUAL_REFERENCES]);
    expect(await stat(browserFile)).toMatchObject({ ino: original.ino, mtimeMs: original.mtimeMs });
    await writeFile(join(visuals, "SKILL.md"), "Custom instructions");
    const drift = await checkManagedProjectSkills(dir);
    expect(drift.statuses).toContainEqual(expect.objectContaining({ name: "mono-agent-visuals", status: "modified" }));
    await expect(updateManagedProjectSkills(dir)).rejects.toThrow(/operator-modified/u);
  });

  it.each([
    ["2.3.0", "v1"], ["2.4.0", "v1"], ["2.5.0", "v1"], ["2.5.0", "v2"],
  ] as const)("brings the single-file visuals guide of bundle %s (%s ledger) up to the core and its five references", async (version, schema) => {
    const dir = await scaffold();
    const ledger = join(dir, PROJECT_SKILL_MANIFEST_PATH);
    const v1 = await v1Ledger(dir, version);
    const visualsFile = join(dir, "skills", VISUALS, "SKILL.md");
    const older = (await readFile(visualsFile, "utf8")).replace(/version: [\d.]+/u, `version: ${version}`).replace(/ Sound starts after a tap.*$/mu, "");
    await writeFile(visualsFile, older);
    v1.skills[VISUALS]!.sha256 = createHash("sha256").update(older).digest("hex");
    await writeFile(ledger, JSON.stringify(schema === "v1" ? v1 : {
      schema: "mono-agent.managed-project-skills.v2",
      version,
      skills: Object.fromEntries(Object.entries(v1.skills).map(([name, entry]) => [name, { files: { "SKILL.md": entry.sha256 } }])),
    }));
    const unchanged = async () => Promise.all(["mono-agent-memory", "mono-agent-browser"].map(async (name) => {
      const file = join(dir, "skills", name, "SKILL.md");
      const { ino, mtimeNs } = await stat(file, { bigint: true });
      return { ino, mtimeNs, bytes: await readFile(file, "utf8") };
    }));
    const before = await unchanged();
    const check = await checkManagedProjectSkills(dir);
    expect(check.ok).toBe(false);
    const [memory, browser, visuals] = check.statuses;
    expect([memory!.status, browser!.status]).toEqual(["ready", "ready"]);
    // The core is stale and each reference is named as missing.
    const drift = visuals!.files.filter((file) => file.status !== "ready").map((file) => [inVisuals(file.path), file.status]);
    expect(drift.sort()).toEqual([["SKILL.md", "stale"], ...VISUAL_REFERENCES.map((path) => [path, "missing"])]);
    expect(projectSkills.projectSkillDriftDetails(visuals!).join("\n")).toContain("references/interactive-guide.md: missing");
    const result = await updateManagedProjectSkills(dir);
    expect(result.updated.map(inVisuals).sort()).toEqual(["SKILL.md", ...VISUAL_REFERENCES]);
    expect(await unchanged()).toEqual(before);
    expect(await readFile(visualsFile, "utf8")).toContain("Sound starts after a tap");
    for (const path of VISUAL_REFERENCES) {
      expect(await readFile(join(dir, "skills", VISUALS, path), "utf8")).toBe(BUNDLED_PROJECT_SKILLS[VISUALS][path as "SKILL.md"]);
    }
    expect((await checkManagedProjectSkills(dir)).ok).toBe(true);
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
    expect(result.updated).toHaveLength(3 + VISUAL_REFERENCES.length);
    expect(result.updated).toContainEqual(expect.stringMatching(/\/skills\/mono-agent-memory\/SKILL\.md$/u));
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
