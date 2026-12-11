import { createHash } from "node:crypto";

import { WebConsoleError } from "./errors.js";

/**
 * Public half of the RSA key that pins the "mono-agent for Chrome" extension
 * id. It is the manifest `key` of the unpacked extension the console serves:
 * Chrome derives an unpacked extension's id from this public key, so every
 * install of that build has the same id and the console can name exactly that
 * origin in `frame-ancestors` and accept its side-panel messages.
 *
 * Only the public key exists. Loading an unpacked extension never needs the
 * private half, so none was kept and nothing secret is in this repository. A
 * Chrome Web Store listing would carry the store's own key and therefore a
 * different id; publishing there means replacing these two constants.
 *
 * The extension build must write this exact value as its manifest `key`;
 * `chromeExtensionIdFromManifestKey(CHROME_EXTENSION_MANIFEST_KEY)` must equal
 * `CHROME_EXTENSION_ID` (asserted by the package tests).
 */
export const CHROME_EXTENSION_MANIFEST_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApXWYP8F3LvTkNg1O/KfDJxomdPEqBzF4zao796MV5tqbwP+C8fYAoPqLFlvzHLhXqfwIqbo2HNXMktP1DN4BLq1dbLSjd8OSQdLiJGb5nGrwZ+NJ999NzwoOB3llahpKLUULob/z/43sI1QjIbMInplBAwhUL85sEjOzy9FBCBa7DOalscPQDmrOKXVecyBxV0IRDBAmuL81p/Op0cQDYmM+uAQjd3GuYGIFfW1dAAIRigqoM4AM/3nJ+MWNziYyaf7flH6gHusiCYgng/dNhpWLjfcCe0JomS8OgjjODbX9D78sPEqCbNnyHHC3yF6GMH9Ej5ssZnns9EE7ypikOQIDAQAB";

/** Id Chrome assigns to an unpacked extension whose manifest `key` is {@link CHROME_EXTENSION_MANIFEST_KEY}. */
export const CHROME_EXTENSION_ID = "kehghgpcncogfhnhfjcflnclopebgfcj";

/** Comma-separated additional extension ids (development builds) the console may be framed by. */
export const BROWSER_EXTENSION_IDS_ENV = "MONO_AGENT_WEB_EXTENSION_IDS";

const EXTENSION_ID = /^[a-p]{32}$/u;
const MAX_EXTENSION_IDS = 8;

/**
 * Chrome's id derivation: the first 128 bits of SHA-256 over the DER public
 * key, each hex digit mapped onto `a`-`p`.
 */
export function chromeExtensionIdFromManifestKey(manifestKey: string): string {
  const digest = createHash("sha256").update(Buffer.from(manifestKey, "base64")).digest("hex");
  return [...digest.slice(0, 32)].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join("");
}

/**
 * The extension ids that may frame the console: the pinned production id first,
 * then distinct configured or `MONO_AGENT_WEB_EXTENSION_IDS` ids. An id that is
 * not a Chrome extension id fails startup rather than widening the policy.
 */
export function resolveBrowserExtensionIds(
  configured: readonly string[] | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
): readonly string[] {
  const fromEnv = env?.[BROWSER_EXTENSION_IDS_ENV]?.split(",") ?? [];
  const ids = [CHROME_EXTENSION_ID];
  for (const raw of [...(configured ?? []), ...fromEnv]) {
    const id = raw.trim();
    if (id.length === 0) continue;
    if (!EXTENSION_ID.test(id)) {
      throw new WebConsoleError("invalid_extension_id", `Invalid browser extension id: ${id.slice(0, 64)}`, 400);
    }
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > MAX_EXTENSION_IDS) {
    throw new WebConsoleError("invalid_extension_id", `At most ${String(MAX_EXTENSION_IDS)} browser extension ids are supported.`, 400);
  }
  return ids;
}

/** `chrome-extension://<id>` sources for a CSP `frame-ancestors` directive. */
export function browserExtensionOrigins(ids: readonly string[]): readonly string[] {
  return ids.map((id) => `chrome-extension://${id}`);
}
