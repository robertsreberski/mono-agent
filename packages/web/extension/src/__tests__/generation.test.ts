import { describe, expect, it } from "vitest";

import { assetBase, panelUrlShape, recordedBuild } from "../generation.js";

const ROOT = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/";
const BUILD = "0123456789abcdef".repeat(4);
const OTHER = "fedcba9876543210".repeat(4);

describe("a context's own generation", () => {
  it("is flat or exactly its own versioned directory", () => {
    expect(assetBase(`${ROOT}background.js`, ROOT, BUILD, "background.js")).toBe("");
    expect(assetBase(`${ROOT}b/${BUILD}/background.js`, ROOT, BUILD, "background.js")).toBe(`b/${BUILD}/`);
    expect(assetBase(`${ROOT}b/${BUILD}/sidepanel.html`, ROOT, BUILD, "sidepanel.html")).toBe(`b/${BUILD}/`);
    // Without a compiled fingerprint only the flat layout exists.
    expect(assetBase(`${ROOT}sidepanel.html`, ROOT, "unbuilt", "sidepanel.html")).toBe("");
    expect(assetBase(`${ROOT}b/unbuilt/sidepanel.html`, ROOT, "unbuilt", "sidepanel.html")).toBeUndefined();
  });

  it.each([
    ["another build's directory", `${ROOT}b/${OTHER}/background.js`],
    ["a query", `${ROOT}background.js?build=${BUILD}`],
    ["a fragment", `${ROOT}b/${BUILD}/background.js#x`],
    ["a nested directory", `${ROOT}b/${BUILD}/x/background.js`],
    ["a traversal", `${ROOT}b/${BUILD}/../background.js`],
    ["an encoded slash", `${ROOT}b%2F${BUILD}%2Fbackground.js`],
    ["a doubled slash", `${ROOT}b//${BUILD}/background.js`],
    ["upper-case hex", `${ROOT}b/${BUILD.toUpperCase()}/background.js`],
    ["another file", `${ROOT}content.js`],
    ["another extension", `chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba/background.js`],
    ["a web page", "https://example.test/background.js"],
  ])("is unknown for %s", (_label, url) => {
    expect(assetBase(url, ROOT, BUILD, "background.js")).toBeUndefined();
  });

  it("never trusts a malformed root", () => {
    for (const root of ["", "chrome-extension://", "https://example.test/", `${ROOT}b/`, ROOT.slice(0, -1)]) {
      expect(assetBase(`${root}background.js`, root, BUILD, "background.js")).toBeUndefined();
      expect(panelUrlShape(`${root}sidepanel.html`, root)).toBe(false);
    }
  });

  it("recognises any build's panel page by shape only", () => {
    expect(panelUrlShape(`${ROOT}sidepanel.html`, ROOT)).toBe(true);
    expect(panelUrlShape(`${ROOT}b/${OTHER}/sidepanel.html`, ROOT)).toBe(true);
    for (const url of [`${ROOT}options.html`, `${ROOT}sidepanel.html?x=1`, `${ROOT}b/${OTHER}/../sidepanel.html`, `${ROOT}b/unbuilt/sidepanel.html`,
      "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba/sidepanel.html"]) {
      expect(panelUrlShape(url, ROOT), url).toBe(false);
    }
  });
});

describe("the build a folder records", () => {
  it("reads a small JSON record's 64-hex build", () => {
    expect(recordedBuild(JSON.stringify({ schema: 1, algorithm: "fixture", build: BUILD, stamps: {} }))).toBe(BUILD);
  });

  it.each([
    ["not JSON", "build"],
    ["an array", JSON.stringify([BUILD])],
    ["another schema", JSON.stringify({ schema: 2, build: BUILD })],
    ["upper-case hex", JSON.stringify({ schema: 1, build: BUILD.toUpperCase() })],
    ["no fingerprint", JSON.stringify({ schema: 1, build: "unbuilt" })],
    ["too large", JSON.stringify({ schema: 1, build: BUILD, padding: "x".repeat(4_096) })],
  ])("refuses %s", (_label, text) => {
    expect(recordedBuild(text)).toBeUndefined();
  });
});
