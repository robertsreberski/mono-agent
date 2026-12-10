import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";

import { activeFixtureAccountScope } from "../../host/fixture-account-home.js";
import type { GitRunner } from "./git.js";

const TIMEOUT_MS = 15_000;

/**
 * Under the internal fixture account home (the real-launchd harness), update
 * enrolment and apply act only on a checkout that belongs to the fixture: the
 * checkout directory, its git directory and its common git directory (objects
 * and refs of a linked worktree) must all lie canonically inside the fixture.
 * Checked before any fetch or build, and again by the runner's re-proofs. A
 * reason when they do not (or cannot be proven); undefined in production.
 */
export async function fixtureCheckoutRefusal(git: GitRunner | undefined, checkout: string): Promise<string | undefined> {
  const scope = activeFixtureAccountScope();
  if (scope === undefined) return undefined;
  const refusal = (what: string): string =>
    `Under the internal fixture account home, ${what} must be inside the fixture directory; nothing outside it is updated.`;
  const inside = async (path: string): Promise<boolean> => {
    try {
      const canonical = await realpath(path);
      return canonical !== scope.home && canonical.startsWith(`${scope.home}${sep}`);
    } catch {
      return false;
    }
  };
  if (!await inside(checkout)) return refusal("the checkout");
  if (git === undefined) return refusal("the checkout's git directory (no trusted git to resolve it)");
  for (const [flag, what] of [["--absolute-git-dir", "the checkout's git directory"], ["--git-common-dir", "the checkout's common git directory"]] as const) {
    const resolved = await git(["rev-parse", flag], { cwd: checkout, timeoutMs: TIMEOUT_MS, maxOutputBytes: 4_096 });
    const dir = resolved.code === 0 ? resolved.stdout.trim() : "";
    // --git-common-dir may be relative to the checkout.
    const absolute = dir.length === 0 ? "" : isAbsolute(dir) ? dir : `${checkout}${sep}${dir}`;
    if (absolute.length === 0 || !await inside(absolute)) return refusal(what);
  }
  return undefined;
}

/**
 * Under the fixture account home, a move to the managed clone (and an npm
 * host's nightly check) may only ask and fetch a fixture-local upstream: a
 * plain absolute path (or `file://` URL) canonically inside the fixture
 * with no symlinked component, whose resolved git directory, common git
 * directory and object store are inside it too, with no alternates
 * outside. Undefined in production and for a fixture-local endpoint.
 */
export async function fixtureEndpointRefusal(endpoint: string, git: GitRunner | undefined): Promise<string | undefined> {
  const scope = activeFixtureAccountScope();
  if (scope === undefined) return undefined;
  const refusal = "Under the internal fixture account home, the update source must be a local repository inside the fixture directory.";
  const inside = async (candidate: string): Promise<boolean> => {
    try {
      const canonical = await realpath(candidate);
      return canonical !== scope.home && canonical.startsWith(`${scope.home}${sep}`);
    } catch {
      return false;
    }
  };
  const path = endpoint.startsWith("file://") ? endpoint.slice("file://".length) : endpoint;
  if (!isAbsolute(path)) return refusal;
  try {
    if (await realpath(path) !== path || !await inside(path)) return refusal;
  } catch {
    return refusal;
  }
  if (git === undefined) return refusal;
  let common = "";
  for (const flag of ["--absolute-git-dir", "--git-common-dir"] as const) {
    const resolved = await git(["rev-parse", flag], { cwd: path, timeoutMs: TIMEOUT_MS, maxOutputBytes: 4_096 });
    const dir = resolved.code === 0 ? resolved.stdout.trim() : "";
    const absolute = dir.length === 0 ? "" : isAbsolute(dir) ? dir : `${path}${sep}${dir}`;
    if (absolute.length === 0 || !await inside(absolute)) return refusal;
    common = absolute;
  }
  // The object store, and every alternate it borrows from, must be the fixture's too.
  if (!await inside(join(common, "objects"))) return refusal;
  let alternates: string;
  try {
    alternates = await readFile(join(common, "objects", "info", "alternates"), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : refusal;
  }
  for (const line of alternates.split("\n").map((entry) => entry.trim()).filter((entry) => entry.length > 0 && !entry.startsWith("#"))) {
    if (!await inside(isAbsolute(line) ? line : join(common, "objects", line))) return refusal;
  }
  return undefined;
}
