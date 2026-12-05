// The cockpit modes, the panel links and the ON-EXCHANGE / LOCAL badges in a real browser, on the desk's
// simulated core: CLEAN, SCALPER and ORDERFLOW at 1920x1080, 1536x864 and 1280x720 with no overflow, no
// clipped control, no Error Boundary and no console error; leaving a mode puts the user's layout back; a
// layout saved on top of a mode keeps working; the chips of the panels follow one market per colour, in
// every window; and every order and task says where it lives.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { VIEWPORTS, skip, startDesk } from "./desk-page.mjs";
import { chartBasePx } from "../src/cockpit.ts";
import { viewportClass } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("cockpit-links-badges");
});

after(async () => {
  await desk?.stop();
});

const CHART = "main [data-axis-rows]";
const mode = (name) => desk.press(`^${name}$`, "[data-cockpit-switch]");
const cockpit = () => desk.page.evaluate(() => document.querySelector("[data-cockpit-switch]").dataset.cockpit);
const chartHeight = () => desk.page.evaluate((selector) => Math.round(document.querySelector(selector).getBoundingClientRect().height), CHART);
const pressed = (pattern, scope) => desk.page.evaluate((p, s) => [...document.querySelectorAll(`${s} button[aria-pressed]`)].find((b) => new RegExp(p, "i").test(b.textContent.trim()))?.getAttribute("aria-pressed"), pattern, scope);
const link = (panel) => desk.page.evaluate((p) => document.querySelector(`[data-link-chip="${p}"]`)?.dataset.link ?? null, panel);

/** the chip of a panel, then a choice in its menu */
async function chooseLink(panel, choice) {
  await desk.page.click((p) => document.querySelector(`[data-link-chip="${p}"]`), panel);
  await desk.frame();
  await desk.page.click((c) => document.querySelector(`[data-link-choice="${c}"]`), choice);
  await desk.frame();
  // a colour keeps its menu open for the market of the colour: it is done with
  if (await desk.exists("[data-link-menu]")) await desk.key("Escape");
}

// COCKPIT MODES

/** presses a mode of the switch and waits for it to be on (a button redrawn under the pointer does not click: it presses again) */
async function enter(name) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await mode(name);
    try {
      await desk.page.waitFor((m) => document.querySelector("[data-cockpit-switch]")?.dataset.cockpit === m, { args: [name.toLowerCase()], what: `${name} to be on`, timeout: 4000 });
      return;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
}

const inFrame = (kind) => desk.page.evaluate((k) => [...document.querySelectorAll("[data-ws-frame]")].some((f) => [...f.querySelectorAll("[data-ws-tab]")].some((t) => t.dataset.wsTab === k)), kind);

test("CLEAN, SCALPER and ORDERFLOW at three sizes: each is a workspace of panels that shows what the mode says, and nothing overflows or is clipped", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    assert.equal(await cockpit(), "none", `${at}: no mode until one is asked for`);
    assert.equal(await desk.count("[data-cockpit-mode]"), 3, `${at}: a three-way switch`);
    assert.match(await desk.text("[data-cockpit-switch]"), /^Clean Scalper Orderflow$/i);

    await enter("Clean");
    await desk.run(6);
    await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candle chart" });
    assert.ok((await inFrame("chart")) && (await inFrame("order")) && (await inFrame("positions")), `${at}: the chart, the order entry and the positions`);
    assert.ok(!(await inFrame("xray")), `${at}: no tape`);
    assert.equal(await pressed("^Book$", "[data-dom-card]"), "true", `${at}: the book`);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-bottom-panel] [aria-selected='true']").textContent.trim().startsWith("Positions")), true, `${at}: positions at the bottom`);
    assert.equal(await desk.count('nav[aria-label="Main tabs"]'), 0, `${at}: the panels take the place of the tabs`);
    await desk.probe(`${at} · CLEAN`);

    // a short window (1280x720, 1536x864) has the ladder a column of its own: the tape stands under the chart, with the orders a tab beside it
    const compact = viewportClass(height) === "compact";
    await enter("Scalper");
    await desk.run(6);
    assert.equal(await pressed("^DOM$", "[data-dom-card]"), "true", `${at}: the DOM ladder`);
    assert.ok(await desk.exists('[data-dom-extra="tape"]'), `${at}: the tape${compact ? " under the chart" : " under the ladder"}`);
    assert.ok(await desk.exists("[data-quick-size]"), `${at}: the 1-click size is there while 1-click is locked`);
    assert.ok(await desk.exists("[data-flow-signals]"), `${at}: the flow strip`);
    if (compact) {
      assert.ok(await inFrame("positions"), `${at}: the orders are a tab beside the tape`);
      await desk.page.click(() => document.querySelector('[data-ws-tab="positions"]'));
      await desk.page.waitFor(() => Boolean(document.querySelector("[data-bottom-panel]")), { what: "the orders tab" });
    }
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-bottom-panel] [aria-selected='true']").textContent.trim().startsWith("Open orders")), true, `${at}: open orders at the bottom`);
    await desk.probe(`${at} · SCALPER`);

    await enter("Orderflow");
    await desk.run(6);
    // on a short window X-Ray is a tab beside the positions, under the chart; the tape is the SCALPER's
    if (compact) assert.ok(await inFrame("xray"), `${at}: X-Ray a tab beside the positions`);
    else assert.ok(await desk.exists('[data-dom-extra="xray"]'), `${at}: X-Ray under the ladder`);
    assert.ok(!(await desk.exists('[data-dom-extra="tape"]')));
    assert.equal(await desk.stored("kerf.chart.flow"), "cvd,footprint,vpvr");
    assert.ok(await desk.exists("[data-flow-signals]"), `${at}: the flow signals`);
    await desk.probe(`${at} · ORDERFLOW`);
  }
});

