// The chart's pro set in a real browser, on the desk's simulated core: the toolbar (six tools, More, the overlays, the panes),
// every overlay with data (walls, whale liquidations, the ghost line, whale bubbles, own fills, the key levels), the live R:R box
// with its numbers and buttons, the tools (measure, ray, the wick magnet) and the sub-panes. Each at the three window sizes
// where it matters, with no tag over another, nothing outside the chart, and no console error.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { CHART, drag, modClick, openChart, priceAt, read } from "./chart-drive.mjs";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("chart-pro");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1440, 900],
  [1920, 1080],
];

const data = (name, index = 0) => desk.page.evaluate((selector, n, key) => document.querySelectorAll(selector)[n]?.dataset[key] ?? null, CHART, index, name);
const summary = async () => JSON.parse((await data("chartOverlays")) ?? "null");
const boxes = async () => JSON.parse((await data("chartBoxes")) ?? "null");
const stored = (coin = "HYPE") => desk.page.evaluate((key) => JSON.parse(localStorage.getItem(`kerf.chart.drawings:${key}`) ?? "[]"), coin);
const overlayPref = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.chart.overlays") ?? "null"));
const toolsScope = "[data-chart-tools]";
const press = (pattern, scope = toolsScope) => desk.press(pattern, scope);
const pressed = (label, scope = toolsScope) => desk.page.evaluate((text, sel) => [...document.querySelectorAll(`${sel} button`)].find((b) => b.textContent.trim() === text)?.getAttribute("aria-pressed") ?? null, label, scope);
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** The page loaded again with what the browser kept: back on the chart. */
async function reload() {
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk after a reload" });
  await desk.run(8);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.page.waitFor((s) => Boolean(document.querySelector(s)?.dataset.chartPaneSize), { args: [CHART], what: "the chart after a reload" });
  await desk.run(4);
}

/**
 * Holds the page's clock at a UTC time of day on a fixed date (it runs on from there): the sandbox's hourly history, and so
 * the previous day's range, the session boxes and which of them stand inside the price range, follow the hour of the clock,
 * and a test that reads the overlays must not depend on the hour it is run at. Set before the page loads (open() does that);
 * returns what lifts it, so the next test has the real clock.
 */
async function holdClock(iso) {
  const source = `(() => { const off = ${Date.parse(iso)} - Date.now(); const R = Date; class F extends R { constructor(...a) { if (a.length === 0) super(R.now() + off); else super(...a); } static now() { return R.now() + off; } } window.Date = F; })();`;
  const { identifier } = await desk.page.cdp("Page.addScriptToEvaluateOnNewDocument", { source });
  return () => desk.page.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
}

/** Opens the chart at a size with what a test needs stored in the browser. */
const open = (width, height, prefs = {}, extra = {}) => openChart(desk, { width, height, prefs, ...extra });

/** No tag stands over another and every tag is inside the pane. */
function assertRailClean(sum, paneW, where) {
  const rail = sum.rail;
  for (let i = 0; i < rail.length; i += 1) {
    const a = rail[i];
    assert.ok(a.x >= 0 && a.x + a.w <= paneW + 0.5, `${where}: the tag "${a.text}" is inside the pane (x ${a.x}, w ${a.w}, pane ${paneW})`);
    assert.ok(a.labelY >= 6 && a.labelY <= sum.priceH - 5, `${where}: the tag "${a.text}" is inside the price area`);
    for (let j = i + 1; j < rail.length; j += 1) {
      const b = rail[j];
      const apart = Math.abs(a.labelY - b.labelY) >= 14 - 1e-6;
      const sideBySide = a.x + a.w <= b.x || b.x + b.w <= a.x;
      assert.ok(apart || sideBySide, `${where}: "${a.text}" and "${b.text}" overlap`);
    }
  }
}

