import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

export const MANAGED_SRT_PACKAGE = "@anthropic-ai/sandbox-runtime";
export const MANAGED_SRT_VERSION = "0.0.64";
export const MANAGED_SRT_LOCK_SHA256 = "e1963c69046ef2bc833b85ecad6749c3af68c08eeca2d9232b76ea23f3705ab5";
export const MANAGED_SRT_TREE_SHA256 = "a61ed4a4a41759af2d1901e7981508b9aae0bc2704b08ad24cdd8613aaaa11f1";
export const MANAGED_SRT_MARKER = ".mono-agent-srt.json";

export interface ManagedSrtMarker<TreeSha256 extends string = typeof MANAGED_SRT_TREE_SHA256> {
  readonly schemaVersion: 2;
  readonly package: typeof MANAGED_SRT_PACKAGE;
  readonly version: typeof MANAGED_SRT_VERSION;
  readonly lockSha256: typeof MANAGED_SRT_LOCK_SHA256;
  readonly cliSha256: string;
  readonly packageJsonSha256: string;
  readonly treeSha256: TreeSha256;
}

export function managedSrtInstallRoot(input: {
  readonly cacheRoot?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
} = {}): string {
  const cacheRoot = input.cacheRoot ?? managedSrtCacheRoot(input);
  return resolve(cacheRoot, "mono-agent", "tools", "srt", MANAGED_SRT_VERSION, MANAGED_SRT_LOCK_SHA256);
}

export function managedSrtCacheRoot(input: {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
} = {}): string {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const xdg = env.XDG_CACHE_HOME?.trim();
  if (xdg !== undefined && xdg.length > 0 && isAbsolute(xdg)) {
    return resolve(xdg);
  }
  const homeDir = input.homeDir ?? homedir();
  return platform === "darwin"
    ? resolve(homeDir, "Library", "Caches")
    : resolve(homeDir, ".cache");
}
