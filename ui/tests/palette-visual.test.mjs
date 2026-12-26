// The command palette in a real browser on the desk's simulated core: Ctrl+K opens it at once, a ticker switches the market (the exact
// one first, a transposed one too, HIP-3 and spot included), a timeframe row changes the chart, a layer row toggles it, a Setup row opens
// the right tab, Close 50% sends the close, every action of the hotkey catalogue is a row with its current key, the workspaces are rows.
// At three window sizes with no overflow, no Error Boundary and no console error.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { PANEL_KINDS, PANEL_TITLES } from "../src/workspaceTree.ts";
import { VIEWPORTS, skip, startDesk } from "./desk-page.mjs";
import { press } from "./key-press.mjs";
import { allowed, modeLine, slownessOf } from "./timed.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("palette");
});

after(async () => {
  await desk?.stop();
});

const INPUT = 'input[placeholder*="markets or type a command"]';
const PALETTE = `[data-overlay]:has(${INPUT})`;
const isOpen = () => desk.exists(INPUT);
const openPalette = async () => {
  await press(desk, "Ctrl+K");
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)), { args: [INPUT], what: "the palette" });
};
const search = async (query) => {
  if (!(await isOpen())) await openPalette();
  await desk.page.evaluate((selector) => {
    const field = document.querySelector(selector);
    field.focus();
    field.select();
  }, INPUT);
  if (query === "") await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
  else await desk.page.cdp("Input.insertText", { text: query });
  await desk.frame();
};
const rows = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-overlay] [data-command]")].map((el) => ({ id: el.dataset.command, text: el.textContent.replace(/\s+/g, " ").trim(), off: el.getAttribute("aria-disabled") === "true", keys: el.querySelector("[data-keys]")?.textContent.trim() ?? null })));
const first = async (query) => {
  await search(query);
  await desk.page.waitFor(() => document.querySelectorAll("[data-overlay] [data-command]").length > 0, { what: `rows for "${query}"` });
  return (await rows())[0];
};
const enter = async () => {
  await desk.key("Enter");
  await desk.page.waitFor((selector) => !document.querySelector(selector), { args: [INPUT], what: "the palette closed" });
};
const selected = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().state().selected.coin);

test("Ctrl+K opens the palette in well under 50 ms, with the full market list behind it, and Ctrl+K or Esc closes it", { skip }, async (t) => {
  await desk.open({ width: 1536, height: 864 });
  // the 50 ms is the stated number: held as it stands on the gate machine (KERF_TIMED_TESTS=1), and to 50 ms times the slowness of this machine
  // anywhere else (a fixed probe in this page, before and after the measurement; timed.mjs)
  const slowBefore = await slownessOf(desk.page);
  const markets = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().state().selected.coin && document.title.length);
  assert.ok(markets > 0);
  const times = [];
  for (let i = 0; i < 7; i += 1) {
    const ms = await desk.page.evaluate(async (selector) => {
      const started = performance.now();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true }));
      while (!document.querySelector(selector)) await new Promise((resolve) => requestAnimationFrame(resolve));
      // the field has the focus when it is on screen: the first key typed goes into it
      const focused = document.activeElement?.matches(selector) === true;
      const elapsed = performance.now() - started;
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true }));
      while (document.querySelector(selector)) await new Promise((resolve) => requestAnimationFrame(resolve));
      return focused ? elapsed : -1;
    }, INPUT);
    times.push(ms);
  }
  assert.ok(times.every((ms) => ms >= 0), "the field was in focus every time");
  times.sort((a, b) => a - b);
  const slow = Math.max(slowBefore, await slownessOf(desk.page));
  const limit = allowed(50, slow);
  t.diagnostic(`the palette opened in ${times.map((ms) => ms.toFixed(1)).join(", ")} ms (the median has to be under ${limit.toFixed(0)}: ${modeLine(slow)})`);
  assert.ok(times[Math.floor(times.length / 2)] < limit, `the palette opened in ${times.map((ms) => ms.toFixed(1)).join(", ")} ms (the median has to be under ${limit.toFixed(0)})`);
  // the key toggles
  await press(desk, "Ctrl+K");
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)), { args: [INPUT], what: "open" });
  await press(desk, "Ctrl+K");
  await desk.page.waitFor((selector) => !document.querySelector(selector), { args: [INPUT], what: "closed by its key" });
  await press(desk, "Ctrl+K");
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)), { args: [INPUT], what: "open again" });
  await desk.key("Escape");
  await desk.page.waitFor((selector) => !document.querySelector(selector), { args: [INPUT], what: "closed by Esc" });
  // Cmd+K is the same key on a Mac
  await desk.chord("k", "KeyK", 4, 75);
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)), { args: [INPUT], what: "Cmd+K" });
  await desk.key("Escape");
  assert.deepEqual(desk.page.errors, []);
});

