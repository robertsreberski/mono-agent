import { extractChangelogSection } from "./changelog-section.js";
import type { GitRunner, GitRunResult } from "./git.js";
import type { DetectedInstall } from "./install.js";
import { installSummary } from "./install.js";
import type { UpdateMetadataFetcher } from "./metadata.js";
import { compareSemver, isExactSemver } from "./semver.js";
import type {
  BuildAttestation,
  UpdateAvailability,
  UpdateChanges,
  UpdateChannel,
  UpdateCheckErrorCode,
  UpdateCheckResult,
  UpdateCommit,
  UpdateRelation,
  UpdateTarget,
} from "./types.js";
import { sanitizeUntrustedText } from "./untrusted-text.js";
import { APP_PACKAGE_NAME, describeRemote, githubRepositoryOf, isTrustedRemote } from "./upstream.js";

/**
 * The read-only target resolution behind `mono-agent update check`.
 *
 * Git writes are confined to private refs under `refs/mono-agent-update/` and
 * the objects they need. Fetches name the verified origin URL rather than the
 * remote (so no remote-tracking ref is opportunistically updated), never
 * follow tags and never write FETCH_HEAD; HEAD, branches, tags, the index and
 * the worktree are untouched.
 */

export const UPDATE_PRIVATE_REF_PREFIX = "refs/mono-agent-update/";
const MAIN_REF = `${UPDATE_PRIVATE_REF_PREFIX}main`;
const STABLE_REF = `${UPDATE_PRIVATE_REF_PREFIX}stable`;
const FETCH_TIMEOUT_MS = 120_000;
const LOCAL_TIMEOUT_MS = 15_000;
const MAX_LISTED_COMMITS = 50;
const MAX_SUBJECT_BYTES = 200;
const MAX_COMMIT_LISTING_BYTES = 16 * 1024;
const MAX_NOTES_BYTES = 32 * 1024;
const MAX_CHANGELOG_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_DETAIL_BYTES = 300;

export class UpdateCheckFailure extends Error {
  constructor(readonly code: UpdateCheckErrorCode, message: string) {
    super(message);
    this.name = "UpdateCheckFailure";
  }
}

export interface UpdateCheckContext {
  readonly install: DetectedInstall;
  readonly channel: UpdateChannel;
  readonly trustedUpstreams: readonly string[];
  readonly registry: string;
  readonly git: GitRunner | undefined;
  readonly metadata: UpdateMetadataFetcher;
}

export async function computeUpdateCheck(context: UpdateCheckContext): Promise<UpdateCheckResult> {
  const { install } = context;
  if (install.kind === "existing-checkout") return await checkCheckout(context, install.checkoutRoot!);
  if (install.kind === "npm-install") return await checkNpmInstall(context);
  throw new UpdateCheckFailure("unsupported_install", `This install cannot be checked: ${install.unsupportedReason ?? "unsupported layout"}.`);
}

async function checkCheckout(context: UpdateCheckContext, root: string): Promise<UpdateCheckResult> {
  const git = context.git;
  if (git === undefined) throw new UpdateCheckFailure("git_unavailable", "No trusted git executable was found.");
  const remote = await git(["remote", "get-url", "origin"], { cwd: root, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 4_096 });
  const originUrl = remote.code === 0 ? remote.stdout.trim() : "";
  if (originUrl.length === 0) {
    throw new UpdateCheckFailure("upstream_untrusted", "The checkout has no origin remote; refusing to check an unknown upstream.");
  }
  if (!isTrustedRemote(originUrl, context.trustedUpstreams)) {
    throw new UpdateCheckFailure(
      "upstream_untrusted",
      `The checkout's origin (${describeRemote(originUrl)}) is not a trusted mono-agent upstream; refusing to fetch.`,
    );
  }
  await fetchPrivateRef(git, root, originUrl, "refs/heads/main", MAIN_REF, "origin/main");
  const mainCommit = await resolveCommit(git, root, MAIN_REF, "origin/main");
  const built = context.install.build;

  if (context.channel === "nightly") {
    const relation = await commitRelation(git, root, built, mainCommit);
    const availability = availabilityFor(relation, "nightly", "origin/main");
    const changes = relation === "behind" && built.state === "attested"
      ? await commitListing(git, root, built.commit, mainCommit)
      : relation === "equal" ? { kind: "none" } as const : unavailableChanges(availability);
    return result(context, { channel: "nightly", ref: "main", commit: mainCommit }, relation, availability, changes);
  }

  const version = await latestStableVersion(context);
  const tag = `v${version}`;
  await fetchPrivateRef(git, root, originUrl, `refs/tags/${tag}`, STABLE_REF, tag);
  const tagCommit = await resolveCommit(git, root, STABLE_REF, tag);
  const onMain = await isAncestor(git, root, tagCommit, mainCommit);
  if (onMain !== true) {
    throw new UpdateCheckFailure(
      onMain === false ? "stable_tag_not_on_main" : "target_unresolved",
      onMain === false
        ? `The upstream tag ${tag} is not on the trusted main history; refusing to offer it.`
        : `Could not prove that ${tag} is on the trusted main history.`,
    );
  }
  const relation = await commitRelation(git, root, built, tagCommit);
  const availability = availabilityFor(relation, "stable", tag);
  const changes = availability.state === "available"
    ? await changelogNotes(git, root, version, tag)
    : relation === "equal" ? { kind: "none" } as const : unavailableChanges(availability);
  return result(context, { channel: "stable", ref: tag, commit: tagCommit, version }, relation, availability, changes);
}

