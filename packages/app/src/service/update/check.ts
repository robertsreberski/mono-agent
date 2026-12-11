import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";

import { changelogHighlights, releasesNewerThan } from "./changelog-highlights.js";
import { extractChangelogSection } from "./changelog-section.js";
import { scrubCredentials } from "./diagnostic-scrub.js";
import type { GitRunner, GitRunResult } from "./git.js";
import type { DetectedInstall } from "./install.js";
import { installSummary, isSourceCheckoutKind } from "./install.js";
import type { UpdateMetadataFetcher } from "./metadata.js";
import { resolveHandoffTips } from "./handoff-tips.js";
import { availabilityMessage, changesUnavailableMessage } from "./public-messages.js";
import { compareSemver, isExactSemver } from "./semver.js";
import type {
  BuildAttestation,
  UpdateAvailability,
  UpdateChanges,
  UpdateChannel,
  UpdateCheckErrorCode,
  UpdateCheckResult,
  UpdateCommit,
  UpdateHighlights,
  UpdateRelation,
  UpdateTarget,
  UpdateUnavailableReason,
} from "./types.js";
import { sanitizeUntrustedText } from "./untrusted-text.js";
import { APP_PACKAGE_NAME, describeRemote, githubRepositoryOf, matchTrustedRemote } from "./upstream.js";
import type { ApprovedEndpoint } from "./upstream.js";

/**
 * The read-only target resolution behind the update check (`mono-agent update status`).
 *
 * Git writes are confined to private refs under `refs/mono-agent-update/` and
 * the objects they need. Fetches target the approved trusted-set endpoint
 * (never the raw origin string, never the remote name, so no remote-tracking
 * ref is opportunistically updated), never follow tags and never write
 * FETCH_HEAD; HEAD, branches, tags, the index and the worktree are untouched.
 * Ancestry runs without replace refs, grafts or lazy fetches. Incomplete
 * history for the commits being compared is reported as unknown.
 */

export const UPDATE_PRIVATE_REF_PREFIX = "refs/mono-agent-update/";
const MAIN_REF = `${UPDATE_PRIVATE_REF_PREFIX}main`;
const STABLE_REF = `${UPDATE_PRIVATE_REF_PREFIX}stable`;
const FETCH_TIMEOUT_MS = 120_000;
const LOCAL_TIMEOUT_MS = 15_000;
const MAX_SHALLOW_BOUNDARIES = 1_024;
const MAX_SHALLOW_BYTES = MAX_SHALLOW_BOUNDARIES * (64 + 1);
const MAX_HISTORY_ROOT_BYTES = 64 * 1024;
const MAX_LISTED_COMMITS = 50;
const MAX_SUBJECT_BYTES = 200;
const MAX_COMMIT_LISTING_BYTES = 16 * 1024;
const MAX_NOTES_BYTES = 32 * 1024;
const MAX_CHANGELOG_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_ERROR_DETAIL_BYTES = 300;

/** `detail` is CLI-only diagnostics; `.status` shows the fixed text for `code`. */
export class UpdateCheckFailure extends Error {
  constructor(readonly code: UpdateCheckErrorCode, readonly detail: string) {
    super(detail);
    this.name = "UpdateCheckFailure";
  }
}

export type UpstreamResolution =
  | { readonly kind: "approved"; readonly endpoint: ApprovedEndpoint }
  | { readonly kind: "refused"; readonly detail: string };

/**
 * Local-only: match the checkout's origin against the trusted set, then
 * prove the checkout's config does not rewrite the approved endpoint
 * (`url.*.insteadOf`); `ls-remote --get-url` expands without connecting.
 */
