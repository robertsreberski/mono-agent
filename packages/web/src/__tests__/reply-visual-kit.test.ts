import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { WEB_THEMES } from "../appearance-contract.js";
import {
  isWholeDocument,
  replyVisualPreamble,
  VISUAL_KIT_CSS,
  VISUAL_TOKEN_NAMES,
  visualTokens,
} from "../reply-visual-kit.js";
import { VISUAL_PALETTE } from "../visual-palette.js";

const styles = readFileSync(new URL("../../webapp/src/styles.css", import.meta.url), "utf8");

/** The declarations of one rule block, found by its exact selector inside `scope`. */
function block(scope: string, selector: string): Record<string, string> {
  const start = scope.indexOf(`${selector} {`);
  if (start < 0) return {};
  const body = scope.slice(start + selector.length + 2, scope.indexOf("}", start));
  return Object.fromEntries(body.split(";").map((line) => line.trim()).filter((line) => line.startsWith("--"))
    .map((line) => [line.slice(0, line.indexOf(":")).trim(), line.slice(line.indexOf(":") + 1).trim()]));
}

const darkStart = styles.indexOf("@media (prefers-color-scheme: dark) {");
const lightScope = styles.slice(0, darkStart);
const darkScope = styles.slice(darkStart);

/** What the console itself shows for a theme and scheme, by the same names. */
function consoleTokens(theme: string, scheme: "light" | "dark"): Record<string, string> {
  const root = { ...block(lightScope, ":root"), ...(scheme === "dark" ? block(darkScope, "  :root") : {}) };
  const themed = theme === "evergreen" ? {} : {
    ...block(lightScope, `:root[data-console-theme="${theme}"]`),
    ...(scheme === "dark" ? block(darkScope, `  :root[data-console-theme="${theme}"]`) : {}),
  };
  const all = { ...root, ...themed };
  return { ...all, "--page": all["--panel"]! };
}

describe("visual token table", () => {
  it.each(WEB_THEMES.flatMap((theme) => (["light", "dark"] as const).map((scheme) => [theme, scheme] as const)))(
    "matches the console's own colours in %s, %s",
    (theme, scheme) => {
      const ours = visualTokens(theme, scheme);
      const theirs = consoleTokens(theme, scheme);
      for (const name of VISUAL_TOKEN_NAMES) {
        if (name.startsWith("--viz-") || name.startsWith("--font-")) continue;
        // Terracotta's danger is changed inside visuals only.
        if (theme === "terracotta" && (name === "--danger" || name === "--danger-soft")) continue;
        expect([name, ours[name]]).toEqual([name, theirs[name]]);
      }
      expect(VISUAL_PALETTE.map((_, index) => ours[`--viz-${index + 1}` as "--viz-1"])).toEqual([...VISUAL_PALETTE]);
    },
  );

  it("separates Terracotta's danger from its accent inside visuals", () => {
    expect(visualTokens("terracotta", "light")).toMatchObject({ "--danger": "#b32d52", "--danger-soft": "#f6dde4" });
    expect(visualTokens("terracotta", "dark")).toMatchObject({ "--danger": "#f08fa6", "--danger-soft": "#40232b" });
    expect(consoleTokens("terracotta", "light")["--danger"]).toBe("#a3423b");
  });
});

describe("whole document or fragment", () => {
  it.each([
    ["<!doctype html><html lang=\"en\">", true],
    ["\uFEFF  <!DOCTYPE html>", true],
    ["<!-- made by hand -->\n<html>", true],
    ["<head><title>x</title>", true],
    ["<body class=\"wide\">", true],
    ["<div class=\"grid\"></div>", false],
    ["<style>th { width: 36% }</style><table>", false],
    ["<htmlish>", false],
    ["<!-- never closed <html>", false],
    ["", false],
  ])("%j is whole: %s", (start, whole) => {
    expect(isWholeDocument(start)).toBe(whole);
  });

  it("stays linear on many unclosed comments", () => {
    const started = performance.now();
    isWholeDocument("<!--".repeat(200_000));
    isWholeDocument(`${"<!---->".repeat(200_000)}<div>`);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("gives a fragment the kit and a whole document only the colours", () => {
    const fragment = replyVisualPreamble("plum", false);
    expect(fragment.startsWith("<!doctype html><style data-mono-visual>:root { --page: #faf7fa;")).toBe(true);
    expect(fragment).toContain("@media (prefers-color-scheme: dark) { :root { --page: #18141a;");
    expect(fragment).toContain(`<style data-mono-visual-kit>${VISUAL_KIT_CSS}</style>`);
    expect(fragment).toContain("<script data-mono-visual data-theme=\"plum\">");
    const whole = replyVisualPreamble("plum", true);
    // Kept as inert text, only for a fragment nested inside the page.
    expect(whole).toContain(`<template data-mono-visual-kit><style>${VISUAL_KIT_CSS}</style></template>`);
    expect(whole.slice(0, whole.indexOf("<script"))).not.toContain("<style data-mono-visual-kit>");
  });

  it("loads nothing from the network", () => {
    const preamble = replyVisualPreamble("evergreen", false);
    expect(preamble).not.toMatch(/url\(|@import|@font-face|fetch\(|https?:/u);
  });
});
