// v1.2.3, the design review's DR-08: the box of the task cards beside the chart (the classic page) is fitted to whole cards, and says what it does not show.
// It was one card tall with a second under it that nothing said anything about (a sliver of its top edge, and on a font whose card was 75.4 px a first card cut
// by a pixel: the fit measured the cards in whole pixels). Now: no card is ever shown in part at the top of the box, the box ends under a whole card, and a row
// under it says "+N more tasks" (a click brings the next one up) or, at the end, "Back to the first task".
// Measured in headless Chrome on the simulated core, at 1280x720, 1366x768 and 1600x900, with one, two and four ladders working.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { chooseMode } from "./position-row-lib.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-task-box");
});

after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const SIZES = [
  [1280, 720],
  [1366, 768],
  [1600, 900],
];
const COINS = ["HYPE", "ETH", "SOL", "BTC"];

async function openTasks(size, count) {
  await desk.open({ width: size[0], height: size[1], labs: false });
  await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
  for (let i = 0; i < count; i += 1) await desk.post("/api/ladder/start", { coin: COINS[i], is_buy: i % 2 === 0, orders: 3, start_bps: 20 + i, end_bps: 80 + i, total_usd: 150 + i * 10 });
  await desk.run(30);
  await desk.dismissToasts();
  await desk.settled();
  // the box fits itself a frame after the cards come in: wait for its own mark of it
  await desk.page.waitFor((n) => document.querySelector("[data-task-list]")?.children.length >= n && document.querySelector("[data-task-list]").dataset.taskListFitted !== undefined, { args: [count], what: `${count} task cards, fitted` });
  await desk.run(2);
  await desk.settled();
  await desk.frame();
}

/** the box and its cards as they stand: what part of each card the box shows, whether the row under it is there and what it says */
const look = () =>
  desk.page.evaluate(() => {
    const box = document.querySelector("[data-task-list]");
    const edge = box.getBoundingClientRect();
    const cards = [...box.children].map((el) => {
      const r = el.getBoundingClientRect();
      const shown = Math.max(0, Math.min(r.bottom, edge.bottom) - Math.max(r.top, edge.top));
      return { height: r.height, shown, whole: shown >= r.height - 0.5, none: shown <= 0.5, top: r.top - edge.top };
    });
    const more = document.querySelector("[data-task-more]");
    return { cards, boxHeight: edge.height, scrollTop: box.scrollTop, scrollable: box.scrollHeight > box.clientHeight + 1, more: more ? { kind: more.dataset.taskMore, text: more.textContent.trim().replace(/\s+/g, " ") } : null };
  });

for (const size of SIZES) {
  for (const count of [1, 2, 4]) {
    test(`${size.join("x")} with ${count} task${count === 1 ? "" : "s"}: no card is shown in part, and the cards the box does not show are said in a row under it (DR-08)`, { skip, timeout: 120_000 }, async () => {
      await openTasks(size, count);
      let now = await look();
      assert.equal(now.cards.length, count);
      assert.ok(now.cards[0].whole, `${size.join("x")}: the first card is whole (${JSON.stringify(now.cards[0])})`);
      assert.deepEqual(now.cards.filter((c) => !c.whole && !c.none), [], "no card is shown in part: no sliver of the next one, no cut one");
      const hidden = now.cards.filter((c) => c.none).length;
      if (count === 1 || hidden === 0) {
        assert.equal(now.more, null, "nothing hidden: no row");
        return;
      }
      assert.ok(now.more, "cards are hidden: the row says so");
      assert.equal(now.more.kind, "below");
      assert.equal(now.more.text.replace(/\s*[▾▴]$/, ""), `+${hidden} more task${hidden === 1 ? "" : "s"}`);
      // a click brings the next card up: whole, at the top of the box
      await desk.page.click(() => document.querySelector("[data-task-more]"));
      await desk.frame();
      await desk.settled();
      now = await look();
      assert.ok(now.scrollTop > 0, "the box scrolled");
      const top = now.cards.find((c) => c.whole && Math.abs(c.top) <= 1);
      assert.ok(top, `a whole card rests at the top of the box: ${JSON.stringify(now.cards)}`);
      assert.deepEqual(now.cards.filter((c) => !c.whole && !c.none), [], "and again no card in part");
      // the end: the row sends back to the first
      for (let i = 0; i < count && now.more?.kind === "below"; i += 1) {
        await desk.page.click(() => document.querySelector("[data-task-more]"));
        await desk.frame();
        now = await look();
      }
      assert.ok(now.more === null || now.more.kind === "above", "after the last card the row says back");
      if (now.more) {
        assert.equal(now.more.text.replace(/\s*[▾▴]$/, ""), "Back to the first task");
        await desk.page.click(() => document.querySelector("[data-task-more]"));
        await desk.frame();
        now = await look();
        assert.equal(now.scrollTop, 0, "back at the first task");
      }
      assert.deepEqual(errors(), []);
    });
  }
}

