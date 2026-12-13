import { permissionFailureHint } from "../shared/sandbox-diagnostics.js";
// MCP tool invocation, progress/timeouts and run teardown.
import { createMcpToolPolicyGuard } from "./tool-policy.js";
import { MAX_TOOL_RESULT_BYTES, wrapToolsWithBloatGuard } from "../../agent/tool-bloat.js";
import { connectMcpClient, closeConnectedMcpClient } from "./connection.js";
import { objectSchema } from "../shared/tool-schema.js";
import { MCP_TEXT_RESULT_LIMIT, MCP_IMAGE_INLINE_MAX_BYTES, normalizeMcpToolParams, coerceMcpContent, mcpContentWasTruncated, compactRawMcpResult, mcpResultRetainsStructuredContent } from "./content.js";
import { DEFAULT_MCP_CALL_MAX_TOTAL_TIMEOUT_MS } from "./timeouts.js";
import { registerMcpAppForToolResult } from "./apps.js";
import { APP_REPLY_PRESENTATION } from "./reply-presentation.js";
import { COMPUTER_USE_MCP_SERVER_NAME, createLazyProgressiveMcpTools, createProgressiveMcpTools, progressiveMcpToolNames, type ProgressiveMcpEntry } from "./progressive.js";
import { lazyMcpActivation, type LazyMcpActivation } from "./lazy-binding.js";

function mcpToolName(serverName: any, toolName: any, reservedNames: any) {
  if (!reservedNames.has(toolName)) return toolName;
  return `mcp__${serverName}__${toolName}`;
}

// Inactivity wall clock around an MCP call. `registerReset` (optional) hands the
// caller a rearm function so tool progress notifications can keep a legitimately
// long call alive; the SDK's maxTotalTimeout stays the hard cap.
function withTimeout(promise: any, timeoutMs: any, signal: any, label: any, registerReset: any) {
  if (signal?.aborted) return Promise.reject(new Error("tool execution aborted"));
  const ms = Number(timeoutMs) || 120000;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timer = new Promise((_: (value: any) => void, reject: (reason?: any) => void) => {
    const arm = () => setTimeout(() => reject(new Error(`${label || "MCP tool"} timed out after ${ms}ms`)), ms);
    timeout = arm();
    registerReset?.(() => {
      clearTimeout(timeout);
      timeout = arm();
    });
  });
  return Promise.race([promise, timer]).finally(() => clearTimeout(timeout));
}

