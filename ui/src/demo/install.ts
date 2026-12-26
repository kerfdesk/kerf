// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Puts the simulated core where ../store.ts looks for its transport. This module must be imported
// before anything that imports the store: the store connects as it loads.
//
// The page's address tunes the sandbox (the tests use it): ?seed=42 fixes the market, ?frozen=1
// stops the clock until `__KERF_SANDBOX__.run(ticks)` is called, ?bots=1 starts three simulated bots (the BOTS chip), ?wow=1 starts
// in the public demo's "wow" mode (./wow.ts: the simulated Binance quotes, Walls, Whale Bubbles and a Live R:R box on the chart). It is
// the default of the website's /demo page (?wow=0 refuses it there); anywhere else the sandbox keeps its plain defaults. ?labs=1 switches the
// Experimental / Labs modules on (Script, News-to-Trade, Pairs / Spread, Edge Radar): they are off by default, here as on a real desk; the tests
// that exercise those modules open the sandbox with it (tests/desk-page.mjs, `labs`). ?account=1 binds
// the preset `Simulated account` (the /demo page's default too; ?account=0 refuses it): no wallet is ever needed to walk Setup.
// The market the desk opens on is BTC, as a fresh desk's is (crates/kerf/src/core_start_market.rs): what a visitor of /demo sees first. ?coin=ETH opens
// another. A page with a fixed seed (?seed=42, every fixture of the tests and of the site's own audits) keeps HYPE, the market they are written on.

import { createSandbox } from "./transport.ts";
import type { Sandbox } from "./transport.ts";
import { setDefaultShell, shellSeed } from "../deskShell.ts";
import { setDefaultBookRefresh } from "../bookPace.ts";
import { labsSeed, seedLabs } from "./prefs.ts";
import { applyWowSettings, presetAccountWanted, wowWanted } from "./wow.ts";
import { PALETTES } from "../theme/palettes.ts";

const params = new URLSearchParams(location.search);
const seed = Number(params.get("seed"));
// the wow mode's overlays and feeds are the chart's saved choices: they are written before the page reads them (this module runs first)
const wow = wowWanted(location.search);
if (wow) {
  try {
    applyWowSettings(localStorage);
  } catch {
    // no storage: the preset is a nicety
  }
}

// the Experimental / Labs switch is OFF here too (the public demo opens as the focused core); ?labs=1 turns it on where the browser has no choice of its own yet
const labsAsked = labsSeed(location.search);
if (labsAsked !== null) {
  try {
    seedLabs(localStorage, labsAsked);
  } catch {
    // no storage: the switch starts off
  }
}

// v1.3: the desk the address names (the classic desk of v1.2.3 for the tests of its screens), where the browser has no choice of its own yet.
// A default, not a saved setting: a first start stays a first start.
const deskAsked = shellSeed(location.search);
if (deskAsked !== null) setDefaultShell(deskAsked);
// how often the book is drawn where the settings have no choice: the tests ask for Live (`book=live`, tests/browser.mjs `withBook`), so what they read
// right after the clock moved is the book of that moment and no screenshot lands in a slide of the rows; a test of the Calm book asks for it
const bookAsked = params.get("book");
if (bookAsked === "live" || bookAsked === "calm") setDefaultBookRefresh(bookAsked);

// ?px=BTC:1234567 starts a market at another price: how the desk holds a long number (tests/v131-long-price-visual.test.mjs)
const priceAsked = /^(.+):([\d.]+)$/.exec(params.get("px") ?? "");

export const sandbox: Sandbox = createSandbox({
  seed: params.has("seed") && Number.isFinite(seed) ? seed : undefined,
  frozen: params.get("frozen") === "1",
  bots: params.get("bots") === "1",
  wow,
  account: presetAccountWanted(location.search, location.pathname),
  // ?theme=0: a core of 1.2.2, which has no theme file (the tests of the Appearance card use it)
  theme: params.get("theme") !== "0",
  prices: priceAsked ? { [priceAsked[1]]: Number(priceAsked[2]) } : undefined,
  // in a pop-out window `coin` is the WINDOW's market (popout.ts), not the desk's: the desk behind it stays where the rules above put it
  coin: (params.has("pop") ? null : params.get("coin")) ?? (params.has("seed") ? undefined : "BTC"),
});

const scope = globalThis as { __KERF_TRANSPORT__?: unknown; __KERF_SANDBOX__?: Sandbox };
scope.__KERF_TRANSPORT__ = sandbox.transport;
scope.__KERF_SANDBOX__ = sandbox;

// ?palette=<id>: a starter palette written as the theme file at the start (screenshots of a window in KERF Night, Catppuccin Mocha ...)
const paletteAsked = PALETTES.find((p) => p.id === params.get("palette"));
if (paletteAsked) {
  // the simulated engine takes it once it has started: asked again until then (for at most 10 s)
  const write = (left: number) => {
    try {
      sandbox.post("/api/theme", { theme: paletteAsked.theme });
    } catch {
      if (left > 0) setTimeout(() => write(left - 1), 200);
    }
  };
  setTimeout(() => write(50), 0);
}

// The desk's CSV exports are plain links to the engine. Here they are built in the page.
document.addEventListener(
  "click",
  (event) => {
    const link = (event.target as Element | null)?.closest?.("a[href]");
    const href = link?.getAttribute("href") ?? "";
    if (!href.startsWith("/api/")) return;
    event.preventDefault();
    if (!href.includes(".csv")) return;
    const url = URL.createObjectURL(new Blob([sandbox.csv(href)], { type: "text/csv" }));
    const download = document.createElement("a");
    download.href = url;
    download.download = href.startsWith("/api/analytics/leaks.csv") ? "kerf-sandbox-leaks.csv" : href.startsWith("/api/analytics.csv") ? "kerf-sandbox-days.csv" : "kerf-sandbox-fills.csv";
    download.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  true,
);
