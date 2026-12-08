// Injectable sandbox seam.
//
// turn is a provider-agnostic kernel. This module removes its last
// workspace dependency by turning "how commands get sandboxed" into data a
// host hands the kernel, not code the kernel imports. A host constructs a
// `RuntimeSandbox` implementation and passes it to `createRuntime({sandbox})`
// (see runtime/create-runtime.js); every internal tool helper that used to import the sandbox
// implementation directly (bash.js, tools/mcp/connection.js's MCP-stdio launcher,
// web-fetch.js, web-search.js,
// tool-context.js's policy merge) now reads `ctx.sandbox` and calls through
// this interface instead.
//
// `passthroughSandbox` is the zero-dependency default every ToolContext gets
// when no host supplies one (createToolContext in
// ../tools/shared/tool-context.js). Its contract covers both no-injected-sandbox
// paths equally:
//   - No policy at all (both sides of a merge undefined, or a resolved policy
//     that is undefined): every operation is allowed, byte-identical to
//     running with no sandbox implementation installed at all.
//   - A policy IS present and its `mode` demands real enforcement ("native")
//     but nothing was injected to actually enforce it: FAIL CLOSED. This is a
//     deliberate behavior change from before this seam existed (where the
//     real sandbox implementation was bundled in turn and always did
//     the enforcing) — a host that configures a policy without wiring a real
//     RuntimeSandbox implementation used to get silent, unenforced
//     "enforcement"; now it gets a loud, actionable error instead. See
//     MIGRATION.md.
//   - `mergePolicies` still keeps I13's monotonic guarantee (a request-scoped
//     policy can only tighten, never weaken, the host-configured one) for the
//     two axes the passthrough itself inspects (`mode`, `network.mode`). It
//     is deliberately SHALLOW — no readable/writableRoots intersection, no
//     denyWrite union — the real, byte-identical merge algorithm is owned by
//     @mono-agent/turn/host in packages/turn/src/host/sandbox/index.ts
//     (`mergeSandboxPolicies`) and is wired in by every mono-agent host through
//     host/create-runtime.ts.
//
// Real hosts (mono-agent, via @mono-agent/turn/host) inject
// `{mergePolicies: mergeSandboxPolicies, prepareCommand: prepareSandboxedCommand,
// networkAllowsUrl: networkPolicyAllowsUrl}` from packages/turn/src/host/sandbox/index.ts.
// Those exports already conform to this interface exactly, so the injection is a direct pass-through (see host integration's
// host/sandbox/implementation.ts for the thin TS-side adapter that satisfies the seam's
// type shape).

// @ts-check

const SANDBOX_UNAVAILABLE_CODE = "sandbox_unavailable";

/**
 * Plain Error with a `.code`/`.details` shape matching the workspace's
 * CodedError convention (code discriminant + details that echo it, see the
 * contracts package's CodedError) — duplicated here rather than
 * imported, since the kernel must not depend on any workspace package.
 */
class SandboxUnavailableError extends Error {
  declare code: string;
  declare details: Record<string, unknown>;
  constructor(message: string, details: Record<string, unknown> | undefined = {}) {
    super(message);
    this.name = "SandboxUnavailableError";
    this.code = SANDBOX_UNAVAILABLE_CODE;
    this.details = { ...details, code: SANDBOX_UNAVAILABLE_CODE };
  }
}

function isRealSandboxMode(mode: string | undefined): boolean {
  return typeof mode === "string" && mode !== "off";
}

function mergeNetwork(configured: SandboxNetworkPolicyLike | undefined, request: SandboxNetworkPolicyLike | undefined): SandboxNetworkPolicyLike | undefined {
  if (configured === undefined) return request;
  if (request === undefined) return configured;
  // The passthrough only distinguishes "all" (unrestricted) from everything
  // else (restricted); whichever side is NOT "all" tightens the result.
  if (configured.mode === "all" && request.mode === "all") return { mode: "all" };
  return configured.mode === "all" ? request : configured;
}

function mergePolicies(configured: any, request: any): any {
  if (configured === undefined) return request;
  if (request === undefined) return configured;
  // Only two modes exist today ("native" | "off"); "native" tightens over
  // "off" regardless of which side introduced it.
  const configuredIsReal = isRealSandboxMode(configured.mode);
  const requestIsReal = isRealSandboxMode(request.mode);
  const mode = configuredIsReal ? configured.mode : (requestIsReal ? request.mode : (request.mode ?? configured.mode));
  const protectedRoots = [...new Set([
    ...(configured.protectedRoots ?? []),
    ...(request.protectedRoots ?? []),
  ])].sort();
  return {
    ...configured,
    ...request,
    mode,
    network: mergeNetwork(configured.network, request.network),
    protectedRoots,
  };
}

/**
 * Identity command preparation — no sandboxing infrastructure of its own.
 * Fails closed the moment a policy actually demands enforcement, rather than
 * silently returning an unsandboxed command under a policy that looks
 * enforced.
 */
