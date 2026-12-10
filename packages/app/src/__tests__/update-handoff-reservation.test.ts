import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  claimRepo, claimSourceContainer, identityOf, removeReservation, reservationPaths, verifyReservation,
} from "../service/update/handoff-reservation.js";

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
    expect(await removeReservation(paths, undefined)).toMatchObject({ kind: "left", detail: expect.stringMatching(/did not record creating it/u) });
    expect(identityOf(lstatSync(paths.source))).toBe(before);
  });

  it.each(OCCUPIERS)("never adopts or replaces %s that appeared at repo, and cleanup leaves it and its container", async (_name, occupy) => {
    const paths = reservationPaths(home());
    const source = await claimSourceContainer(paths);
    occupy(paths.repo);
    const before = identityOf(lstatSync(paths.repo));
    await expect(claimRepo(paths, source)).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    // Collision through the cleanup path: only source is recorded, so nothing at repo is removed.
    expect(await removeReservation(paths, { source })).toMatchObject({ kind: "left" });
    expect(identityOf(lstatSync(paths.repo))).toBe(before);
    expect(existsSync(paths.source)).toBe(true);
  });

  it("leaves a repo that was replaced after the claim (collision) and its container, removing nothing", async () => {
    const paths = reservationPaths(home());
    const source = await claimSourceContainer(paths);
    const repo = await claimRepo(paths, source);
    rmSync(paths.repo, { recursive: true });
    mkdirSync(paths.repo, { mode: 0o700 });
    writeFileSync(join(paths.repo, "theirs.txt"), "x");
    await expect(verifyReservation(paths, { source, repo })).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    expect(await removeReservation(paths, { source, repo })).toMatchObject({ kind: "left", detail: expect.stringMatching(/not the checkout this move recorded/u) });
    expect(existsSync(join(paths.repo, "theirs.txt"))).toBe(true);
  });

  it("refuses a source container that was replaced after the claim", async () => {
    const paths = reservationPaths(home());
    const source = await claimSourceContainer(paths);
    rmSync(paths.source, { recursive: true });
    mkdirSync(paths.source, { mode: 0o700 });
    await expect(claimRepo(paths, source)).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    expect(existsSync(paths.repo)).toBe(false);
    expect(await removeReservation(paths, { source })).toMatchObject({ kind: "left" });
    expect(existsSync(paths.source)).toBe(true);
  });

  it("removes exactly its recorded reservation, never a foreign entry beside it", async () => {
    // Container only.
    let paths = reservationPaths(home());
    let source = await claimSourceContainer(paths);
    expect(await removeReservation(paths, { source })).toEqual({ kind: "removed" });
    expect(existsSync(paths.source)).toBe(false);
    // Container and its populated checkout.
    paths = reservationPaths(home());
    source = await claimSourceContainer(paths);
    let repo = await claimRepo(paths, source);
    mkdirSync(join(paths.repo, ".git"));
    writeFileSync(join(paths.repo, "file.txt"), "built\n");
    expect(await removeReservation(paths, { source, repo })).toEqual({ kind: "removed" });
    expect(existsSync(paths.source)).toBe(false);
    // Something foreign beside the checkout: the checkout goes, the foreign entry and the container stay.
    paths = reservationPaths(home());
    source = await claimSourceContainer(paths);
    repo = await claimRepo(paths, source);
    writeFileSync(join(paths.source, "foreign.txt"), "x");
    expect(await removeReservation(paths, { source, repo })).toMatchObject({ kind: "left" });
    expect(existsSync(join(paths.source, "foreign.txt"))).toBe(true);
    // Another container at the path: left in place.
    rmSync(paths.source, { recursive: true });
    mkdirSync(paths.source, { mode: 0o700 });
    expect(await removeReservation(paths, { source })).toMatchObject({ kind: "left" });
    expect(existsSync(paths.source)).toBe(true);
    rmSync(paths.source, { recursive: true });
    expect(await removeReservation(paths, { source })).toEqual({ kind: "absent" });
    expect(await removeReservation(paths, undefined)).toEqual({ kind: "absent" });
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
