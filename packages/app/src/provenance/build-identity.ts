import { createRequire } from "node:module";

import { parseBuildIdentity, type BuildIdentity } from "@mono-agent/contracts";

import { appPackageVersion } from "../host/package-version.js";
import type { ManagedRuntimeLaunchVerification } from "../service/managed-runtime/types.js";
import { processRuntimeProvenance } from "./process-runtime-provenance.js";

// Capture package-local facts when this process loads the code, not on a poll
// after someone may already have rebuilt (or checked out) the workspace.
const packageBuild = readPackageBuild();

function readPackageBuild(): BuildIdentity | undefined {
  const version = appPackageVersion();
  try {
    const stamp = createRequire(import.meta.url)("../build-identity.json") as Record<string, unknown>;
    const build = parseBuildIdentity({ version, commit: stamp.commit, sourceState: stamp.sourceState });
    if (build?.commit !== undefined && build.sourceState !== undefined) return build;
  } catch {
    // Unstamped and older packages still have a package version.
  }
  return parseBuildIdentity({ version });
}

export async function processBuildIdentity(
  launch?: ManagedRuntimeLaunchVerification,
): Promise<BuildIdentity | undefined> {
  if (packageBuild === undefined) return undefined;
  // A supervised agent already verified its launch binding. Reuse it instead
  // of adding a full closure scan to every supervised restart.
  const runtime = launch ?? await processRuntimeProvenance();
  if (runtime?.packageVersion !== packageBuild.version) return packageBuild;
  return parseBuildIdentity({
    ...packageBuild,
    closureId: runtime.sourceClosureSha256.slice(0, 16),
    nodeAbi: runtime.nodeAbi,
  }) ?? packageBuild;
}
