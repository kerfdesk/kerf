import { copyFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

// Cloudflare Pages serves demo/index.html at /demo/ and demo.html at /demo, and the same for /docs. With both files in
// the output folder each address answers 200 itself, with no redirect between them. The folder is the build's own
// (dist/ by default), so a build into another folder (--outDir) is complete there.
function pagesAtBothAddresses(pages: string[]): Plugin {
  let outDir = resolve(__dirname, "dist");
  return {
    name: "kerf-pages-at-both-addresses",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      for (const page of pages) copyFileSync(resolve(outDir, `${page}/index.html`), resolve(outDir, `${page}.html`));
    },
  };
}

// Three fully static pages: `npm run build` writes dist/, which Cloudflare Pages serves as is.
// index.html is the product page; demo/index.html is the sandbox, the terminal's own interface
// (../ui/src) on a simulated core; docs/index.html is the Docs page (src/docs). All three run under
// the strict CSP in public/_headers, so nothing may be inlined: no inline scripts (the
// module-preload polyfill is off) and no assets as data: URIs.
export default defineConfig({
  plugins: [react(), pagesAtBothAddresses(["demo", "docs"])],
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
      input: { main: resolve(__dirname, "index.html"), demo: resolve(__dirname, "demo/index.html"), docs: resolve(__dirname, "docs/index.html") },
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
