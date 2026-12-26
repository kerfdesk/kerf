// v1.2.3, the design review's DR-05: a position's row in the Positions tab. It was 120 px tall, five lines of 25 buttons, every one 16 px high. It is now one line of
// actions (Close, 50 %, Move SL, BE, Protect, More), each at least 24 px high, with the rest of what the old row did in one popover per row. Measured in headless Chrome on the
// simulated core, in the page.
//   1. the owner's hard rule: CANCEL ALL, FLATTEN ALL and the close (100 %) of every position are on screen without opening a menu, at 1280x720, 1366x768, 1920x1080 and
//      2560x1440, in CLASSIC, CLEAN, SCALPER and ORDERFLOW, with one open position and with six; the close is on the row itself and one click (and its confirmation) closes
//   2. every click target of the row, of its popover, of its stop form and of the bulk bar is at least 24 px high; the row holds six controls (it held thirteen)
//   3. the keyboard: the row's controls come in the order they are drawn, Enter opens More, the keyboard moves into it, Esc closes it and gives the keyboard back to its button
//   4. the popover holds what the row no longer shows (the other shares, Chase Exit and +IOC, Reverse and Keep stop, the way of the quick closes) and every one
//      still sends what it sent: the requests are the ones the old row sent (tested further in partial-close-visual, v120-be and positions-visual)
//   5. the order book card has the one button, and the row's height is a third of what it was
//   6. from three positions each is one line (market, side, size, P&L, its stop, the actions) and its details open on the chevron, a click on the row, Enter or Space:
//      with six open at least four are in view together with their CLOSE at 1366x768 on the classic page
// Every test fails on any pageerror / console.error. Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { CLICKABLE, POSITIONS, addPositions, chooseMode, closeMore, openMore, showPositions, unitSelector } from "./position-row-lib.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-position-row");
});

after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const gotIt = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const SIZES = [
  [1280, 720],
  [1366, 768],
  [1920, 1080],
  [2560, 1440],
];
const WORKSPACES = ["classic", "clean", "scalper", "orderflow"];

async function openDesk(size, ws) {
  await desk.open({ width: size[0], height: size[1], labs: false });
  await gotIt();
  if (ws !== "classic") await chooseMode(desk, ws);
}

/** what the hard rule asks of the screen: the kill switches, and for each position its close (100 %) */
const ruleFacts = (coins) =>
  desk.page.evaluate((list) => {
    const panel = [...document.querySelectorAll("[data-bottom-panel]")].find((el) => el.offsetParent !== null);
    const body = panel?.querySelector("[data-bottom-body]");
    if (body) body.scrollTop = 0;
    const br = body?.getBoundingClientRect();
    const visible = (el) => {
      try {
        return el.checkVisibility({ checkVisibilityCSS: true });
      } catch {
        return el.offsetParent !== null;
      }
    };
    const kill = [...document.querySelectorAll("[data-kill-switches] button")].map((b) => {
      const r = b.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { text: b.textContent.trim(), shown: visible(b), inWindow: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight, onTop: top === b || b.contains(top) };
    });
    const rows = list.map((coin) => {
      const els = [...document.querySelectorAll(`[data-position-row="${coin}"], [data-position-card="${coin}"], [data-position-bar="${coin}"]`)];
      const close = els.map((e) => e.querySelector('[data-close-share="1"]')).find(Boolean);
      const r = close?.getBoundingClientRect();
      return {
        coin,
        found: Boolean(close),
        shown: Boolean(close && visible(close)),
        inMenu: Boolean(close?.closest("[data-more-menu]")),
        disabled: Boolean(close?.disabled),
        height: r ? Math.round(r.height * 10) / 10 : 0,
        // reached without a sideways scroll, and (the vertical scroll is a list's own) in view where the list is not scrolled
        inX: Boolean(r && br && r.left >= br.left - 1 && r.right <= br.right + 1),
        inView: Boolean(r && br && r.top >= br.top - 1 && r.bottom <= br.bottom + 1),
        text: close?.textContent.trim() ?? "",
      };
    });
    return { kill, rows, sideways: body ? body.scrollWidth > body.clientWidth + 1 : null };
  }, coins);

