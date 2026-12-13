import type { MonoAgentConfig } from "@mono-agent/config";
import type { ConversationHarnessRuntimeOptionsExtension, ConversationHarnessRuntimeOptionsInput } from "@mono-agent/conversation";

import { computerDispatchPending, computerEntryArmed, computerExposure, type ComputerExposure } from "../channels/browser-intent.js";
import { COMPUTER_USE_SERVER_NAME, computerUseServerSpec } from "../host/computer-use.js";

/**
 * Built-in desktop tools on the web operator responder, decided per request.
 *
 * Non-web operator clients keep the configured server exactly as before. A
 * web turn gets it only through its own bound Use Computer dispatch (see
 * {@link createComputerUseDispatchBinding}); otherwise the server is never
 * started and the turn only carries a short host fact. This is tool exposure,
 * not OS or shell enforcement.
 */
export function createComputerUseRuntimeExtension(options: {
  readonly config: MonoAgentConfig;
  readonly env?: NodeJS.ProcessEnv;
  readonly onWarning?: (message: string) => void;
  /** Test seam; production uses the operator dispatch registry. */
  readonly exposure?: (metadata: Record<string, unknown> | undefined) => ComputerExposure;
}): (input: ConversationHarnessRuntimeOptionsInput) => ConversationHarnessRuntimeOptionsExtension {
  return ({ request }) => {
    if (options.config.tools.computerUse === undefined) return {};
    const exposure = (options.exposure ?? computerExposure)(request.metadata);
    if (exposure === "configured") {
      const spec = computerUseServerSpec(options.config, options.onWarning, options.env);
      return spec === undefined ? {} : { runtimeOptions: { mcpServers: { [COMPUTER_USE_SERVER_NAME]: spec } } };
    }
    // Admission adds the server separately, once its dispatch is bound; a
    // selected message still binding gets no interim "not selected" fact. An
    // armed neutral message states its own fact (see agent-entry.ts).
    if (exposure === "admitted" || computerDispatchPending(request.metadata) || computerEntryArmed(request.metadata)) return {};
    const web = request.metadata?.web as Record<string, unknown> | undefined;
    const ownerTurn = request.metadata?.source === "web" && web?.trigger === undefined && typeof web?.userMessageId === "string";
    return ownerTurn ? { runtimeOptions: { hostCapabilities: { [COMPUTER_USE_SERVER_NAME]: { available: false, reason: "not_selected_for_this_message" } } } } : {};
  };
}

/** The Use Computer half of a bound v2 dispatch. A missing driver refuses the
 * message; a driver that does not start or list stops the run before inference. */
export function createComputerUseDispatchBinding(options: {
  readonly config: MonoAgentConfig;
  readonly env?: NodeJS.ProcessEnv;
}): (input: ConversationHarnessRuntimeOptionsInput) => Promise<ConversationHarnessRuntimeOptionsExtension> {
  return async () => {
    const spec = computerUseServerSpec(options.config, undefined, options.env);
    if (spec === undefined) throw new Error("Desktop control is not configured or its driver was not found.");
    return { runtimeOptions: {
      mcpServers: { [COMPUTER_USE_SERVER_NAME]: spec },
      requiredMcpTools: { [COMPUTER_USE_SERVER_NAME]: [] },
      hostCapabilities: { [COMPUTER_USE_SERVER_NAME]: { available: true } },
    } };
  };
}
