// The position's quick buttons in headless Chrome on the sandbox: BE, 25%, 50% and Flip stand at the right end of the entry line
// while the pointer is near it, inside the chart and clear of its tags; 25% and 50% are a Chase Exit of that share by default and
// a market reduce-only close when the switch next to +IOC in the positions table says so; Flip is Reverse; each asks first while
// 1-click is locked (with the page's own dialogs) and goes at once while it is unlocked; the BE tooltip carries the core's preview;
// the keys and the palette rows do the same. At 1280x720 and 1920x1080.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { CHART, openChart, read } from "./chart-drive.mjs";
import { press as pressKey } from "./key-press.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("position-quick");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const requests = (route) => desk.requests(route);
const cluster = () =>
  desk.page.evaluate(() => {
    const element = document.querySelector("[data-entry-cluster]");
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return { shown: getComputedStyle(element).display !== "none" && rect.width > 0, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, buttons: [...element.querySelectorAll("button")].map((b) => b.dataset.breakeven !== undefined ? "be" : b.dataset.quickClose ? `q${b.dataset.quickClose}` : b.dataset.quickFlip !== undefined ? "flip" : "?") };
  });
const lineY = (name) =>
  desk.page.evaluate(
    (selector, label) => {
      const wrap = document.querySelector(selector);
      const row = JSON.parse(wrap.dataset.chartLineRows ?? "[]").find(([text]) => text.startsWith(label));
      return row ? wrap.getBoundingClientRect().top + row[1] : null;
    },
    CHART,
    name,
  );
const move = (x, y) => desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }).catch(() => {});
const dialogs = () => desk.page.evaluate(() => [...document.querySelectorAll('[role="dialog"]')].map((d) => d.innerText.replace(/\s+/g, " ").trim()));

async function openPosition(usd = 1500) {
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true, });
  for (let i = 0; i < 40; i += 1) {
    await desk.run(60);
    if ((await desk.state()).positions.some((p) => p.coin === "HYPE")) break;
  }
  await desk.post("/api/cancel-all", {});
  await desk.run(4);
}

/** The chart with a long on HYPE; the pointer is brought to the entry line (above it by `dy`). */
async function openDesk(width, height, { oneClick = false, prefs = {} } = {}) {
  await openChart(desk, { width, height, prefs });
  await openPosition();
  await desk.post("/api/oneclick/arm", { on: oneClick });
  await desk.run(6);
  await sleep(150);
  return read(desk);
}