test("the box is as tall as its whole cards in whole pixels: the lower border of the card above the fold is never clipped", { skip, timeout: 120_000 }, async () => {
  await openTasks([1366, 768], 4);
  const facts = await desk.page.evaluate(() => {
    const box = document.querySelector("[data-task-list]");
    const first = box.children[0].getBoundingClientRect();
    const edge = box.getBoundingClientRect();
    return { firstBottom: first.bottom, boxBottom: edge.bottom, max: box.style.maxHeight, fitted: box.dataset.taskListFitted };
  });
  assert.ok(facts.firstBottom <= facts.boxBottom + 0.01, `the first card ends at ${facts.firstBottom}, the box at ${facts.boxBottom}`);
  assert.equal(facts.fitted, "rows", "four cards do not fit in the 1366x768 column: the box is fitted to whole rows");
  assert.match(facts.max, /^\d+px$/, `the box's height is whole pixels: ${facts.max}`);
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- DR-08, the ticket of a workspace panel
// CLEAN, SCALPER and ORDERFLOW have the ticket in a panel of its own: its tasks used to stand at the end of the form's scroller, where the fixed MARGIN / FEES foot could cut a
// card (65 of 75 px hidden at 1600x900 with four ladders). They dock between the form and the foot now, in the box of whole cards the classic page has: a card is wholly on screen
// or behind the "+N more tasks" row, the foot covers none, and the foot and the BUY / SELL button stand where they stood with no task at all.
const TICKET = "[data-order-entry] [data-ticket]";
const WORKSPACES = ["clean", "scalper", "orderflow"];
/** the windows of the ticket tests: the two small laptops, a mid one, and two where nothing needs folding */
const TICKET_SIZES = [...SIZES, [1280, 800], [1440, 900], [1920, 1080]];

async function openTicketTasks(size, workspace, count) {
  await desk.open({ width: size[0], height: size[1], labs: false });
  // a real desk, as a person has it: it has the line "PAPER on MAINNET market data" under the top bar (25 px of the window), which a sandbox page does not
  await desk.asRealDesk();
  await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
  await chooseMode(desk, workspace);
  await desk.page.waitFor((s) => document.querySelector(`${s} [data-ticket-foot]`) !== null, { args: [TICKET], what: "the ticket's foot" });
  // a desk with a position open and a stop on it, as a desk with tasks working is: the foot says more then ("the whole position is at risk" is two lines, not one)
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.run(8);
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 2, tp_pct: 4 });
  await desk.run(4);
  await desk.dismissToasts();
  await desk.settled();
}

/** where the foot, the action button and the form's scroller are */
const frame = () =>
  desk.page.evaluate((s) => {
    const rect = (el) => (el ? ["left", "top", "width", "height"].map((k) => Math.round(el.getBoundingClientRect()[k] * 10) / 10) : null);
    const ticket = document.querySelector(s);
    return { foot: rect(ticket.querySelector("[data-ticket-foot]")), button: rect(document.getElementById("maker-start")), form: rect(ticket.querySelector("[data-ticket-form]")) };
  }, TICKET);

