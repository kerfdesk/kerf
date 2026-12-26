// The polish found on the live desk, in a real browser on the desk's simulated core, each as the defect it was:
//   - the top bar with every readout on (reference feeds, Keep Awake, a live account, an agent wallet, DMS, the rate
//     guard, the recorder, the weekend countdown, desks, a strategy) says every value whole at 1920x1080,
//     1536x864 and 1280x720: the account and the net exposure were cut with an ellipsis. Since v1.2.1 the quiet readouts
//     (Keep Awake, the recorder, the rate guard) are rows of Desk Health and the bar keeps the ones that are active or need attention;
//   - the chart's legends, with every study on, are one row of chips that covers a small part of the candles,
//     and the words are there on hover or a click: they stacked over a short chart;
//   - the bottom panel's twelve tabs are all reachable without scrolling sideways: Scripts, Rules and News
//     were hidden behind a scroll at 1280x720;
//   - the three cockpit modes with every layer on hold at the three sizes, every new control has its tooltip and
//     the new badges are readable (WCAG AA) on the dark theme.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { shortOfAA, measureContrast } from "./contrast-probe.mjs";
import { VIEWPORTS, skip, startDesk } from "./desk-page.mjs";
import { probeLayout } from "./layout-probe.mjs";
import { weekTimeAt } from "../src/weekend.ts";
import { LEGEND_MAX_SHARE } from "../src/chartLegends.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("polish");
});

after(async () => {
  await desk?.stop();
});

const ADDRESS = "0x1234567890abcdef1234567890abcdef12345678";
const AGENT = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const EVERY_STUDY = "tpo,footTable,magnets,absorption,oiProfile,whaleVwap,oi,funding,basis,markOracle";

// every chip of the top bar

/** the desk as a live account with an agent wallet sees it, with every chip of the top bar on; `warn`: the rate guard slowing down and the recorder having dropped records, which makes the bar fuller still */
async function everyChip({ name = "Main desk account", positions = true, warn = false } = {}) {
  await desk.post("/api/desks/start", { address: await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().hello().accounts[0].address) });
  // a strategy: the script engine of the page is compiled while the desk starts
  await desk.page.waitFor(
    () => {
      try {
        window.__KERF_SANDBOX__.post("/api/script/strategy/start", { name: "Always long", source: "enter_long(close > 0)", coin: "HYPE", interval: "1m", limits: { max_notional_usd: 500, max_trades_per_hour: 6, kill_on_drawdown_usd: 50 }, entry: "ioc", exit: "flatten", order_usd: 200 });
        return true;
      } catch (error) {
        return /already trades|at most/.test(String(error.message));
      }
    },
    { what: "the strategy to start" },
  );
  // the strategies are read again while the SCRIPTS tab is shown: that is where the chip hears of the new one
  await desk.bottomTab("^Scripts");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-strategies-chip]")), { what: "the strategies chip" });
  await desk.bottomTab("^Open orders");
  const now = (await desk.state()).now;
  await desk.post("/api/guard/weekend", { mode: "auto", start: weekTimeAt(now + 3 * 3_600_000), end: weekTimeAt(now + 27 * 3_600_000) });
  await desk.page.evaluate(
    (accountName, address, agent, withPositions, warning) => {
      window.__KERF_SANDBOX__.mangle = new Function(
        "message",
        `if (message.t !== "state") return message;
         return { ...message,
           keep_awake: { on: true, display: true, active: true, method: "SetThreadExecutionState", error: null },
           reference: { allowed: true, quotes: [] },
           dms: { ...message.dms, enabled: true, armed: true, simulated: false },
           ${withPositions ? "exposure: { net_usd: 12840, long_usd: 20400, short_usd: 7560, gross_usd: 27960, positions: 3 }," : ""}
           rate_guard: { ...message.rate_guard, state: ${warning ? '"budget-low"' : '"ok"'}, sent: 1824, budget_left: 900 },
           recording: { ...message.recording, dropped: ${warning ? 3 : 0} } };`,
      );
      const core = window.__KERF_SANDBOX__.desk();
      const hello = core.hello();
      core.send({ ...hello, sandbox: false, account: address, account_role: { kind: "master" }, accounts: [{ name: accountName, address }], agent, agent_approved: true, zero_trust: { ...hello.zero_trust, reference_feeds: true } });
    },
    name,
    ADDRESS,
    AGENT,
    positions,
    warn,
  );
  await desk.run(6);
  // the chips of the bar (a bar short of room keeps the rest in Desk Health, counted on its button): they are in the page whether the bar shows them or not
  await desk.page.waitFor(() => document.querySelector("[data-desks-chip]") && document.querySelector("[data-strategies-chip]") && document.querySelector("[data-ref-feeds]") && document.querySelector("[data-health-chip=dms]"), { what: "every chip" });
}

