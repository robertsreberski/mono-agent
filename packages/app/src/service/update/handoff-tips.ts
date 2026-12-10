import type { GitRunner } from "./git.js";
import { isExactSemver } from "./semver.js";
import { DEFAULT_TRUSTED_UPSTREAMS, matchTrustedRemote } from "./upstream.js";
import type { ApprovedEndpoint } from "./upstream.js";

/**
 * Tip resolution for an npm host's move to the managed clone, without
 * cloning: one bounded `git ls-remote` against exactly one approved endpoint
 * for exactly two refs, trusted `refs/heads/main` and the installed release's
 * tag `refs/tags/v<installed>` (annotated tags peeled). Nothing is fetched,
 * no object store or checkout exists yet; the pins are compared again with
 * the fetched objects by the updater before anything is built.
 */

export const HANDOFF_LS_REMOTE_TIMEOUT_MS = 30_000;
const MAX_LS_REMOTE_BYTES = 16 * 1024;
const OBJECT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

/** What the move is pinned to: endpoint, installed release and both tips. */
export interface HandoffPins {
  /** The exact approved endpoint URL (the trusted-set entry). */
  readonly endpoint: string;
  readonly installedVersion: string;
  /** `refs/tags/v<installedVersion>` as advertised (the tag object for an annotated tag). */
  readonly tagObject: string;
  /** The tag peeled to its commit (equals `tagObject` for a lightweight tag). */
  readonly tagCommit: string;
  readonly mainCommit: string;
}

export type HandoffTipFailure =
  | { readonly code: "upstream-untrusted"; readonly detail: string }
  | { readonly code: "upstream-unreachable"; readonly detail: string }
  | { readonly code: "npm-baseline-unproved"; readonly detail: string };

/**
 * The built-in public HTTPS upstream, or the first entry of the owner's
 * policy `trustedUpstreams`; never another entry as a fallback.
 */
export function handoffEndpoint(trustedUpstreams: readonly string[] | undefined): ApprovedEndpoint | undefined {
  const trusted = trustedUpstreams ?? DEFAULT_TRUSTED_UPSTREAMS;
  const first = trusted[0];
  return first === undefined ? undefined : matchTrustedRemote(first, trusted);
}

/** Strict parse of `ls-remote` output for exactly the requested refs; anything else is ignored, duplicates refuse. */
export function parseHandoffLsRemote(output: string, installedVersion: string): Omit<HandoffPins, "endpoint" | "installedVersion"> | HandoffTipFailure {
  const tagRef = `refs/tags/v${installedVersion}`;
  const wanted = new Set(["refs/heads/main", tagRef, `${tagRef}^{}`]);
  const seen = new Map<string, string>();
  const lines = output.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const match = /^([0-9a-f]+)\t(\S+)$/u.exec(line);
    if (match === null) return { code: "upstream-unreachable", detail: "the trusted upstream answered with an unreadable ref listing" };
    const [, object, ref] = match;
    if (!wanted.has(ref!)) continue;
    if (!OBJECT.test(object!) || seen.has(ref!)) {
      return { code: "upstream-unreachable", detail: "the trusted upstream advertised an invalid or duplicate ref" };
    }
    seen.set(ref!, object!);
  }
  const mainCommit = seen.get("refs/heads/main");
  if (mainCommit === undefined) return { code: "upstream-unreachable", detail: "the trusted upstream advertises no main branch" };
  const tagObject = seen.get(tagRef);
  if (tagObject === undefined) {
    return { code: "npm-baseline-unproved", detail: `the trusted upstream has no v${installedVersion} tag for the installed npm release` };
  }
  const tagCommit = seen.get(`${tagRef}^{}`) ?? tagObject;
  if (tagCommit.length !== mainCommit.length || tagObject.length !== mainCommit.length) {
    return { code: "upstream-unreachable", detail: "the trusted upstream advertised mixed object formats" };
  }
  return { tagObject, tagCommit, mainCommit };
}

/**
 * One `git ls-remote` (30 s) for main and the installed release tag. `cwd` is
 * any private directory (no repository config is read: system and global
 * config are disabled for every git child).
 */
export async function resolveHandoffTips(input: {
  readonly git: GitRunner;
  readonly cwd: string;
  readonly trustedUpstreams: readonly string[] | undefined;
  readonly installedVersion: string | null;
  readonly timeoutMs?: number;
}): Promise<HandoffPins | HandoffTipFailure> {
  if (input.installedVersion === null || !isExactSemver(input.installedVersion)) {
    return { code: "npm-baseline-unproved", detail: "the installed @mono-agent/app version is unreadable" };
  }
  const endpoint = handoffEndpoint(input.trustedUpstreams);
  if (endpoint === undefined) return { code: "upstream-untrusted", detail: "the first trusted upstream is not a supported remote" };
  const tagRef = `refs/tags/v${input.installedVersion}`;
  const listed = await input.git(["ls-remote", "--end-of-options", endpoint.url, "refs/heads/main", tagRef, `${tagRef}^{}`], {
    cwd: input.cwd,
    timeoutMs: input.timeoutMs ?? HANDOFF_LS_REMOTE_TIMEOUT_MS,
    maxOutputBytes: MAX_LS_REMOTE_BYTES,
    transport: { kind: endpoint.transport, disableCredentials: endpoint.publicDefault },
  });
  if (listed.timedOut) return { code: "upstream-unreachable", detail: "the trusted upstream did not answer within 30 seconds" };
  if (listed.truncated) return { code: "upstream-unreachable", detail: "the trusted upstream's ref listing was too large" };
  if (listed.code !== 0) return { code: "upstream-unreachable", detail: `git ls-remote exited ${String(listed.code)}` };
  const parsed = parseHandoffLsRemote(listed.stdout, input.installedVersion);
  if ("code" in parsed) return parsed;
  return { endpoint: endpoint.url, installedVersion: input.installedVersion, ...parsed };
}

export function isHandoffPins(value: unknown): value is HandoffPins {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return keys.join(",") === "endpoint,installedVersion,mainCommit,tagCommit,tagObject"
    && typeof record.endpoint === "string" && record.endpoint.length > 0 && record.endpoint.length <= 512
    && isExactSemver(record.installedVersion)
    && typeof record.tagObject === "string" && OBJECT.test(record.tagObject)
    && typeof record.tagCommit === "string" && OBJECT.test(record.tagCommit)
    && typeof record.mainCommit === "string" && OBJECT.test(record.mainCommit);
}