export async function resolveApprovedUpstream(
  git: GitRunner,
  root: string,
  trusted: readonly string[],
): Promise<UpstreamResolution> {
  // The raw configured value (exactly one), before any insteadOf expansion.
  const remote = await git(["config", "--get-all", "remote.origin.url"], { cwd: root, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 4_096 });
  const values = remote.code === 0 ? remote.stdout.replace(/\n$/u, "").split("\n") : [];
  if (values.length !== 1 || values[0]!.length === 0) {
    return { kind: "refused", detail: values.length > 1 ? "The checkout's origin has several URLs." : "The checkout has no origin remote." };
  }
  const origin = values[0]!;
  const endpoint = matchTrustedRemote(origin, trusted);
  if (endpoint === undefined) {
    return { kind: "refused", detail: `The checkout's origin (${describeRemote(origin)}) is not a trusted mono-agent upstream.` };
  }
  const expanded = await git(["ls-remote", "--get-url", "--end-of-options", endpoint.url], {
    cwd: root, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 4_096,
  });
  if (expanded.code !== 0 || expanded.stdout.replace(/\n$/u, "") !== endpoint.url) {
    return { kind: "refused", detail: "The checkout's git config rewrites the approved upstream (url.*.insteadOf)." };
  }
  return { kind: "approved", endpoint };
}

export interface UpdateCheckContext {
  readonly install: DetectedInstall;
  readonly channel: UpdateChannel;
  readonly trustedUpstreams: readonly string[];
  readonly registry: string;
  readonly git: GitRunner | undefined;
  readonly metadata: UpdateMetadataFetcher;
  /** Precomputed origin resolution, so the cached trust key matches what was fetched. */
  readonly upstream?: UpstreamResolution;
}

export async function computeUpdateCheck(context: UpdateCheckContext): Promise<UpdateCheckResult> {
  const { install } = context;
  if (isSourceCheckoutKind(install.kind)) return await checkCheckout(context, install.checkoutRoot!);
  if (install.kind === "npm-install") return await checkNpmInstall(context);
  throw new UpdateCheckFailure("unsupported_install", `This install cannot be checked: ${install.unsupportedReason ?? "unsupported layout"}.`);
}

async function checkCheckout(context: UpdateCheckContext, root: string): Promise<UpdateCheckResult> {
  const git = context.git;
  if (git === undefined) throw new UpdateCheckFailure("git_unavailable", "No trusted git executable was found.");
  const upstream = context.upstream ?? await resolveApprovedUpstream(git, root, context.trustedUpstreams);
  if (upstream.kind === "refused") throw new UpdateCheckFailure("upstream_untrusted", `${upstream.detail} Nothing was fetched.`);
  const endpoint = upstream.endpoint;
  await fetchPrivateRef(git, root, endpoint, "refs/heads/main", MAIN_REF, "origin/main");
  const mainCommit = await resolveCommit(git, root, MAIN_REF, "origin/main");
  const built = context.install.build;

  if (context.channel === "nightly") {
    const comparison: Comparison = await hasIncompleteHistory(git, root, built, [mainCommit])
      ? { relation: "unknown", unknown: "history_incomplete" }
      : await commitRelation(git, root, built, mainCommit);
    const availability = availabilityFor(comparison, "main");
    const changes = comparison.relation === "behind" && built.state === "attested"
      ? await commitListing(git, root, built.commit, mainCommit)
      : comparison.relation === "equal" ? { kind: "none" } as const : unavailableChanges(availability);
    let offer: OfferDetail = {};
    if (availability.state === "available" && built.state === "attested") {
      // The attested build's own version (never the working tree's: a pulled but unbuilt checkout declares the newer one).
      const baseline = async () => await packageVersionAt(git, root, built.commit);
      offer = await offerDetail(git, root, built.commit, await readChangelogAt(git, root, mainCommit), baseline);
    }
    return { ...result(context, { channel: "nightly", ref: "main", commit: mainCommit }, comparison.relation, availability, changes),
      ...(offer.behind === undefined ? {} : { behind: offer.behind }), ...(offer.highlights === undefined ? {} : { highlights: offer.highlights }) };
  }

  const version = await latestStableVersion(context);
  const tag = `v${version}`;
  await fetchPrivateRef(git, root, endpoint, `refs/tags/${tag}`, STABLE_REF, tag);
  const tagCommit = await resolveCommit(git, root, STABLE_REF, tag);
  if (await hasIncompleteHistory(git, root, built, [mainCommit, tagCommit])) {
    throw new UpdateCheckFailure("target_unresolved", `The checkout's history is shallow, so ${tag} cannot be verified on main.`);
  }
  const onMain = await isAncestor(git, root, tagCommit, mainCommit);
  if (onMain !== true) {
    throw new UpdateCheckFailure(
      onMain === false ? "stable_tag_not_on_main" : "target_unresolved",
      onMain === false
        ? `The upstream tag ${tag} is not on the trusted main history; refusing to offer it.`
        : `Could not prove that ${tag} is on the trusted main history.`,
    );
  }
  // The tag must carry the published version (npm `latest` alone does not
  // prove what the tag builds).
  const tagVersion = await packageVersionAt(git, root, STABLE_REF);
  if (tagVersion !== version) {
    throw new UpdateCheckFailure("stable_tag_mismatch", `The upstream tag ${tag} does not declare @mono-agent/app ${version}.`);
  }
  let comparison = await commitRelation(git, root, built, tagCommit);
  let builtVersion: string | undefined;
  if (comparison.relation === "behind" && built.state === "attested") {
    // Never offer a lower release version, even if the tag commit descends.
    builtVersion = await packageVersionAt(git, root, built.commit);
    if (builtVersion === undefined) comparison = { relation: "unknown", unknown: "history_incomplete" };
    else if (compareSemver(version, builtVersion) < 0) comparison = { relation: "behind", downgrade: true };
  }
  const availability = availabilityFor(comparison, tag);
  const available = availability.state === "available";
  const targetChangelog = available ? await readChangelogAt(git, root, STABLE_REF) : undefined;
  const changes = available
    ? changelogNotes(targetChangelog, version, tag)
    : comparison.relation === "equal" ? { kind: "none" } as const : unavailableChanges(availability);
  const commits = available && built.state === "attested" ? await commitsBehind(git, root, built.commit, tagCommit) : undefined;
  const offer = available && built.state === "attested"
    ? await offerDetail(git, root, built.commit, targetChangelog, async () => builtVersion)
    : {};
  const behind = { ...(commits === undefined ? {} : { commits }), ...offer.behind };
  return {
    ...result(context, { channel: "stable", ref: tag, commit: tagCommit, version }, comparison.relation, availability, changes),
    ...(Object.keys(behind).length === 0 ? {} : { behind }),
    ...(offer.highlights === undefined ? {} : { highlights: offer.highlights }),
  };
}

