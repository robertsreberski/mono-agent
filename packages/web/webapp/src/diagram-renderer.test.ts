import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { VISUAL_PALETTE } from "../../src/visual-palette.js";
import {
  DIAGRAM_RENDERER_CACHE,
  diagramLoadFailed,
  diagramErrorLine,
  diagramThemeVariables,
  mixColors,
  paletteFills,
  thinGanttAxis,
  viewBoxSize,
  type DiagramTheme,
} from "./diagram-renderer";
import { THEME_CHROME_COLORS } from "./theme";

const luminance = (color: string) => {
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16) / 255)
    .map((value) => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
};

const svg = (viewBox: string) => {
  const root = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  root.setAttribute("viewBox", viewBox);
  return root;
};

const theme: DiagramTheme = {
  dark: false,
  fontFamily: "Inter, sans-serif",
  colors: {
    "--panel": "#f7f7f4", "--surface": "#fdfdfb", "--surface-subtle": "#f0f1ed", "--text": "#191d1a",
    "--text-soft": "#565d58", "--text-muted": "#626a64", "--line": "#dfe2dc", "--line-strong": "#cfd4cc",
    "--accent": "#24725f", "--accent-soft": "#dcece6", "--on-accent": "#ffffff",
  },
};

describe("diagram renderer", () => {
  it.each(Object.entries(THEME_CHROME_COLORS))("keeps every chart colour at 3:1 or more on the %s panel", (_, panels) => {
    for (const color of VISUAL_PALETTE) {
      expect(contrast(color, panels.light)).toBeGreaterThanOrEqual(3);
      expect(contrast(color, panels.dark)).toBeGreaterThanOrEqual(3);
    }
  });

  it("maps console tokens onto Mermaid's theme", () => {
    expect(diagramThemeVariables(theme)).toMatchObject({
      darkMode: false,
      fontFamily: "Inter, sans-serif",
      mainBkg: "#fdfdfb",
      nodeBorder: "#cfd4cc",
      nodeTextColor: "#191d1a",
      lineColor: "#626a64",
      arrowheadColor: "#626a64",
      clusterBkg: "#dcece6",
      titleColor: "#565d58",
      edgeLabelBackground: "#f7f7f4",
      cScale: paletteFills(theme),
      cScaleLabel: Array(12).fill("#191d1a"),
      git0: "#24725f",
      gitBranchLabel0: "#ffffff",
      pie12: paletteFills(theme)[11],
      pieSectionTextColor: "#191d1a",
      taskBkgColor: paletteFills(theme)[0],
      taskTextColor: "#191d1a",
      plotColorArray: [...VISUAL_PALETTE],
    });
  });

  it("fills twelve distinct slots, each carrying the theme's text at 4.5:1", () => {
    for (const scheme of [theme, { ...theme, dark: true, colors: { ...theme.colors, "--panel": "#141715", "--text": "#f0f2ed" } }]) {
      const fills = paletteFills(scheme);
      expect(new Set(fills).size).toBe(12);
      for (const fill of fills) expect(contrast(fill, scheme.colors["--text"])).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("mixes like color-mix in sRGB", () => {
    expect(mixColors("#000000", "#ffffff", 0.45)).toBe("#8c8c8c");
    expect(mixColors("#24725f", "#24725f", 0.45)).toBe("#24725f");
    expect(mixColors("rgb(0 0 0)", "#ffffff", 0.5)).toBe("rgb(0 0 0)");
  });

  it("takes the size from the viewBox", () => {
    expect(viewBoxSize(svg("0 0 426 442"))).toEqual({ width: 426, height: 442 });
    expect(viewBoxSize(svg("-50 -10 450,255"))).toEqual({ width: 450, height: 255 });
    expect(viewBoxSize(svg("0 0 0 10"))).toBeUndefined();
    expect(viewBoxSize(svg("auto"))).toBeUndefined();
  });

  it("thins crowded gantt axis labels and keeps every grid line", () => {
    const ticks = [0, 20, 40, 60, 80, 200].map((x) => `<g class="tick"><line x1="${x}"/><text x="${x}" font-size="10" text-anchor="middle">2026-01-0${x / 20 + 1}</text></g>`).join("");
    const root = new DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg"><g class="grid">${ticks}</g></svg>`, "image/svg+xml").documentElement;
    thinGanttAxis(root, "sans-serif");
    expect(root.querySelectorAll(".tick line")).toHaveLength(6);
    expect([...root.querySelectorAll(".tick text")].map((text) => text.getAttribute("x"))).toEqual(["0", "80", "200"]);
  });

  it("never reads Mermaid's own source errors as a renderer that could not load", () => {
    const quoted = Object.assign(new Error("No diagram type detected matching given configuration for text: flowchrt TD\n  A[Load failed]"), { code: "UNSUPPORTED_DIAGRAM" });
    expect(diagramLoadFailed(quoted)).toBe(false);
    expect(diagramLoadFailed(Object.assign(new Error("Failed to fetch dynamically imported module: x"), { code: "SYNTAX" }))).toBe(false);
    expect(diagramLoadFailed(new TypeError("Failed to fetch dynamically imported module: x"))).toBe(true);
  });

  it("reports a failure in one line", () => {
    expect(diagramErrorLine(new Error("Error at line 2, column 9: Expected a node id.\n2 |   A -->\n  |   ^"))).toBe("Error at line 2, column 9: Expected a node id.");
    expect(diagramErrorLine(new Error("\n"))).toBe("Mermaid could not read this diagram.");
  });

  it("names the same runtime cache as the service worker", () => {
    const config = readFileSync(resolve(process.cwd(), "vite.config.ts"), "utf8");
    expect(config).toContain(`cacheName: "${DIAGRAM_RENDERER_CACHE}"`);
  });
});
