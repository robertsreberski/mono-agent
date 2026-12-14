/**
 * What Settings → Chrome extension may say about the build Chrome runs and
 * about the stable folder, derived only from the console's own answers (its
 * extension package and the relay's status). Nothing here is a path or a
 * grant: a fingerprint says which build runs, a layout hints at how its
 * folder is laid out, and neither says which folder Chrome loaded.
 *
 * Another fingerprint, another version or a missing ability is an observed
 * difference from this console's build, in no direction (the console may
 * have been rolled back): never "older". Only the same fingerprint, with the
 * same version and every ability, says Chrome runs this console's build. A
 * copy that reports no well-formed fingerprint proves nothing either way.
 */

type ExtensionPackage = import("../../../../src/contracts.js").WebBrowserExtensionPackage;
type BrowserStatus = import("../../../../src/contracts.js").WebBrowserStatus;
type TestResult = import("../../../../src/contracts.js").WebBrowserTestResult;
type StableReason = import("../../../../src/contracts.js").WebBrowserExtensionStableFolderReason;

const FINGERPRINT = /^[0-9a-f]{64}$/u;

/** A well-formed build fingerprint (64 hex), or `null` for anything else. */
export const fingerprint = (value: unknown): string | null => (typeof value === "string" && FINGERPRINT.test(value) ? value : null);

/** The first 12 hex of a fingerprint: enough to tell builds apart on screen. */
export const shortBuild = (build: string): string => build.slice(0, 12);

/**
 * Which connected copy this is, as the relay reports it (in the status and
 * in a connection test's answer alike). The relay's `connectedAt` has
 * millisecond precision and need not be unique, so everything it reports
 * about the copy is part of it.
 */
export function copyIdentity(extension: NonNullable<BrowserStatus["extension"]> | TestResult["extension"]): string {
  return JSON.stringify([extension.connectedAt, extension.version, extension.protocol, extension.platform ?? null,
    extension.features ?? [], extension.build ?? null, extension.layout ?? null]);
}

/**
 * The connection the console's answers belong to: `undefined` while the
 * status is unknown, `none` without a connected copy, otherwise the copy and
 * the replacements the relay counted, so a replacement within the same
 * millisecond by an identical copy is still another connection.
 */
export function connectionGeneration(status: BrowserStatus | null): string | undefined {
  if (status === null) return undefined;
  const extension = status.connected ? status.extension : null;
  return extension === null ? "none" : JSON.stringify([copyIdentity(extension), status.replacedAt ?? []]);
}

/** How a refusal can be resolved: by the next console start, by starting the folder afresh, or not from here. */
export type RefusalKind = "retry" | "changed" | "full" | "error";

const REFUSAL_KIND: Readonly<Record<StableReason, RefusalKind>> = {
  lease_not_held: "retry", not_serving_console: "retry", authority_lost: "retry", busy: "retry", lifecycle_busy: "retry",
  foreign_root: "changed", foreign_entry: "changed", foreign_build: "changed", root_missing: "changed", root_replaced: "changed",
  build_modified: "changed", pointer_missing: "changed", pointer_modified: "changed", staging_mismatch: "changed",
  record_invalid: "changed", record_changed: "changed",
  retention_full: "full",
  unsupported_platform: "error", fixture_scope: "error", unsafe_home: "error", runtime_unverified: "error", source_unverified: "error",
  lifecycle_unverified: "error", unsafe_path: "error", invalid_source: "error", unsupported_manifest: "error", io_error: "error",
  internal_error: "error",
};

export const refusalKind = (reason: string): RefusalKind => REFUSAL_KIND[reason as StableReason] ?? "error";

/** The stable folder as this viewer may use it. */
export type StableFolder =
  /** This console keeps none (another platform, a console run by hand or from source) or does not say. */
  | { readonly kind: "none" }
  | { readonly kind: "pending" }
  /** It names exactly the build this console offers; `path` only for a viewer on this computer. */
  | { readonly kind: "ready"; readonly build: string; readonly path: string | null }
  /** This start didn't replace it: it names what it named before, which may or may not be this build. */
  | { readonly kind: "refused"; readonly reason: string; readonly refusal: RefusalKind }
  /** It may have changed; which build it names is unknown until the next console start. */
  | { readonly kind: "uncertain" }
  /** Said verified, but not for a build this console offers and verifies: Settings cannot tell which one Chrome should run. */
  | { readonly kind: "inconsistent" };

export function stableFolder(pkg: ExtensionPackage | null): StableFolder {
  const folder = pkg?.stableFolder;
  if (pkg === null || !pkg.available || folder === undefined || folder === null || folder.status === "unsupported") return { kind: "none" };
  switch (folder.status) {
    case "pending":
      return { kind: "pending" };
    case "verified": {
      const offered = fingerprint(pkg.build);
      if (offered === null || folder.build !== offered) return { kind: "inconsistent" };
      return { kind: "ready", build: offered, path: pkg.local && typeof folder.path === "string" && folder.path !== "" ? folder.path : null };
    }
    case "refused": {
      const reason = typeof folder.reason === "string" ? folder.reason : "internal_error";
      return { kind: "refused", reason, refusal: refusalKind(reason) };
    }
    default:
      // `uncertain`, or a status this page does not know: nothing is claimed.
      return { kind: "uncertain" };
  }
}

