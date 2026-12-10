import type {
  UpdateChangesUnavailableCode,
  UpdateCheckErrorCode,
  UpdateUnavailableReason,
} from "./types.js";

/**
 * Fixed public texts keyed by code. `.status` crosses HTTP, so its messages
 * are always one of these, never git/transport output or host paths; the
 * only interpolations are validated refs (`main`, `v<semver>`).
 */

const ERROR_MESSAGES: Readonly<Record<UpdateCheckErrorCode, string>> = {
  unsupported_install: "This install cannot be checked for updates.",
  policy_install_mismatch: "The update policy enrolls a different install. Use the enrolled install on the host.",
  policy_legacy_binding: "The update policy names this checkout in the legacy form. Run `mono-agent update status --channel <stable|nightly>` from this install to refresh the binding.",
  policy_invalid: "The update policy is invalid or not owner-private; repair or remove it before retrying.",
  git_unavailable: "No trusted git executable is available.",
  upstream_untrusted: "The checkout's origin is not a trusted mono-agent upstream (or is rewritten); nothing was fetched.",
  fetch_failed: "Fetching from the trusted upstream failed.",
  target_unresolved: "The update target could not be resolved.",
  registry_failed: "The npm registry could not be read.",
  registry_invalid: "The npm registry returned no valid release version.",
  stable_tag_missing: "The upstream has no tag for the latest stable release.",
  stable_tag_not_on_main: "The latest stable release tag is not on the trusted main history.",
  stable_tag_mismatch: "The latest stable release tag does not carry the published release version.",
  npm_baseline_unproved: "The installed npm release could not be verified on trusted main.",
  state_unavailable: "The update state directory is unavailable or not owner-private.",
  busy: "Another update check is still running; retry shortly.",
  recently_checked: "Checked moments ago; showing the latest result.",
  cancelled: "The update check was cancelled.",
  internal: "The update check failed unexpectedly.",
};

/** `recently_checked` when no usable result exists yet for the current inputs. */
export const RECENTLY_CHECKED_NO_RESULT_MESSAGE = "A check started moments ago has no result yet; retry shortly.";

export function publicErrorMessage(code: UpdateCheckErrorCode): string {
  return ERROR_MESSAGES[code];
}

export function isUpdateCheckErrorCode(value: unknown): value is UpdateCheckErrorCode {
  return typeof value === "string" && Object.hasOwn(ERROR_MESSAGES, value);
}

/** `ref` is `main` or a validated `v<semver>` tag. */
export function availabilityMessage(reason: UpdateUnavailableReason, ref: string | null): string {
  const target = ref === null ? "the target" : ref === "main" ? "origin/main" : ref;
  switch (reason) {
    case "stable_behind_installed":
      return `Stable ${target} is behind the installed build; downgrades are never offered.`;
    case "installed_ahead":
      return `The installed build is ahead of ${target}.`;
    case "diverged":
      return ref !== null && ref !== "main"
        ? `The installed build is not contained in stable ${target}; downgrades are never offered.`
        : `The installed build has diverged from ${target}.`;
    case "dirty_build":
      return "The installed build came from uncommitted changes; rebuild a clean checkout to compare it.";
    case "unattested_build":
      return "The checkout has no valid build provenance marker; run `pnpm run build` to attest it.";
    case "build_commit_unknown":
      return "The built commit is not present in this checkout, so it cannot be compared.";
    case "history_incomplete":
      return "The checkout's history is shallow or incomplete, so ancestry cannot be decided.";
    case "requires_source_checkout":
      return "Nightly requires a source checkout.";
    case "handoff_candidate":
      return `${target} is the candidate for moving this npm installation to the managed clone; its history is verified when the move runs.`;
  }
}

export function changesUnavailableMessage(code: Exclude<UpdateChangesUnavailableCode, "not_offered">, ref: string | null): string {
  const target = ref ?? "the target";
  switch (code) {
    case "range_unreadable":
      return "The commit range could not be read.";
    case "notes_unreadable":
      return `Release notes are unavailable: CHANGELOG.md could not be read at ${target}.`;
    case "notes_section_missing":
      return `Release notes are unavailable: CHANGELOG.md at ${target} has no section for this release.`;
    case "notes_source_missing":
      return `Release notes for ${target} are unavailable: no trusted GitHub upstream is configured.`;
    case "notes_unreachable":
      return `Release notes for ${target} are unavailable: the GitHub release could not be reached.`;
    case "notes_absent":
      return `Release notes for ${target} are unavailable: the GitHub release has no notes.`;
  }
}
