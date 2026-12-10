import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { createGitRunner, gitChildEnvironment } from "../../service/update/git.js";
import type { GitRunner } from "../../service/update/git.js";
import type { HostUpdateEnvironment } from "../../service/update/host-update.js";
import type { UpdateMetadataFetcher } from "../../service/update/metadata.js";

/**
 * Temp-only update fixture: a bare "upstream", a "work" clone that publishes
 * to it, and the enrolled "checkout" whose packages/app is the running CLI.
 * Nothing touches the real home, the real checkout, the network or launchd.
 */

export const FIXTURE_GIT = "/usr/bin/git";
export const STARTING_VERSION = "0.27.1";

export interface UpdateFixture {
  readonly root: string;
  readonly home: string;
  readonly upstream: string;
  readonly work: string;
  readonly checkout: string;
  readonly packageRoot: string;
  git(cwd: string, ...args: string[]): string;
  /** Commit in `work` and push main to upstream; returns the new SHA. */
  publish(subject: string, files?: Readonly<Record<string, string>>): string;
  commitIn(cwd: string, subject: string, files?: Readonly<Record<string, string>>): string;
  writeMarker(commit: string, sourceState?: "clean" | "dirty"): void;
  writePolicy(overrides?: Readonly<Record<string, unknown>>): void;
  env(overrides?: Partial<HostUpdateEnvironment>): HostUpdateEnvironment;
  cleanup(): void;
}

const CHANGELOG = `# Changelog

## Unreleased

## ${STARTING_VERSION} — Fixture baseline (2026-11-16)

- Baseline release used by the update-check fixture.
`;

export interface UpdateFixtureOptions {
  /**
   * Place the checkout at the fixed managed-clone path
   * `<home>/.mono-agent/updates/source/repo` (owner-only parents), as an
   * owner would prepare it by hand.
   */
  readonly managedClone?: boolean;
}

