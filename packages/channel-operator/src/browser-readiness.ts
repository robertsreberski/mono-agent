/** Prerequisites only. No shell text, paths, output, endpoints or relay authority cross this boundary. */
export interface BrowserReadiness {
  readonly version: 1;
  readonly cli: { readonly state: "compatible" | "old"; readonly version: string }
    | { readonly state: "not_checked" | "missing" | "failed" | "unverified" | "timeout" | "busy" | "unsupported" };
  readonly policy: { readonly browser: boolean; readonly commands: boolean; readonly status: boolean; readonly handoff: boolean };
  readonly sandbox: { readonly state: "off" | "native" | "unavailable" | "not_checked"; readonly sharedLoopback: boolean; readonly isolatedNetwork: boolean };
}

export interface BrowserReadinessOperator {
  readonly sourceId: string;
  check(signal: AbortSignal): Promise<BrowserReadiness>;
}

function fields(value: unknown, keys: string): Record<string, unknown> {
  const names = keys.split(" ");
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== names.length || names.some(name => !Object.hasOwn(value, name))) invalid();
  return value as Record<string, unknown>;
}
function invalid(): never { throw new Error("Invalid browser prerequisite report."); }
function flag(value: unknown): boolean { return typeof value === "boolean" ? value : invalid(); }

/** Validate at both ends of the operator hop, including the version verdict. */
export function parseBrowserReadiness(value: unknown): BrowserReadiness & { process: { pid: number; startedAt: string } } {
  const body = fields(value, "cli policy process sandbox version");
  const { pid, startedAt } = fields(body.process, "pid startedAt");
  if (body.version !== 1 || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0
    || typeof startedAt !== "string" || !Number.isFinite(Date.parse(startedAt)) || new Date(startedAt).toISOString() !== startedAt) invalid();
  const p = fields(body.policy, "browser commands handoff status");
  const policy = { browser: flag(p.browser), commands: flag(p.commands), status: flag(p.status), handoff: flag(p.handoff) };
  const s = fields(body.sandbox, "isolatedNetwork sharedLoopback state");
  if (s.state !== "off" && s.state !== "native" && s.state !== "unavailable" && s.state !== "not_checked") invalid();
  const sandbox: BrowserReadiness["sandbox"] = { state: s.state, sharedLoopback: flag(s.sharedLoopback), isolatedNetwork: flag(s.isolatedNetwork) };
  const versioned = Object.hasOwn(body.cli ?? {}, "version");
  const { state, version } = fields(body.cli, versioned ? "state version" : "state");
  let cli: BrowserReadiness["cli"];
  if (state === "compatible" || state === "old") {
    if (!policy.browser || !policy.commands || (sandbox.state !== "off" && sandbox.state !== "native")
      || typeof version !== "string" || browserVersionState(version) !== state) invalid();
    cli = { state, version };
  } else {
    if (versioned || (state !== "not_checked" && state !== "missing" && state !== "failed" && state !== "unverified"
      && state !== "timeout" && state !== "busy" && state !== "unsupported")) invalid();
    cli = { state };
  }
  return { version: 1, process: { pid, startedAt }, policy, sandbox, cli };
}

/** Same stable floor as WebFetch; unfamiliar major versions need review. */
export function browserVersionState(version: string): "old" | "compatible" | "unverified" {
  const parts = /^0\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/u.exec(version);
  if (!parts) return "unverified";
  return Number(parts[1]) > 33 || (Number(parts[1]) === 33 && Number(parts[2]) >= 1) ? "compatible" : "old";
}
