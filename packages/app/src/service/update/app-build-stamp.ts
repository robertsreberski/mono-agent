import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The build identity an app package will report: `dist/build-identity.json`
 * (written by the root provenance build, removed by a package-only build)
 * and the package version beside it. The root build marker alone does not
 * prove it: an ordinary package-only `pnpm --dir packages/app build` after a
 * root build removes the stamp and rewrites `dist` while the root marker
 * still names the commit. Update apply checks the candidate's own stamp, and
 * the stamp of every closure staged from it, before the first stop.
 */
export interface AppBuildStamp {
  readonly version?: string;
  readonly commit?: string;
  readonly sourceState?: string;
}

const MAX_STAMP_BYTES = 4 * 1024;
const MAX_PACKAGE_BYTES = 256 * 1024;

function readSmallFile(path: string, limit: number): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const details = fstatSync(fd);
    if (!details.isFile() || details.size > limit) return undefined;
    const buffer = Buffer.alloc(details.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read === 0) return undefined;
      offset += read;
    }
    return buffer.toString("utf8");
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function parseObject(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** The stamp of the app package whose CLI is `<package>/dist/cli.js`. */
export function readAppBuildStamp(cliPath: string): AppBuildStamp {
  const dist = dirname(cliPath);
  const stamp = parseObject(readSmallFile(join(dist, "build-identity.json"), MAX_STAMP_BYTES));
  const pkg = parseObject(readSmallFile(join(dirname(dist), "package.json"), MAX_PACKAGE_BYTES));
  return {
    ...(typeof pkg?.version === "string" ? { version: pkg.version } : {}),
    ...(typeof stamp?.commit === "string" ? { commit: stamp.commit } : {}),
    ...(typeof stamp?.sourceState === "string" ? { sourceState: stamp.sourceState } : {}),
  };
}

/** Why the app at `cliPath` would not report exactly the expected clean build; undefined when it would. */
export function appBuildStampRefusal(cliPath: string, expected: { readonly commit: string; readonly version?: string }): string | undefined {
  const stamp = readAppBuildStamp(cliPath);
  if (stamp.commit === undefined || stamp.sourceState === undefined) {
    return "carries no build identity stamp (dist/build-identity.json; a package-only build removes it)";
  }
  if (stamp.commit !== expected.commit) return `is stamped with another commit (${stamp.commit.slice(0, 12)})`;
  if (stamp.sourceState !== "clean") return "is stamped as built from a dirty tree";
  if (expected.version !== undefined && stamp.version !== expected.version) {
    return `declares version ${stamp.version ?? "unknown"}, not ${expected.version}`;
  }
  return undefined;
}
