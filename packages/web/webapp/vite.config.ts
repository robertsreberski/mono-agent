/// <reference types="vitest/config" />

import react from "@vitejs/plugin-react";
import { pdfAssets } from "./pdf-assets";
import { sharedSourceAliases } from "./shared-sources";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { configDefaults } from "vitest/config";

const DIAGRAM_MODULE = /\/node_modules\/(?:mermaid|@mermaid-js)\//u;
const PDF_MODULE = /\/node_modules\/pdfjs-dist\//u;

export default defineConfig({
  resolve: { alias: sharedSourceAliases },
  base: "/",
  plugins: [
    react(),
    pdfAssets(),
    VitePWA({
      // NOT `autoUpdate`: that reloads the page the moment a deploy lands, which
      // on the installed console means losing the transcript on screen -- and a
      // streaming turn with it. The staged build is applied by
      // `service-worker-update.ts` at a moment that costs nothing.
      registerType: "prompt",
      includeAssets: ["notification-sw.js"],
      // The server customizes this public template per host. Keeping manifest
      // generation off also prevents Workbox from precaching a generic copy.
      manifest: false,
      workbox: {
        importScripts: ["notification-sw.js"],
        globPatterns: ["**/*.{js,css,html,svg,png,ico,woff2}"],
        // Diagram chunks load only after the Mermaid import, and pdf.js, its
        // worker and its data only when a PDF is shown, so a console that never
        // draws one never downloads them. They are cached on first use.
        globIgnores: ["icon.svg", "icon-192.png", "icon-512.png", "apple-touch-icon.png", "favicon.ico", "assets/diagram/**", "assets/pdf/**"],
        runtimeCaching: [{
          urlPattern: ({ sameOrigin, url }) => sameOrigin && url.pathname.startsWith("/assets/diagram/"),
          handler: "CacheFirst",
          // Same name as DIAGRAM_RENDERER_CACHE in `src/diagram-renderer.ts`.
          options: { cacheName: "diagram-renderer" },
        }, {
          urlPattern: ({ sameOrigin, url }) => sameOrigin && url.pathname.startsWith("/assets/pdf/"),
          handler: "CacheFirst",
          // Same name as PDF_RENDERER_CACHE in `src/pdf-reader.ts`.
          options: { cacheName: "pdf-renderer" },
        }],
        // The Chrome side panel loads `/?embed=sidepanel` (the console keeps the
        // param while embedded). Serving that navigation from the precache would
        // replay the shell's headers from install time; a stale
        // `frame-ancestors` would then block the panel until the next build.
        navigateFallbackDenylist: [/[?&]embed=/, /^\/api\//, /^\/healthz$/, /^\/(?:manifest\.webmanifest|icon(?:-192\.png|-512\.png|\.svg)|apple-touch-icon\.png|favicon\.ico|console-icon-preview\.png)(?:\?|$)/],
        cleanupOutdatedCaches: true
      }
    })
  ],
  server: {
    host: "0.0.0.0",
    port: 5050,
    strictPort: true,
    allowedHosts: [".ts.net"]
  },
  preview: {
    host: "0.0.0.0",
    port: 5050,
    strictPort: true,
    allowedHosts: [".ts.net"]
  },
  build: {
    outDir: "dist",
    target: "es2022",
    rollupOptions: {
      // The console, and the PDF export's drawing page (`src/pdf-export-page.ts`),
      // which the server loads into a headless browser only. It sits with the
      // diagram chunks, outside the precache.
      input: {
        index: fileURLToPath(new URL("./index.html", import.meta.url)),
        "pdf-export": fileURLToPath(new URL("./src/pdf-export-page.ts", import.meta.url)),
      },
      output: {
        entryFileNames: (chunk) => chunk.name === "pdf-export" ? "assets/diagram/[name]-[hash].js" : "assets/[name]-[hash].js",
        // Mermaid and its lazily loaded diagram types, and pdf.js, apart from
        // the precached app.
        chunkFileNames: (chunk) => chunk.moduleIds.some((id) => DIAGRAM_MODULE.test(id))
          ? "assets/diagram/[name]-[hash].js"
          : chunk.moduleIds.some((id) => PDF_MODULE.test(id)) ? "assets/pdf/[name]-[hash].js" : "assets/[name]-[hash].js",
        // pdf.js's worker is imported as a URL. A `.js` name is served as a
        // script whatever the server knows about `.mjs`.
        assetFileNames: (asset) => asset.names.some((name) => name.startsWith("pdf.worker"))
          ? "assets/pdf/[name]-[hash].js"
          : "assets/[name]-[hash][extname]",
        manualChunks(id) {
          // Diagram chunks import the dynamic-import helper. Kept apart, it does
          // not tie them to the index chunk, which rehashes on every UI edit.
          if (id.includes("vite/preload-helper")) return "preload-helper";
          if (!id.includes("/node_modules/")) return undefined;
          // Initial, not lazy: the editor must mount with the composer for
          // gesture-bound focus. Cache its stable vendor code separately.
          if (id.includes("/prosemirror-")) return "composer-editor";
          if (id.includes("@assistant-ui/react-markdown")) return "markdown";
          // remark-gfm is imported from app code, so without this it would land
          // in the index chunk that rehashes on every UI edit.
          if (/remark-gfm|mdast-util-gfm|micromark-extension-gfm|markdown-table/.test(id)) return "markdown";
          if (id.includes("@assistant-ui")) return "assistant-ui";
          return undefined;
        }
      }
    }
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    exclude: [...configDefaults.exclude, "**/*.browser.test.tsx"],
    css: true
  }
});