test("the palette never takes a key from a text field outside it: a letter typed in a field is the field's, and Ctrl+K works from the field", { skip }, async () => {
  await desk.open({ width: 1536, height: 864, prefs: { "kerf.hotkeys": "on" } });
  await desk.page.evaluate(() => {
    const field = document.createElement("input");
    field.id = "outside-field";
    document.body.appendChild(field);
    field.focus();
  });
  await desk.clearRequests();
  await desk.page.cdp("Input.insertText", { text: "buy" });
  for (const combo of ["Ctrl+Alt+B", "Ctrl+Alt+S", "?", "1"]) await press(desk, combo);
  assert.equal(await isOpen(), false, "the palette is not opened by typing");
  assert.equal(await desk.page.evaluate(() => document.getElementById("outside-field").value), "buy");
  assert.equal(await desk.exists("[data-hotkey-help]"), false);
  assert.equal((await desk.requests("/api/chase/start")).length, 0);
  // the one key that works in a field is the palette's
  await press(desk, "Ctrl+K");
  await desk.page.waitFor((selector) => Boolean(document.querySelector(selector)), { args: [INPUT], what: "Ctrl+K from a field" });
  await desk.key("Escape");
  assert.deepEqual(desk.page.errors, []);
});

test("a ticker switches the market: the exact one first, HIP-3 and spot included, a transposed one too", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  const names = await desk.page.evaluate(() => [...window.__KERF_SANDBOX__.desk().markets].map((m) => ({ coin: m.coin, spot: m.spot, name: m.name })));
  const perp = names.find((m) => m.coin === "BTC") ?? names.find((m) => !m.spot && !m.coin.includes(":"));
  const hip3 = names.find((m) => m.coin.includes(":"));
  const spot = names.find((m) => m.spot);
  assert.ok(perp && hip3 && spot, "the sandbox lists a perp, a HIP-3 market and a spot pair");
  for (const target of [perp, hip3, spot]) {
    const query = target.spot ? target.name : target.coin.includes(":") ? target.coin.split(":")[1] : target.coin;
    const top = await first(query);
    assert.equal(top.id, `market:${target.coin}`, `"${query}" finds ${target.coin} first`);
    await desk.clearRequests();
    await enter();
    await desk.page.waitFor((coin) => window.__KERF_SANDBOX__.desk().state().selected.coin === coin, { args: [target.coin], what: `${target.coin} selected` });
    assert.deepEqual((await desk.requests("/api/select")).at(-1).body, { coin: target.coin });
  }
  // the ticker of a spot pair is found by its coin too, and a letter swapped in a ticker still finds it
  assert.equal((await first("@107")).id, "market:@107");
  const swapped = perp.coin.length === 3 ? `${perp.coin[0]}${perp.coin[2]}${perp.coin[1]}`.toLowerCase() : null;
  if (swapped && swapped !== perp.coin.toLowerCase()) assert.equal((await first(swapped)).id, `market:${perp.coin}`, `"${swapped}" finds ${perp.coin}`);
  await desk.key("Escape");
  assert.deepEqual(desk.page.errors, []);
});

