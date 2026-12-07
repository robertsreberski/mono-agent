import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { Scalar, isAlias, isMap, isScalar, isSeq, parseDocument } from "yaml";

import { MINIMUM_NODE_VERSION } from "../node-version.mjs";
import {
  CI_RELEASE_TAG_EXPRESSION,
  VERIFY_GATE_DELTA,
  createRepoGate,
  readReleaseSmokeTag,
  runVerifyAll,
} from "../verify-all.mjs";

const CI_MINIMUM_CONSUMER_ARG = "${{ matrix.node-version == '24.15.0' && '--require-minimum' || '' }}";
const EXPECTED_CI_NODE_MATRIX = Object.freeze(["24.15.0", "24.18.0"]);
const CI_CHECKOUT_STEP = [
  "      - name: Checkout",
  "        uses: actions/checkout@v4",
  "        with:",
  "          fetch-depth: \"0\"",
  "          fetch-tags: \"true\"",
].join("\n");
const CI_SETUP_NODE_STEP = [
  "      - name: Setup Node",
  "        uses: actions/setup-node@v4",
  "        with:",
  "          node-version: \"${{ matrix.node-version }}\"",
].join("\n");
const CI_ACTION_SEQUENCE = `${CI_CHECKOUT_STEP}\n\n${CI_SETUP_NODE_STEP}`;

