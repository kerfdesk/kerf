// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `npm run dev` serves the UI with hot reload and proxies the API to a running terminal.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    // a font is never inlined as a data: URI (the page's font-src is 'self'): the shipped faces (src/fonts.css) are files of assets/
    assetsInlineLimit: (file: string) => (file.endsWith(".woff2") ? false : undefined),
    // the desk's own code is one file: 1100 kB with the rules, the MCP panel, the cockpit modes, the links and the import, 1394 kB with
    // the free workspace, Setup in five tabs, the Whale Dossier, Tilt Guard and the chart's navigation. It grew by many parts, not one:
    // the components are 58% of it and the largest single module (the chart) is 47 kB of source. Setup (about 170 kB with the
    // extensions and MCP panels) is the one whole part that could load on its own, but the desk is served from this machine, so a split
    // saves no transfer and would put a load behind the first click on Setup. 1505 kB with Setup's three steps and the unlock dialog,
    // the ticket's summary and the fee line, the X-Ray tape rows and the dossier's scale, the chart strip and the window classes of the
    // workspaces, the head-room chip and the palette's new commands: again many parts, about 110 kB together. 1632 kB with v1.1's
    // first half: the chart's overlays (walls, whale liquidations, the ghost line, bubbles, fills), the R:R box drawn on the canvas,
    // key levels and the two panes, the Execution Leak Audit, the VIP tier card, the feeds switch and the built-in whale names
    // (200 names, about 20 kB of it). The limit has about 16% of room over the size now, for the second half of v1.1.
    // 1883 kB with v1.2.0, again many parts and no single one: the Shield's six states with the banner and its Resume, the High RTT
    // badge, the stuck-exit banner on every tab of the bottom panel, the toast lane that measures the page and keeps off its controls,
    // the one layout of the chart's labels (R:R box, entry line and reference tags in separate rows), BOOK | DOM | MARKETS as tabs of the
    // left column, the hotkey scheme by physical key with the migration of old defaults, the execution log's store of 1000 rows,
    // the R:R box's one sizing object with the defaults that fit the account, the folded task line, and the sandbox's shield and link
    // simulation (it is in the same file, because /demo is this desk on a simulated core). About 3900 lines of source were added in
    // 60 files. The limit has about 11% of room over the size now.
    // 2166 kB with v1.2.3, again many parts and no single one: the proposals (notices, the tab, the review and its limits), the Agent
    // Scorecard, Connect your AI, strategies that propose, the theme (tokens, six palettes, Appearance, the contrast rules), share
    // mode with its net over the page and the canvases, layout files with their review, the TAPE by aggressor and the recording
    // block, and the same again for the simulated core, which is in the same file. The limit has about 10% of room over the size now.
    // 2349 kB with v1.3 before its later stages: the one cost calculation with its estimate and receipt types, the new desk (the top
    // bar, the three modes and their pages, the drawers, the focus view, the lean ticket, the first questions), and the same for the
    // simulated core. The limit has about 13% of room over that size: the queue model and the estimate line of v1.3 are still to come.
    // 2666 kB with v1.3 at RC6: the Bots screen and its windows, KERF Night, the shared layout parts (kit) and every window on them
    // (Review in four pages, Automation, Setup themes, Connect Wallet, the stopped desk, the status line, the ladder card), and the
    // same for the simulated core. About 10% of room over that size.
    // 2905 kB with v1.3.1: the new look (Inter and its icons, the menus and Setup as rows), the bot page with its panels and samples, How KERF earns.
    // About 10% of room over that size.
    // 3104 kB at RC13: pairs with more than two legs and the pair chart, a bot's samples, limits and Resume, Copy's day loss limit, the pictures of the
    // strategies, the order form kept whole over a reload, the plain words of the core's alarms, and the same for the simulated core. About 9% of room.
    chunkSizeWarningLimit: 3400,
    // the libraries apart from the desk's own code: each file stays under the limit, and a new
    // build of the desk leaves the libraries' files (and their cache) as they were
    rollupOptions: {
      output: {
        manualChunks: {
          charts: ["lightweight-charts"],
          react: ["react", "react-dom"],
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    proxy: {
      "/api": "http://127.0.0.1:8787",
      "/ws": { target: "ws://127.0.0.1:8787", ws: true },
    },
  },
});