const chips = () =>
  desk.page.evaluate(() => {
    const bar = document.querySelector("header.hdr");
    const seen = (el) => Boolean(el) && el.offsetParent !== null && el.getBoundingClientRect().width > 0;
    const text = (selector) => document.querySelector(selector)?.innerText.replace(/\s+/g, " ").trim() ?? null;
    const all = [...bar.querySelectorAll("[data-chip]")];
    return {
      level: Number(bar.dataset.fit),
      scroll: [bar.scrollWidth, bar.clientWidth],
      // every chip of the bar is in the page; the ones the bar had no room for are hidden and counted
      total: all.length,
      shownChips: all.filter(seen).length,
      hiddenChips: Number(bar.dataset.chipsHidden ?? 0),
      ref: seen(document.querySelector("[data-ref-feeds]")),
      desks: seen(document.querySelector("[data-desks-chip]")),
      strategies: seen(document.querySelector("[data-strategies-chip]")),
      health: [...bar.querySelectorAll("[data-health-chip]")].map((el) => el.dataset.healthChip).sort(),
      weekend: seen(document.querySelector("[data-weekend-countdown]")),
      dms: seen(bar.querySelector("[data-health-chip=dms]")),
      account: seen(document.querySelector("[data-hdr-account]")) ? text("[data-hdr-account]") : null,
      agentWord: seen(document.querySelector("[data-agent]")) ? text("[data-agent]") : null,
      exposure: seen(document.querySelector("[data-exposure]")) ? text("[data-exposure]") : null,
      exposureTitle: document.querySelector("[data-exposure]")?.title ?? "",
      refText: text("[data-ref-feeds]"),
      setup: seen([...bar.querySelectorAll("button")].find((b) => b.textContent.trim() === "Setup")),
      kill: [...bar.querySelectorAll("button")].filter((b) => /^(cancel all|flatten all)$/i.test(b.textContent.trim()) && seen(b)).length,
      right: bar.getBoundingClientRect().right,
      setupRight: [...bar.querySelectorAll("button")].find((b) => b.textContent.trim() === "Setup")?.getBoundingClientRect().right ?? 0,
    };
  });

test("the top bar with every readout on says every value whole at three sizes, calm and with the rate guard and the recorder warning: nothing is cut, nothing reaches past the window, the account, the net exposure and both kill switches are complete, and what the bar had no room for is in Desk Health", { skip }, async () => {
  for (const warn of [false, true]) {
    for (const [width, height] of VIEWPORTS) {
      const at = `${width}x${height}${warn ? " with warnings" : ""}`;
      await desk.open({ width, height });
      await everyChip({ warn });
      const shown = await chips();
      assert.ok(shown.scroll[0] <= shown.scroll[1], `${at}: the bar does not overflow (${shown.scroll.join(" in ")})`);
      // the chips of a live desk: reference feeds, desks, a strategy, the dead man's switch; with warnings the rate guard and the recorder too
      const expected = warn ? ["api", "dms", "rec"] : ["dms"];
      assert.deepEqual(shown.health, expected, `${at}: the health chips of the bar`);
      assert.equal(shown.total, expected.length + 4, `${at}: every chip is in the page (the reference feeds, the desks, a strategy and the weekend countdown besides)`);
      assert.equal(shown.shownChips + shown.hiddenChips, shown.total, `${at}: each one is in the bar or counted as left it for want of room (${shown.shownChips} shown, ${shown.hiddenChips} left)`);
      if (width >= 1920) assert.equal(shown.hiddenChips, 0, `${at}: a bar this wide keeps them all`);
      assert.equal(shown.setup, true, `${at}: Setup is on the bar`);
      assert.equal(shown.kill, 2, `${at}: both kill switches`);
      assert.ok(shown.setupRight <= shown.right + 0.5, `${at}: Setup stays in the bar`);
      // the account: its name, to the room there is, and its address while the bar is not at its tightest level
      assert.match(shown.account, /^Main desk/i, `${at}: the account's name`);
      if (shown.level < 2) assert.match(shown.account, /0x1234\.\.\.5678$/, `${at}: and its address whole`);
      assert.equal(shown.agentWord, null, `${at}: an approved agent says nothing in the bar (its row is in the account menu)`);
      assert.match(shown.exposure, /^Net \+\$12,840$/, `${at}: the net exposure whole`);
      assert.match(shown.exposureTitle, /Open positions: 3 · gross \$28\.0K · long \$20\.4K \/ short \$7\.6K/, `${at}: the split in the tooltip`);
      assert.ok(shown.refText === "Ref prices on (read-only)" || shown.refText === "Ref prices on" || shown.refText === "Ref on" || !shown.ref, `${at}: the reference badge says it is on: ${shown.refText}`);
      if (width >= 1920) assert.ok(shown.ref && shown.desks && shown.strategies && shown.dms, `${at}: every chip is on the bar at 1920`);
      const defects = await desk.page.evaluate(probeLayout);
      assert.deepEqual(defects, [], `${at}: the layout holds, the top bar's values included`);
      // the quiet readouts are rows of Desk Health: Keep Awake, the recorder, the rate guard
      await desk.page.click(() => document.querySelector("[data-desk-health]"));
      await desk.page.waitFor(() => document.querySelector('[data-health-row="awake"]') !== null, { what: "Desk Health" });
      const rows = await desk.page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-health-row]")].map((el) => [el.dataset.healthRow, el.querySelector("[data-health-value]")?.innerText.trim() ?? null])));
      assert.equal(rows.awake, "On", `${at}: Keep Awake is on`);
      assert.equal(rows.dms, "Armed", `${at}: the dead man's switch is armed`);
      assert.equal(rows.api, "Act 1.8K", `${at}: the rate guard counts the actions sent`);
      assert.match(rows.rec, /MiB$/, `${at}: the recorder`);
      assert.equal(rows.reference, "On", `${at}: the reference feeds`);
      assert.equal(rows.desks, "2 desks");
      assert.equal(rows.weekend !== undefined, true, `${at}: the weekend countdown`);
      await desk.key("Escape");
      // the agent wallet: in the account's menu
      await desk.page.click(() => document.querySelector("[data-hdr-account]"));
      await desk.page.waitFor(() => document.querySelector("[data-agent-row]") !== null, { what: "the account menu" });
      assert.match(await desk.text("[data-agent-row]"), /0xabcd\.\.\.abcd · Approved on chain/i, `${at}: the agent wallet whole`);
      await desk.key("Escape");
      assert.deepEqual(desk.page.errors, []);
    }
  }
});

