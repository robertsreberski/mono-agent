import { describe, expect, it } from "vitest";

import { isSecretKey, looksSecret, parsePickDetails, PICK_DETAIL_LIMITS, redactText, redactUrl } from "../browser-pick.js";

const details = (overrides: Record<string, unknown> = {}) => ({
  schema: 1,
  element: { descriptor: "button#save.primary", role: "button", name: null, inShadowRoot: false },
  viewport: { width: 1280, height: 900, devicePixelRatio: 2, scrollX: 0, scrollY: 340, colorScheme: "light" },
  styles: { display: "inline-block", width: "120px", "flex-shrink": "0" },
  ancestors: [{ descriptor: "div.actions", box: { x: 0, y: 600, width: 300, height: 48 }, layout: { display: "flex", overflow: "hidden" } }],
  siblings: { before: [], after: [{ descriptor: "button#note", box: { x: 130, y: 600, width: 120, height: 40 }, layout: { display: "inline-block" } }] },
  children: { count: 0, first: [] },
  flags: [{ kind: "clipped", by: "div.actions", overflow: "hidden" }, { kind: "page-overflow-x", scrollWidth: 1310, clientWidth: 1280 }],
  source: { file: "src/components/OrderSummary.tsx", line: 42, column: 7, via: "react-dev-inspector", distance: 1, shortened: false },
  redactions: 2,
  ...overrides,
});

describe("credentials in values", () => {
  it("recognises tokens, keys and JWTs, not words, ids or class names", () => {
    for (const secret of ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJleGFtcGxlIn0.c2ln", "sk_live_exampleexample12", "ghp_exampleExample1234", "a3f9c2e1b7d84f6a9c0e2b4d6f8a1c3e"]) {
      expect(looksSecret(secret), secret).toBe(true);
    }
    for (const plain of ["Save changes", "order-summary", "btn-primary-large", "checkout_page_title", "2030-01-02"]) expect(looksSecret(plain), plain).toBe(false);
    for (const key of ["token", "access_token", "apiKey", "X-Auth", "session_id", "code", "sig", "client_secret", "password"]) expect(isSecretKey(key), key).toBe(true);
    for (const key of ["page", "q", "sort", "lang", "monkey", "keyboard"]) expect(isSecretKey(key), key).toBe(false);
    expect(redactText("Your key is a3f9c2e1b7d84f6a9c0e2b4d6f8a1c3e, keep it safe")).toEqual({ text: "Your key is [redacted], keep it safe", redacted: 1 });
  });

  it("redacts URL credentials but keeps the address readable", () => {
    expect(redactUrl("https://shop.example.test/checkout?token=abc&page=2#step")).toEqual({ url: "https://shop.example.test/checkout?token=[redacted]&page=2#step", redacted: 1 });
    expect(redactUrl("//viewer:example@shop.example.test/a")).toEqual({ url: "//shop.example.test/a", redacted: 1 });
    expect(redactUrl("https://user:pass@shop.example.test/a")).toEqual({ url: "https://shop.example.test/a", redacted: 1 });
    expect(redactUrl("https://shop.example.test/cb#access_token=abc&state=x")).toEqual({ url: "https://shop.example.test/cb#[redacted]", redacted: 1 });
    expect(redactUrl("/plans?id=a3f9c2e1b7d84f6a9c0e2b4d6f8a1c3e&sort=asc")).toEqual({ url: "/plans?id=[redacted]&sort=asc", redacted: 1 });
    expect(redactUrl("plans/basic?sort=asc")).toEqual({ url: "plans/basic?sort=asc", redacted: 0 });
    expect(redactUrl("data:image/png;base64,AAAA")).toEqual({ url: "data:[redacted]", redacted: 1 });
    expect(redactUrl("javascript:alert(1)")).toEqual({ url: "javascript:[redacted]", redacted: 1 });
  });
});

describe("pick details", () => {
  it("accepts a bounded schema-1 record and returns a clean copy", () => {
    const parsed = parsePickDetails({ ...details(), extra: "ignored" });
    expect(parsed).toEqual(details());
  });

  it("rejects anything out of shape or out of bounds", () => {
    for (const bad of [
      null, [], { ...details(), schema: 2 },
      details({ element: { descriptor: "", role: null, name: null, inShadowRoot: false } }),
      details({ viewport: { width: 1280, height: 900, devicePixelRatio: 2, scrollX: 0, scrollY: 0, colorScheme: "sepia" } }),
      details({ styles: { "Not A Property": "x" } }),
      details({ styles: Object.fromEntries(Array.from({ length: PICK_DETAIL_LIMITS.styles + 1 }, (_, index) => [`p${String(index)}`, "1px"])) }),
      details({ styles: { width: "x".repeat(PICK_DETAIL_LIMITS.styleValue + 1) } }),
      details({ ancestors: Array.from({ length: PICK_DETAIL_LIMITS.ancestors + 1 }, () => details().ancestors[0]) }),
      details({ flags: [{ kind: "teleported" }] }),
      details({ source: { file: "https://cdn.example.test/app.js", line: 1, via: "react-dev-inspector", distance: 0, shortened: false } }),
      details({ source: { file: "src/a.tsx", line: 0, via: "react-dev-inspector", distance: 0, shortened: false } }),
      details({ source: { file: "src/a.tsx", line: 3, via: "sourcemap", distance: 0, shortened: false } }),
      details({ children: { count: 1, first: ["x".repeat(200)] } }),
      details({ element: { descriptor: "a", role: null, name: "line\u0007break", inShadowRoot: false } }),
      details({ styles: { width: "1px", padding: "y".repeat(16_400) } }),
    ]) {
      expect(parsePickDetails(bad)).toBeUndefined();
    }
  });
});