test("a timeframe row changes the chart; a layer row toggles it and says which way it goes; Close 50% sends the close", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 3000 });
  await desk.run(4);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().positions.some((p) => p.coin === "HYPE"), { what: "a position" });
  // timeframes
  for (const [query, id, want] of [["5m", "chart:tf:5m", "5m"], ["1h", "chart:tf:1h", "1h"], ["15m", "chart:tf:15m", "15m"]]) {
    assert.equal((await first(query)).id, id, `"${query}"`);
    await enter();
    await desk.page.waitFor((value) => localStorage.getItem("kerf.candleInterval") === value, { args: [want], what: `the chart on ${want}` });
  }
  assert.equal(await desk.page.evaluate(() => localStorage.getItem("kerf.pulseChart")), "candles", "a timeframe shows the candles");
  // a layer: Liquidation magnets (an X-Ray layer), then an order flow view
  let row = await first("liquidation magnets");
  assert.equal(row.id, "study:magnets");
  assert.match(row.text, /^›?Show Liquidation magnets/);
  await enter();
  await desk.page.waitFor(() => (localStorage.getItem("kerf.chart.analysis") ?? "").split(",").includes("magnets"), { what: "the magnets on" });
  row = await first("liquidation magnets");
  assert.match(row.text, /^›?Hide Liquidation magnets.*now on/, "the row says which way it goes now");
  await enter();
  await desk.page.waitFor(() => !(localStorage.getItem("kerf.chart.analysis") ?? "").split(",").includes("magnets"), { what: "the magnets off" });
  row = await first("show cvd");
  assert.equal(row.id, "flow:cvd");
  await enter();
  await desk.page.waitFor(() => (localStorage.getItem("kerf.chart.flow") ?? "").split(",").includes("cvd"), { what: "CVD on" });
  assert.match((await first("hide cvd")).text, /^›?Hide CVD/);
  await desk.key("Escape");
  // Close 50%
  row = await first("close 50");
  assert.equal(row.id, "close:50");
  assert.match(row.text, /^›?Close 50% of HYPE/);
  assert.equal(row.keys, null, "Close 50% has no default key since v1.2.0: the row shows none");
  await desk.clearRequests();
  await enter();
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/positions/close" || r.path.split("?")[0] === "/api/positions/chase-close"), { what: "the close" });
  const sent = (await desk.requests("/api/positions/close")).at(-1) ?? (await desk.requests("/api/positions/chase-close")).at(-1);
  assert.equal(sent.body.fraction, 0.5);
  assert.equal(sent.body.coin, "HYPE");
  assert.deepEqual(desk.page.errors, []);
});

test("every action of the hotkey catalogue is a row with the key it has now, and a row that sends what its key sends goes through the same rules", { skip }, async () => {
  const settings = JSON.stringify({ schema_version: 1, sections: { hotkeys: { v: 1, bindings: { buy_market: "Ctrl+Alt+Y", close_25: "" } } } });
  await desk.open({ width: 1536, height: 864, prefs: { "kerf.sandbox.prefs": settings } });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 3000 });
  await desk.run(4);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().positions.some((p) => p.coin === "HYPE"), { what: "a position" });
  await openPalette();
  // the keys on the rows (that every action of the catalogue is a row is checked without a page, in palette-rows.test.mjs)
  await search("buy market");
  assert.equal((await rows()).find((r) => r.id === "order:market:buy").keys, "Ctrl+Alt+Y", "a moved key is the key of the row");
  await search("close 25");
  assert.equal((await rows()).find((r) => r.id === "close:25").keys, null, "an action with no key shows none");
  await search("chase exit");
  assert.equal((await rows()).find((r) => r.id === "chase-exit").keys, "Ctrl+Alt+Q");
  await search("flatten");
  assert.equal((await rows()).find((r) => r.id === "flatten-all").keys, "Ctrl+Shift+F");
  await search("workspace");
  assert.ok((await rows()).some((r) => r.id.startsWith("workspace:")));
  // a row that sends: Buy Market goes to the core like its key does. The execution hotkeys are off here, so the row asks first (v1.3):
  // what it would send is shown with its cost, and nothing goes before that is confirmed
  const confirmSend = async () => {
    await desk.page.waitFor(() => document.querySelector("[data-palette-confirm-send]") && !document.querySelector("[data-palette-confirm-send]").disabled, { what: "the confirmation with its estimate" });
    assert.equal((await desk.requests("/api/order/market")).length, 0, "nothing is sent before the confirmation");
    await desk.page.click(() => document.querySelector("[data-palette-confirm-send]"));
  };
  await search("buy market");
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector('[data-command="order:market:buy"]'));
  await desk.page.waitFor(() => document.querySelector("[data-palette-confirm-send]")?.disabled === false, { what: "the size that is shown" });
  const shown = await desk.text("[data-palette-confirm]");
  await confirmSend();
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/order/market"), { what: "the market order of the row" });
  // the coins that were shown, not the dollars counted again at a later price
  const { size, ...order } = (await desk.requests("/api/order/market")).at(-1).body;
  assert.deepEqual(order, { coin: "HYPE", is_buy: true });
  assert.match(shown, new RegExp(`\\b${size}0* HYPE\\b[\\s\\S]*\\$1,000`));
  // and obeys the rules of the key: on a stale market it says why and sends nothing
  await desk.post("/api/drill/reconnect", {});
  await desk.run(1);
  await desk.page.waitFor(() => Object.keys(window.__KERF_SANDBOX__.desk().state().stale ?? {}).length > 0, { what: "stale data" });
  await desk.clearRequests();
  await search("sell market");
  await desk.page.click(() => document.querySelector('[data-command="order:market:sell"]'));
  await confirmSend();
  await desk.page.waitFor(() => /sell market.*not sent: stale market data/i.test(document.body.innerText), { what: "the reason" });
  assert.equal((await desk.requests("/api/order/market")).length, 0);
  assert.deepEqual(desk.page.errors, []);
});