/** Whether Chrome runs the build this console offers, as far as the console's answers show it. */
export type RunningBuild =
  | { readonly kind: "disconnected" }
  /** The console's own answers don't belong to the current connection yet: nothing is claimed until they do. */
  | { readonly kind: "checking" }
  /** The same fingerprint, version and abilities as this console's build. */
  | { readonly kind: "matches"; readonly build: string }
  /**
   * An observed difference: another fingerprint, another version or an
   * ability this console's build has and the copy lacks (even beside the
   * same fingerprint). `running`/`offered` are the well-formed fingerprints,
   * when there are any.
   */
  | {
    readonly kind: "differs";
    readonly running: string | null;
    readonly offered: string | null;
    readonly sameVersion: boolean;
    readonly lacking: readonly string[];
  }
  /**
   * Nothing shows either way: the copy reports no well-formed fingerprint
   * (`unreported`), this console's build has none (`unverified`), or there is
   * no build to compare with (`no-build`).
   */
  | { readonly kind: "unknown"; readonly why: "unreported" | "unverified" | "no-build" };

/** `pkg` is the console's answer for the current connection only, and `fresh` says whether there is one (or it failed) yet. */
export function runningBuild(status: BrowserStatus | null, pkg: ExtensionPackage | null, fresh: boolean): RunningBuild {
  const extension = status?.connected === true ? status.extension : null;
  if (extension === null || extension === undefined) return { kind: "disconnected" };
  if (!fresh) return { kind: "checking" };
  if (pkg === null || !pkg.available) return { kind: "unknown", why: "no-build" };
  const offered = fingerprint(pkg.build);
  const running = fingerprint(extension.build);
  const sameVersion = pkg.version !== null && extension.version === pkg.version;
  const lacking = pkg.features.filter((feature) => !(extension.features ?? []).includes(feature));
  const otherFingerprint = running !== null && offered !== null && running !== offered;
  if (otherFingerprint || (pkg.version !== null && !sameVersion) || lacking.length > 0) {
    return { kind: "differs", running, offered, sameVersion, lacking };
  }
  if (running !== null && running === offered) return { kind: "matches", build: offered };
  return { kind: "unknown", why: offered === null ? "unverified" : "unreported" };
}

/**
 * How Chrome would load this console's build, from what the console says of
 * its stable folder and the copy's layout hint. Never a claim about which
 * folder Chrome loaded.
 */
export type LoadWay =
  /** ↻ on its card: the copy is laid out like the stable folder, which names this build; or the console keeps none (as before). */
  | "reload"
  /** Load unpacked the stable folder, which names this build: the copy isn't laid out like it (or doesn't say), so ↻ may load another. */
  | "move"
  /** The stable folder is being prepared: ↻ may load another build until it is ready. */
  | "wait"
  /** Settings can't confirm the stable folder names this build: Load unpacked this console's own build folder. */
  | "build-folder";

export function loadWay(folder: StableFolder, layout: string | undefined): LoadWay {
  switch (folder.kind) {
    case "none":
      return "reload";
    case "ready":
      return layout === "versioned" ? "reload" : "move";
    case "pending":
      return "wait";
    default:
      return "build-folder";
  }
}

/** What to do about the build Chrome runs. */
export type Advice =
  | { readonly kind: "none" }
  /** Press ↻: it is laid out like the stable folder, and the folder names this console's build. */
  | { readonly kind: "reload" }
  /**
   * Load unpacked the stable folder once. `needed` for a copy that differs
   * (↻ may not load this build); otherwise a recommendation for a copy laid
   * out like a build folder, or an option for one that doesn't report its
   * build, so Settings can confirm it.
   */
  | { readonly kind: "move"; readonly needed: boolean }
  /** The stable folder is being prepared: ↻ may not load this console's build yet. */
  | { readonly kind: "wait" }
  /** Settings can't confirm the stable folder names this console's build (refused, uncertain, inconsistent): no ↻, the build folder instead. */
  | { readonly kind: "unavailable" }
  /** No stable folder: ↻, else load this console's build folder again (as before). */
  | { readonly kind: "reload-folder" };

export function advice(running: RunningBuild, folder: StableFolder, layout: string | undefined): Advice {
  if (running.kind === "matches") {
    // Up to date, but laid out like a build folder or the download: ↻ may not reach a later update.
    return folder.kind === "ready" && layout === "flat" ? { kind: "move", needed: false } : { kind: "none" };
  }
  if (running.kind === "unknown") {
    // No fingerprint to compare: loading the stable folder lets Settings confirm the build, if the user wants to.
    return running.why === "unreported" && folder.kind === "ready" ? { kind: "move", needed: false } : { kind: "none" };
  }
  if (running.kind !== "differs") return { kind: "none" };
  switch (loadWay(folder, layout)) {
    case "reload":
      return folder.kind === "none" ? { kind: "reload-folder" } : { kind: "reload" };
    case "move":
      return { kind: "move", needed: true };
    case "wait":
      return { kind: "wait" };
    default:
      return { kind: "unavailable" };
  }
}

/** The one-line state Settings shows beside the extension's name while it is connected. */
export function connectedLabel(running: RunningBuild, next: Advice): string {
  if (running.kind !== "differs") return "Connected";
  // Another build, but ↻ can't be shown to load this console's: say what is seen, not what to press.
  return next.kind === "wait" || next.kind === "unavailable" ? "Connected · another build" : "Connected · reload required";
}
