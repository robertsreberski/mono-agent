import { closeSync, constants, fchmodSync, fstatSync, ftruncateSync, openSync, writeSync } from "node:fs";
import process from "node:process";

import { applyPaths } from "./apply-journal.js";
import { scrubCredentials } from "./diagnostic-scrub.js";
import { verifyUpdateStateChain } from "./policy.js";
import type { UpdatePaths } from "./policy.js";

/**
 * Owner-only (0600) runner log in the private update state directory. The
 * plist's stdio stays /dev/null; the runner opens this file itself, truncates
 * it at the start of each operation and caps it. Lines carry the operation id,
 * refusal reasons before authentication, journal transitions and the outcome,
 * scrubbed of paths and secret-looking values.
 */
export const APPLY_RUNNER_LOG_MAX_BYTES = 256 * 1024;
const MAX_LINE = 512;

export interface ApplyRunnerLog {
  write(message: string): void;
  close(): void;
}

/** Path- and secret-free single line. */
export function scrubRunnerLogMessage(message: string): string {
  // scrubCredentials normalizes escapes and controls before it matches anything.
  return scrubCredentials(message)
    .replace(/\b(Bearer|Basic)\s+(?!<redacted>)\S+/giu, "$1 <redacted>")
    // Absolute paths of two or more segments; a directory segment may hold
    // single spaces ("/home/example/My Projects/checkout"), the last one may not.
    .replace(/\/(?:[A-Za-z0-9._~!$&'()+,;=:@%<>-]+(?: [A-Za-z0-9._~!$&'()+,;=:@%<>-]+)*\/)+[A-Za-z0-9._~!$&'()+,;=:@%<>-]+/gu, "<path>")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_LINE);
}

/** Returns `undefined` (log nothing) when the private state chain or the file is not provably safe. */
export async function openApplyRunnerLog(
  paths: UpdatePaths,
  operationId: string,
  now: () => Date = () => new Date(),
): Promise<ApplyRunnerLog | undefined> {
  try {
    await verifyUpdateStateChain(paths);
  } catch {
    return undefined;
  }
  let fd: number;
  try {
    fd = openSync(
      applyPaths(paths).runnerLogPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
  } catch {
    return undefined;
  }
  try {
    const details = fstatSync(fd);
    // Truncate only after proving the opened file is ours and has no other link.
    if (!details.isFile() || details.nlink !== 1
      || (typeof process.getuid === "function" && details.uid !== process.getuid())) {
      closeSync(fd);
      return undefined;
    }
    fchmodSync(fd, 0o600);
    ftruncateSync(fd, 0);
  } catch {
    closeSync(fd);
    return undefined;
  }
  const id = scrubRunnerLogMessage(operationId).slice(0, 128);
  let written = 0;
  let capped = false;
  let closed = false;
  return {
    write(message) {
      if (closed || capped) return;
      const stamp = now().toISOString();
      let line = `${stamp} ${id} ${scrubRunnerLogMessage(message)}\n`;
      // Reserve exactly the cap marker's own bytes, so the file never exceeds the cap.
      const marker = `${stamp} ${id} log capped\n`;
      if (written + Buffer.byteLength(line) > APPLY_RUNNER_LOG_MAX_BYTES - Buffer.byteLength(marker)) {
        line = marker;
        capped = true;
      }
      try {
        written += writeSync(fd, line);
      } catch {
        capped = true;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try { closeSync(fd); } catch { /* best effort */ }
    },
  };
}
