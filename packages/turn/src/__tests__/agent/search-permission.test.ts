import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { globToolImpl } from "../../tools/files/glob.js";
import { grepToolImpl } from "../../tools/files/grep.js";
import { createToolContext } from "../../tools/shared/tool-context.js";
import { createFakeSandbox, testSandboxPolicy } from "../helpers/fake-sandbox.js";

const statFailure = vi.hoisted(() => ({ path: "", code: "EPERM" }));
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return { ...original, statSync(path: Parameters<typeof original.statSync>[0]) {
    if (path === statFailure.path) throw Object.assign(new Error(`${statFailure.code}: fixture search path`), { code: statFailure.code });
    return original.statSync(path);
  } };
});

it.each([globToolImpl, grepToolImpl])("classifies protected search process errors and keeps unprotected stat errno", async (search) => {
  const root = mkdtempSync(join(tmpdir(), "mono-search-permission-"));
  const localPermissionHelp = vi.fn(() => "Check the shared privacy app.");
  const ctx = createToolContext({ workspace: root, sandbox: createFakeSandbox(), localPermissionHelp });
  try {
    const protectedRoot = join(root, "internal");
    const options = { ctx, sandboxPolicy: testSandboxPolicy({ root, protectedRoots: [protectedRoot] }) };
    const run = (message: string, code: number, path = root) => search({ pattern: "fixture", path }, { ...options, sandboxEngine: {
      id: "fake", isAvailable: async () => true,
      prepareCommand: async () => ({ command: process.execPath, cwd: root,
        args: ["-e", `process.stderr.write(${JSON.stringify(message)});process.exit(${code});`], sandboxed: true }),
    } });
    expect(await run("private detail: Operation not permitted", 2)).toContain("If this was not a sandbox denial: Check the shared privacy app.");
    expect(await run("blocked by sandbox: EPERM", 2)).not.toContain("shared privacy app");
    expect(await run("", 1)).toMatch(/No (files|matches) found/u);
    expect(await run("EPERM", 2, protectedRoot)).not.toContain("shared privacy app");
    statFailure.path = root;
    expect(await search({ pattern: "fixture", path: root }, { ctx })).toContain("EPERM inspecting path.\n\nCheck the shared privacy app.");
    statFailure.code = "EACCES";
    expect(await search({ pattern: "fixture", path: root }, { ctx })).toBe("Error: EACCES inspecting path.");
    expect(localPermissionHelp).toHaveBeenCalledTimes(2);
  } finally { statFailure.path = ""; statFailure.code = "EPERM"; rmSync(root, { force: true, recursive: true }); }
});