test("a very long account name gives way, not the bar; a bar that is not crowded keeps its words in full", { skip }, async () => {
  const name = "Treasury sub-account for the quarterly rebalancing and funding carry";
  await desk.open({ width: 1280, height: 720 });
  await everyChip({ name, warn: true });
  const crowded = await chips();
  assert.match(crowded.account, /^Treasury/, "the name, to the room there is");
  assert.ok(crowded.scroll[0] <= crowded.scroll[1], "the bar does not overflow");
  assert.equal(await desk.page.evaluate((full) => [...document.querySelectorAll("header.hdr button")].find((b) => b.title.includes("Trading account"))?.title.includes(full), name), true, "the whole name is in the tooltip");
  assert.deepEqual(await desk.page.evaluate(probeLayout), [], "a name cut on purpose at its width is not a defect, the rest is whole");
  // nobody trades yet and the desk is quiet: the labels are in full
  await desk.open({ width: 1920, height: 1080 });
  assert.equal((await chips()).level, 0, "an empty bar at 1920 needs no compact form");
  assert.equal((await chips()).refText, null, "no reference feeds, no badge");
});

// the chart's legends

test("with every study on the legends are one row of chips over a short chart: at most a quarter of the candles' height, the words on hover or a click, and the notes under one chip", { skip }, async () => {
  for (const [width, height] of [[1488, 812], [1280, 720]]) {
    const at = `${width}x${height}`;
    await desk.open({ width, height, coin: "BTC", prefs: { "kerf.pulseChart": "candles", "kerf.chart.analysis": EVERY_STUDY, "kerf.chart.flow": "cvd,footprint,vpvr,heatmap" } });
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    // v1.2.1: under a centre column of 420 px (a 1280x720 window) the Perp Pulse's line leaves the classic page, so the candles keep 300 px
    assert.equal(await desk.exists("[data-perp-pulse]"), height >= 800, `${at}: the Perp Pulse card is there, as on the live desk, from a window of 800 px`);
    await desk.run(300);
    await desk.page.waitFor(() => document.querySelectorAll("[data-legend-chip]").length >= 4, { what: "the legend chips", timeout: 60_000 });
    await desk.page.evaluate(() => document.querySelector("main [data-axis-rows]").scrollIntoView({ block: "center" }));
    await desk.frame();
    const facts = await desk.page.evaluate(() => {
      const wrap = document.querySelector("main [data-axis-rows]");
      const top = wrap.getBoundingClientRect().top;
      const note = wrap.querySelector("[data-flow-note]");
      const row = wrap.querySelector("[data-legend-row]").getBoundingClientRect();
      const panes = [...wrap.querySelectorAll("[data-chart-pane]")].map((p) => p.getBoundingClientRect().top - top);
      // the candles' own height: down to the first pane under the price, else down to the time axis
      const plot = panes.length ? Math.min(...panes) : wrap.getBoundingClientRect().height - 28;
      return { plot, row: row.height, block: note.getBoundingClientRect().height, chips: [...wrap.querySelectorAll("[data-legend-chip]")].map((c) => c.dataset.legendChip), open: note.dataset.legendOpen ?? null };
    });
    assert.deepEqual(facts.chips, ["absorption", "oi", "whale", "notes"], `${at}: a chip for each layer that is on, and one for the notes`);
    assert.ok(facts.block / facts.plot <= LEGEND_MAX_SHARE, `${at}: the legends cover ${Math.round((facts.block / facts.plot) * 100)}% of the candles (${facts.block}px of ${Math.round(facts.plot)}px), at most ${LEGEND_MAX_SHARE * 100}%`);
    assert.equal(facts.open, null, `${at}: closed until asked for`);
    // the words are in the page for a reader that cannot hover, and none of them is on screen while closed
    assert.match(await desk.text('[data-chart-legend="absorption"]'), /^Absorption ▲ bid held: support ▼ ask held: resistance/, `${at}: the legend's words`);
    assert.match(await desk.text('[data-chart-legend="oi"]'), /^OI profile new longs [\d.]+ new shorts/);
    assert.match(await desk.text('[data-chart-legend="whale"]'), /^VWAP of prints >= \$25k, recorded /);
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-legend-box]")].filter((box) => box.getBoundingClientRect().width > 4).length), 0, `${at}: no box on the candles`);
    // the chip's own words and its tooltip
    assert.match(await desk.text('[data-legend-chip="oi"]'), /^OI L (0|[+-][\d.]+[KMB]?) S (0|[+-][\d.]+[KMB]?)$/);
    assert.match(await desk.text('[data-legend-chip="whale"]'), /^Whale VWAP [\d,.]+$/);
    assert.match(await desk.text('[data-legend-chip="notes"]'), /^[i!] \d$/);
    assert.match(await desk.page.evaluate(() => document.querySelector('[data-legend-chip="oi"]').title), /OI profile · new longs .* · net longs .* · net shorts .*\. Click to keep it open\.$/);
    // hover opens the words, and they go when the pointer does; the box is above the row, on the chart
    const where = await desk.page.evaluate(() => {
      document.querySelector('[data-legend-chip="oi"]').scrollIntoView({ block: "center" });
      const r = document.querySelector('[data-legend-chip="oi"]').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: where.x, y: where.y });
    await desk.frame();
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-flow-note]").dataset.legendOpen), "oi", `${at}: the pointer on a chip opens its words`);
    const box = await desk.page.evaluate(() => {
      const b = document.querySelector('[data-legend-box="oi"]').getBoundingClientRect();
      const row = document.querySelector("[data-legend-row]").getBoundingClientRect();
      return { bottom: b.bottom, rowTop: row.top, width: b.width, height: b.height };
    });
    assert.ok(box.width > 100 && box.bottom <= box.rowTop + 0.5, `${at}: the box opens above the row (${JSON.stringify(box)})`);
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 400 });
    await desk.frame();
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-flow-note]").dataset.legendOpen ?? null), null, `${at}: and it closes when the pointer goes`);
    // a click keeps the notes open; Escape lets go
    await desk.press("^[i!] \\d$", "[data-flow-note]");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-flow-note]").dataset.legendOpen), "notes");
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 400 });
    await desk.frame();
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-flow-note]").dataset.legendOpen), "notes", `${at}: a click keeps it open`);
    const notes = await desk.text("[data-flow-notes]");
    assert.match(notes, /TPO from Hyperliquid's 30m candles/, `${at}: the TPO's source is a note`);
    assert.match(notes, /magnets: positions read by X-Ray, \d+ accounts?/, `${at}: and the magnets'`);
    assert.match(notes, /OI profile: recorded from/);
    await desk.probe(`${at} · a legend open`);
    await desk.key("Escape");
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-flow-note]").dataset.legendOpen ?? null), null, `${at}: Escape closes it`);
    await desk.probe(`${at} · legends`);
  }
});

