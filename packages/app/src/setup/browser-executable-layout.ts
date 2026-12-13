/**
 * The one install layout whose agent-browser executable may have a second
 * hard link. Shared by runtime browser resolution and by Settings when it
 * validates `tools.web.fetch.browserCommand`; no other path trust uses it.
 *
 * A global npm install links `<prefix>/bin/agent-browser` to the package's own
 * executable, `agent-browser/bin/agent-browser-<target>`. The package's install
 * step hard-links that file from its per-platform dependency, nested as
 * `agent-browser/node_modules/@agent-browser/cli-<package>/bin/agent-browser`.
 * Only that nested entry is accounted for, and only for this host's platform
 * and architecture (Linux gnu or musl). The caller must still prove it.
 */
const NPM_PACKAGE_EXECUTABLE = /^(\/.+\/node_modules\/agent-browser)\/bin\/agent-browser-(darwin|linux)-(musl-)?(arm64|x64)$/u;

export function npmBrowserSecondLink(canonical: string, platform: string = process.platform, arch: string = process.arch): string | undefined {
  const match = NPM_PACKAGE_EXECUTABLE.exec(canonical);
  if (!match) return undefined;
  const [, root, os, musl, cpu] = match;
  if (os !== platform || cpu !== arch || (musl !== undefined && os !== "linux")) return undefined;
  const target = os === "darwin" ? `darwin-${cpu}` : `linux-${cpu}-${musl === undefined ? "gnu" : "musl"}`;
  return `${root}/node_modules/@agent-browser/cli-${target}/bin/agent-browser`;
}