test("a fresh profile draws nothing new; the toolbar has the six tools, More, the overlays and the panes, each off", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await open(width, height);
    assert.equal(await data("chartOverlays"), null, `${width}: no overlay is drawn on a fresh profile`);
    assert.equal(await data("chartBoxes"), null);
    assert.equal(await desk.count("[data-overlay-caret]"), 0, "no threshold caret while nothing is on");
    const labels = await desk.page.evaluate(() => [...document.querySelectorAll('[data-chart-tools] [data-draw-group="draw"] .seg-group button')].map((b) => b.textContent.trim()));
    assert.deepEqual(labels, ["─ Line/Ray", "╱ Trendline", "▭ Zone", "AVWAP", "Measure", "R:R"], `${width}: exactly the six tools in the row`);
    assert.ok(await desk.exists("[data-chart-tools] [data-strip-more]"), "the More menu is there");
    for (const label of ["Walls", "Whale Liq", "Ghost", "Whales", "Fills", "CVD", "OI + Funding", "Levels"]) assert.equal(await pressed(label), "false", `${label} is off`);
    // every tool of the old rows is still reachable under More
    await press("^More");
    const more = await desk.page.evaluate(() => [...document.querySelectorAll("[data-more-menu] button")].map((b) => b.textContent.trim().replace(/^[·✓]s*/, "")));
    assert.deepEqual(more, ["Channel", "Note", "Fib retracement", "Fib extension", "Short R:R box", "Fixed range volume profile"], `${width}: the rest is under More`);
    await desk.key("Escape");
    assert.equal(await desk.count("[data-more-menu]"), 0, "Esc closes the menu");
    await desk.probe(`fresh profile at ${width}x${height}`);
    assert.deepEqual(errors(), []);
  }
});

test("each overlay is one button, remembered, with a caret for its threshold once it is on", { skip }, async () => {
  await open(1440, 900, { "kerf.demo.feeds": "on" });
  for (const label of ["Walls", "Whale Liq", "Ghost", "Whales"]) {
    await press(`^${label}$`);
    assert.equal(await pressed(label), "true", `${label} is on`);
  }
  await press("^Fills$");
  assert.equal(await pressed("Fills"), "true");
  const pref = await overlayPref();
  assert.deepEqual([pref.walls.on, pref.liq.on, pref.ghost.on, pref.bubbles.on, pref.fills.on, pref.levels.on], [true, true, true, true, true, false]);
  assert.equal(await desk.count("[data-overlay-caret]"), 4, "a caret for each overlay that has a threshold (Fills has none)");
  // a threshold typed as a trader writes it is kept
  await desk.page.click((s) => document.querySelector(s), '[data-overlay-caret="walls"]');
  await desk.page.waitFor(() => document.querySelector('[data-overlay-popover="walls"]') !== null, { what: "the walls popover" });
  await desk.press("^\\$ size$", "[data-chart-popover]");
  await desk.typeInto('[data-chart-popover] input[aria-label="Wall size in dollars"]', "1.5m");
  assert.equal((await overlayPref()).walls.usd, 1_500_000);
  assert.equal((await overlayPref()).walls.mode, "usd");
  // a figure that does not read is marked, and the last good one stays
  await desk.typeInto('[data-chart-popover] input[aria-label="Wall size in dollars"]', "lots");
  assert.equal((await overlayPref()).walls.usd, 1_500_000);
  assert.ok(await desk.exists('[data-chart-popover] input[aria-invalid="true"]'));
  await desk.key("Escape");
  assert.equal(await desk.count("[data-chart-popover]"), 0);
  // it survives a reload of the page
  await reload();
  const after = await overlayPref();
  assert.equal(after.walls.usd, 1_500_000);
  assert.equal(await pressed("Walls"), "true", "the button shows it after the reload");
  assert.deepEqual(errors(), []);
});

