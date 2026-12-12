import { describe, expect, it } from "vitest";

import { extensionSocketUrl, firstFreeColor, isGroupColor, isSecureConsoleUrl, normalizeConsoleUrl } from "../shared.js";

describe("console URL", () => {
  it("keeps only an http(s) origin", () => {
    expect(normalizeConsoleUrl(" http://localhost:5050/some/path?x=1 ")).toBe("http://localhost:5050");
    expect(normalizeConsoleUrl("https://console.example.test")).toBe("https://console.example.test");
    expect(normalizeConsoleUrl("ws://localhost:5050")).toBeUndefined();
    expect(normalizeConsoleUrl("http://user:secret@localhost:5050")).toBeUndefined();
    expect(normalizeConsoleUrl("not a url")).toBeUndefined();
    expect(normalizeConsoleUrl(5050)).toBeUndefined();
  });

  it("derives the relay socket and knows which addresses are secure contexts (D9)", () => {
    expect(extensionSocketUrl("http://localhost:5050")).toBe("ws://localhost:5050/api/v1/browser/extension");
    expect(extensionSocketUrl("https://console.example.test")).toBe("wss://console.example.test/api/v1/browser/extension");
    expect(isSecureConsoleUrl("http://localhost:5050")).toBe(true);
    expect(isSecureConsoleUrl("http://127.0.0.1:5050")).toBe(true);
    expect(isSecureConsoleUrl("http://192.168.1.20:5050")).toBe(false);
    expect(isSecureConsoleUrl("https://console.example.test")).toBe(true);
  });
});

describe("group colours", () => {
  it("picks the first preferred colour no other group uses (D3)", () => {
    expect(firstFreeColor([])).toBe("blue");
    expect(firstFreeColor(["blue", "grey"])).toBe("green");
    expect(firstFreeColor(["blue", "green", "purple", "cyan", "orange", "pink", "red", "yellow"])).toBe("blue");
    expect(isGroupColor("cyan")).toBe(true);
    expect(isGroupColor("magenta")).toBe(false);
  });
});
