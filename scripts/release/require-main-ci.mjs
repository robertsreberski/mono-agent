#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const CI_PATH = ".github/workflows/ci.yml";
const VERDICT_JOB = "Required verdict";
const VERDICT_STEP = "Publish one required verdict";
const MACOS_LAUNCHER_JOB = "Rebuild macOS worker launcher";
const MACOS_LAUNCHER_STEPS = [
  "Check launcher slices, executable mode, digest and reproducibility",
  "Sign and exercise the real launcher",
];

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function completePage(response, key) {
  const items = response?.[key];
  if (!Array.isArray(items) || response.total_count !== items.length) {
    throw new Error(`Incomplete GitHub Actions ${key} response`);
  }
  return items;
}

function isGreen(result) {
  return result.status === "completed" && result.conclusion === "success";
}

function ghGet(endpoint, query = {}) {
  const fields = Object.entries(query).flatMap(([key, value]) => ["-f", `${key}=${value}`]);
  return JSON.parse(execFileSync("gh", ["api", "-X", "GET", endpoint, ...fields], {
    encoding: "utf8",
    timeout: 30_000,
  }));
}

/** Trust only the same repository's CI push run on main for the tagged commit. */
export function requireMainCi({ repository, sha, get = ghGet }) {
  if (!/^[\w-]+\/[\w.-]+$/u.test(repository ?? "") || !/^[0-9a-f]{40}$/u.test(sha ?? "")) {
    throw new Error("Expected the GitHub repository and full checked-out commit SHA");
  }
  const actions = `repos/${repository}/actions`;
  const listRuns = () => completePage(get(`${actions}/workflows/ci.yml/runs`, {
    branch: "main", event: "push", head_sha: sha, per_page: 100,
  }), "workflow_runs");
  const latestRun = () => {
    const runs = listRuns();
    if (!runs.every((run) => run?.repository?.full_name === repository
      && run.head_repository?.full_name === repository
      && run.path === CI_PATH
      && run.event === "push"
      && run.head_branch === "main"
      && run.head_sha === sha
      && isPositiveInteger(run.id)
      && isPositiveInteger(run.run_number)
      && isPositiveInteger(run.run_attempt))) {
      throw new Error(`Unexpected main CI run metadata for ${sha}`);
    }
    if (new Set(runs.map((run) => run.run_number)).size !== runs.length) {
      throw new Error(`Ambiguous main CI runs for ${sha}`);
    }
    return runs.sort((a, b) => b.run_number - a.run_number)[0];
  };

  // Do not filter by success: a pending/failed latest run must not fall back
  // to an older green run, or to a PR run with a different tested tree.
  const run = latestRun();
  if (!run || !isGreen(run)) {
    throw new Error(`Latest ci.yml push to main for ${sha} has not succeeded (${run?.conclusion || run?.status || "no run"})`);
  }
  const jobs = completePage(get(`${actions}/runs/${run.id}/jobs`, { filter: "latest", per_page: 100 }), "jobs");
  const requireJob = (name, requiredSteps) => {
    const matching = jobs.filter((job) => job?.name === name);
    const [job] = matching;
    if (matching.length !== 1 || job.run_id !== run.id || job.run_attempt !== run.run_attempt
      || job.head_sha !== sha || !isGreen(job) || !Array.isArray(job.steps) || !requiredSteps.every((stepName) => {
        const steps = job.steps.filter((step) => step?.name === stepName);
        return steps.length === 1 && isGreen(steps[0]);
      })) {
      throw new Error(`Missing successful ${name} in main CI run ${run.id} attempt ${run.run_attempt}`);
    }
  };
  requireJob(VERDICT_JOB, [VERDICT_STEP]);
  // Ordinary pushes may legitimately skip the launcher. A release must have
  // the actual proof on its own tree: the version bump changes build inputs.
  requireJob(MACOS_LAUNCHER_JOB, MACOS_LAUNCHER_STEPS);
  // Detect a fresh run or rerun that became current during the jobs lookup.
  const current = latestRun();
  if (!current || current.id !== run.id || current.run_attempt !== run.run_attempt || !isGreen(current)) {
    throw new Error(`Main CI changed while checking ${VERDICT_JOB} for ${sha}`);
  }
  return run;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const run = requireMainCi({ repository: process.env.GITHUB_REPOSITORY, sha });
    console.log(`Required verdict and macOS launcher proof are green for ${sha}: main CI run ${run.id}, attempt ${run.run_attempt}.`);
  } catch (error) {
    console.error(`Refusing npm release: ${error.message}`);
    process.exitCode = 1;
  }
}