for (const [width, height] of SIZES) {
  test(`every overlay draws from the sandbox's data at ${width}x${height}: walls, whale liquidations, the ghost line, bubbles, fills and the key levels`, { skip }, async () => {
    const all = { v: 1, walls: { on: true, mode: "median", usd: 250000, median: 5 }, liq: { on: true, minUsd: 1000, count: 8 }, ghost: { on: true, venue: "auto" }, bubbles: { on: true, minUsd: 5000 }, fills: { on: true }, levels: { on: true } };
    // 12:00 UTC: the previous day's low stands inside the price range and a session box is in view, so nine tags compete for the
    // scale's six rows (from 17:00 to 01:00 UTC the low is off the scale and eight do; in the last hour of the day no session is in view)
    const release = await holdClock("2026-12-02T12:00:00Z");
    let sum;
    try {
      await open(width, height, { "kerf.demo.feeds": "on", "kerf.chart.overlays": JSON.stringify(all) });
      // a long position and a stop, so there are fills to show
      await desk.post("/api/oneclick/arm", { on: true });
      await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
      for (let i = 0; i < 40 && !(await desk.state()).positions.some((p) => p.coin === "HYPE"); i += 1) await desk.run(60);
      await desk.run(500);
      await sleep(300);
      sum = await summary();
    } finally {
      await release();
    }
    assert.ok(sum, "the chart says what it drew");
    assert.ok(sum.bands > 0, `walls: ${sum.bands} bands`);
    // a live wall has its tag on the scale whatever else wants the rows: the biggest live wall leads the rail
    assert.ok(sum.live > 0, "a wall is live");
    assert.ok(sum.rail.some((item) => item.kind === "wall"), `a live wall has its tag; the rail: ${sum.rail.map((item) => item.text).join(" | ")} (${sum.dropped} left out)`);
    assert.ok(sum.rail.some((item) => item.kind === "liq" && /Liq \$/.test(item.text)), "a whale's liquidation price is said on the scale (here at the edge, off the candles)");
    assert.ok(sum.ghost > 2, `the ghost line has ${sum.ghost} points`);
    const ghost = sum.rail.find((item) => item.kind === "ghost");
    assert.ok(ghost && /^(Binance|Coinbase) [\d.,]+ · [+-][\d.]+ bps$/.test(ghost.text), `the ghost's tag: ${ghost?.text}`);
    assert.ok(sum.bubbles.length > 0 && sum.bubbles.every((b) => b.r >= 4 && b.r <= 12), "whale bubbles, sized");
    assert.ok(sum.bubbles.some((b) => b.address), "some of them have a wallet behind them");
    assert.ok(sum.fills.length >= 1, "your fills are arrows");
    // the fills of the exchange's history (v1.1) stand beside the session's: theirs carry the P&L they closed, the session's the markouts
    assert.ok(sum.fills.some((f) => /^\+5s \S+ \/ \+30s \S+$/.test(f.label)), `the session's fill with its markouts: ${sum.fills.map((f) => f.label).join(" | ")}`);
    for (const name of ["PDH", "PDL", "POC", "VAH", "VAL"]) if (!sum.rail.some((item) => item.text.startsWith(name))) assert.ok(sum.off > 0 || sum.dropped > 0, `${name} is on the scale or counted off it`);
    // every key level the scale holds drew its line, and its tag is on the rail or counted among the ones left out
    assert.ok(sum.rail.filter((item) => item.kind === "level").length + sum.dropped >= sum.lines.length, "no key level's tag is lost without being counted");
    assert.ok(sum.boxes.length > 0, "the sessions are boxes");
    const s = await read(desk);
    assertRailClean(sum, s.paneW, `${width}x${height}`);
    // v1.1.2: a fill's markout label keeps a margin from the price scale (it stands on the left of its arrow where the right would reach it)
    // v1.1.3: a label is drawn only where it touches no other label and no tag of the rail (the tags at the price scale stand around the last price, where
    // the newest fills are: their labels are left out here, and the arrow's tooltip says the markouts instead); each one that is drawn stays 10 px clear of the scale
    assert.ok(sum.markouts.length <= sum.fills.length, "no more labels than fills");
    for (const box of sum.markouts) {
      assert.ok(box.x >= 1.9 && box.x + box.w <= s.paneW - 9.9, `the markout label ${JSON.stringify(box)} stays 10 px clear of the scale (pane ${s.paneW} px wide)`);
      for (const tag of sum.rail) assert.ok(box.x + box.w <= tag.x || tag.x + tag.w <= box.x || box.y + 6 <= tag.labelY - 6 || tag.labelY + 6 <= box.y - 6, `the markout label ${JSON.stringify(box)} stands on the rail's "${tag.text}"`);
    }
    // a fill whose label is left out says its markouts when the pointer is on its arrow
    // (a whale's bubble over the arrow takes the pointer first: an arrow with none over it is the one to try)
    const clear = sum.fills.filter((fill) => !sum.bubbles.some((bubble) => Math.hypot(bubble.x - fill.x, bubble.y - fill.y) < bubble.r + 10));
    const arrow = clear.find((fill) => !sum.markouts.some((box) => box.id === fill.id)) ?? clear[0];
    if (arrow) {
      await desk.page.mouse("mouseMoved", s.left + arrow.x, s.top + arrow.y);
      await sleep(150);
      assert.ok(((await summary()).tip ?? []).some((line) => /^markout \+5s .* \/ \+30s .* bps$/.test(line)), `the tooltip of the arrow says the markouts: ${JSON.stringify((await summary()).tip)}`);
    }
    assert.deepEqual(errors(), []);
    await desk.probe(`overlays at ${width}x${height}`);
  });
}

