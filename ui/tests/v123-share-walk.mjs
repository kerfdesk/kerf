// The walk of share mode's net: every screen of the audit's tours on the simulated desk (made to hold recognisable values, tests/v123-share-lib.mjs),
// scanned for what must not be on screen. A command line and the library of the gate test (tests/v123-share-net.test.mjs).
//
//   node tests/v123-share-walk.mjs --share 1            share mode on, everything hidden (the strict level)
//   node tests/v123-share-walk.mjs --share identity     on, amounts shown
//   node tests/v123-share-walk.mjs --share off          off: what the net must find (it proves the net catches)
//   options: --tours <regex>  --size 1366x768  --workers 1|2  --shots <dir> (save a picture of each screen)  --sandbox <dir>  --json <file>

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Desk } from "./desk-page.mjs";
import { OWN_REGION, PUBLIC_CANVAS_TEXT } from "../src/shareMode.ts";
import { ME, MANGLE, MANGLE_SANDBOX, scanPage } from "./v123-share-lib.mjs";
import { PRICE_TEXTS } from "./v123-share-prices.mjs";
import { Context, Tour, buildMoreTours, buildTours, config, runJobs } from "./v123-audit-run.mjs";
import { buildSandboxHere } from "./v123-visual-lib.mjs";
import { chooseIn } from "./select-drive.mjs";

/** The tours the net walks: every workspace, every bottom tab, the main tabs, Setup, every panel alone, every pop-out, the dialogs and menus. */
export const SHARE_TOURS = /^(ws-|bottom-|main-classic|setup|panel-|pop-|dialogs-|left-panel|banners|chart-dock|chart-classic|share-)/;

