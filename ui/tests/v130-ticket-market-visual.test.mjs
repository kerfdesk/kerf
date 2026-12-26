// The market of the order entry (the screen audit of 1.3.0, U-1 to U-4), in a real browser on the desk's simulated core:
//   U-1  a key or a row of the palette that takes its size from the ticket takes its market too: what goes out is what the ticket's button
//        says, whatever market the desk shows. In a pop-out window it goes only while the ticket is on the market that window shows;
//   U-2  the new desk's ticket says its market always, has the chip that took it off the desk's market, and says when the two differ;
//   U-3  a price typed for one market is gone with it, the stop's price too;
//   U-4  the cap on a hotkey's order holds with the form's exchange stop on.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("ticket-market");
});

after(async () => {
  await desk?.stop();
});

const CTRL_SHIFT = 2 | 8;
const CTRL_ALT = 1 | 2;
const SIZES = [
  [1366, 768],
  [1920, 1080],
];
const LIME_ON_BTC = JSON.stringify({ choices: { entry: "lime" }, markets: { lime: "BTC" } });
const prefs = (more = {}) => ({ "kerf.hotkeys": "on", "kerf.links": LIME_ON_BTC, ...more });
const trading = (value) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { trading: { v: 1, ...value } } }) });

/** The desk on ETH, its order entry linked Lime and on BTC. */
async function open([width, height], { shell = "modes", more = {}, coin = "ETH", linked = true } = {}) {
  await desk.open({ width, height, coin, desk: shell, prefs: linked ? prefs(more) : { "kerf.hotkeys": "on", ...more } });
  await desk.asRealDesk();
  await desk.run(4);
  await desk.post("/api/select", { coin });
  await desk.run(2);
  if (shell === "classic") await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.page.waitFor(() => document.querySelector("#maker-start") !== null, { what: "the ticket" });
  await desk.clearRequests();
}

const button = () => desk.text("#maker-start");
const ORDERS = ["/api/order/market", "/api/chase/start", "/api/oneclick/order"];
const sent = async () => (await Promise.all(ORDERS.map((route) => desk.requests(route)))).flat().map((r) => ({ path: r.path, ...r.body }));
const errors = () => assert.deepEqual(desk.page.errors, [], "no console error");
async function waitSent(count, what) {
  for (let i = 0; i < 40 && (await sent()).length < count; i += 1) await new Promise((done) => setTimeout(done, 50));
  const all = await sent();
  assert.equal(all.length, count, `${what}: ${JSON.stringify(all)}`);
  return all;
}