/** the box of the ticket, its cards (what part of each the box shows), the row under it and the foot */
const lookTicket = () =>
  desk.page.evaluate((s) => {
    // the Size field (its label and its input) as the form's own viewport shows it: whole, in part, or not at all
    const sizeField = (ticket) => {
      const form = ticket.querySelector("[data-ticket-form]").getBoundingClientRect();
      const label = [...ticket.querySelectorAll("[data-ticket-form] span.label")].find((el) => el.textContent.trim() === "Size");
      const box = label?.closest("label, div.block")?.getBoundingClientRect();
      if (!box) return null;
      const shown = Math.max(0, Math.min(box.bottom, form.bottom) - Math.max(box.top, form.top));
      return { height: Math.round(box.height), shown: Math.round(shown), whole: shown >= box.height - 0.5, formBottom: Math.round(form.bottom), bottom: Math.round(box.bottom) };
    };
    // the Amount group (the Size field and the rows that belong to it) against the form's viewport, less the fade of its lower edge: every row of it whole, or the group is cut
    const group = (ticket) => {
      const form = ticket.querySelector("[data-ticket-form]");
      const box = ticket.querySelector('[data-ticket-group="size"]')?.getBoundingClientRect();
      if (!box) return null;
      const view = form.getBoundingClientRect();
      const fade = parseFloat(getComputedStyle(form).getPropertyValue("--k-form-fade")) || 0;
      return { bottom: Math.round(box.bottom * 10) / 10, clear: Math.round((view.bottom - fade - box.bottom) * 10) / 10, whole: box.bottom <= view.bottom - fade + 0.5 && box.top >= view.top - 0.5, rows: [...ticket.querySelectorAll('[data-ticket-group="size"] > *')].map((el) => [Math.round(el.getBoundingClientRect().height), el.getBoundingClientRect().bottom <= view.bottom - fade + 0.5]) };
    };
    const ticket = document.querySelector(s);
    const box = ticket.querySelector("[data-task-list]");
    const foot = ticket.querySelector("[data-ticket-foot]").getBoundingClientRect();
    const edge = box.getBoundingClientRect();
    const cards = [...box.children].map((el) => {
      const r = el.getBoundingClientRect();
      const shown = Math.max(0, Math.min(r.bottom, edge.bottom) - Math.max(r.top, edge.top));
      return { height: r.height, shown, whole: shown >= r.height - 0.5, none: shown <= 0.5, top: r.top - edge.top, bottom: r.bottom };
    });
    const more = ticket.querySelector("[data-task-more]");
    const form = ticket.querySelector("[data-ticket-form]");
    return {
      cards,
      boxBottom: edge.bottom,
      footTop: foot.top,
      moreBottom: more ? more.getBoundingClientRect().bottom : null,
      more: more ? { kind: more.dataset.taskMore, text: more.textContent.trim().replace(/\s+/g, " ") } : null,
      scrollTop: box.scrollTop,
      fitted: box.dataset.taskListFitted ?? null,
      formHeight: form.getBoundingClientRect().height,
      inScroller: form.querySelector("[data-task-list]") !== null,
      size: sizeField(ticket),
      group: group(ticket),
      fade: { mask: getComputedStyle(form).maskImage, padding: parseFloat(getComputedStyle(form).paddingBottom) },
    };
  }, TICKET);

