import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hasRetiredPiSessionsRoot, MonoAgentConfigError } from "@mono-agent/config";
import { probeUnsupportedSessionsRoot } from "@mono-agent/turn/engine/sessions.js";
import { assertDefaultSessionsRootAdoptable, assertNoOldSessionsRoot, assertSupportedSessionsRoot } from "../conversation-admin/sessions-root.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe("read-only session root facts", () => {
  it("preserves raw callers' guards, own presence and error details", () => {
    for (const native of [undefined, null, false, "old", {}, Object.create({ piSessionsRoot: "inherited" })]) {
      expect(hasRetiredPiSessionsRoot(native)).toBe(false);
      expect(() => assertNoOldSessionsRoot({ providers: { piNative: native } })).not.toThrow();
    }
    for (const native of [{ piSessionsRoot: undefined }, { piSessionsRoot: null }, Object.assign([], { piSessionsRoot: "" })]) {
      expect(hasRetiredPiSessionsRoot(native)).toBe(true);
      try { assertNoOldSessionsRoot({ providers: { piNative: native }, runtime: { session: { root: "new" } } }); }
      catch (error) {
        expect(error).toBeInstanceOf(MonoAgentConfigError);
        expect(error).toMatchObject({ code: "invalid_json", details: { path: "providers.piNative.piSessionsRoot" },
          message: "providers.piNative.piSessionsRoot was renamed to runtime.session.root; move the value there" });
        expect((error as MonoAgentConfigError).details).not.toHaveProperty("paths");
        continue;
      }
      throw new Error("Expected retired-field refusal");
    }
  });

  it.each(["directory", "file", "symlink"])("refuses a present %s without modifying state", async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "root-preflight-")); roots.push(root);
    const path = join(root, "mono-v2");
    await expect(assertSupportedSessionsRoot(undefined)).resolves.toBeUndefined();
    expect(await probeUnsupportedSessionsRoot(root)).toBeUndefined();
    expect(await readdir(root)).toEqual([]);
    if (kind === "directory") { await mkdir(path); await writeFile(join(path, "evidence"), "fictional evidence"); }
    else if (kind === "file") await writeFile(path, "fictional evidence");
    else await symlink("absent-target", path);
    await chmod(root, 0o700);
    const before = await lstat(root);
    expect(await probeUnsupportedSessionsRoot(root)).toBe(path);
    const result = assertSupportedSessionsRoot(root);
    expect(result).toBeInstanceOf(Promise);
    await expect(result).rejects.toMatchObject({ code: "invalid_json", details: { path: "runtime.session.root" },
      message: `Sessions root contains ${path}, written by a pre-release build; restore a backup or remove it after checking nothing in it is needed. No automatic migration is supported.` });
    expect(await readdir(root)).toEqual(["mono-v2"]);
    expect((await lstat(root)).mode).toBe(before.mode);
    if (kind !== "symlink") expect(await readFile(kind === "file" ? path : join(path, "evidence"), "utf8")).toBe("fictional evidence");
  });

  it("propagates non-ENOENT errors instead of treating them as absence", async () => {
    const root = await mkdtemp(join(tmpdir(), "root-errors-")); roots.push(root);
    const file = join(root, "not-directory"); await writeFile(file, "fixture");
    await expect(probeUnsupportedSessionsRoot(file)).rejects.toMatchObject({ code: "ENOTDIR" });
    await expect(assertSupportedSessionsRoot(file)).rejects.toMatchObject({ code: "ENOTDIR" });
  });
});

