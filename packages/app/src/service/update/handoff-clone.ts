import { isAncestor, packageVersionAt } from "./check.js";
import { fixtureEndpointRefusal } from "./fixture-checkout.js";
import type { GitRunner } from "./git.js";
import { expandedRemoteUrl } from "./handoff-tips.js";
import type { HandoffPins } from "./handoff-tips.js";
import { compareSemver, isExactSemver } from "./semver.js";
import { DEFAULT_TRUSTED_UPSTREAMS, matchTrustedRemote } from "./upstream.js";

/**
 * Create the managed clone's checkout in the directory the reservation claimed:
 * one object store, full history of main plus the installed release tag,
 * fetched from exactly the pinned endpoint within one 10-minute deadline,
 * with no shallow history, alternates, submodules or templates. The fetched
 * identities must equal the pins; a moved tip is refused, never built.
 */

export const HANDOFF_FETCH_TIMEOUT_MS = 10 * 60_000;
const LOCAL_TIMEOUT_MS = 30_000;
export const HANDOFF_MAIN_REF = "refs/mono-agent-update/handoff/main";
export const HANDOFF_RELEASE_REF = "refs/mono-agent-update/handoff/release";

export type HandoffStepCode =
  | "managed-clone-path-unsafe"
  | "upstream-untrusted"
  | "upstream-unreachable"
  | "npm-baseline-unproved"
  | "npm-downgrade"
  | "node-incompatible"
  | "target-unresolved"
  | "target-moved"
  | "checkout-unsupported-layout"
  | "tool-unavailable"
  | "pnpm-version-mismatch"
  | "disk-space-low"
  | "build-failed"
  | "candidate-unsupported";

export class HandoffStepError extends Error {
  constructor(readonly code: HandoffStepCode, message: string) {
    super(message);
    this.name = "HandoffStepError";
  }
}

const fail = (code: HandoffStepCode, message: string): never => { throw new HandoffStepError(code, message); };

export interface ClonedCheckout {
  /** The app version the pinned main declares (never lower than the installed release). */
  readonly targetVersion: string;
}

/**
 * `checkout` is the empty owner-only `repo` the reservation created. On
 * return it holds a clean checkout of exactly `pins.mainCommit` on local
 * `main`, with `origin` set to the pinned endpoint.
 */