test("a legend that says the recording is off or dropped records is amber on its chip, and the warning comes first in the notes", { skip }, async () => {
  await desk.open({ width: 1280, height: 720, prefs: { "kerf.pulseChart": "candles", "kerf.chart.flow": "cvd" } });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.run(400);
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().dropRecords(7));
  await desk.run(200);
  await desk.page.waitFor(() => /7 records dropped/.test(document.querySelector("[data-flow-notes]")?.innerText ?? ""), { what: "the note about dropped records", timeout: 60_000 });
  assert.match(await desk.text('[data-legend-chip="notes"]'), /^! \d$/, "a warning's chip says ! and not i");
  // the chip's colour eases in: read it once the transition has ended
  await desk.page.waitFor(() => getComputedStyle(document.querySelector('[data-legend-chip="notes"]')).color === "rgb(239, 195, 88)", { what: "the amber chip", timeout: 5_000 });
  const first = await desk.page.evaluate(() => document.querySelector("[data-flow-notes]").firstElementChild.innerText);
  assert.match(first, /7 records dropped/, "the warning is the first note");
});

// the bottom panel's tabs

const TABS = ["log", "orders", "positions", "proposals", "basket", "stress", "analytics", "desks", "alerts", "scripts", "rules", "news"];

/** counts as a long session has them: the log in the hundreds, rules, headlines */
async function longSession() {
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = new Function(
      "message",
      `if (message.t !== "state") return message;
       const row = (i) => ({ t_ms: 1000 + i, owner: "chase#1", kind: "place", coin: "HYPE", detail: "BUY 1 @ 64.1", result: "ok", ok: true, paper: true, fill: false });
       return { ...message, exec_log: Array.from({ length: 143 }, (_, i) => row(i)),
         news: { ...(message.news ?? {}), allowed: true, webhook: { path: "/api/hook/v1/news", enabled: true }, items: Array.from({ length: 28 }, (_, i) => ({ id: i, t_ms: i, headline: "headline " + i, source: "test", coins: [], matched: [] })) } };`,
    );
  });
  for (const name of ["a", "b", "c", "d", "e", "f"]) await desk.post("/api/rules/save", { rule: { name, coin: "BTC", match: "all", triggers: [{ kind: "price_above", px: 1e9 }], actions: [{ kind: "alert" }], cooldown_s: 60, max_fires_per_hour: 4, max_notional_usd: null, live: false } });
  await desk.run(8);
}

