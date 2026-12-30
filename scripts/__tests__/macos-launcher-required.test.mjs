import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { macosLauncherRequired } from "../macos-launcher-required.mjs";

const launcher = "packages/app/resources/macos-launcher/launcher";
const push = (before, after) => ({ ref: "refs/heads/main", before, after, forced: false, created: false, deleted: false });
const pr = (base, head) => ({ action: "opened", pull_request: { base: { sha: base }, head: { sha: head } } });

let cwd, root, git, put, commit;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "launcher-proof-"));
  git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "core.fileMode=true", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "--quiet", "-b", "main");
  put = (file, contents = "changed\n") => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), contents);
  };
  commit = () => {
    git("add", "--all");
    git("commit", "--quiet", "-m", "Fixture change");
    return git("rev-parse", "HEAD");
  };
  put(launcher, "fixture bytes\n");
  chmodSync(join(cwd, launcher), 0o755);
  root = commit();
});
afterEach(() => rmSync(cwd, { force: true, recursive: true }));

const forPush = (sha, event = push(root, sha)) => macosLauncherRequired({ cwd, eventName: "push", event, sha });
const forPr = (sha, event) => macosLauncherRequired({ cwd, eventName: "pull_request", event, sha });

it.each([
  "packages/app/resources/macos-launcher/launcher.c",
  "packages/app/resources/macos-launcher/build.sh",
  "packages/app/src/service/launchd/launcher-bundle.ts",
  "packages/app/src/__tests__/launchd-launcher.test.ts",
  "packages/app/src/__tests__/fixtures/installed-launcher.ts",
  "packages/app/src/__tests__/setup-account-home.ts",
  "packages/app/src/service/background/background-lifecycle-utils.ts",
  "packages/app/src/service/web/web-service-definition.ts",
  "packages/app/src/durable-state/owner-private-lock.ts",
  "packages/conversation/src/process-incarnation.ts",
  "packages/web/src/console-appearance.ts",
  "packages/config/src/parse/sandbox.ts",
  "packages/app/scripts/clear-build-identity.mjs",
  "packages/web/extension/build.mjs",
  "packages/web/webapp/pnpm-lock.yaml",
  ".gitattributes",
  "packages/app/.gitattributes",
  "packages/conversation/tsconfig.build.json",
  "extras/channel-a2a/package.json",
  "vitest.config.mjs",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".github/workflows/ci.yml",
  "scripts/macos-launcher-required.mjs",
  ".nvmrc",
])("requires the proof for %s", (path) => {
  put(path);
  expect(forPush(commit())).toBe(true);
});

it("skips unrelated changes and matches neither neighboring directory names nor similar filenames", () => {
  for (const path of ["docs/guide.md", "packages/app/resources/macos-launcher-other/build.sh",
    "packages/app/src/__tests__/fixtures/fake-agy.mjs", "packages/app/src/__tests__/launchd-launcher.test.ts.bak",
    "packages/web/webapp/src/Console.browser.test.tsx", "website/package.json", ".github/workflows/installer.yml"]) put(path);
  expect(forPush(commit())).toBe(false);
});

it.each(["rename", "delete", "mode"])("detects a launcher %s", (change) => {
  if (change === "rename") renameSync(join(cwd, launcher), join(cwd, "outside"));
  if (change === "delete") rmSync(join(cwd, launcher));
  if (change === "mode") chmodSync(join(cwd, launcher), 0o644);
  expect(forPush(commit())).toBe(true);
});

it("checks the entire pushed range, even when the last commit and hundreds of other paths are unrelated", () => {
  for (let i = 0; i < 310; i++) put(`docs/${i}.md`);
  put(launcher);
  const changed = commit();
  put("docs/later.md");
  const head = commit();
  expect(forPush(head)).toBe(true);
  expect(forPush(head, push(changed, head))).toBe(false);
});

describe("PR synthetic merge", () => {
  function mergeFixture({ matchingChange = false, mergeOnlyChange = false } = {}) {
    git("checkout", "-q", "-b", "feature");
    put(matchingChange ? launcher : "docs/feature.md");
    const head = commit();
    git("checkout", "-q", "main");
    put(launcher);
    put("docs/base.md");
    const base = commit();
    git("merge", "--quiet", "--no-ff", "--no-commit", "feature");
    if (mergeOnlyChange) put(launcher, "merge-only content\n");
    return { base, head, merged: commit() };
  }

  it("ignores launcher changes only on the base side since the branch diverged", () => {
    const { base, head, merged } = mergeFixture();
    expect(forPr(merged, pr(base, head))).toBe(false);
    expect(forPr(merged, { ...pr(base, head), action: "synchronize", before: root, after: head })).toBe(false);
    expect(forPr(merged, { ...pr(base, head), action: "synchronize", before: base, after: head })).toBe(true);
    expect(forPr(merged, { ...pr(base, head), action: "synchronize", after: head })).toBe(true);
    expect(forPr(merged, pr(root, head))).toBe(true);
    expect(forPr(merged, { ...pr(base, head), action: undefined })).toBe(true);
  });

  it("detects a PR change relative to the merge base even if the current base made the same change", () => {
    const { base, head, merged } = mergeFixture({ matchingChange: true });
    expect(forPr(merged, pr(base, head))).toBe(true);
  });

  it("detects a change introduced only in the synthetic merge tree", () => {
    const { base, head, merged } = mergeFixture({ mergeOnlyChange: true });
    expect(forPr(merged, pr(base, head))).toBe(true);
  });
});

it("requires the proof when the push, checkout, event or history cannot prove equality", () => {
  put("docs/guide.md");
  const head = commit();
  for (const event of [undefined, {}, push("0".repeat(40), head), push("1".repeat(40), head),
    { ...push(root, head), forced: true }, { ...push(root, head), forced: undefined },
    { ...push(root, head), created: true }, { ...push(root, head), deleted: true },
    { ...push(root, head), ref: "refs/heads/feature" }, push(root, root)]) {
    expect(forPush(head, event ?? {})).toBe(true);
  }
  expect(forPush(root)).toBe(true); // checkout disagrees with event SHA
  expect(forPr(head, {})).toBe(true);
  expect(macosLauncherRequired({ cwd, eventName: "schedule", event: push(root, head), sha: head })).toBe(true);
  git("checkout", "-q", "--detach", root);
  expect(forPush(root, push(head, root))).toBe(true); // existing but non-ancestor before SHA
  git("clone", "--quiet", "--depth=1", `file://${cwd}`, "shallow");
  expect(macosLauncherRequired({ cwd: join(cwd, "shallow"), eventName: "push", event: push(root, root), sha: root })).toBe(true);
});

it("publishes a positive required output when the event file is unreadable", () => {
  const output = join(cwd, "output");
  const script = fileURLToPath(new URL("../macos-launcher-required.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script], { cwd, encoding: "utf8", env: {
    ...process.env, GITHUB_EVENT_NAME: "push", GITHUB_SHA: root,
    GITHUB_EVENT_PATH: join(cwd, "missing.json"), GITHUB_OUTPUT: output,
  } });
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(output, "utf8")).toBe("required=true\n");
});