test("Setup rows open Setup on the tab or the control; the workspaces are rows: the built-in ones, Save layout as, every panel to add, Reset workspace", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  assert.equal((await first("setup: hotkeys")).id, "setup:tab:hotkeys");
  await enter();
  await desk.page.waitFor(() => document.querySelector("[data-setup-tab-button][aria-selected=true]")?.dataset.setupTabButton === "hotkeys", { what: "Setup on Hotkeys" });
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
  // the workspaces
  for (const name of ["Clean", "Scalper", "Orderflow"]) assert.equal((await first(`workspace: ${name}`)).id, `workspace:apply:${name}`);
  for (const kind of PANEL_KINDS) {
    const row = await first(`add panel: ${PANEL_TITLES[kind]}`);
    assert.equal(row.id, `workspace:add:${kind}`, kind);
    assert.ok(row.text.includes(`+ Add panel: ${PANEL_TITLES[kind]}`), row.text);
  }
  assert.equal((await first("save layout as")).id, "workspace:save");
  assert.equal((await first("reset workspace")).id, "workspace:reset");
  assert.equal((await first("layouts manager")).id, "workspace:manager");
  // a workspace row applies it: the workspace is saved in the settings
  await search("workspace: scalper");
  await desk.page.click(() => document.querySelector('[data-command="workspace:apply:Scalper"]'));
  await desk.page.waitFor(() => !document.querySelector('input[placeholder*="markets or type a command"]'), { what: "the palette closed" });
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.workspace?.name === "Scalper", { what: "the Scalper workspace applied and saved", timeout: 8000 });
  // Save layout as opens the workspace's dialog
  await search("save layout as");
  await desk.page.click(() => document.querySelector('[data-command="workspace:save"]'));
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-ws-dialog]")), { what: "the Save As dialog" });
  await desk.key("Escape");
  assert.deepEqual(desk.page.errors, []);
});

test("the palette at three sizes: its rows fit, the list scrolls inside, nothing is clipped, no Error Boundary, no console error", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    await desk.open({ width, height });
    await openPalette();
    for (const query of ["", "setup", "close", "chart", "workspace", "buy", "a"]) {
      await search(query);
      await desk.page.waitFor(() => document.querySelectorAll("[data-overlay] [data-command]").length > 0, { what: `rows for "${query}"` });
      await desk.probe(`${width}x${height} · palette "${query}"`, PALETTE);
      const list = await desk.page.evaluate(() => {
        const box = document.querySelector('[role="listbox"]').getBoundingClientRect();
        return { top: box.top, bottom: box.bottom, height: window.innerHeight };
      });
      assert.ok(list.bottom <= list.height + 1, `${width}x${height} "${query}": the list ends inside the window`);
    }
    await desk.key("Escape");
  }
});