const strip = () =>
  desk.page.evaluate(() => {
    const list = document.querySelector("[data-bottom-tabs]");
    const tabs = [...list.querySelectorAll("[data-tab]")].map((el) => ({ id: el.dataset.tab, shown: el.offsetParent !== null, selected: el.getAttribute("aria-selected") === "true", text: el.innerText.replace(/\s+/g, " ").trim() }));
    const more = list.querySelector("[data-bottom-more]");
    return { scroll: [list.scrollWidth, list.clientWidth], scrollLeft: list.scrollLeft, tabs, more: more && more.offsetParent !== null ? more.innerText.replace(/\s+/g, " ").trim() : null };
  });

test("all twelve bottom tabs are reachable without scrolling sideways at three sizes: the ones that do not fit are in a More menu with their counts, and a tab chosen there takes its place in the strip", { skip }, async () => {
  let moreSeen = 0;
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await longSession();
    // Positions: its bulk buttons shared the row up to v1.2.0, which was the narrowest case
    await desk.press("^Positions", '[data-bottom-panel] [role="tablist"]');
    await desk.run(2);
    const shown = await strip();
    assert.deepEqual(shown.tabs.map((t) => t.id), TABS, `${at}: the twelve tabs, in order (PROPOSALS, v1.2.3, stands after Positions)`);
    assert.ok(shown.scroll[0] <= shown.scroll[1], `${at}: the strip does not scroll (${shown.scroll.join(" in ")})`);
    assert.equal(shown.scrollLeft, 0);
    const hiddenIds = shown.tabs.filter((t) => !t.shown).map((t) => t.id);
    // v1.2.1: the bulk buttons stand in the tab row only where the row holds them and every tab; in a narrower row they are a line of
    // their own under the strip (shown once a position is open), so choosing Positions no longer sends half the tabs into the More menu
    // (v1.2.3: with PROPOSALS as the twelfth tab the row holds all of them and the bulk buttons only above 1920 px: see the test after this one)
    const bulkInRow = await desk.exists('[data-bottom-panel] [role="tablist"] [data-bulk-bar]');
    // the narrower type of v1.3.1 leaves room for both at 1920: in the row they are allowed only when no tab pays for it
    if (width < 1920) assert.equal(bulkInRow, false, `${at}: the bulk buttons are a line of their own, so the strip holds its twelve tabs`);
    if (bulkInRow) assert.deepEqual(hiddenIds, [], `${at}: the bulk buttons stand in the row and every tab is still there`);
    const onLog = await (async () => {
      await desk.press("^Execution log", '[data-bottom-panel] [role="tablist"]');
      await desk.run(2);
      const seen = (await strip()).tabs.filter((t) => !t.shown).map((t) => t.id);
      await desk.press("^Positions", '[data-bottom-panel] [role="tablist"]');
      await desk.run(2);
      return seen;
    })();
    assert.deepEqual(hiddenIds, onLog, `${at}: Positions hides the same tabs as the execution log does: the strip does not change with the tab`);
    if (width >= 1920) {
      assert.deepEqual(hiddenIds, [], `${at}: they all fit`);
      assert.equal(shown.more, null, `${at}: no More button when nothing is hidden`);
    } else if (hiddenIds.length === 0) {
      assert.equal(shown.more, null, `${at}: no More button when nothing is hidden`);
    } else {
      moreSeen += 1;
      assert.match(shown.more, new RegExp(`^MORE ${hiddenIds.length} ▾$`, "i"), `${at}: the button says how many`);
      // the hidden ones are the tail, never one in the middle
      const firstHidden = shown.tabs.findIndex((t) => !t.shown);
      assert.ok(shown.tabs.slice(firstHidden).every((t) => !t.shown || t.selected), `${at}: what is hidden is the end of the row`);
      assert.ok(shown.tabs.find((t) => t.selected).shown, `${at}: the chosen tab is in view`);
      await desk.press("^More", "[data-bottom-panel]");
      await desk.page.waitFor(() => Boolean(document.querySelector("[data-bottom-more-menu]")), { what: "the More menu" });
      const items = await desk.page.evaluate(() => [...document.querySelectorAll("[data-bottom-more-menu] [data-more-item]")].map((el) => [el.dataset.moreItem, el.innerText.replace(/\s+/g, " ").trim(), el.title]));
      assert.deepEqual(items.map((i) => i[0]), hiddenIds, `${at}: the menu lists what is hidden, in order`);
      // the counts of the tabs that have them: the 28 headlines, the 6 rules
      for (const [id, text] of items) {
        if (id === "news") assert.match(text, /^news 28$/i, `${at}: the headlines counted`);
        if (id === "rules") assert.match(text, /^rules 6$/i, `${at}: the rules counted`);
        if (id === "scripts") assert.match(text, /^scripts$/i);
      }
      assert.ok(items.every((i) => i[2].length > 10), `${at}: a tooltip on each`);
      // (the menu alone: it floats over the page, and since v1.2.1 its button stands further right, above the cards' own buttons)
      await desk.probe(`${at} · the More menu open`, "[data-bottom-more-menu]");
      // a tab from the menu: chosen, shown in the strip, and the menu is gone
      const pick = hiddenIds.at(-1);
      await desk.press(`^${items.at(-1)[1].replace(/ \d+$/, "")}`, "[data-bottom-more-menu]");
      await desk.run(2);
      assert.ok(!(await desk.exists("[data-bottom-more-menu]")), `${at}: the menu closes`);
      const after = await strip();
      assert.equal(after.tabs.find((t) => t.selected).id, pick, `${at}: ${pick} is the chosen tab`);
      assert.ok(after.tabs.find((t) => t.id === pick).shown, `${at}: and it is in the strip, where a tab is looked for`);
      assert.ok(after.scroll[0] <= after.scroll[1], `${at}: still no scroll`);
      // Escape closes the menu without a choice (Positions again: its bulk buttons are what the row is short of)
      await desk.press("^Positions", '[data-bottom-panel] [role="tablist"]');
      await desk.run(2);
      await desk.press("^More", "[data-bottom-panel]");
      await desk.key("Escape");
      assert.ok(!(await desk.exists("[data-bottom-more-menu]")), `${at}: Escape closes it`);
    }
    await desk.probe(`${at} · the tab strip`);
  }
  assert.ok(moreSeen > 0, "the More menu was opened at one size at least: the counts of a long session do not fit a 1280 px row");
});

