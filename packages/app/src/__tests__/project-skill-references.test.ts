import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initMonoAgentFolder } from "../setup/init.js";
import * as skills from "../skills/project-skills.js";
import { createSkillRegistryMonitor } from "../skills/skill-registry.js";

const name = "mono-agent-visuals";
const core = skills.BUNDLED_PROJECT_SKILLS[name]["SKILL.md"];
const bundle = (files: Record<string, string>, body = core) => ({
  ...skills.BUNDLED_PROJECT_SKILLS,
  [name]: { "SKILL.md": body, ...files },
});
// The shipped visuals guide carries references of its own; these cases start from its core alone.
const plain = { bundle: bundle({}) };
const original = { bundle: bundle({ "references/drop.md": "prior drop", "references/change.md": "prior change" }) };
const next = { bundle: bundle({ "references/change.md": "new version", "references/add.md": "added" }) };

let dir: string;
let ledger: string;
let skill: string;
let refs: string;
let drop: string;
let change: string;
let add: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "project-skill-references-")));
  ledger = join(dir, skills.PROJECT_SKILL_MANIFEST_PATH);
  skill = join(dir, "skills", name);
  refs = join(skill, "references");
  drop = join(refs, "drop.md");
  change = join(refs, "change.md");
  add = join(refs, "add.md");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function install(options = original) {
  for (const { path, contents } of skills.managedProjectSkillFiles(options)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), contents);
  }
}

async function missing(path: string) {
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
}

async function snapshot(path: string) {
  return { bytes: await readFile(path, "utf8"), mode: (await stat(path)).mode & 0o777 };
}

function scaffoldWithReferences() {
  // Preserve init's real scaffold path; only change which bundle its imports see.
  const { managedProjectSkillFiles, assertManagedProjectSkillInitSafe } = skills;
  vi.spyOn(skills, "managedProjectSkillFiles").mockImplementation(() => managedProjectSkillFiles(original));
  vi.spyOn(skills, "assertManagedProjectSkillInitSafe").mockImplementation(root => assertManagedProjectSkillInitSafe(root, original));
}