export async function cloneInto(input: {
  readonly git: GitRunner;
  readonly checkout: string;
  readonly pins: HandoffPins;
  /** The owner policy's trusted set the endpoint was approved from (default: the built-in set). */
  readonly trustedUpstreams?: readonly string[];
  /** The runner's Node version (`process.versions.node`). */
  readonly nodeVersion: string;
  readonly fetchTimeoutMs?: number;
}): Promise<ClonedCheckout> {
  const { git, checkout, pins } = input;
  const endpoint = matchTrustedRemote(pins.endpoint, input.trustedUpstreams ?? DEFAULT_TRUSTED_UPSTREAMS);
  if (endpoint === undefined || endpoint.url !== pins.endpoint) fail("upstream-untrusted", "the pinned upstream is no longer trusted by the update policy");
  const outsideFixture = await fixtureEndpointRefusal(pins.endpoint, git);
  if (outsideFixture !== undefined) fail("upstream-untrusted", outsideFixture);
  const local = { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 64 * 1024 };
  const run = async (args: readonly string[], what: string, options = local): Promise<string> => {
    const result = await git(args, options);
    if (result.timedOut || result.code !== 0) fail("target-unresolved", `${what} failed${result.timedOut ? " (timed out)" : ` (exit ${String(result.code)})`}`);
    return result.stdout;
  };
  // No templates (no sample hooks), main as the initial branch, own .git directory.
  await run(["init", "--quiet", "--template=", "--initial-branch=main", "--end-of-options", checkout], "git init");
  await run(["remote", "add", "--end-of-options", "origin", endpoint!.url], "setting origin");
  // Exactly the approved URL is contacted: no configuration rewrites it.
  if (await expandedRemoteUrl(git, endpoint!.url, checkout) !== endpoint!.url) fail("upstream-untrusted", "git configuration rewrites the trusted upstream's URL");
  const tagRef = `refs/tags/v${pins.installedVersion}`;
  const fetched = await git([
    "fetch", "--quiet", "--no-tags", "--no-prune", "--no-prune-tags", "--refmap=", "--no-write-fetch-head",
    "--no-recurse-submodules", "--no-show-forced-updates", "--end-of-options", endpoint!.url,
    `+refs/heads/main:${HANDOFF_MAIN_REF}`, `+${tagRef}:${HANDOFF_RELEASE_REF}`,
  ], {
    cwd: checkout, timeoutMs: input.fetchTimeoutMs ?? HANDOFF_FETCH_TIMEOUT_MS, maxOutputBytes: 64 * 1024,
    transport: { kind: endpoint!.transport, disableCredentials: endpoint!.publicDefault },
  });
  if (fetched.timedOut) fail("upstream-unreachable", "fetching from the trusted upstream did not finish within 10 minutes");
  if (fetched.code !== 0) {
    fail(/couldn't find remote ref/iu.test(fetched.stderr) && fetched.stderr.includes(tagRef) ? "npm-baseline-unproved" : "upstream-unreachable",
      `fetching from the trusted upstream failed (exit ${String(fetched.code)})`);
  }
  const resolve = async (revision: string): Promise<string | undefined> => {
    const resolved = await git(["rev-parse", "--verify", "--quiet", "--end-of-options", revision], { ...local, maxOutputBytes: 1_024 });
    const value = resolved.stdout.trim();
    return resolved.code === 0 && /^[0-9a-f]{40,64}$/u.test(value) ? value : undefined;
  };
  // The fetched identities must be exactly the pins: a tip that moved since admission is never built.
  if (await resolve(HANDOFF_MAIN_REF) !== pins.mainCommit) {
    fail("target-moved", "trusted main moved since the move was confirmed; check again and confirm the new target");
  }
  if (await resolve(HANDOFF_RELEASE_REF) !== pins.tagObject || await resolve(`${HANDOFF_RELEASE_REF}^{commit}`) !== pins.tagCommit) {
    fail("npm-baseline-unproved", `the upstream ${tagRef.slice("refs/tags/".length)} tag changed since the move was confirmed`);
  }
  // The installed release must be that tag, on trusted main.
  if (await packageVersionAt(git, checkout, pins.tagCommit) !== pins.installedVersion) {
    fail("npm-baseline-unproved", `the upstream v${pins.installedVersion} tag does not declare the installed @mono-agent/app version`);
  }
  const onMain = await isAncestor(git, checkout, pins.tagCommit, pins.mainCommit);
  if (onMain !== true) fail("npm-baseline-unproved", `the installed release v${pins.installedVersion} could not be proven on trusted main`);
  const targetVersion = await packageVersionAt(git, checkout, pins.mainCommit);
  if (targetVersion === undefined) fail("target-unresolved", "trusted main declares no readable @mono-agent/app version");
  if (compareSemver(targetVersion!, pins.installedVersion) < 0) {
    fail("npm-downgrade", `trusted main declares @mono-agent/app ${targetVersion!}, lower than the installed ${pins.installedVersion}`);
  }
  const submodules = await git(["cat-file", "-e", "--end-of-options", `${pins.mainCommit}:.gitmodules`], { ...local, maxOutputBytes: 1_024 });
  if (submodules.code === 0) fail("checkout-unsupported-layout", "the target commit contains submodules (.gitmodules)");
  for (const manifest of ["package.json", "packages/app/package.json"]) {
    const range = await enginesNodeAt(git, checkout, pins.mainCommit, manifest);
    if (range === null) continue;
    const verdict = range === undefined ? "unreadable" : nodeSatisfies(input.nodeVersion, range);
    if (verdict === "unsupported") {
      fail("node-incompatible", `${manifest} engines.node (${range!}) is not the form the updater evaluates (>=MAJOR.MINOR.PATCH)`);
    }
    if (verdict !== "satisfied") {
      fail("node-incompatible", `the updater's Node ${input.nodeVersion} does not satisfy ${manifest} engines.node (${range ?? "unreadable"})`);
    }
  }
  await run(["checkout", "--quiet", "-B", "main", pins.mainCommit], "checking out the target");
  const status = await git(["status", "--porcelain=v1", "--untracked-files=all"], { ...local, timeoutMs: 120_000 });
  if (status.code !== 0 || status.stdout.trim().length > 0) fail("target-unresolved", "the new checkout is not clean");
  return { targetVersion: targetVersion! };
}

/** `engines.node` of a manifest at a commit: null when the manifest declares none, undefined when unreadable. */
async function enginesNodeAt(git: GitRunner, cwd: string, commit: string, manifest: string): Promise<string | null | undefined> {
  const shown = await git(["show", "--no-color", "--end-of-options", `${commit}:${manifest}`], { cwd, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 256 * 1024 });
  if (shown.code !== 0 || shown.truncated) return undefined;
  try {
    const parsed = JSON.parse(shown.stdout) as { engines?: { node?: unknown } };
    const node = parsed.engines?.node;
    return node === undefined ? null : typeof node === "string" ? node : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The one `engines.node` form this project declares (root and app
 * package.json): a full-version lower bound, `>=MAJOR.MINOR.PATCH`. It is
 * evaluated exactly; every other form is `unsupported` and refused as
 * `node-incompatible`, never approximated (`semver` is not a runtime
 * dependency of the app).
 */
export function nodeSatisfies(version: string, range: string): "satisfied" | "unsatisfied" | "unsupported" {
  const bound = /^>=\s*(\d+\.\d+\.\d+)$/u.exec(range.trim())?.[1];
  if (bound === undefined || !isExactSemver(bound)) return "unsupported";
  const current = version.replace(/^v/u, "");
  if (!isExactSemver(current)) return "unsatisfied";
  return compareSemver(current, bound) >= 0 ? "satisfied" : "unsatisfied";
}