/** The screens of 1.2.3 and of the copy desk, which the audit's tours do not reach: an agent's proposals, the Agent Scorecard, the copy followers. */
export function shareTours() {
  const tours = [];
  // the accounts the simulated core itself has saved (its own account and "Example follower"): a copy of one to the other
  const LEADER = "0x0000000000000000000000000000000000000000";
  const FOLLOWER = "0x00000000000000000000000000000000000000b1";
  tours.push(
    new Tour("share-proposals", { labs: false, slices: ["full"], matrix: "dpr1" }, async (c) => {
      await c.trade();
      const propose = (spec) => c.page.evaluate((s) => window.__KERF_SANDBOX__.propose(s), spec);
      await propose({ coin: "BTC", side: "buy", size_usd: 87, reason: "Funding turned negative and the book is thin on the offer: a passive buy joins the bid.", client: "desk-agent" });
      await c.desk.run(1);
      await propose({ coin: "HYPE", side: "sell", size_usd: 63, client: "second-agent" });
      await c.desk.run(2);
      await c.step("notices", async () => {
        await c.page.waitFor(() => document.querySelector("[data-proposal-card]") !== null, { what: "a proposal notice" });
      });
      await c.step("tab", () => c.bottomTab("proposals"), { optional: true });
      await c.step(
        "scorecard-agents",
        async () => {
          await c.page.click(() => document.querySelector("[data-proposals-scorecard]"));
          await c.page.waitFor(() => document.querySelector('[aria-label="Execution scorecard"]') !== null, { what: "the Execution Scorecard" });
          await c.page.click(() => document.querySelector("[data-scorecard-agents-tab]"));
          await c.page.waitFor(() => document.querySelector("[data-agents-tab] [data-agent-row], [data-agents-tab] [data-empty-state]") !== null, { what: "the agents" });
        },
        { optional: true, probe: { scope: '[aria-label="Execution scorecard"]', kill: false } },
      );
      // the card as a person reads it: the reason opened, a size above $50 (needs two presses) armed by the first, one rejected (it goes into the history)
      await c.step(
        "armed-and-history",
        async () => {
          await c.desk.key("Escape");
          await propose({ coin: "ETH", side: "buy", size_usd: 90, reason: "Basis widened. ".repeat(40), client: "desk-agent" });
          await c.desk.run(2);
          await c.page.evaluate(() => document.querySelector("[data-proposal-more]")?.click());
          // a press in the first moment after a proposal came does not count (READ_MS in proposals.ts): the button is off until then
          await c.page.waitFor(() => document.querySelector('[data-proposal-confirm][data-armed="0"]')?.disabled === false, { what: "a Confirm that can be pressed", timeout: 4000 });
          await c.page.evaluate(() => document.querySelector('[data-proposal-confirm][data-armed="0"]')?.click());
          await c.page.waitFor(() => document.querySelector('[data-proposal-confirm][data-armed="1"]') !== null, { what: "the first press arming a proposal", timeout: 4000 });
          await c.page.evaluate(() => [...document.querySelectorAll("[data-proposal-card]")].find((card) => card.querySelector('[data-proposal-confirm][data-armed="0"]'))?.querySelector("[data-proposal-reject]")?.click());
          await c.desk.run(2);
        },
        { optional: true },
      );
      await c.step("tab-history", () => c.bottomTab("proposals"), { optional: true });
    }),
  );
  // 1.2.3, the surfaces that name a file of this computer, a token or an agent: Connect your AI (as the sandbox, whose simulator answers the test, and as a real
  // desk, whose token the core would not give), the MCP Inspector's answers, Setup's Appearance and Recording, a strategy that proposes
  const own = (id, options, run) => {
    const tour = new Tour(id, { slices: ["full"], matrix: "dpr1", ...options }, run);
    tour.hook = { mangle: options.sandbox ? MANGLE_SANDBOX : MANGLE };
    tours.push(tour);
  };
  const openConnect = async (c) => {
    await c.click("[data-desk-health]");
    await c.appears('[data-health-row="connect-ai"]', "the Connect your AI row");
    await c.click('[data-health-row="connect-ai"]');
    await c.appears("[data-connect-ai]", "the Connect your AI dialog");
    await c.page.waitFor(() => document.querySelector("[data-connect-state]")?.getAttribute("data-connect-state") !== "loading", { what: "the MCP settings read" });
    await c.desk.run(2);
  };
  own("share-connect", { labs: false, sandbox: true }, async (c) => {
    await c.step("open", () => openConnect(c), { probe: { scope: "[data-connect-ai]", kill: false } });
    await c.step(
      "tested",
      async () => {
        await c.click("[data-connect-test]");
        await c.page.waitFor(() => document.querySelector("[data-connect-result]") !== null, { what: "the result of the test", timeout: 15_000 });
      },
      { probe: { scope: "[data-connect-ai]", kill: false } },
    );
    await c.step("copy-blocks-open", async () => {
      await c.desk.openDetails("[data-connect-ai]");
    }, { probe: { scope: "[data-connect-ai]", kill: false } });
  });
  own("share-connect-live", { labs: false }, async (c) => {
    await c.step("open", () => openConnect(c), { probe: { scope: "[data-connect-ai]", kill: false } });
    await c.step(
      "tested",
      async () => {
        await c.click("[data-connect-test]");
        await c.page.waitFor(() => document.querySelector("[data-connect-result]") !== null, { what: "the result of the test", timeout: 15_000 });
      },
      { probe: { scope: "[data-connect-ai]", kill: false }, optional: true },
    );
    await c.step("copy-blocks-open", async () => {
      await c.desk.openDetails("[data-connect-ai]");
    }, { probe: { scope: "[data-connect-ai]", kill: false } });
  });
  own("share-mcp", { labs: true, sandbox: true }, async (c) => {
    await c.step("setup", async () => {
      await c.openSetup();
      await c.setupLevel("advanced");
      await c.setupTab("feeds");
      await c.desk.openDetails();
    }, { probe: { scope: "[data-setup]", kill: false }, sweep: "[data-setup-body]" });
    for (const tool of ["get_portfolio_risk", "analyze_trade_journal", "get_whale_activity"]) {
      await c.step(
        `inspector-${tool}`,
        async () => {
          await c.page.waitFor(() => document.querySelector("[data-mcp-inspector-tool]") !== null, { what: "the Inspector's tool list", timeout: 15_000 });
          await chooseIn(c.page, "[data-mcp-inspector-tool]", tool);
          await c.desk.frame();
          await c.click("[data-mcp-inspector-run]");
          await c.page.waitFor(() => document.querySelector("[data-mcp-result]") !== null, { what: "the Inspector's answer", timeout: 15_000 });
          await c.page.evaluate(() => [...document.querySelectorAll("[data-mcp-result] button")].filter((b) => b.textContent.trim() === "Expand all").forEach((b) => b.click()));
          await c.desk.frame();
        },
        { probe: { scope: "[data-setup]", kill: false }, optional: true },
      );
    }
  });
  own("share-appearance", { labs: false }, async (c) => {
    // the core says where its theme file is and what is wrong in it (a background image given as a path of this computer)
    await c.page.evaluate((me) => {
      window.__KERF_SANDBOX__.desk().send({
        t: "theme",
        theme: { name: "Dusk", author: "A. Person", colors: { bid: "#a6e3a1" } },
        problems: [{ level: "warning", key: "background.image", value: me.imagePath, why: "the image must be a file name in the config folder, not a path" }],
        file: me.themePath,
        source: "file",
        rev: 9,
      });
    }, ME);
    await c.desk.run(2);
    await c.step(
      "appearance",
      async () => {
        await c.openSetup();
        await c.setupLevel("advanced");
        await c.setupTab("workspace");
        await c.desk.openDetails();
        await c.page.waitFor(() => document.querySelector("[data-theme-path]") !== null, { what: "the theme's path" });
      },
      { probe: { scope: "[data-setup]", kill: false }, sweep: "[data-setup-body]" },
    );
  });
  own("share-strategies", { labs: true }, async (c) => {
    await c.trade();
    await c.desk.post("/api/script/strategy/start", {
      name: "Always long",
      source: "enter_long(close > 0)",
      coin: "HYPE",
      interval: "1m",
      limits: { max_notional_usd: 500, max_trades_per_hour: 6, kill_on_drawdown_usd: 80 },
      entry: "smart_maker",
      exit: "chase_close",
      order_usd: 200,
      mode: "propose",
    });
    await c.desk.run(30);
    await c.step("strategies", async () => {
      await c.bottomTab("scripts");
      await c.desk.press("^Strategies$", "[data-script-side]");
      await c.desk.run(2);
    });
    await c.step("backtest", async () => {
      await c.desk.press("^Backtest$", "[data-script-side]");
      await c.desk.run(2);
    });
    await c.step("proposals", () => c.bottomTab("proposals"), { optional: true });
  });
  tours.push(
    new Tour("share-scorecard", { labs: false, slices: ["full"], matrix: "dpr1" }, async (c) => {
      await c.trade();
      await c.step(
        "journal",
        async () => {
          await c.page.click(() => document.querySelector("[data-desk-health]"));
          await c.page.waitFor(() => document.querySelector('[data-health-row="fees"]') !== null, { what: "Desk Health" });
          await c.page.click(() => document.querySelector('[data-health-row="fees"]'));
          await c.page.waitFor(() => document.querySelector('[aria-label="Execution scorecard"]') !== null, { what: "the Execution Scorecard" });
        },
        { probe: { scope: '[aria-label="Execution scorecard"]', kill: false } },
      );
    }),
  );
  tours.push(
    new Tour("share-copy", { labs: false, slices: ["full"], matrix: "dpr1" }, async (c) => {
      await c.trade();
      await c.bottomTab("desks");
      await c.step("desks", null);
      await c.step(
        "copy-followers",
        async () => {
          await c.desk.post("/api/copy/config", { leader: LEADER, followers: [{ address: FOLLOWER, sizing: { mode: "equity" }, enabled: true }] });
          await c.desk.run(4);
        },
        { optional: true },
      );
      // a wallet the person watches, with a name of their own
      await c.step(
        "xray-wallets",
        async () => {
          await c.desk.post("/api/xray/watch", { address: "0x4be2f1a7c93d58e06b1a2c7d90e3f5a8b6c4d712", label: "Nick Hidden Whale", kind: "whale" });
          await c.desk.run(4);
          await c.desk.press("^X-Ray$", "aside[data-left-column]");
          await c.desk.press("^Wallets", "[data-xray-header]");
          await c.page.waitFor(() => document.querySelector("[data-xray-wallets]") !== null, { what: "the wallets view" });
          await c.desk.run(4);
        },
        { optional: true },
      );
    }),
  );
  return tours;
}