async function hoverEntry(s, dy = -10, along = 0.45) {
  const y = await lineY("ENTRY");
  assert.ok(y != null, "the position's entry line");
  await move(s.left + s.paneW * along, y + dy);
  await desk.page.waitFor(() => { const el = document.querySelector("[data-entry-cluster]"); return Boolean(el) && getComputedStyle(el).display !== "none"; }, { what: "the quick buttons" });
  return y;
}

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the quick buttons show near the entry line only, inside the chart, with BE, 25%, 50% and Flip`, { skip }, async () => {
    const s = await openDesk(width, height);
    // away from the line they are not there
    await move(s.left + s.paneW * 0.45, s.top + s.paneH * 0.15);
    await desk.frame();
    assert.equal((await cluster()).shown, false, "hidden while the pointer is away");
    const y = await hoverEntry(s);
    const box = await cluster();
    assert.deepEqual(box.buttons, ["be", "q25", "q50", "flip"]);
    // inside the pane, at the line's right end, above the line, clear of the price axis
    assert.ok(box.left >= s.left && box.right <= s.left + s.paneW + 1, `inside the pane: ${box.left}..${box.right} of ${s.left}..${s.left + s.paneW}`);
    assert.ok(box.top >= s.top && box.bottom <= s.top + s.paneH, "inside the chart");
    assert.ok(box.bottom <= y + 1 || box.top >= y - 1, "not across the line it belongs to");
    assert.ok(box.right > s.left + s.paneW * 0.6, "at the right end of the line");
    // the pointer can go onto the buttons without them going away
    await move((box.left + box.right) / 2, (box.top + box.bottom) / 2);
    await sleep(120);
    assert.equal((await cluster()).shown, true, "still there under the pointer");
    // a click on a button is the button's: the chart does not pan under it
    const before = await read(desk);
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: (box.left + box.right) / 2 + 30, y: (box.top + box.bottom) / 2, button: "left", buttons: 1, clickCount: 1 });
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: (box.left + box.right) / 2 + 30, y: (box.top + box.bottom) / 2, button: "left", buttons: 0, clickCount: 1 });
    await desk.frame();
    const after = await read(desk);
    assert.equal(after.offset, before.offset, "no pan");
    await desk.dismissToasts();
    await desk.key("Escape");
    // the pointer goes away: so do they
    await move(s.left + s.paneW * 0.45, s.top + s.paneH * 0.12);
    await desk.page.waitFor(() => { const el = document.querySelector("[data-entry-cluster]"); return getComputedStyle(el).display === "none"; }, { what: "the buttons gone" });
    await desk.probe(`${width}x${height}: the quick buttons`);
    assert.deepEqual(errors(), []);
  });

  test(`${width}x${height}: 25% and 50% are a Chase Exit of the share, asking first while 1-click is locked and going at once while it is unlocked`, { skip }, async () => {
    const s = await openDesk(width, height);
    await hoverEntry(s);
    await desk.page.click(() => document.querySelector('[data-quick-close="25"]'));
    await desk.page.waitFor(() => document.querySelector("[data-close-ask]") !== null, { what: "the question of the close" });
    const asked = (await dialogs())[0];
    assert.match(asked, /25%/);
    assert.match(asked, /Chase Exit/i);
    assert.equal((await requests("/api/positions/chase-exit")).length, 0, "asked, not sent");
    await desk.press("^Cancel$", '[role="dialog"]');
    await desk.page.waitFor(() => document.querySelector('[role="dialog"]') === null, { what: "No" });
    assert.equal((await requests("/api/positions/chase-exit")).length, 0, "No sends nothing");
    // Yes
    await hoverEntry(s);
    await desk.page.click(() => document.querySelector('[data-quick-close="25"]'));
    await desk.page.waitFor(() => document.querySelector("[data-close-ask]") !== null, { what: "the question again" });
    await desk.press("^Chase Exit 25%$", '[role="dialog"]');
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/chase-exit" && r.ok), { what: "the Chase Exit sent" });
    assert.deepEqual((await requests("/api/positions/chase-exit")).at(-1).body, { coin: "HYPE", fraction: 0.25 });
    assert.equal((await requests("/api/positions/close")).length, 0, "no market close");
    // a Chase Exit works now: another one is not offered on top of it
    await desk.run(2);
    await hoverEntry(s);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-quick-close="50"]').getAttribute("aria-disabled")), "true");
    assert.match(await desk.page.evaluate(() => document.querySelector('[data-quick-close="50"]').title), /A Chase Exit is working/);
    await desk.post("/api/cancel-all", {});
    await desk.run(4);
    // unlocked: it goes at once, with no question
    await desk.post("/api/oneclick/arm", { on: true });
    await desk.run(2);
    await hoverEntry(s);
    await desk.page.click(() => document.querySelector('[data-quick-close="50"]'));
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/positions/chase-exit" && r.ok).length === 2, { what: "the second Chase Exit sent at once" });
    assert.deepEqual((await requests("/api/positions/chase-exit")).at(-1).body, { coin: "HYPE", fraction: 0.5 });
    assert.deepEqual(await dialogs(), [], "no dialog");
    assert.deepEqual(errors(), []);
  });

  test(`${width}x${height}: the switch next to +IOC in the positions table makes the quick closes market closes, remembered; Flip is Reverse`, { skip }, async () => {
    const s = await openDesk(width, height);
    await desk.bottomTab("^Positions");
    // the switch of the quick closes is in the row's More popover (v1.2.3); a switch does not close it
    await desk.page.click(() => document.querySelector("[data-bottom-panel] [data-more]"));
    await desk.page.waitFor(() => document.querySelector("[data-more-menu] button[data-quick-way]") !== null, { what: "the switch in the popover" });
    const way = () => desk.page.evaluate(() => document.querySelector("button[data-quick-way]")?.dataset.quickWay ?? null);
    assert.equal(await way(), "chase", "a Chase Exit is the default");
    assert.match(await desk.text("button[data-quick-way]"), /25\/50 Chase/i);
    await desk.page.click(() => document.querySelector("[data-more-menu] button[data-quick-way]"));
    assert.equal(await way(), "market");
    assert.equal(await desk.stored("kerf.quickClose"), "market", "remembered");
    await desk.page.waitFor(() => document.querySelector('[data-entry-cluster] [data-quick-way]')?.dataset.quickWay === "market", { what: "the chart's buttons follow" });
    // the table's own share buttons are untouched: 50% there is still a market close (the 25% is in the row's More popover since v1.2.3)
    assert.ok(await desk.exists("[data-bottom-panel] [data-close-share='0.5']"), "the share buttons are still there");
    // 50% on the chart: a reduce-only market close of half
    await hoverEntry(await read(desk));
    await desk.page.click(() => document.querySelector('[data-quick-close="50"]'));
    await desk.page.waitFor(() => document.querySelector("[data-close-ask]") !== null, { what: "the question" });
    assert.match((await dialogs())[0], /50%/);
    await desk.press("^Close 50%$", '[role="dialog"]');
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close" && r.ok), { what: "the close sent" });
    assert.deepEqual((await requests("/api/positions/close")).at(-1).body, { coin: "HYPE", fraction: 0.5, maker: false });
    assert.equal((await requests("/api/positions/chase-exit")).length, 0, "no Chase Exit");
    await desk.run(4);
    // Flip: Reverse, asking first
    await hoverEntry(await read(desk));
    await desk.page.click(() => document.querySelector("[data-quick-flip]"));
    await desk.page.waitFor(() => document.querySelector('[role="dialog"]') !== null, { what: "Reverse's question" });
    assert.match((await dialogs())[0], /^reverse hype/i);
    assert.equal((await requests("/api/positions/reverse")).length, 0, "asked, not sent");
    await desk.press("^Cancel$", '[role="dialog"]');
    await desk.page.waitFor(() => document.querySelector('[role="dialog"]') === null, { what: "No" });
    await hoverEntry(await read(desk));
    await desk.page.click(() => document.querySelector("[data-quick-flip]"));
    await desk.page.waitFor(() => document.querySelector('[role="dialog"]') !== null, { what: "Reverse's question again" });
    await desk.press("^Reverse$", '[role="dialog"]');
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/reverse" && r.ok), { what: "the reverse sent" });
    assert.equal((await requests("/api/positions/reverse")).at(-1).body.coin, "HYPE");
    assert.deepEqual(errors(), []);
  });
}

test("BE has the core's preview in its tooltip once the pointer is on it, on the chart and in the table (a core older than v1.2.0: it sends no position.be)", { skip }, async () => {
  const s = await openDesk(1920, 1080);
  // since v1.2.0 the core sends where BE would put the stop with every position, and the tooltip prints that (tests/v120-be.test.mjs): the
  // route that is asked when the pointer comes is for the older core, which sends none
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? { ...message, positions: message.positions.map(({ be: _be, ...position }) => position) } : message);
  });
  await desk.run(2);
  await hoverEntry(s);
  const title = () => desk.page.evaluate(() => document.querySelector("[data-entry-cluster] [data-breakeven]").title);
  const first = await title();
  assert.match(first, /breakeven/i, first);
  // the pointer goes onto the button: the preview is asked for, and the tooltip carries it
  const box = await cluster();
  const be = await desk.page.evaluate(() => { const r = document.querySelector("[data-entry-cluster] [data-breakeven]").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  assert.ok(be.x > box.left);
  await move(be.x, be.y);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/breakeven?coin=HYPE" || r.path.startsWith("/api/positions/breakeven?")), { what: "the preview asked for" });
  // the position is not in profit beyond the fees: the core's preview says so, in its own words
  await desk.page.waitFor(() => /BE is not possible now: /.test(document.querySelector("[data-entry-cluster] [data-breakeven]").title), { what: "the preview in the tooltip" });
  assert.match(await title(), /BE is not possible now: the long is not far enough in profit/);
  // a position in profit: the stop it would go to and what the round trip costs at the account's tier (the sandbox is given a preview of one)
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangleAnswer = (path) => (path === "/api/positions/breakeven" ? { coin: "HYPE", entry_px: 64.1, stop_px: 64.15, buffer_bps: 7.8, round_trip_bps: 7.24, fee_tier: "VIP 1", ok: true, problem: null } : undefined);
  });
  await sleep(5200);
  // the pointer leaves the button and comes back: that is what asks again
  await move(be.x + 45, be.y);
  await move(be.x, be.y);
  await desk.page.waitFor(() => /round trip [\d.]+ bps/.test(document.querySelector("[data-entry-cluster] [data-breakeven]").title), { what: "the preview of a position in profit" });
  assert.match(await title(), /stop to \$64\.150 \(entry \$64\.100, round trip 7\.2 bps at VIP 1\)/);
  // asked once for a few seconds, not on every move of the pointer
  const asked = (await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path.startsWith("/api/positions/breakeven?")).length));
  await move(be.x + 2, be.y);
  await move(be.x - 2, be.y);
  await sleep(100);
  assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path.startsWith("/api/positions/breakeven?")).length), asked);
  // the table's BE says the same
  await desk.bottomTab("^Positions");
  await desk.page.evaluate(() => document.querySelector("[data-bottom-panel] [data-breakeven]").dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  await desk.page.evaluate(() => document.querySelector("[data-bottom-panel] [data-breakeven]").dispatchEvent(new MouseEvent("mouseenter", { bubbles: false })));
  await desk.page.waitFor(() => /round trip 7\.2 bps at VIP 1/.test(document.querySelector("[data-bottom-panel] [data-breakeven]").title), { what: "the table's tooltip" });
  assert.deepEqual(errors(), []);
});

test("the quick keys and their palette rows close the same share the same way as the buttons", { skip }, async () => {
  // the execution hotkeys are off until their switch is on (src/hotkeys.ts)
  await openDesk(1920, 1080, { oneClick: true, prefs: { "kerf.hotkeys": "on" } });
  await desk.clearRequests();
  // Ctrl+Alt+A: a quarter, passive
  await pressKey(desk, "Ctrl+Alt+A");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/chase-exit" && r.ok), { what: "Ctrl+Alt+A to send" });
  assert.deepEqual((await requests("/api/positions/chase-exit")).at(-1).body, { coin: "HYPE", fraction: 0.25 });
  await desk.post("/api/cancel-all", {});
  await desk.run(4);
  // the palette: the rows are there, with their keys, and a click sends the same
  await desk.palette("quick close");
  const rows = await desk.paletteRows();
  assert.ok(rows.some((row) => /Quick close 25% of HYPE\s*Ctrl\+Alt\+A\s*· passive Chase Exit, reduce-only$/.test(row.text)), JSON.stringify(rows.map((row) => row.text)));
  assert.ok(rows.some((row) => /Quick close 50% of HYPE\s*Ctrl\+Alt\+D\s*· passive Chase Exit, reduce-only$/.test(row.text)));
  await desk.clearRequests();
  await desk.page.click(() => [...document.querySelectorAll("[data-overlay] [data-command]")].find((el) => el.dataset.command === "quick-close:50"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/chase-exit" && r.ok), { what: "the palette row to send" });
  assert.deepEqual((await requests("/api/positions/chase-exit")).at(-1).body, { coin: "HYPE", fraction: 0.5 });
  // BE and Flip are in the palette as they always were
  await desk.palette("breakeven");
  assert.ok((await desk.paletteRows()).some((row) => /Move the stop of HYPE to breakeven\s*Ctrl\+Alt\+E/.test(row.text)));
  await desk.key("Escape");
  assert.deepEqual(errors(), []);
});
