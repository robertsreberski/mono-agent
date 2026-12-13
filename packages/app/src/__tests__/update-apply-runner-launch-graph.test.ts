import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { readBoundedClosureFile } from "../service/managed-runtime/managed-runtime-maintenance-entry.js";
import { UPDATE_APPLY_RUNNER_ENTRY_FILE } from "../service/update/apply-runner-entry-file.js";
import { UPDATE_APPLY_RUNNER_ENTRY_FILE as REEXPORTED } from "../service/update/apply-updater.js";

const source = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
/** Runtime (non-type) import specifiers of a module. */
const runtimeImports = (text: string): string[] =>
  [...text.matchAll(/^import\s+(?!type\b)[^;]*?from\s+"([^"]+)";/gmu)].map((match) => match[1]!);

let root: string | undefined;
afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("updater runner launch: nothing unauthenticated loads before closure verification", () => {
  it("takes the entry file name from a side-effect-free module, not the apply-updater graph", () => {
    expect(UPDATE_APPLY_RUNNER_ENTRY_FILE).toBe("update-apply-runner-entry.js");
    expect(REEXPORTED).toBe(UPDATE_APPLY_RUNNER_ENTRY_FILE);
    expect(runtimeImports(source("service/update/apply-runner-entry-file.ts"))).toEqual([]);
    for (const path of ["service/update/apply-runner-launch.ts", "update-apply-runner-entry.ts"]) {
      expect(runtimeImports(source(path))).not.toContain("./apply-updater.js");
      expect(runtimeImports(source(path))).not.toContain("./service/update/apply-updater.js");
    }
  });

  it("keeps the isolated-runtime declaration in the built runner entry", () => {
    const entry = readFileSync(new URL(`../../dist/${UPDATE_APPLY_RUNNER_ENTRY_FILE}`, import.meta.url), "utf8");
    const declarations = [...entry.matchAll(/^\/\/ mono-agent-update-runner-capabilities: (.*)$/gmu)];
    expect(declarations).toHaveLength(1);
    expect(declarations[0]?.[1]?.split(" ")).toContain("isolated-runtime-1");
  });

  it("hashes the runner entry with a bounded, no-follow read", async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "mono-agent-runner-entry-")));
    const entry = join(root, "entry.js");
    writeFileSync(entry, "export {};\n");
    expect((await readBoundedClosureFile(entry)).toString("utf8")).toBe("export {};\n");
    const link = join(root, "link.js");
    symlinkSync(entry, link);
    await expect(readBoundedClosureFile(link)).rejects.toThrow();
    const huge = join(root, "huge.js");
    writeFileSync(huge, Buffer.alloc(3 * 1024 * 1024));
    await expect(readBoundedClosureFile(huge)).rejects.toThrow();
  });
});
