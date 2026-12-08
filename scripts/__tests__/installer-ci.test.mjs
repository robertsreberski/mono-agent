import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";

const source = readFileSync(new URL("../../.github/workflows/installer.yml", import.meta.url), "utf8");
const workflow = parseDocument(source).toJS();
const linux = workflow.jobs["installer-linux"];
const macos = workflow.jobs["installer-macos"];
const detect = linux.steps.find((step) => step.id === "inputs");

const fixtureCommands = [
  "node scripts/installer/generate.mjs --check",
  "node --test scripts/installer/test/*.test.mjs",
  "sh -n marketing/public/install.sh",
];

describe("installer runner selection", () => {
  it("keeps Linux coverage unconditional and requests macOS unless the input comparison says no", () => {
    expect(workflow.on).toEqual({ pull_request: null, push: { branches: ["main"] } });
    expect(linux["runs-on"]).toBe("ubuntu-latest");
    expect(linux).not.toHaveProperty("if");
    expect(linux).not.toHaveProperty("needs");
    expect(linux.outputs).toEqual({ "run-macos": "${{ steps.inputs.outputs.run-macos }}" });
    expect(linux.steps[0]).toEqual({ uses: "actions/checkout@v4", with: { "fetch-depth": 0 } });
    expect(detect.env).toEqual({ DIFF_BASE: "${{ github.event.pull_request.base.sha || github.event.before }}" });
    expect(macos["runs-on"]).toBe("macos-latest");
    expect(macos.needs).toBe("installer-linux");
    expect(macos.if).toBe("${{ !cancelled() && needs.installer-linux.outputs.run-macos != 'false' }}");
    for (const [job, commands] of [
      [linux, [...fixtureCommands, "shellcheck -s sh marketing/public/install.sh"]],
      [macos, fixtureCommands],
    ]) {
      expect(job.steps.find((step) => step.uses === "actions/setup-node@v4").with)
        .toEqual({ "node-version-file": ".nvmrc" });
      expect(job.steps.filter((step) => step.run && step !== detect)).toEqual(commands.map((run) => ({ run })));
    }
  });

  it("compares the checked-out tree, covering installer inputs and falling back on missing history", () => {
    const cwd = mkdtempSync(join(tmpdir(), "installer-ci-"));
    const git = (...args) => execFileSync("git", [
      "-c", "user.name=CI Fixture", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false", ...args,
    ], { cwd, encoding: "utf8" }).trim();
    const commit = (file) => {
      const target = join(cwd, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, "fixture\n");
      git("add", "--", file);
      git("commit", "-qm", "Test input");
    };
    const check = (base) => {
      const output = join(cwd, "github-output");
      writeFileSync(output, "");
      execFileSync("bash", ["-ec", detect.run], {
        cwd, env: { ...process.env, DIFF_BASE: base, GITHUB_OUTPUT: output }, stdio: "pipe",
      });
      return readFileSync(output, "utf8");
    };
    try {
      git("init", "-q");
      commit("README.md");
      const base = git("rev-parse", "HEAD");
      commit("docs/example.md");
      expect(check(base)).toBe("run-macos=false\n");
      for (const path of [
        "scripts/installer/test/example.test.mjs",
        "marketing/public/install.sh",
        "marketing/public/install.sh.sha256",
        "packages/app/src/cli/cli-args.ts",
        ".nvmrc",
        ".github/workflows/installer.yml",
      ]) {
        const before = git("rev-parse", "HEAD");
        commit(path);
        expect(check(before), path).toBe("run-macos=true\n");
      }
      expect(check("0".repeat(40))).toBe("run-macos=true\n");
      expect(check("")).toBe("run-macos=true\n");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
