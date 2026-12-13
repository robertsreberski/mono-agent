import type { MonoAgentConfig } from "@mono-agent/config";

import { acpSessionAuthorizationsRoot } from "../acp/acp-session-store.js";
import { agentArtifactDerivedRoots } from "../artifacts/agent-artifact-paths.js";
import { assertDefaultSessionsRootAdoptable, assertSupportedSessionsRoot } from "../conversation-admin/sessions-root.js";
import { subagentInstancesRoot } from "../subagents/subagent-instances.js";

/**
 * Read-only sessions-root preflight shared by startup composition and doctor.
 * Explicit roots keep their existing checks; the continuous-mode default must
 * also be a recognizable, non-overlapping session store before it is adopted.
 */
export async function assertConfiguredSessionsRootReady(
  config: Pick<MonoAgentConfig, "runtime" | "artifacts" | "subagents" | "memory">,
): Promise<void> {
  const session = config.runtime.session;
  await assertSupportedSessionsRoot(session.root);
  if (session.root === undefined || session.implicitRoot !== true) return;
  const artifacts = config.artifacts.dir;
  await assertDefaultSessionsRootAdoptable(session.root, [
    { label: "runtime.workspace", path: config.runtime.workspace, mayContainRoot: true },
    { label: "artifacts.dir", path: artifacts },
    { label: "durable session/tool history", path: agentArtifactDerivedRoots(artifacts).history },
    { label: "ACP sessions", path: acpSessionAuthorizationsRoot(artifacts) },
    { label: "subagents.instances.root", path: subagentInstancesRoot(config) },
    // A memory root may be the agent directory itself; it only must not sit inside the store.
    { label: "memory.path", path: config.memory?.path, mayContainRoot: true },
  ]);
}