test("a mode keeps the user's layout to come back to: leaving it by the active segment puts back the tab, the charts, the book and the flow views as they were; the palette offers the workspaces", { skip }, async () => {
  await desk.open({ prefs: { "kerf.pulseChart": "candles", "kerf.chart.layout": "2", "kerf.domView": "tape", "kerf.chart.flow": "heatmap" } });
  await desk.mainTab("Edge Radar", "EDGE RADAR");
  await enter("Scalper");
  await desk.run(4);
  assert.equal(await desk.stored("kerf.chart.layout"), "1", "the mode set one chart");
  assert.equal(await desk.stored("kerf.domView"), "dom");
  assert.equal(await desk.stored("kerf.chart.flow"), "");
  // moving between modes keeps the first layout as the one to come back to
  await enter("Clean");
  await enter("Orderflow");
  assert.equal(await desk.stored("kerf.chart.flow"), "cvd,footprint,vpvr");
  await mode("Orderflow");
  await desk.page.waitFor(() => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the page the user had" });
  await desk.run(4);
  assert.equal(await cockpit(), "none", "the active segment again leaves the mode");
  assert.equal(await desk.stored("kerf.chart.layout"), "2");
  assert.equal(await desk.stored("kerf.domView"), "tape");
  assert.equal(await desk.stored("kerf.chart.flow"), "heatmap");
  assert.equal(await desk.page.evaluate(() => document.querySelector('nav[aria-label="Main tabs"] [aria-selected="true"]').textContent.includes("Edge Radar")), true, "the main tab came back");
  assert.equal(await desk.stored("kerf.cockpit"), "none");
  assert.equal(await desk.stored("kerf.cockpit.own"), "", "nothing is kept once it is back");
  await desk.probe("back to the user's layout");
  // the palette: the workspaces that come with the desk, each applied by its name
  await desk.palette("workspace");
  const ids = (await desk.paletteRows()).map((r) => r.id);
  for (const name of ["Classic", "Clean", "Scalper", "Orderflow"]) assert.ok(ids.includes(`workspace:apply:${name}`), `the palette offers ${name}`);
  await desk.page.evaluate(() => document.querySelector('[data-command="workspace:apply:Scalper"]').click());
  await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null, { what: "the workspace" });
  await desk.run(4);
  assert.equal(await cockpit(), "scalper");
  assert.equal(await desk.text("[data-workspace-name]"), "Scalper");
  // Classic by its name: the fixed page again
  await desk.palette("workspace");
  await desk.page.evaluate(() => document.querySelector('[data-command="workspace:apply:Classic"]').click());
  await desk.page.waitFor(() => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "CLASSIC" });
  assert.equal(await cockpit(), "none");
});