async function checkNpmInstall(context: UpdateCheckContext): Promise<UpdateCheckResult> {
  if (context.channel === "nightly") {
    const availability: UpdateAvailability = {
      state: "not-available",
      reason: "requires_source_checkout",
      message: "Nightly requires a source checkout (coming with managed clone support).",
    };
    return result(context, null, "unknown", availability, unavailableChanges(availability));
  }
  const installed = context.install.packageVersion;
  if (installed === null) {
    throw new UpdateCheckFailure("unsupported_install", "The installed @mono-agent/app version is unreadable.");
  }
  const version = await latestStableVersion(context);
  const tag = `v${version}`;
  const order = compareSemver(installed, version);
  const relation: UpdateRelation = order === 0 ? "equal" : order < 0 ? "behind" : "ahead";
  const availability = availabilityFor(relation, "stable", tag);
  let changes: UpdateChanges;
  if (availability.state === "available") changes = await githubNotes(context, version, tag);
  else changes = relation === "equal" ? { kind: "none" } : unavailableChanges(availability);
  return result(context, { channel: "stable", ref: tag, version }, relation, availability, changes);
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

function availabilityFor(relation: UpdateRelation, channel: UpdateChannel, targetName: string): UpdateAvailability {
  switch (relation) {
    case "equal":
      return { state: "up-to-date" };
    case "behind":
      return { state: "available" };
    case "ahead":
      return channel === "stable"
        ? {
          state: "not-available",
          reason: "stable_behind_installed",
          message: `Stable ${targetName} is behind the installed build; downgrades are never offered.`,
        }
        : { state: "not-available", reason: "installed_ahead", message: `The installed build is ahead of ${targetName}.` };
    case "diverged":
      return {
        state: "not-available",
        reason: "diverged",
        message: channel === "stable"
          ? `The installed build is not contained in stable ${targetName}; downgrades are never offered.`
          : `The installed build has diverged from ${targetName}.`,
      };
    case "dirty":
      return {
        state: "unknown",
        reason: "dirty_build",
        message: "The installed build came from uncommitted changes; rebuild a clean checkout to compare it.",
      };
    case "unattested":
      return {
        state: "unknown",
        reason: "unattested_build",
        message: "The checkout has no valid build provenance marker; run `pnpm run build` to attest it.",
      };
    case "unknown":
      return {
        state: "unknown",
        reason: "build_commit_unknown",
        message: "The built commit is not present in this checkout, so it cannot be compared.",
      };
  }
}

function unavailableChanges(availability: UpdateAvailability): UpdateChanges {
  return {
    kind: "unavailable",
    reason: availability.state === "not-available" || availability.state === "unknown"
      ? availability.message
      : "Changes are unavailable.",
  };
}

async function commitRelation(
  git: GitRunner,
  root: string,
  built: BuildAttestation,
  target: string,
): Promise<UpdateRelation> {
  if (built.state !== "attested") return "unattested";
  if (built.sourceState === "dirty") return "dirty";
  const present = await git(["cat-file", "-e", `${built.commit}^{commit}`], { cwd: root, timeoutMs: LOCAL_TIMEOUT_MS });
  if (present.code !== 0) return "unknown";
  if (built.commit === target) return "equal";
  const forward = await isAncestor(git, root, built.commit, target);
  if (forward === true) return "behind";
  const backward = await isAncestor(git, root, target, built.commit);
  if (backward === true) return "ahead";
  return forward === false && backward === false ? "diverged" : "unknown";
}

async function isAncestor(git: GitRunner, root: string, ancestor: string, descendant: string): Promise<boolean | undefined> {
  const outcome = await git(["merge-base", "--is-ancestor", ancestor, descendant], { cwd: root, timeoutMs: LOCAL_TIMEOUT_MS });
  return outcome.code === 0 ? true : outcome.code === 1 && !outcome.timedOut ? false : undefined;
}

async function fetchPrivateRef(
  git: GitRunner,
  root: string,
  url: string,
  source: string,
  destination: string,
  display: string,
): Promise<void> {
  const fetched = await git([
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-write-fetch-head",
    "--no-recurse-submodules",
    "--no-show-forced-updates",
    "--end-of-options",
    url,
    `+${source}:${destination}`,
  ], { cwd: root, timeoutMs: FETCH_TIMEOUT_MS, maxOutputBytes: 64 * 1024 });
  if (fetched.code === 0) return;
  if (source.startsWith("refs/tags/") && /couldn't find remote ref/iu.test(fetched.stderr)) {
    throw new UpdateCheckFailure("stable_tag_missing", `The upstream has no ${display} tag for the npm \`latest\` release.`);
  }
  throw new UpdateCheckFailure("fetch_failed", `Fetching ${display} from the trusted upstream failed: ${gitDetail(fetched)}.`);
}

async function resolveCommit(git: GitRunner, root: string, ref: string, display: string): Promise<string> {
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
  const counted = await git(["rev-list", "--count", range], { cwd: root, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 64 });
  const total = Number(counted.stdout.trim());
  if (counted.code !== 0 || !Number.isSafeInteger(total) || total < 0) {
    return { kind: "unavailable", reason: "The commit range could not be counted." };
  }
  const listed = await git([
    "log", "-z", "--no-decorate", "--no-color", `--max-count=${String(MAX_LISTED_COMMITS)}`, "--format=%H%x1f%s", range,
  ], { cwd: root, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 512 * 1024 });
  if (listed.code !== 0 && !listed.truncated) {
    return { kind: "unavailable", reason: "The commit subjects could not be read." };
  }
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

async function changelogNotes(git: GitRunner, root: string, version: string, tag: string): Promise<UpdateChanges> {
  const shown = await git(["show", "--no-color", `${STABLE_REF}:CHANGELOG.md`], {
    cwd: root, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: MAX_CHANGELOG_BYTES,
  });
  if (shown.code !== 0 || shown.truncated) {
    return { kind: "unavailable", reason: `Release notes are unavailable: CHANGELOG.md could not be read at ${tag}.` };
  }
  const section = extractChangelogSection(shown.stdout, version);
  if (section === undefined || section.trim().length === 0) {
    return { kind: "unavailable", reason: `Release notes are unavailable: CHANGELOG.md at ${tag} has no ${version} section.` };
  }
  const notes = sanitizeUntrustedText(section, { maxBytes: MAX_NOTES_BYTES, multiline: true });
  return { kind: "release-notes", version, source: "changelog-at-tag", text: notes.text, truncated: notes.truncated };
}

async function githubNotes(context: UpdateCheckContext, version: string, tag: string): Promise<UpdateChanges> {
  const repository = githubRepositoryOf(context.trustedUpstreams);
  if (repository === undefined) {
    return { kind: "unavailable", reason: `Release notes for ${tag} are unavailable: no trusted GitHub upstream is configured.` };
  }
  let body: string | undefined;
  try {
    body = await context.metadata.releaseNotes({ repository, tag });
  } catch {
    return { kind: "unavailable", reason: `Release notes for ${tag} are unavailable: the GitHub release could not be reached.` };
  }
  const notes = body === undefined ? undefined : sanitizeUntrustedText(body, { maxBytes: MAX_NOTES_BYTES, multiline: true });
  if (notes === undefined || notes.text.length === 0) {
    return { kind: "unavailable", reason: `Release notes for ${tag} are unavailable: the GitHub release has no notes.` };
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
  const detail = sanitizeUntrustedText(text.replace(/(?:\/[^\s/]+){2,}/gu, "<path>"), {
    maxBytes: MAX_ERROR_DETAIL_BYTES,
    multiline: false,
  }).text.replace(/\.$/u, "");
  return detail.length === 0 ? "unknown error" : detail;
}
