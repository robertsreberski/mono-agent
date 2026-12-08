import { beforeEach, describe, expect, it, vi } from "vitest";

import { prepareSrtSocketTemp } from "../sandbox/srt-socket-temp.js";

const fs = vi.hoisted(() => ({ chmod: vi.fn(), lstat: vi.fn(), mkdtemp: vi.fn(), rm: vi.fn() }));
vi.mock("node:fs/promises", () => fs);

const deep = `/${"x".repeat(150)}`;
const acceptsPath = () => false;
const privateDirectory = "/private/tmp/mono-srt-abc123";

beforeEach(() => {
  vi.resetAllMocks();
  fs.lstat.mockResolvedValue({ isDirectory: () => true, uid: 0, mode: 0o1777 });
  fs.mkdtemp.mockResolvedValue(privateDirectory);
  fs.rm.mockResolvedValue(undefined);
});

describe("SRT socket temp directory", () => {
  it("keeps a path that fits including the trailing NUL, and switches one byte later", async () => {
    const longestRoot = 103 - Buffer.byteLength("/srt-mux-99999-0.sock");
    const fits = `/${"x".repeat(longestRoot - 1)}`;
    await expect(prepareSrtSocketTemp("darwin", { TMPDIR: fits }, acceptsPath)).resolves.toBeUndefined();
    expect(fs.mkdtemp).not.toHaveBeenCalled();
    const temp = await prepareSrtSocketTemp("darwin", { TMPDIR: `${fits}x` }, acceptsPath);
    expect(temp?.path).toBe(privateDirectory);
    await temp?.cleanup();
  });

  it("counts UTF-8 bytes and honors POSIX temp environment precedence", async () => {
    await expect(prepareSrtSocketTemp("darwin", { TMPDIR: "/short", TEMP: deep, TMP: deep }, acceptsPath)).resolves.toBeUndefined();
    await expect(prepareSrtSocketTemp("darwin", { TMPDIR: undefined, TMP: "/short", TEMP: deep }, acceptsPath)).resolves.toBeUndefined();
    await expect(prepareSrtSocketTemp("darwin", { TMPDIR: "" }, acceptsPath)).resolves.toBeUndefined();
    expect(fs.mkdtemp).not.toHaveBeenCalled();
    const temp = await prepareSrtSocketTemp("darwin", { TMP: `/${"é".repeat(50)}` }, acceptsPath);
    expect(temp?.path).toBe(privateDirectory);
    await temp?.cleanup();
  });

  it("uses a deep TMP over a short TEMP when TMPDIR is unset", async () => {
    const temp = await prepareSrtSocketTemp("darwin", { TMP: deep, TEMP: "/short" }, acceptsPath);
    expect(temp?.path).toBe(privateDirectory);
    await temp?.cleanup();
  });

  it("does not alter Linux launches even with an overflowing TMPDIR", async () => {
    const policyCheck = vi.fn();
    await expect(prepareSrtSocketTemp("linux", { TMPDIR: deep }, policyCheck)).resolves.toBeUndefined();
    expect(policyCheck).not.toHaveBeenCalled();
    expect(fs.lstat).not.toHaveBeenCalled();
    expect(fs.mkdtemp).not.toHaveBeenCalled();
  });

  it("sets private permissions and cleans up only its own directory, once", async () => {
    const temp = await prepareSrtSocketTemp("darwin", { TMPDIR: deep }, acceptsPath);
    expect(fs.mkdtemp).toHaveBeenCalledExactlyOnceWith("/private/tmp/mono-srt-");
    expect(fs.chmod).toHaveBeenCalledExactlyOnceWith(privateDirectory, 0o700);
    expect(fs.rm).not.toHaveBeenCalled();
    await Promise.all([temp?.cleanup(), temp?.cleanup()]);
    expect(fs.rm).toHaveBeenCalledExactlyOnceWith(privateDirectory, { recursive: true, force: true });
  });

  it("uses neither a sandbox-writable root nor an unsafe shared parent", async () => {
    fs.lstat.mockResolvedValue({ isDirectory: () => true, uid: 0, mode: 0o777 });
    await expect(prepareSrtSocketTemp("darwin", { TMPDIR: deep }, (root) => root === "/private/tmp"))
      .rejects.toThrow(/no private short SRT socket directory/iu);
    expect(fs.lstat).toHaveBeenCalledExactlyOnceWith("/private/var/tmp");
    expect(fs.mkdtemp).not.toHaveBeenCalled();
  });

  it("removes a partially prepared directory if hardening its permissions fails", async () => {
    fs.chmod.mockRejectedValue(new Error("injected chmod failure"));
    await expect(prepareSrtSocketTemp("darwin", { TMPDIR: deep }, acceptsPath)).rejects.toThrow("injected chmod failure");
    expect(fs.rm).toHaveBeenCalledExactlyOnceWith(privateDirectory, { recursive: true, force: true });
  });
});
