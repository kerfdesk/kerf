// The positions table in a narrow panel, and the position's line in the narrowest book card, in a real browser on
// the desk's simulated core. In a panel too narrow for the table (the workspace layouts at 1280x720 and 1440x900)
// the positions are a card each, wrapped to the room: nothing scrolls sideways, every figure and control of a row is
// there, the stop form opens under the card. Where the table fits (the classic page, a wide panel) it is the table it
// always was. The line of the position in the book card is one line where it fits and two where it does not, with a
// position and without, so the book under it does not move when a position opens or closes; nothing of it is cut.
//
// KERF_SHOTS=<folder> saves a screenshot of each case. Needs Chrome, Chromium or Edge (CHROME_PATH names another
// one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { fmtPx, fmtSignedUsd, fmtUsd } from "../src/format.ts";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("positions-narrow");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1440, 900],
  [1280, 720],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const seedWorkspace = (id) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });

/** The desk in a layout ("classic" is the fixed page), a position of HYPE with its exchange stop, the Positions tab. */
async function openPositions({ layout = "classic", width = 1920, height = 1080, short = false, usd = 1500 } = {}) {
  if (layout === "classic") await desk.open({ width, height });
  else await desk.open({ width, height, prefs: seedWorkspace(layout), workspace: true });
  await desk.post("/api/chase/start", { coin: "HYPE", is_buy: !short, usd, offset_ticks: 0, zero_overfill: true });
  await desk.run(300);
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 3, tp_pct: 4 });
  await desk.run(6);
  await desk.bottomTab("^Positions");
  await desk.page.waitFor(() => document.querySelector("[data-positions-table], [data-positions-cards]") !== null, { what: "the positions" });
  await desk.frame();
}

/** What the positions look like now: table or cards, whether their box scrolls sideways, how wide it is. */
const looks = () =>
  desk.page.evaluate(() => {
    const el = document.querySelector("[data-positions-table], [data-positions-cards]");
    const box = el.parentElement;
    return {
      kind: el.hasAttribute("data-positions-table") ? "table" : "cards",
      boxWidth: box.clientWidth,
      boxScroll: box.scrollWidth,
      sideways: box.scrollWidth > box.clientWidth + 1,
      contentWidth: el.getBoundingClientRect().width,
      text: el.innerText.replace(/\s+/g, " "),
    };
  });

// the table

test("where the table fits it is the table: the classic page and a wide panel (v1.2.3: the row's actions are a column of the table where the panel is about 1050 px wide, under its numbers where it is about 810 px, a card each under that)", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await openPositions({ width, height });
    const now = await looks();
    // the classic page's bottom panel is 1572, 1092 and 932 px wide at these windows: the table in all three, the last with its actions under the numbers
    assert.equal(now.kind, "table", `classic ${width}x${height}`);
    assert.equal(now.sideways, false);
    assert.ok(now.contentWidth <= now.boxWidth + 1);
    const heads = await desk.page.evaluate(() => [...document.querySelectorAll("[data-positions-table] th")].map((th) => th.textContent.trim()));
    const stacked = await desk.exists("[data-positions-table][data-stacked]");
    assert.deepEqual(heads, ["Market", "Size", "Entry", "Mark", "Notional", "P&L", "ADL (est.)", "Exchange stop", ...(stacked ? [] : ["Actions"])]);
    assert.equal(stacked, width === 1280, `classic ${width}x${height}: the actions are under the numbers only where the room is short`);
    await desk.probe(`classic ${width}x${height}`);
  }
  // CLEAN at 2560x1440 gives the panel room for it
  await openPositions({ layout: "clean", width: 2560, height: 1440 });
  const clean = await looks();
  assert.equal(clean.kind, "table");
  assert.equal(clean.sideways, false);
});

test("between the two forms the actions of a row stand on a line under its numbers; narrower still, a card each", { skip }, async () => {
  await openPositions({ width: 1920, height: 1080 });
  const width = (w) =>
    desk.page.evaluate((value) => {
      const el = document.querySelector("[data-positions-table], [data-positions-cards]").parentElement;
      el.style.width = value;
      el.style.flex = "none";
    }, w);
  assert.equal(await desk.exists("[data-positions-table]:not([data-stacked])"), true, "the whole table in a wide panel");
  await width("900px");
  await desk.frame();
  await desk.frame();
  let now = await looks();
  assert.equal(now.kind, "table", "a table at 900 px");
  assert.equal(now.sideways, false);
  const stacked = await desk.page.evaluate(() => {
    const table = document.querySelector("[data-positions-table]");
    const row = table.querySelector("[data-position-row='HYPE']");
    const bar = table.querySelector("[data-position-bar='HYPE']");
    return { stacked: table.hasAttribute("data-stacked"), under: bar ? bar.getBoundingClientRect().top >= row.getBoundingClientRect().bottom - 1 : false, actions: [...bar.querySelectorAll("button")].map((b) => b.dataset.act ?? ""), heads: [...table.querySelectorAll("th")].length };
  });
  assert.equal(stacked.stacked, true);
  assert.equal(stacked.under, true, "the bar is under the row's numbers");
  assert.deepEqual(stacked.actions, ["close", "close-50", "move-sl", "be", "protect", "more"]);
  assert.equal(stacked.heads, 8, "no column of actions");
  await shot("positions-stacked-900");
  await width("600px");
  await desk.frame();
  await desk.frame();
  now = await looks();
  assert.equal(now.kind, "cards", "cards at 600 px");
  assert.equal(now.sideways, false);
  await width("1500px");
  await desk.frame();
  await desk.frame();
  assert.equal(await desk.exists("[data-positions-table]:not([data-stacked])"), true, "and the whole table again when the room is there");
  assert.deepEqual(desk.page.errors, []);
});