test("the bulk buttons stand in the tab row only where it holds every tab beside them (a 2560 px window), and the strip is the same on every tab", { skip }, async () => {
  await desk.open({ width: 2560, height: 1440 });
  await longSession();
  const hidden = async () => (await strip()).tabs.filter((t) => !t.shown).map((t) => t.id);
  await desk.press("^Positions", '[data-bottom-panel] [role="tablist"]');
  await desk.run(2);
  assert.equal(await desk.exists('[data-bottom-panel] [role="tablist"] [data-bulk-bar]'), true, "in the row at 2560 px");
  assert.deepEqual(await hidden(), [], "with every tab");
  assert.equal((await strip()).more, null);
  await desk.press("^Execution log", '[data-bottom-panel] [role="tablist"]');
  await desk.run(2);
  assert.deepEqual(await hidden(), [], "and the strip is the same on the log");
  await desk.probe("2560 · the tab strip");
});

test("the tab that is chosen from the palette or a hotkey is never behind the More menu, and the strip is measured again when the window changes", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  await longSession();
  await desk.press("^Positions", '[data-bottom-panel] [role="tablist"]');
  await desk.palette("open news");
  await desk.key("Enter");
  await desk.run(2);
  const news = await strip();
  assert.equal(news.tabs.find((t) => t.selected).id, "news");
  assert.ok(news.tabs.find((t) => t.id === "news").shown, "News, chosen by the palette, is in view");
  // the window grows: everything is there again, the button is gone
  await desk.page.viewport(1920, 1080);
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelector("[data-bottom-more]")?.offsetParent === null, { what: "the strip to be measured again" });
  assert.deepEqual((await strip()).tabs.filter((t) => !t.shown), []);
});

// the three cockpit modes with every layer on

