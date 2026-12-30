import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Only gate on what the macOS lane uniquely proves: reproducible native bytes
// and signing/running the real launcher with launchd's bundle, argv and env.
// Linux lanes already exercise the portable tests, install, build and types;
// do not add their dependency closures here. The app manifest makes a lockstep
// version bump request the proof that npm release requires on the tagged SHA.
const literalPath = (path) => `:(top,literal)${path}`;
export const trackedLauncherProofPaths = Object.freeze([
  ".github/workflows/ci.yml", "scripts/macos-launcher-required.mjs",
  "packages/app/resources/macos-launcher/", "packages/app/src/service/launchd/",
  "packages/app/src/__tests__/launchd-launcher.test.ts",
  "packages/app/src/__tests__/fixtures/installed-launcher.ts",
  "packages/app/src/__tests__/setup-account-home.ts", "packages/app/src/__tests__/trusted-test-scratch.ts",
  // Service imports outside launchd: environment, argv, bundle layout and private locks.
  "packages/app/src/service/background/background-environment.ts",
  "packages/app/src/service/background/background-lifecycle-utils.ts",
  "packages/app/src/service/web/appearance.ts", "packages/app/src/service/web/web-service-definition.ts",
  "packages/app/src/service/managed-runtime/layout.ts", "packages/app/src/service/managed-runtime/types.ts",
  "packages/app/src/service/managed-runtime/inspection-io.ts", "packages/app/src/service/managed-runtime/preparation-progress.ts",
  "packages/app/src/host/account-home.ts", "packages/app/src/host/fixture-account-home.ts",
  "packages/app/src/durable-state/owner-private-lock.ts", "packages/app/src/durable-state/owner-lock-mutation-gate.ts",
  "packages/app/src/durable-state/secure-file-replace.ts", "packages/app/src/durable-state/private-files.ts",
  "packages/conversation/src/process-incarnation.ts",
  ".nvmrc", "vitest.config.mjs", "packages/app/package.json",
].map(literalPath));
// Not currently tracked: a future attributes file in any directory can alter the
// checkout representation of a proof input, including the shipped launcher bytes.
const proofPaths = [...trackedLauncherProofPaths, ":(top,glob)**/.gitattributes"];

const prActions = new Set(["opened", "reopened", "synchronize", "ready_for_review", "converted_to_draft"]);
const isCommitId = (value) => typeof value === "string" && /^[0-9a-f]{40}$/u.test(value) && !/^0+$/u.test(value);

export function macosLauncherRequired({ eventName, event, sha, runAttempt, cwd }) {
  const git = (...args) => execFileSync("git", ["--no-replace-objects", ...args], {
    cwd, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  // Ask Git for equality directly. No paginated file API, bounded file list,
  // rename heuristic or filename parsing can hide a changed input.
  const assertUnchanged = (before, after) => {
    git("diff", "--quiet", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none", before, after, "--", ...proofPaths);
  };
  try {
    if (!isCommitId(sha) || git("rev-parse", "HEAD") !== sha || git("rev-parse", "--is-shallow-repository") !== "false") return true;
    if (eventName === "pull_request") {
      const head = event?.pull_request?.head?.sha;
      if (!prActions.has(event?.action) || !isCommitId(head)) return true;
      // GitHub checks out a synthetic merge. Its recorded first parent is the
      // tested base, even if the webhook's base SHA is stale or the PR rebased.
      const parents = git("show", "-s", "--format=%P", sha).split(" ");
      const [base, mergedHead] = parents;
      if (parents.length !== 2 || !isCommitId(base) || mergedHead !== head || base === head
        || parents.some((parent) => git("cat-file", "-t", parent) !== "commit")) return true;
      assertUnchanged(base, sha);
    } else if (eventName === "push") {
      // "Re-run all jobs" on a main run always requests the proof. A release
      // needs it on the tagged commit even if that push changed no input.
      if (runAttempt !== "1") return true;
      const before = event?.before;
      if (event?.ref !== "refs/heads/main" || event.after !== sha || event.forced !== false
        || event.created !== false || event.deleted !== false || !isCommitId(before)) return true;
      git("merge-base", "--is-ancestor", before, sha);
      assertUnchanged(before, sha);
    } else {
      return true;
    }
    return false;
  } catch {
    // Both a changed input (Git exit 1) and unavailable evidence require proof.
    return true;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let event;
  try { event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")); } catch { /* Missing evidence requires proof. */ }
  const required = macosLauncherRequired({ eventName: process.env.GITHUB_EVENT_NAME, event, sha: process.env.GITHUB_SHA,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT });
  appendFileSync(process.env.GITHUB_OUTPUT, `required=${required}\n`);
  console.log(`macOS launcher proof required: ${required}`);
}
