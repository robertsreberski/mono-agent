import type { RunningBuildEvidence } from "./apply-preflight.js";
import { readWebRecordBinding } from "./host-update.js";
import type { HostUpdateEnvironment } from "./host-update.js";

interface LiveBuildProbes {
  readonly consoleBuild?: () => Promise<RunningBuildEvidence | undefined>;
  readonly agentBuild?: (label: string) => Promise<RunningBuildEvidence | undefined>;
}

/**
 * Read-only running-build evidence the inventory lacks: the console's served
 * build (its `/api/v1/bootstrap`, with source provenance) and, for agents
 * with a private trace registry, the manifest in that registry.
 */
export function defaultLiveBuildProbes(env: HostUpdateEnvironment): LiveBuildProbes {
  if (env.platform !== "darwin") return {};
  return {
    consoleBuild: async () => {
      const binding = await readWebRecordBinding(env.homeDir);
      if (binding?.host === undefined || binding.port === undefined) return undefined;
      const { fetchConsoleServedBuild } = await import("./apply-runner.js");
      return await fetchConsoleServedBuild(binding.host, binding.port);
    },
    agentBuild: async (label) => {
      const [{ agentRunningState }, { makeLaunchctlRunner }] = await Promise.all([
        import("./apply-cutover-lifecycle.js"),
        import("../launchd/launchd.js"),
      ]);
      const state = await agentRunningState({
        runner: makeLaunchctlRunner(), uid: env.uid, homeDir: env.homeDir,
        globalSources: async () => await env.inventory?.traceSources?.(),
      }, label);
      return state.state === "running" ? state.build : undefined;
    },
  };
}
