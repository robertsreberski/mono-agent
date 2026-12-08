import { readFileSync } from "node:fs";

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
const runsPage = (...runs) => ({ total_count: runs.length, workflow_runs: runs });
const jobsPage = (...jobs) => ({ total_count: jobs.length, jobs });
function client(runs = [ciRun], jobs = [verdict]) {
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

  it("fails closed on absent, incomplete, or unavailable GitHub evidence", () => {
    expect(() => requireMainCi({ repository, sha, get: client([]) })).toThrow(/no run/u);
    expect(() => requireMainCi({ repository, sha, get: () => ({ ...runsPage(ciRun), total_count: 2 }) }))
      .toThrow(/Incomplete/u);
    const incompleteJobs = vi.fn().mockReturnValueOnce(runsPage(ciRun))
      .mockReturnValueOnce({ ...jobsPage(verdict), total_count: 2 });
    expect(() => requireMainCi({ repository, sha, get: incompleteJobs })).toThrow(/Incomplete/u);
    expect(() => requireMainCi({ repository, sha, get: () => { throw new Error("API unavailable"); } }))
      .toThrow(/API unavailable/u);
  });

  it("fails closed if a newer attempt begins during the check", () => {
    const get = vi.fn().mockReturnValueOnce(runsPage(ciRun)).mockReturnValueOnce(jobsPage(verdict))
      .mockReturnValueOnce(runsPage({ ...ciRun, run_attempt: 3, status: "in_progress", conclusion: null }));
    expect(() => requireMainCi({ repository, sha, get })).toThrow(/CI changed/u);
  });
});

function readWorkflow(name) {
  return parseDocument(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8")).toJS();
}

describe("npm release workflow contract", () => {
  it("keeps exact-tag and main-CI proof ahead of the only publish step, with no error bypass", () => {
    const workflow = readWorkflow("npm-release");
    const job = workflow.jobs.publish;
    const commands = job.steps.filter((step) => step.run).map((step) => step.run);
    expect(workflow.on).toEqual({ push: { tags: ["v*"] } });
    expect(workflow.permissions).toEqual({ actions: "read", contents: "write", "id-token": "write" });
    expect(commands[0]).toContain('test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)"');
    expect(commands[0]).toContain('git rev-parse --verify "refs/tags/${GITHUB_REF_NAME}^{commit}"');
    expect(commands[1]).toBe("node scripts/release/require-main-ci.mjs");
    expect(job.steps.find((step) => step.run === commands[1]).env).toEqual({ GH_TOKEN: "${{ github.token }}" });
    expect(job.steps.find((step) => step.uses === "actions/setup-node@v4").with["node-version-file"]).toBe(".nvmrc");
    expect([job, ...job.steps].every((item) => item.if === undefined && item["continue-on-error"] === undefined)).toBe(true);
    expect(commands.slice(7, 13)).toEqual([
      'pnpm run release:validate -- --tag "$GITHUB_REF_NAME"',
      "pnpm run check:architecture",
      "git diff --check",
      'pnpm run release:publish -- --tag "$GITHUB_REF_NAME" --verify-packed-minimum',
      'pnpm run release:verify -- --tag "$GITHUB_REF_NAME"',
      expect.stringContaining("retry npm install -g"),
    ]);
    expect(commands.filter((run) => run.includes("release:publish"))).toHaveLength(1);
    expect(job.steps.filter((step) => step.env?.NODE_AUTH_TOKEN)).toEqual([expect.objectContaining({
      run: commands[10],
      env: { NODE_AUTH_TOKEN: "${{ secrets.NPM_TOKEN }}" },
    })]);
  });

  it("binds to the existing main push workflow and its required verdict", () => {
    const ci = readWorkflow("ci");
    expect(ci.on.push).toEqual({ branches: ["main"] });
    expect(ci.jobs.verdict.name).toBe(verdict.name);
    expect(ci.jobs.verdict.steps.map((step) => step.name)).toContain(verdict.steps[0].name);
  });
});
