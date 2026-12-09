import { describe, expect, it } from "vitest";

import { scrubCredentials } from "../service/update/diagnostic-scrub.js";

// Fictional credentials only.
describe("update diagnostic scrubbing", () => {
  it("drops userinfo whose password holds a slash or an at sign, keeping only scheme and host", () => {
    const slash = scrubCredentials("fatal: could not read https://oauth2:abcSECRET/defSECRET@gitlab.example.invalid/group/repo.git");
    expect(slash).toBe("fatal: could not read https://gitlab.example.invalid/…");
    const at = scrubCredentials("GET https://morgan:p@ssSECRET@host.example.invalid/ failed");
    expect(at).toBe("GET https://host.example.invalid/… failed");
    for (const text of [slash, at]) expect(text).not.toMatch(/SECRET|oauth2|morgan|ss/u);
  });

  it("keeps the real host of a scoped-package URL and drops a bare token userinfo", () => {
    expect(scrubCredentials("404 https://registry.example.invalid/@example/pkg/-/pkg-1.0.0.tgz?sig=abc")).toBe("404 https://registry.example.invalid/…");
    expect(scrubCredentials("https://tokenSECRET@git.example.invalid:8443/repo")).toBe("https://git.example.invalid:8443/…");
    expect(scrubCredentials("https://morgan@git.example.invalid")).toBe("https://git.example.invalid");
  });
});

describe("update diagnostic scrubbing — review hardening", () => {
  it("normalizes terminal escapes and control characters BEFORE matching, so they cannot split a field", () => {
    for (const text of ["token\u001b[31m=escSECRET1", "password\u0000=nulSECRET2", "api_key\u001b]0;title\u0007=oscSECRET3"]) {
      expect(scrubCredentials(text)).not.toMatch(/SECRET/u);
    }
  });

  it("redacts underscore-delimited variable names such as NPM_TOKEN and AWS_ACCESS_KEY_ID", () => {
    const text = scrubCredentials("NPM_TOKEN=npmSECRET4 AWS_ACCESS_KEY_ID=awsSECRET5 GITHUB_TOKEN: ghSECRET6 npm_config__authToken=cfgSECRET7");
    expect(text).not.toMatch(/SECRET/u);
    expect(text).toContain("NPM_TOKEN=<redacted>");
    expect(text).toContain("AWS_ACCESS_KEY_ID=<redacted>");
  });

  it("consumes a quoted Authorization value whole", () => {
    for (const text of [
      "authorization: \"Bearer quotedSECRET8\"",
      "{\"authorization\":\"Basic quotedSECRET9\"}",
      "Authorization='Token quotedSECRET10'",
    ]) expect(scrubCredentials(text)).not.toMatch(/SECRET/u);
  });
});