describe("verify-all", () => {
  it("runs the repo gate in order, then ends with one exact green verdict", async () => {
    const stdout = sink();
    const execution = [];
    const result = await runVerifyAll({
      argv: [],
      cwd: "/repo",
      releaseTag: "v0.11.2",
      nodeVersion: MINIMUM_NODE_VERSION,
      stdout,
      stderr: sink(),
      runCommand: async (command, args, options) => {
        execution.push(options.label);
        if (options.label === "release:validate") {
          expect({ command, args }).toEqual({
            command: "pnpm",
            args: ["run", "release:validate", "--", "--tag", "v0.11.2"],
          });
        }
        if (options.label === "release:pack") {
          expect({ command, args }).toEqual({
            command: "pnpm",
            args: ["run", "release:pack", "--", "--tag", "v0.11.2"],
          });
        }
        if (options.label === "release:consumer") {
          expect({ command, args }).toEqual({
            command: "pnpm",
            args: ["run", "release:consumer", "--", "--tag", "v0.11.2", "--require-minimum"],
          });
        }
        return 0;
      },
      verifyConsumers: async (options) => {
        execution.push("verify:consumers");
        expect(options.argv).toEqual(["--skip-build"]);
        return {
          exitCode: 0,
          statusByLabel: new Map([
            ["local-agent-alpha contract", true],
            ["local-agent-beta contract", true],
          ]),
        };
      },
    });

    expect(result.exitCode).toBe(0);
    expect(execution).toEqual([
      "check:node",
      "check:pnpm-policy",
      "check:secrets",
      "check:oss-hygiene",
      "check:licenses",
      "check:dependency-vulnerabilities",
      "check:codex-discoverability",
      "check:consumer-docs-consistency",
      "check:getting-started-version-pins",
      "check:docs",
      "check:changelog",
      "release:validate",
      "check:architecture",
      "build",
      "check:doc-snippets",
      "check:deep-imports",
      "verify:consumers",
      "scan:dead-code",
      "release:pack",
      "release:consumer",
      "typecheck",
      "test",
      "Whitespace against merge base",
    ]);
    expect(stdout.text.endsWith([
      "final summary",
      "repo ok",
      "local-agent-alpha contract ok",
      "local-agent-beta contract ok",
      "verification green",
      "",
    ].join("\n"))).toBe(true);
  });

  it.each(["check:architecture", "build"])("exits non-zero and skips consumers when %s fails", async (failedLabel) => {
    const stdout = sink();
    const stderr = sink();
    let verifyConsumersCalled = false;
    const result = await runVerifyAll({
      argv: [],
      cwd: "/repo",
      releaseTag: "v0.11.2",
      stdout,
      stderr,
      runCommand: async (_command, _args, options) => options.label === failedLabel ? 1 : 0,
      verifyConsumers: async () => {
        verifyConsumersCalled = true;
        return {
          exitCode: 0,
          statusByLabel: new Map(),
        };
      },
    });

    expect(result.exitCode).toBe(1);
    expect(verifyConsumersCalled).toBe(false);
    expect(stderr.text).toContain(`Repo gate failed at ${failedLabel}.`);
    expect(stderr.text).toContain("Consumer verification skipped");
    expect(stdout.text).toContain("repo fail");
    expect(stdout.text).toContain("local-agent-alpha contract fail");
    expect(stdout.text).toContain("local-agent-beta contract fail");
    expect(stdout.text).toContain("verification failed");
  });

  it("fails before packaging when dead-code scanning fails after the consumer gate", async () => {
    const execution = [];
    const stdout = sink();
    const stderr = sink();
    const result = await runVerifyAll({
      argv: [], cwd: "/repo", releaseTag: "v0.11.2", stdout, stderr,
      runCommand: async (_command, _args, options) => {
        execution.push(options.label);
        return options.label === "scan:dead-code" ? 1 : 0;
      },
      verifyConsumers: async () => {
        execution.push("verify:consumers");
        return { exitCode: 0, statusByLabel: new Map([
          ["local-agent-alpha contract", true], ["local-agent-beta contract", true],
        ]) };
      },
    });
    expect(result.exitCode).toBe(1);
    expect(execution.slice(-5)).toEqual([
      "build", "check:doc-snippets", "check:deep-imports", "verify:consumers", "scan:dead-code",
    ]);
    expect(execution).not.toContain("release:pack");
    expect(stderr.text).toContain("Repo gate failed at scan:dead-code.");
    expect(stdout.text).toContain("local-agent-alpha contract ok");
    expect(stdout.text).toContain("local-agent-beta contract ok");
    expect(stdout.text).toContain("repo fail");
    expect(stdout.text).toContain("verification failed");
  });

  it("fails fast before release and test commands when a consumer verdict is not green", async () => {
    const stdout = sink();
    const stderr = sink();
    const execution = [];
    const result = await runVerifyAll({
      argv: [],
      cwd: "/repo",
      releaseTag: "v0.11.2",
      stdout,
      stderr,
      runCommand: async (_command, _args, options) => {
        execution.push(options.label);
        return 0;
      },
      verifyConsumers: async () => {
        execution.push("verify:consumers");
        return {
          exitCode: 1,
          statusByLabel: new Map([
            ["local-agent-alpha contract", true],
            ["local-agent-beta contract", false],
          ]),
        };
      },
    });

    expect(result.exitCode).toBe(1);
    expect(execution).toEqual([
      "check:node",
      "check:pnpm-policy",
      "check:secrets",
      "check:oss-hygiene",
      "check:licenses",
      "check:dependency-vulnerabilities",
      "check:codex-discoverability",
      "check:consumer-docs-consistency",
      "check:getting-started-version-pins",
      "check:docs",
      "check:changelog",
      "release:validate",
      "check:architecture",
      "build",
      "check:doc-snippets",
      "check:deep-imports",
      "verify:consumers",
    ]);
    expect(stderr.text).toBe("Consumer gate failed at verify:consumers; later repo gates skipped.\n");
    expect(stdout.text).toBe([
      "final summary",
      "repo fail",
      "local-agent-alpha contract ok",
      "local-agent-beta contract fail",
      "verification failed",
      "",
    ].join("\n"));
  });

  it("runs packed-consumer smoke coverage on newer Node without claiming the minimum-version proof", () => {
    const releaseConsumer = createRepoGate({
      releaseTag: "v0.11.2",
      nodeVersion: "24.0.0",
    }).find((command) => command.label === "release:consumer");

    expect(releaseConsumer).toEqual({
      label: "release:consumer",
      command: "pnpm",
      args: ["run", "release:consumer", "--", "--tag", "v0.11.2"],
    });
  });

  it("derives the release smoke tag from the app manifest", () => {
    const calls = [];
    expect(readReleaseSmokeTag("/repo", (path, encoding) => {
      calls.push({ path, encoding });
      return JSON.stringify({ version: "1.2.3-beta.1" });
    })).toBe("v1.2.3-beta.1");
    expect(calls).toEqual([{
      path: "/repo/packages/app/package.json",
      encoding: "utf8",
    }]);
  });

  it("keeps every CI matrix leg at the exact documented semantic delta from verify-all", () => {
    expectCiParity(readCiWorkflow());
  });

  it("requires a PR release dry run and publishes one aggregate CI verdict", () => {
    const workflow = parseDocument(readCiWorkflow(), { uniqueKeys: true }).toJS();
    const webappBrowser = workflow.jobs["webapp-browser"];
    const releaseDryRun = workflow.jobs["release-dry-run"];
    const verdict = workflow.jobs.verdict;

    expect(webappBrowser).toEqual({
      name: "Webapp browser",
      "runs-on": "ubuntu-latest",
      "timeout-minutes": 40,
      defaults: { run: { "working-directory": "packages/web/webapp" } },
      steps: [
        { name: "Checkout", uses: "actions/checkout@v4" },
        { name: "Setup Node", uses: "actions/setup-node@v4", with: { "node-version": "24" } },
        { name: "Install pinned pnpm", run: "npm install --global pnpm@11.18.0" },
        { name: "Install webapp dependencies", run: "pnpm install --frozen-lockfile" },
        { name: "Build web console Storybook", run: "pnpm run build-storybook" },
        {
          name: "Install Chromium",
          uses: "./.github/actions/install-chromium",
          with: { directory: "packages/web/webapp" },
        },
        { name: "Test webapp in Chromium", run: "pnpm run test:browser" },
      ],
    });

    expect(releaseDryRun.name).toBe("Release dry run");
    expect(releaseDryRun.if).toBe("github.event_name == 'pull_request'");
    expect(releaseDryRun.needs).toEqual(["verify", "checks-and-packaging"]);
    expect(releaseDryRun.steps.some((step) =>
      typeof step.run === "string"
      && step.run.includes("pnpm run release:publish -- --dry-run --tag \"$TAG\""),
    )).toBe(true);

    expect(verdict.name).toBe("Required verdict");
    expect(verdict.if).toBe("always()");
    expect(verdict.needs).toEqual(["verify", "checks-and-packaging", "website", "marketing", "webapp-browser", "release-dry-run"]);
    expect(verdict.steps).toHaveLength(1);
    expect(verdict.steps[0].run).toContain("CI VERDICT: GREEN");
    expect(verdict.steps[0].run).toContain("CI VERDICT: FAILED");
    expect(Object.values(workflow.jobs).filter((job) => job.name === "Required verdict")).toHaveLength(1);
  });

  it("caches apt archives without dropping Playwright system dependencies", () => {
    const action = readInstallChromiumAction();
    expect(action.inputs.directory.required).toBe(true);
    expect(action.runs.using).toBe("composite");
    expect(action.runs.steps).toHaveLength(4);
    const [key, restore, install, save] = action.runs.steps;
    expect(key.id).toBe("key");
    for (const step of [key, install]) {
      expect(step.shell).toBe("bash");
      // Job defaults do not propagate to a composite action.
      expect(step["working-directory"]).toBe("${{ inputs.directory }}");
      const syntax = spawnSync("bash", ["-n"], { input: step.run, encoding: "utf8" });
      expect({ status: syntax.status, stderr: syntax.stderr }).toEqual({ status: 0, stderr: "" });
    }
    const cache = {
      path: "${{ runner.temp }}/playwright-debs",
      key: "${{ steps.key.outputs.cache-key }}",
    };
    expect(restore).toEqual({
      name: "Restore apt archives", id: "restore", uses: "actions/cache/restore@v4",
      "continue-on-error": true, with: cache,
    });
    expect(install.id).toBe("install");
    expect(install.env).toEqual({ DEB_CACHE: cache.path });
    expect(install.run).toContain("set -euo pipefail");
    expect(install.run).toContain("shopt -s nullglob");
    expect(install.run).toContain("sudo rm -f /etc/apt/apt.conf.d/docker-clean");
    expect(install.run).toContain('APT::Keep-Downloaded-Packages "true";');
    expect(install.run).toContain('Binary::apt-get::APT::Keep-Downloaded-Packages "true";');
    const restoreCommand = 'sudo cp "${restored[@]}" /var/cache/apt/archives/';
    const installCommand = "pnpm exec playwright install --with-deps chromium";
    const collectCommand = 'cp "${collected[@]}" "$DEB_CACHE/"';
    expect(install.run).toContain(restoreCommand);
    expect(install.run).toContain(installCommand);
    expect(install.run).toContain(collectCommand);
    expect(install.run.indexOf(restoreCommand)).toBeLessThan(install.run.indexOf(installCommand));
    expect(install.run.indexOf(installCommand)).toBeLessThan(install.run.indexOf(collectCommand));
    expect(install.run).toContain('echo "Restored ${#restored[@]} apt archives');
    expect(install.run).toContain('echo "Collected ${#collected[@]} apt archives');
    expect(install.run).toContain('echo "has-debs=true" >> "$GITHUB_OUTPUT"');
    expect(save).toEqual({
      name: "Save apt archives", uses: "actions/cache/save@v4", "continue-on-error": true,
      if: "steps.restore.outputs.cache-hit != 'true' && steps.install.outputs.has-debs == 'true'",
      with: cache,
    });
  });

  it.each([
    ["website CLI", "ubuntu24", "20261025.1", "X64", "Version 1.61.1", "pw-debs-v1-ubuntu24-20261025.1-X64-1.61.1"],
    ["marketing/webapp CLI", "ubuntu24", "20261025.1", "X64", "Version 1.63.0", "pw-debs-v1-ubuntu24-20261025.1-X64-1.63.0"],
    ["different runner image/arch", "ubuntu26", "20261027.2", "ARM64", "Version 1.63.0", "pw-debs-v1-ubuntu26-20261027.2-ARM64-1.63.0"],
    ["missing ImageOS", "", "20261025.1", "X64", "Version 1.63.0", null],
    ["missing ImageVersion", "ubuntu24", "", "X64", "Version 1.63.0", null],
    ["missing architecture", "ubuntu24", "20261025.1", "", "Version 1.63.0", null],
    ["unexpected CLI output", "ubuntu24", "20261025.1", "X64", "not a version", null],
  ])("keys apt archives by the installed CLI and hosted image: %s", (_label, ImageOS, ImageVersion, RUNNER_ARCH, version, expected) => {
    const script = readInstallChromiumAction().runs.steps[0].run;
    // A real file, as on the runner: /dev/stdout cannot be reopened when the
    // child's stdout is a socket (Linux spawnSync), so it fails with ENXIO.
    const outputDir = mkdtempSync(join(tmpdir(), "install-chromium-output-"));
    const outputFile = join(outputDir, "github-output");
    writeFileSync(outputFile, "");
    try {
      const result = spawnSync("bash", ["-c", 'pnpm() { printf "%s\\n" "$TEST_CLI_VERSION"; };\n' + script], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, ImageOS, ImageVersion, RUNNER_ARCH, TEST_CLI_VERSION: version, GITHUB_OUTPUT: outputFile },
      });
      const output = readFileSync(outputFile, "utf8");
      if (expected === null) {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/required|Unexpected Playwright CLI version/u);
        expect(output).toBe("");
      } else {
        expect(result.status, result.stderr).toBe(0);
        expect(output).toBe(`cache-key=${expected}\n`);
      }
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it.each(["verify", "checks-and-packaging"])("pins %s to 90 minutes and an independent exact Node matrix", (jobId) => {
    for (const [original, replacement] of [
      ["timeout-minutes: 90", "timeout-minutes: 91"],
      ["timeout-minutes: 90", "timeout-minutes: 89"],
      ['node-version: ["24.15.0", "24.18.0"]', 'node-version: ["24"]'],
      ["    strategy:", "    needs: verify\n    strategy:"],
      ["    strategy:", "    if: false\n    strategy:"],
    ]) {
      const mutation = mutateCiJob(readCiWorkflow(), jobId, (job) => replaceExactly(job, original, replacement));
      expect(() => expectCiParity(mutation)).toThrow();
    }
  });

  it.each(["verify", "checks-and-packaging"])("rejects dropping any run step from %s", (jobId) => {
    const source = readCiWorkflow();
    const job = parseDocument(source).toJS().jobs[jobId];
    for (const step of job.steps.filter((candidate) => candidate.run !== undefined)) {
      const mutation = mutateCiJob(source, jobId, (body) => {
        const start = body.indexOf(`      - name: ${step.name}\n`);
        const next = body.indexOf("\n      - name:", start + 1);
        return body.slice(0, start) + (next === -1 ? "" : body.slice(next));
      });
      expect(() => expectCiParity(mutation), `${jobId}: ${step.name}`).toThrow();
    }
  });

  it("fails the aggregate verdict for every non-green required lane and reports both package lanes", () => {
    const step = parseDocument(readCiWorkflow()).toJS().jobs.verdict.steps[0];
    expect(step.env).toEqual({
      EVENT_NAME: "${{ github.event_name }}",
      VERIFY_RESULT: "${{ needs.verify.result }}",
      CHECKS_AND_PACKAGING_RESULT: "${{ needs.checks-and-packaging.result }}",
      WEBSITE_RESULT: "${{ needs.website.result }}",
      MARKETING_RESULT: "${{ needs.marketing.result }}",
      WEBAPP_BROWSER_RESULT: "${{ needs.webapp-browser.result }}",
      RELEASE_DRY_RUN_RESULT: "${{ needs.release-dry-run.result }}",
    });
    const green = Object.fromEntries(Object.keys(step.env).map((key) => [key, "success"]));
    // A real file, not /dev/stdout: on Linux the child's stdout is a socket,
    // which cannot be reopened through /proc/self/fd.
    const summaryDir = mkdtempSync(join(tmpdir(), "ci-verdict-"));
    let runs = 0;
    const runVerdict = (overrides) => {
      const summary = join(summaryDir, `summary-${runs++}.md`);
      const result = spawnSync("bash", ["-c", step.run], {
        encoding: "utf8",
        env: { ...process.env, ...green, EVENT_NAME: "pull_request", ...overrides, GITHUB_STEP_SUMMARY: summary },
      });
      let written = "";
      try { written = readFileSync(summary, "utf8"); } catch (error) { if (error.code !== "ENOENT") throw error; }
      return { ...result, stdout: `${written}${result.stdout}` };
    };
    try {
      const passed = runVerdict({});
      expect(passed.status).toBe(0);
      expect(passed.stdout).toContain("- Package tests: success");
      expect(passed.stdout).toContain("- Checks and packaging: success");
      expect(passed.stdout).toContain("CI VERDICT: GREEN");
      for (const key of Object.keys(green).filter((key) => key !== "EVENT_NAME")) {
        for (const result of ["failure", "cancelled", "skipped"]) {
          const failed = runVerdict({ [key]: result });
          expect(failed.status, `${key}: ${result}`).toBe(1);
          expect(failed.stdout).toContain("CI VERDICT: FAILED");
        }
      }
      expect(runVerdict({ EVENT_NAME: "push", RELEASE_DRY_RUN_RESULT: "skipped" }).status).toBe(0);
    } finally {
      rmSync(summaryDir, { recursive: true, force: true });
    }
  });

  it("rejects deleting, moving, or changing the pnpm policy gate", () => {
    const source = readCiWorkflow();
    const pnpmSetup = [
      "      - name: Install pinned pnpm",
      "        run: npm install --global pnpm@11.18.0",
    ].join("\n");
    const policy = [
      "      - name: Check pnpm release-age policy",
      "        run: node scripts/pnpm-release-age-policy.mjs",
    ].join("\n");
    const nodeCheck = [
      "      - name: Check Node support floor",
      "        run: pnpm run check:node",
    ].join("\n");
    const mutations = [
      replaceExactly(source, `${policy}\n\n`, ""),
      replaceExactly(
        source,
        `${pnpmSetup}\n\n${policy}\n\n${nodeCheck}`,
        `${pnpmSetup}\n\n${nodeCheck}\n\n${policy}`,
      ),
      replaceExactly(
        source,
        "        run: node scripts/pnpm-release-age-policy.mjs",
        "        run: node scripts/pnpm-release-age-policy.mjs --help",
      ),
    ];

    for (const mutation of mutations) {
      expect(() => expectCiParity(mutation)).toThrow();
    }
  });

  it("rejects making the Node 24 packed-consumer smoke claim minimum-version proof", () => {
    const source = readCiWorkflow();
    const original = "        run: pnpm run release:consumer -- --tag \"${{ steps.release-smoke.outputs.tag }}\"";
    const mutated = "        run: pnpm run release:consumer -- --tag \"${{ steps.release-smoke.outputs.tag }}\" --require-minimum";
    const mutatedSource = replaceExactly(source, original, mutated);

    expect(() => expectCiParity(mutatedSource)).toThrow();
  });

  it("rejects restoring the deprecated Node 22 PR check", () => {
    const source = readCiWorkflow();
    const mutations = [
      replaceExactly(
        source,
        "        node-version: [\"24.15.0\", \"24.18.0\"]",
        "        node-version: [\"22.19.0\", \"24.18.0\"]",
      ),
      replaceExactly(
        source,
        "    name: Verify (Node ${{ matrix.node-version }})",
        "    name: Verify (Node 22.19.0)",
      ),
    ];

    for (const mutation of mutations) {
      expect(() => expectCiParity(mutation)).toThrow();
    }
  });

  it("rejects shared gate reordering", () => {
    const source = readCiWorkflow();
    const consumer = [
      "      - name: Verify consumer contracts",
      "        run: pnpm run verify:consumers --skip-build",
    ].join("\n");
    const pack = [
      "      - name: Validate package tarballs",
      "        run: pnpm run release:pack -- --tag \"${{ steps.release-smoke.outputs.tag }}\"",
    ].join("\n");
    const scan = [
      "      - name: Check core dead code (all three modes)",
      "        run: pnpm run scan:dead-code",
    ].join("\n");
    const mutatedSource = replaceExactly(source, `${consumer}\n\n${scan}\n\n${pack}`, `${pack}\n\n${scan}\n\n${consumer}`);

    expect(() => expectCiParity(mutatedSource)).toThrow();
  });

  it("rejects executable gate steps that omit a display name", () => {
    const source = readCiWorkflow();
    const architecture = [
      "      - name: Check package architecture",
      "        run: pnpm run check:architecture",
    ].join("\n");
    const unnamedDuplicate = "      - run: pnpm run check:architecture";
    const mutatedSource = replaceExactly(
      source,
      architecture,
      `${architecture}\n\n${unnamedDuplicate}`,
    );

    expect(() => expectCiParity(mutatedSource)).toThrow();
  });

  it("reads quoted keys, spaced colons, and dash-alone step mappings semantically", () => {
    const source = readCiWorkflow();
    const architecture = [
      "      - name: Check package architecture",
      "        run: pnpm run check:architecture",
    ].join("\n");
    const alternateYaml = [
      "      -",
      "        \"name\" : Check package architecture",
      "        \"run\" : \"pnpm run check:architecture\"",
    ].join("\n");

    expectCiParity(replaceExactly(source, architecture, alternateYaml));
  });

  it("rejects extra dash-alone steps with quoted execution keys", () => {
    const source = readCiWorkflow();
    const architecture = [
      "      - name: Check package architecture",
      "        run: pnpm run check:architecture",
    ].join("\n");
    const hiddenDuplicate = [
      "      -",
      "        \"run\" : pnpm run check:architecture",
    ].join("\n");
    const mutatedSource = replaceExactly(
      source,
      architecture,
      `${architecture}\n\n${hiddenDuplicate}`,
    );

    expect(() => expectCiParity(mutatedSource)).toThrow();
  });

  it("rejects alternate YAML spellings of hidden with, if, and continue-on-error fields", () => {
    const source = readCiWorkflow();
    const architecture = [
      "      - name: Check package architecture",
      "        run: pnpm run check:architecture",
    ].join("\n");
    const mutations = [
      [
        "      - name: Check package architecture",
        "        \"with\" :",
        "          cache: pnpm",
        "        run: pnpm run check:architecture",
      ].join("\n"),
      [
        "      - name: Check package architecture",
        "        \"if\" : ${{ github.ref == 'refs/heads/main' }}",
        "        run: pnpm run check:architecture",
      ].join("\n"),
      [
        "      - name: Check package architecture",
        "        \"continue-on-error\" : true",
        "        run: pnpm run check:architecture",
      ].join("\n"),
    ];

    for (const mutation of mutations) {
      const mutatedSource = replaceExactly(source, architecture, mutation);
      expect(() => expectCiParity(mutatedSource)).toThrow();
    }
  });

  it("rejects YAML aliases, merge keys, and duplicate semantic keys", () => {
    const source = readCiWorkflow();
    const architecture = [
      "      - name: Check package architecture",
      "        run: pnpm run check:architecture",
    ].join("\n");
    const anchoredAlias = [
      "      - &architecture-step",
      "        name: Check package architecture",
      "        run: pnpm run check:architecture",
      "      - *architecture-step",
    ].join("\n");
    const mergeKey = [
      "      - name: Check package architecture",
      "        <<: { continue-on-error: true }",
      "        run: pnpm run check:architecture",
    ].join("\n");
    const duplicateKey = [
      "      - name: Check package architecture",
      "        run: pnpm run check:architecture",
      "        \"run\" : pnpm run typecheck",
    ].join("\n");

    expect(() => parseCiVerifyJob(replaceExactly(source, architecture, anchoredAlias)))
      .toThrow(/YAML anchors|YAML aliases/u);
    expect(() => parseCiVerifyJob(replaceExactly(source, architecture, mergeKey)))
      .toThrow(/YAML merge keys|strict YAML/u);
    expect(() => parseCiVerifyJob(replaceExactly(source, architecture, duplicateKey)))
      .toThrow(/strict YAML|Duplicate YAML field/u);
  });

  it("rejects unmodeled execution fields on the workflow and verify job", () => {
    const source = readCiWorkflow();
    const jobOriginal = [
      "    timeout-minutes: 90",
      "    strategy:",
    ].join("\n");
    const jobDefaults = [
      "    timeout-minutes: 90",
      "    \"defaults\" : { run: { shell: bash } }",
      "    strategy:",
    ].join("\n");
    const workflowOriginal = [
      "permissions:",
      "  contents: read",
      "",
      "concurrency:",
    ].join("\n");
    const workflowDefaults = [
      "permissions:",
      "  contents: read",
      "",
      "\"defaults\" : { run: { shell: bash } }",
      "",
      "concurrency:",
    ].join("\n");

    expect(() => parseCiVerifyJob(replaceExactly(source, jobOriginal, jobDefaults)))
      .toThrow(/Unsupported CI verify job field/u);
    expect(() => parseCiVerifyJob(replaceExactly(source, workflowOriginal, workflowDefaults)))
      .toThrow(/Unsupported CI workflow field/u);
  });

  it("treats display names as non-semantic metadata", () => {
    const source = readCiWorkflow();
    const actionsRenamed = replaceExactly(
      source,
      CI_ACTION_SEQUENCE,
      CI_ACTION_SEQUENCE
        .replace("name: Checkout", "name: Renamed checkout display")
        .replace("name: Setup Node", "name: Renamed setup display"),
    );
    const mutatedSource = replaceExactly(
      actionsRenamed,
      "      - name: Check package architecture",
      "      - name: Renamed architecture display",
    );

    expectCiParity(mutatedSource);
  });

  it("rejects replaced or unknown CI actions", () => {
    const source = readCiWorkflow();
    const replacedSetup = replaceExactly(
      source,
      CI_ACTION_SEQUENCE,
      CI_ACTION_SEQUENCE.replace("actions/setup-node@v4", "example.invalid/reviewer-setup@v1"),
    );
    const unknownAction = "      - uses: example.invalid/reviewer-action@v1";
    const insertedUnknown = replaceExactly(
      source,
      CI_SETUP_NODE_STEP,
      `${CI_SETUP_NODE_STEP}\n\n${unknownAction}`,
    );

    expect(() => parseCiVerifyJob(replacedSetup)).toThrow(/Unclassified CI action step/u);
    expect(() => parseCiVerifyJob(insertedUnknown)).toThrow(/Unclassified CI action step/u);
  });

  it("rejects checkout input drift and unmodeled nested inputs", () => {
    const source = readCiWorkflow();
    const fetchDepth = "          fetch-depth: \"0\"";
    const fetchTags = "          fetch-tags: \"true\"";
    const mutations = [
      replaceExactly(source, fetchDepth, "          fetch-depth: \"1\""),
      replaceExactly(source, fetchTags, "          fetch-tags: \"false\""),
      replaceExactly(source, `${fetchTags}\n`, ""),
      replaceExactly(source, fetchDepth, `${fetchDepth}\n          lfs: \"true\"`),
    ];

    for (const mutation of mutations) {
      expect(() => parseCiVerifyJob(mutation)).toThrow(/CI action inputs drifted: checkout/u);
    }
  });

  it("requires the changelog step to carry the exact PR-context env", () => {
    const source = readCiWorkflow();
    const changelogStep = [
      "      - name: Check changelog",
      "        env:",
      "          CHANGELOG_BASE_REF: ${{ github.event.pull_request.base.sha }}",
      "          CHANGELOG_PR_LABELS: ${{ toJSON(github.event.pull_request.labels.*.name) }}",
      "          CHANGELOG_PR_BODY: ${{ github.event.pull_request.body }}",
      "          CHANGELOG_PR_DRAFT: ${{ github.event.pull_request.draft }}",
      "        run: pnpm run check:changelog",
    ].join("\n");
    expect(source).toContain(changelogStep);
  });

  it("triggers on ready_for_review so a draft deferral cannot outlive the draft state", () => {
    const source = readCiWorkflow();
    expect(source).toContain(
      [
        "on:",
        "  pull_request:",
        "    types:",
        "      - opened",
        "      - synchronize",
        "      - reopened",
        "      - ready_for_review",
        "      - converted_to_draft",
        "  push:",
        "    branches:",
        "      - main",
      ].join("\n"),
    );
    const workflow = parseDocument(source, { uniqueKeys: true }).toJS();
    expect(workflow.on.pull_request.types).toEqual([
      "opened",
      "synchronize",
      "reopened",
      "ready_for_review",
      "converted_to_draft",
    ]);
    expect(workflow.on.push).toEqual({ branches: ["main"] });
  });

  it("rejects changelog PR-context env drift and env on any other step", () => {
    const source = readCiWorkflow();
    const architecture = [
      "      - name: Check package architecture",
      "        run: pnpm run check:architecture",
    ].join("\n");
    const mutations = [
      replaceExactly(
        source,
        "          CHANGELOG_PR_BODY: ${{ github.event.pull_request.body }}",
        "          CHANGELOG_PR_BODY: ${{ github.event.pull_request.body }}\n          CHANGELOG_EXTRA: reacquired",
      ),
      replaceExactly(
        source,
        "          CHANGELOG_BASE_REF: ${{ github.event.pull_request.base.sha }}",
        "          CHANGELOG_BASE_REF: ${{ github.sha }}",
      ),
      replaceExactly(
        source,
        architecture,
        [
          "      - name: Check package architecture",
          "        env:",
          "          CHANGELOG_BASE_REF: ${{ github.event.pull_request.base.sha }}",
          "        run: pnpm run check:architecture",
        ].join("\n"),
      ),
    ];

    for (const mutation of mutations) {
      expect(() => parseCiVerifyJob(mutation)).toThrow(/env/u);
    }
  });

  it("rejects setup-node input drift and unmodeled nested inputs", () => {
    const source = readCiWorkflow();
    const matrixInput = "          node-version: \"${{ matrix.node-version }}\"";
    const fixedVersion = replaceExactly(source, matrixInput, "          node-version: 20");
    const missingVersion = replaceExactly(source, `${matrixInput}\n`, "");
    const extraCacheInput = replaceExactly(
      source,
      matrixInput,
      `${matrixInput}\n          cache: pnpm`,
    );

    expect(() => parseCiVerifyJob(fixedVersion)).toThrow(/CI action inputs drifted: Node setup/u);
    expect(() => parseCiVerifyJob(missingVersion)).toThrow(/CI action inputs drifted: Node setup/u);
    expect(() => parseCiVerifyJob(extraCacheInput)).toThrow(/CI action inputs drifted: Node setup/u);
  });

  it("rejects missing and duplicated required CI actions", () => {
    const source = readCiWorkflow();
    const missingSetup = replaceExactly(source, `${CI_SETUP_NODE_STEP}\n\n`, "");
    const duplicateCheckout = replaceExactly(
      source,
      CI_ACTION_SEQUENCE,
      `${CI_CHECKOUT_STEP}\n\n${CI_ACTION_SEQUENCE}`,
    );

    expect(() => expectCiParity(missingSetup)).toThrow();
    expect(() => expectCiParity(duplicateCheckout)).toThrow();
  });

  it("rejects CI action reordering and movement past run steps", () => {
    const source = readCiWorkflow();
    const reordered = replaceExactly(
      source,
      CI_ACTION_SEQUENCE,
      `${CI_SETUP_NODE_STEP}\n\n${CI_CHECKOUT_STEP}`,
    );
    const pnpmSetupStep = [
      "      - name: Install pinned pnpm",
      "        run: npm install --global pnpm@11.18.0",
    ].join("\n");
    const movedPastPnpmSetup = replaceExactly(
      source,
      `${CI_ACTION_SEQUENCE}\n\n${pnpmSetupStep}`,
      `${CI_CHECKOUT_STEP}\n\n${pnpmSetupStep}\n\n${CI_SETUP_NODE_STEP}`,
    );

    expect(() => parseCiVerifyJob(reordered)).toThrow(/must remain at verify-step position/u);
    expect(() => parseCiVerifyJob(movedPastPnpmSetup)).toThrow(/must remain at verify-step position/u);
  });

  it("rejects folded run blocks that change release-tag shell semantics", () => {
    const source = readCiWorkflow();
    const original = [
      "      - name: Derive release smoke tag",
      "        id: release-smoke",
      "        run: |",
    ].join("\n");
    const folded = original.replace("run: |", "run: >");
    const mutatedSource = replaceExactly(source, original, folded);

    expect(() => expectCiParity(mutatedSource)).toThrow(/Folded CI run blocks are not supported/u);
  });

  it("rejects continue-on-error on a deciding gate", () => {
    const source = readCiWorkflow();
    const original = [
      "      - name: Check package architecture",
      "        run: pnpm run check:architecture",
    ].join("\n");
    const continued = [
      "      - name: Check package architecture",
      "        continue-on-error: true",
      "        run: pnpm run check:architecture",
    ].join("\n");
    const mutatedSource = replaceExactly(source, original, continued);

    expect(() => expectCiParity(mutatedSource)).toThrow(/must fail fast/u);
  });

  it("rejects unknown named and unnamed executable steps", () => {
    const source = readCiWorkflow();
    const architecture = [
      "      - name: Check package architecture",
      "        run: pnpm run check:architecture",
    ].join("\n");
    const unknownSteps = [
      [
        "      - name: Undeclared executable",
        "        run: echo unexpected",
      ].join("\n"),
      "      - run: echo unexpected",
    ];

    for (const unknownStep of unknownSteps) {
      const mutatedSource = replaceExactly(source, architecture, `${architecture}\n\n${unknownStep}`);
      expect(() => parseCiVerifyJob(mutatedSource)).toThrow(/Unclassified CI run step/u);
    }
  });

  it("rejects CI environment-step reordering", () => {
    const source = readCiWorkflow();
    const pnpmSetup = [
      "      - name: Install pinned pnpm",
      "        run: npm install --global pnpm@11.18.0",
    ].join("\n");
    const nodeCheck = [
      "      - name: Check Node support floor",
      "        run: pnpm run check:node",
    ].join("\n");
    const policy = [
      "      - name: Check pnpm release-age policy",
      "        run: node scripts/pnpm-release-age-policy.mjs",
    ].join("\n");
    const install = [
      "      - name: Install dependencies",
      "        run: pnpm install --frozen-lockfile",
    ].join("\n");
    const secrets = [
      "      - name: Check secrets",
      "        run: |",
      "          docker run --rm \\",
      "            -v \"$PWD:/repo\" \\",
      "            ghcr.io/gitleaks/gitleaks:v8.30.1 \\",
      "            dir --redact --no-banner --config /repo/.gitleaks.toml /repo",
    ].join("\n");
    const dependencyVulnerabilities = [
      "      - name: Check production dependency vulnerabilities",
      "        run: pnpm run check:dependency-vulnerabilities",
    ].join("\n");
    const releaseTag = [
      "      - name: Derive release smoke tag",
      "        id: release-smoke",
      "        run: |",
      "          set -euo pipefail",
      "          VERSION=\"$(node -e \"process.stdout.write(require('./packages/app/package.json').version)\")\"",
      "          echo \"tag=v${VERSION}\" >> \"$GITHUB_OUTPUT\"",
    ].join("\n");
    const releaseValidate = [
      "      - name: Validate release package graph",
      `        run: pnpm run release:validate -- --tag "${CI_RELEASE_TAG_EXPRESSION}"`,
    ].join("\n");
    const gettingStartedPins = [
      "      - name: Check getting-started version pins",
      "        run: pnpm run check:getting-started-version-pins",
    ].join("\n");
    const docsQuality = [
      "      - name: Check documentation quality",
      "        run: pnpm run check:docs",
    ].join("\n");
    const changelog = [
      "      - name: Check changelog",
      "        env:",
      "          CHANGELOG_BASE_REF: ${{ github.event.pull_request.base.sha }}",
      "          CHANGELOG_PR_LABELS: ${{ toJSON(github.event.pull_request.labels.*.name) }}",
      "          CHANGELOG_PR_BODY: ${{ github.event.pull_request.body }}",
      "          CHANGELOG_PR_DRAFT: ${{ github.event.pull_request.draft }}",
      "        run: pnpm run check:changelog",
    ].join("\n");
    const mutations = [
      replaceExactly(
        source,
        `${pnpmSetup}\n\n${policy}\n\n${nodeCheck}`,
        `${nodeCheck}\n\n${policy}\n\n${pnpmSetup}`,
      ),
      replaceExactly(
        source,
        `${install}\n\n${dependencyVulnerabilities}\n\n${secrets}`,
        `${secrets}\n\n${dependencyVulnerabilities}\n\n${install}`,
      ),
      replaceExactly(
        source,
        `${releaseTag}\n\n${gettingStartedPins}\n\n${docsQuality}\n\n${changelog}\n\n${releaseValidate}`,
        `${gettingStartedPins}\n\n${docsQuality}\n\n${changelog}\n\n${releaseValidate}\n\n${releaseTag}`,
      ),
    ];

    for (const mutation of mutations) {
      expect(() => expectCiParity(mutation)).toThrow();
    }
  });

  it("rejects shell-source mutations that a lossy tokenizer could erase", () => {
    const source = readCiWorkflow();
    const gitCheck = "        run: node scripts/check-committed-whitespace.mjs";
    const gitleaksFirstLine = "          docker run --rm \\";
    const gitleaksMount = "            -v \"$PWD:/repo\" \\";
    const mutations = [
      replaceExactly(source, gitCheck, ["        run: |", "          node", "          scripts/check-committed-whitespace.mjs"].join("\n")),
      replaceExactly(source, gitleaksFirstLine, "          docker run --rm"),
      replaceExactly(source, gitCheck, "        run: node scripts/check-committed-whitespace.mjs \"\""),
      replaceExactly(
        source,
        gitleaksMount,
        "            -v '$PWD:/repo' \\",
      ),
      replaceExactly(
        source,
        gitleaksMount,
        "            -v \"$PWD:/r\\epo\" \\",
      ),
    ];

    for (const mutation of mutations) {
      expect(() => expectCiParity(mutation)).toThrow();
    }
  });

  it("rejects action-input, condition, and release-tag sentinel collisions", () => {
    const source = readCiWorkflow();
    const matrixInput = "          node-version: \"${{ matrix.node-version }}\"";
    const architecture = [
      "      - name: Check package architecture",
      "        run: pnpm run check:architecture",
    ].join("\n");
    const releaseValidate = `        run: pnpm run release:validate -- --tag "${CI_RELEASE_TAG_EXPRESSION}"`;
    const mutations = [
      replaceExactly(source, matrixInput, `${matrixInput}\n          __proto__: poisoned`),
      replaceExactly(
        source,
        architecture,
        [
          "      - name: Check package architecture",
          "        if: always",
          "        run: pnpm run check:architecture",
        ].join("\n"),
      ),
      replaceExactly(
        source,
        releaseValidate,
        "        run: pnpm run release:validate -- --tag \"<release-tag>\"",
      ),
    ];

    for (const mutation of mutations) {
      expect(() => expectCiParity(mutation)).toThrow();
    }
  });

  it("rejects YAML version and tag directives", () => {
    const source = readCiWorkflow();
    const mutations = [
      `%YAML 1.1\n---\n${source}`,
      `%TAG !review! tag:review.invalid,2026:\n---\n${source}`,
    ];

    for (const mutation of mutations) {
      expect(() => parseCiVerifyJob(mutation)).toThrow(/directives are not allowed/u);
    }
  });

  it("rejects changing or dropping the minimum-runtime consumer assertion", () => {
    for (const replacement of ["", "--require-minimum", CI_MINIMUM_CONSUMER_ARG.replace("24.15.0", "24.18.0")]) {
      expect(() => expectCiParity(replaceExactly(readCiWorkflow(), CI_MINIMUM_CONSUMER_ARG, replacement))).toThrow();
    }
  });

  it("rejects every noncanonical CI Node matrix value", () => {
    const source = readCiWorkflow();
    const matrix = "        node-version: [\"24.15.0\", \"24.18.0\"]";

    for (const replacement of ['["24.18.0"]', '["24.15.0"]', '["24.18.0", "24.15.0"]', '["24.15.0", "24.15.0", "24.18.0"]', '["20"]', '["future"]']) {
      const mutation = replaceExactly(
        source,
        matrix,
        `        node-version: ${replacement}`,
      );
      expect(() => parseCiVerifyJob(mutation)).toThrow(/must remain exactly/u);
    }
  });
});