async function prepareCommand({ policy, command }: PrepareSandboxedCommandInput): Promise<PreparedSandboxCommand> {
  if (policy === undefined || !isRealSandboxMode(policy.mode)) {
    return { ...command, args: command.args ?? [], cwd: command.cwd ?? process.cwd(), sandboxed: false };
  }
  throw new SandboxUnavailableError(
    "Sandbox policy requires enforcement (mode !== \"off\") but no RuntimeSandbox implementation is configured. "
      + "Inject a real implementation via createRuntime({sandbox}) (mono-agent hosts get this automatically through "
      + "the agent-runtime/host entrypoint) or relax the policy.",
    { mode: policy.mode, command: command.command },
  );
}

function networkAllowsUrl(policy: any, _url: string): boolean {
  if (policy === undefined) return true;
  // A policy whose mode demands real enforcement must fail closed on network
  // access too when no `network` sub-field was given — an absent `network`
  // is not "all", and this is the passthrough's safety net for hand-built
  // policies from hosts with no real RuntimeSandbox wired in (see module
  // doc's fail-closed rationale, and prepareCommand above for the analogous
  // command-side check this mirrors via isRealSandboxMode).
  if (isRealSandboxMode(policy.mode)) return policy.network?.mode === "all";
  return policy.network === undefined || policy.network.mode === "all";
}

export const passthroughSandbox: RuntimeSandbox = {
  mergePolicies,
  prepareCommand,
  networkAllowsUrl,
};

export type SandboxCommandSpec = {
  command: string;
  args?: ReadonlyArray<string>;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /**
   * Trusted per-command capability.
   */
  allowLocalBinding?: boolean;
};

export type PreparedSandboxCommand = {
  command: string;
  args: ReadonlyArray<string>;
  cwd: string;
  env?: Record<string, string | undefined>;
  allowLocalBinding?: boolean;
  sandboxed: boolean;
  sandboxSettingsPath?: string;
  sandboxSocketTempPath?: string;
  /** Keep host socket storage until an already-spawned transient child closes. */
  bindSandboxSocketLifetime?: (closed: Promise<void>) => void;
  cleanup?: () => Promise<void>;
};

export type SandboxNetworkPolicyLike = {
  mode?: string;
  allowlist?: ReadonlyArray<string>;
};

/**
 * Opaque, host-defined sandbox policy. The kernel itself only ever inspects
 * `mode` (passthroughSandbox's fail-closed check) and `network.mode`
 * (passthroughSandbox's networkAllowsUrl) — every other field (root,
 * readableRoots, writableRoots, denyWrite, ...) is read directly off whatever
 * the injected `mergePolicies` returns by path-resolver.js, and is opaque
 * pass-through data as far as this module is concerned. Real hosts get the
 * full, richly-typed policy from @mono-agent/turn/host
 * (`packages/turn/src/host/sandbox/index.ts`), whose `SandboxPolicy` is a
 * structural superset of this shape.
 * @property protectedRoots Host-internal roots denied for both reads and writes.
 */
export type SandboxPolicy = any;

/**
 * Optional concrete sandboxing backend a caller can hand to `prepareCommand`
 * (matches @mono-agent/turn/host's `SandboxEngine`). Not used by
 * `passthroughSandbox` (see module doc: adapters live in host/sandbox, not
 * the kernel) — documented here only because it is part of the
 * `prepareCommand` input shape real implementations accept.
 */
export type RuntimeSandboxEngine = any;

export type PrepareSandboxedCommandInput = {
  policy?: SandboxPolicy;
  engine?: RuntimeSandboxEngine;
  command: SandboxCommandSpec;
};

/**
 * The injectable sandbox seam. A host constructs one (or reuses
 * `passthroughSandbox`) and passes it to `createRuntime({sandbox})`.
 */
export type RuntimeSandbox = {
  /**
   *   Monotonic tighten-only merge (I13): the result must never allow anything
   *   `configured` alone would have denied.
   */
  mergePolicies: (configured: (SandboxPolicy | undefined), request: (SandboxPolicy | undefined)) => (SandboxPolicy | undefined);
  /**
   *   Resolves a command spec into whatever the underlying process spawner
   *   should actually exec (identity when no enforcement is needed).
   */
  prepareCommand: (input: PrepareSandboxedCommandInput) => Promise<PreparedSandboxCommand>;
  /**
   *   Whether a tool call to `url` is allowed under `policy`.
   */
  networkAllowsUrl: (policy: (SandboxPolicy | undefined), url: string) => boolean;
  /**
   * Optional host-provided extra read-allowed roots beyond the tool
   * context's workspace/repoRoot. Not consumed by any kernel helper today;
   * documented for forward-compatibility with host-side path resolution.
   */
  additionalReadPaths?: ReadonlyArray<string>;
};
