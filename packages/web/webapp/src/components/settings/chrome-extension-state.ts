/**
 * What Settings → Chrome extension may say about the build Chrome runs and
 * about the stable folder, derived only from the console's own answers (its
 * extension package and the relay's status). Nothing here is a path or a
 * grant: a fingerprint says which build runs, a layout hints at how its
 * folder is laid out, and neither says which folder Chrome loaded.
 *
 * A different version, a missing ability or a different fingerprint proves
 * Chrome runs another build. The same version never proves it runs this one:
 * only the same fingerprint does.
 */

type ExtensionPackage = import("../../../../src/contracts.js").WebBrowserExtensionPackage;
type BrowserStatus = import("../../../../src/contracts.js").WebBrowserStatus;
type StableReason = import("../../../../src/contracts.js").WebBrowserExtensionStableFolderReason;

const FINGERPRINT = /^[0-9a-f]{64}$/u;

/** The first 12 hex of a fingerprint: enough to tell builds apart on screen. */
export const shortBuild = (build: string): string => build.slice(0, 12);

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
  | { readonly kind: "refused"; readonly reason: string; readonly refusal: RefusalKind }
  | { readonly kind: "uncertain" }
  /** Said verified, but not for the build this console offers: Settings cannot tell which one Chrome should run. */
  | { readonly kind: "inconsistent" };

export function stableFolder(pkg: ExtensionPackage | null): StableFolder {
  const folder = pkg?.stableFolder;
  if (pkg === null || !pkg.available || folder === undefined || folder === null || folder.status === "unsupported") return { kind: "none" };
  switch (folder.status) {
    case "pending":
      return { kind: "pending" };
    case "verified": {
      const offered = typeof pkg.build === "string" && FINGERPRINT.test(pkg.build) ? pkg.build : null;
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

/** Whether Chrome runs the build this console offers, as far as the console's answers prove it. */
export type RunningBuild =
  | { readonly kind: "disconnected" }
  /** The console's own answers are older than the current connection: nothing is claimed until they are read again. */
  | { readonly kind: "checking" }
  | { readonly kind: "matches"; readonly build: string }
  /**
   * Proven another build: another fingerprint, none where this console's build
   * reports one (an earlier build), another version, or a missing ability.
   */
  | { readonly kind: "differs"; readonly running: string | null; readonly offered: string | null; readonly sameVersion: boolean }
  /** Nothing proves either way (this console's build does not verify). */
  | { readonly kind: "unknown" };

export function runningBuild(status: BrowserStatus | null, pkg: ExtensionPackage | null, fresh: boolean): RunningBuild {
  const extension = status?.connected === true ? status.extension : null;
  if (extension === null || extension === undefined) return { kind: "disconnected" };
  if (pkg === null || !pkg.available) return { kind: "unknown" };
  if (!fresh) return { kind: "checking" };
  const offered = typeof pkg.build === "string" && FINGERPRINT.test(pkg.build) ? pkg.build : null;
  const running = typeof extension.build === "string" && FINGERPRINT.test(extension.build) ? extension.build : null;
  const sameVersion = pkg.version !== null && extension.version === pkg.version;
  if (offered !== null) {
    // Every build this console offers reports its own fingerprint: one that reports none is an earlier build.
    return running === offered ? { kind: "matches", build: offered } : { kind: "differs", running, offered, sameVersion };
  }
  const lacking = pkg.features.some((feature) => !(extension.features ?? []).includes(feature));
  if (lacking || (pkg.version !== null && !sameVersion)) return { kind: "differs", running, offered: null, sameVersion };
  return { kind: "unknown" };
}

/** What to do about the build Chrome runs. */
export type Advice =
  | { readonly kind: "none" }
  /** Press ↻: it runs from the stable folder's layout, and the folder holds this console's build. */
  | { readonly kind: "reload" }
  /** Load unpacked the stable folder once: its folder is a build folder an update replaces (or Settings can't tell). */
  | { readonly kind: "move"; readonly needed: boolean }
  /** The stable folder isn't ready yet: reloading wouldn't load this console's build. */
  | { readonly kind: "wait" }
  /** The stable folder doesn't hold this console's build (refused, uncertain, inconsistent): reloading won't help. */
  | { readonly kind: "unavailable" }
  /** No stable folder: ↻, else load this console's build folder again. */
  | { readonly kind: "reload-folder" };

export function advice(running: RunningBuild, folder: StableFolder, layout: string | undefined): Advice {
  if (running.kind === "matches") {
    // Up to date, but from a build folder the next update replaces: moving once is worth it.
    return folder.kind === "ready" && layout === "flat" ? { kind: "move", needed: false } : { kind: "none" };
  }
  if (running.kind !== "differs") return { kind: "none" };
  switch (folder.kind) {
    case "ready":
      return layout === "versioned" ? { kind: "reload" } : { kind: "move", needed: true };
    case "pending":
      return { kind: "wait" };
    case "none":
      return { kind: "reload-folder" };
    default:
      return { kind: "unavailable" };
  }
}

/** The one-line state Settings shows beside the extension's name while it is connected. */
export function connectedLabel(running: RunningBuild, next: Advice): string {
  if (running.kind !== "differs") return "Connected";
  return next.kind === "wait" || next.kind === "unavailable" ? "Connected · older build" : "Connected · reload required";
}