describe("managed skill file inventory", () => {
  it("plans, creates and skips all reference files without a new registry entry", async () => {
    scaffoldWithReferences();
    const expected = skills.managedProjectSkillFiles().map(file => join(dir, file.path));
    expect(expected.slice(-3)).toEqual([change, drop, ledger]);
    expect((await initMonoAgentFolder({ dir, dryRun: true })).created).toEqual(expect.arrayContaining(expected));
    expect(await readdir(dir)).toEqual([]);
    expect((await initMonoAgentFolder({ dir })).created).toEqual(expect.arrayContaining(expected));
    expect((await skills.checkManagedProjectSkills(dir, original)).ok).toBe(true);
    const before = await stat(change, { bigint: true });
    expect((await initMonoAgentFolder({ dir })).skipped).toEqual(expect.arrayContaining(expected));
    expect(await stat(change, { bigint: true })).toMatchObject({ ino: before.ino, mtimeNs: before.mtimeNs });
    const registry = createSkillRegistryMonitor({
      skillsRoot: join(dir, "skills"), selectedSkills: [], skillDisclosure: "index", disallowedTools: [],
    });
    await registry.prime();
    expect(registry.snapshot().items.map(item => item.name)).toEqual(Object.keys(skills.BUNDLED_PROJECT_SKILLS).sort());
  });

  it("routes a v1 install missing references to explicit update before any init writes", async () => {
    const generated = skills.managedProjectSkillFiles(plain);
    const old = JSON.parse(generated.at(-1)!.contents);
    old.schema = "mono-agent.managed-project-skills.v1";
    for (const file of generated.slice(0, -1)) {
      const path = join(dir, file.path);
      const key = basename(dirname(path));
      old.skills[key] = { sha256: old.skills[key].files["SKILL.md"] };
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.contents);
    }
    await writeFile(ledger, JSON.stringify(old));
    scaffoldWithReferences();
    await expect(initMonoAgentFolder({ dir })).rejects.toThrow(/change\.md.*--update/u);
    expect(await readdir(dir)).toEqual(["skills"]);
    await missing(refs);
    expect((await skills.updateManagedProjectSkills(dir, original)).updated).toEqual([change, drop]);
    await writeFile(drop, "operator");
    await expect(initMonoAgentFolder({ dir })).rejects.toThrow(/collision.*drop\.md/u);
    expect(await readdir(dir)).toEqual(["skills"]);
  });

  it("aggregates collision > modified > missing > stale without hiding sibling drift", async () => {
    await install();
    await writeFile(add, "added"); // even identical bytes cannot confer ownership
    await writeFile(change, "operator");
    const check = async () => (await skills.checkManagedProjectSkills(dir, next)).statuses.find(item => item.name === name)!;
    const mixed = await check();
    expect(mixed.status).toBe("collision");
    expect(mixed.files.map(file => [basename(file.path), file.status])).toEqual([
      ["SKILL.md", "ready"], ["add.md", "collision"], ["change.md", "modified"], ["drop.md", "stale"],
    ]);
    await expect(skills.updateManagedProjectSkills(dir, next)).rejects.toThrow(/add\.md.*change\.md/u);
    await expect(skills.assertManagedProjectSkillInitSafe(dir, next)).rejects.toThrow(/add\.md.*change\.md/u);
    await rm(add);
    expect((await check()).status).toBe("modified");
    await writeFile(change, "prior change");
    expect((await check()).status).toBe("missing");
    await rm(change);
    expect((await check()).files.find(file => file.path === change)?.status).toBe("missing");
    expect((await skills.updateManagedProjectSkills(dir, original)).updated).toEqual([change]);
    const stale = await skills.checkManagedProjectSkills(dir, { bundle: bundle({ "references/change.md": "new" }) });
    expect(stale.statuses.at(-1)?.status).toBe("stale");
  });

  it.each(["../outside.md", "/etc/example.md", "references/../escape.md", "references/nested/file.md",
    "references\\other.md", "References/a.md", "references/Upper.md", "references/.md", "references/extra.txt", "skill.md"])(
    "refuses invalid bundle and ledger path %s before touching target files", async path => {
      expect(() => skills.managedProjectSkillFiles({ bundle: bundle({ [path]: "invalid" }) })).toThrow(/Invalid managed file path/u);
      await install();
      const parsed = JSON.parse(await readFile(ledger, "utf8"));
      parsed.skills[name].files[path] = "0".repeat(64);
      await writeFile(ledger, JSON.stringify(parsed));
      await expect(skills.checkManagedProjectSkills(dir)).rejects.toThrow(/Invalid managed file path/u);
      await expect(skills.updateManagedProjectSkills(dir)).rejects.toThrow(/Invalid managed file path/u);
      await expect(initMonoAgentFolder({ dir })).rejects.toThrow(/Invalid managed file path/u);
      expect(await readFile(drop, "utf8")).toBe("prior drop");
      expect(await readdir(dir)).toEqual(["skills"]);
    },
  );

  it("refuses malformed, unsupported and newer ledgers rather than dropping records", async () => {
    await install();
    const parsed = JSON.parse(await readFile(ledger, "utf8"));
    const v1 = "mono-agent.managed-project-skills.v1";
    for (const invalid of [
      "{", "null", { ...parsed, skills: [] }, { ...parsed, schema: "mono-agent.managed-project-skills.v3" },
      { ...parsed, skills: { "../outside": parsed.skills[name] } }, { ...parsed, skills: { [name]: { files: {} } } },
      { ...parsed, skills: { [name]: { files: { "SKILL.md": "bogus" } } } }, { ...parsed, version: "2.x.0" },
      { ...parsed, schema: v1 }, { ...parsed, version: "2.10.0" }, { ...parsed, schema: v1, version: "3.0.0" },
    ]) {
      const text = typeof invalid === "string" ? invalid : JSON.stringify(invalid);
      await writeFile(ledger, text);
      await expect(skills.checkManagedProjectSkills(dir)).rejects.toThrow(/manifest.*compatible/u);
      await expect(skills.updateManagedProjectSkills(dir)).rejects.toThrow(/manifest.*compatible/u);
      await expect(initMonoAgentFolder({ dir })).rejects.toThrow(/manifest.*compatible/u);
      expect(await readFile(ledger, "utf8")).toBe(text);
    }
    await missing(join(dir, "skills", ".mono-agent-backups"));
    expect(await readFile(drop, "utf8")).toBe("prior drop");
  });

  it.each(["directory", "symlink", "hardlink", "writable"])("rejects unsafe reference %s", async kind => {
    await install();
    const outside = join(dir, "outside");
    await mkdir(outside);
    const target = join(outside, "change.md");
    await writeFile(target, "operator");
    if (kind === "directory") {
      await rename(refs, join(dir, "prior"));
      await symlink(outside, refs, "dir");
    } else if (kind === "writable") {
      await chmod(change, 0o666);
    } else {
      await rm(change);
      if (kind === "hardlink") await link(target, change);
      else await symlink(target, change);
    }
    const unsafe = /(?:real directory|one link|writable).*references/u;
    await expect(skills.checkManagedProjectSkills(dir, next)).rejects.toThrow(unsafe);
    await expect(skills.updateManagedProjectSkills(dir, next)).rejects.toThrow(unsafe);
    scaffoldWithReferences();
    await expect(initMonoAgentFolder({ dir })).rejects.toThrow(unsafe);
    expect(await readFile(target, "utf8")).toBe("operator");
    expect(await readdir(outside)).toEqual(["change.md"]);
    await missing(join(dir, "IDENTITY.md"));
  });

  it.each(["References", "Change.md", "skill.md"])("rejects case alias %s on any filesystem", async alias => {
    await install();
    const path = alias === "References" ? refs : alias === "skill.md" ? join(skill, "SKILL.md") : change;
    const alternate = join(dirname(path), alias);
    await rename(path, alternate);
    const result = await skills.checkManagedProjectSkills(dir, original);
    expect(result.statuses.at(-1)?.status).toBe("collision");
    expect(skills.projectSkillDriftDetails(result.statuses.at(-1)!).join(" ")).toContain(alternate);
    await expect(skills.updateManagedProjectSkills(dir, original)).rejects.toThrow(/operator-modified/u);
    await expect(skills.assertManagedProjectSkillInitSafe(dir, original)).rejects.toThrow(/collision/u);
    expect(await readdir(dirname(path))).toContain(alias);
  });
});