test("in a panel too narrow for the table the positions are cards, and nothing scrolls sideways", { skip }, async () => {
  for (const layout of ["scalper", "orderflow", "clean"]) {
    for (const [width, height] of SIZES) {
      await openPositions({ layout, width, height });
      const now = await looks();
      assert.equal(now.sideways, false, `${layout} ${width}x${height}: ${now.kind}, box ${now.boxWidth}, content ${now.boxScroll}`);
      if (now.kind === "table") assert.ok(now.contentWidth <= now.boxWidth + 1, `${layout} ${width}x${height}: a table must fit`);
      await desk.probe(`${layout} ${width}x${height}`);
      await shot(`positions-${layout}-${width}x${height}`);
    }
  }
  // the narrow ones are cards: at 1280x720 the panel of SCALPER and ORDERFLOW is about 500 px
  for (const layout of ["scalper", "orderflow"]) {
    await openPositions({ layout, width: 1280, height: 720 });
    const now = await looks();
    assert.equal(now.kind, "cards", layout);
    assert.ok(now.boxWidth < 700, `${now.boxWidth}`);
  }
});

test("a card has every figure and control of the row", { skip }, async () => {
  await openPositions({ layout: "scalper", width: 1280, height: 720 });
  const position = (await desk.state()).positions.find((p) => p.coin === "HYPE");
  assert.ok(position, "HYPE is open");
  const card = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-position-card='HYPE']");
    const labels = [...el.querySelectorAll(".uppercase")].map((l) => l.textContent.trim());
    const buttons = [...el.querySelectorAll("button")].map((b) => b.textContent.trim());
    return { text: el.innerText.replace(/\s+/g, " "), labels, buttons, closeShares: el.querySelectorAll("[data-close-share]").length, adl: el.querySelector("[data-adl]")?.textContent ?? null, stop: el.querySelector("[data-card-stop]")?.innerText.replace(/\s+/g, " ") ?? null };
  });
  assert.ok(card.text.startsWith("HYPE"), card.text);
  assert.ok(card.text.includes(position.szi), `size ${position.szi} in ${card.text}`);
  assert.ok(card.text.includes(fmtPx(position.entry_px)), "entry");
  assert.ok(card.text.includes(fmtPx(position.mark_px)), "mark");
  assert.ok(card.text.includes(fmtUsd(position.notional)), "notional");
  assert.ok(card.text.includes(fmtSignedUsd(position.upnl)), "unrealized");
  assert.ok(card.text.includes(`session ${fmtSignedUsd(position.realized)}`), "realized, of this session");
  assert.deepEqual(card.labels.filter((l) => /entry|mark|notional|unrealized|adl|exchange stop/i.test(l)).map((l) => l.toLowerCase()), ["entry", "mark", "notional", "unrealized", "adl (est.)", "exchange stop"]);
  // the exchange stop, with its take-profit and the way to remove it
  assert.match(card.stop, /SL \$\d/);
  assert.match(card.stop, /TP \$\d/);
  assert.match(card.stop, /ARMED/);
  assert.ok(card.buttons.includes("×"), "the stop can be removed");
  // the controls of the row: Close and 50 % on its bar with the stop, breakeven and protect buttons, and in its More popover the other shares, Chase Exit and Reverse
  assert.equal(card.closeShares, 2);
  for (const word of [/^Close$/, /^50%/, /^Move SL$|^Set SL$/, /^BE$/, /^Protect|^Trail|^Arm/i]) assert.ok(card.buttons.some((b) => word.test(b)), `a button for ${word}: ${card.buttons.join(" | ")}`);
  await desk.page.click(() => document.querySelector("[data-position-card='HYPE'] [data-more]"));
  await desk.page.waitFor(() => document.querySelector("[data-more-menu='HYPE']") !== null, { what: "the popover of the card" });
  const folded = await desk.page.evaluate(() => [...document.querySelectorAll("[data-more-menu='HYPE'] button")].map((b) => b.textContent.trim()));
  for (const word of [/^25%/, /^75%/, /^Chase/, /Reverse/i]) assert.ok(folded.some((b) => word.test(b)), `a button for ${word} in the popover: ${folded.join(" | ")}`);
  // the table's header words are in the card as its labels, nothing is lost
  assert.ok(!/NaN|undefined|\[object/.test(card.text));
});