test("a bubble with a wallet opens its dossier; one without a click does nothing", { skip }, async () => {
  await open(1920, 1080, { "kerf.chart.overlays": JSON.stringify({ v: 1, bubbles: { on: true, minUsd: 5000 } }) });
  await desk.run(400);
  await sleep(300);
  const sum = await summary();
  const bubble = sum.bubbles.find((b) => b.address);
  assert.ok(bubble, "a bubble with a wallet");
  const s = await read(desk);
  await desk.page.mouse("mouseMoved", s.left + bubble.x, s.top + bubble.y);
  await sleep(150);
  assert.equal(await data("chartCursor"), "pointer", "the pointer says it can be clicked");
  assert.ok((JSON.parse(await data("chartOverlays")).tip ?? [])[2]?.includes("click for the dossier"), "its tooltip says what a click does");
  await modClick(desk, s.left + bubble.x, s.top + bubble.y);
  await desk.page.waitFor(() => document.querySelector("[data-whale-card]") !== null, { what: "the dossier card" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-whale-card]").dataset.whaleCard), bubble.address);
  await desk.page.waitFor(() => document.querySelector("[data-dossier]") !== null, { what: "the dossier inside" });
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-whale-card]") === null, { what: "the card gone" });
  assert.deepEqual(errors(), []);
});

test("with the feeds off, Ghost asks for them in one popover and draws nothing until they are on", { skip }, async () => {
  await open(1440, 900);
  await press("^Ghost$");
  await desk.page.waitFor(() => document.querySelector('[data-overlay-popover="ghost-consent"]') !== null, { what: "the consent popover" });
  assert.equal(await pressed("Ghost"), "false", "the line is not on before the feeds are");
  assert.equal(await data("chartOverlays"), null);
  await desk.key("Escape");
  assert.equal(await desk.count("[data-chart-popover]"), 0);
  // with the feeds on a press is the toggle
  await open(1440, 900, { "kerf.demo.feeds": "on" });
  await press("^Ghost$");
  assert.equal(await pressed("Ghost"), "true");
  assert.equal(await desk.count('[data-overlay-popover="ghost-consent"]'), 0);
  await desk.run(200);
  const sum = await summary();
  assert.ok(sum.ghost > 1, "the line appears without a reload");
});

test("every overlay says in one line why it has nothing when its data is missing", { skip }, async () => {
  // feeds off, no recording of a fill, X-Ray not asked: each reason is in the notes chip of the chart
  await open(1440, 900, { "kerf.chart.overlays": JSON.stringify({ v: 1, ghost: { on: true, venue: "auto" }, walls: { on: true, mode: "usd", usd: 1e9, median: 8 } }) });
  // the sandbox lists a few days of fills for every market: an account with none is what the note is about
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangleAnswer = (path, data) => (path === "/api/fills/history" ? { coin: "HYPE", source: "exchange", account: null, from_ms: 0, fills: [], truncated: false, note: null } : undefined);
  });
  // the Fills overlay goes on after that: its history is asked when it is on
  await press("^Fills$");
  await desk.run(100);
  await sleep(200);
  const notes = await desk.page.evaluate(() => [...document.querySelectorAll("[data-flow-notes] span")].map((n) => n.textContent));
  assert.ok(notes.some((n) => /^other venues: /.test(n)), notes.join(" | "));
  assert.ok(notes.some((n) => /^fills: none of yours on this market in the exchange's last 30 days/.test(n)), notes.join(" | "));
  assert.ok(notes.some((n) => /^walls: no level reaches the dollar threshold/.test(n)));
});