/** The regions that hold a market's own figures, where a `$` amount is not the person's: the book, the tape, the market list and the stats cards. */
export const PUBLIC_SELECTORS = ["[data-public]"];
/** The symbols of the sandbox's markets and the dollars: a number in front of one of them is a size. */
export const SYMBOLS = ["HYPE", "BTC", "ETH", "SOL", "XRP", "DOGE", "SUI", "NVDA", "TSLA", "GOLD", "SP500", "USDC", "USD"];
/** What the chart draws of the market's own figures: a wall of the book, a whale's liquidation. */
export const PUBLIC_CANVAS = PUBLIC_CANVAS_TEXT.map((pattern) => pattern.source);

const state = { share: "", strict: true, numbers: new Set(), results: [], shots: null };

const baseOpen = Desk.prototype.open;
Desk.prototype.open = function open(options = {}) {
  const suffix = state.share ? `&share=${state.share}` : "";
  return baseOpen.call(this, { ...options, query: `${options.query ?? ""}${suffix}` });
};

const baseView = Context.prototype.view;
Context.prototype.view = async function view(name, look = {}) {
  await baseView.call(this, name, { ...look, shot: state.shots ? look.shot : false });
  const record = this.sink[this.sink.length - 1];
  if (!record || record.unreachable || record.skipped) return;
  try {
    const numbers = await this.page.evaluate(() => window.__PRIVATE__ ?? []);
    for (const n of numbers) state.numbers.add(n);
    const { hits, stats } = await this.page.evaluate(scanPage, { strict: state.strict, terms: [...ME.names, ME.tokenHint, ME.agentName, "jdoe-private", "Main desk", "Scalps", "Sandbox paper account", "Example follower", "Example hedge", "Nick Hidden Whale", "desk-agent", "second-agent"], numbers: [...state.numbers], publicSelectors: PUBLIC_SELECTORS, priceTexts: PRICE_TEXTS, ownSelectors: [OWN_REGION], symbols: SYMBOLS, canvasPublic: PUBLIC_CANVAS });
    state.results.push({ id: record.id, size: record.size, hits, stats: { ...stats, chip: await this.page.evaluate(() => document.querySelector("[data-share-chip]") !== null) } });
  } catch (error) {
    state.results.push({ id: record.id, size: record.size, hits: [], error: String(error.message).slice(0, 200) });
  }
};

