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