test("L shows and hides the key levels, and the chart says which levels they are", { skip }, async () => {
  // The session boxes the key levels draw stand where a session (Asia 00-08, London 08-16, New York 13-21 UTC) lies in the stretch of time the chart shows: between the
  // close of New York and midnight UTC (a run at 23:30, with the last two hours on the chart) there is none, and the chart is right to draw none; the previous day's low
  // is off the scale from 17:00 UTC. So this test depended on the hour it was run at (the page's clock): it holds the clock at 12:00 UTC on a fixed date, as the
  // neighbouring test does. The feature is right at every hour, the test's clock was not (measured at 00:30, 03:00, 12:00, 16:30, 18:35, 21:30 and 23:30 UTC).
  const release = await holdClock("2026-12-02T12:00:00Z");
  try {
    await open(1920, 1080);
    assert.equal(await data("chartOverlays"), null);
    await desk.chord("l", "KeyL", 0, 76);
    await desk.run(60);
    await sleep(300);
    assert.equal((await overlayPref()).levels.on, true, "one press shows them");
    assert.equal(await pressed("Levels"), "true");
    const sum = await summary();
    assert.ok(sum.lines.length >= 3, `${sum.lines.length} lines across the chart`);
    assert.ok(sum.rail.some((r) => /^POC /.test(r.text)) && sum.rail.some((r) => /^VAH /.test(r.text)) && sum.rail.some((r) => /^VAL /.test(r.text)), "POC, VAH, VAL");
    assert.ok(sum.rail.some((r) => /^PD[HL] /.test(r.text)) || sum.off > 0, "the previous day's high and low (or they are off the scale)");
    assert.ok(sum.boxes.some((b) => /^(Asia|London|New York) /.test(b)), "a session range");
    await desk.chord("l", "KeyL", 0, 76);
    await sleep(200);
    assert.equal((await overlayPref()).levels.on, false, "the second press hides them");
    assert.equal(await data("chartOverlays"), null);
    // a letter typed in a field is no hotkey
    await desk.page.evaluate(() => {
      const input = document.createElement("input");
      input.id = "probe-field";
      document.body.appendChild(input);
      input.focus();
    });
    await desk.chord("l", "KeyL", 0, 76);
    assert.equal((await overlayPref()).levels.on, false, "typing is not a hotkey");
    await desk.page.evaluate(() => document.getElementById("probe-field")?.remove());
  } finally {
    await release();
  }
});

test("CVD and OI + Funding are one click each, panes under the candles that share the candles' time axis", { skip }, async () => {
  await open(1920, 1080);
  await press("^CVD$");
  await press("^OI \\+ Funding$");
  await desk.run(200);
  await desk.page.waitFor(() => document.querySelector('[data-chart-pane="cvd"]') !== null && document.querySelector('[data-chart-pane="deriv:oifund"]') !== null, { what: "both panes" });
  const geometry = await desk.page.evaluate((selector) => {
    const wrap = document.querySelector(selector);
    const rect = (el) => el.getBoundingClientRect();
    const chart = rect(wrap);
    return [...wrap.querySelectorAll("[data-chart-pane]")].map((el) => ({ id: el.dataset.chartPane, text: el.textContent.trim(), top: rect(el).top - chart.top, left: rect(el).left - chart.left }));
  }, CHART);
  assert.deepEqual(geometry.map((g) => g.id).sort(), ["cvd", "deriv:oifund"]);
  assert.ok(geometry.every((g) => g.top > 60 && g.left >= 0), "under the candles");
  const oi = geometry.find((g) => g.id === "deriv:oifund");
  assert.match(oi.text, /OI \+ FUNDING/);
  assert.equal(await pressed("CVD"), "true");
  assert.equal(await pressed("OI + Funding"), "true");
  // one more click takes each away
  await press("^CVD$");
  await press("^OI \\+ Funding$");
  await desk.page.waitFor(() => document.querySelector('[data-chart-pane="cvd"]') === null && document.querySelector('[data-chart-pane="deriv:oifund"]') === null, { what: "the panes gone" });
  assert.deepEqual(errors(), []);
});

/** A press at a point of the pane and a drag to another, at the pace of a hand. */
async function stretchBox(s, fromY, toY, x = 0.5) {
  const px = s.left + s.paneW * x;
  await drag(desk, { x: px, y: s.top + fromY }, { x: px + 90, y: s.top + toY }, 8);
  await desk.run(2);
}