// ---------------------------------------------------------------- 1. the hard rule

for (const size of SIZES) {
  for (const ws of WORKSPACES) {
    test(`${size.join("x")} ${ws}: CANCEL ALL, FLATTEN ALL and the close of every position are on screen with no menu open, with one position and with six (the owner's rule)`, { skip, timeout: 180_000 }, async () => {
      await openDesk(size, ws);
      await addPositions(desk, 0, 1);
      await showPositions(desk);
      for (const count of [1, 6]) {
        if (count === 6) {
          await addPositions(desk, 1, 6);
          await showPositions(desk);
        }
        const coins = POSITIONS.slice(0, count).map((p) => p.coin);
        const at = `${size.join("x")} ${ws} ${count} positions`;
        await desk.page.waitFor((n) => document.querySelectorAll("[data-position-row], [data-position-card]").length >= n, { args: [count], what: `${count} rows` });
        await desk.settled();
        const facts = await ruleFacts(coins);
        const names = facts.kill.map((k) => k.text.toUpperCase());
        assert.ok(names.some((n) => n.includes("CANCEL ALL")) && names.some((n) => n.includes("FLATTEN ALL")), `${at}: the two kill switches are in the header: ${names}`);
        for (const k of facts.kill) assert.ok(k.shown && k.inWindow && k.onTop, `${at}: ${k.text} is drawn, inside the window and not covered (${JSON.stringify(k)})`);
        assert.equal(facts.sideways, false, `${at}: the positions do not scroll sideways`);
        for (const row of facts.rows) {
          assert.ok(row.found, `${at}: ${row.coin} has its close on its row`);
          assert.ok(row.shown && !row.inMenu, `${at}: ${row.coin}'s close is drawn, not in a menu (${JSON.stringify(row)})`);
          assert.ok(row.inX, `${at}: ${row.coin}'s close needs no sideways scroll`);
          assert.ok(row.height >= 23.5, `${at}: ${row.coin}'s close is ${row.height} px high (24)`);
        }
        // one position: nothing to scroll to; the first row of six is in view as well
        assert.ok(facts.rows[0].inView, `${at}: the close of the first position is in view without a scroll`);
        assert.deepEqual(errors(), []);
      }
    });
  }
}