/** The repository's CHANGELOG.md at a revision; undefined when it is absent, too large or unreadable. */
async function readChangelogAt(git: GitRunner, root: string, revision: string): Promise<string | undefined> {
  const shown = await git(["show", "--no-color", "--end-of-options", `${revision}:CHANGELOG.md`], {
    cwd: root, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: MAX_CHANGELOG_BYTES,
  });
  return shown.code !== 0 || shown.truncated ? undefined : shown.stdout;
}

interface OfferDetail {
  readonly behind?: { readonly releases: number };
  readonly highlights?: UpdateHighlights;
}

/**
 * What an available target brings over the attested build: the entries the
 * target's CHANGELOG has and the build's does not, and how many releases the
 * target's CHANGELOG lists newer than the build's own version. `baseline` is
 * that version, read at the built commit (never the working tree); without
 * it the release count is not said, and highlights need the build's CHANGELOG.
 */
async function offerDetail(
  git: GitRunner, root: string, builtCommit: string, target: string | undefined, baseline: () => Promise<string | undefined>,
): Promise<OfferDetail> {
  if (target === undefined) return {};
  const installed = await readChangelogAt(git, root, builtCommit);
  const version = await baseline();
  const releases = version === undefined ? undefined : releasesNewerThan(target, version);
  const highlights = installed !== undefined ? changelogHighlights({ target, installed })
    : version === undefined ? undefined : changelogHighlights({ target, installedVersion: version });
  return { ...(releases === undefined ? {} : { behind: { releases } }), ...(highlights === undefined ? {} : { highlights }) };
}

async function commitsBehind(git: GitRunner, root: string, from: string, to: string): Promise<number | undefined> {
  const counted = await git(["rev-list", "--count", `${from}..${to}`], { cwd: root, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 64 });
  const total = Number(counted.stdout.trim());
  return counted.code === 0 && Number.isSafeInteger(total) && total >= 0 ? total : undefined;
}

