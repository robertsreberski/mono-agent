import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";

import { readBoundedOwnerOnlyFile } from "../../durable-state/private-files.js";
import { isErrno, verifyUpdateStateChain } from "./policy.js";
import type { UpdatePaths } from "./policy.js";
import type { UpdateHoldState } from "./types.js";

const HOLD_SCHEMA = "mono-agent.update-apply-hold.v1";
const MAX_HOLD_BYTES = 8_192;

/** Read only; no expiry or stale-owner recovery. */
export async function readUpdateHold(paths: UpdatePaths, canonicalCheckout?: string): Promise<{
  readonly state: UpdateHoldState;
  readonly fingerprint?: string;
}> {
  let before;
  try {
    await verifyUpdateStateChain(paths);
    before = await lstat(paths.holdPath, { bigint: true });
  } catch (error) {
    return { state: isErrno(error, "ENOENT") ? "absent" : "unreadable" };
  }

  try {
    const text = await readBoundedOwnerOnlyFile(paths.holdPath, MAX_HOLD_BYTES, "Update apply hold");
    await verifyUpdateStateChain(paths);
    const after = await lstat(paths.holdPath, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
      || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return { state: "unreadable" };
    const value = JSON.parse(text) as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return { state: "unreadable" };
    const hold = value as Record<string, unknown>;
    const { schema, checkoutPath, operationId, createdAt } = hold;
    if (Object.keys(hold).length !== 4 || schema !== HOLD_SCHEMA
      || typeof checkoutPath !== "string" || !isAbsolute(checkoutPath) || resolve(checkoutPath) !== checkoutPath
      || /[\u0000-\u001f\u007f]/u.test(checkoutPath)
      || typeof operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(operationId)
      || typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))
      || new Date(Date.parse(createdAt)).toISOString() !== createdAt) return { state: "unreadable" };
    if (checkoutPath === canonicalCheckout) return { state: "present" };
    if (!await isOtherCheckoutPath(checkoutPath)) return { state: "unreadable" };
    return {
      state: "other-checkout",
      fingerprint: createHash("sha256")
        .update(`${before.dev}:${before.ino}:${before.mtimeNs}:${before.ctimeNs}:`)
        .update(text).digest("hex"),
    };
  } catch {
    return { state: "unreadable" };
  }
}

/** Accept a removed checkout, but not an alias, even one with a missing target. */
async function isOtherCheckoutPath(checkoutPath: string): Promise<boolean> {
  for (let path = checkoutPath; ; path = dirname(path)) {
    try {
      const details = await lstat(path);
      return !details.isSymbolicLink() && (path !== checkoutPath || details.isDirectory())
        && await realpath(path) === path;
    } catch (error) {
      if ((!isErrno(error, "ENOENT") && !isErrno(error, "ENOTDIR")) || dirname(path) === path) return false;
    }
  }
}
