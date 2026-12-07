import { availabilityMessage, changesUnavailableMessage, publicErrorMessage } from "./public-messages.js";
import { isExactSemver } from "./semver.js";
import type {
  BuildAttestation,
  InstallSummary,
  UpdateAvailability,
  UpdateChanges,
  UpdateCheckError,
  UpdateRelation,
  UpdateTarget,
} from "./types.js";
import { UPDATE_CHANNELS, UPDATE_SOURCE_KINDS } from "./types.js";
import { sanitizeUntrustedText } from "./untrusted-text.js";

/**
 * Explicit projection of cached values into the HTTP-safe snapshot. Each
 * object is rebuilt field by field from validated values; free text is either
 * a fixed message keyed by its code or re-sanitized untrusted text with caps.
 * Nothing from the cache file passes through by reference.
 */

const SHA = /^[0-9a-f]{40,64}$/u;
const RELATIONS: readonly UpdateRelation[] = ["equal", "behind", "ahead", "diverged", "dirty", "unattested", "unknown"];

export function projectInstall(install: InstallSummary): InstallSummary {
  const sourceKind = (UPDATE_SOURCE_KINDS as readonly string[]).includes(install.sourceKind) ? install.sourceKind : "unsupported";
  return {
    sourceKind,
    packageVersion: isExactSemver(install.packageVersion) ? install.packageVersion : null,
    build: projectBuild(install.build),
  };
}

function projectBuild(build: BuildAttestation): BuildAttestation {
  if (build.state === "attested" && SHA.test(build.commit) && (build.sourceState === "clean" || build.sourceState === "dirty")
    && Number.isFinite(Date.parse(build.completedAt))) {
    return { state: "attested", commit: build.commit, sourceState: build.sourceState, completedAt: new Date(Date.parse(build.completedAt)).toISOString() };
  }
  if (build.state === "unattested" && ["missing", "malformed", "unsafe", "building"].includes(build.reason)) {
    return { state: "unattested", reason: build.reason };
  }
  return build.state === "not-applicable" ? { state: "not-applicable" } : { state: "unattested", reason: "malformed" };
}

export function projectTarget(target: UpdateTarget | null): UpdateTarget | null {
  if (target === null || !(UPDATE_CHANNELS as readonly string[]).includes(target.channel)) return null;
  const ref = target.ref === "main" || (target.ref.startsWith("v") && isExactSemver(target.ref.slice(1))) ? target.ref : null;
  if (ref === null) return null;
  return {
    channel: target.channel,
    ref,
    ...(target.commit !== undefined && SHA.test(target.commit) ? { commit: target.commit } : {}),
    ...(isExactSemver(target.version) ? { version: target.version } : {}),
  };
}

export function projectRelation(relation: UpdateRelation): UpdateRelation {
  return RELATIONS.includes(relation) ? relation : "unknown";
}

export function projectAvailability(availability: UpdateAvailability, ref: string | null): UpdateAvailability {
  if (availability.state === "up-to-date" || availability.state === "available") return { state: availability.state };
  return {
    state: availability.state === "not-available" ? "not-available" : "unknown",
    reason: availability.reason,
    message: availabilityMessage(availability.reason, ref),
  };
}

export function projectChanges(changes: UpdateChanges, availability: UpdateAvailability, ref: string | null): UpdateChanges {
  switch (changes.kind) {
    case "none":
      return { kind: "none" };
    case "commits":
      return {
        kind: "commits",
        from: SHA.test(changes.from) ? changes.from : "",
        to: SHA.test(changes.to) ? changes.to : "",
        total: Math.max(0, Math.trunc(changes.total)),
        commits: changes.commits.slice(0, 50).filter((entry) => SHA.test(entry.commit)).map((entry) => ({
          commit: entry.commit,
          subject: sanitizeUntrustedText(entry.subject, { maxBytes: 200, multiline: false }).text,
        })),
        truncated: changes.truncated,
      };
    case "release-notes": {
      const notes = sanitizeUntrustedText(changes.text, { maxBytes: 32 * 1024, multiline: true });
      return {
        kind: "release-notes",
        version: isExactSemver(changes.version) ? changes.version : "",
        source: changes.source === "github-release" ? "github-release" : "changelog-at-tag",
        text: notes.text,
        truncated: changes.truncated || notes.truncated,
      };
    }
    case "unavailable":
      if (changes.code === "not_offered") {
        return {
          kind: "unavailable",
          code: "not_offered",
          reason: availability.state === "not-available" || availability.state === "unknown"
            ? availabilityMessage(availability.reason, ref) : "Changes are unavailable.",
        };
      }
      return { kind: "unavailable", code: changes.code, reason: changesUnavailableMessage(changes.code, ref) };
  }
}

/** Public form of an error: the fixed text for its code, never its diagnostic detail. */
export function projectError(error: UpdateCheckError): UpdateCheckError {
  return { code: error.code, message: publicErrorMessage(error.code), at: new Date(Date.parse(error.at)).toISOString() };
}