function expectCiParity(source) {
  const { stepsByJob, matrixVersions } = parseCiVerifyJob(source);
  const ciSteps = stepsByJob["checks-and-packaging"];
  const allDeltaEntries = [
    ...VERIFY_GATE_DELTA.ciSetup,
    ...VERIFY_GATE_DELTA.ciOnly,
    ...VERIFY_GATE_DELTA.verifyAllOnly,
    ...VERIFY_GATE_DELTA.commandDifferences,
    ...VERIFY_GATE_DELTA.relocatedCommandDifferences,
    ...VERIFY_GATE_DELTA.matrixDifferences,
  ];
  expect(allDeltaEntries.every((entry) => entry.reason.length > 0)).toBe(true);
  expect(matrixVersions).toEqual(EXPECTED_CI_NODE_MATRIX);

  expect(ciSteps
    .filter((step) => step.kind === "gate" && step.condition !== undefined)
    .map((step) => ({ label: step.label, condition: step.condition })))
    .toEqual(VERIFY_GATE_DELTA.matrixDifferences.map((entry) => ({
      label: entry.label,
      condition: entry.ciCondition,
    })));

  for (const nodeVersion of matrixVersions) {
    const actualCiSteps = projectCiSteps(ciSteps, nodeVersion);
    let expectedCiSteps = createRepoGate({
      releaseTag: CI_RELEASE_TAG_EXPRESSION,
      nodeVersion,
    }).map(toGateStep);

    for (const entry of VERIFY_GATE_DELTA.matrixDifferences) {
      if (nodeVersion !== entry.ciNodeVersion) {
        expectedCiSteps = removeExactGate(expectedCiSteps, entry.verifyAllOnlyGate, nodeVersion);
      }
    }

    for (const entry of VERIFY_GATE_DELTA.verifyAllOnly) {
      const gateIndexes = indexesOfStepKey(expectedCiSteps, entry.gate.label);
      const anchorIndexes = indexesOfStepKey(expectedCiSteps, entry.after);
      expect(gateIndexes, `verify-all-only ${entry.gate.label} on Node ${nodeVersion}`).toHaveLength(1);
      expect(anchorIndexes, `verify-all-only ${entry.gate.label} anchor on Node ${nodeVersion}`).toHaveLength(1);
      expect(gateIndexes[0], `verify-all-only ${entry.gate.label} position on Node ${nodeVersion}`)
        .toBe(anchorIndexes[0] + 1);
      expectedCiSteps = removeExactGate(expectedCiSteps, entry.gate, nodeVersion);
    }

    for (const entry of VERIFY_GATE_DELTA.ciOnly) {
      const anchorIndexes = indexesOfStepKey(expectedCiSteps, entry.after);
      expect(anchorIndexes, `CI-only ${entry.gate.label} anchor on Node ${nodeVersion}`).toHaveLength(1);
      expectedCiSteps.splice(anchorIndexes[0] + 1, 0, toGateStep(entry.gate));
    }

    for (const entry of VERIFY_GATE_DELTA.commandDifferences) {
      const indexes = indexesOfStepKey(expectedCiSteps, entry.label);
      expect(indexes, `command delta ${entry.label} on Node ${nodeVersion}`).toHaveLength(1);
      expect(expectedCiSteps[indexes[0]]).toEqual(toGateStep(entry.verifyAll));
      expectedCiSteps[indexes[0]] = toGateStep(entry.ci);
    }

    for (const entry of VERIFY_GATE_DELTA.relocatedCommandDifferences) {
      if (entry.ciNodeVersion !== undefined && nodeVersion !== entry.ciNodeVersion) {
        continue;
      }
      const gateIndexes = indexesOfStepKey(expectedCiSteps, entry.label);
      expect(gateIndexes, `relocated command delta ${entry.label} on Node ${nodeVersion}`).toHaveLength(1);
      expect(expectedCiSteps[gateIndexes[0]]).toEqual(toGateStep(entry.verifyAll));
      const verifyAllAnchorIndexes = indexesOfStepKey(expectedCiSteps, entry.verifyAllAfter);
      expect(verifyAllAnchorIndexes, `verify-all anchor for ${entry.label} on Node ${nodeVersion}`).toHaveLength(1);
      expect(gateIndexes[0], `verify-all position for ${entry.label} on Node ${nodeVersion}`)
        .toBe(verifyAllAnchorIndexes[0] + 1);
      expectedCiSteps.splice(gateIndexes[0], 1);
    }

    for (const entry of VERIFY_GATE_DELTA.ciSetup) {
      const setupStep = { kind: "setup", key: entry.key };
      if (entry.after === null) {
        expectedCiSteps.unshift(setupStep);
        continue;
      }
      const anchorIndexes = indexesOfStepKey(expectedCiSteps, entry.after);
      expect(anchorIndexes, `CI setup ${entry.key} anchor on Node ${nodeVersion}`).toHaveLength(1);
      expectedCiSteps.splice(anchorIndexes[0] + 1, 0, setupStep);
    }

    for (const entry of VERIFY_GATE_DELTA.relocatedCommandDifferences) {
      if (entry.ciNodeVersion !== undefined && nodeVersion !== entry.ciNodeVersion) {
        continue;
      }
      const ciAnchorIndexes = indexesOfStepKey(expectedCiSteps, entry.ciAfter);
      expect(ciAnchorIndexes, `CI anchor for ${entry.label} on Node ${nodeVersion}`).toHaveLength(1);
      expectedCiSteps.splice(ciAnchorIndexes[0] + 1, 0, toGateStep(entry.ci));
    }

    // Preserve the old ordered gate set across the split, allowing only the
    // explicit shared setup/build duplication. No command or argument is lost.
    expect(actualCiSteps, `CI checks sequence for Node ${nodeVersion}`)
      .toEqual(expectedCiSteps.filter((step) => step.label !== "test"));
    const testLaneKeys = new Set([
      "checkout", "Node setup", "pnpm setup", "check:pnpm-policy",
      "dependency install", "build", "test",
    ]);
    expect(projectCiSteps(stepsByJob.verify, nodeVersion), `CI test sequence for Node ${nodeVersion}`)
      .toEqual(expectedCiSteps.filter((step) => testLaneKeys.has(step.key ?? step.label)));
    const stepSignature = (step) => JSON.stringify(step);
    expect([...new Set([
      ...actualCiSteps, ...projectCiSteps(stepsByJob.verify, nodeVersion),
    ].map(stepSignature))].sort()).toEqual([...new Set(expectedCiSteps.map(stepSignature))].sort());
  }
}

