import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { appBuildStampRefusal, readAppBuildStamp } from "../service/update/app-build-stamp.js";

const TARGET = "c".repeat(40);
let root: string | undefined;
// Every temporary root, not only the last one a test created.
const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
  root = undefined;
});

/** A staged closure's app package: `<closure>/node_modules/@mono-agent/app/{package.json,dist/}`. */
function stagedApp(version: string, stamp?: Record<string, unknown> | string): string {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mono-agent-app-stamp-")));
  roots.push(root);
  const pkg = join(root, "closure", "node_modules", "@mono-agent", "app");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version })}\n`);
  writeFileSync(join(pkg, "dist", "cli.js"), "#!/usr/bin/env node\n");
  if (stamp !== undefined) writeFileSync(join(pkg, "dist", "build-identity.json"), typeof stamp === "string" ? stamp : `${JSON.stringify(stamp)}\n`);
  return join(pkg, "dist", "cli.js");
}

describe("app build stamp (checked for the candidate and every staged closure before the first stop)", () => {
  it("accepts exactly the target version, commit and clean source", () => {
    const cli = stagedApp("0.30.0", { commit: TARGET, sourceState: "clean" });
    expect(readAppBuildStamp(cli)).toEqual({ version: "0.30.0", commit: TARGET, sourceState: "clean" });
    expect(appBuildStampRefusal(cli, { commit: TARGET, version: "0.30.0" })).toBeUndefined();
  });

  it("refuses an unstamped app (a package-only build), another commit, a dirty tree, another version or a malformed stamp", () => {
    expect(appBuildStampRefusal(stagedApp("0.30.0"), { commit: TARGET })).toMatch(/no build identity stamp/u);
    expect(appBuildStampRefusal(stagedApp("0.30.0", { commit: "b".repeat(40), sourceState: "clean" }), { commit: TARGET })).toMatch(/another commit/u);
    expect(appBuildStampRefusal(stagedApp("0.30.0", { commit: TARGET, sourceState: "dirty" }), { commit: TARGET })).toMatch(/dirty tree/u);
    expect(appBuildStampRefusal(stagedApp("0.29.0", { commit: TARGET, sourceState: "clean" }), { commit: TARGET, version: "0.30.0" })).toMatch(/version 0\.29\.0/u);
    expect(appBuildStampRefusal(stagedApp("0.30.0", "{not json"), { commit: TARGET })).toMatch(/no build identity stamp/u);
  });

  it("never follows a symlinked stamp", () => {
    const cli = stagedApp("0.30.0");
    const elsewhere = join(root!, "elsewhere.json");
    writeFileSync(elsewhere, `${JSON.stringify({ commit: TARGET, sourceState: "clean" })}\n`);
    symlinkSync(elsewhere, join(cli, "..", "build-identity.json"));
    expect(appBuildStampRefusal(cli, { commit: TARGET })).toMatch(/no build identity stamp/u);
  });
});
