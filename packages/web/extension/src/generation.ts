/**
 * Which build generation an extension context belongs to.
 *
 * Chrome keeps running the service worker it registered at the last ↻ or
 * install, even after the folder changed or Chrome restarted, while pages
 * and injected files are read from the folder as it is now. A stable folder
 * therefore keeps every build in its own `b/<build>/` directory, and a context
 * learns its directory only from its own URL and the fingerprint compiled into
 * it: never from a message, a manifest read at run time or a path someone
 * supplied. The flat package (`extension/dist`, the download) has no prefix.
 *
 * Nothing here grants anything. A matching generation only means "the same
 * build"; the worker still applies every existing check.
 */

/** Builds published into a stable folder live under `b/<64 hex>/`. */
export const BUILD_DIRECTORY = "b/";
const BUILD_PATTERN = /^[0-9a-f]{64}$/u;
/** `chrome.runtime.getURL("")`: the extension's own root, never a supplied one. */
const ROOT_PATTERN = /^chrome-extension:\/\/[A-Za-z0-9_-]{1,64}\/$/u;

/** The files a context may name itself by. */
export type GenerationFile = "background.js" | "sidepanel.html" | "options.html";

/**
 * The asset base of the context whose own URL is `url`: `""` for the flat
 * layout, `b/<build>/` for a versioned one, or `undefined` unless `url` is
 * exactly `<root><base><file>` (no query, fragment, other directory, other
 * build, encoding or traversal).
 */
export function assetBase(url: string, root: string, build: string, file: GenerationFile): string | undefined {
  if (!ROOT_PATTERN.test(root) || !url.startsWith(root)) return undefined;
  const rest = url.slice(root.length);
  if (rest === file) return "";
  if (BUILD_PATTERN.test(build) && rest === `${BUILD_DIRECTORY}${build}/${file}`) return `${BUILD_DIRECTORY}${build}/`;
  return undefined;
}

/**
 * Whether `url` is shaped like one of this extension's own side panel
 * documents (flat or `b/<64 hex>/`), whatever its build. Only such a page is
 * told why it is refused; the worker still binds only its own exact URL.
 */
export function panelUrlShape(url: string, root: string): boolean {
  if (!ROOT_PATTERN.test(root) || !url.startsWith(root)) return false;
  const rest = url.slice(root.length);
  return rest === "sidepanel.html" || /^b\/[0-9a-f]{64}\/sidepanel\.html$/u.test(rest);
}

/**
 * The build a worker's own `build.json` names, read back from the folder
 * now: `undefined` unless the file is a small JSON object with `schema: 1`
 * and a 64-hex `build`. A liveness check of this generation's directory,
 * not a verification of its files (the console verifies those).
 * A worker without a compiled fingerprint (`unbuilt`) never matches one.
 */
export function recordedBuild(text: string): string | undefined {
  if (text.length > 4_096) return undefined;
  let record: unknown;
  try { record = JSON.parse(text); } catch { return undefined; }
  if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined;
  const { schema, build } = record as Record<string, unknown>;
  return schema === 1 && typeof build === "string" && BUILD_PATTERN.test(build) ? build : undefined;
}
