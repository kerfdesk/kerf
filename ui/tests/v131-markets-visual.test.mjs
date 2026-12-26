// The markets under the button that names the market (owner 23.12: a press on BTC opened the search of the palette, "a list of markets is what belongs
// there"), and the desk in a narrow window (the owner's of 855 px: the chart's height went back and forth by a scrollbar, Layers was cut, three lines of
// legend lay on the candles).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("markets-menu");
});
after(async () => {
  await desk?.stop();
});

const openMenu = async (button = "[data-desk-market]") => {
  await desk.page.click(new Function(`return document.querySelector(${JSON.stringify(button)})`));
  await desk.page.waitFor(() => document.querySelector("[data-markets-menu] [data-market-row]") !== null, { what: "the list of markets" });
};
const rows = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-markets-menu] [data-market-row]")].map((row) => row.dataset.marketRow));
const at = () => desk.page.evaluate(() => document.querySelector("[data-markets-menu] [data-at]")?.dataset.marketRow ?? "");
const isOpen = () => desk.exists("[data-markets-menu]");
const type = (text) =>
  desk.page.evaluate((value) => {
    const field = document.querySelector("[data-markets-find]");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, text);
const chosen = async () => (await desk.requests("/api/select")).map((request) => request.body.coin);

test("a press on the market opens its list, not the palette: the field has the cursor, the open market is marked, a name and Enter open another", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "BTC" });
  await openMenu();
  assert.equal(await desk.exists("[data-palette]"), false, "the palette stays closed");
  assert.equal(await desk.page.evaluate(() => document.activeElement === document.querySelector("[data-markets-find]")), true, "the cursor is in the field");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-markets-menu] [data-market-row][aria-selected=true]")?.dataset.marketRow), "BTC");
  const box = await desk.page.evaluate(() => { const own = document.querySelector("[data-markets-menu]"); own.getAnimations().forEach((a) => a.finish()); const m = own.getBoundingClientRect(), b = document.querySelector("[data-desk-market]").getBoundingClientRect(); return [m.width, m.top - b.bottom, m.bottom <= innerHeight, m.right <= innerWidth]; });
  assert.deepEqual(box.map((x) => (typeof x === "number" ? Math.round(x) : x)), [520, 6, true, true]);
  await desk.clearRequests();
  await type("eth");
  await desk.frame();
  assert.equal(await at(), "ETH", "the exact name is the one Enter takes");
  await desk.key("Enter");
  await desk.frame();
  assert.equal(await isOpen(), false, "a choice closes the list");
  assert.deepEqual(await chosen(), ["ETH"]);
  assert.deepEqual(desk.page.errors, []);
});

test("the arrows walk the rows, Esc and a press outside close it and choose nothing, a press on a row chooses", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "BTC" });
  await openMenu();
  await desk.clearRequests();
  const first = await rows();
  assert.equal(await at(), "BTC", "the keys start from the open market");
  await desk.key("ArrowDown");
  await desk.key("ArrowDown");
  assert.equal(await at(), first[first.indexOf("BTC") + 2]);
  await desk.key("ArrowUp");
  assert.equal(await at(), first[first.indexOf("BTC") + 1]);
  await desk.key("Escape");
  assert.equal(await isOpen(), false, "Esc");
  assert.equal(await desk.page.evaluate(() => document.activeElement?.hasAttribute("data-desk-market")), true, "the button has the focus back");
  await openMenu();
  await desk.page.click(() => document.querySelector("[data-panel-kind=positions]"));
  assert.equal(await isOpen(), false, "a press outside");
  assert.deepEqual(await chosen(), []);
  await openMenu();
  await desk.page.click(() => document.querySelector('[data-markets-menu] [data-market-row="ETH"] [data-market-name]'));
  assert.deepEqual(await chosen(), ["ETH"]);
});