test("a click on a row's close asks first (1-click is locked) with the whole position, and Cancel sends nothing", { skip, timeout: 120_000 }, async () => {
  await openDesk([1366, 768], "classic");
  await addPositions(desk, 0, 2);
  await showPositions(desk);
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector('[data-close-shares="ETH"] [data-close-share="1"]'));
  await desk.page.waitFor(() => document.querySelector("[data-close-ask]") !== null, { what: "the question" });
  assert.match(await desk.text("[data-close-ask]"), /^Buy [\d.]+ ETH at market, reduce-only: the whole short\.$/);
  assert.equal((await desk.requests("/api/positions/close")).length, 0, "nothing is sent before the person confirms");
  await desk.press("^Cancel$", '[role="dialog"]');
  await desk.page.waitFor(() => document.querySelector("[data-close-ask]") === null, { what: "the question closed" });
  assert.equal((await desk.requests("/api/positions/close")).length, 0, "Cancel sent nothing");
  await desk.page.click(() => document.querySelector('[data-close-shares="ETH"] [data-close-share="1"]'));
  await desk.page.waitFor(() => document.querySelector("[data-close-ask]") !== null, { what: "the question again" });
  await desk.press("^Close 100%$", '[role="dialog"]');
  await desk.page.waitFor(() => document.querySelector('[data-close-cell="ETH"]') === null, { what: "the position closed", timeout: 10_000 });
  const sent = await desk.requests("/api/positions/close");
  assert.equal(sent.length, 1, "one request");
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- 2. the click targets

/** every control inside the units of `coins` (and of the popover that is open): its words, height and whether it is drawn */
const targets = (coins, extraRoots = []) =>
  desk.page.evaluate(
    (list, clickable, roots) => {
      const visible = (el) => {
        try {
          return el.checkVisibility({ checkVisibilityCSS: true });
        } catch {
          return el.offsetParent !== null;
        }
      };
      const els = list.flatMap((coin) => [...document.querySelectorAll(`[data-position-row="${coin}"], [data-position-card="${coin}"], [data-position-bar="${coin}"]`)]);
      const extra = roots.flatMap((sel) => [...document.querySelectorAll(sel)]);
      const found = [...els, ...extra].flatMap((root) => [...root.querySelectorAll(clickable)]).filter(visible);
      return [...new Set(found)].map((el) => ({ text: (el.textContent || el.getAttribute("aria-label") || el.type || "").trim().replace(/\s+/g, " ").slice(0, 24), h: Math.round(el.getBoundingClientRect().height * 10) / 10, act: el.dataset.act ?? "" }));
    },
    coins,
    CLICKABLE,
    extraRoots,
  );

for (const [ws, size] of [["classic", [1366, 768]], ["classic", [1920, 1080]], ["clean", [1366, 768]], ["clean", [1920, 1080]]]) {
  test(`${size.join("x")} ${ws}: every click target of a position's row, its More popover, its stop form and the bulk buttons is at least 24 px high`, { skip, timeout: 120_000 }, async () => {
    await openDesk(size, ws);
    await addPositions(desk, 0, 3);
    await showPositions(desk);
    const coins = POSITIONS.slice(0, 3).map((p) => p.coin);
    const row = await targets(coins, ["[data-bulk-bar]", "[data-bulk-line]"]);
    assert.ok(row.length >= 3 * 5, `the rows' controls were found (${row.length})`);
    const short = row.filter((t) => t.h < 23.5);
    assert.deepEqual(short, [], `${ws} ${size.join("x")}: controls under 24 px in the rows`);
    // the popover with +IOC on (its field is there as well)
    await openMore(desk, "HYPE");
    await desk.page.click(() => document.querySelector('[data-more-menu="HYPE"] [data-chase-fallback]'));
    await desk.frame();
    const menu = await targets([], ['[data-more-menu="HYPE"]']);
    assert.ok(menu.length >= 6, `the popover's controls were found (${menu.length}): ${JSON.stringify(menu.map((t) => t.text))}`);
    assert.deepEqual(menu.filter((t) => t.h < 23.5), [], "controls under 24 px in the popover");
    await desk.page.click(() => document.querySelector('[data-more-menu="HYPE"] [data-chase-fallback]'));
    await closeMore(desk, "HYPE");
    // the stop form of Move SL
    await desk.page.click(() => document.querySelector('[data-close-cell="HYPE"] [data-act="move-sl"]'));
    await desk.page.waitFor(() => document.querySelector("[data-stop-form], tr [data-pos-controls] input") !== null, { what: "the stop form" });
    const form = await desk.page.evaluate((clickable) => [...document.querySelectorAll("[data-pos-controls]")].filter((el) => el.querySelector("input[type=number]")).flatMap((el) => [...el.querySelectorAll(clickable)]).filter((el) => el.offsetParent !== null).map((el) => ({ text: (el.textContent || el.placeholder || el.type).trim().slice(0, 20), h: Math.round(el.getBoundingClientRect().height * 10) / 10 })), CLICKABLE);
    assert.ok(form.length >= 4, `the stop form's controls were found (${form.length})`);
    assert.deepEqual(form.filter((t) => t.h < 23.5), [], "controls under 24 px in the stop form");
    assert.deepEqual(errors(), []);
  });
}

test("a row holds six controls besides the stop's remove where the old one held thirteen, and none is a glyph-wide target", { skip, timeout: 120_000 }, async () => {
  await openDesk([1920, 1080], "classic");
  // two positions: each whole (from three they are one line each, below)
  await addPositions(desk, 0, 2);
  await showPositions(desk);
  for (const p of POSITIONS.slice(0, 2)) {
    const own = await targets([p.coin]);
    const buttons = own.filter((t) => t.act !== "stop-remove");
    assert.equal(buttons.length, 6, `${p.coin}: ${buttons.length} controls on the row besides the stop's remove: ${JSON.stringify(buttons.map((b) => b.text))}`);
    assert.ok(own.every((t) => t.h >= 23.5), `${p.coin}: every control is 24 px or more`);
    assert.ok(own.some((t) => t.act === "close"), `${p.coin}: the close is one of them`);
  }
  // the row's height: one line of numbers, 24 px controls and the cell padding, about a third of the old 120 px
  const heights = await desk.page.evaluate(() => [...document.querySelectorAll("[data-position-row]")].map((tr) => Math.round(tr.getBoundingClientRect().height)));
  assert.ok(heights.length === 2 && heights.every((h) => h <= 56), `the rows are ${heights} px high (at most 56: the old row was 120)`);
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- 3. the keyboard

test("the row's controls come in the order they are drawn; Enter opens More, the keyboard moves into it, Esc closes it and gives the keyboard back to its button", { skip, timeout: 120_000 }, async () => {
  await openDesk([1920, 1080], "classic");
  await addPositions(desk, 0, 1);
  await showPositions(desk);
  const order = await desk.page.evaluate(() => {
    const row = document.querySelector('[data-position-row="HYPE"]');
    return [...row.querySelectorAll("button, input, [role=switch]")].filter((el) => !el.disabled && el.tabIndex >= 0 && el.offsetParent !== null).map((el) => ({ act: el.dataset.act ?? "", left: Math.round(el.getBoundingClientRect().left), top: Math.round(el.getBoundingClientRect().top) }));
  });
  assert.deepEqual(order.map((o) => o.act), ["stop-remove", "close", "close-50", "move-sl", "be", "protect", "more"], "the stop's remove, then Close, 50 %, Move SL, BE, Protect, More");
  const bar = order.slice(1);
  assert.ok(bar.every((o, i) => i === 0 || (o.left > bar[i - 1].left && Math.abs(o.top - bar[0].top) <= 2)), "left to right on one line");
  // Enter on More
  await desk.page.evaluate(() => document.querySelector('[data-more="HYPE"]').focus());
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector('[data-more-menu="HYPE"]') !== null, { what: "More opened by Enter" });
  await desk.page.waitFor(() => document.querySelector('[data-more-menu="HYPE"]').contains(document.activeElement), { what: "the keyboard inside the popover" });
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-more="HYPE"]').getAttribute("aria-expanded")), "true");
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector('[data-more-menu="HYPE"]') === null, { what: "More closed by Esc" });
  assert.equal(await desk.page.evaluate(() => document.activeElement?.getAttribute("data-more")), "HYPE", "the keyboard is back on the button");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-more="HYPE"]').getAttribute("aria-expanded")), "false");
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- 4. what the popover holds

test("the popover holds the other shares, Chase Exit with +IOC, Reverse with Keep stop and the way of the quick closes; a pick closes it and the confirmation belongs to the row", { skip, timeout: 120_000 }, async () => {
  await openDesk([1920, 1080], "classic");
  await addPositions(desk, 0, 2);
  await showPositions(desk);
  assert.equal(await desk.exists('[data-more-menu]'), false, "closed at rest");
  const menu = await openMore(desk, "ETH");
  const held = await desk.page.evaluate((m) => ({ sections: [...document.querySelectorAll(`${m} [data-more-section]`)].map((s) => s.dataset.moreSection), acts: [...document.querySelectorAll(`${m} button`)].map((b) => b.dataset.act ?? (b.hasAttribute("data-breakeven") ? "be" : b.getAttribute("role") ?? b.textContent.trim())) }), menu);
  assert.deepEqual(held.sections, ["shares", "exit", "turn", "quick"]);
  for (const act of ["close-25", "close-75", "chase-exit", "chase-fallback", "reverse", "switch", "quick-way"]) assert.ok(held.acts.includes(act), `${act} is in the popover: ${held.acts}`);
  // inside the window
  const box = await desk.page.evaluate((m) => { const r = document.querySelector(m).getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: innerWidth, h: innerHeight }; }, menu);
  assert.ok(box.l >= 0 && box.t >= 0 && box.r <= box.w && box.b <= box.h, `inside the window: ${JSON.stringify(box)}`);
  // a click outside closes it
  await desk.page.mouse("mousePressed", 5, 5);
  await desk.page.mouse("mouseReleased", 5, 5);
  await desk.page.waitFor(() => document.querySelector("[data-more-menu]") === null, { what: "closed by a click outside" });
  // a pick (25 %) closes it, and the question stands on the row
  await openMore(desk, "ETH");
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector('[data-more-menu="ETH"] [data-close-share="0.25"]'));
  await desk.page.waitFor(() => document.querySelector("[data-close-ask]") !== null, { what: "the question of the 25 % close" });
  assert.equal(await desk.exists("[data-more-menu]"), false, "the popover closed on the pick");
  assert.match(await desk.text("[data-close-ask]"), /25%|a quarter|0\.1/i);
  assert.equal((await desk.requests("/api/positions/close")).length, 0, "asked, not sent");
  await desk.press("^Cancel$", '[role="dialog"]');
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- 5. the order book card

test("the order book card has one close button: Close 100 %, off while there is no position, with the slot as tall as it was; the other shares are on the row", { skip, timeout: 120_000 }, async () => {
  await openDesk([1920, 1080], "classic");
  assert.equal(await desk.exists("[data-close-shares-idle] button"), true, "the idle button is there without a position");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-close-shares-idle] button").disabled), true);
  await addPositions(desk, 0, 1);
  await desk.page.waitFor(() => document.querySelector("[data-position-slot]")?.dataset.positionSlot === "open", { what: "the position in the card" });
  const buttons = await desk.page.evaluate(() => [...document.querySelectorAll("[data-position-slot] button")].map((b) => ({ text: b.textContent.trim(), h: Math.round(b.getBoundingClientRect().height), share: b.dataset.closeShare ?? "" })));
  assert.deepEqual(buttons.map((b) => b.text), ["Close 100%"], "one button in the card's slot");
  assert.ok(buttons[0].h >= 24, `it is ${buttons[0].h} px high`);
  assert.equal(buttons[0].share, "1");
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- 6. the one-line form (from three positions)

/** the positions whose whole line, and whose close, are in view in the panel without a scroll */
const inViewCount = () =>
  desk.page.evaluate(() => {
    const body = [...document.querySelectorAll("[data-bottom-panel]")].find((el) => el.offsetParent !== null).querySelector("[data-bottom-body]");
    body.scrollTop = 0;
    const edge = body.getBoundingClientRect();
    return [...document.querySelectorAll("[data-position-card]")].filter((el) => {
      const close = el.querySelector('[data-close-share="1"]')?.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      return close && close.top >= edge.top - 1 && close.bottom <= edge.bottom + 1 && r.bottom <= edge.bottom + 1;
    }).length;
  });

for (const [size, ws, least] of [[[1366, 768], "classic", 4], [[1920, 1080], "classic", 4], [[2560, 1440], "classic", 4], [[1366, 768], "clean", 2]]) {
  test(`${size.join("x")} ${ws}: with six positions open at least ${least} are in view together with their CLOSE buttons (one line each from three positions)`, { skip, timeout: 120_000 }, async () => {
    await openDesk(size, ws);
    await addPositions(desk, 0, 6);
    await showPositions(desk);
    await desk.page.waitFor(() => document.querySelectorAll("[data-position-card]").length === 6, { what: "six lines" });
    await desk.settled();
    const heights = await desk.page.evaluate(() => [...document.querySelectorAll("[data-position-card]")].map((el) => Math.round(el.getBoundingClientRect().height)));
    const seen = await inViewCount();
    console.log(`# ${size.join("x")} ${ws}: ${seen} of 6 positions in view with their CLOSE, lines ${heights.join("/")} px`);
    assert.ok(seen >= least, `${seen} positions in view, ${least} wanted (lines ${heights})`);
    assert.deepEqual(errors(), []);
  });
}

test("from three positions each is one line with its P&L and its stop in it; the details open on the chevron, a click on the row, Enter or Space, and stay open", { skip, timeout: 120_000 }, async () => {
  await openDesk([1920, 1080], "classic");
  await addPositions(desk, 0, 3);
  await showPositions(desk);
  const lines = await desk.page.evaluate(() => [...document.querySelectorAll("[data-position-card]")].map((el) => ({ coin: el.dataset.positionCard, state: el.dataset.fold, chips: el.querySelector("[data-stop-chip]")?.textContent.trim() ?? null, upnl: el.querySelector("[data-upnl]")?.textContent.trim() ?? null, details: el.querySelector("[data-card-stop]") !== null, height: Math.round(el.getBoundingClientRect().height) })));
  assert.equal(lines.length, 3);
  for (const line of lines) {
    assert.equal(line.state, "folded", `${line.coin}: folded`);
    assert.equal(line.details, false, `${line.coin}: no details block`);
    assert.match(line.upnl, /^[+-]?\$|^[+-]\$?\d/, `${line.coin}: the P&L is in the line (${line.upnl})`);
    assert.ok(line.height <= 40, `${line.coin}: ${line.height} px`);
  }
  // (v1.3.1: a price that stands alone says its dollar, src/format.ts `pxAlone`)
  assert.match(lines.find((l) => l.coin === "HYPE").chips, /^SL \$\d.* TP \$\d/, "an armed stop is in the line, with its take-profit");
  assert.equal(lines.find((l) => l.coin === "ETH").chips, "no SL", "no stop says so");
  const state = (coin) => desk.page.evaluate((c) => document.querySelector(`[data-position-card="${c}"]`).dataset.fold, coin);
  // the chevron
  await desk.page.click(() => document.querySelector('[data-position-card="HYPE"] [data-act="expand"]'));
  assert.equal(await state("HYPE"), "open");
  assert.equal(await desk.exists('[data-position-card="HYPE"] [data-card-stop]'), true, "the details are there");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-position-card="HYPE"] [data-act="expand"]').getAttribute("aria-expanded")), "true");
  // a click on the row (the market's name), not on a control
  await desk.page.click(() => document.querySelector('[data-position-card="ETH"] .font-mono'));
  assert.equal(await state("ETH"), "open");
  assert.equal(await state("xyz:NVDA"), "folded", "the third is as it was");
  // keyboard: Enter and Space on the chevron
  await desk.page.evaluate(() => document.querySelector('[data-position-card="HYPE"] [data-act="expand"]').focus());
  await desk.key("Enter");
  assert.equal(await state("HYPE"), "folded", "Enter folds it");
  await desk.page.evaluate(() => document.querySelector('[data-position-card="HYPE"] [data-act="expand"]').focus());
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " });
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
  await desk.frame();
  assert.equal(await state("HYPE"), "open", "Space opens it");
  // a button of the line does not toggle it: Close asks, the line stays as it is
  await desk.page.click(() => document.querySelector('[data-position-card="xyz:NVDA"] [data-close-share="0.5"]'));
  await desk.page.waitFor(() => document.querySelector("[data-close-ask]") !== null, { what: "the question" });
  await desk.press("^Cancel$", '[role="dialog"]');
  assert.equal(await state("xyz:NVDA"), "folded", "a button is not a click on the row");
  // open ones stay open while the desk runs
  await desk.run(20);
  assert.deepEqual([await state("HYPE"), await state("ETH")], ["open", "open"], "kept");
  assert.deepEqual(errors(), []);
});

test("with two positions both stay whole, as they were: no chevron, the details in the table", { skip, timeout: 120_000 }, async () => {
  await openDesk([1920, 1080], "classic");
  await addPositions(desk, 0, 2);
  await showPositions(desk);
  assert.equal(await desk.exists("[data-fold]"), false, "not the one-line form");
  assert.equal(await desk.exists('[data-act="expand"]'), false);
  assert.equal(await desk.count("[data-position-row]"), 2);
  assert.deepEqual(errors(), []);
});