function parseCiVerifyJob(source) {
  if (/^(?:\uFEFF)?%(?:YAML|TAG)\b/mu.test(source)) {
    throw new Error("YAML version and tag directives are not allowed in the CI parity contract.");
  }
  const document = parseDocument(source, {
    keepSourceTokens: true,
    merge: false,
    prettyErrors: false,
    strict: true,
    stringKeys: true,
    uniqueKeys: true,
    version: "1.2",
  });
  const parseProblems = [...document.errors, ...document.warnings];
  if (parseProblems.length > 0) {
    throw new Error(`ci.yml must be strict YAML: ${parseProblems.map((problem) => problem.message).join("; ")}`);
  }
  const directiveTags = Object.entries(document.directives.tags);
  if (document.directives.yaml.explicit === true
    || directiveTags.length !== 1
    || directiveTags[0][0] !== "!!"
    || directiveTags[0][1] !== "tag:yaml.org,2002:") {
    throw new Error("YAML version and tag directives are not allowed in the CI parity contract.");
  }

  const root = requireYamlMap(document.contents, "ci.yml root");
  assertNoYamlIndirection(root, "ci.yml");
  const rootFields = readYamlMap(root, "ci.yml root");
  assertExactMapFields(rootFields, ["name", "on", "permissions", "concurrency", "jobs"], "CI workflow");
  const jobs = requireMapField(rootFields, "jobs", "ci.yml root");
  const jobFields = readYamlMap(jobs, "ci.yml jobs");
  assertExactMapFields(
    jobFields,
    ["verify", "checks-and-packaging", "website", "marketing", "webapp-browser", "release-dry-run", "verdict"],
    "CI workflow jobs",
  );

  requireYamlMap(jobFields.get("website"), "ci.yml website job");
  requireYamlMap(jobFields.get("marketing"), "ci.yml marketing job");
  requireYamlMap(jobFields.get("webapp-browser"), "ci.yml webapp-browser job");
  requireYamlMap(jobFields.get("release-dry-run"), "ci.yml release-dry-run job");
  requireYamlMap(jobFields.get("verdict"), "ci.yml verdict job");

  const stepsByJob = {};
  let matrixVersions;
  for (const jobId of ["verify", "checks-and-packaging"]) {
    const job = requireMapField(jobFields, jobId, "ci.yml jobs");
    const parsed = parseCiMatrixJob(job, jobId);
    stepsByJob[jobId] = parsed.steps;
    matrixVersions = parsed.matrixVersions;
  }
  return { stepsByJob, matrixVersions };
}