for (const workspace of WORKSPACES) {
  for (const size of TICKET_SIZES) {
    for (const count of [1, 2, 4]) {
      test(`${workspace} ${size.join("x")} with ${count} task${count === 1 ? "" : "s"}: the Size field is whole; the ticket's cards are whole, behind a "+N more tasks" row or folded to a "N tasks" row, the foot covers none and stays where it was`, { skip, timeout: 120_000 }, async () => {
        await openTicketTasks(size, workspace, count);
        const empty = await frame();
        for (let i = 0; i < count; i += 1) await desk.post("/api/ladder/start", { coin: COINS[i], is_buy: i % 2 === 0, orders: 3, start_bps: 20 + i, end_bps: 80 + i, total_usd: 150 + i * 10 });
        await desk.run(30);
        await desk.dismissToasts();
        await desk.settled();
        await desk.page.waitFor((s, n) => document.querySelector(`${s} [data-task-list]`)?.children.length >= n && document.querySelector(`${s} [data-task-list]`).dataset.taskListFitted !== undefined, { args: [TICKET, count], what: `${count} task cards in the ticket, fitted` });
        await desk.run(2);
        await desk.settled();
        let now = await lookTicket();
        // the fit is a decision of the room, not of the state it made: within a few px of room the box flipped between folded and standing every frame
        const seen = new Set([now.fitted]);
        for (let i = 0; i < 8; i += 1) {
          await desk.frame();
          seen.add((await lookTicket()).fitted);
        }
        assert.equal(seen.size, 1, `the box keeps one state from frame to frame: ${[...seen]}`);
        now = await lookTicket();
        assert.equal(now.cards.length, count);
        assert.equal(now.inScroller, false, "the tasks are not at the end of the form's scroller, where the foot could cut one");
        // The Size field is the first thing the form is for: it is whole in the form's viewport, never behind the tasks. Where the window cannot hold it, a whole card and the
        // row that says there are more (1366x768: 23 px short), the box stands folded to its row, "2 tasks", and a press on the row opens it (then the form scrolls, as the person asked).
        assert.ok(now.size?.whole, `the Size field is whole in the form's viewport, not behind the cards (${JSON.stringify(now.size)})`);
        // and so is every row that goes with it (its quick sizes, the way the size is given): a row is whole or not shown. 1280x720 had the Notional row half behind the cards.
        assert.ok(now.group?.whole, `the whole Amount group is in the form's viewport, clear of its fade (${JSON.stringify(now.group)})`);
        // the form's lower edge fades (a row the edge cuts reads as scrolled away, not as hidden under a card), over no more than the padding under its last row
        assert.match(now.fade.mask, /linear-gradient/, "the form's lower edge fades");
        assert.ok(now.fade.padding >= 8, `the padding under the last row (${now.fade.padding} px) is as tall as the 8 px fade`);
        const folded = now.fitted === "folded";
        // Folded or not is the room's answer, measured: no window size is named here. Folded: a card with its row would not fit under the Amount group, and opening the box shows it
        // (the group is cut then); not folded: the group, a whole card and the row all stand in the column.
        if (!folded) assert.ok(now.cards[0].whole, `not folded: the first card stands whole under the group (${JSON.stringify(now.cards[0])})`);
        if (folded) {
          assert.deepEqual(now.cards.filter((c) => !c.none), [], "folded: no card is in the box");
          assert.equal(now.more?.kind, "folded");
          assert.equal(now.more.text.replace(/\s*[▾▴]$/, ""), `${count} task${count === 1 ? "" : "s"}`);
          assert.ok(now.formHeight >= 120, `the form keeps its scroller: ${now.formHeight} px`);
          await desk.page.click((s) => document.querySelector(`${s} [data-task-more]`), TICKET);
          await desk.page.waitFor((s) => document.querySelector(`${s} [data-task-list]`)?.dataset.taskListFitted !== "folded", { args: [TICKET], what: "the box opened" });
          await desk.settled();
          now = await lookTicket();
          assert.equal(now.group?.whole, false, `it was folded for want of room, so opening it cuts the group: a fold with room to spare is a card hidden for nothing (${JSON.stringify(now.group)})`);
        }
        assert.ok(now.cards[0].whole, `the first card is whole (${JSON.stringify(now.cards[0])})`);
        assert.deepEqual(now.cards.filter((c) => !c.whole && !c.none), [], "no card is shown in part: no sliver of the next one, no cut one");
        assert.ok(now.boxBottom <= now.footTop + 0.5 && (now.moreBottom ?? 0) <= now.footTop + 0.5, `the box stands above the foot (${now.boxBottom} / ${now.footTop})`);
        assert.ok(now.formHeight >= 120, `the form keeps its scroller: ${now.formHeight} px`);
        // the foot and the action button are where they were with no task at all
        const frameNow = await frame();
        assert.deepEqual(frameNow.foot, empty.foot, "the foot stays where it was");
        assert.deepEqual(frameNow.button, empty.button, "the BUY / SELL button stays where it was");
        const hidden = now.cards.filter((c) => c.none).length;
        if (hidden === 0) {
          assert.equal(now.more, null, "nothing hidden: no row");
        } else {
          assert.ok(now.more, "cards are hidden: the row says so");
          assert.equal(now.more.kind, "below");
          assert.equal(now.more.text.replace(/\s*[▾▴]$/, ""), `+${hidden} more task${hidden === 1 ? "" : "s"}`);
          await desk.page.click((s) => document.querySelector(`${s} [data-task-more]`), TICKET);
          await desk.frame();
          await desk.settled();
          now = await lookTicket();
          assert.ok(now.scrollTop > 0, "the box scrolled");
          assert.ok(now.cards.some((c) => c.whole && Math.abs(c.top) <= 1), "a whole card rests at the top of the box");
          assert.deepEqual(now.cards.filter((c) => !c.whole && !c.none), [], "and again no card in part");
        }
        assert.deepEqual(errors(), []);
      });
    }
  }
}

