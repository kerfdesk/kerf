// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { siteBuild } from "./site-build.ts";

// Static pages: `npm run build` writes dist/, which Cloudflare Pages serves as is. site-build.ts writes the text of each page into its HTML.
// index.html is the product page and features/index.html the whole list of what KERF does; demo/index.html is the sandbox, the terminal's own interface
// (../ui/src) on a simulated core; docs/index.html is the Docs page (src/docs); check/index.html is the fee check (src/check), the one page that asks
// another host for something: Hyperliquid's public API. 404.html is the answer to an address that is no page. All run under
// the strict CSP in public/_headers, so nothing may be inlined: no inline scripts (the
// module-preload polyfill is off) and no assets as data: URIs.
export default defineConfig({
  plugins: [react(), siteBuild()],
  // the terminal's sources are outside this folder: they use this folder's React
  resolve: { dedupe: ["react", "react-dom"] },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    // the sandbox's largest file is the desk's own interface and its simulated core in one: the
    // two import each other, so split apart their files would load in the wrong order. It was under
    // 1600 kB; with the free workspace, Setup in five tabs, the Whale Dossier and Tilt Guard, and the
    // simulator of each, it is 1727 kB (the desk is 1394 kB of it, ui/vite.config.ts says what grew).
    // With v1.2.1 (the design system, the Connect Wallet wizard, Desk Health) it is 2372 kB.
    // The limit has about 10% of room over that.
    chunkSizeWarningLimit: 2600,
    rollupOptions: {
      input: { main: resolve(__dirname, "index.html"), demo: resolve(__dirname, "demo/index.html"), docs: resolve(__dirname, "docs/index.html"), check: resolve(__dirname, "check/index.html"), bots: resolve(__dirname, "bots/index.html"), features: resolve(__dirname, "features/index.html"), lost: resolve(__dirname, "404.html") },
      // React is the one thing the pages share: it gets a file of its own, cached for all of them.
      // The chart library and the KERF Script engine (WebAssembly kept as text, which imports
      // nothing) are files of their own too.
      output: {
        manualChunks: (id) => {
          if (id.includes("/node_modules/lightweight-charts/") || id.includes("/node_modules/fancy-canvas/")) return "charts";
          if (id.includes("/node_modules/")) return "react";
          if (id.includes("/ui/src/demo/scriptWasm.ts")) return "script-engine";
          return undefined;
        },
      },
    },
  },
  server: { host: "127.0.0.1" },
});
