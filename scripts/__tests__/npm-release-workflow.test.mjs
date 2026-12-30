import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import { parseDocument } from "yaml";

import { requireMainCi } from "../release/require-main-ci.mjs";

const repository = "fictional/framework";
const sha = "a".repeat(40);
const ciRun = {
  id: 70,
  run_number: 20,
  run_attempt: 2,
  path: ".github/workflows/ci.yml",
  repository: { full_name: repository },
  head_repository: { full_name: repository },
  head_branch: "main",
  head_sha: sha,
  event: "push",
  status: "completed",
  conclusion: "success",
};
const verdict = {
  name: "Required verdict",
  run_id: ciRun.id,
  run_attempt: ciRun.run_attempt,
  head_sha: sha,
  status: "completed",
  conclusion: "success",
  steps: [{ name: "Publish one required verdict", status: "completed", conclusion: "success" }],
};
const launcher = {
  ...verdict,
  name: "Rebuild macOS worker launcher",
  steps: ["Check launcher slices, executable mode, digest and reproducibility", "Sign and exercise the real launcher"]
    .map((name) => ({ name, status: "completed", conclusion: "success" })),
};
const runsPage = (...runs) => ({ total_count: runs.length, workflow_runs: runs });
const jobsPage = (...jobs) => ({ total_count: jobs.length, jobs });
function client(runs = [ciRun], jobs = [verdict, launcher]) {
  return vi.fn((endpoint) => endpoint.endsWith("/ci.yml/runs") ? runsPage(...runs) : jobsPage(...jobs));
}