test("the stop form opens under the card, whole, and goes away again", { skip }, async () => {
  await openPositions({ layout: "scalper", width: 1280, height: 720 });
  await desk.press("^Move SL$", "[data-position-card='HYPE']");
  await desk.page.waitFor(() => document.querySelector("[data-position-card='HYPE'] [data-stop-form]") !== null, { what: "the stop form" });
  const form = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-position-card='HYPE'] [data-stop-form]");
    const card = el.closest("[data-position-card]");
    const box = card.parentElement.parentElement;
    const rect = el.getBoundingClientRect();
    const room = card.parentElement.getBoundingClientRect();
    return { text: el.innerText.replace(/\s+/g, " "), inside: rect.left >= room.left - 1 && rect.right <= room.right + 1, sideways: card.parentElement.parentElement.scrollWidth > card.parentElement.parentElement.clientWidth + 1 || box.scrollWidth > box.clientWidth + 1 };
  });
  assert.match(form.text, /Exchange stop for the long/i);
  assert.match(form.text, /Arm stop/i);
  assert.equal(form.inside, true, "the form is inside the panel");
  assert.equal((await looks()).sideways, false);
  await shot("positions-stop-form-scalper-1280x720");
  await desk.press("^Cancel$", "[data-position-card='HYPE'] [data-stop-form]");
  assert.equal(await desk.exists("[data-stop-form]"), false);
});

test("a card's close controls work as the table's: a share asks first, a stop can be removed", { skip }, async () => {
  await openPositions({ layout: "scalper", width: 1280, height: 720 });
  await desk.press("^50%", "[data-position-card='HYPE']");
  // not 1-click: it asks (the confirmation of the close)
  await desk.page.waitFor(() => /close|confirm/i.test(document.body.innerText) && document.querySelector("[data-overlay], [role=dialog], [data-close-confirm]") !== null, { what: "the question", timeout: 4000 }).catch(() => {});
  const asked = await desk.page.evaluate(() => document.querySelector("[data-overlay], [role=dialog]") !== null);
  assert.equal(asked, true, "a close asks first when 1-click is locked");
  await desk.key("Escape");
  await desk.press("^×$", "[data-position-card='HYPE']");
  await desk.run(6);
  assert.match(await desk.text("[data-position-card='HYPE'] [data-card-stop]"), /—/, "the stop is gone");
});

test("the table and the cards follow the room: narrow gives cards, wide gives the table back, and it does not flicker", { skip }, async () => {
  await openPositions({ width: 1920, height: 1080 });
  assert.equal((await looks()).kind, "table");
  // the panel's body is given a width by hand: the room of a narrow panel
  const width = (w) =>
    desk.page.evaluate((value) => {
      const el = document.querySelector("[data-positions-table], [data-positions-cards]").parentElement;
      el.style.width = value;
      el.style.flex = "none";
    }, w);
  await width("520px");
  await desk.frame();
  await desk.frame();
  let now = await looks();
  assert.equal(now.kind, "cards");
  assert.equal(now.sideways, false);
  await shot("positions-forced-520");
  await width("1500px");
  await desk.frame();
  await desk.frame();
  now = await looks();
  assert.equal(now.kind, "table");
  assert.equal(now.sideways, false);
  // back and forth: the same each time, and steady
  for (const w of ["480px", "1500px", "480px"]) {
    await width(w);
    await desk.frame();
    await desk.frame();
    const kinds = [];
    for (let i = 0; i < 4; i += 1) {
      kinds.push((await looks()).kind);
      await desk.frame();
    }
    assert.equal(new Set(kinds).size, 1, `${w}: ${kinds.join(",")} is steady`);
    assert.equal(kinds[0], parseInt(w, 10) < 900 ? "cards" : "table", w);
  }
  assert.deepEqual(desk.page.errors, []);
});

test("a short position and a flat one: the empty note is as it was", { skip }, async () => {
  await openPositions({ layout: "scalper", width: 1280, height: 720, short: true });
  const card = await desk.page.evaluate(() => document.querySelector("[data-position-card='HYPE']")?.innerText.replace(/\s+/g, " "));
  assert.match(card, /^HYPE .*-\d/, "a short is red with a minus");
  await desk.post("/api/positions/close", { coin: "HYPE", fraction: 1, maker: false });
  await desk.run(10);
  await desk.page.waitFor(() => document.querySelector("[data-positions-cards], [data-positions-table]") === null, { what: "the flat note" });
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-bottom-panel]").innerText), /No open positions\s+Net exposure is flat\./);
});