test("the R:R tool is stretched on the chart: the stop below makes a long, above a short; the box writes its own numbers", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await open(width, height);
    await press("^R:R$");
    assert.equal(await pressed("R:R"), "true");
    let s = await read(desk);
    await stretchBox(s, s.paneH * 0.4, s.paneH * 0.55);
    let list = await stored();
    assert.equal(list.length, 1, `${width}: the box is kept`);
    assert.equal(list[0].kind, "long", "the stop is below the entry");
    assert.ok(list[0].b.px < list[0].a.px && list[0].rr.targets[0].px > list[0].a.px);
    assert.equal(await pressed("R:R"), "false", "the tool is let go once it has made its box");
    await desk.run(4);
    await sleep(250);
    // the box is selected and its panel stands under the chart, out of the chart's own room: the pane is read again as it is now, once the panel has its numbers
    await desk.page.waitFor(() => /Est\. Max Loss/.test(document.querySelector("[data-rr-numbers]")?.innerText ?? ""), { what: "the plan's numbers in the box's panel" });
    await desk.settled();
    s = await read(desk);
    const sum = await boxes();
    assert.ok(sum, "the chart says where the box's buttons are");
    assert.deepEqual(sum.buttons.map((b) => b.action).sort(), ["close", "execute", "flip"]);
    const lines = Object.values(sum.panels)[0];
    assert.match(lines[0], /^LONG [\d.]+ HYPE · \$/, lines.join(" | "));
    assert.ok(lines.some((l) => /^risk \$\d+\.\d\d .*R:R 1:/.test(l)), "risk and reward-to-risk");
    assert.ok(lines.some((l) => /^net TP \+\$[\d.,]+ · SL -\$[\d.,]+$/.test(l)), "net P&L after fees");
    assert.ok(lines.some((l) => /^liq (≈ [\d.]+ \([+-][\d.]+%\)|—)$/.test(l)), "the liquidation estimate");
    // the rates the fees were worked out with: written on a chart tall enough for the line, left out of the compact panel of a short one. The chart
    // measures the part of the pane the prices have (73 % of it: BOTTOM_MARGIN of src/chartDesk.ts), and wants 300 px of it
    assert.equal(lines.some((l) => /^fees [\d.]+ maker \/ [\d.]+ taker, no KERF fee$/.test(l)), s.paneH * 0.73 >= 300, `the fees line at a pane ${s.paneH} px tall`);
    // every button is inside the pane, and none stands over another
    for (const b of sum.buttons) assert.ok(b.x >= 0 && b.x + b.w <= s.paneW + 0.5 && b.y >= 0 && b.y + b.h <= s.paneH, `${b.action} is inside the pane`);
    const [e, f, c] = ["execute", "flip", "close"].map((a) => sum.buttons.find((b) => b.action === a));
    assert.ok(e.x + e.w <= f.x && f.x + f.w <= c.x, "EXECUTE, the arrows and the cross stand side by side");
    // turned over: the same entry, a short
    s = await read(desk);
    const flip = sum.buttons.find((b) => b.action === "flip");
    await modClick(desk, s.left + flip.x + flip.w / 2, s.top + flip.y + flip.h / 2);
    await desk.run(2);
    list = await stored();
    assert.equal(list[0].kind, "short");
    assert.ok(list[0].b.px > list[0].a.px, "the stop went above the entry");
    // the cross takes it away
    const sum2 = await boxes();
    const close = sum2.buttons.find((b) => b.action === "close");
    await modClick(desk, s.left + close.x + close.w / 2, s.top + close.y + close.h / 2);
    await desk.run(2);
    assert.equal((await stored()).length, 0, "the box is gone");
    assert.equal(await data("chartBoxes"), null);
    // a stop above the entry: a short from the start
    await press("^R:R$");
    s = await read(desk);
    await stretchBox(s, s.paneH * 0.5, s.paneH * 0.35);
    list = await stored();
    assert.equal(list[0].kind, "short");
    assert.deepEqual(errors(), []);
    await desk.probe(`R:R box at ${width}x${height}`);
  }
});

test("EXECUTE on the box sends the same Smart Maker entry with its stop and take-profit, asks nothing in PAPER and obeys the guards", { skip }, async () => {
  await open(1920, 1080);
  await press("^R:R$");
  let s = await read(desk);
  // an entry a little under the touch, so the order rests there: a level the Smart Maker takes
  await stretchBox(s, s.paneH * 0.45, s.paneH * 0.6);
  await desk.run(4);
  await sleep(250);
  const sum = await boxes();
  const execute = sum.buttons.find((b) => b.action === "execute");
  assert.equal(execute.enabled, true, "the numbers are there and nothing blocks it");
  // the panel under the chart came with the selected box: the chart is where it is now, not where it was
  s = await read(desk);
  await desk.clearRequests();
  await modClick(desk, s.left + execute.x + execute.w / 2, s.top + execute.y + execute.h / 2);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/chase/start" || r.path === "/api/entry/start"), { what: "the order" });
  assert.equal(await desk.count('[aria-modal="true"]'), 0, "PAPER asked nothing extra");
  const plan = await desk.requests("/api/order/plan");
  assert.ok(plan.length >= 1, "the plan route sized the box at the moment of the press");
  const sent = (await desk.requests("/api/chase/start"))[0] ?? (await desk.requests("/api/entry/start"))[0];
  assert.equal(sent.body.coin, "HYPE");
  assert.equal(sent.body.is_buy, true);
  assert.ok(sent.body.exchange_stop?.stop_px > 0, "with its stop on the exchange");
  assert.ok(sent.body.exchange_stop.tp_px > 0 || sent.body.exchange_stop.tp_ladder?.length > 0, "and its take-profit");
  assert.ok(sent.body.size > 0, "the plan's size");
  assert.deepEqual(errors(), []);
});

