import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

import type { BuildIdentity } from "@mono-agent/contracts";

import type { UpdateRunningBuild, UpdateServiceOwnership } from "./types.js";
import { sanitizeUntrustedText } from "./untrusted-text.js";

/** Supervisor-neutral pieces shared by the launchd and systemd update rosters. */

export type StrictInventoryRefusalCode = "listing-failed" | "listing-truncated" | "unknown-ownership" | "loaded-without-definition";

export class StrictInventoryRefusal extends Error {
  constructor(
    readonly code: StrictInventoryRefusalCode,
    message: string,
    /** Display names and reasons of the services whose ownership is unknown. */
    readonly services: readonly { readonly label: string; readonly reason: string }[] = [],
  ) {
    super(message);
    this.name = "StrictInventoryRefusal";
  }
}

/** The fields of a trace-source list item the binding needs. */
export interface RunningSource {
  readonly pid?: number;
  readonly configPath?: string;
  readonly health: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Stable, path-free id for HTTP consumers. */
export function serviceId(label: string): string {
  return `svc_${createHash("sha256").update(`mono-agent.update-service.v1\0${label}`).digest("hex").slice(0, 16)}`;
}

export function displayText(value: string): string {
  return sanitizeUntrustedText(value, { maxBytes: 80, multiline: false }).text;
}

/** Fixed ownership reason of a service whose recorded controller CLI no longer exists. */
export const ORPHANED_CONTROLLER = "orphaned controller: the controller CLI it records no longer exists (its install or checkout was removed)";

export async function controllerMissing(controllerCliPath: string, canonicalPath: (path: string) => Promise<string>): Promise<boolean> {
  if (!isAbsolute(controllerCliPath)) return false;
  try {
    await canonicalPath(controllerCliPath);
    return false;
  } catch (error) {
    return (error as { code?: unknown }).code === "ENOENT";
  }
}

/** Owned only when the recorded controller CLI canonicalizes to exactly this install's CLI. */
export async function classifyController(
  controllerCliPath: string,
  ownCli: string,
  canonicalPath: (path: string) => Promise<string>,
): Promise<{ readonly ownership: UpdateServiceOwnership; readonly reason: string }> {
  if (!isAbsolute(controllerCliPath)) return { ownership: "unknown", reason: "the recorded controller CLI is not absolute" };
  let canonical: string;
  try {
    canonical = await canonicalPath(controllerCliPath);
  } catch {
    return { ownership: "unknown", reason: ORPHANED_CONTROLLER };
  }
  return canonical === ownCli
    ? { ownership: "owned", reason: "controlled by this install's CLI" }
    : { ownership: "managed-elsewhere", reason: "controlled by a different mono-agent install" };
}

export function knownBuild(build: BuildIdentity | undefined): UpdateRunningBuild {
  if (build === undefined) return { state: "unknown", reason: "build_identity_unavailable" };
  return {
    state: "known",
    version: build.version,
    ...(build.commit === undefined ? {} : { commit: build.commit }),
    ...(build.sourceState === undefined ? {} : { sourceState: build.sourceState }),
    matchesInstall: null,
    matchesTarget: null,
  };
}