// ---------------------------------------------------------------- one rule for every height of the order entry's frame
// A saved layout in a window too small for it gives every panel less than it wants (src/workspaceLayout.ts PANEL_MIN: the order entry wants 400 px and is drawn from 240), so the
// order entry's frame can be any height from there up. What the ticket keeps, in order of what gives way first: the cards of the tasks (the box folds to its "N tasks" row), then
// the row (nothing of the tasks is drawn in the ticket: they are in the strip beside the chart and in the bottom panel), then the form, which scrolls. The BUY / SELL button and the foot
// are whole and pressable at every height, the Size field is whole when the form is scrolled to it, and nothing is half drawn. The frame is made the way a person meets it: a column of
// the order entry over the DOM (which wants 420 px) in a window whose height is moved until the ticket has the height asked for.
import { workspacePrefs } from "./chart-lab.mjs";
import { normalise } from "../src/workspaceTree.ts";

const stackJson = (id, ...panels) => ({ type: "stack", id, panels, active: panels[0] });
const splitJson = (id, dir, sizes, ...children) => ({ type: "split", id, dir, sizes, children });
const framed = () =>
  normalise({
    root: splitJson("r", "row", [0.3, 0.7], splitJson("c1", "column", [0.5, 0.5], stackJson("o", "order"), stackJson("d", "dom")), stackJson("a", "chart")),
    panels: Object.fromEntries(["chart", "dom", "order"].map((kind) => [kind, { kind }])),
  });
const FRAMES = [240, 260, 285, 300, 340];

const ticketHeight = () => desk.page.evaluate(() => Math.round(document.querySelector("[data-order-entry] [data-ticket]").getBoundingClientRect().height));

/** moves the window's height until the ticket is as tall as asked (it is linear in the window's height: the column shares what it has between the two panels) */
async function frameOf(target) {
  let height = 720;
  for (let round = 0; round < 4; round += 1) {
    await desk.page.viewport(1280, height);
    await desk.frame();
    await desk.run(2);
    await desk.settled();
    const now = await ticketHeight();
    if (Math.abs(now - target) <= 3) return now;
    // the column gives the ticket about half of each pixel the window gains
    height = Math.max(560, Math.min(1100, Math.round(height + (target - now) / 0.45)));
  }
  return ticketHeight();
}

/** the ticket as a person meets it: its frame, the form's viewport, the Size field after the form is scrolled to it, the button under a click, the foot, the box and its row */
const meetTicket = () =>
  desk.page.evaluate((s) => {
    const ticket = document.querySelector(s);
    const section = ticket.getBoundingClientRect();
    const rect = (el) => (el ? { top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom, height: el.getBoundingClientRect().height } : null);
    const form = ticket.querySelector("[data-ticket-form]");
    const label = [...form.querySelectorAll("span.label")].find((el) => el.textContent.trim() === "Size");
    const field = label?.closest("label, div.block") ?? null;
    // scroll the form to the Size field, the way a person does
    if (field) form.scrollTop = Math.max(0, field.getBoundingClientRect().top - form.getBoundingClientRect().top + form.scrollTop - 4);
    const view = form.getBoundingClientRect();
    const fieldBox = field?.getBoundingClientRect();
    const button = document.getElementById("maker-start");
    const buttonBox = button?.getBoundingClientRect();
    const hit = buttonBox ? document.elementFromPoint(buttonBox.left + buttonBox.width / 2, buttonBox.top + buttonBox.height / 2) : null;
    const foot = ticket.querySelector("[data-ticket-foot]");
    const box = ticket.querySelector("[data-task-list]");
    const more = ticket.querySelector("[data-task-more]");
    const cards = box && getComputedStyle(box).display !== "none" ? [...box.children].map((el) => el.getBoundingClientRect()) : [];
    const edge = box && getComputedStyle(box).display !== "none" ? box.getBoundingClientRect() : null;
    return {
      frame: Math.round(section.height),
      sectionBottom: section.bottom,
      formHeight: Math.round(view.height),
      size: fieldBox ? { whole: fieldBox.top >= view.top - 0.5 && fieldBox.bottom <= view.bottom + 0.5, height: Math.round(fieldBox.height) } : null,
      button: buttonBox ? { whole: buttonBox.top >= section.top && buttonBox.bottom <= section.bottom + 0.5, pressable: Boolean(hit && (hit === button || button.contains(hit))), height: Math.round(buttonBox.height) } : null,
      foot: rect(foot),
      footWhole: foot ? foot.getBoundingClientRect().bottom <= section.bottom + 0.5 : false,
      fitted: box?.dataset.taskListFitted ?? null,
      boxShown: Boolean(edge && edge.height > 0.5),
      row: more ? { top: more.getBoundingClientRect().top, bottom: more.getBoundingClientRect().bottom, height: more.getBoundingClientRect().height, text: more.textContent.trim().replace(/\s+/g, " ") } : null,
      partial: cards.filter((card) => edge && card.height > 0.5 && !(card.top >= edge.bottom - 1 || card.bottom <= edge.top + 1) && (card.top < edge.top - 0.5 || card.bottom > edge.bottom + 0.5)).length,
      boxBottom: edge ? edge.bottom : null,
      formBottom: view.bottom,
    };
  }, TICKET);