function parseCiMatrixJob(job, jobId) {
  const context = `CI ${jobId} job`;
  const expectedName = jobId === "verify" ? "Verify" : "Checks and packaging";
  const jobFields = readYamlMap(job, context);
  assertExactMapFields(
    jobFields,
    ["name", "runs-on", "timeout-minutes", "strategy", "steps"],
    context,
  );
  if (requireStringField(jobFields, "name", context) !== `${expectedName} (Node \${{ matrix.node-version }})`) {
    throw new Error(`The CI ${jobId} check name must remain derived from the Node matrix.`);
  }
  if (requireScalarField(jobFields, "runs-on", context) !== "ubuntu-latest") {
    throw new Error(`The ${context} must run on ubuntu-latest.`);
  }
  if (requireScalarField(jobFields, "timeout-minutes", context) !== 90) {
    throw new Error(`The CI ${jobId} job timeout must remain 90 minutes.`);
  }

  const strategy = requireMapField(jobFields, "strategy", context);
  const strategyFields = readYamlMap(strategy, `${context} strategy`);
  assertExactMapFields(strategyFields, ["fail-fast", "matrix"], `${context} strategy`);
  if (requireScalarField(strategyFields, "fail-fast", `${context} strategy`) !== false) {
    throw new Error(`The ${context} matrix must keep fail-fast disabled so every Node leg reports.`);
  }
  const matrix = requireMapField(strategyFields, "matrix", `${context} strategy`);
  const matrixFields = readYamlMap(matrix, `${context} matrix`);
  assertExactMapFields(matrixFields, ["node-version"], `${context} matrix`);
  const nodeVersions = requireYamlSeq(matrixFields.get("node-version"), "CI Node matrix");
  const matrixVersions = nodeVersions.items.map((node, index) => (
    requireYamlString(node, `CI Node matrix item ${index + 1}`)
  ));
  if (JSON.stringify(matrixVersions) !== JSON.stringify(EXPECTED_CI_NODE_MATRIX)) {
    throw new Error(`The CI Node matrix must remain exactly ${JSON.stringify(EXPECTED_CI_NODE_MATRIX)}.`);
  }

  const steps = requireYamlSeq(jobFields.get("steps"), `${context} steps`).items;
  if (steps.length === 0) {
    throw new Error(`The ${context} must contain at least one step.`);
  }

  const parsedSteps = [];
  for (const [stepIndex, stepNode] of steps.entries()) {
    const step = requireYamlMap(stepNode, `${context} step ${stepIndex + 1}`);
    const fields = readYamlMap(step, `${context} step ${stepIndex + 1}`);
    const name = optionalStringField(fields, "name", `${context} step ${stepIndex + 1}`) ?? "<unnamed>";
    if (fields.has("env")) {
      assertChangelogPrContextEnv(fields.get("env"), name);
      fields.delete("env");
    }
    const continueOnError = fields.get("continue-on-error");
    if (continueOnError !== undefined && (!isScalar(continueOnError) || continueOnError.value !== false)) {
      throw new Error(`CI step must fail fast: ${name}`);
    }

    const hasRun = fields.has("run");
    const hasUses = fields.has("uses");
    if (hasRun === hasUses) {
      throw new Error(`CI step must declare exactly one of run or uses: ${name}`);
    }

    if (hasUses) {
      assertOnlyStepFields(fields, USES_STEP_FIELDS, name);
      const uses = requireStringField(fields, "uses", `CI action step ${name}`);
      const actionStep = ACTION_STEPS.find((candidate) => candidate.uses === uses);
      if (actionStep === undefined) {
        throw new Error(`Unclassified CI action step: ${uses}`);
      }
      if (stepIndex !== actionStep.position) {
        throw new Error(`${actionStep.key} action must remain at verify-step position ${actionStep.position + 1}.`);
      }
      const condition = optionalStringField(fields, "if", `CI action step ${name}`);
      if (condition !== undefined) {
        throw new Error(`CI action condition drifted: ${actionStep.key}`);
      }
      const id = optionalStringField(fields, "id", `CI action step ${name}`);
      if (id !== actionStep.id) {
        throw new Error(`CI action id drifted: ${actionStep.key}`);
      }
      let withInputs;
      try {
        withInputs = parseWithInputs(fields.get("with"), name);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`CI action inputs drifted: ${actionStep.key} (${reason})`);
      }
      if (!sameStringMap(withInputs, actionStep.withInputs)) {
        throw new Error(`CI action inputs drifted: ${actionStep.key}`);
      }
      parsedSteps.push({ kind: "setup", key: actionStep.key });
      continue;
    }

    assertOnlyStepFields(fields, RUN_STEP_FIELDS, name);
    const condition = optionalStringField(fields, "if", `CI run step ${name}`);
    const run = readRunCommand(fields.get("run"), name);
    const runContract = CI_RUN_STEP_CONTRACTS.find((candidate) => (
      candidate.command === run.command && candidate.style === run.style
    ));
    if (runContract === undefined) {
      throw new Error(`Unclassified CI run step: ${name}`);
    }
    if (runContract.kind === "setup") {
      if (condition !== undefined) {
        throw new Error(`Environment step condition drifted: ${name}`);
      }
      const id = optionalStringField(fields, "id", `CI environment step ${name}`);
      if (id !== runContract.id) {
        throw new Error(`Environment step id drifted: ${name}`);
      }
      parsedSteps.push({ kind: "setup", key: runContract.key });
      continue;
    }

    if (fields.has("id")) {
      throw new Error(`Gate step id drifted: ${name}`);
    }
    parsedSteps.push({ ...toGateStep(runContract.gate), condition });
  }

  return { steps: parsedSteps, matrixVersions };
}