/**
 * Walks the tours that match `tours` at `size` with share mode as `share` says ("1", "identity" or "" for off). Returns { results, scenes }:
 * one result per screen { id, size, hits }.
 */
export async function walk({ share, scan = share !== "identity" ? "strict" : "identity", tours = SHARE_TOURS, size = [1366, 768], workers = 2, sandboxDir, shots = null, log = () => {} }) {
  state.share = share === "off" ? "" : share;
  // what the screens are searched for: "strict" looks for amounts and dollars too (a page that shows amounts is searched this way to prove it does)
  state.strict = scan === "strict";
  state.results = [];
  state.numbers = new Set();
  state.shots = shots;
  config.shots = Boolean(shots);
  if (shots) config.out = path.resolve(shots);
  const all = [...buildTours(), ...buildMoreTours(), ...shareTours()].filter((tour) => tours.test(tour.id) && (!tour.hook || tour.id.startsWith("share-")));
  for (const tour of all) tour.hook ??= { mangle: MANGLE };
  const jobs = all.map((tour) => ({ tour, size, dpr: 1 }));
  const scenes = await runJobs(jobs, { workers, sandboxDir, log });
  return { results: state.results, scenes, tours: all.map((t) => t.id) };
}

/** A short text of what was found: one line per kind and place, the first sample of each. */
export function summarise(results) {
  const byKey = new Map();
  for (const r of results) {
    for (const h of r.hits) {
      const key = `${h.kind}|${h.where}|${h.text.replace(/\d/g, "#").slice(0, 60)}`;
      const entry = byKey.get(key) ?? { ...h, scenes: new Set(), count: 0 };
      entry.scenes.add(r.id);
      entry.count += 1;
      byKey.set(key, entry);
    }
  }
  return [...byKey.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.where.localeCompare(b.where));
}

async function main() {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const at = args.indexOf(`--${name}`);
    return at >= 0 && args[at + 1] && !args[at + 1].startsWith("--") ? args[at + 1] : fallback;
  };
  const share = option("share", "1");
  const tours = option("tours", "") ? new RegExp(option("tours", ""), "i") : SHARE_TOURS;
  const size = option("size", "1366x768").split("x").map(Number);
  const sandboxDir = option("sandbox", "") || buildSandboxHere("kerf-share-");
  const shots = option("shots", "");
  if (shots) mkdirSync(shots, { recursive: true });
  const started = Date.now();
  const { results, scenes, tours: walked } = await walk({ share, tours, size, workers: Number(option("workers", "2")), sandboxDir, shots: shots || null, log: console.log });
  const found = summarise(results);
  for (const scene of scenes) if (scene.unreachable || scene.skipped) console.log(`not reached: ${scene.id} at ${scene.size.join("x")}: ${scene.unreachable ?? scene.skipped}`);
  console.log(`\n${walked.length} tours, ${results.length} screens, ${Math.round((Date.now() - started) / 1000)} s; share ${share}; ${state.numbers.size} private numbers; ${found.length} kinds of hit`);
  const total = results.reduce((sum, r) => ({ texts: sum.texts + (r.stats?.texts ?? 0), attributes: sum.attributes + (r.stats?.attributes ?? 0), canvas: sum.canvas + (r.stats?.canvas ?? 0), masks: sum.masks + (r.stats?.masks ?? 0) }), { texts: 0, attributes: 0, canvas: 0, masks: 0 });
  console.log(`scanned: ${JSON.stringify(total)}; screens with under 15 texts: ${results.filter((r) => (r.stats?.texts ?? 0) < 15).map((r) => r.id).join(", ") || "none"}`);
  console.log(`share- screens: ${results.filter((r) => r.id.startsWith("share-")).map((r) => r.id).join(", ")}`);
  const counts = {};
  for (const h of found) counts[h.kind] = (counts[h.kind] ?? 0) + 1;
  console.log(JSON.stringify(counts));
  for (const h of found) console.log(`${h.kind.padEnd(8)} ${h.where.padEnd(40)} ${h.text}${h.term ? `  [${h.term}]` : ""}  (${[...h.scenes].slice(0, 2).join(", ")}${h.scenes.size > 2 ? ` +${h.scenes.size - 2}` : ""})`);
  const json = option("json", "");
  if (json) writeFileSync(json, JSON.stringify({ share, results, found: found.map((h) => ({ ...h, scenes: [...h.scenes] })) }, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