const order = { gone: 0, folded: 1, rows: 2, all: 2 };
for (const count of [0, 1, 4]) {
  test(`order entry frames of ${FRAMES.join(", ")} px with ${count} task${count === 1 ? "" : "s"}: the button is whole and pressable, the Size field is whole when the form is scrolled to it, the tasks give way before the form (folded, then not drawn) and nothing is half drawn`, { skip, timeout: 300_000 }, async () => {
    await desk.open({ width: 1280, height: 720, labs: false, workspace: true, prefs: workspacePrefs(framed(), null) });
    await desk.asRealDesk();
    await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
    await desk.page.waitFor((s) => document.querySelector(`${s} [data-ticket-foot]`) !== null, { args: [TICKET], what: "the ticket" });
    for (let i = 0; i < count; i += 1) await desk.post("/api/ladder/start", { coin: COINS[i], is_buy: i % 2 === 0, orders: 3, start_bps: 20 + i, end_bps: 80 + i, total_usd: 150 + i * 10 });
    if (count > 0) {
      await desk.run(30);
      await desk.dismissToasts();
      await desk.page.waitFor((s, n) => document.querySelector(`${s} [data-task-list]`)?.children.length >= n && document.querySelector(`${s} [data-task-list]`).dataset.taskListFitted !== undefined, { args: [TICKET, count], what: "the tasks" });
    }
    const seen = [];
    for (const target of FRAMES) {
      const made = await frameOf(target);
      assert.ok(Math.abs(made - target) <= 6, `the frame asked for ${target}: made ${made}`);
      await desk.run(2);
      await desk.settled();
      const at = await meetTicket();
      const where = `frame ${at.frame} (asked ${target}), ${count} tasks, fitted ${at.fitted}`;
      assert.ok(at.button?.whole && at.button.pressable, `the BUY / SELL button is whole and pressable: ${JSON.stringify(at.button)} (${where})`);
      assert.ok(at.footWhole, `the foot is whole (${where})`);
      assert.ok(at.size?.whole, `the Size field is whole once the form is scrolled to it: form ${at.formHeight} px, field ${JSON.stringify(at.size)} (${where})`);
      assert.equal(at.partial, 0, `no card is half drawn (${where})`);
      if (count > 0) {
        assert.ok(["gone", "folded", "rows", "all"].includes(at.fitted), where);
        if (at.fitted === "gone") {
          assert.equal(at.boxShown, false, `the tasks are not drawn: no box (${where})`);
          assert.equal(at.row, null, `and no row (${where})`);
        } else {
          // what is drawn stands above the foot, whole, and leaves the form the room that shows its Size field
          assert.ok(at.formHeight >= at.size.height + 8, `the form keeps room for the Size field beside the tasks: ${at.formHeight} px (${where})`);
          if (at.row) assert.ok(at.row.top >= at.formBottom - 0.5 && at.row.bottom <= at.foot.top + 0.5 && at.row.height >= 23.5, `the row is whole and above the foot: ${JSON.stringify(at.row)} (${where})`);
          if (at.boxShown) assert.ok(at.boxBottom <= at.foot.top + 0.5, `the box is above the foot (${where})`);
        }
        seen.push(order[at.fitted]);
      }
      console.log(`# frame ${at.frame}, ${count} tasks: ${at.fitted ?? "no tasks"}, form ${at.formHeight} px, foot ${at.foot && Math.round(at.foot.height)} px, button ${at.button?.height} px`);
    }
    // as the frame grows the tasks come back in order: not drawn, then the row, then the cards
    if (count > 0) assert.deepEqual(seen, [...seen].sort((x, y) => x - y), `the tasks come back in order as the frame grows: ${seen}`);
    assert.deepEqual(errors(), []);
  });
}