/**
 * npm hosts: the registry's `latest` is that install's source of truth (npm
 * is what installed it), so no git corroboration is required; the exact
 * SemVer comparison still never offers a downgrade.
 */
async function checkNpmInstall(context: UpdateCheckContext): Promise<UpdateCheckResult> {
  if (context.channel === "nightly") return await checkNpmNightly(context);
  const installed = context.install.packageVersion;
  if (installed === null) {
    throw new UpdateCheckFailure("unsupported_install", "The installed @mono-agent/app version is unreadable.");
  }
  const version = await latestStableVersion(context);
  const tag = `v${version}`;
  const order = compareSemver(installed, version);
  const relation: UpdateRelation = order === 0 ? "equal" : order < 0 ? "behind" : "ahead";
  const availability = availabilityFor({ relation }, tag);
  let changes: UpdateChanges;
  if (availability.state === "available") changes = await githubNotes(context, version, tag);
  else changes = relation === "equal" ? { kind: "none" } : unavailableChanges(availability);
  return result(context, { channel: "stable", ref: tag, version }, relation, availability, changes);
}

/**
 * npm host, nightly: trusted `main` (and the installed release's tag) by
 * `ls-remote` only. The result is a candidate for the move to the managed
 * clone, never a proven upgrade: no history exists to compare until the
 * move fetches it.
 */
async function checkNpmNightly(context: UpdateCheckContext): Promise<UpdateCheckResult> {
  if (context.git === undefined) throw new UpdateCheckFailure("git_unavailable", "No trusted git executable was found.");
  const pins = await resolveHandoffTips({
    git: context.git, trustedUpstreams: context.trustedUpstreams, installedVersion: context.install.packageVersion,
  });
  if ("code" in pins) {
    throw new UpdateCheckFailure(
      pins.code === "upstream-untrusted" ? "upstream_untrusted" : pins.code === "npm-baseline-unproved" ? "npm_baseline_unproved" : "fetch_failed",
      `${pins.detail}.`,
    );
  }
  const availability = notOffered("unknown", "handoff_candidate", "main");
  return { ...result(context, { channel: "nightly", ref: "main", commit: pins.mainCommit }, "unknown", availability, unavailableChanges(availability)), handoff: pins };
}

function result(
  context: UpdateCheckContext,
  target: UpdateTarget | null,
  relation: UpdateRelation,
  availability: UpdateAvailability,
  changes: UpdateChanges,
): UpdateCheckResult {
  return {
    channel: context.channel,
    install: installSummary(context.install),
    target,
    relation,
    availability,
    changes,
    targetBuilt: relation === "equal",
  };
}

async function latestStableVersion(context: UpdateCheckContext): Promise<string> {
  let value: unknown;
  try {
    value = await context.metadata.latestVersion({ registry: context.registry, packageName: APP_PACKAGE_NAME });
  } catch (error) {
    throw new UpdateCheckFailure("registry_failed", `The npm registry could not be read: ${errorDetail(error)}.`);
  }
  if (!isExactSemver(value)) {
    throw new UpdateCheckFailure("registry_invalid", "The npm registry returned no valid `latest` version for @mono-agent/app.");
  }
  return value;
}

interface Comparison {
  readonly relation: UpdateRelation;
  readonly unknown?: "build_commit_unknown" | "history_incomplete";
  /** Commit-wise behind, but the target release version is lower. */
  readonly downgrade?: boolean;
}

function notOffered(
  state: "not-available" | "unknown",
  reason: UpdateUnavailableReason,
  ref: string | null,
): UpdateAvailability {
  return { state, reason, message: availabilityMessage(reason, ref) };
}

