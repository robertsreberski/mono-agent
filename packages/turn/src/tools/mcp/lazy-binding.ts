// Host-only, inert binding for a built-in computer-use server that one run may
// start on first use, after the host authorizes it.
//
// The binding carries no command, path or spec: `enter` resolves the server
// spec only once the host admitted activation. Anything that is not an object
// minted here (a copy, a stripped, serialized or rebuilt value) is ignored and
// never falls back to an eager connection.

/** The host's per-run activation hooks. Each may throw to refuse. */
export interface LazyMcpActivation {
  /** Authorize activation and return the stdio server spec. Called once per run. */
  enter(signal: AbortSignal): Promise<Readonly<Record<string, unknown>>>;
  /** The server started and listed; confirm it before any action. */
  confirm(signal: AbortSignal): Promise<void>;
  /** Before every action, the first one included. */
  gate(signal: AbortSignal): Promise<void>;
  /**
   * Final for the binding: preparation failed after `enter`, or the started
   * server closed (the run or attempt ended, or the driver exited). Release
   * what the host started. May be called more than once. Never throws.
   */
  abandon(reason: string): void;
}

/** Opaque handle. Only its identity matters. */
export interface LazyMcpBinding { readonly kind: "lazy-mcp-binding" }

const activations = new WeakMap<object, LazyMcpActivation>();

/** Mint a binding for one request. Every hook must be a function. */
export function createLazyMcpBinding(activation: LazyMcpActivation): LazyMcpBinding {
  const { enter, confirm, gate, abandon } = activation;
  if (![enter, confirm, gate, abandon].every((hook) => typeof hook === "function")) {
    throw new TypeError("A lazy MCP binding needs enter, confirm, gate and abandon hooks.");
  }
  const binding: LazyMcpBinding = Object.freeze({ kind: "lazy-mcp-binding" as const });
  activations.set(binding, Object.freeze({
    enter: (signal: AbortSignal) => enter.call(activation, signal),
    confirm: (signal: AbortSignal) => confirm.call(activation, signal),
    gate: (signal: AbortSignal) => gate.call(activation, signal),
    abandon: (reason: string) => { try { abandon.call(activation, reason); } catch { /* best-effort */ } },
  }));
  return binding;
}

/**
 * The hooks of a binding minted by {@link createLazyMcpBinding}; undefined for
 * anything else. A binding opens at most once: a later run or retry attempt
 * given the same binding never starts a second server.
 */
export function lazyMcpActivation(value: unknown): LazyMcpActivation | undefined {
  return typeof value === "object" && value !== null ? activations.get(value) : undefined;
}