test("CLEAN, SCALPER and ORDERFLOW with every layer on (every study of the menu, all four flow views, the links, orders and tasks of every kind) overlap and clip nothing at three sizes", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height, coin: "BTC", prefs: { "kerf.pulseChart": "candles", "kerf.chart.analysis": EVERY_STUDY } });
    await desk.post("/api/oneclick/arm", { on: true });
    const mark = (await desk.state()).selected.ctx.mark;
    await desk.post("/api/oneclick/order", { coin: "BTC", is_buy: true, px: Number((mark * 0.998).toFixed(1)), usd: 100 });
    await desk.post("/api/chase/start", { coin: "BTC", is_buy: true, usd: 300, offset_ticks: 12, max_chase_bps: 5 });
    await desk.post("/api/twap/start", { coin: "BTC", is_buy: true, usd: 2000, duration_min: 10 });
    await desk.post("/api/rules/save", { rule: { name: "r", coin: "BTC", match: "all", triggers: [{ kind: "vpin_above", value: 0.6 }], actions: [{ kind: "alert" }], cooldown_s: 60, max_fires_per_hour: 4, max_notional_usd: null, live: true } });
    for (const mode of ["Clean", "Scalper", "Orderflow"]) {
      await desk.press(`^${mode}$`, "[data-cockpit-switch]");
      await desk.run(60);
      // a chart panel too small for its tools shows them by a switch
      if (await desk.exists('[data-chart-tools-toggle][aria-pressed="false"]')) await desk.press("^Tools$", "[data-chart-strip]");
      for (const view of ["CVD", "Footprint", "VPVR", "Heatmap"]) {
        const on = await desk.page.evaluate((v) => [...document.querySelectorAll("[data-chart-tools] button[aria-pressed]")].find((b) => b.textContent.trim() === v)?.getAttribute("aria-pressed"), view);
        if (on === "false") await desk.press(`^${view}$`, "[data-chart-tools]");
      }
      await desk.run(60);
      assert.equal(await desk.stored("kerf.chart.analysis"), EVERY_STUDY, `${at} · ${mode}: every study stays on`);
      await desk.probe(`${at} · ${mode} with every layer on`);
      // with the book's views on the side, and the bottom panel on each of its tabs that a mode puts there (on a short window the
      // positions are a tab of the stack under the chart, behind the tape or X-Ray: they are brought forward for it)
      if (!(await desk.exists("[data-bottom-panel]"))) {
        await desk.page.click(() => document.querySelector('[data-ws-tab="positions"]'));
        await desk.page.waitFor(() => Boolean(document.querySelector("[data-bottom-panel]")), { what: "the positions" });
      }
      for (const tab of ["^Open orders", "^Positions", "^Alerts"]) {
        await desk.bottomTab(tab);
        await desk.probe(`${at} · ${mode} · ${tab.slice(1)}`);
      }
    }
  }
});

const TOOLTIP_AREAS = ["[data-cockpit-switch]", "[data-link-menu]", "[data-perp-pulse]", "[data-flow-signals]", "[data-dom-extra]", "[data-rules-tab]", "[data-news-tab]", "[data-import-panel]", "[data-toxicity-guard]", "[data-chart-tools]", "[data-legend-row]", "[data-bottom-tabs]", "[data-studies-menu]", "[data-rule-editor]", "[data-mcp-panel]", "[data-bottom-more-menu]"];

/** the controls of the areas that have no tooltip of their own or from the box around them */
const bareControls = () =>
  desk.page.evaluate((areas) => {
    const out = [];
    for (const area of areas) {
      for (const root of document.querySelectorAll(area)) {
        for (const el of root.querySelectorAll('button, [role="tab"], [role="switch"], [role="menuitem"], [role="menuitemcheckbox"], select, input, textarea, [data-link-chip]')) {
          if (el.offsetParent === null) continue;
          let tip = false;
          for (let n = el; n && n !== root.parentElement; n = n.parentElement) if (n.getAttribute?.("title")) tip = true;
          if (!tip) out.push(`${area} <${el.tagName.toLowerCase()}> "${(el.innerText || el.getAttribute("aria-label") || el.placeholder || "").trim().replace(/\s+/g, " ").slice(0, 30)}"`);
        }
      }
    }
    return [...new Set(out)];
  }, TOOLTIP_AREAS);