test("tabs, columns and stars; rows do not move while the list is looked at", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "BTC", frozen: false });
  await openMenu();
  const press = (selector) => desk.page.click(new Function(`return document.querySelector(${JSON.stringify(`[data-markets-menu] ${selector}`)})`));
  const order = await rows();
  await sleep(1500);
  assert.deepEqual(await rows(), order, "the prices moved, the rows did not");
  await press('[data-markets-tab="hip3"]');
  assert.ok((await rows()).every((coin) => coin.includes(":")), "Stocks and more: HIP-3");
  assert.equal(await desk.page.evaluate(() => document.activeElement?.hasAttribute("data-markets-find")), true, "a tab leaves the cursor in the field");
  await press('[data-markets-tab="spot"]');
  assert.ok((await rows()).length > 0 && !(await rows()).includes("BTC"));
  await press('[data-markets-tab="crypto"]');
  await press('[data-markets-sort="name"]');
  const names = await rows();
  assert.deepEqual(names, [...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())), "by name from A");
  await press('[data-markets-sort="name"]');
  assert.notEqual((await rows())[0], names[0], "the second press turns it around");
  await press('[data-market-row="SOL"] button');
  await press('[data-markets-tab="favorites"]');
  assert.deepEqual(await rows(), ["SOL"]);
  await press('[data-market-row="SOL"] button');
  await press('[data-markets-tab="crypto"]');
  await press('[data-markets-tab="favorites"]');
  assert.match(await desk.text("[data-markets-list]"), /No favorites yet/);
});

test("Keep as a panel puts the list on the desk", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "BTC" });
  await openMenu();
  await desk.page.click(() => document.querySelector("[data-markets-keep]"));
  await desk.page.waitFor(() => document.querySelector("[data-panel-kind=markets], [data-ws-body-kind=markets]") !== null, { what: "the Markets panel" });
  assert.equal(await isOpen(), false);
});

test("a window of the book chooses its market from the same list, and it has no Keep as a panel", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1100, height: 900, query: "&pop=dom&coin=HYPE", ready: () => document.querySelector("[data-pop-header]") !== null });
  await openMenu("[data-pop-market]");
  assert.equal(await desk.exists("[data-markets-keep]"), false);
  await desk.clearRequests();
  await type("eth");
  await desk.frame();
  await desk.key("Enter");
  await desk.run(3);
  assert.deepEqual(await chosen(), ["ETH"], "a window that follows the desk moves the desk's market, as its palette does");
});

test("a narrow window: the chart's head is whole beside the window's buttons, nothing scrolls sideways, the legend is one line until the pointer is on it", { skip, timeout: 120_000 }, async () => {
  for (const width of [860, 990, 1100, 1280, 1440]) {
    await desk.open({ width, height: 893, desk: "modes", labs: false, coin: "BTC", scale: 1.5 });
    await desk.settled();
    await desk.page.waitFor(() => document.querySelector("[data-ws-body-kind=chart] [data-chart-head]") !== null, { what: "the candles" });
    const seen = await desk.page.evaluate(() => {
      const body = document.querySelector("[data-ws-body-kind=chart]");
      const fit = body.querySelector("[data-chart-fit]");
      const strip = document.querySelector("[data-panel-kind=chart] [data-chart-strip]");
      const end = document.querySelector("[data-panel-kind=chart] [data-ws-head-buttons]").getBoundingClientRect().left;
      const buttons = [...strip.querySelectorAll("button")].filter((b) => b.offsetWidth > 0).map((b) => b.getBoundingClientRect());
      const legend = body.querySelector("[data-chart-head]");
      return {
        sideways: [body, fit].map((box) => getComputedStyle(box).overflowX !== "hidden" && box.scrollWidth > box.clientWidth),
        last: Math.round(end - Math.max(...buttons.map((b) => b.right))),
        names: [...strip.querySelectorAll("button")].filter((b) => b.offsetWidth > 0).every((b) => (b.getAttribute("aria-label") || b.innerText).trim() !== ""),
        legend: legend.dataset.legend ?? "",
        height: Math.round(legend.getBoundingClientRect().height),
        chart: Math.round(fit.clientWidth),
      };
    });
    assert.deepEqual(seen.sideways, [false, false], `${width}: a scrollbar would take 8 px of the chart's height`);
    assert.ok(seen.last >= 0, `${width}: the head's last button ends ${-seen.last} px under the window's buttons`);
    assert.equal(seen.names, true, `${width}: each button has a name`);
    assert.ok(seen.chart < 540 || width > 1100, `${width}: a chart of ${seen.chart} px`);
    if (width <= 1100) {
      assert.equal(seen.legend, "line", `${width}`);
      assert.ok(seen.height <= 18, `${width}: the legend is ${seen.height} px high`);
    }
  }
  await desk.open({ width: 990, height: 893, desk: "modes", labs: false, coin: "BTC" });
  await desk.settled();
  await desk.page.waitFor(() => document.querySelector("[data-chart-readout]") !== null, { what: "the candles" });
  const spot = await desk.page.evaluate(() => { const r = document.querySelector("[data-chart-readout]").getBoundingClientRect(); return [r.left + 20, r.top + 6]; });
  await desk.page.mouse("mouseMoved", spot[0], spot[1]);
  await desk.frame();
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-chart-head]").dataset.legend), "open");
  await desk.page.mouse("mouseMoved", spot[0], spot[1] + 200);
  await desk.frame();
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-chart-head]").dataset.legend), "line");
  assert.deepEqual(desk.page.errors, []);
});