for (const size of SIZES) {
  const at = `${size[0]}x${size[1]}`;

  for (const shell of ["modes", "classic"]) {
    test(`${at}, ${shell}: U-1 the keys that send the ticket's order send it on the ticket's market`, { skip }, async () => {
      await open(size, { shell });
      assert.match(await button(), /^BUY [\d.,]+ BTC\b/i, "the ticket's button is on BTC");
      assert.equal((await desk.state()).selected.coin, "ETH", "the desk is on ETH");
      await desk.chord("B", "KeyB", CTRL_SHIFT, 66);
      const [market] = await waitSent(1, "Buy Market");
      assert.deepEqual([market.path, market.coin, market.is_buy], ["/api/order/market", "BTC", true]);
      await desk.clearRequests();
      await desk.chord("s", "KeyS", CTRL_ALT, 83);
      const [maker] = await waitSent(1, "Sell (Smart Maker)");
      assert.deepEqual([maker.path, maker.coin, maker.is_buy], ["/api/chase/start", "BTC", false]);
      errors();
    });
  }

  test(`${at}: U-1 joining a best price needs the ticket's own book, and a key of the desk's market stays on that one`, { skip }, async () => {
    await open(size);
    await desk.post("/api/oneclick/arm", { on: true });
    await desk.run(2);
    // Join Best Bid needs the ticket's book, and the desk streams the one of its own market: it is refused, never sent there
    await desk.chord("j", "KeyJ", CTRL_ALT, 74);
    await desk.run(1);
    assert.deepEqual(await sent(), []);
    // Cancel Last Order is of the market on the desk
    await desk.chord("z", "KeyZ", CTRL_ALT, 90);
    await desk.run(1);
    assert.deepEqual((await desk.requests("/api/orders/cancel-last")).map((r) => r.body.coin), ["ETH"]);
  });

  test(`${at}: U-1 the palette names the ticket's market in the rows that open or send its order, and the row sends that`, { skip }, async () => {
    await open(size);
    await desk.palette("buy market");
    const rows = await desk.page.evaluate(() => [...document.querySelectorAll("[data-overlay] [data-index]")].map((row) => row.innerText.replace(/\s+/g, " ").replace(/^\W+/, "").trim()));
    assert.ok(rows.some((row) => /^Buy Market BTC/i.test(row)), `Buy Market BTC among ${JSON.stringify(rows.slice(0, 6))}`);
    assert.ok(!rows.some((row) => /^Buy Market ETH/i.test(row)));
    await desk.key("Enter");
    const [order] = await waitSent(1, "the palette's Buy Market");
    assert.deepEqual([order.path, order.coin], ["/api/order/market", "BTC"]);
    errors();
  });

  test(`${at}: U-1 a pop-out's keys send the desk page's ticket while it is on the window's market; on another one they send nothing and say why`, { skip }, async () => {
    await desk.open({ width: size[0], height: size[1], prefs: prefs(), query: "&pop=chart&coin=ETH&interval=1m", ready: () => document.querySelector("[data-pop-form]") !== null });
    await desk.asRealDesk();
    // no desk page has answered yet: the keys wait for its form
    await desk.chord("B", "KeyB", CTRL_SHIFT, 66);
    await desk.run(1);
    assert.deepEqual(await sent(), []);
    // the desk page's message, as src/formSync.ts sends it
    const say = (market, usd) =>
      desk.page.evaluate(
        (m, u) => {
          const channel = new BroadcastChannel("kerf-desk-form");
          channel.postMessage({ t: "kerf-form", form: { sizing: "usd", usd: u }, market: m });
          setTimeout(() => channel.close(), 50);
        },
        market,
        usd,
      );
    await say("BTC", "750");
    await desk.page.waitFor(() => document.querySelector("[data-pop-form]")?.dataset.popFormMarket === "BTC", { what: "the desk's ticket" });
    assert.match(await desk.text("[data-pop-form]"), /^entry keys off: the order panel is on BTC$/i);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-pop-form]").classList.contains("text-amber")), true, "another market than the window's is in amber");
    for (const [key, code, chord, vk] of [["B", "KeyB", CTRL_SHIFT, 66], ["S", "KeyS", CTRL_SHIFT, 83], ["b", "KeyB", CTRL_ALT, 66], ["s", "KeyS", CTRL_ALT, 83]]) {
      await desk.chord(key, code, chord, vk);
      await desk.run(1);
      assert.deepEqual(await sent(), [], `${key} buys or sells nothing here`);
    }
    await desk.page.waitFor(() => /this window shows ETH, Order is on BTC\. Nothing was sent/i.test(document.body.innerText), { what: "why nothing was sent" });
    // what cancels or closes is of the window's market, whatever the ticket is on
    await desk.post("/api/order/market", { coin: "ETH", is_buy: true, usd: 500 });
    await desk.run(2);
    await desk.clearRequests();
    await desk.chord("z", "KeyZ", CTRL_ALT, 90);
    await desk.chord("q", "KeyQ", CTRL_ALT, 81);
    await desk.run(1);
    assert.deepEqual((await desk.requests("/api/orders/cancel-last")).map((r) => r.body.coin), ["ETH"], "Cancel Last Order");
    assert.deepEqual((await desk.requests("/api/positions/chase-exit")).map((r) => r.body.coin), ["ETH"], "Chase Exit");
    // a reverse is of the window's market too, and asks by its name
    await desk.palette("reverse");
    await desk.page.click(() => document.querySelector('[data-command="reverse"]'));
    await desk.page.waitFor(() => /REVERSE ETH/i.test(document.querySelector('[role="dialog"]')?.innerText ?? ""), { what: "the question about ETH" });
    await desk.key("Escape");
    await desk.clearRequests();
    await say("ETH", "750");
    await desk.page.waitFor(() => document.querySelector("[data-pop-form]")?.dataset.popFormMarket === "ETH", { what: "the ticket's next market" });
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-pop-form]").classList.contains("text-amber")), false);
    assert.match(await desk.text("[data-pop-form]"), /^hotkeys: ETH \$750$/i);
    await desk.chord("B", "KeyB", CTRL_SHIFT, 66);
    const [order] = await waitSent(1, "Buy Market in the pop-out");
    assert.deepEqual([order.coin, order.usd], ["ETH", 750]);
  });

  test(`${at}: U-2 the new desk's ticket says its market, shows its chip off Blue, and says that the desk is elsewhere; Blue brings it back`, { skip }, async () => {
    await open(size);
    // v1.3.1: the market and its chip stand in the panel's head, the words about the desk over the form
    const head = "[data-ticket-market]";
    assert.match(await desk.text(head), /BTC.*LIME/i);
    assert.match(await desk.text("[data-ticket-lean] [data-ticket-elsewhere]"), /for BTC.*the desk is on ETH/i);
    const box = await desk.page.evaluate((s) => {
      const row = document.querySelector(s);
      const chip = row.querySelector('[data-link-chip="entry"]').getBoundingClientRect();
      const outer = document.querySelector("[data-ticket-lean]").closest("[data-ws-frame]").getBoundingClientRect();
      return { inside: chip.left >= outer.left && chip.right <= outer.right && chip.width > 0, wide: row.scrollWidth <= row.clientWidth };
    }, head);
    assert.deepEqual(box, { inside: true, wide: true });
    await desk.page.click(() => document.querySelector('[data-ticket-market] [data-link-chip="entry"]'));
    await desk.frame();
    await desk.page.click(() => document.querySelector('[data-link-choice="blue"]'));
    await desk.page.waitFor(() => /ETH/.test(document.querySelector("#maker-start").innerText), { what: "the ticket back on the desk's market" });
    // (v1.3.1) on the desk's market the ticket's head says Order and the market is named once, in the market's line over the desk; the row
    // still carries the market for whoever reads it, and off the desk's market it is said in full (above)
    assert.deepEqual(await desk.page.evaluate((s) => ((row) => [row.dataset.ticketMarket, row.hasAttribute("data-ticket-elsewhere")])(document.querySelector(s)), head), ["ETH", false], "on the desk's market");
    assert.equal(await desk.text(head), "", "the ticket does not repeat the desk's market");
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-panel-kind="order"] [data-panel-head-title]')?.textContent.trim()), "Order");
    assert.match(await desk.text("[data-market-strip]"), /ETH/, "the market's line names it");
    assert.match(await desk.text("[data-size-hint]"), /ETH/, "the size names the market");
    assert.equal(await desk.count(`${head} [data-link-chip]`), 0);
    errors();
  });

  test(`${at}: U-3 the stop's price goes with the market it was typed for; a stop in percent and the size stay`, { skip }, async () => {
    await open(size, { linked: false, coin: "BTC" });
    const row = () => desk.page.evaluate(() => ({ on: document.querySelector("[data-ticket-stop]").dataset.ticketStop, value: document.querySelector("[data-ticket-stop] input")?.value ?? null }));
    if ((await row()).on !== "on") await desk.page.click(() => document.querySelector("[data-ticket-stop] [role=switch]"));
    await desk.page.waitFor(() => document.querySelector("[data-ticket-stop] input") !== null, { what: "the stop's field" });
    const percent = await row();
    await desk.post("/api/select", { coin: "HYPE" });
    await desk.run(2);
    assert.deepEqual(await row(), percent, "a distance holds for any market");
    await desk.post("/api/select", { coin: "BTC" });
    await desk.run(2);
    await desk.page.click(() => document.querySelector("[data-stop-unit-switch]"));
    await desk.typeInto("[data-ticket-stop] input", "44427");
    assert.deepEqual(await row(), { on: "on", value: "44427" });
    await desk.post("/api/select", { coin: "ETH" });
    await desk.run(2);
    assert.deepEqual(await row(), { on: "on", value: "" }, "the price of BTC is gone, the switch is where the person left it");
    // and the order it would have protected does not go out without one: the button says what is missing
    await desk.clearRequests();
    assert.match(await desk.page.evaluate(() => document.querySelector("#maker-start").title), /Enter the stop's price, or switch the stop off/);
    await desk.page.click(() => document.querySelector("#maker-start"));
    await desk.run(2);
    assert.deepEqual(await sent(), []);
    assert.equal((await desk.state()).chases.length, 0);
  });

  test(`${at}: U-3 no other form of the ticket carries a price to the next market`, { skip }, async () => {
    // the prices in the fields of the ticket now, by the name each field has
    const typed = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket-lean] input.field")].map((el) => el.value).filter((value) => value === "44427"));
    for (const algo of ["ladder", "twap", "entry", "iceberg"]) {
      await open(size, { linked: false, coin: "BTC" });
      // TWAP has a tab of its own; the others are behind More
      if (algo === "twap") await desk.page.click(() => document.querySelector('[data-ticket-method-option="twap"]'));
      else {
        await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
        await desk.page.waitFor(() => document.querySelector("[data-ticket-more-menu]") !== null, { what: "the menu" });
        await desk.page.click((a) => document.querySelector(`[data-ticket-algo="${a}"]`), algo);
      }
      await desk.page.waitFor((a) => document.querySelector(`[data-ticket="${a}"]`) !== null, { args: [algo], what: algo });
      // the stop as a price, where the form has one; then every empty field of a price
      await desk.page.evaluate(() => {
        const box = [...document.querySelectorAll("[data-ticket-lean] [role=switch]")].find((b) => /exchange stop/i.test(b.closest("label, div")?.innerText ?? ""));
        if (box && box.getAttribute("aria-checked") !== "true") box.click();
      });
      await desk.frame();
      await desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket-lean] button")].find((b) => /^(px|price)$/i.test(b.textContent.trim()))?.click());
      await desk.frame();
      const count = await desk.page.evaluate(() => {
        // every field of a price: the picks of a price (they have a name) and the stop typed as one; the empty take-profit is a percentage
        const fields = [...document.querySelectorAll("[data-ticket-lean] input.field")].filter((el) => el.value === "" && !el.disabled && (el.dataset.priceField || el.placeholder === "stop price"));
        fields.forEach((el, i) => el.setAttribute("data-test-price", String(i)));
        return fields.length;
      });
      for (let i = 0; i < count; i += 1) await desk.typeInto(`[data-test-price="${i}"]`, "44427");
      const before = (await typed()).length;
      assert.ok(before >= 1, `${algo}: a price is typed (${before} of ${count})`);
      await desk.post("/api/select", { coin: "ETH" });
      await desk.run(2);
      assert.deepEqual(await typed(), [], `${algo}: the price of BTC is on ETH's form`);
    }
  });

  test(`${at}: U-4 the cap on a hotkey's order holds with the exchange stop on`, { skip }, async () => {
    await open(size, { linked: false, more: trading({ max_notional_usd: 500 }) });
    await desk.typeInto("[data-ticket-size] input", "1000");
    for (const on of ["off", "on"]) {
      if ((await desk.page.evaluate(() => document.querySelector("[data-ticket-stop]").dataset.ticketStop)) !== on) await desk.page.click(() => document.querySelector("[data-ticket-stop] [role=switch]"));
      await desk.page.evaluate(() => document.activeElement?.blur?.());
      await desk.chord("B", "KeyB", CTRL_SHIFT, 66);
      await desk.run(2);
      await desk.page.waitFor(() => /hotkey cap of \$500/.test(document.body.innerText), { what: `the refusal, stop ${on}` });
      assert.deepEqual(await sent(), [], `stop ${on}: nothing is sent`);
      await desk.dismissToasts();
    }
  });
}

