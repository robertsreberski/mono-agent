import { chmod, link, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** This host's agent-browser native target, or undefined where npm ships none we support. */
export function nativeBrowserTarget(platform: string = process.platform, arch: string = process.arch) {
  if ((platform !== "darwin" && platform !== "linux") || (arch !== "arm64" && arch !== "x64")) return undefined;
  return { binaryName: `agent-browser-${platform}-${arch}`, packageName: `cli-${platform}-${arch}${platform === "linux" ? "-gnu" : ""}` };
}

export interface NpmBrowserLayout {
  readonly prefix: string;
  /** `<prefix>/bin`, the service PATH directory. */
  readonly bin: string;
  /** `<prefix>/bin/agent-browser`, npm's relative bin symlink. */
  readonly entry: string;
  /** The package's own native binary: the symlink's canonical target. */
  readonly native: string;
  /** The same inode's second link inside the nested per-platform package. */
  readonly platformCopy: string;
  readonly packageRoot: string;
}

/**
 * A synthetic replica of a global npm install of agent-browser (as observed
 * on 0.45.0): bin symlink, package native binary and its hard-linked twin in
 * the nested platform package. The "binary" is a script that answers only
 * `--version`; nothing is downloaded or installed.
 */
export async function npmBrowserLayout(root: string, body = "test \"$#\" = 1 && test \"$1\" = --version || exit 9\necho 'agent-browser 0.45.0'"): Promise<NpmBrowserLayout> {
  const target = nativeBrowserTarget();
  if (!target) throw new Error("Unsupported fixture platform.");
  const prefix = join(root, "npm-global");
  const packageRoot = join(prefix, "lib", "node_modules", "agent-browser");
  const platformBin = join(packageRoot, "node_modules", "@agent-browser", target.packageName, "bin");
  const bin = join(prefix, "bin");
  await mkdir(platformBin, { recursive: true, mode: 0o755 });
  await mkdir(join(packageRoot, "bin"), { recursive: true, mode: 0o755 });
  await mkdir(bin, { recursive: true, mode: 0o755 });
  const platformCopy = join(platformBin, "agent-browser");
  const native = join(packageRoot, "bin", target.binaryName);
  await writeFile(platformCopy, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  await chmod(platformCopy, 0o755);
  await link(platformCopy, native);
  const entry = join(bin, "agent-browser");
  await symlink(`../lib/node_modules/agent-browser/bin/${target.binaryName}`, entry);
  return { prefix, bin, entry, native, platformCopy, packageRoot };
}
