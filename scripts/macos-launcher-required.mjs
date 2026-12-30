import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Native rebuild, the launchd reader/provisioner, its test and test setup.
const proofPaths = [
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
  // The actual signed web-launch test imports the web package entry point for
  // appearance startup. Include its server-side module graph, not browser tests.
  "packages/web/src/", "packages/web/assets/", "packages/web/schema/",
  "packages/contracts/src/", "packages/channel-operator/src/", "packages/config/src/",
  "packages/observability/src/", "packages/turn/src/host/", "packages/turn/src/contracts/",
  "packages/turn/src/providers/pi/", "packages/turn/src/runtime/", "packages/turn/src/runtime-brand.ts",
  // Toolchain, workspace install, root Vitest and dependency-closure build recipes.
  ".nvmrc", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", ".pnpmfile.cjs",
  "vitest.config.mjs", "tsconfig.base.json", "packages/app/scripts/clear-build-identity.mjs",
  "packages/web/webapp/package.json", "packages/web/webapp/pnpm-lock.yaml", "packages/web/webapp/pnpm-workspace.yaml",
  "packages/web/webapp/.npmrc", "packages/web/webapp/.pnpmfile.cjs",
  "packages/web/webapp/vite.config.ts", "packages/web/webapp/shared-sources.ts", "packages/web/extension/build.mjs",
].map((path) => `:(top,literal)${path}`).concat([
  ":(top,glob)packages/*/package.json", ":(top,glob)extras/*/package.json",
  ":(top,glob)packages/*/tsconfig*.json", ":(top,glob)extras/*/tsconfig*.json",
  ":(top,glob)packages/web/webapp/tsconfig*.json", ":(top,glob)**/.gitattributes",
]);

const prActions = new Set(["opened", "reopened", "synchronize", "ready_for_review", "converted_to_draft"]);
const isCommitId = (value) => typeof value === "string" && /^[0-9a-f]{40}$/u.test(value) && !/^0+$/u.test(value);

export function macosLauncherRequired({ eventName, event, sha, cwd }) {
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
      const base = event?.pull_request?.base?.sha;
      const head = event?.pull_request?.head?.sha;
      if (!prActions.has(event?.action) || !isCommitId(base) || !isCommitId(head)
        || git("show", "-s", "--format=%P", sha) !== `${base} ${head}`) return true;
      // A force-pushed PR can leave its old head unreachable in this checkout.
      if (event.action === "synchronize") {
        if (!isCommitId(event.before) || event.after !== head) return true;
        git("merge-base", "--is-ancestor", event.before, head);
      }
      const mergeBase = git("merge-base", "--all", base, head);
      if (!isCommitId(mergeBase)) return true;
      assertUnchanged(mergeBase, head);
      // Also check the exact synthetic merge tree exercised by the macOS job.
      assertUnchanged(base, sha);
    } else if (eventName === "push") {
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
  const required = macosLauncherRequired({ eventName: process.env.GITHUB_EVENT_NAME, event, sha: process.env.GITHUB_SHA });
  appendFileSync(process.env.GITHUB_OUTPUT, `required=${required}\n`);
  console.log(`macOS launcher proof required: ${required}`);
}