test("a box that cannot be sent says why on its button", { skip }, async () => {
  await open(1920, 1080);
  // a spot pair has no stop on the exchange: the box there is a drawing
  const spot = await desk.page.evaluate(() => [...window.__KERF_SANDBOX__.desk().markets].find((m) => m.spot)?.coin ?? null);
  if (!spot) return;
  await desk.post("/api/select", { coin: spot });
  await desk.run(8);
  await press("^R:R$");
  const s = await read(desk);
  await stretchBox(s, s.paneH * 0.4, s.paneH * 0.55);
  await desk.run(4);
  await sleep(250);
  const sum = await boxes();
  assert.ok(sum, "the box is drawn");
  assert.equal(sum.buttons.find((b) => b.action === "execute").enabled, false, "EXECUTE is off on a spot pair");
});

test("Measure reads a move in price, percent and bps; a ray starts at its candle; the drawings are kept per ticker and survive a reload", { skip }, async () => {
  await open(1440, 900);
  await press("^Measure$");
  let s = await read(desk);
  const a = { x: s.left + s.paneW * 0.4, y: s.top + s.paneH * 0.3 };
  const b = { x: s.left + s.paneW * 0.6, y: s.top + s.paneH * 0.5 };
  await modClick(desk, a.x, a.y);
  await modClick(desk, b.x, b.y);
  await desk.run(2);
  let list = await stored();
  assert.equal(list.length, 1);
  assert.equal(list[0].kind, "measure");
  assert.ok(list[0].a.t < list[0].b.t && list[0].b.px < list[0].a.px, "a move down and to the right");
  await sleep(200);
  // a ray: Shift held while the line is placed
  await press("^─ Line/Ray$");
  s = await read(desk);
  await modClick(desk, s.left + s.paneW * 0.5, s.top + s.paneH * 0.45, 8);
  await press("^─ Line/Ray$");
  await modClick(desk, s.left + s.paneW * 0.3, s.top + s.paneH * 0.2);
  list = await stored();
  assert.equal(list.length, 3);
  assert.equal(list.filter((d) => d.kind === "hline" && d.ray === true).length, 1, "one ray");
  assert.equal(list.filter((d) => d.kind === "hline" && !d.ray).length, 1, "and one full line");
  // the ray's line starts at its candle: its drawn row starts to the right of the pane's left edge
  const rows = JSON.parse(await data("chartLineRows"));
  assert.ok(rows.length >= 2);
  // kept per ticker: another market has none, this one has them again after a reload
  const before = await stored();
  await reload();
  assert.deepEqual(await stored(), before, "the drawings are in the browser's storage after a reload");
  assert.deepEqual(await stored("ETH"), [], "another ticker has its own");
  assert.deepEqual(errors(), []);
});

test("M turns the wick magnet on and off, and Ctrl held turns it over for the moment", { skip }, async () => {
  await open(1440, 900);
  assert.equal(await data("chartMagnet"), "off");
  await desk.chord("m", "KeyM", 0, 77);
  await desk.page.waitFor((sel) => document.querySelector(sel)?.dataset.chartMagnet === "on", { args: [CHART], what: "the magnet on" });
  await desk.chord("m", "KeyM", 0, 77);
  await desk.page.waitFor((sel) => document.querySelector(sel)?.dataset.chartMagnet === "off", { args: [CHART], what: "the magnet off" });
  await desk.chord("m", "KeyM", 0, 77);
  await desk.page.waitFor((sel) => document.querySelector(sel)?.dataset.chartMagnet === "on", { args: [CHART], what: "the magnet on again" });
  // Ctrl down: the magnet is off for the moment (the saved choice is not changed); up: back
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Control", code: "ControlLeft", modifiers: 2, windowsVirtualKeyCode: 17 });
  await desk.page.waitFor((sel) => document.querySelector(sel)?.dataset.chartMagnetNow === "off", { args: [CHART], what: "the magnet turned over by Ctrl" });
  assert.equal(await data("chartMagnet"), "on", "the saved choice stays");
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Control", code: "ControlLeft", modifiers: 0, windowsVirtualKeyCode: 17 });
  await desk.page.waitFor((sel) => document.querySelector(sel)?.dataset.chartMagnetNow === "on", { args: [CHART], what: "the magnet back" });
  // with the magnet on, a point of a new drawing lands on the open, high, low or close of its candle
  await press("^─ Line/Ray$");
  const s = await read(desk);
  await modClick(desk, s.left + s.paneW * 0.5, s.top + s.paneH * 0.4);
  const [line] = await stored();
  assert.ok(line.a.px > 0, "a line is placed with the magnet on");
  assert.deepEqual(errors(), []);
});