export function createUpdateFixture(options: UpdateFixtureOptions = {}): UpdateFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mono-agent-update-")));
  const home = join(root, "home", "morgan");
  mkdirSync(home, { recursive: true });
  const upstream = join(root, "upstream.git");
  const work = join(root, "work");
  const checkout = options.managedClone === true ? join(home, ".mono-agent", "updates", "source", "repo") : join(root, "checkout");
  if (options.managedClone === true) {
    for (const directory of [join(home, ".mono-agent"), join(home, ".mono-agent", "updates"), join(home, ".mono-agent", "updates", "source")]) {
      mkdirSync(directory, { mode: 0o700 });
      chmodSync(directory, 0o700);
    }
  }
  const env = {
    HOME: home,
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Morgan",
    GIT_AUTHOR_EMAIL: "morgan@example.invalid",
    GIT_COMMITTER_NAME: "Morgan",
    GIT_COMMITTER_EMAIL: "morgan@example.invalid",
    LC_ALL: "C",
  };
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync(FIXTURE_GIT, ["-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], {
      cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const writeFiles = (cwd: string, files: Readonly<Record<string, string>>): void => {
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(join(cwd, path, ".."), { recursive: true });
      writeFileSync(join(cwd, path), contents);
    }
  };
  const commitIn = (cwd: string, subject: string, files: Readonly<Record<string, string>> = {}): string => {
    const content = Object.keys(files).length > 0 ? files : { "notes.txt": `${subject}\n${String(Math.random())}\n` };
    writeFiles(cwd, content);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", subject);
    return git(cwd, "rev-parse", "HEAD");
  };

  git(root, "init", "-q", "--bare", upstream);
  mkdirSync(work);
  git(work, "init", "-q");
  commitIn(work, "chore: initial workspace", {
    "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
    "package.json": `${JSON.stringify({ name: "mono-agent", private: true, packageManager: "pnpm@11.18.0" })}\n`,
    "packages/app/package.json": `${JSON.stringify({ name: "@mono-agent/app", version: STARTING_VERSION })}\n`,
    "CHANGELOG.md": CHANGELOG,
    ".gitignore": ".mono-agent-build.json\n.mono-agent-build.lock\ndist/\n",
  });
  git(work, "remote", "add", "origin", upstream);
  git(work, "push", "-q", "origin", "main");
  git(root, "clone", "-q", upstream, checkout);
  const packageRoot = join(checkout, "packages", "app");
  mkdirSync(join(packageRoot, "dist"), { recursive: true });
  writeFileSync(join(packageRoot, "dist", "cli.js"), "#!/usr/bin/env node\n");

  const fixture: UpdateFixture = {
    root,
    home,
    upstream,
    work,
    checkout,
    packageRoot,
    git,
    commitIn,
    publish(subject, files) {
      const commit = commitIn(work, subject, files);
      git(work, "push", "-q", "origin", "main");
      return commit;
    },
    writeMarker(commit, sourceState = "clean") {
      const marker = {
        schemaVersion: 2,
        gitSha: commit,
        completedAt: "2026-11-28T10:00:00.000Z",
        nodeVersion: "24.15.0",
        nodeAbi: "137",
        sourceState,
        outputDigest: "a".repeat(64),
        dependencyDigest: "b".repeat(64),
      };
      const path = join(checkout, ".mono-agent-build.json");
      writeFileSync(path, `${JSON.stringify(marker)}\n`, { mode: 0o600 });
      chmodSync(path, 0o600);
      // The root provenance build also stamps the app it built.
      writeFileSync(join(packageRoot, "dist", "build-identity.json"), `${JSON.stringify({ commit, sourceState })}\n`);
    },
    writePolicy(overrides = {}) {
      const directory = join(home, ".mono-agent", "updates");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      chmodSync(directory, 0o700);
      const path = join(directory, "policy.json");
      writeFileSync(path, `${JSON.stringify({
        schema: "mono-agent.update-policy.v1",
        sourceKind: "existing-checkout",
        packageRoot,
        checkoutPath: checkout,
        channel: "nightly",
        allowConsoleApply: false,
        trustedUpstreams: [upstream],
        updatedAt: "2026-11-28T09:00:00.000Z",
        ...overrides,
      })}\n`, { mode: 0o600 });
      chmodSync(path, 0o600);
    },
    env(overrides = {}) {
      return {
        homeDir: home,
        packageRoot,
        platform: "linux",
        uid: process.getuid?.() ?? 0,
        git: createGitRunner(FIXTURE_GIT, gitChildEnvironment({}, home)),
        metadata: fakeMetadata({}),
        launchctl: async () => { throw new Error("launchctl must not be called on a non-darwin fixture"); },
        now: () => new Date(),
        // Tests run sequential checks; the default host-wide interval is covered explicitly.
        minCheckIntervalMs: 0,
        // Strict (apply) inventories never list the real launchd domain in tests.
        inventory: { listLoadedLabels: async () => [] },
        ...overrides,
      };
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
  return fixture;
}

export interface FakeMetadataCalls {
  latest: number;
  notes: number;
}

export function fakeMetadata(input: {
  readonly latest?: unknown | (() => Promise<unknown>);
  readonly notes?: string | undefined | Error;
  readonly calls?: FakeMetadataCalls;
}): UpdateMetadataFetcher {
  return {
    async latestVersion() {
      if (input.calls !== undefined) input.calls.latest += 1;
      if (typeof input.latest === "function") return await (input.latest as () => Promise<unknown>)();
      if (input.latest === undefined) throw new Error("registry unreachable in this fixture");
      return input.latest;
    },
    async releaseNotes() {
      if (input.calls !== undefined) input.calls.notes += 1;
      if (input.notes instanceof Error) throw input.notes;
      return input.notes;
    },
  };
}

/** Records every git invocation while delegating to the real runner. */
export function recordingGit(inner: GitRunner, calls: string[][]): GitRunner {
  return async (args, options) => {
    calls.push([...args]);
    return await inner(args, options);
  };
}

/**
 * Byte-level snapshot of everything `check` must not change: HEAD, every ref
 * outside the private namespace, the index, packed refs and the worktree.
 */
export function checkoutSnapshot(fixture: UpdateFixture): Record<string, string> {
  const gitDir = join(fixture.checkout, ".git");
  const snapshot: Record<string, string> = {
    HEAD: readFileSync(join(gitDir, "HEAD"), "utf8"),
    index: sha(readFileSync(join(gitDir, "index"))),
    refs: fixture.git(fixture.checkout, "for-each-ref", "--format=%(refname) %(objectname)")
      .split("\n").filter((line) => !line.startsWith("refs/mono-agent-update/")).join("\n"),
    config: readFileSync(join(gitDir, "config"), "utf8"),
    fetchHead: String(safeExists(join(gitDir, "FETCH_HEAD"))),
    // --no-optional-locks keeps the snapshot itself from refreshing the index.
    status: fixture.git(fixture.checkout, "--no-optional-locks", "status", "--porcelain=v1", "--ignored", "--untracked-files=all"),
  };
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      if (directory === fixture.checkout && name === ".git") continue;
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path);
      else snapshot[`file:${relative(fixture.checkout, path)}`] = sha(readFileSync(path));
    }
  };
  walk(fixture.checkout);
  return snapshot;
}

function sha(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function safeExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}
