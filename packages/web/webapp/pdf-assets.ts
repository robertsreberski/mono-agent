import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, normalize, sep } from "node:path";
import type { Plugin } from "vite";

/**
 * The files pdf.js fetches while it draws, served by the console itself and
 * never by a CDN: the Adobe character maps for CJK text, the standard fonts
 * for PDFs that do not embed theirs, and the JavaScript decoders for JPEG 2000
 * and JBIG2 scans. The WebAssembly builds of those decoders are left out: the
 * console's policy does not allow WebAssembly, and pdf.js falls back to these.
 *
 * They are copied to `assets/pdf/<version>/`, so a new pdf.js is a new path
 * under the immutable `/assets` route. The service worker caches them on first
 * use (`vite.config.ts`); none of them is precached.
 */
const root = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;

/** Where the files are served, with no leading slash. The client builds the same path from `version`. */
export const PDF_DATA_PREFIX = `assets/pdf/${version}/`;

const folders: Readonly<Record<string, (name: string) => boolean>> = {
  cmaps: () => true,
  standard_fonts: () => true,
  wasm: (name) => name.endsWith("_nowasm_fallback.js") || name.startsWith("LICENSE"),
};

function pdfDataFiles(): string[] {
  return Object.entries(folders).flatMap(([folder, keep]) =>
    readdirSync(join(root, folder)).filter(keep).map((name) => `${folder}/${name}`));
}

export function pdfAssets(): Plugin {
  return {
    name: "mono-agent-pdf-assets",
    configureServer(server) {
      const files = new Set(pdfDataFiles());
      // The worker exactly as the build ships it: the dev server would
      // otherwise rewrite its dynamic imports with a helper from its own
      // client, which a worker cannot load, and no decoder would ever start.
      server.middlewares.use((request, response, next) => {
        // Only the worker's own load, which has no query; `?url` is its address.
        if (!(request.url ?? "").endsWith("/pdfjs-dist/build/pdf.worker.min.mjs")) {
          next();
          return;
        }
        response.setHeader("Content-Type", "text/javascript");
        response.end(readFileSync(join(root, "build/pdf.worker.min.mjs")));
      });
      server.middlewares.use(`/${PDF_DATA_PREFIX}`, (request, response, next) => {
        const path = normalize(decodeURIComponent((request.url ?? "").split("?", 1)[0]!.replace(/^\//u, "")));
        if (!files.has(path.split(sep).join("/"))) {
          next();
          return;
        }
        response.setHeader("Content-Type", path.endsWith(".js") ? "text/javascript" : "application/octet-stream");
        response.end(readFileSync(join(root, path)));
      });
    },
    generateBundle() {
      for (const file of pdfDataFiles()) {
        this.emitFile({ type: "asset", fileName: `${PDF_DATA_PREFIX}${file}`, source: readFileSync(join(root, file)) });
      }
    },
  };
}