test("the chart stays inside its box with every overlay, the box and the panes on at the three sizes", { skip }, async () => {
  const all = { v: 1, walls: { on: true, mode: "median", usd: 250000, median: 5 }, liq: { on: true, minUsd: 1000, count: 12 }, ghost: { on: true, venue: "auto" }, bubbles: { on: true, minUsd: 5000 }, fills: { on: true }, levels: { on: true } };
  for (const [width, height] of SIZES) {
    await open(width, height, { "kerf.demo.feeds": "on", "kerf.chart.overlays": JSON.stringify(all), "kerf.chart.flow": "cvd,footprint,vpvr,heatmap", "kerf.chart.analysis": "oifund,magnets,absorption" });
    await press("^R:R$");
    const s = await read(desk);
    await stretchBox(s, s.paneH * 0.35, s.paneH * 0.5);
    await desk.run(300);
    await sleep(400);
    const sum = await summary();
    assertRailClean(sum, (await read(desk)).paneW, `${width}x${height}`);
    const box = await boxes();
    assert.ok(box, "the box is there among the overlays");
    // the box's panel stands where it covers none of the overlays' tags
    const panel = Object.values(box.rects)[0];
    for (const name of sum.names) {
      const apart = panel.x + panel.w <= name.x || name.x + name.w <= panel.x || panel.y + panel.h <= name.y - 7 || name.y + 7 <= panel.y;
      assert.ok(apart, `${width}x${height}: the box's panel covers the name "${name.text}"`);
    }
    for (let i = 0; i < sum.names.length; i += 1) for (let j = i + 1; j < sum.names.length; j += 1) {
      const a = sum.names[i];
      const b = sum.names[j];
      assert.ok(Math.abs(a.y - b.y) >= 12 || a.x + a.w <= b.x || b.x + b.w <= a.x, `${width}x${height}: "${a.text}" and "${b.text}" overlap`);
    }
    for (const tag of sum.rail) {
      const apart = panel.x + panel.w <= tag.x || tag.x + tag.w <= panel.x || panel.y + panel.h <= tag.labelY - 7 || tag.labelY + 7 <= panel.y;
      assert.ok(apart, `${width}x${height}: the box's panel covers the tag "${tag.text}"`);
    }
    assert.deepEqual(errors(), [], `${width}x${height}: no console error`);
    await desk.probe(`everything on at ${width}x${height}`);
  }
});

test("a hard Tilt Guard lock refuses EXECUTE on the box as it refuses the order forms: nothing is sent, the lock's words are said", { skip }, async () => {
  await open(1920, 1080);
  await desk.post("/api/tilt/config", { mode: "hard", daily_max_loss_usd: null, daily_max_loss_pct: null, max_consecutive_losses: 1, revenge_multiplier: null, revenge_window_min: 30, cooldown_min: 20, day_start_utc_hour: 0 });
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().simulateLosingTrade());
  await desk.run(4);
  await press("^R:R$");
  let s = await read(desk);
  await stretchBox(s, s.paneH * 0.45, s.paneH * 0.6);
  await desk.run(4);
  await sleep(250);
  const sum = await boxes();
  const execute = sum.buttons.find((b) => b.action === "execute");
  s = await read(desk);
  await desk.clearRequests();
  await modClick(desk, s.left + execute.x + execute.w / 2, s.top + execute.y + execute.h / 2);
  await desk.page.waitFor(() => [...document.querySelectorAll('[role="status"] > div')].some((el) => /R:R long not placed: .*locked/i.test(el.innerText)), { what: "the refusal in the lock's words" });
  assert.equal((await desk.requests("/api/chase/start")).length + (await desk.requests("/api/entry/start")).length, 0, "nothing was sent");
  assert.deepEqual(errors(), []);
});