function availabilityFor(comparison: Comparison, ref: string): UpdateAvailability {
  const stable = ref !== "main";
  switch (comparison.relation) {
    case "equal":
      return { state: "up-to-date" };
    case "behind":
      return comparison.downgrade === true ? notOffered("not-available", "stable_behind_installed", ref) : { state: "available" };
    case "ahead":
      return notOffered("not-available", stable ? "stable_behind_installed" : "installed_ahead", ref);
    case "diverged":
      return notOffered("not-available", "diverged", ref);
    case "dirty":
      return notOffered("unknown", "dirty_build", ref);
    case "unattested":
      return notOffered("unknown", "unattested_build", ref);
    case "unknown":
      return notOffered("unknown", comparison.unknown ?? "build_commit_unknown", ref);
  }
}

function unavailableChanges(availability: UpdateAvailability): UpdateChanges {
  return {
    kind: "unavailable",
    code: "not_offered",
    reason: availability.state === "not-available" || availability.state === "unknown"
      ? availability.message
      : "Changes are unavailable.",
  };
}

async function commitRelation(git: GitRunner, root: string, built: BuildAttestation, target: string): Promise<Comparison> {
  if (built.state !== "attested") return { relation: "unattested" };
  if (built.sourceState === "dirty") return { relation: "dirty" };
  const present = await git(["cat-file", "-e", `${built.commit}^{commit}`], { cwd: root, timeoutMs: LOCAL_TIMEOUT_MS });
  if (present.code !== 0) return { relation: "unknown", unknown: "build_commit_unknown" };
  if (built.commit === target) return { relation: "equal" };
  const forward = await isAncestor(git, root, built.commit, target);
  if (forward === true) return { relation: "behind" };
  const backward = await isAncestor(git, root, target, built.commit);
  if (backward === true) return { relation: "ahead" };
  // Only two definitive "no" answers on complete history mean diverged.
  return forward === false && backward === false
    ? { relation: "diverged" }
    : { relation: "unknown", unknown: "history_incomplete" };
}

/** True unless every shallow boundary is provably unreachable from the given tips (and a clean attested build commit). */
export async function hasIncompleteHistory(
  git: GitRunner,
  root: string,
  built: BuildAttestation,
  [mainCommit, ...otherTips]: readonly [string, ...string[]],
): Promise<boolean> {
  const local = { cwd: root, timeoutMs: LOCAL_TIMEOUT_MS };
  try {
    // Ask Git where the shallow file lives, including in the common dir of a linked worktree.
    const path = await git(["rev-parse", "--git-path", "shallow"], { ...local, maxOutputBytes: 8_192 });
    if (historyReadFailed(path) || path.code !== 0 || !path.stdout.endsWith("\n") || path.stdout.length <= 1) return true;
    const shallowPath = resolve(root, path.stdout.slice(0, -1));
    const shallow = await readShallowFile(shallowPath);
    if (shallow === "") return false;
    const boundaries = parseCommitIds(shallow, mainCommit.length);
    if (boundaries === undefined || boundaries.length > MAX_SHALLOW_BOUNDARIES) return true;

    // The runner disables grafts via /dev/null, which still triggers this advice.
    const quietGraftAdvice = ["-c", "advice.graftFileDeprecated=false"];
    const tips = [mainCommit, ...otherTips];
    if (built.state === "attested" && built.sourceState === "clean") {
      const present = await git([...quietGraftAdvice, "rev-parse", "--verify", "--quiet", "--end-of-options", `${built.commit}^{commit}`], {
        ...local, maxOutputBytes: 1_024,
      });
      if (historyReadFailed(present)) return true;
      if (present.code === 0) {
        const commits = parseCommitIds(present.stdout, mainCommit.length);
        if (commits === undefined || commits.length !== 1) return true;
        tips.push(commits[0]!);
      } else if (present.code !== 1 || present.stdout !== "") return true;
      // A missing commit isn't a tip. commitRelation still reports build_commit_unknown.
    }

    // Git makes each shallow boundary parentless. Any reachable boundary is
    // therefore a root in Git's view of these tips; unrelated roots don't matter.
    const walked = await git([...quietGraftAdvice, "rev-list", "--max-parents=0", ...tips, "--"], {
      ...local, maxOutputBytes: MAX_HISTORY_ROOT_BYTES,
    });
    if (historyReadFailed(walked) || walked.code !== 0) return true;
    const roots = parseCommitIds(walked.stdout, mainCommit.length);
    if (roots === undefined) return true;
    const boundarySet = new Set(boundaries);
    if (roots.some((commit) => boundarySet.has(commit))) return true;
    // Don't trust a no-match if another Git process changed the boundary list.
    return shallow !== await readShallowFile(shallowPath);
  } catch {
    return true;
  }
}

