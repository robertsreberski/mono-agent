import * as fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  canRetireSource, claimRepo, claimSourceContainer, classifySourceLocation, identityOf, prepareSourceLocation, reservationPaths, retireReservation, verifyReservation,
} from "../service/update/handoff-reservation.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, renameSync: vi.fn(actual.renameSync), rmdirSync: vi.fn(actual.rmdirSync) };
});

const OP = "op-0123456789abcdef";
const roots: string[] = [];
afterEach(() => {
  vi.clearAllMocks();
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
    expect(() => verifyReservation(paths, { source, repo })).not.toThrow();
  });

  it.each(OCCUPIERS)("never adopts or replaces an occupied source (%s), and cleanup leaves it", async (_name, occupy) => {
    const paths = reservationPaths(home());
    occupy(paths.source);
    const before = identityOf(lstatSync(paths.source));
    await expect(claimSourceContainer(paths)).rejects.toMatchObject({ code: "managed-clone-path-unsafe" });
    // Nothing recorded: the cleanup path never removes it, and says so.
    expect(await retireReservation(paths, undefined, OP)).toMatchObject({ kind: "left", detail: expect.stringMatching(/did not record creating the managed checkout location/u) });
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
    expect(() => verifyReservation(paths, { source, repo })).toThrow(/replaced/u);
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

  it("frees the clone path and retains only the newest proved discard", async () => {
    // Container only (the move failed before creating repo): a non-recursive rmdir.
    let paths = reservationPaths(home());
    let source = await claimSourceContainer(paths);
    expect(await retireReservation(paths, { source }, OP)).toEqual({ kind: "removed" });
    expect(existsSync(paths.source)).toBe(false);
    paths = reservationPaths(home());
    const next = "op-fedcba9876543210";
    for (const id of [OP, next]) {
      source = await claimSourceContainer(paths);
      const repo = await claimRepo(paths, source);
      writeFileSync(join(paths.repo, "file.txt"), id);
      const aside = join(paths.discarded, id, "repo");
      expect(await retireReservation(paths, { source, repo }, id, { prune: true })).toMatchObject({ kind: "set-aside", detail: expect.stringContaining(aside) });
      expect(existsSync(paths.source)).toBe(false);
      expect(readFileSync(join(aside, "file.txt"), "utf8")).toBe(id);
      expect(identityOf(lstatSync(aside))).toBe(repo);
    }
    expect(readdirSync(paths.discarded)).toEqual([next]);
  });

  it("leaves mixed and replaced source locations alone", async () => {
    const paths = reservationPaths(home());
    let source = await claimSourceContainer(paths);
    const repo = await claimRepo(paths, source);
    writeFileSync(join(paths.source, "foreign.txt"), "x");
    expect(await retireReservation(paths, { source, repo }, OP)).toMatchObject({ kind: "left" });
    expect(existsSync(paths.repo)).toBe(true);
    expect(readFileSync(join(paths.source, "foreign.txt"), "utf8")).toBe("x");
    rmSync(paths.source, { recursive: true });
    source = await claimSourceContainer(paths);
    // A container holding something this move did not create: rmdir cannot remove it.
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

  it.each([undefined, "", '{"schema":'])("recreates an interrupted private discard reservation (%j)", async (receipt) => {
    const paths = reservationPaths(home());
    const source = await claimSourceContainer(paths);
    const repo = await claimRepo(paths, source);
    writeFileSync(join(paths.repo, "file.txt"), "built");
    const directory = join(paths.discarded, OP);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (receipt !== undefined) writeFileSync(join(directory, "reservation.json"), receipt, { mode: 0o600 });
    expect(await canRetireSource(paths, { source, repo }, OP)).toBe(true);
    // Status did not touch the interruption evidence.
    expect(readdirSync(directory)).toEqual(receipt === undefined ? [] : ["reservation.json"]);
    expect(await retireReservation(paths, { source, repo }, OP)).toMatchObject({ kind: "set-aside" });
    expect(readFileSync(join(directory, "repo", "file.txt"), "utf8")).toBe("built");
    expect(identityOf(lstatSync(join(directory, "repo")))).toBe(repo);
    expect(existsSync(paths.source)).toBe(false);
  });

  it.each(["foreign-checkout", "foreign-receipt", "nonprivate", "symlink", "replaced-source"])("refuses an unsafe interrupted discard (%s)", async (kind) => {
    const paths = reservationPaths(home());
    const source = await claimSourceContainer(paths);
    const repo = await claimRepo(paths, source);
    writeFileSync(join(paths.repo, "file.txt"), "built");
    const directory = join(paths.discarded, OP);
    const receipt = join(directory, "reservation.json");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (kind === "foreign-checkout") mkdirSync(join(directory, "repo"), { mode: 0o700 });
    if (kind === "foreign-receipt") writeFileSync(receipt, '{"owner":"mine"}', { mode: 0o600 });
    if (kind === "nonprivate") writeFileSync(receipt, "", { mode: 0o644 });
    if (kind === "symlink") symlinkSync(join(paths.repo, "file.txt"), receipt);
    if (kind === "replaced-source") {
      writeFileSync(receipt, "", { mode: 0o600 });
      renameSync(paths.repo, join(paths.source, "original"));
      mkdirSync(paths.repo, { mode: 0o700 });
    }
    const before = readdirSync(directory);
    expect(await canRetireSource(paths, { source, repo }, OP)).toBe(false);
    expect(await retireReservation(paths, { source, repo }, OP)).toMatchObject({ kind: "left" });
    expect(existsSync(paths.repo)).toBe(true);
    expect(readdirSync(directory)).toEqual(before);
  });

  it.each(["rename", "rmdir"])("retries a recorded discard after interruption at %s", async (boundary) => {
    const paths = reservationPaths(home());
    const source = await claimSourceContainer(paths);
    const repo = await claimRepo(paths, source);
    writeFileSync(join(paths.repo, "file.txt"), "built");
    const action = boundary === "rename" ? fs.renameSync : fs.rmdirSync;
    vi.mocked(action).mockImplementationOnce(() => { throw new Error(`interrupted before ${boundary}`); });
    expect(await retireReservation(paths, { source, repo }, OP)).toMatchObject({ kind: "left", detail: expect.stringContaining("interrupted") });
    expect(existsSync(paths.repo)).toBe(boundary === "rename");
    const aside = join(paths.discarded, OP, "repo");
    expect(await retireReservation(paths, { source, repo }, OP)).toMatchObject({ kind: "set-aside" });
    expect(await retireReservation(paths, { source, repo }, OP)).toMatchObject({ kind: "set-aside" });
    expect(readFileSync(join(aside, "file.txt"), "utf8")).toBe("built");
    expect(existsSync(paths.source)).toBe(false);
  });

  it("never prunes a replaced checkout or an unrecorded destination", async () => {
    const paths = reservationPaths(home());
    const source = await claimSourceContainer(paths);
    const repo = await claimRepo(paths, source);
    expect(await retireReservation(paths, { source, repo }, OP)).toMatchObject({ kind: "set-aside" });
    const aside = join(paths.discarded, OP, "repo");
    renameSync(aside, join(paths.state.directory, "original"));
    mkdirSync(aside, { mode: 0o700 });
    writeFileSync(join(aside, "foreign.txt"), "mine");
    const stranger = join(paths.discarded, "op-stranger");
    mkdirSync(stranger, { mode: 0o700 });
    writeFileSync(join(stranger, "foreign.txt"), "mine too");
    const again = await claimSourceContainer(paths);
    const next = await claimRepo(paths, again);
    expect(await retireReservation(paths, { source: again, repo: next }, "op-newest", { prune: true })).toMatchObject({ kind: "set-aside" });
    expect(readFileSync(join(aside, "foreign.txt"), "utf8")).toBe("mine");
    expect(readFileSync(join(stranger, "foreign.txt"), "utf8")).toBe("mine too");
  });

  it("relocates only an all-legacy layout and does not prune those checkouts", async () => {
    const paths = reservationPaths(home());
    mkdirSync(paths.source, { mode: 0o700 });
    const legacy = [`discarded-${OP}`, "discarded-op-another"];
    for (const name of legacy) {
      mkdirSync(join(paths.source, name), { mode: 0o700 });
      writeFileSync(join(paths.source, name, "file.txt"), name);
    }
    expect(await classifySourceLocation(paths)).toMatchObject({ kind: "legacy" });
    expect(existsSync(paths.discarded)).toBe(false);
    await prepareSourceLocation(paths);
    expect(existsSync(paths.source)).toBe(false);
    const [group] = readdirSync(paths.discarded);
    const source = await claimSourceContainer(paths);
    const repo = await claimRepo(paths, source);
    expect(await retireReservation(paths, { source, repo }, OP, { prune: true })).toMatchObject({ kind: "set-aside" });
    for (const name of legacy) expect(readFileSync(join(paths.discarded, group!, "source", name, "file.txt"), "utf8")).toBe(name);
  });

  it.each(["mixed", "wrong-mode", "symlink", "invalid-id"])("leaves %s legacy-like contents alone", async (kind) => {
    const paths = reservationPaths(home());
    mkdirSync(paths.source, { mode: 0o700 });
    const legacy = join(paths.source, `discarded-${OP}`);
    if (kind === "symlink") symlinkSync(paths.state.directory, legacy);
    else mkdirSync(legacy, { mode: kind === "wrong-mode" ? 0o755 : 0o700 });
    if (kind === "mixed") writeFileSync(join(paths.source, "foreign.txt"), "keep");
    if (kind === "invalid-id") renameSync(legacy, join(paths.source, "discarded-op-x"));
    const before = readdirSync(paths.source);
    expect(await classifySourceLocation(paths)).toMatchObject({ kind: "blocked" });
    await expect(prepareSourceLocation(paths)).rejects.toThrow();
    expect(readdirSync(paths.source)).toEqual(before);
    expect(existsSync(paths.discarded)).toBe(false);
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