test("every control of the new features has a tooltip: the mode switch, the panel links, the pulse card, the flow strip, the tape and X-Ray, the rules and their editor, the news, the import, the legends, the bottom tabs and the MCP panel", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, coin: "BTC", prefs: { "kerf.pulseChart": "candles", "kerf.chart.analysis": EVERY_STUDY } });
  await desk.post("/api/rules/save", { rule: { name: "r", coin: "BTC", match: "all", triggers: [{ kind: "vpin_above", value: 0.6 }], actions: [{ kind: "alert" }], cooldown_s: 60, max_fires_per_hour: 4, max_notional_usd: null, live: false } });
  await desk.press("^Orderflow$", "[data-cockpit-switch]");
  await desk.run(80);
  if (await desk.exists('[data-chart-tools-toggle][aria-pressed="false"]')) await desk.press("^Tools$", "[data-chart-strip]");
  const missing = [];
  const look = async (where) => missing.push(...(await bareControls()).map((m) => `${where}: ${m}`));
  await look("orderflow");
  await desk.press("^Studies", "[data-chart-tools]");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-studies-menu]")), { what: "the studies menu" });
  await look("studies");
  await desk.key("Escape");
  // the tabs of the bottom panel (rules, news, scripts) are panels of their own in a workspace: back to the fixed page for them
  await desk.press("^Orderflow$", "[data-cockpit-switch]");
  await desk.page.waitFor(() => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the fixed page" });
  await desk.run(10);
  await desk.bottomTab("^Rules");
  await look("rules");
  await desk.press("^New rule$", "[data-rules-tab]");
  await look("rule editor");
  // v1.2.1: the editor is the shared dialog, and Esc closes it
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-rule-editor]") === null, { what: "the editor to close on Esc" });
  await desk.bottomTab("^News");
  await look("news");
  await desk.press("^Scripts", '[data-bottom-panel] [role="tablist"]');
  await desk.press("^Backtest", "main");
  await look("backtest and import");
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-overlay] .modal")), { what: "Setup" });
  await desk.press("^Feeds & MCP", "[data-overlay] .modal");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-mcp-inspector-tool]")), { what: "the Inspector" });
  await look("mcp");
  assert.deepEqual(missing, [], `controls without a tooltip:\n${missing.join("\n")}`);
});

test("the new badges and chips read on the dark theme: ON-EXCHANGE and LOCAL, the panel links, the pulse states, the reference and Keep Awake chips, the legend chips and the More tab are all at WCAG AA (4.5 to 1 for small text)", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, coin: "BTC", prefs: { "kerf.perpPulse": "open", "kerf.pulseChart": "candles", "kerf.chart.layout": "2", "kerf.chart.analysis": EVERY_STUDY } });
  await everyChip();
  await desk.post("/api/oneclick/arm", { on: true });
  const mark = (await desk.state()).selected.ctx.mark;
  await desk.post("/api/oneclick/order", { coin: "BTC", is_buy: true, px: Number((mark * 0.998).toFixed(1)), usd: 100 });
  await desk.post("/api/chase/start", { coin: "BTC", is_buy: true, usd: 300, offset_ticks: 12, max_chase_bps: 5 });
  await desk.post("/api/twap/start", { coin: "BTC", is_buy: true, usd: 2000, duration_min: 10 });
  await desk.post("/api/rules/save", { rule: { name: "r", coin: "BTC", match: "all", triggers: [{ kind: "vpin_above", value: 0.6 }, { kind: "position", state: "flat" }], actions: [{ kind: "alert" }], cooldown_s: 60, max_fires_per_hour: 4, max_notional_usd: null, live: true } });
  await desk.run(60);
  const SELECTORS = "[data-placement], [data-link-chip], [data-pulse-state], [data-pulse-venue] td, [data-pulse-simulated], [data-aggregate], [data-ref-feeds], [data-awake], [data-recording], [data-desks-chip], [data-strategies-chip], [data-exposure] span, [data-legend-chip], [data-bottom-more], [data-bottom-more-menu] button, [data-trigger-chip], [data-rule-live], [data-action-chip], [data-news-coin], [data-news-matched], [data-cockpit-mode], [data-card-away], [data-tab]";
  const short = [];
  let measured = 0;
  const measure = async (where) => {
    const rows = await desk.page.evaluate(measureContrast, SELECTORS);
    measured += rows.length;
    short.push(...shortOfAA(rows).map((row) => `${where}: ${JSON.stringify(row)}`));
    return rows;
  };
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.run(30);
  assert.ok(await desk.exists("[data-pulse-state]"), "the pulse card's venue states are on screen");
  const maker = await measure("smart maker");
  assert.ok(maker.some((r) => r.selector.startsWith("span[local]")) || maker.some((r) => r.text === "Local"), "a LOCAL badge was measured");
  assert.ok(maker.some((r) => /^chart\d|blue|lime/.test(r.selector) || r.selector.includes("[")), "the link chips were measured");
  await desk.bottomTab("^Open orders");
  const orders = await measure("open orders");
  assert.ok(orders.some((r) => r.text === "Exch" || r.text === "On-exchange"), "an ON-EXCHANGE badge was measured");
  await desk.bottomTab("^Rules");
  await measure("rules");
  await desk.press("^Orderflow$", "[data-cockpit-switch]");
  await desk.run(60);
  await measure("orderflow");
  await desk.press("^Clean$", "[data-cockpit-switch]");
  await desk.run(30);
  await measure("clean");
  assert.ok(measured > 150, `${measured} texts measured`);
  assert.deepEqual(short, [], `texts under 4.5:1 on the dark theme:\n${short.join("\n")}`);
});