function historyReadFailed(result: GitRunResult): boolean {
  return result.timedOut || result.truncated || result.stderr !== "";
}

function parseCommitIds(text: string, width: number): string[] | undefined {
  const commits = text.replace(/\n$/u, "").split("\n");
  return commits.every((id) => id.length === width && !/[^0-9a-f]/u.test(id)) ? commits : undefined;
}

async function readShallowFile(path: string): Promise<string> {
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (handle === undefined) return "";
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > MAX_SHALLOW_BYTES) throw new Error("Invalid shallow file.");
    const buffer = Buffer.alloc(stats.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== stats.size) throw new Error("Shallow file changed during the read.");
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    await handle.close();
  }
}

export async function isAncestor(git: GitRunner, root: string, ancestor: string, descendant: string): Promise<boolean | undefined> {
  const outcome = await git(["merge-base", "--is-ancestor", ancestor, descendant], { cwd: root, timeoutMs: LOCAL_TIMEOUT_MS });
  if (outcome.timedOut) return undefined;
  return outcome.code === 0 ? true : outcome.code === 1 ? false : undefined;
}

export async function packageVersionAt(git: GitRunner, root: string, revision: string): Promise<string | undefined> {
  const shown = await git(["show", "--no-color", "--end-of-options", `${revision}:packages/app/package.json`], {
    cwd: root, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: MAX_MANIFEST_BYTES,
  });
  if (shown.code !== 0 || shown.truncated) return undefined;
  try {
    const manifest = JSON.parse(shown.stdout) as { readonly name?: unknown; readonly version?: unknown };
    return manifest.name === APP_PACKAGE_NAME && isExactSemver(manifest.version) ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

export async function fetchPrivateRef(
  git: GitRunner,
  root: string,
  endpoint: ApprovedEndpoint,
  source: string,
  destination: string,
  display: string,
): Promise<void> {
  const fetched = await git([
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-prune",
    "--no-prune-tags",
    // Empty refmap: configured remote.*.fetch mappings never redirect the update.
    "--refmap=",
    "--no-write-fetch-head",
    "--no-recurse-submodules",
    "--no-show-forced-updates",
    "--end-of-options",
    endpoint.url,
    `+${source}:${destination}`,
  ], {
    cwd: root,
    timeoutMs: FETCH_TIMEOUT_MS,
    maxOutputBytes: 64 * 1024,
    transport: { kind: endpoint.transport, disableCredentials: endpoint.publicDefault },
  });
  if (fetched.code === 0) return;
  if (source.startsWith("refs/tags/") && /couldn't find remote ref/iu.test(fetched.stderr)) {
    throw new UpdateCheckFailure("stable_tag_missing", `The upstream has no ${display} tag for the npm \`latest\` release.`);
  }
  throw new UpdateCheckFailure("fetch_failed", `Fetching ${display} from the trusted upstream failed: ${gitDetail(fetched)}.`);
}

export async function resolveCommit(git: GitRunner, root: string, ref: string, display: string): Promise<string> {
  const resolved = await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], {
    cwd: root, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 1_024,
  });
  const commit = resolved.stdout.trim();
  if (resolved.code !== 0 || !/^[0-9a-f]{40,64}$/u.test(commit)) {
    throw new UpdateCheckFailure("target_unresolved", `The fetched ${display} did not resolve to a commit.`);
  }
  return commit;
}