test("U-20 a depth window on a market of its own colour: its keys close, cancel and reverse on that market, not on the desk's", { skip }, async () => {
  const bindings = { cancel_market: "Ctrl+Alt+C", close_50: "Ctrl+Alt+X", reverse: "Ctrl+Alt+R" };
  const keys = { "kerf.hotkeys": "on", "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { hotkeys: { v: 1, bindings } } }) };
  await desk.open({ width: 1100, height: 900, prefs: keys, query: "&pop=dom&coin=HYPE", ready: () => document.querySelector("[data-pop-header]") !== null });
  await desk.asRealDesk();
  await desk.run(4);
  for (const coin of ["HYPE", "ETH"]) {
    await desk.post("/api/order/market", { coin, is_buy: true, usd: 2000 });
    await desk.run(4);
  }
  await desk.post("/api/select", { coin: "HYPE" });
  await desk.run(3);
  await desk.page.click(() => document.querySelector('[data-link-chip="pop"]'));
  await desk.page.waitFor(() => document.querySelector("[data-link-menu]") !== null, { what: "the link menu" });
  await desk.page.click(() => document.querySelector('[data-link-menu] [data-link-choice="lime"]'));
  await desk.frame();
  if (await desk.exists("[data-link-menu]")) await desk.key("Escape");
  await desk.post("/api/select", { coin: "ETH" });
  await desk.run(4);
  await desk.page.waitFor(() => /HYPE/.test(document.querySelector("[data-pop-market]")?.innerText ?? ""), { what: "the window on its own market" });
  await desk.clearRequests();
  await desk.page.evaluate(() => document.activeElement?.blur?.());
  await desk.chord("x", "KeyX", CTRL_ALT, 88);
  await desk.chord("c", "KeyC", CTRL_ALT, 67);
  await desk.run(2);
  const went = async (route) => (await desk.requests(route)).map((r) => r.body.coin);
  assert.deepEqual(await went("/api/positions/close"), ["HYPE"], "Close 50%");
  assert.deepEqual(await went("/api/cancel-market"), ["HYPE"], "Cancel orders on this market");
  await desk.chord("q", "KeyQ", CTRL_ALT, 81);
  await desk.run(2);
  assert.deepEqual(await went("/api/positions/chase-exit"), ["HYPE"], "Chase Exit");
  await desk.chord("r", "KeyR", CTRL_ALT, 82);
  await desk.page.waitFor(() => /REVERSE HYPE/i.test(document.querySelector('[role="dialog"]')?.innerText ?? ""), { what: "the question about HYPE" });
  errors();
});

test("U-21 Reduce only in the order entry: Join Best Bid, a row of the book and Buy Market all carry it; with the form's stop on a joined order says it has none", { skip }, async () => {
  await open([1600, 1000], { linked: false, coin: "HYPE" });
  await desk.post("/api/oneclick/arm", { on: true });
  await desk.page.click(() => [...document.querySelectorAll("[data-ticket] button")].find((b) => /^more/i.test(b.innerText.trim())));
  await desk.page.waitFor(() => document.querySelector('[role="menu"]') !== null, { what: "the MORE menu" });
  await desk.page.click(() => [...document.querySelectorAll('[role="menu"] [role^="menuitem"], [role="menu"] button')].find((b) => /Advanced settings/.test(b.innerText)));
  await desk.page.waitFor(() => document.querySelector("[data-ticket-advanced]") !== null, { what: "the advanced settings" });
  await desk.page.click(() => [...document.querySelectorAll("[data-ticket-advanced] [role=switch]")].find((b) => /^reduce only/i.test(b.textContent.trim())));
  await desk.run(3);
  assert.match(await button(), /reduce-only/i);
  const said = (text) => desk.page.waitFor((t) => document.body.innerText.toLowerCase().includes(t), { args: [text.toLowerCase()], what: text });
  const bid = () => document.querySelectorAll('[data-book-row][data-book-side="bid"]')[4];
  const joins = async (reduces, words) => {
    await desk.clearRequests();
    await desk.page.evaluate(() => document.activeElement?.blur?.());
    await desk.chord("j", "KeyJ", CTRL_ALT, 74);
    const [join] = await waitSent(1, "Join Best Bid");
    assert.deepEqual([join.path, join.is_buy, join.reduce_only], ["/api/oneclick/order", true, reduces]);
    await said(words);
    await new Promise((done) => setTimeout(done, 600));
    await desk.dismissToasts();
    await desk.clearRequests();
    await desk.page.click(bid);
    const [click] = await waitSent(1, "a row of the book");
    assert.deepEqual([click.path, click.is_buy, click.reduce_only], ["/api/oneclick/order", true, reduces]);
    await said(words);
    await new Promise((done) => setTimeout(done, 600));
    await desk.dismissToasts();
  };
  // no position: neither opens one, and the refusal names the switch
  await joins(true, "Reduce only is on in the order entry: no position on this market to reduce on that side");
  assert.equal((await desk.state()).orders.length, 0);
  // a short of $300: both rest, no larger than it
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: false, usd: 300 });
  await desk.run(3);
  await joins(true, "reduce-only");
  const held = Math.abs(Number((await desk.state()).positions.find((p) => p.coin === "HYPE").szi));
  const resting = (await desk.state()).orders;
  assert.equal(resting.length, 2);
  for (const order of resting) assert.ok(order.reduce_only && Number(order.sz) <= held, JSON.stringify(order));
  await desk.clearRequests();
  await desk.chord("B", "KeyB", CTRL_SHIFT, 66);
  const [market] = await waitSent(1, "Buy Market");
  assert.equal(market.reduce_only, true);
  // Reduce only off, the exchange stop on: a resting order goes without it and says so
  await desk.page.click(() => [...document.querySelectorAll("[data-ticket-advanced] [role=switch]")].find((b) => /^reduce only/i.test(b.textContent.trim())));
  await desk.page.click(() => document.querySelector("[data-ticket-advanced-hide]"));
  await desk.page.waitFor(() => document.querySelector("[data-ticket-stop]") !== null, { what: "the ticket's row of the stop" });
  if ((await desk.page.evaluate(() => document.querySelector("[data-ticket-stop]").dataset.ticketStop)) !== "on") await desk.page.click(() => document.querySelector("[data-ticket-stop] [role=switch]"));
  await desk.page.waitFor(() => document.querySelector("[data-ticket-stop]")?.dataset.ticketStop === "on", { what: "the stop on" });
  await joins(undefined, "no stop attached");
  errors();
});

