import { lstat, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";

import { readUpdateHold } from "./apply-hold.js";
import { readBuildAttestation, workspaceRootForControllerCli } from "./install.js";
import { isErrno, updatePaths } from "./policy.js";

export type CheckoutSourceBlockReason = "controller CLI unavailable" | "build marker missing" | "build marker unsafe"
  | "build marker malformed" | "build lock present" | "update hold present" | "update hold unreadable"
  | "update hold changed during inspection" | "checkout changed during staging" | "checkout identity unreadable";

export type CheckoutSourceCheck =
  | { readonly fingerprint: string; readonly reason?: never }
  | { readonly fingerprint?: never; readonly reason: CheckoutSourceBlockReason };

type MaintenanceSource =
  | { readonly kind: "unavailable"; readonly reason?: CheckoutSourceBlockReason }
  | { readonly kind: "unguarded"; readonly cliPath: string }
  | {
      readonly kind: "checkout";
      readonly cliPath: string;
      readonly fingerprint: string;
      readonly readCheckout: () => Promise<CheckoutSourceCheck>;
    };

/** Only source checkout controllers participate in the build/hold protocol. */
export async function inspectMaintenanceSource(controllerCli: string, homeDir: string): Promise<MaintenanceSource> {
  const cliPath = resolve(controllerCli);
  const lexicalCheckout = await workspaceRootForControllerCli(cliPath);
  let canonicalCli: string;
  try {
    await stat(cliPath);
    canonicalCli = await realpath(cliPath);
  } catch (error) {
    if (lexicalCheckout !== undefined) return { kind: "unavailable", reason: "controller CLI unavailable" };
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) {
      return { kind: "unavailable" };
    }
    throw error;
  }
  const checkoutRoot = await workspaceRootForControllerCli(canonicalCli);
  if (checkoutRoot === undefined) {
    return lexicalCheckout === undefined ? { kind: "unguarded", cliPath } : { kind: "unavailable", reason: "controller CLI unavailable" };
  }
  const paths = updatePaths(homeDir);
  const readCheckout = async (): Promise<CheckoutSourceCheck> => {
    try {
      if (!(await lstat(cliPath)).isFile() || await realpath(cliPath) !== canonicalCli) {
        return { reason: "controller CLI unavailable" };
      }
      const hold = await readUpdateHold(paths, checkoutRoot);
      if (hold.state === "present") return { reason: "update hold present" };
      if (hold.state === "unreadable") return { reason: "update hold unreadable" };
      const build = await readBuildAttestation(checkoutRoot);
      if (build.fingerprint === undefined) {
        const reason = build.attestation.state === "unattested" ? build.attestation.reason : "unsafe";
        return { reason: reason === "building" ? "build lock present" : `build marker ${reason}` };
      }
      const after = await readUpdateHold(paths, checkoutRoot);
      if (after.state === "present") return { reason: "update hold present" };
      if (after.state === "unreadable") return { reason: "update hold unreadable" };
      if (hold.state !== after.state || hold.fingerprint !== after.fingerprint) return { reason: "update hold changed during inspection" };
      return { fingerprint: `${build.fingerprint}:${after.fingerprint ?? "absent"}` };
    } catch {
      return { reason: "controller CLI unavailable" };
    }
  };
  const first = await readCheckout();
  return first.fingerprint === undefined
    ? { kind: "unavailable", reason: first.reason }
    : { kind: "checkout", cliPath, fingerprint: first.fingerprint, readCheckout };
}
