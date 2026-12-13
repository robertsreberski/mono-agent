import { resolve } from "node:path";

import type { SessionMode } from "../types.js";

import { MonoAgentConfigError } from "../errors.js";

import { jsonChoice, jsonRecord } from "./scalars.js";

const ROOT_PATH = "runtime.session.root";

/** Durable provider-session store selected by `runtime.session`. */
export interface ConfiguredSessionsRoot {
  /** Absolute store path. */
  readonly root: string;
  /**
   * True when the path is the continuous-mode default rather than an operator
   * value. Hosts must not adopt or remove unrecognized existing content there.
   */
  readonly implicit: boolean;
}

/** Default durable store for continuous sessions: `<agent cwd>/.mono-agent/sessions`. */
export function defaultSessionsRoot(cwd: string): string {
  return resolve(cwd, ".mono-agent", "sessions");
}

/**
 * The single sessions-root rule shared by config resolution and the
 * administrative readers (`restart --clear-sessions`, purge preflight).
 *
 * - a non-blank string is an explicit path, resolved against `cwd`, in any mode;
 * - `false` keeps sessions in memory;
 * - omission defaults to {@link defaultSessionsRoot} in continuous mode and to
 *   in-memory in per-message mode.
 *
 * Every other value (blank text, `true`, numbers, objects) is rejected instead
 * of being coerced to a path or silently treated as omitted.
 */
export function resolveConfiguredSessionsRoot(session: unknown, cwd: string): ConfiguredSessionsRoot | undefined {
  const record = jsonRecord(session, "runtime.session") ?? {};
  const value = record.root;
  if (value === false) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      throw new MonoAgentConfigError("invalid_json",
        `${ROOT_PATH} must not be blank; omit it to use .mono-agent/sessions in continuous mode, or set it to false to keep sessions in memory.`,
        { path: ROOT_PATH, reason: "blank" });
    }
    return { root: resolve(cwd, trimmed), implicit: false };
  }
  if (value !== undefined) {
    throw new MonoAgentConfigError("invalid_json",
      `${ROOT_PATH} must be a directory path string or false (memory-only sessions).`,
      { path: ROOT_PATH, reason: "type" });
  }
  const mode = jsonChoice<SessionMode>(record.mode, "runtime.session.mode", ["continuous", "per-message"], "continuous");
  return mode === "continuous" ? { root: defaultSessionsRoot(cwd), implicit: true } : undefined;
}