test("a layout saved on top of a mode keeps its panels and its flow views, and applying it puts the tree back; applying a layout that names no workspace puts the fixed page", { skip }, async () => {
  await desk.open({});
  await enter("Orderflow");
  await desk.run(4);
  // the layouts menu by its button, a name and Save
  await desk.press("^Layouts", "main");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-layouts-menu]")), { what: "the layouts menu" });
  await desk.typeInto('[data-layouts-menu] input[aria-label="Layout name"]', "Flow desk");
  await desk.press("^Save$", "[data-layouts-menu]");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-layout-row="Flow desk"]')), { what: "the saved layout" });
  const saved = (await desk.requests("/api/layouts/save")).at(-1);
  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.body.layout.v, 2, "a layout as stored is version 2");
  assert.equal(saved.body.layout.workspace.root.type, "split", "the layout holds the panels");
  assert.equal(saved.body.layout.workspace.panels.chart.flow, "cvd,footprint,vpvr", "and the state of each");
  assert.equal(saved.body.layout.charts.flow, "cvd,footprint,vpvr");
  assert.ok(!("cockpit" in saved.body.layout), "a workspace of panels is not a mode of the fixed page");
  await desk.key("Escape");
  // leave the mode, then apply the layout: the panels are back
  await mode("Orderflow");
  await desk.page.waitFor(() => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4);
  await desk.run(4);
  assert.equal(await cockpit(), "none");
  assert.ok(!(await desk.exists("[data-workspace]")));
  await desk.press("^Layouts", "main");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-layout-row="Flow desk"]')), { what: "the menu" });
  await desk.press("^Flow desk$", '[data-layout-row="Flow desk"]');
  await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null, { what: "the tree" });
  await desk.run(4);
  assert.ok(await desk.exists('[data-dom-extra="xray"]'), "X-Ray under the ladder");
  assert.equal(await desk.text("[data-workspace-name]"), "Flow desk");
  // a layout that comes with the desk and names no workspace puts the fixed page: a layout of your own is the page you chose
  await desk.press("^Layouts", "main");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-layout-preset]")), { what: "the presets" });
  await desk.press("Review", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "CLASSIC" });
  await desk.run(4);
  assert.equal(await cockpit(), "none", "a layout of your own is the page you chose");
  assert.ok(!(await desk.exists("[data-workspace]")));
  assert.equal(await desk.stored("kerf.cockpit.own"), "");
  await desk.probe("after the layouts");
});

// PANEL LINKING

test("every panel is Blue by default and follows the selected market as it always did; the extra charts keep their own; nothing is stored for a page nobody touched", { skip }, async () => {
  await desk.open({ prefs: { "kerf.pulseChart": "candles", "kerf.chart.layout": "4" } });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  assert.deepEqual(await Promise.all(["chart0", "chart1", "chart2", "chart3", "book", "entry"].map(link)), ["blue", "none", "none", "none", "blue", "blue"]);
  const cells = await desk.stored("kerf.chart.cells");
  await desk.post("/api/select", { coin: "ETH" });
  await desk.run(6);
  assert.match(await desk.text("[data-chart-cell-header='0']"), /^ETH/, "the first chart follows the selection");
  assert.match(await desk.text("aside section.panel:last-child .panel-title"), /^ETH$/, "so does the order book card");
  // (v1.2.0: the Shield chip stands in the same header, after the market)
  assert.match(await desk.text("main section.panel .panel-hd"), /^ORDER ENTRY\s*ETH(\s+Shield\b.*)?$/i, "and the order entry");
  assert.equal(await desk.stored("kerf.chart.cells"), cells, "the other charts did not move");
  assert.equal(await desk.stored("kerf.links"), null, "nothing is stored for a page nobody touched");
  await desk.probe("default links, four charts");
});