// The tag workflow can only reuse the push run's verdict, never a green PR
// check, an earlier SHA, or an earlier attempt superseded by a rerun.
describe("exact main CI release gate", () => {
  it("checks the newest exact main run and its latest verdict, then confirms the run did not change", () => {
    const get = client([{ ...ciRun, run_number: 19, id: 60, conclusion: "failure" }, ciRun]);
    expect(requireMainCi({ repository, sha, get })).toEqual(ciRun);
    const listCall = [`repos/${repository}/actions/workflows/ci.yml/runs`, {
      branch: "main", event: "push", head_sha: sha, per_page: 100,
    }];
    expect(get.mock.calls).toEqual([
      listCall,
      [`repos/${repository}/actions/runs/70/jobs`, { filter: "latest", per_page: 100 }],
      listCall,
    ]);
  });

  it.each([
    ["another SHA", { head_sha: "b".repeat(40) }],
    ["a PR", { event: "pull_request" }],
    ["another workflow", { path: ".github/workflows/other.yml" }],
    ["another repo", { repository: { full_name: "another/framework" } }],
    ["a fork", { head_repository: { full_name: "another/framework" } }],
    ["another branch", { head_branch: "feature" }],
  ])("rejects a green run for %s", (_label, patch) => {
    const get = client([{ ...ciRun, ...patch }]);
    expect(() => requireMainCi({ repository, sha, get })).toThrow(/Unexpected main CI run metadata/u);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["pending", { status: "in_progress", conclusion: null }],
    ["failed", { conclusion: "failure" }],
    ["cancelled", { conclusion: "cancelled" }],
  ])("does not fall back to an older green run when the latest is %s", (_label, patch) => {
    const get = client([ciRun, { ...ciRun, run_number: 21, id: 80, ...patch }]);
    expect(() => requireMainCi({ repository, sha, get })).toThrow(/has not succeeded/u);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing", []],
    ["duplicated", [verdict, verdict]],
    ["skipped", [{ ...verdict, conclusion: "skipped" }]],
    ["from another run", [{ ...verdict, run_id: 60 }]],
    ["from another attempt", [{ ...verdict, run_attempt: 1 }]],
    ["from another commit", [{ ...verdict, head_sha: "b".repeat(40) }]],
    ["missing its successful verdict step", [{ ...verdict, steps: [] }]],
    ["with its verdict step skipped", [{ ...verdict, steps: [{ ...verdict.steps[0], conclusion: "skipped" }] }]],
  ])("rejects a verdict that is %s", (_label, jobs) => {
    expect(() => requireMainCi({ repository, sha, get: client([ciRun], jobs) }))
      .toThrow(/Missing successful Required verdict/u);
  });

  it.each([
    ["missing", []],
    ["duplicated", [launcher, launcher]],
    ["skipped", [{ ...launcher, conclusion: "skipped" }]],
    ["cancelled", [{ ...launcher, conclusion: "cancelled" }]],
    ["from another run", [{ ...launcher, run_id: 60 }]],
    ["from another attempt", [{ ...launcher, run_attempt: 1 }]],
    ["from another commit", [{ ...launcher, head_sha: "b".repeat(40) }]],
    ["missing the rebuild step", [{ ...launcher, steps: launcher.steps.slice(1) }]],
    ["missing the sign-and-run step", [{ ...launcher, steps: launcher.steps.slice(0, 1) }]],
    ["with its real proof skipped", [{ ...launcher, steps: [launcher.steps[0], { ...launcher.steps[1], conclusion: "skipped" }] }]],
  ])("rejects a green verdict with a macOS launcher proof that is %s", (_label, jobs) => {
    expect(() => requireMainCi({ repository, sha, get: client([ciRun], [verdict, ...jobs]) }))
      .toThrow(/Missing successful Rebuild macOS worker launcher/u);
  });

  it("fails closed on absent, incomplete, or unavailable GitHub evidence", () => {
    expect(() => requireMainCi({ repository, sha, get: client([]) })).toThrow(/no run/u);
    expect(() => requireMainCi({ repository, sha, get: () => ({ ...runsPage(ciRun), total_count: 2 }) }))
      .toThrow(/Incomplete/u);
    const incompleteJobs = vi.fn().mockReturnValueOnce(runsPage(ciRun))
      .mockReturnValueOnce({ ...jobsPage(verdict, launcher), total_count: 3 });
    expect(() => requireMainCi({ repository, sha, get: incompleteJobs })).toThrow(/Incomplete/u);
    expect(() => requireMainCi({ repository, sha, get: () => { throw new Error("API unavailable"); } }))
      .toThrow(/API unavailable/u);
  });

  it("rejects a failed latest attempt on a publish-only retry of a previously green SHA", () => {
    const get = vi.fn().mockReturnValueOnce(runsPage(ciRun)).mockReturnValueOnce(jobsPage(verdict, launcher))
      .mockReturnValueOnce(runsPage(ciRun))
      .mockReturnValueOnce(runsPage({ ...ciRun, run_attempt: 3, conclusion: "failure" }));
    expect(requireMainCi({ repository, sha, get })).toEqual(ciRun);
    expect(() => requireMainCi({ repository, sha, get })).toThrow(/has not succeeded \(failure\)/u);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it("fails closed if a newer attempt begins during the check", () => {
    const get = vi.fn().mockReturnValueOnce(runsPage(ciRun)).mockReturnValueOnce(jobsPage(verdict, launcher))
      .mockReturnValueOnce(runsPage({ ...ciRun, run_attempt: 3, status: "in_progress", conclusion: null }));
    expect(() => requireMainCi({ repository, sha, get })).toThrow(/CI changed/u);
  });
});

function readWorkflow(name) {
  return parseDocument(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8")).toJS();
}

const remoteTagRefspec = '"+refs/tags/${GITHUB_REF_NAME}:refs/remote-tag/release"';
const remoteTagHeadCheck = 'test "$(git rev-parse --verify \'refs/remote-tag/release^{commit}\')" = "$(git rev-parse HEAD)"';

describe("npm release workflow contract", () => {
  it("verifies and uploads from a credential-free job and gates publication on its artifact ID and manifest hash", () => {
    const workflow = readWorkflow("npm-release");
    const verify = workflow.jobs["verify-frozen"];
    const publish = workflow.jobs.publish;
    const artifactId = "${{ needs.verify-frozen.outputs.artifact-id }}";
    const manifestHash = "${{ needs.verify-frozen.outputs.manifest-sha256 }}";
    const namedStep = (job, name) => job.steps.find((step) => step.name === name);
    expect(workflow.on).toEqual({ push: { tags: ["v*"] } });
    expect(workflow.permissions).toEqual({});
    expect(workflow).not.toHaveProperty("env");
    expect(Object.keys(workflow.jobs)).toEqual(["verify-frozen", "publish", "verify-published", "github-release"]);
    expect(verify.permissions).toEqual({ contents: "read", actions: "read" });
    expect(verify).not.toHaveProperty("env");
    expect(JSON.stringify(verify)).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|secrets\.|id-token/u);
    expect(verify.outputs).toEqual({
      "artifact-id": "${{ steps.upload.outputs.artifact-id }}",
      "manifest-sha256": "${{ steps.freeze.outputs.manifest-sha256 }}",
    });
    expect(publish.permissions).toEqual({ contents: "read", actions: "read", "id-token": "write" });
    expect(publish).not.toHaveProperty("env");
    expect(publish.needs).toBe("verify-frozen");
    for (const job of Object.values(workflow.jobs)) {
      expect(job["runs-on"]).toBe("ubuntu-latest");
      expect([job, ...job.steps].every((item) => item.if === undefined && item["continue-on-error"] === undefined)).toBe(true);
      expect(job.steps.find((step) => step.uses === "actions/checkout@v4").with["persist-credentials"]).toBe(false);
      expect(job.steps.find((step) => step.uses === "actions/setup-node@v4").with["node-version-file"]).toBe(".nvmrc");
    }
    const tagProof = namedStep(verify, "Verify tag points at current main");
    expect(tagProof.run).toContain('test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)"');
    expect(tagProof.run).toContain('git rev-parse --verify "refs/tags/${GITHUB_REF_NAME}^{commit}"');
    expect(tagProof.run).toContain(`git fetch --no-tags origin main:refs/remotes/origin/main \\\n  ${remoteTagRefspec}`);
    expect(tagProof.run).toContain(remoteTagHeadCheck);
    expect(namedStep(publish, tagProof.name)).toEqual(tagProof);
    const ciProof = namedStep(verify, "Require CI verdict for the tagged commit");
    expect(ciProof).toMatchObject({
      run: "node scripts/release/require-main-ci.mjs",
      env: { GH_TOKEN: "${{ github.token }}" },
    });
    const freeze = verify.steps.find((step) => step.id === "freeze");
    expect(verify.steps.indexOf(ciProof)).toBeLessThan(verify.steps.indexOf(freeze));
    expect(freeze.run).toContain('node scripts/release/publish-release.mjs --tag "$GITHUB_REF_NAME" --prepare-frozen "$DIR"');
    expect(freeze.run).toContain('sha256sum "$DIR/manifest.json"');
    expect(freeze.run).toContain('echo "manifest-sha256=$digest" >> "$GITHUB_OUTPUT"');
    expect(verify.steps.at(-1)).toMatchObject({ id: "upload", uses: "actions/upload-artifact@v4", with: {
      path: "${{ runner.temp }}/frozen-release", "if-no-files-found": "error",
    } });
    const beforePublish = publish.steps.slice(0, publish.steps.findIndex((step) => step.name === "Publish verified release tarballs"));
    expect(beforePublish.map((step) => step.name)).toEqual([
      "Checkout", "Setup Node", "Check the pinned npm CLI", "Check artifact proof",
      "Download verified release tarballs", "Verify tag points at current main", "Require CI verdict for the tagged commit",
    ]);
    // The last pre-publish step is a live proof even on a publish-only retry.
    expect(beforePublish.at(-1)).toEqual(ciProof);
    expect(namedStep(publish, "Check artifact proof").env).toEqual({
      FROZEN_ARTIFACT_ID: artifactId, FROZEN_MANIFEST_SHA256: manifestHash,
    });
    expect(namedStep(publish, "Download verified release tarballs")).toMatchObject({ uses: "actions/download-artifact@v4", with: {
      "artifact-ids": artifactId, path: "${{ runner.temp }}/frozen-release", "merge-multiple": true,
    } });
    const registryMutation = namedStep(publish, "Publish verified release tarballs");
    expect(registryMutation).toMatchObject({
      run: 'node scripts/release/publish-release.mjs --tag "$GITHUB_REF_NAME" --from-verified "$RUNNER_TEMP/frozen-release"',
      env: { FROZEN_MANIFEST_SHA256: manifestHash, NODE_AUTH_TOKEN: "${{ secrets.NPM_TOKEN }}" },
    });
    expect(publish.steps.filter((step) => step.env?.NODE_AUTH_TOKEN)).toEqual([registryMutation]);
    expect(publish.steps.at(-1)).toBe(registryMutation);
  });

  it("runs published code without OIDC or secrets and gates GitHub Release creation on smoke success", () => {
    const { "verify-published": smoke, "github-release": release } = readWorkflow("npm-release").jobs;
    expect(smoke.needs).toBe("publish");
    expect(smoke.permissions).toEqual({ contents: "read" });
    expect(smoke).not.toHaveProperty("env");
    expect(JSON.stringify(smoke)).not.toMatch(/id-token|secrets\.|github\.token|GITHUB_TOKEN/u);
    expect(smoke.steps.map((step) => step.name)).toEqual([
      "Checkout", "Setup Node", "Check the pinned npm CLI", "Verify public npm metadata", "Smoke test published CLIs",
    ]);
    expect(smoke.steps[1].with).toEqual({ "node-version-file": ".nvmrc" });
    const [metadata, cli] = smoke.steps.slice(-2);
    for (const step of [metadata, cli]) {
      expect(step.env).toEqual({ NPM_CONFIG_USERCONFIG: "/dev/null" });
      expect(step.run).toContain("unset NODE_AUTH_TOKEN NPM_TOKEN NPM_DEV_TOKEN");
    }
    expect(metadata.run).toContain('node scripts/release/verify-release.mjs --tag "$GITHUB_REF_NAME"');
    expect(cli.run).toContain("retry npm install -g");

    expect(release.needs).toBe("verify-published");
    expect(release.permissions).toEqual({ contents: "write" });
    expect(release).not.toHaveProperty("env");
    expect(release.steps).toEqual([
      { name: "Checkout", uses: "actions/checkout@v4", with: { "persist-credentials": false } },
      { name: "Setup Node", uses: "actions/setup-node@v4", with: { "node-version-file": ".nvmrc" } },
      {
        name: "Create GitHub Release",
        env: { GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}" },
        run: [
          "set -euo pipefail",
          'BODY_FILE="$(mktemp)"',
          'trap \'rm -f -- "$BODY_FILE"\' EXIT',
          'node scripts/release/changelog-section.mjs --version "${GITHUB_REF_NAME#v}" > "$BODY_FILE"',
          `git fetch --no-tags origin ${remoteTagRefspec}`,
          remoteTagHeadCheck,
          'gh release create "$GITHUB_REF_NAME" --verify-tag --title "$GITHUB_REF_NAME" --notes-file "$BODY_FILE"',
          "",
        ].join("\n"),
      },
    ]);
  });

  it("rejects moved or removed remote tags despite a stale checkout and allows main to advance for closeout", () => {
    const { publish, "github-release": release } = readWorkflow("npm-release").jobs;
    const publishGate = publish.steps.find((step) => step.name === "Verify tag points at current main").run;
    // Run the two Git checks immediately preceding gh release, not the release command itself.
    const closeoutChecks = release.steps.at(-1).run.trimEnd().split("\n").slice(-3, -1);
    const closeoutGate = ["set -euo pipefail", ...closeoutChecks].join("\n");
    const root = mkdtempSync(join(tmpdir(), "release-remote-tag-"));
    const origin = join(root, "origin");
    const checkout = join(root, "checkout");
    const tag = "v7.8.9";
    const tagRef = `refs/tags/${tag}`;
    const git = (cwd, ...args) => execFileSync("git", [
      "-c", "user.name=Release Fixture", "-c", "user.email=release@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
    ], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
    const check = (script) => spawnSync("bash", ["-c", script], {
      cwd: checkout, env: { ...process.env, GITHUB_REF_NAME: tag }, encoding: "utf8",
    }).status;
    try {
      git(root, "init", "-q", "--initial-branch=main", origin);
      git(origin, "commit", "-qm", "First fixture commit", "--allow-empty");
      const first = git(origin, "rev-parse", "HEAD");
      git(origin, "tag", "-am", "Fixture annotated tag", tag);
      const originalTag = git(origin, "rev-parse", tagRef);
      git(root, "clone", "-q", origin, checkout);
      git(checkout, "checkout", "-q", "--detach", first);
      expect(check(publishGate)).toBe(0);
      expect(check(closeoutGate)).toBe(0);

      git(origin, "commit", "-qm", "Second fixture commit", "--allow-empty");
      const second = git(origin, "rev-parse", "HEAD");
      expect(check(publishGate)).toBe(1);
      expect(check(closeoutGate)).toBe(0);

      // Reset only the fixture's branch so the moved tag is the only failing input.
      git(origin, "update-ref", "refs/heads/main", first);
      git(origin, "update-ref", tagRef, second);
      expect(check(publishGate)).toBe(1);
      expect(check(closeoutGate)).toBe(1);
      expect(git(checkout, "rev-parse", `${tagRef}^{commit}`)).toBe(first);

      git(origin, "update-ref", tagRef, originalTag);
      expect(check(closeoutGate)).toBe(0);
      git(origin, "update-ref", "-d", tagRef);
      // A stale local remote-tag ref still points at first, but the live fetch must fail.
      expect(git(checkout, "rev-parse", "refs/remote-tag/release^{commit}")).toBe(first);
      expect(check(publishGate)).not.toBe(0);
      expect(check(closeoutGate)).not.toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("binds to the existing main push workflow and its required verdict", () => {
    const ci = readWorkflow("ci");
    expect(ci.on.push).toEqual({ branches: ["main"] });
    expect(ci.jobs.verdict.name).toBe(verdict.name);
    expect(ci.jobs.verdict.steps.map((step) => step.name)).toContain(verdict.steps[0].name);
  });
});