const RUN_STEP_FIELDS = new Set(["name", "id", "if", "continue-on-error", "run"]);
const USES_STEP_FIELDS = new Set(["name", "id", "if", "continue-on-error", "uses", "with"]);

// The only step allowed to carry `env`. The mapping is the PR-context channel
// for the changelog gate: expressions evaluate inside GitHub's context, never
// in the shell, so an arbitrary PR body cannot inject commands. Anything else
// — another variable, another expression, another step, or no env at all —
// must fail loudly instead of silently disabling the PR entry gate.
const CHANGELOG_PR_CONTEXT_ENV = Object.freeze([
  Object.freeze(["CHANGELOG_BASE_REF", "${{ github.event.pull_request.base.sha }}"]),
  Object.freeze(["CHANGELOG_PR_LABELS", "${{ toJSON(github.event.pull_request.labels.*.name) }}"]),
  Object.freeze(["CHANGELOG_PR_BODY", "${{ github.event.pull_request.body }}"]),
  Object.freeze(["CHANGELOG_PR_DRAFT", "${{ github.event.pull_request.draft }}"]),
]);

function assertChangelogPrContextEnv(envNode, name) {
  if (name !== "Check changelog") {
    throw new Error(`Unsupported execution field env on CI step: ${name}`);
  }
  const entries = [];
  for (const [key, valueNode] of readYamlMap(envNode, `CI env on ${name}`)) {
    entries.push([key, requireYamlString(valueNode, `CI env ${key} on ${name}`)]);
  }
  if (JSON.stringify(entries) !== JSON.stringify(CHANGELOG_PR_CONTEXT_ENV.map((entry) => [...entry]))) {
    throw new Error(`CI changelog PR-context env drifted: ${name}`);
  }
}