test("a colour joins panels: the chart that joins Lime gives it its market, a market chosen in one moves the others, a card that follows another market than the one the desk streams says so and offers to stream it", { skip }, async () => {
  await desk.open({ prefs: { "kerf.pulseChart": "candles", "kerf.chart.layout": "4" } });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  const coinOf = (index) => desk.page.evaluate((i) => document.querySelector(`[data-chart-cell-header="${i}"] select`)?.value ?? document.querySelector(`[data-chart-cell-header="${i}"] .num`).textContent.trim(), index);
  const second = await coinOf(1);
  await chooseLink("chart1", "lime");
  assert.equal(await link("chart1"), "lime");
  assert.equal(await coinOf(1), second, "joining a colour that holds no market keeps the market the chart had");
  await chooseLink("chart2", "lime");
  assert.equal(await coinOf(2), second, "the next chart that joins moves to the colour's market");
  // a market chosen in a Lime chart: the other Lime chart follows, a Blue panel does not
  await desk.page.evaluate(() => {
    const select = document.querySelector('[data-chart-cell-header="1"] select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "SOL");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await desk.run(4);
  assert.equal(await coinOf(1), "SOL");
  assert.equal(await coinOf(2), "SOL", "every Lime chart follows");
  assert.equal((await desk.state()).selected.coin, "HYPE", "the desk's selection is Blue's and did not move");
  assert.equal(await coinOf(0), "HYPE");
  assert.deepEqual(JSON.parse(await desk.stored("kerf.links")), { choices: { chart1: "lime", chart2: "lime" }, markets: { lime: "SOL" } }, "the chips and the colour's market are kept");
  // the order entry joins Lime: its form is on SOL while the desk streams HYPE; sizes and orders go by the market the form shows
  await chooseLink("entry", "lime");
  await desk.run(2);
  assert.match(await desk.text("main section.panel .panel-hd"), /^ORDER ENTRY\s*SOL(\s+Shield\b.*)?$/i);
  // the book card joins Lime: the core streams one book, so the card says so
  await chooseLink("book", "lime");
  await desk.run(2);
  assert.ok(await desk.exists("[data-card-away]"), "no live book for a market the desk does not stream");
  assert.match(await desk.text("[data-card-away]"), /The desk streams the book of HYPE only\. This card follows SOL\./);
  assert.ok(!(await desk.exists("[data-flow-signals] [data-absorbing]")));
  await desk.probe("a card that follows another market");
  await desk.press("^Stream SOL$", "[data-card-away]");
  await desk.run(6);
  assert.equal((await desk.state()).selected.coin, "SOL", "streaming it selects it for Blue");
  assert.ok(!(await desk.exists("[data-card-away]")), "the book is there");
  assert.match(await desk.text("aside section.panel:last-child .panel-title"), /^SOL$/);
  assert.equal(await coinOf(0), "SOL", "the Blue chart followed the selection");
  // back to Blue: the card follows the selection again
  await chooseLink("book", "blue");
  await chooseLink("entry", "blue");
  await chooseLink("chart2", "none");
  assert.equal(await link("chart2"), "none");
  assert.equal(await link("book"), "blue");
  await desk.probe("back to Blue");
});

test("the chips are remembered by the window, and a colour that moves in another window of the desk moves here: the channel is named after the desk's port, Blue is never sent", { skip }, async () => {
  await desk.open({ prefs: { "kerf.pulseChart": "candles", "kerf.chart.layout": "2" } });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await chooseLink("chart1", "violet");
  // another window says where Violet went
  const name = await desk.page.evaluate(() => `kerf-links-${location.port}`);
  assert.match(name, /^kerf-links-\d+$/);
  await desk.page.evaluate((channel) => {
    const other = new BroadcastChannel(channel);
    window.__other = other;
    window.__heard = [];
    other.onmessage = (event) => window.__heard.push(event.data);
    other.postMessage({ kind: "market", color: "violet", coin: "ETH" });
  }, name);
  await desk.page.waitFor(() => document.querySelector('[data-chart-cell-header="1"] select')?.value === "ETH", { what: "the chart to follow the other window" });
  assert.equal(JSON.parse(await desk.stored("kerf.links")).markets.violet, "ETH", "kept");
  // this window moves it too: the other one hears it
  await desk.page.evaluate(() => (window.__heard.length = 0));
  await desk.page.evaluate(() => {
    const select = document.querySelector('[data-chart-cell-header="1"] select');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "DOGE");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await desk.page.waitFor(() => window.__heard.some((m) => m.kind === "market"), { what: "the message" });
  assert.deepEqual(await desk.page.evaluate(() => window.__heard.filter((m) => m.kind === "market")), [{ kind: "market", color: "violet", coin: "DOGE" }]);
  // a message that is not ours changes nothing
  await desk.page.evaluate(() => window.__other.postMessage({ kind: "market", color: "blue", coin: "XRP" }));
  await desk.run(2);
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-chart-cell-header="1"] select').value), "DOGE");
  // a reload keeps the chips of this window
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk again" });
  await desk.run(8);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  assert.equal(await link("chart1"), "violet", "the chip came back");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-chart-cell-header="1"] select').value), "DOGE", "and the colour's market");
});

test("a pop-out window has a chip of its own: Follow desk is Blue and Pinned is no link, another colour follows that colour, and its chips are kept apart from the desk page's", { skip }, async () => {
  await desk.open({});
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&pop=chart&coin=BTC&interval=1m`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && Boolean(document.querySelector("[data-pop-header]")), { what: "the pop-out" });
  await desk.run(8);
  assert.equal(await link("pop"), "blue", "Follow desk is Blue");
  assert.equal(await pressed("^Follow desk$", "[data-pop-header]"), "true");
  await desk.press("^Pinned$", "[data-pop-header]");
  assert.equal(await link("pop"), "none", "Pinned is no link");
  assert.equal(await pressed("^Pinned$", "[data-pop-header]"), "true");
  await desk.press("^Follow desk$", "[data-pop-header]");
  assert.equal(await link("pop"), "blue");
  await chooseLink("pop", "amber");
  assert.equal(await link("pop"), "amber");
  assert.equal(await desk.stored("kerf.links"), null, "the desk page's chips are not touched");
  assert.ok((await desk.stored("kerf.links.pop")).includes('"pop":"amber"'), "the window's own are kept");
  await desk.probe("a pop-out with a colour");
});

// ON-EXCHANGE / LOCAL

test("every order and task says where it lives: resting limits and the exchange stop on Hyperliquid, Smart Maker, TWAP, iceberg refills and the protector in KERF; the word is a mark, not text; in paper the tooltip says nothing is sent", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height });
    await desk.post("/api/oneclick/arm", { on: true });
    const mark = (await desk.state()).selected.ctx.mark;
    await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: Number((mark * 0.995).toFixed(3)), usd: 100 });
    await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 300, offset_ticks: 12, max_chase_bps: 5 });
    await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, total_usd: 2000, orders: 5, start_bps: 20, end_bps: 80 });
    await desk.post("/api/twap/start", { coin: "HYPE", is_buy: true, usd: 2000, duration_min: 10 });
    await desk.post("/api/iceberg/start", { coin: "HYPE", is_buy: true, px: Number((mark * 0.99).toFixed(3)), total_sz: 20, display_sz: 2, variance_pct: 10, tif: "alo" });
    const level = Number((mark * 1.02).toFixed(3));
    await desk.post("/api/entry/start", { coin: "HYPE", is_buy: true, level, usd: 1000, style: "ioc", trigger: "local" });
    await desk.post("/api/entry/start", { coin: "HYPE", is_buy: true, level: level + 0.05, usd: 1000, style: "ioc", trigger: "exchange" });
    await desk.run(12);
    // the open orders
    await desk.bottomTab("^Open orders");
    const rows = await desk.page.evaluate(() => [...document.querySelectorAll("[data-bottom-panel] tbody tr")].map((tr) => ({ owner: tr.children[7]?.textContent.trim(), place: tr.querySelector("[data-placement]")?.dataset.placement ?? null, word: tr.querySelector("[data-placement]")?.dataset.word ?? null, title: tr.querySelector("[data-placement]")?.title ?? "", text: tr.textContent })));
    const by = (prefix) => rows.filter((row) => row.owner?.startsWith(prefix));
    assert.ok(by("manual").length > 0 && by("manual").every((r) => r.place === "exchange" && r.word === "EXCH"), `${at}: a 1-click limit rests on the exchange`);
    assert.ok(by("chase#").length > 0 && by("chase#").every((r) => r.place === "local" && r.word === "LOCAL"), `${at}: a Smart Maker's order is KERF's`);
    assert.ok(by("ladder#").length > 0 && by("ladder#").every((r) => r.place === "exchange"), `${at}: a ladder level rests on the exchange`);
    assert.ok(by("iceberg#").length > 0 && by("iceberg#").every((r) => r.place === "exchange"), `${at}: the slice on the book`);
    assert.ok(by("twap#").every((r) => r.place === "local"), `${at}: a TWAP slice`);
    assert.match(by("manual")[0].title, /^ON-EXCHANGE: A resting limit order you placed \(1-click\)/, `${at}: the reason`);
    assert.match(by("manual")[0].title, /paper: nothing is sent to the exchange, this is where it would live on a live desk$/, `${at}: paper says so`);
    assert.ok(rows.every((r) => !/EXCH|LOCAL|ON-EXCHANGE/.test(r.text)), `${at}: the word is a mark on the row, not a part of its text`);
    await desk.probe(`${at} · orders`);
    // the task cards
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    const cards = await desk.page.evaluate(() => [...document.querySelectorAll("main .panel .panel-hd [data-placement], main .task-card [data-placement], main [data-entry-card] [data-placement], main [data-iceberg-card] [data-placement]")].map((el) => [el.closest(".panel")?.querySelector(".panel-title, .chip")?.textContent.trim().toLowerCase().slice(0, 22), el.dataset.placement, el.dataset.word]));
    const placeOf = (title) => cards.filter((c) => c[0]?.includes(title)).map((c) => c[1]);
    assert.ok(placeOf("passive twap").includes("local"), `${at}: the Passive TWAP card is LOCAL`);
    assert.ok(placeOf("iceberg").includes("local"), `${at}: the iceberg card is LOCAL (its refills)`);
    assert.ok(placeOf("breakout").includes("local") && placeOf("breakout").includes("exchange"), `${at}: a local trigger and an exchange trigger`);
    assert.ok(cards.some((c) => c[1] === "exchange" && c[2] === "ON-EXCHANGE"), `${at}: the ladder card says ON-EXCHANGE in full`);
    assert.ok(cards.some((c) => c[1] === "local" && c[2] === "LOCAL"));
    await desk.probe(`${at} · task cards`);
  }
});

test("the exchange stop in the Positions row says ON-EXCHANGE and an armed protector says LOCAL; the chart's lines carry EX and LOC", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await desk.open({ width, height, prefs: { "kerf.pulseChart": "candles" } });
    await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 3000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
    await desk.page.evaluate(() => {
      const core = window.__KERF_SANDBOX__.desk();
      for (let i = 0; i < 2400; i += 1) {
        core.tick();
        if (core.state().chases.every((c) => c.outcome)) break;
      }
    });
    await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 0.15, tp_pct: 0.2 });
    await desk.post("/api/positions/protect", { coin: "HYPE", protect: { mode: "auto_be", trigger_pct: 1 } });
    await desk.post("/api/oneclick/arm", { on: true });
    const mark = (await desk.state()).selected.ctx.mark;
    await desk.post("/api/oneclick/order", { coin: "HYPE", is_buy: true, px: Number((mark * 0.998).toFixed(3)), usd: 100 });
    await desk.run(8);
    await desk.bottomTab("^Positions");
    assert.ok(await desk.exists("[data-bottom-panel] tbody tr td [data-placement='exchange']"), `${at}: the stop is ON-EXCHANGE`);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-bottom-panel] tbody tr td [data-placement='exchange']").dataset.word), "EXCH");
    assert.ok(await desk.exists("[data-protector-line] [data-placement='local']"), `${at}: the protector's moves are LOCAL`);
    assert.match(await desk.text("[data-protector-line]"), /^BE ARMED/, `${at}: and the line says which`);
    await desk.probe(`${at} · positions`);
    // the chart's lines
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await desk.press("^Candles$");
    await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)?.dataset.axisRows), { args: [CHART], what: "the candle chart" });
    await desk.run(8);
    const names = (await desk.page.evaluate((s) => document.querySelector(s).dataset.chartLines, CHART)).split("|");
    const places = (await desk.page.evaluate((s) => document.querySelector(s).dataset.chartPlaces, CHART)).split("|");
    assert.equal(names.length, places.length);
    const placeOfLine = (name) => places[names.indexOf(name)];
    assert.ok(names.includes("SL") && names.includes("TP"), `${at}: the stop's lines: ${names.join(" | ")}`);
    assert.equal(placeOfLine("SL"), "EX", `${at}: the stop line says EX`);
    assert.equal(placeOfLine("TP"), "EX");
    assert.equal(placeOfLine("ENTRY LONG"), "", `${at}: the position's entry is not an order`);
    assert.ok(names.some((n) => n.startsWith("BUY $")), `${at}: the 1-click line is there`);
    assert.ok(places[names.findIndex((n) => n.startsWith("BUY $"))] === "EX", `${at}: and says EX`);
    assert.ok(!names.some((n) => /· (EX|LOC)$/.test(n)), `${at}: the name of a line is its own: the place is drawn after it`);
    await desk.probe(`${at} · chart`);
  }
});