describe("default sessions root adoption preflight", () => {
  async function agentDir(): Promise<{ readonly agent: string; readonly root: string }> {
    const agent = await mkdtemp(join(tmpdir(), "default-root-")); roots.push(agent);
    return { agent, root: join(agent, ".mono-agent", "sessions") };
  }

  it("accepts an absent, empty, interrupted or recognized store without creating or changing anything", async () => {
    const { agent, root } = await agentDir();
    await expect(assertDefaultSessionsRootAdoptable(root)).resolves.toBeUndefined();
    expect(await readdir(agent)).toEqual([]);
    await mkdir(root, { recursive: true, mode: 0o755 });
    await chmod(root, 0o755);
    await expect(assertDefaultSessionsRootAdoptable(root)).resolves.toBeUndefined();
    await mkdir(join(root, "locks"));
    await expect(assertDefaultSessionsRootAdoptable(root)).resolves.toBeUndefined();
    await writeFile(join(root, "locks", "catalog.sqlite"), "");
    await mkdir(join(root, "journals"));
    for (const suffix of ["", ".creating", ".importing", ".upgrading"]) {
      await writeFile(join(root, "journals", `${"b".repeat(64)}.jsonl${suffix}`), "{}\n");
    }
    await writeFile(join(root, "locks", `${"b".repeat(64)}.sqlite`), "");
    await mkdir(join(root, "aliases"));
    await expect(assertDefaultSessionsRootAdoptable(root)).resolves.toBeUndefined();
    expect((await lstat(root)).mode & 0o777).toBe(0o755);
  });

  it.each([
    ["catalogue beside an unrelated file", "notes.txt"],
    ["unrelated file in journals", "journals/notes.jsonl"],
    ["unrelated directory in locks", "locks/archive"],
    ["alias projection", "aliases/fictional.json"],
    ["journals without a catalogue", "journals"],
  ])("refuses a store-shaped root with %s", async (_label, entry) => {
    const { root } = await agentDir();
    await mkdir(join(root, "locks"), { recursive: true });
    if (entry !== "journals") await writeFile(join(root, "locks", "catalog.sqlite"), "");
    await mkdir(join(root, "journals")); await mkdir(join(root, "aliases"));
    await writeFile(join(root, "journals", `${"c".repeat(64)}.jsonl`), "{}\n");
    if (entry === "locks/archive") await mkdir(join(root, entry));
    else if (entry !== "journals") await writeFile(join(root, entry), "fictional evidence");
    await expect(assertDefaultSessionsRootAdoptable(root)).rejects.toMatchObject({
      code: "invalid_json", details: { reason: "default_root_unsafe" },
      message: expect.stringContaining(entry === "journals" ? "has no locks/catalog.sqlite" : entry),
    });
    if (entry !== "journals" && entry !== "locks/archive") expect(await readFile(join(root, entry), "utf8")).toBe("fictional evidence");
  });

  it("keeps the pre-release refusal for a default root", async () => {
    const { root } = await agentDir();
    await mkdir(join(root, "mono-v2"), { recursive: true });
    await expect(assertDefaultSessionsRootAdoptable(root)).rejects.toThrow("written by a pre-release build");
  });

  it.each(["unrelated file", "unrelated directory", "symlinked catalogue", "symlinked root", "symlinked parent", "file root"])(
    "refuses %s and leaves it untouched", async (kind) => {
      const { agent, root } = await agentDir();
      const outside = join(agent, "outside"); await mkdir(outside);
      await writeFile(join(outside, "keep.txt"), "fictional evidence");
      const parent = join(agent, ".mono-agent");
      if (kind === "symlinked parent") await symlink(outside, parent);
      else await mkdir(parent);
      if (kind === "symlinked root") await symlink(outside, root);
      else if (kind === "file root") await writeFile(root, "fictional evidence");
      else if (kind !== "symlinked parent") await mkdir(root);
      if (kind === "unrelated file") await writeFile(join(root, "notes.txt"), "fictional evidence");
      if (kind === "unrelated directory") await mkdir(join(root, "photos"));
      if (kind === "symlinked catalogue") {
        await mkdir(join(root, "locks"));
        await symlink(join(outside, "keep.txt"), join(root, "locks", "catalog.sqlite"));
      }
      await expect(assertDefaultSessionsRootAdoptable(root)).rejects.toMatchObject({
        code: "invalid_json", details: { path: "runtime.session.root", root, reason: "default_root_unsafe" },
        message: expect.stringContaining("or to false to keep sessions in memory"),
      });
      expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("fictional evidence");
    });

  it("refuses overlap with other configured state but allows a containing workspace", async () => {
    const { agent, root } = await agentDir();
    await expect(assertDefaultSessionsRootAdoptable(root, [
      { label: "runtime.workspace", path: agent, mayContainRoot: true },
      { label: "artifacts.dir", path: join(agent, ".mono-agent", "artifacts") },
    ])).resolves.toBeUndefined();
    await mkdir(join(agent, "outside")); await mkdir(join(agent, ".mono-agent"));
    await symlink(join(agent, ".mono-agent"), join(agent, "outside", "alias"));
    for (const neighbor of [
      { label: "artifacts.dir", path: join(agent, ".mono-agent") },
      { label: "memory.path", path: join(root, "memory") },
      { label: "runtime.workspace", path: join(root, "work"), mayContainRoot: true },
      // A configured path reaching the store through a symlinked ancestor.
      { label: "runtime.workspace", path: join(agent, "outside", "alias", "sessions", "work"), mayContainRoot: true },
    ]) {
      await expect(assertDefaultSessionsRootAdoptable(root, [neighbor]), neighbor.label).rejects.toThrow(`overlaps ${neighbor.label}`);
    }
    expect((await readdir(agent)).sort()).toEqual([".mono-agent", "outside"]);
    expect(await readdir(join(agent, ".mono-agent"))).toEqual([]);
  });
});