const ACTION_STEPS = Object.freeze([
  Object.freeze({
    key: "checkout",
    position: 0,
    uses: "actions/checkout@v4",
    // Full history and tags: the changelog gate diffs the PR against its base
    // and checks every reachable tag. Quoted so the strict-YAML contract reads
    // them as the strings actions/checkout expects.
    withInputs: Object.freeze([
      Object.freeze(["fetch-depth", "0"]),
      Object.freeze(["fetch-tags", "true"]),
    ]),
  }),
  Object.freeze({
    key: "Node setup",
    position: 1,
    uses: "actions/setup-node@v4",
    withInputs: Object.freeze([
      Object.freeze(["node-version", "${{ matrix.node-version }}"]),
    ]),
  }),
]);

const CI_RUN_STEP_CONTRACTS = Object.freeze([
  setupRunContract("pnpm setup", "npm install --global pnpm@11.18.0"),
  gateRunContract("node scripts/pnpm-release-age-policy.mjs", {
    label: "check:pnpm-policy",
    command: "node",
    args: ["scripts/pnpm-release-age-policy.mjs"],
  }),
  gateRunContract("pnpm run check:node", {
    label: "check:node",
    command: "pnpm",
    args: ["run", "check:node"],
  }),
  setupRunContract("dependency install", "pnpm install --frozen-lockfile"),
  gateRunContract(literalScript([
    "docker run --rm \\",
    "  -v \"$PWD:/repo\" \\",
    "  ghcr.io/gitleaks/gitleaks:v8.30.1 \\",
    "  dir --redact --no-banner --config /repo/.gitleaks.toml /repo",
  ]), {
    label: "check:secrets",
    command: "docker",
    args: [
      "run",
      "--rm",
      "-v",
      "$PWD:/repo",
      "ghcr.io/gitleaks/gitleaks:v8.30.1",
      "dir",
      "--redact",
      "--no-banner",
      "--config",
      "/repo/.gitleaks.toml",
      "/repo",
    ],
  }, "literal"),
  gateRunContract("pnpm run check:oss-hygiene", {
    label: "check:oss-hygiene",
    command: "pnpm",
    args: ["run", "check:oss-hygiene"],
  }),
  gateRunContract("pnpm run check:licenses", {
    label: "check:licenses",
    command: "pnpm",
    args: ["run", "check:licenses"],
  }),
  gateRunContract("pnpm run check:dependency-vulnerabilities", {
    label: "check:dependency-vulnerabilities",
    command: "pnpm",
    args: ["run", "check:dependency-vulnerabilities"],
  }),
  gateRunContract("pnpm run check:codex-discoverability", {
    label: "check:codex-discoverability",
    command: "pnpm",
    args: ["run", "check:codex-discoverability"],
  }),
  gateRunContract("pnpm run check:consumer-docs-consistency", {
    label: "check:consumer-docs-consistency",
    command: "pnpm",
    args: ["run", "check:consumer-docs-consistency"],
  }),
  gateRunContract("pnpm run check:getting-started-version-pins", {
    label: "check:getting-started-version-pins",
    command: "pnpm",
    args: ["run", "check:getting-started-version-pins"],
  }),
  gateRunContract("pnpm run check:docs", {
    label: "check:docs",
    command: "pnpm",
    args: ["run", "check:docs"],
  }),
  gateRunContract("pnpm run check:changelog", {
    label: "check:changelog",
    command: "pnpm",
    args: ["run", "check:changelog"],
  }),
  setupRunContract("release-tag derivation", literalScript([
      "set -euo pipefail",
      "VERSION=\"$(node -e \"process.stdout.write(require('./packages/app/package.json').version)\")\"",
      "echo \"tag=v${VERSION}\" >> \"$GITHUB_OUTPUT\"",
    ]), "literal", "release-smoke"),
  gateRunContract(`pnpm run release:validate -- --tag "${CI_RELEASE_TAG_EXPRESSION}"`, {
    label: "release:validate",
    command: "pnpm",
    args: ["run", "release:validate", "--", "--tag", CI_RELEASE_TAG_EXPRESSION],
  }),
  gateRunContract("pnpm run check:architecture", {
    label: "check:architecture",
    command: "pnpm",
    args: ["run", "check:architecture"],
  }),
  gateRunContract("pnpm run build", {
    label: "build",
    command: "pnpm",
    args: ["run", "build"],
  }),
  gateRunContract("pnpm run check:doc-snippets", {
    label: "check:doc-snippets",
    command: "pnpm",
    args: ["run", "check:doc-snippets"],
  }),
  gateRunContract("pnpm run check:deep-imports", {
    label: "check:deep-imports",
    command: "pnpm",
    args: ["run", "check:deep-imports"],
  }),
  gateRunContract("pnpm run verify:consumers --skip-build", {
    label: "verify:consumers",
    command: "pnpm",
    args: ["run", "verify:consumers", "--skip-build"],
  }),
  gateRunContract("pnpm run scan:dead-code", {
    label: "scan:dead-code",
    command: "pnpm",
    args: ["run", "scan:dead-code"],
  }),
  gateRunContract(`pnpm run release:pack -- --tag "${CI_RELEASE_TAG_EXPRESSION}"`, {
    label: "release:pack",
    command: "pnpm",
    args: ["run", "release:pack", "--", "--tag", CI_RELEASE_TAG_EXPRESSION],
  }),
  gateRunContract(`pnpm run release:consumer -- --tag "${CI_RELEASE_TAG_EXPRESSION}" ${CI_MINIMUM_CONSUMER_ARG}`, {
    label: "release:consumer",
    command: "pnpm",
    args: ["run", "release:consumer", "--", "--tag", CI_RELEASE_TAG_EXPRESSION, CI_MINIMUM_CONSUMER_ARG],
  }),
  gateRunContract("pnpm run typecheck", {
    label: "typecheck",
    command: "pnpm",
    args: ["run", "typecheck"],
  }),
  gateRunContract("pnpm test", {
    label: "test",
    command: "pnpm",
    args: ["test"],
  }),
  gateRunContract("node scripts/check-committed-whitespace.mjs", {
    label: "Whitespace against merge base",
    command: "node",
    args: ["scripts/check-committed-whitespace.mjs"],
  }),
]);