test("the ticket says both fees in every form: a person's order pays KERF nothing, a TWAP says how much at most; the ? opens How KERF earns", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "BTC" });
  const fee = (whose) => desk.text(`[data-ticket-fees] [data-fee="${whose}"] > :last-child`);
  for (const [way, kerf] of [["Smart Maker", /^\$0$/], ["Market", /^\$0$/], ["Limit", /^\$0$/], ["TWAP", /^up to \$\d/]]) {
    await desk.press(`^${way}$`, "[data-panel-kind=order]");
    await desk.page.waitFor(() => /\$/.test(document.querySelector('[data-ticket-fees] [data-fee="exchange"]')?.innerText ?? ""), { what: `${way}: Hyperliquid's fee` });
    assert.match(await fee("kerf"), kerf, way);
    assert.match(await fee("exchange"), /^\$\d/, way);
  }
  await desk.page.click(() => document.querySelector("[data-ticket-earns]"));
  await desk.page.waitFor(() => /How KERF earns/.test(document.querySelector("[role=dialog]")?.innerText ?? ""), { what: "How KERF earns" });
  assert.deepEqual(desk.page.errors, []);
});

test("the market's price has its sign and the columns have it in their heads; a press of the mouse lights no panel up, a key does; the chart and the book never scroll", { skip, timeout: 120_000 }, async () => {
  const open = (width, height) => desk.open({ width, height, desk: "modes", labs: false, coin: "BTC", scale: 1.5 });
  await open(1133, 760);
  assert.match(await desk.text("[data-desk-market-price]"), /^\$[\d,]+(\.\d+)?$/);
  assert.match(await desk.page.evaluate(() => document.title), /^\S+ \$[\d,.]+/, "the title of the window");
  assert.match(await desk.text("[data-ws-body-kind=dom]"), /Price, \$/, "the head of the book");
  const outlines = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-ws-lean]")].map((frame) => getComputedStyle(frame).outlineColor));
  const before = await outlines();
  assert.equal(new Set(before).size, 1, "every panel has the same frame");
  await desk.page.click(() => document.querySelector("[data-panel-kind=order] input"));
  assert.deepEqual(await outlines(), before, "a press of the mouse changes no frame");
  await desk.key("Tab");
  assert.notDeepEqual(await outlines(), before, "a key that walks the desk shows where it is");
  for (const [width, height] of [[1133, 595], [1133, 760], [855, 893], [1280, 600], [1440, 900]]) {
    await open(width, height);
    await desk.press("^Execution", "[data-bottom-tabs]");
    await desk.settled();
    const boxes = await desk.page.evaluate(() =>
      [...document.querySelectorAll("[data-chart-fit], [data-ws-body-kind=chart], [data-ws-body-kind=dom]")].map((box) => {
        const style = getComputedStyle(box);
        const canvas = box.matches("[data-chart-fit]") ? box.firstElementChild.getBoundingClientRect() : null;
        return { scrolls: /auto|scroll/.test(style.overflowX + style.overflowY), cut: canvas ? Math.round(canvas.bottom - box.getBoundingClientRect().bottom) : 0 };
      }),
    );
    assert.equal(boxes.length, 3);
    for (const box of boxes) {
      assert.equal(box.scrolls, false, `${width}x${height}: no scrollbar`);
      assert.ok(box.cut <= 0, `${width}x${height}: the time axis is ${box.cut} px under the edge`);
    }
  }
});

test("a window of the chart that hears after its first draw that Labs are on keeps its panel (a hook was called only with Labs off: React #300)", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1100, height: 800, labs: false, query: "&pop=chart&coin=BTC", ready: () => document.querySelector("[data-pop-header]") !== null });
  await desk.page.waitFor(() => document.querySelector("[data-popout] canvas") !== null, { what: "the chart" });
  // the desk's settings reach a window as a push of the core, or as the answer to its first question
  await desk.post("/api/prefs", { section: "labs", value: { v: 1, on: true } });
  await desk.run(3);
  assert.equal(await desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs")).sections.labs.on), true, "Labs are on");
  assert.equal(await desk.page.evaluate(() => /panel failed/i.test(document.body.innerText)), false);
  assert.deepEqual(desk.page.errors, []);
});
