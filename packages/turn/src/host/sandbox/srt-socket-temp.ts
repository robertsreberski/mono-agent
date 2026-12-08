import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

// A fresh managed SRT 0.0.64 process uses sequence 0, and Darwin PIDs fit in
// five decimal digits. The PID isn't known at preparation time, so budget for
// the longest one. sun_path is 104 bytes including its terminating NUL.
const MACOS_MUX_BASENAME = "srt-mux-99999-0.sock";
const MACOS_SUN_PATH_BYTES = 104;

function muxPathFits(directory: string): boolean {
  return Buffer.byteLength(join(directory, MACOS_MUX_BASENAME)) < MACOS_SUN_PATH_BYTES;
}

export async function prepareSrtSocketTemp(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  isSandboxWritable: (directory: string) => boolean,
): Promise<{ readonly path: string; readonly cleanup: () => Promise<void> } | undefined> {
  // The Linux proxy also has an in-sandbox socat bridge. Moving the bridge
  // without accounting for bwrap's filesystem masks can hide it from the child.
  if (platform !== "darwin") return undefined;
  // Match Node's POSIX os.tmpdir() lookup against the *launch* environment.
  if (muxPathFits(env.TMPDIR || env.TMP || env.TEMP || "/tmp")) return undefined;

  const remove = (directory: string) => rm(directory, { recursive: true, force: true });
  // Use only canonical system temp roots, not a possibly sandbox-writable
  // workspace, and never change what paths SRT allows the payload to write.
  for (const base of ["/private/tmp", "/private/var/tmp"]) {
    if (isSandboxWritable(base)) continue;
    let directory: string | undefined;
    try {
      const info = await lstat(base);
      if (!info.isDirectory() || info.uid !== 0 || ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)) {
        continue;
      }
      const path = await mkdtemp(join(base, "mono-srt-"));
      directory = path;
      if (isSandboxWritable(path)) throw new Error("Temporary socket directory is sandbox-writable");
      await chmod(path, 0o700);
      if (!muxPathFits(path)) throw new Error("Temporary socket path is too long");
      let cleanup: Promise<void> | undefined;
      return { path, cleanup: () => (cleanup ??= remove(path)) };
    } catch (error) {
      if (directory !== undefined) await remove(directory);
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "EACCES" || code === "EROFS") continue;
      throw error;
    }
  }
  throw new Error("No private short SRT socket directory is available outside sandbox writable roots");
}
