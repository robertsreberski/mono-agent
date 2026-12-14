import { join } from "node:path";

import { publishStableExtension, STABLE_EXTENSION_PATH, type PublicationOutcome } from "./browser-extension-publisher.js";
import type { WebBrowserExtensionStableFolder, WebBrowserExtensionStableFolderReason } from "./contracts.js";
import type { WebServiceLogger } from "./service.js";

/**
 * The stable "mono-agent for Chrome" folder for one console start: the
 * managed console's host prepares the publication authority and the
 * verified build bytes, and this console runs its private publisher once,
 * after it listens and its ingress is up, outside any request. Nothing here
 * accepts a path or a destination: the folder is fixed under the account
 * home the host's authority names, and the bytes are the host's verified
 * copy. Its outcome is one status for Settings; a failure is reported there
 * and in the log, never a failed console.
 */

/**
 * This console's own liveness, read-only: its state lease is held, it listens
 * and is not stopping. `signal` aborts as soon as it starts stopping: a host
 * ends any wait at once.
 */
export interface WebStableExtensionConsole {
  held(): boolean;
  readonly signal: AbortSignal;
}

/** What the managed host returns: its publication authority and the verified build, or why there is none. */
export type WebStableExtensionPreparation =
  | {
    readonly ok: true;
    readonly authority: { readonly home: string; confirm(): Promise<void> };
    readonly files: ReadonlyMap<string, Uint8Array>;
  }
  | { readonly ok: false; readonly reason: string };

/**
 * The narrow host adapter for the stable folder, supplied only by the managed
 * macOS console host. Absent, the console does not keep one (`unsupported`).
 */
export interface WebStableExtensionHost {
  prepare(console: WebStableExtensionConsole): Promise<WebStableExtensionPreparation>;
}

const REASONS: ReadonlySet<string> = new Set<WebBrowserExtensionStableFolderReason>([
  "unsupported_platform", "fixture_scope", "unsafe_home", "lease_not_held", "runtime_unverified", "not_serving_console", "source_unverified",
  "lifecycle_busy", "lifecycle_unverified", "unsafe_path", "invalid_source", "unsupported_manifest", "authority_lost", "busy", "record_invalid", "record_changed", "foreign_root",
  "foreign_entry", "foreign_build", "root_missing", "root_replaced", "build_modified", "pointer_missing", "pointer_modified",
  "staging_mismatch", "retention_full", "io_error", "internal_error",
]);

const reasonOf = (value: string): WebBrowserExtensionStableFolderReason =>
  (REASONS.has(value) ? value : "internal_error") as WebBrowserExtensionStableFolderReason;

type State =
  | { readonly status: "unsupported" | "pending" | "uncertain" }
  | { readonly status: "verified"; readonly build: string; readonly path: string }
  | { readonly status: "refused"; readonly reason: WebBrowserExtensionStableFolderReason };

export interface StableFolderPublication {
  /** Publish once (later calls do nothing); never throws and never waits. */
  start(): void;
  /** The status one viewer sees: the folder path only for a viewer on this computer. */
  view(local: boolean): WebBrowserExtensionStableFolder;
  /**
   * Wait for a running publication to end, at most `boundMs`. Once the console
   * stops it hands nothing more to the OS (its liveness is asked right before
   * each change); a change already handed over completes first.
   */
  drain(boundMs: number): Promise<void>;
}

export function createStableFolderPublication(
  host: WebStableExtensionHost | undefined,
  console: WebStableExtensionConsole,
  logger?: WebServiceLogger,
): StableFolderPublication {
  let state: State = { status: host === undefined ? "unsupported" : "pending" };
  let running: Promise<void> | undefined;

  const publish = async (prepared: Extract<WebStableExtensionPreparation, { ok: true }>): Promise<PublicationOutcome> => {
    const authority = {
      home: prepared.authority.home,
      // The host's answer, bracketed by this console's own: a stopping console publishes nothing more.
      confirm: async (): Promise<void> => {
        if (!console.held()) throw new Error("The console is stopping.");
        await prepared.authority.confirm();
        if (!console.held()) throw new Error("The console is stopping.");
      },
      // And the last word right before each change is handed to the OS, and before any success is said.
      live: (): boolean => console.held(),
    };
    return await publishStableExtension({ source: { files: prepared.files }, authority });
  };

  const run = async (adapter: WebStableExtensionHost): Promise<void> => {
    let next: State;
    try {
      const prepared = await adapter.prepare(console);
      if (!prepared.ok) {
        next = { status: "refused", reason: reasonOf(prepared.reason) };
      } else {
        const outcome = await publish(prepared);
        next = outcome.status === "published" || outcome.status === "current"
          ? { status: "verified", build: outcome.build, path: join(prepared.authority.home, ...STABLE_EXTENSION_PATH) }
          : outcome.status === "refused" ? { status: "refused", reason: reasonOf(outcome.reason) } : { status: "uncertain" };
      }
    } catch {
      next = { status: "refused", reason: "internal_error" };
    }
    state = next;
    // A refusal says only what holds: this start did not replace the folder's manifest.json (it may have staged files for the next start).
    if (next.status === "refused") logger?.warn?.("The stable Chrome extension folder was not switched to this console's build: its manifest.json was not replaced.", { reason: next.reason });
    else if (next.status === "uncertain") logger?.warn?.("The stable Chrome extension folder may have changed; the next console start reads it back.");
  };

  return {
    start() {
      if (host === undefined || running !== undefined) return;
      running = run(host);
    },
    view(local) {
      return {
        status: state.status,
        build: state.status === "verified" ? state.build : null,
        reason: state.status === "refused" ? state.reason : null,
        path: state.status === "verified" && local ? state.path : null,
      };
    },
    async drain(boundMs) {
      if (running === undefined) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        running,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, boundMs);
          timer.unref();
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}
