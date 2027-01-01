import { commands, server } from "@vitest/browser/context";
import { describe, expect, it } from "vitest";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    checkPdfExportVisuals(webp: readonly number[]): Promise<{
      readonly browser: string;
      readonly status: number;
      readonly contentType: string | null;
      readonly milliseconds: number;
      readonly bytes: number;
      readonly pages: number;
      readonly pictures: readonly string[];
      readonly imageObjects: number;
      readonly corners: readonly (readonly number[])[];
      readonly chartPixels: number;
      readonly text: string;
      readonly leaked: readonly string[];
      readonly leftAfterExport: readonly string[];
      readonly leftAfterCancel: readonly string[];
      readonly cancelledStatus: string;
    }>;
  }
}

/** A small fictional WebP, encoded by this browser. */
async function webp(): Promise<number[]> {
  const canvas = document.createElement("canvas");
  canvas.width = 160; canvas.height = 64;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#f3e9d2"; context.fillRect(0, 0, 160, 64);
  context.fillStyle = "#b5651d"; context.fillRect(12, 12, 40, 40);
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error("No WebP")), "image/webp"));
  expect(blob.type).toBe("image/webp");
  return [...new Uint8Array(await blob.arrayBuffer())];
}

describe("PDF export with an installed browser", () => {
  // @mono-agent/web: VITE_DIAGRAM_SERVER=1 pnpm run test:browser -- PdfExportVisuals
  it.skipIf(import.meta.env.VITE_DIAGRAM_SERVER !== "1" || server.browser !== "chromium")(
    "draws a script-drawn page, a diagram, an SVG, a 6,000 px page, a ticking page and a WebP on white, names a page that never finishes, and leaves nothing running",
    async () => {
      const result = await commands.checkPdfExportVisuals(await webp());
      expect(result.status).toBe(200);
      expect(result.contentType).toBe("application/pdf");
      // Only the page that never finishes is missing; the diagram is not left as its source.
      expect(result.text.match(/\[(?:Page|Image) (?:not drawn|unavailable)[^\]]*\]/gu)).toEqual(["[Page not drawn: Stuck page — it took too long to draw]"]);
      expect(result.text).not.toMatch(/Check\s+soil/u);
      // The chart page (640 CSS px at 2x), the diagram, the SVG, the tall page in three
      // strips of at most 3,000 CSS px, the ticking page, the arriving rows twice and the WebP: each strip one image object.
      expect(result.imageObjects).toBe(10);
      expect(result.pictures[0]).toMatch(/^1280x\d+$/u);
      // The whole tall page is there: no cut, nothing lost.
      expect(result.text).not.toContain("the rest of this page");
      expect(result.pictures).toContain(`1280x${2 * (3_000 + 2)}`);
      // All 34 arriving rows, 20 px each, and the page's 4 px of padding; once more in a page of its own inside a page.
      expect(result.pictures).toContain(`1280x${2 * (34 * 20 + 16)}`);
      expect(result.pictures).toContain(`1280x${2 * (34 * 20 + 8)}`);
      // White paper behind a transparent page and as the diagram's panel.
      expect(result.corners).toEqual([[255, 255, 255], [255, 255, 255]]);
      // The page's script drew its bars in the console's accent.
      expect(result.chartPixels).toBeGreaterThan(10_000);
      for (const caption of ["Weekly visitors", "Watering plan", "Garden logo", "Every bed", "Ticking clock", "Arriving rows", "Nested rows", "patch.webp"]) expect(result.text).toContain(caption);
      expect(result.leaked).toEqual([]);
      expect(result.leftAfterExport).toEqual([]);
      expect(result.leftAfterCancel).toEqual([]);
      expect(result.cancelledStatus).toBe("AbortError");
    },
    90_000,
  );
});
