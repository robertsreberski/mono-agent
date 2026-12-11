import { describe, expect, it } from "vitest";

import {
  BROWSER_EXTENSION_IDS_ENV,
  CHROME_EXTENSION_ID,
  CHROME_EXTENSION_MANIFEST_KEY,
  browserExtensionOrigins,
  chromeExtensionIdFromManifestKey,
  resolveBrowserExtensionIds,
} from "../browser-extension.js";

describe("browser extension identity", () => {
  it("pins the production id to the committed public manifest key", () => {
    expect(chromeExtensionIdFromManifestKey(CHROME_EXTENSION_MANIFEST_KEY)).toBe(CHROME_EXTENSION_ID);
    // Only a public key: a DER SubjectPublicKeyInfo for RSA, never key material that signs.
    expect(Buffer.from(CHROME_EXTENSION_MANIFEST_KEY, "base64").subarray(0, 4).toString("hex")).toBe("30820122");
  });

  it("puts the production id first and adds distinct configured and environment ids", () => {
    const configured = "abcdefghijklmnopabcdefghijklmnop";
    const fromEnv = "ponmlkjihgfedcbaponmlkjihgfedcba";
    expect(resolveBrowserExtensionIds(undefined, {})).toEqual([CHROME_EXTENSION_ID]);
    expect(resolveBrowserExtensionIds([configured, CHROME_EXTENSION_ID], { [BROWSER_EXTENSION_IDS_ENV]: ` ${fromEnv}, ,${configured}` }))
      .toEqual([CHROME_EXTENSION_ID, configured, fromEnv]);
    expect(browserExtensionOrigins([configured])).toEqual([`chrome-extension://${configured}`]);
  });

  it("rejects values that are not Chrome extension ids instead of widening frame-ancestors", () => {
    for (const value of ["*", "'self'", "https://example.com", "chrome-extension://abcdefghijklmnopabcdefghijklmnop", "abc"]) {
      expect(() => resolveBrowserExtensionIds([value], {})).toThrow(/Invalid browser extension id/u);
    }
  });
});