describe("rollback of created skill directories", () => {
  it("removes a first reference directory and its new parent, keeping backups", async () => {
    await expect(skills.updateManagedProjectSkills(dir, {
      ...next,
      beforeActivate: async path => {
        if (path === ledger) throw new Error("ledger failure");
      },
    })).rejects.toThrow(/ledger failure.*restored/u);
    expect(await readdir(join(dir, "skills"))).toEqual([".mono-agent-backups"]);
    expect(await readdir(join(dir, "skills", ".mono-agent-backups"))).toHaveLength(1);
  });

  it.each(["empty", "operator file", "replacement"])("guards the first reference directory on failure: %s", async kind => {
    await install(plain);
    const notes = join(refs, "operator.md");
    await expect(skills.updateManagedProjectSkills(dir, {
      ...next,
      beforeActivate: async path => {
        if (kind === "replacement" && path === add) {
          await rename(refs, join(dir, "moved"));
          await mkdir(refs);
          throw new Error("replacement");
        }
        if (path !== ledger) return;
        if (kind === "operator file") await writeFile(notes, "keep");
        throw new Error("ledger failure");
      },
    })).rejects.toThrow(/restored.*retryable/u);
    if (kind === "empty") await missing(refs);
    else if (kind === "operator file") expect(await readFile(notes, "utf8")).toBe("keep");
    else expect(await readdir(refs)).toEqual([]);
    expect((await skills.checkManagedProjectSkills(dir, plain)).ok).toBe(true);
  });
});

