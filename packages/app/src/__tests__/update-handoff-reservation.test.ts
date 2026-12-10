import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  claimSourceContainer, createScratch, identityOf, publishScratch, removeReservation, reservationPaths, verifySourceContainer,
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

const OP = "op-0123456789abcdef";

describe("managed clone reservation — exclusive, no-clobber publication", () => {
  it("creates source exclusively and publishes the scratch as repo, keeping its inode", async () => {
    const paths = reservationPaths(home(), OP);
    const source = await claimSourceContainer(paths);
    expect(lstatSync(paths.source).mode & 0o777).toBe(0o700);
    const scratch = await createScratch(paths, source);
    writeFileSync(join(paths.scratch, "file.txt"), "built\n");
    const repo = await publishScratch(paths, { source, scratch });
    expect(repo).toBe(scratch);
    expect(identityOf(lstatSync(paths.repo))).toBe(scratch);
    expect(existsSync(paths.scratch)).toBe(false);
    expect(existsSync(join(paths.repo, "file.txt"))).toBe(true);
  });

  it.each([
    ["an empty directory", (path: string) => { mkdirSync(path); }],
    ["a non-empty directory", (path: string) => { mkdirSync(path); writeFileSync(join(path, "mine"), "x"); }],
    ["a file", (path: string) => { writeFileSync(path, "x"); }],
    ["a symlink", (path: string) => { symlinkSync("/nonexistent-example", path); }],
  ])("never adopts or replaces an occupied source: %s", async (_name, occupy) => {
    const paths = reservationPaths(home(), OP);
    occupy(paths.source);
    const before = lstatSync(paths.source);
    await expect(claimSourceContainer(paths)).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    expect(identityOf(lstatSync(paths.source))).toBe(identityOf(before));
  });

  it.each([
    ["an empty directory", (path: string) => { mkdirSync(path); }],
    ["a file", (path: string) => { writeFileSync(path, "x"); }],
    ["a symlink", (path: string) => { symlinkSync("/nonexistent-example", path); }],
  ])("refuses to publish over %s that appeared at repo, leaving it and the scratch intact", async (_name, occupy) => {
    const paths = reservationPaths(home(), OP);
    const source = await claimSourceContainer(paths);
    const scratch = await createScratch(paths, source);
    occupy(paths.repo);
    const before = identityOf(lstatSync(paths.repo));
    await expect(publishScratch(paths, { source, scratch })).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    expect(identityOf(lstatSync(paths.repo))).toBe(before);
    expect(identityOf(lstatSync(paths.scratch))).toBe(scratch);
  });

  it("refuses when its own claim is replaced, or filled, between the claim and the rename (collision)", async () => {
    const paths = reservationPaths(home(), OP);
    const source = await claimSourceContainer(paths);
    const scratch = await createScratch(paths, source);
    await expect(publishScratch(paths, { source, scratch }, {
      afterClaim: async () => {
        expect(lstatSync(paths.repo).isDirectory()).toBe(true);
        rmSync(paths.repo, { recursive: true });
        mkdirSync(paths.repo);
      },
    })).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    // The interloper's empty directory was not replaced; the scratch is untouched.
    expect(lstatSync(paths.repo).isDirectory()).toBe(true);
    expect(identityOf(lstatSync(paths.scratch))).toBe(scratch);
    // Something written into the claim itself is never replaced either.
    rmSync(paths.repo, { recursive: true });
    await expect(publishScratch(paths, { source, scratch }, {
      afterClaim: async () => { writeFileSync(join(paths.repo, "mine.txt"), "x"); },
    })).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    expect(existsSync(join(paths.repo, "mine.txt"))).toBe(true);
    expect(identityOf(lstatSync(paths.scratch))).toBe(scratch);
  });

  it("relies on rename never replacing a file, a symlink or a non-empty directory", async () => {
    const { renameSync } = await import("node:fs");
    const root = home();
    const from = join(root, "from");
    mkdirSync(from);
    for (const occupy of [(path: string) => { writeFileSync(path, "x"); }, (path: string) => { symlinkSync("/nonexistent-example", path); },
      (path: string) => { mkdirSync(path); writeFileSync(join(path, "x"), "x"); }]) {
      const to = join(root, `to-${String(Math.random()).slice(2)}`);
      occupy(to);
      expect(() => { renameSync(from, to); }).toThrow(/ENOTDIR|ENOTEMPTY|EEXIST/u);
      expect(existsSync(from)).toBe(true);
    }
  });

  it("refuses a source container that was replaced after the claim", async () => {
    const paths = reservationPaths(home(), OP);
    const source = await claimSourceContainer(paths);
    rmSync(paths.source, { recursive: true });
    mkdirSync(paths.source, { mode: 0o700 });
    await expect(verifySourceContainer(paths, source)).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    await expect(createScratch(paths, source)).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
  });

  it("removes exactly its own reservation on either side of the rename, and nothing foreign", async () => {
    // Before the rename (scratch not yet recorded).
    let paths = reservationPaths(home(), OP);
    let source = await claimSourceContainer(paths);
    await createScratch(paths, source);
    expect(await removeReservation(paths, { source })).toEqual({ kind: "ours" });
    expect(existsSync(paths.source)).toBe(false);
    // After the rename.
    paths = reservationPaths(home(), OP);
    source = await claimSourceContainer(paths);
    const scratch = await createScratch(paths, source);
    await publishScratch(paths, { source, scratch });
    expect(await removeReservation(paths, { source, scratch, repo: scratch })).toEqual({ kind: "ours" });
    expect(existsSync(paths.source)).toBe(false);
    // Something else inside, or another container at the path: left in place.
    paths = reservationPaths(home(), OP);
    source = await claimSourceContainer(paths);
    writeFileSync(join(paths.source, "foreign.txt"), "x");
    expect(await removeReservation(paths, { source })).toMatchObject({ kind: "foreign" });
    expect(existsSync(join(paths.source, "foreign.txt"))).toBe(true);
    rmSync(paths.source, { recursive: true });
    mkdirSync(paths.source, { mode: 0o700 });
    expect(await removeReservation(paths, { source })).toMatchObject({ kind: "foreign" });
    expect(existsSync(paths.source)).toBe(true);
    rmSync(paths.source, { recursive: true });
    expect(await removeReservation(paths, { source })).toEqual({ kind: "absent" });
  });
});