export function initPiMcpTools(mcpConfig: any, reservedNames?: Set<any>, { allowedTools, disallowedTools, limits, mcpCallNoTotalTimeoutTools, cwd, persistArtifact, qaOutputDir, onTruncate, toolPayloadMaxBytes, sandboxPolicy, sandboxEngine, onToolProgress, ctx, mcpApps, onRichOutput, runId, builtinComputerUse, lazyBuiltinComputerUse, }?: { allowedTools?: readonly string[]; disallowedTools?: readonly string[]; limits?: any; mcpCallNoTotalTimeoutTools?: readonly string[]; builtinComputerUse?: boolean; lazyBuiltinComputerUse?: unknown; cwd?: any; persistArtifact?: any; qaOutputDir?: any; onTruncate?: any; toolPayloadMaxBytes?: number; sandboxPolicy?: any; sandboxEngine?: any; onToolProgress?: any; ctx?: any; mcpApps?: any; onRichOutput?: () => void; runId?: string; }): Promise<{ clients: { name: any; client: import("@modelcontextprotocol/sdk/client").Client<{ method: string; params?: { [x: string]: unknown; _meta?: { [x: string]: unknown; progressToken?: string | number; "io.modelcontextprotocol/related-task"?: { taskId: string; }; }; }; }, { method: string; params?: { [x: string]: unknown; _meta?: { [x: string]: unknown; progressToken?: string | number; "io.modelcontextprotocol/related-task"?: { taskId: string; }; }; }; }, { [x: string]: unknown; _meta?: { [x: string]: unknown; progressToken?: string | number; "io.modelcontextprotocol/related-task"?: { taskId: string; }; }; }>; transport: import("@modelcontextprotocol/sdk/client/streamableHttp").StreamableHTTPClientTransport | import("@modelcontextprotocol/sdk/client/sse").SSEClientTransport | import("@modelcontextprotocol/sdk/client/stdio").StdioClientTransport; connectionId: `${string}-${string}-${string}-${string}-${string}`; retainedByMcpApps: boolean; privateCapabilityUrl: boolean; closed: boolean; inFlight: Set<any>; }[]; tools: any[]; warnings: { server: string; message: any; code?: string; type: string; warning_kind: string; }[]; offeredTools: Map<string, Set<string>>; }>;
export async function initPiMcpTools(mcpConfig: any, reservedNames: Set<any> = new Set(), {
  allowedTools,
  disallowedTools = [],
  limits = {},
  mcpCallNoTotalTimeoutTools = [],
  cwd = null,
  persistArtifact = null,
  qaOutputDir = null,
  onTruncate = null,
  toolPayloadMaxBytes = MAX_TOOL_RESULT_BYTES,
  sandboxPolicy = null,
  sandboxEngine = null,
  onToolProgress = null,
  ctx = null,
  mcpApps = null,
  onRichOutput = null,
  runId = null,
  builtinComputerUse = false,
  lazyBuiltinComputerUse = undefined,
}: { allowedTools?: readonly string[]; disallowedTools?: readonly string[]; limits?: any; mcpCallNoTotalTimeoutTools?: readonly string[]; builtinComputerUse?: boolean; lazyBuiltinComputerUse?: unknown; cwd?: any; persistArtifact?: any; qaOutputDir?: any; onTruncate?: any; toolPayloadMaxBytes?: number; sandboxPolicy?: any; sandboxEngine?: any; onToolProgress?: any; ctx?: any; mcpApps?: any; onRichOutput?: (() => void) | null; runId?: string | null } = {}) {
  // The host's built-in computer-use integration is always disclosed through a
  // describe/call pair. Its two documented names are owned for the whole run,
  // whether or not the server connects or lists, and are reserved before any
  // other tool is named so no other server can take them in either sort order.
  // Without the host signal a same-named server is ordinary MCP.
  const progressivePair = builtinComputerUse === true ? progressiveMcpToolNames(COMPUTER_USE_MCP_SERVER_NAME) : undefined;
  if (progressivePair !== undefined && (reservedNames.has(progressivePair.describe) || reservedNames.has(progressivePair.call))) {
    throw new Error(`Built-in computer-use tool names collide with reserved tool names: ${progressivePair.describe}, ${progressivePair.call}.`);
  }
  const clients: any[] = [];
  const tools = [];
  // Host-only lazy built-in server: only a binding minted by the host, only for
  // the built-in name, only when no eager server of that name exists, and only
  // when policy does not already deny it. It never connects here.
  const lazyActivation = progressivePair !== undefined && !Object.hasOwn(mcpConfig || {}, COMPUTER_USE_MCP_SERVER_NAME)
    ? lazyMcpActivation(lazyBuiltinComputerUse) : undefined;
  const lazyDenied = ["*", `mcp__${COMPUTER_USE_MCP_SERVER_NAME}__*`, progressivePair?.describe, progressivePair?.call]
    .some((name) => name !== undefined && disallowedTools.includes(name));
  let lazyPending = lazyActivation !== undefined && !lazyDenied;
  const entries = Object.entries(mcpConfig || {}).sort(([a]: [string, any], [b]: [string, any]) => a < b ? -1 : a > b ? 1 : 0);
  const replyPresentationServers = new Set(entries.filter(([, spec]) =>
    typeof spec === "object" && spec !== null && Object.hasOwn(spec, APP_REPLY_PRESENTATION) && (spec as Record<symbol, unknown>)[APP_REPLY_PRESENTATION] === true,
  ).map(([name]) => name));
  const guards = new Map(entries.map(([name, spec]) => [name, createMcpToolPolicyGuard(spec, name, allowedTools, disallowedTools)]));
  const settled = await Promise.allSettled(entries.map(([name, cfg]: [string, any]) => connectMcpClient(name, cfg, {
    cwd,
    sandboxPolicy,
    sandboxEngine,
    ctx,
    mcpApps,
  })));
  const warnings = [];
  // Source tools each server actually offered to the model this run.
  const offeredTools = new Map<string, Set<string>>();
  const offer = (server: string, names: readonly string[]) => {
    const offered = offeredTools.get(server) ?? new Set<string>();
    for (const name of names) offered.add(name);
    offeredTools.set(server, offered);
  };
  const seen = new Set(reservedNames);
  if (progressivePair !== undefined) {
    seen.add(progressivePair.describe);
    seen.add(progressivePair.call);
  }

  // One MCP tool closure: policy recheck, abort, progress, timeouts, images,
  // truncation and result details. Shared by eager registration and the
  // lazily started built-in server, so both behave the same.
  function makeTool(serverName: string, connected: any, sourceTool: any, listed: any, isAllowed: (name: string) => boolean, name: string, appReplyPresentation: boolean) {
    return {
        name,
        ...(appReplyPresentation ? { [APP_REPLY_PRESENTATION]: true as const } : {}),
        label: sourceTool.title || sourceTool.name,
        description: sourceTool.description || `${serverName}:${sourceTool.name}`,
        parameters: sourceTool.inputSchema || ((sourceTool) as any).input_schema || objectSchema({}),
        async execute(toolCallId: any, params: any, signal: any) {
          if (!isAllowed(sourceTool.name)) throw new Error("MCP tool denied by effective tool policy.");
          if (signal?.aborted) throw new Error("tool execution aborted");
          // OWN this request's abort signal rather than forwarding the caller's
          // directly, so run teardown can cancel the call ON THE WIRE. The SDK
          // turns an abort into `notifications/cancelled`; closing the client
          // only rejects the caller locally (Protocol._onclose) and then
          // SIGTERM/SIGKILLs a stdio child with its request still outstanding —
          // which is how a proxy's upstream work was left dangling in #664.
          const callAbort = new AbortController();
          const forwardAbort = () => callAbort.abort(signal?.reason);
          signal?.addEventListener("abort", forwardAbort, { once: true });
          const inFlight = { controller: callAbort, label: `${serverName}:${sourceTool.name}` };
          connected.inFlight.add(inFlight);
          try {
            return await callMcpTool();
          } finally {
            connected.inFlight.delete(inFlight);
            signal?.removeEventListener("abort", forwardAbort);
          }

          async function callMcpTool() {
          const textLimit = limits.mcpTextLimitChars || MCP_TEXT_RESULT_LIMIT;
          const imageInlineMaxBytes = limits.imageInlineMaxBytes ?? MCP_IMAGE_INLINE_MAX_BYTES;
          const normalizedParams = normalizeMcpToolParams(serverName, sourceTool.name, params || {}, { qaOutputDir, ctx });
          // Measure the MCP round-trip so observability can separate slow MCP
          // servers (e.g. context-example over a SOCKS proxy) from model latency.
          const mcpCallStartMs = Date.now();
          // The MCP SDK's per-request timeout defaults to 60s (DEFAULT_REQUEST_TIMEOUT_MSEC),
          // which would fire -32001 well before the outer withTimeout wall-clock cap — fatal for
          // in-process tools that run a whole agent turn (e.g. notify_conversation delivery).
          // Pass it explicitly so the SDK request timeout matches our cap instead of pre-empting it.
          const mcpCallTimeoutMs = limits.mcpCallTimeoutMs || 120000;
          // Inactivity vs total: mcpCallTimeoutMs is reset by every progress
          // notification. A host may exempt one exact server:tool lifecycle
          // from the total cap; abort and the resettable inactivity cap remain.
          const mcpCallMaxTotalTimeoutMs = Math.max(
            limits.mcpCallMaxTotalTimeoutMs || DEFAULT_MCP_CALL_MAX_TOTAL_TIMEOUT_MS,
            mcpCallTimeoutMs,
          );
          const hasTotalTimeout = !mcpCallNoTotalTimeoutTools.includes(`${serverName}:${sourceTool.name}`);
          // The SDK only attaches a progressToken (and thus honors
          // resetTimeoutOnProgress) when an onprogress callback is present, so one
          // is always attached: it rearms the outer wall clock and optionally
          // surfaces the notification to the host.
          let resetInactivityTimeout: (() => void) | null = null;
          const onprogress = (progress: any) => {
            resetInactivityTimeout?.();
            onToolProgress?.({
              type: "tool_progress",
              server: serverName,
              tool: sourceTool.name,
              toolCallId,
              ...(progress?.progress === undefined ? {} : { progress: progress.progress }),
              ...(progress?.total === undefined ? {} : { total: progress.total }),
              ...(progress?.message === undefined ? {} : { message: progress.message }),
            });
          };
          const request = connected.client.callTool(
            { name: sourceTool.name, arguments: normalizedParams || {} },
            undefined,
            // Forward the abort signal too, so a cancelled/timed-out call also cancels the
            // in-flight MCP request on the wire (otherwise the SDK keeps awaiting until its own
            // timeout, and an in-process loopback turn could post late after the bridge rejected).
            {
              timeout: mcpCallTimeoutMs,
              resetTimeoutOnProgress: true,
              ...(hasTotalTimeout ? { maxTotalTimeout: mcpCallMaxTotalTimeoutMs } : {}),
              signal: callAbort.signal,
              onprogress,
            },
          ).catch((error: any) => {
            if (connected.privateCapabilityUrl) {
              throw new Error("Private request-scoped MCP tool call failed.");
            }
            const hint = connected.localSandbox === undefined ? "" : permissionFailureHint(ctx, error, connected.localSandbox);
            if (hint && error instanceof Error) {
              try { error.message += hint; } catch { /* Preserve immutable transport errors. */ }
            }
            throw error;
          });
          const out = await withTimeout(
            request,
            mcpCallTimeoutMs,
            callAbort.signal,
            `${serverName}:${sourceTool.name}`,
            (reset: any) => {
              resetInactivityTimeout = reset;
            },
          );
          const mcpCallDurationMs = Date.now() - mcpCallStartMs;
          if (mcpApps) {
            await registerMcpAppForToolResult({
              mcpApps,
              onRichOutput,
              runId,
              serverName,
              connected,
              sourceTool,
              listedTools: (listed.tools || []).filter((tool: any) => isAllowed(tool.name)),
              toolCallId,
              toolInput: normalizedParams || {},
              toolResult: out,
            });
          }
          const imageTruncations: { original_bytes?: unknown; saved_paths?: string[] }[] = [];
          const hint = (() => {
            if (!(out?.isError === true && connected.localSandbox !== undefined)) return "";
            const originalText = Array.isArray(out?.content) ? out.content.flatMap((part: { type?: string; text?: unknown }) =>
              part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n") : "";
            return permissionFailureHint(ctx, originalText, connected.localSandbox);
          })();
          const content = await coerceMcpContent(out, {
              textLimit,
              imageInlineMaxBytes,
              persistArtifact,
              toolName: name,
              toolUseId: toolCallId,
              onTruncate: (event: any) => {
                imageTruncations.push(event);
                onTruncate?.(event);
              },
            });
          if (hint) content.push({ type: "text", text: hint.trim() });
          const retainStructured = mcpResultRetainsStructuredContent(out, connected.privateCapabilityUrl === true);
          return {
            content,
            details: {
              server: serverName,
              tool: sourceTool.name,
              // pi-agent-core treats a resolved execute() call as successful.
              // Preserve the MCP protocol's explicit error bit in details so
              // the harness after-tool hook can replace that default without
              // throwing away the bounded content or structuredContent below.
              ...(out?.isError === true ? { mcp_result_is_error: true } : {}),
              mcp_call_duration_ms: mcpCallDurationMs,
              result_truncated: mcpContentWasTruncated(out, { textLimit }) || imageTruncations.length > 0,
              // An app-owned request-scoped tool may keep its small structured
              // outcome when the raw payload (page text, an image) is compacted.
              raw: compactRawMcpResult(out, { retainStructuredContent: retainStructured }),
              ...(retainStructured ? { structured_content_retained: true } : {}),
              ...(imageTruncations.length ? {
                tool_payload_truncated: true,
                tool_payload_original_bytes: imageTruncations.reduce((sum: any, event: any) => sum + (Number(event.original_bytes) || 0), 0),
                tool_payload_saved_paths: imageTruncations.flatMap((event: any) => event.saved_paths || []),
              } : {}),
            },
          };
          }
        },
    };
  }

  // Opens the built-in server only after the host's `enter`, with the same
  // sandboxed connection, policy guard and tool closures as eager servers.
  // A run that closes meanwhile still closes the client: it joins `clients`
  // before listing, and an aborted call closes it itself.
  function lazyComputerUseTools(activation: LazyMcpActivation) {
    const serverName = COMPUTER_USE_MCP_SERVER_NAME;
    return createLazyProgressiveMcpTools(serverName, {
      gate: (signal) => activation.gate(signal),
      open: async (signal) => {
        let connected: any;
        try {
          // One start per binding: a retry attempt or later run never spawns a second driver.
          if (openedLazyActivations.has(activation)) throw new Error("it already started once for this response and does not restart.");
          openedLazyActivations.add(activation);
          const spec = await activation.enter(signal);
          if (spec === null || typeof spec !== "object" || typeof spec.command !== "string" || spec.command.length === 0) {
            throw new Error("The host returned no desktop driver.");
          }
          signal.throwIfAborted();
          // Cancellation while connecting stops waiting; a late connection is closed, never used.
          const connecting = connectMcpClient(serverName, spec, { cwd, sandboxPolicy, sandboxEngine, ctx, mcpApps });
          connected = await untilAborted(connecting, signal, (late) => closeConnectedMcpClient(late, 5000));
          clients.push(connected);
          // The driver exiting or the run closing it ends access for the rest of the response.
          const previousOnClose = connected.client.onclose;
          connected.client.onclose = () => {
            try { previousOnClose?.(); } finally { activation.abandon("The desktop driver closed."); }
          };
          signal.throwIfAborted();
          const listed = await connected.client.listTools(undefined, { signal });
          signal.throwIfAborted();
          const isAllowed = createMcpToolPolicyGuard(spec, serverName, allowedTools, disallowedTools);
          const sourceTools = [...(listed?.tools || [])].sort((a: any, b: any) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
            .filter((tool: any) => isAllowed(tool.name));
          if (sourceTools.length === 0) throw new Error("The desktop driver offered no allowed tools.");
          const opened = {
            isAllowed,
            entries: sourceTools.map((sourceTool: any) => ({ sourceName: sourceTool.name as string,
              tool: makeTool(serverName, connected, sourceTool, listed, isAllowed, sourceTool.name, false) as any })),
          };
          await activation.confirm(signal);
          return opened;
        } catch (error) {
          activation.abandon(error instanceof Error ? error.message : String(error));
          if (connected !== undefined) await closeConnectedMcpClient(connected, 5000);
          throw new Error(`Use Computer is unavailable for this response: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    }, {
      describe: "Desktop control, off until you need it: the first call starts it for this response and the user sees that you started it.",
      call: "Run one desktop control tool.",
    });
  }

  // Phase 1: collect connected clients in entry order (so tool registration is
  // deterministic) and record connect failures.
  const connectedList = [];
  for (const [index, result] of settled.entries()) {
    const serverName = entries[index]?.[0]!;
    if (result.status !== "fulfilled") {
      warnings.push({
        type: "runtime_warning",
        warning_kind: "mcp_init_failed",
        ...(result.reason?.code === "sandbox_denied" || result.reason?.code === "EPERM" ? { code: result.reason.code } : {}),
        server: serverName,
        message: result.reason?.message || String(result.reason),
      });
      continue;
    }
    clients.push(result.value);
    connectedList.push({ serverName, connected: result.value });
  }

  // Phase 2: list tools from every connected server CONCURRENTLY (previously
  // serial, adding ~Nx the slowest listTools to turn startup, painful over a
  // SOCKS proxy). Results are awaited in entry order to keep registration stable.
  const listings = await Promise.all(connectedList.map(async ({ serverName, connected }: { serverName: string; connected: Awaited<ReturnType<typeof connectMcpClient>> }) => {
    try {
      return { serverName, connected, listed: await connected.client.listTools() };
    } catch (err: any) {
      return { serverName, connected, error: err };
    }
  }));

  for (const { serverName, connected, listed, error } of listings) {
    if (lazyPending && COMPUTER_USE_MCP_SERVER_NAME < serverName) {
      lazyPending = false;
      tools.push(...lazyComputerUseTools(lazyActivation!));
    }
    if (error) {
      warnings.push({
        type: "runtime_warning",
        warning_kind: "mcp_list_tools_failed",
        server: serverName,
        message: connected.privateCapabilityUrl
          ? "Private request-scoped MCP server did not expose its tools."
          : error?.message || String(error),
      });
      continue;
    }

    const appReplyPresentation = replyPresentationServers.has(serverName);
    // Progressive servers build the same per-tool closures and reserve the
    // same names as eager registration, so other servers keep their names and
    // collision prefixes; only the declarations the model sees differ.
    const progressiveEntries: ProgressiveMcpEntry[] | undefined = progressivePair !== undefined && serverName === COMPUTER_USE_MCP_SERVER_NAME ? [] : undefined;
    const isAllowed = guards.get(serverName)!;
    for (const sourceTool of [...(listed!.tools || [])].sort((a: { inputSchema: { [x: string]: unknown; type: "object"; properties?: Record<string, object> | undefined; required?: string[] | undefined; }; name: string; description?: string | undefined; outputSchema?: { [x: string]: unknown; type: "object"; properties?: Record<string, object> | undefined; required?: string[] | undefined; } | undefined; annotations?: { title?: string | undefined; readOnlyHint?: boolean | undefined; destructiveHint?: boolean | undefined; idempotentHint?: boolean | undefined; openWorldHint?: boolean | undefined; } | undefined; execution?: { taskSupport?: "optional" | "required" | "forbidden" | undefined; } | undefined; _meta?: Record<string, unknown> | undefined; icons?: { src: string; mimeType?: string | undefined; sizes?: string[] | undefined; theme?: "light" | "dark" | undefined; }[] | undefined; title?: string | undefined; }, b: { inputSchema: { [x: string]: unknown; type: "object"; properties?: Record<string, object> | undefined; required?: string[] | undefined; }; name: string; description?: string | undefined; outputSchema?: { [x: string]: unknown; type: "object"; properties?: Record<string, object> | undefined; required?: string[] | undefined; } | undefined; annotations?: { title?: string | undefined; readOnlyHint?: boolean | undefined; destructiveHint?: boolean | undefined; idempotentHint?: boolean | undefined; openWorldHint?: boolean | undefined; } | undefined; execution?: { taskSupport?: "optional" | "required" | "forbidden" | undefined; } | undefined; _meta?: Record<string, unknown> | undefined; icons?: { src: string; mimeType?: string | undefined; sizes?: string[] | undefined; theme?: "light" | "dark" | undefined; }[] | undefined; title?: string | undefined; }) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (!isAllowed(sourceTool.name)) continue;
      const name = mcpToolName(serverName, sourceTool.name, seen);
      if (seen.has(name)) continue;
      seen.add(name);
      const tool = makeTool(serverName, connected, sourceTool, listed!, isAllowed, name, appReplyPresentation);
      if (progressiveEntries === undefined) {
        tools.push(tool);
        offer(serverName, [sourceTool.name]);
      } else progressiveEntries.push({ sourceName: sourceTool.name, tool });
    }
    if (progressiveEntries !== undefined && progressiveEntries.length > 0) {
      tools.push(...createProgressiveMcpTools(serverName, progressiveEntries, isAllowed));
      offer(serverName, progressiveEntries.map(entry => entry.sourceName));
    }
  }
  if (lazyPending) tools.push(...lazyComputerUseTools(lazyActivation!));
  return {
    clients,
    tools: wrapToolsWithBloatGuard(tools, {
      persistArtifact,
      maxBytes: toolPayloadMaxBytes,
      onTruncate,
    }),
    warnings,
    offeredTools,
  };
}

/** Activations that already opened once; see `lazyMcpActivation`. */
const openedLazyActivations = new WeakSet<LazyMcpActivation>();

/** Resolve with `work`, or reject on abort; a result arriving after the abort goes to `discard`. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal, discard: (late: T) => unknown): Promise<T> {
  if (signal.aborted) {
    void work.then(discard, () => undefined);
    return Promise.reject(signal.reason ?? new Error("aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      void work.then(discard, () => undefined);
      reject(signal.reason ?? new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then((value) => {
      signal.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      resolve(value);
    }, (error: unknown) => {
      signal.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

export async function closePiMcpClients(clients: any, { timeoutMs = 5000 }: { timeoutMs?: number } = {}): Promise<void> {
  // Close the client first (stop accepting messages) then the transport (tear
  // down I/O), each bounded by a timeout so a hung stdio pipe cannot stall
  // shutdown — a common source of "Connection closed" churn on reconnect.
  await Promise.all((clients || []).map(async (connected: any) => {
    if (connected?.retainedByMcpApps === true) return;
    await closeConnectedMcpClient(connected, timeoutMs);
  }));
}