describe("managed skill file transaction", () => {
  beforeEach(async () => {
    await install();
    await chmod(ledger, 0o640);
    await chmod(drop, 0o600);
    await chmod(change, 0o644);
  });

  it("publishes references before the core, removes obsolete files, and activates the ledger last", async () => {
    const body = join(skill, "SKILL.md");
    const sibling = join(refs, "my-notes.md");
    await writeFile(sibling, "private notes");
    await symlink(sibling, join(refs, "unrelated-link"));
    const previous = [change, drop, body, ledger];
    const before = await Promise.all(previous.map(snapshot));
    const events: string[] = [];
    const claims: string[] = [];
    const publications: string[] = [];
    const options = { bundle: bundle({ "references/add.md": "added", "references/change.md": "new version" }, "new core") };
    const result = await skills.updateManagedProjectSkills(dir, {
      ...options,
      beforeActivate: async path => {
        if (events.length === 0) {
          await expect(skills.updateManagedProjectSkills(dir, next)).rejects.toThrow(/Another managed project-skill update/u);
        }
        events.push(path);
      },
      beforeTargetClaim: async path => { claims.push(path); },
      beforePublish: async path => { publications.push(path); },
      beforeRetire: async path => { events.push(path); },
    });
    expect(result.updated).toEqual([add, change, body]);
    expect(result.removed).toEqual([drop]);
    expect(events).toEqual([add, change, body, drop, ledger]);
    expect(claims).toEqual([add, change, body, ledger]);
    expect(publications).toEqual(claims);
    expect(await Promise.all(previous.map(path => snapshot(join(result.backupDir!, relative(join(dir, "skills"), path)))))).toEqual(before);
    expect(await readFile(sibling, "utf8")).toBe("private notes");
    expect(await readFile(join(refs, "unrelated-link"), "utf8")).toBe("private notes");
    expect(await snapshot(change)).toEqual({ bytes: "new version", mode: 0o644 });
    expect(await snapshot(add)).toEqual({ bytes: "added", mode: 0o600 });
    await missing(drop);
    expect((await skills.checkManagedProjectSkills(dir, options)).ok).toBe(true);
    expect((await skills.updateManagedProjectSkills(dir, options)).backupDir).toBeUndefined();
  });

  it("leaves a ready core untouched and refuses a modified drop even when other repairs are possible", async () => {
    const path = join(skill, "SKILL.md");
    const before = await stat(path, { bigint: true });
    await writeFile(drop, "operator edit");
    await expect(skills.updateManagedProjectSkills(dir, next)).rejects.toThrow(/operator-modified.*drop.md/u);
    expect(await readFile(drop, "utf8")).toBe("operator edit");
    await missing(add);
    await writeFile(drop, "prior drop");
    const result = await skills.updateManagedProjectSkills(dir, next);
    expect(result.updated).toEqual([add, change]);
    await missing(join(result.backupDir!, name, "SKILL.md"));
    expect(await stat(path, { bigint: true })).toMatchObject({ ino: before.ino, mtimeNs: before.mtimeNs });
  });

  it("cleans absent dropped references in the ledger only and leaves empty directories", async () => {
    await rm(change);
    await rm(drop);
    expect((await skills.checkManagedProjectSkills(dir, plain)).statuses.at(-1)?.status).toBe("stale");
    await expect(initMonoAgentFolder({ dir })).rejects.toThrow(/--update/u);
    const beforeRetire = vi.fn();
    const result = await skills.updateManagedProjectSkills(dir, { ...plain, beforeRetire });
    expect(result).toMatchObject({ updated: [], removed: [], ok: true });
    expect(beforeRetire).not.toHaveBeenCalled();
    expect(await readdir(refs)).toEqual([]);
    expect(await readdir(result.backupDir!)).toEqual([basename(ledger)]);
  });

  it.each(["mid-update", "ledger"])("restores bytes, modes and lock after a %s failure; retry succeeds", async phase => {
    const files = [change, drop, ledger];
    const before = await Promise.all(files.map(snapshot));
    await expect(skills.updateManagedProjectSkills(dir, {
      ...next,
      beforePublish: async path => {
        if (path !== (phase === "ledger" ? ledger : change)) return;
        expect(await readFile(add, "utf8")).toBe("added");
        if (phase === "ledger") await missing(drop);
        throw new Error("injected publication failure");
      },
    })).rejects.toThrow(/injected publication failure.*restored.*retryable/u);
    expect(await Promise.all(files.map(snapshot))).toEqual(before);
    await missing(add);
    await missing(join(dir, "skills", ".mono-agent-managed.lock"));
    expect((await skills.updateManagedProjectSkills(dir, next)).ok).toBe(true);
  });

  it.each(["create", "claim", "remove", "ledger"])("preserves a concurrent edit at %s", async phase => {
    const target = { create: add, claim: change, remove: drop, ledger }[phase]!;
    const edit = async (path: string) => {
      if (path === target) await writeFile(path, "operator copy");
    };
    await expect(skills.updateManagedProjectSkills(dir, {
      ...next,
      beforePublish: async path => { if (phase === "create") await edit(path); },
      beforeTargetClaim: async path => { if (phase === "claim") await edit(path); },
      beforeRetire: edit,
      beforeActivate: async path => { if (phase === "ledger") await edit(path); },
    })).rejects.toThrow(/concurrently|left untouched/u);
    expect(await readFile(target, "utf8")).toBe("operator copy");
    if (target !== change) expect(await readFile(change, "utf8")).toBe("prior change");
    if (target !== drop) expect(await readFile(drop, "utf8")).toBe("prior drop");
    if (target !== add) await missing(add);
    await missing(join(dir, "skills", ".mono-agent-managed.lock"));
  });

  it.each(["added", "replaced", "removed"])("does not undo a concurrent edit to a previously %s file", async phase => {
    const target = { added: add, replaced: change, removed: drop }[phase]!;
    const before = await snapshot(ledger);
    await expect(skills.updateManagedProjectSkills(dir, {
      ...next,
      beforeActivate: async path => {
        if (path === ledger) await writeFile(target, "operator copy");
      },
    })).rejects.toThrow(/rollback was incomplete: .*Recover from .*\.mono-agent-backups/u);
    expect(await readFile(target, "utf8")).toBe("operator copy");
    expect(await snapshot(ledger)).toEqual(before);
    await missing(join(dir, "skills", ".mono-agent-managed.lock"));
  });

  it.each(["beforeActivate", "beforeTargetClaim", "beforePublish", "beforeRetire"])(
    "rechecks the reference parent after %s", async hook => {
      const outside = join(dir, "outside");
      await mkdir(outside);
      await writeFile(join(outside, "drop.md"), "outside");
      const swap = async (path: string) => {
        if (path !== (hook === "beforeRetire" ? drop : add)) return;
        await rename(refs, join(dir, "moved"));
        await symlink(outside, refs, "dir");
      };
      await expect(skills.updateManagedProjectSkills(dir, { ...next, [hook]: swap })).rejects.toThrow(/real directory/u);
      expect(await readdir(outside)).toEqual(["drop.md"]);
      expect(await readFile(join(outside, "drop.md"), "utf8")).toBe("outside");
      await missing(join(dir, "skills", ".mono-agent-managed.lock"));
    },
  );
});
