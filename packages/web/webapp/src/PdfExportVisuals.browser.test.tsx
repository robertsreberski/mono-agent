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
    "draws a script-drawn page, a diagram, an SVG and a WebP, names a page that never finishes, and leaves nothing running",
    async () => {
      const result = await commands.checkPdfExportVisuals(await webp());
      expect(result.status).toBe(200);
      expect(result.contentType).toBe("application/pdf");
      // The page (640 CSS px at 2x), the diagram, the SVG and the WebP, in the answer's order.
      expect(result.pictures).toHaveLength(4);
      expect(result.pictures[0]).toMatch(/^1280x\d+$/u);
      // The page's script drew its bars in the console's accent.
      expect(result.chartPixels).toBeGreaterThan(10_000);
      for (const caption of ["Weekly visitors", "Watering plan", "Garden logo", "patch.webp"]) expect(result.text).toContain(caption);
      expect(result.text).toContain("[Page not drawn: Stuck page — it took too long to draw]");
      expect(result.text).not.toMatch(/Check\s+soil/u);
      expect(result.leaked).toEqual([]);
      expect(result.leftAfterExport).toEqual([]);
      expect(result.leftAfterCancel).toEqual([]);
      expect(result.cancelledStatus).toBe("AbortError");
      // One item's share of time (10 s) for the stuck page, and little else.
      expect(result.milliseconds).toBeLessThan(25_000);
    },
    90_000,
  );
});