// the book card's position line

const slotOf = () =>
  desk.page.evaluate(() => {
    const slot = document.querySelector("[data-position-slot]");
    const line = slot.querySelector(".num");
    const strip = document.querySelector("[data-one-click-strip]");
    const rect = (el) => el.getBoundingClientRect();
    return {
      mode: slot.dataset.positionLine,
      state: slot.dataset.positionSlot,
      lineHeight: rect(line).height,
      slotHeight: rect(slot).height,
      stripTop: rect(strip).top,
      cut: line.scrollWidth > line.clientWidth + 1,
      text: line.innerText.replace(/\s+/g, " "),
      parts: [...line.children].map((c) => ({ text: c.textContent, left: rect(c).left, right: rect(c).right, top: rect(c).top, bottom: rect(c).bottom, shown: getComputedStyle(c).display !== "none" })),
      box: { left: rect(line).left, right: rect(line).right, top: rect(line).top, bottom: rect(line).bottom },
    };
  });

test("the position's line is one line where it fits, as it was", { skip }, async () => {
  for (const [layout, width, height] of [["classic", 1280, 720], ["classic", 1920, 1080], ["scalper", 1280, 720], ["orderflow", 1280, 720], ["clean", 1920, 1080]]) {
    await openPositions({ layout, width, height, short: true });
    const open = await slotOf();
    assert.equal(open.state, "open");
    assert.equal(open.mode, "one", `${layout} ${width}x${height}: ${open.text} in ${Math.round(open.box.right - open.box.left)} px, its last word ends at ${Math.round(Math.max(...open.parts.filter((p) => p.shown).map((p) => p.right)) - open.box.left)}`);
    assert.equal(open.cut, false, `${layout} ${width}x${height}: ${open.text}`);
    assert.equal(open.lineHeight, 16);
    assert.match(open.text, /^SHORT .* @ .* · SL .* TP /);
  }
});

test("in the narrowest book card the line goes on a second row instead of being cut, and the book does not move when the position closes", { skip }, async () => {
  await openPositions({ layout: "clean", width: 1280, height: 720, short: true, usd: 6000 });
  const open = await slotOf();
  assert.equal(open.mode, "two", "too narrow for one line");
  assert.equal(open.cut, false, `nothing cut: ${open.text}`);
  assert.ok(open.lineHeight >= 32, `${open.lineHeight}px`);
  // every part is inside the line's box, whole
  for (const part of open.parts.filter((x) => x.shown)) {
    assert.ok(part.left >= open.box.left - 1 && part.right <= open.box.right + 1, `${part.text} is inside the line (${part.left}..${part.right} of ${open.box.left}..${open.box.right})`);
    assert.ok(part.top >= open.box.top - 1 && part.bottom <= open.box.bottom + 1, `${part.text} is inside the line vertically`);
  }
  assert.match(open.text, /^SHORT /);
  assert.match(open.text, /TP \d/, "the take-profit is whole");
  assert.ok(!open.text.includes("·"), "the separator is left out where the line wraps");
  await desk.probe("the book card, two rows");
  await shot("dom-line-two-rows-clean-1280x720");
  // the position closes: the line has the same two rows, the one-click strip under it stays where it was
  await desk.post("/api/positions/close", { coin: "HYPE", fraction: 1, maker: false });
  await desk.run(10);
  await desk.page.waitFor(() => document.querySelector("[data-position-slot]")?.dataset.positionSlot === "flat", { what: "the flat card" });
  const flat = await slotOf();
  assert.equal(flat.mode, "two", "flat keeps the two rows");
  assert.equal(flat.slotHeight, open.slotHeight, "the slot is as tall flat as with a position");
  assert.equal(flat.stripTop, open.stripTop, "nothing under the line moved");
  assert.match(flat.text, /^FLAT no position on HYPE$/);
});

test("the same in the classic card when the line does not fit it (a long position, or a card made narrower by hand)", { skip }, async () => {
  await openPositions({ layout: "classic", width: 1280, height: 720, short: true });
  assert.equal((await slotOf()).mode, "one");
  await desk.page.evaluate(() => {
    document.querySelector("[data-position-slot]").style.width = "230px";
  });
  await desk.frame();
  await desk.frame();
  const narrow = await slotOf();
  assert.equal(narrow.mode, "two");
  assert.equal(narrow.cut, false, narrow.text);
  assert.match(narrow.text, /TP [0-9]/);
  // as wide as it asked for again: one line
  await desk.page.evaluate(() => {
    document.querySelector("[data-position-slot]").style.width = "";
  });
  await desk.frame();
  await desk.frame();
  assert.equal((await slotOf()).mode, "one");
});
