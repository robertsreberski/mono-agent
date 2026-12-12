/**
 * The app-owned shared-browser tools, recognised by exact name.
 *
 * `@mono-agent/app` serves them from its request-scoped MCP server
 * `mono-agent-shared-browser`; the runtime reports them either bare (the
 * app-owned alias) or as `mcp__mono-agent-shared-browser__<Tool>`. Anything
 * else, including another server's tool that happens to be called `Browser`,
 * is not one of them. Dependency-free: the console's webapp imports it too.
 */
export const SHARED_BROWSER_SERVER = "mono-agent-shared-browser";

export type SharedBrowserToolKind = "Browser" | "BrowserStatus" | "BrowserHandoff";

const KINDS: readonly SharedBrowserToolKind[] = ["Browser", "BrowserStatus", "BrowserHandoff"];

export function sharedBrowserToolKind(toolName: string | undefined): SharedBrowserToolKind | undefined {
  if (toolName === undefined) return undefined;
  const prefix = `mcp__${SHARED_BROWSER_SERVER}__`;
  const name = toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
  return KINDS.find((kind) => kind === name);
}