test("U-22 the palette's step that shows an order: the market changes under it, and Enter sends nothing on the new one", { skip }, async () => {
  await desk.open({ width: 1600, height: 1000, coin: "HYPE", desk: "modes", prefs: { "kerf.hotkeys": "off" } });
  await desk.asRealDesk();
  await desk.run(4);
  await desk.palette("buy market");
  await desk.page.waitFor(() => document.querySelector('[data-overlay] [data-command="order:market:buy"]') !== null, { what: "the row" });
  await desk.clearRequests();
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector("[data-palette-confirm-send]")?.disabled === false, { what: "the figures" });
  assert.match(await desk.text("[data-palette-confirm]"), /HYPE/);
  await desk.post("/api/select", { coin: "ETH" });
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelector("[data-palette-confirm]") === null, { what: "back to the list" });
  assert.match(await desk.page.evaluate(() => document.body.innerText), /Buy Market HYPE: not sent, the order entry is on ETH now/i);
  assert.match(await desk.text('[data-command="order:market:buy"]'), /ETH/);
  // Enter shows the figures of the new market first
  await desk.key("Enter");
  await desk.page.waitFor(() => /ETH/.test(document.querySelector("[data-palette-confirm]")?.innerText ?? ""), { what: "the figures of ETH" });
  assert.deepEqual(await sent(), []);
  await desk.page.waitFor(() => document.querySelector("[data-palette-confirm-send]")?.disabled === false, { what: "its figures" });
  const size = /([\d.]+) ETH/.exec((await desk.text("[data-palette-confirm]")).replace(/Buy Market ETH/i, ""))[1];
  // the price moves on: what goes is the size that was shown
  await desk.run(40);
  await desk.key("Enter");
  const [order] = await waitSent(1, "the order that was shown");
  assert.deepEqual([order.coin, Number(order.size)], ["ETH", Number(size)]);
  errors();
});
