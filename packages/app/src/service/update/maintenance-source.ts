import { lstat, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";

import { readUpdateHold } from "./apply-hold.js";
import { readBuildAttestation, workspaceRootForControllerCli } from "./install.js";
import { isErrno, updatePaths } from "./policy.js";

type MaintenanceSource =
  | { readonly kind: "unavailable" }
  | { readonly kind: "unguarded"; readonly cliPath: string }
  | {
      readonly kind: "checkout";
      readonly cliPath: string;
      readonly fingerprint: string;
      readonly readFingerprint: () => Promise<string | undefined>;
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
    if (lexicalCheckout !== undefined || isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) {
      return { kind: "unavailable" };
    }
    throw error;
  }
  const checkoutRoot = await workspaceRootForControllerCli(canonicalCli);
  if (checkoutRoot === undefined) {
    return lexicalCheckout === undefined ? { kind: "unguarded", cliPath } : { kind: "unavailable" };
  }
  const paths = updatePaths(homeDir);
  const readFingerprint = async (): Promise<string | undefined> => {
    try {
      if (!(await lstat(cliPath)).isFile() || await realpath(cliPath) !== canonicalCli) return undefined;
      const hold = await readUpdateHold(paths, checkoutRoot);
      if (hold.state === "present" || hold.state === "unreadable") return undefined;
      const build = (await readBuildAttestation(checkoutRoot)).fingerprint;
      if (build === undefined) return undefined;
      const after = await readUpdateHold(paths, checkoutRoot);
      if (hold.state !== after.state || hold.fingerprint !== after.fingerprint) return undefined;
      return `${build}:${after.fingerprint ?? "absent"}`;
    } catch {
      return undefined;
    }
  };
  const fingerprint = await readFingerprint();
  return fingerprint === undefined
    ? { kind: "unavailable" }
    : { kind: "checkout", cliPath, fingerprint, readFingerprint };
}