async function commitListing(git: GitRunner, root: string, from: string, to: string): Promise<UpdateChanges> {
  const range = `${from}..${to}`;
  const unreadable: UpdateChanges = { kind: "unavailable", code: "range_unreadable", reason: changesUnavailableMessage("range_unreadable", null) };
  const counted = await git(["rev-list", "--count", range], { cwd: root, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 64 });
  const total = Number(counted.stdout.trim());
  if (counted.code !== 0 || !Number.isSafeInteger(total) || total < 0) return unreadable;
  const listed = await git([
    "log", "-z", "--no-decorate", "--no-color", `--max-count=${String(MAX_LISTED_COMMITS)}`, "--format=%H%x1f%s", range,
  ], { cwd: root, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 512 * 1024 });
  if (listed.code !== 0 && !listed.truncated) return unreadable;
  const commits: UpdateCommit[] = [];
  let bytes = 0;
  let truncated = listed.truncated || total > MAX_LISTED_COMMITS;
  for (const record of listed.stdout.split("\0")) {
    const separator = record.indexOf("\u001f");
    const commit = separator < 0 ? "" : record.slice(0, separator).replace(/^\n/u, "");
    if (!/^[0-9a-f]{40,64}$/u.test(commit)) continue;
    const subject = sanitizeUntrustedText(record.slice(separator + 1), { maxBytes: MAX_SUBJECT_BYTES, multiline: false });
    const size = commit.length + Buffer.byteLength(subject.text, "utf8");
    if (bytes + size > MAX_COMMIT_LISTING_BYTES) {
      truncated = true;
      break;
    }
    bytes += size;
    commits.push({ commit, subject: subject.text });
  }
  if (commits.length < total) truncated = true;
  return { kind: "commits", from, to, total, commits, truncated };
}

function changelogNotes(changelog: string | undefined, version: string, tag: string): UpdateChanges {
  if (changelog === undefined) {
    return { kind: "unavailable", code: "notes_unreadable", reason: changesUnavailableMessage("notes_unreadable", tag) };
  }
  const section = extractChangelogSection(changelog, version);
  if (section === undefined || section.trim().length === 0) {
    return { kind: "unavailable", code: "notes_section_missing", reason: changesUnavailableMessage("notes_section_missing", tag) };
  }
  const notes = sanitizeUntrustedText(section, { maxBytes: MAX_NOTES_BYTES, multiline: true });
  return { kind: "release-notes", version, source: "changelog-at-tag", text: notes.text, truncated: notes.truncated };
}

async function githubNotes(context: UpdateCheckContext, version: string, tag: string): Promise<UpdateChanges> {
  const repository = githubRepositoryOf(context.trustedUpstreams);
  if (repository === undefined) {
    return { kind: "unavailable", code: "notes_source_missing", reason: changesUnavailableMessage("notes_source_missing", tag) };
  }
  let body: string | undefined;
  try {
    body = await context.metadata.releaseNotes({ repository, tag });
  } catch {
    return { kind: "unavailable", code: "notes_unreachable", reason: changesUnavailableMessage("notes_unreachable", tag) };
  }
  const notes = body === undefined ? undefined : sanitizeUntrustedText(body, { maxBytes: MAX_NOTES_BYTES, multiline: true });
  if (notes === undefined || notes.text.length === 0) {
    return { kind: "unavailable", code: "notes_absent", reason: changesUnavailableMessage("notes_absent", tag) };
  }
  return { kind: "release-notes", version, source: "github-release", text: notes.text, truncated: notes.truncated };
}

function gitDetail(outcome: GitRunResult): string {
  if (outcome.timedOut) return "the request timed out";
  const line = outcome.stderr.split("\n").map((entry) => entry.trim()).find((entry) => entry.length > 0);
  return line === undefined ? `git exited with status ${String(outcome.code)}` : boundedDetail(line);
}

function errorDetail(error: unknown): string {
  return boundedDetail(error instanceof Error ? error.message : String(error));
}

function boundedDetail(text: string): string {
  // Git and registry errors can name a credential-bearing URL: never cached or shown.
  // scrubCredentials normalizes escapes and controls first; the sanitizer then
  // collapses whitespace, trims and bounds the scrubbed text.
  const detail = sanitizeUntrustedText(scrubCredentials(text), { maxBytes: MAX_ERROR_DETAIL_BYTES, multiline: false }).text.replace(/\.$/u, "");
  return detail.length === 0 ? "unknown error" : detail;
}
