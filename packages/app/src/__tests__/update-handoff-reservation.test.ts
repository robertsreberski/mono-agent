import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  claimRepo, claimSourceContainer, identityOf, reservationPaths, retireReservation, verifyReservation,
} from "../service/update/handoff-reservation.js";

const OP = "op-0123456789abcdef";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function home(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mono-agent-reservation-")));
  roots.push(root);
  const updates = join(root, ".mono-agent", "updates");
  mkdirSync(updates, { recursive: true, mode: 0o700 });
  chmodSync(join(root, ".mono-agent"), 0o700);
  chmodSync(updates, 0o700);
  return root;
}

const OCCUPIERS: readonly [string, (path: string) => void][] = [
  ["an empty directory", (path) => { mkdirSync(path); }],
  ["a non-empty directory", (path) => { mkdirSync(path); writeFileSync(join(path, "mine"), "x"); }],
  ["a file", (path) => { writeFileSync(path, "x"); }],
  ["a symlink", (path) => { symlinkSync("/nonexistent-example", path); }],
];

describe("managed clone reservation — exclusive creation, proven cleanup", () => {
  it("creates source and then repo exclusively (0700), each recorded by identity", async () => {
    const paths = reservationPaths(home());
    const source = await claimSourceContainer(paths);
    const repo = await claimRepo(paths, source);
    expect(lstatSync(paths.source).mode & 0o777).toBe(0o700);
    expect(lstatSync(paths.repo).mode & 0o777).toBe(0o700);
    expect(identityOf(lstatSync(paths.repo))).toBe(repo);
    await expect(verifyReservation(paths, { source, repo })).resolves.toBeUndefined();
  });

  it.each(OCCUPIERS)("never adopts or replaces an occupied source (%s), and cleanup leaves it", async (_name, occupy) => {
    const paths = reservationPaths(home());
    occupy(paths.source);
    const before = identityOf(lstatSync(paths.source));
    await expect(claimSourceContainer(paths)).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    // Nothing recorded: the cleanup path never removes it, and says so.
    expect(await retireReservation(paths, undefined, OP)).toMatchObject({ kind: "left", detail: expect.stringMatching(/did not record creating it/u) });
    expect(identityOf(lstatSync(paths.source))).toBe(before);
  });

  it.each(OCCUPIERS)("never adopts or replaces %s that appeared at repo, and cleanup leaves it and its container", async (_name, occupy) => {
    const paths = reservationPaths(home());
    const source = await claimSourceContainer(paths);
    occupy(paths.repo);
    const before = identityOf(lstatSync(paths.repo));
    await expect(claimRepo(paths, source)).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    // Collision through the cleanup path: only source is recorded, so nothing at repo is removed.
    expect(await retireReservation(paths, { source }, OP)).toMatchObject({ kind: "left" });
    expect(identityOf(lstatSync(paths.repo))).toBe(before);
    expect(existsSync(paths.source)).toBe(true);
  });

  it("leaves a repo that was replaced after the claim (collision) and its container, removing nothing", async () => {
    const paths = reservationPaths(home());
    const source = await claimSourceContainer(paths);
    const repo = await claimRepo(paths, source);
    // Keep the original alive so the replacement cannot reuse its inode (Linux reuses freed inodes).
    renameSync(paths.repo, `${paths.repo}.replaced`);
    mkdirSync(paths.repo, { mode: 0o700 });
    writeFileSync(join(paths.repo, "theirs.txt"), "x");
    await expect(verifyReservation(paths, { source, repo })).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    expect(await retireReservation(paths, { source, repo }, OP)).toMatchObject({ kind: "left", detail: expect.stringMatching(/not the checkout this move recorded/u) });
    expect(existsSync(join(paths.repo, "theirs.txt"))).toBe(true);
  });

  it("refuses a source container that was replaced after the claim", async () => {
    const paths = reservationPaths(home());
    const source = await claimSourceContainer(paths);
    // Keep the original alive so the replacement cannot reuse its inode (Linux reuses freed inodes).
    renameSync(paths.source, `${paths.source}.replaced`);
    mkdirSync(paths.source, { mode: 0o700 });
    await expect(claimRepo(paths, source)).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    expect(existsSync(paths.repo)).toBe(false);
    expect(await retireReservation(paths, { source }, OP)).toMatchObject({ kind: "left" });
    expect(existsSync(paths.source)).toBe(true);
  });

  it("removes only an empty recorded container, and sets a recorded checkout aside without deleting anything", async () => {
    // Container only (the move failed before creating repo): a non-recursive rmdir.
    let paths = reservationPaths(home());
    let source = await claimSourceContainer(paths);
    expect(await retireReservation(paths, { source }, OP)).toEqual({ kind: "removed" });
    expect(existsSync(paths.source)).toBe(false);
    // Container and its populated checkout: renamed aside inside source, every byte kept; source stays.
    paths = reservationPaths(home());
    source = await claimSourceContainer(paths);
    let repo = await claimRepo(paths, source);
    mkdirSync(join(paths.repo, ".git"));
    writeFileSync(join(paths.repo, "file.txt"), "built\n");
    const retired = await retireReservation(paths, { source, repo }, OP);
    expect(retired).toMatchObject({ kind: "set-aside", detail: expect.stringContaining(`discarded-${OP}`) });
    expect((retired as { detail: string }).detail).toContain(`Remove ${paths.source}`);
    expect(existsSync(paths.repo)).toBe(false);
    expect(readFileSync(join(paths.source, `discarded-${OP}`, "file.txt"), "utf8")).toBe("built\n");
    expect(identityOf(lstatSync(join(paths.source, `discarded-${OP}`)))).toBe(repo);
    // The next move refuses until the owner removes source.
    await expect(claimSourceContainer(paths)).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    // Something foreign beside the checkout: the checkout is set aside, the foreign entry stays.
    paths = reservationPaths(home());
    source = await claimSourceContainer(paths);
    repo = await claimRepo(paths, source);
    writeFileSync(join(paths.source, "foreign.txt"), "x");
    expect(await retireReservation(paths, { source, repo }, OP)).toMatchObject({ kind: "set-aside" });
    expect(existsSync(join(paths.source, "foreign.txt"))).toBe(true);
    // A container holding something this move did not create: rmdir cannot remove it.
    paths = reservationPaths(home());
    source = await claimSourceContainer(paths);
    writeFileSync(join(paths.source, "foreign.txt"), "x");
    expect(await retireReservation(paths, { source }, OP)).toMatchObject({ kind: "left" });
    expect(existsSync(join(paths.source, "foreign.txt"))).toBe(true);
    // Another container at the path: left in place.
    // Keep the original alive so the replacement cannot reuse its inode (Linux reuses freed inodes).
    renameSync(paths.source, `${paths.source}.replaced`);
    mkdirSync(paths.source, { mode: 0o700 });
    expect(await retireReservation(paths, { source }, OP)).toMatchObject({ kind: "left" });
    expect(existsSync(paths.source)).toBe(true);
    rmSync(paths.source, { recursive: true });
    expect(await retireReservation(paths, { source }, OP)).toEqual({ kind: "absent" });
    expect(await retireReservation(paths, undefined, OP)).toEqual({ kind: "absent" });
  });

  it("never renames over an entry already at its set-aside name", async () => {
    const paths = reservationPaths(home());
    const source = await claimSourceContainer(paths);
    const repo = await claimRepo(paths, source);
    writeFileSync(join(paths.repo, "file.txt"), "built\n");
    mkdirSync(join(paths.source, `discarded-${OP}`));
    expect(await retireReservation(paths, { source, repo }, OP)).toMatchObject({ kind: "left", detail: expect.stringContaining("already exists") });
    expect(existsSync(join(paths.repo, "file.txt"))).toBe(true);
  });

  it("relies on mkdir never replacing anything", async () => {
    const root = home();
    for (const [, occupy] of OCCUPIERS) {
      const path = join(root, `x-${String(Math.random()).slice(2)}`);
      occupy(path);
      expect(() => { mkdirSync(path); }).toThrow(/EEXIST/u);
    }
  });
});