function assertNoYamlIndirection(node, context) {
  if (node === null || node === undefined) {
    return;
  }
  if (isAlias(node)) {
    throw new Error(`YAML aliases are not allowed in the CI parity contract: ${context}`);
  }
  if (node.anchor !== undefined) {
    throw new Error(`YAML anchors are not allowed in the CI parity contract: ${context}`);
  }
  if (node.tag !== undefined) {
    throw new Error(`Explicit YAML tags are not allowed in the CI parity contract: ${context}`);
  }
  if (isScalar(node)) {
    return;
  }
  if (isMap(node)) {
    for (const pair of node.items) {
      if (isScalar(pair.key) && pair.key.value === "<<") {
        throw new Error(`YAML merge keys are not allowed in the CI parity contract: ${context}`);
      }
      assertNoYamlIndirection(pair.key, `${context} key`);
      assertNoYamlIndirection(pair.value, `${context}.${String(isScalar(pair.key) ? pair.key.value : "<key>")}`);
    }
    return;
  }
  if (isSeq(node)) {
    for (const [index, item] of node.items.entries()) {
      assertNoYamlIndirection(item, `${context}[${index}]`);
    }
    return;
  }
  throw new Error(`Unsupported YAML node in CI parity contract: ${context}`);
}

function requireYamlMap(node, context) {
  if (!isMap(node)) {
    throw new Error(`${context} must be a mapping.`);
  }
  return node;
}

function requireYamlSeq(node, context) {
  if (!isSeq(node)) {
    throw new Error(`${context} must be a sequence.`);
  }
  return node;
}

function requireYamlString(node, context) {
  if (!isScalar(node) || typeof node.value !== "string") {
    throw new Error(`${context} must be a string scalar.`);
  }
  return node.value;
}

function readYamlMap(node, context) {
  const fields = new Map();
  for (const pair of requireYamlMap(node, context).items) {
    const key = requireYamlString(pair.key, `${context} key`);
    if (key === "<<") {
      throw new Error(`YAML merge keys are not allowed in the CI parity contract: ${context}`);
    }
    if (fields.has(key)) {
      throw new Error(`Duplicate YAML field ${key}: ${context}`);
    }
    fields.set(key, pair.value);
  }
  return fields;
}

function requireMapField(fields, key, context) {
  return requireYamlMap(fields.get(key), `${context}.${key}`);
}

function requireScalarField(fields, key, context) {
  const node = fields.get(key);
  if (!isScalar(node)) {
    throw new Error(`${context}.${key} must be a scalar.`);
  }
  return node.value;
}

function requireStringField(fields, key, context) {
  return requireYamlString(fields.get(key), `${context}.${key}`);
}

function optionalStringField(fields, key, context) {
  return fields.has(key) ? requireStringField(fields, key, context) : undefined;
}

function assertExactMapFields(fields, expectedKeys, context) {
  const expected = new Set(expectedKeys);
  for (const key of fields.keys()) {
    if (!expected.has(key)) {
      throw new Error(`Unsupported ${context} field: ${key}`);
    }
  }
  for (const key of expected) {
    if (!fields.has(key)) {
      throw new Error(`Missing ${context} field: ${key}`);
    }
  }
}

function assertOnlyStepFields(fields, allowedFields, name) {
  for (const field of fields.keys()) {
    if (!allowedFields.has(field)) {
      throw new Error(`Unsupported execution field ${field} on CI step: ${name}`);
    }
  }
}

function parseWithInputs(withNode, name) {
  if (withNode === undefined) {
    return new Map();
  }
  const inputs = new Map();
  for (const [key, valueNode] of readYamlMap(withNode, `CI action inputs on ${name}`)) {
    inputs.set(key, requireYamlString(valueNode, `${key} on ${name}`));
  }
  return inputs;
}

function sameStringMap(left, rightEntries) {
  const leftEntries = [...left.entries()].sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey));
  const sortedRightEntries = [...rightEntries]
    .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey));
  return JSON.stringify(leftEntries) === JSON.stringify(sortedRightEntries);
}

function readRunCommand(runNode, name) {
  const command = requireYamlString(runNode, `run on ${name}`);
  if (runNode.type === Scalar.BLOCK_FOLDED) {
    throw new Error("Folded CI run blocks are not supported because they change shell command boundaries.");
  }
  if (command.length === 0) {
    throw new Error("CI run steps must contain a command.");
  }
  if (runNode.type === Scalar.BLOCK_LITERAL) {
    const header = runNode.srcToken?.type === "block-scalar"
      ? runNode.srcToken.props.find((token) => token.type === "block-scalar-header")?.source
      : undefined;
    if (header !== "|") {
      throw new Error(`Unsupported literal CI run-block modifier: ${header ?? "<unknown>"}`);
    }
    return { command, style: "literal" };
  }
  if (![Scalar.PLAIN, Scalar.QUOTE_DOUBLE, Scalar.QUOTE_SINGLE].includes(runNode.type)) {
    throw new Error(`Unsupported CI run scalar style: ${runNode.type ?? "<unknown>"}`);
  }
  return { command, style: "scalar" };
}

function projectCiSteps(steps, nodeVersion) {
  const projected = [];
  for (const step of steps) {
    if (step.kind === "setup") {
      projected.push(step);
      continue;
    }

    if (step.condition === undefined) {
      const gate = toGateStep(step);
      if (gate.label === "release:consumer") {
        expect(gate.args.at(-1)).toBe(CI_MINIMUM_CONSUMER_ARG);
        gate.args = [...gate.args.slice(0, -1), ...(nodeVersion === MINIMUM_NODE_VERSION ? ["--require-minimum"] : [])];
      }
      projected.push(gate);
      continue;
    }

    const delta = VERIFY_GATE_DELTA.matrixDifferences.find((entry) => entry.label === step.label);
    if (delta === undefined || step.condition !== delta.ciCondition) {
      throw new Error(`Undocumented CI condition for ${step.label}: ${step.condition}`);
    }
    if (nodeVersion === delta.ciNodeVersion) {
      projected.push(toGateStep(step));
    }
  }
  return projected;
}

function removeExactGate(gates, expectedGate, nodeVersion) {
  const normalizedExpected = toGateStep(expectedGate);
  const indexes = gates
    .map((gate, index) => sameGate(gate, normalizedExpected) ? index : -1)
    .filter((index) => index >= 0);
  expect(indexes, `verify-all-only ${expectedGate.label} on Node ${nodeVersion}`).toHaveLength(1);
  return gates.filter((_gate, index) => index !== indexes[0]);
}

function indexesOfStepKey(steps, key) {
  return steps
    .map((step, index) => (step.kind === "setup" ? step.key : step.label) === key ? index : -1)
    .filter((index) => index >= 0);
}

function sameGate(left, right) {
  return left.label === right.label
    && left.command === right.command
    && JSON.stringify(left.args) === JSON.stringify(right.args);
}

function toGateStep(gate) {
  return {
    kind: "gate",
    label: gate.label,
    command: gate.command,
    args: [...gate.args],
  };
}

function literalScript(lines) {
  return `${lines.join("\n")}\n`;
}

function setupRunContract(key, command, style = "scalar", id = undefined) {
  return Object.freeze({ kind: "setup", key, command, style, id });
}

function gateRunContract(command, gate, style = "scalar") {
  return Object.freeze({
    kind: "gate",
    command,
    style,
    gate: Object.freeze({
      label: gate.label,
      command: gate.command,
      args: Object.freeze([...gate.args]),
    }),
  });
}

function mutateCiJob(source, jobId, mutate) {
  const start = source.indexOf(`\n  ${jobId}:`);
  const remainder = source.slice(start + 1);
  const next = /\n  [a-z][a-z0-9-]*:/u.exec(remainder);
  const end = next === null ? source.length : start + 1 + next.index;
  return source.slice(0, start) + mutate(source.slice(start, end)) + source.slice(end);
}

function replaceExactly(source, original, replacement) {
  expect(source.split(original).length, `mutation fixture: ${original}`).toBeGreaterThan(1);
  // Shared setup is deliberately pinned in both independent jobs.
  return source.replaceAll(original, replacement);
}

function readCiWorkflow() {
  return readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
}

function sink() {
  return {
    text: "",
    write(chunk) {
      this.text += String(chunk);
      return true;
    },
  };
}

function readInstallChromiumAction() {
  const source = readFileSync(new URL("../../.github/actions/install-chromium/action.yml", import.meta.url), "utf8");
  const document = parseDocument(source, { merge: false, strict: true, uniqueKeys: true, version: "1.2" });
  expect([...document.errors, ...document.warnings]).toEqual([]);
  return document.toJS({ mapAsMap: false });
}
