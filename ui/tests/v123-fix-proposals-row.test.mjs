// v1.2.3, the PROPOSALS tab at every width the desk can give it. On the real desk at 1600x900 (Clean, a panel of 818 px) a waiting proposal's
// row was wider than its panel: CONFIRM and its key were whole, REJECT was cut by the panel's edge ("REJ") behind a sideways scroll. A button that
// decides must never be cut, so the tab gives way in an order (src/fitRoom.ts, index.css `[data-fit]`): the reason narrows, then the key chips
// are not drawn (the keys stay in the tooltips and aria-keyshortcuts), then the row is a card with the two buttons whole; the decided table the
// same, down to a card each. Every number here is measured by the real layout engine, on the simulated core:
//
//   - the three built-in workspaces at 1280x720, 1366x768, 1600x900 and 1920x1080 (the PROPOSALS tab of their positions panel), the panel dragged
//     to its narrowest by the divider, and a panel at the least a positions panel is given (300 px)
//   - a waiting proposal with a long reason (three lines and "More") and with a one-line reason: both buttons' boxes lie inside the panel, nothing lies
//     on them (elementFromPoint at their centres), neither is cut by its own box, the panel does not scroll sideways, and a real click on Reject rejects
//   - the header line (WAITING / Last hour / AGENT SCORECARD / the two selects) and the decided rows: nothing past the panel, no two controls overlap
//   - the double confirm (the first press arms the button: its words are longer)
//   - the Agent Scorecard dialog's table at each window size
//
// It fails on the code before the fix at 1600x900 (REJECT cut off) and at every smaller one. The desk draws in its own Inter and
// JetBrains Mono (src/fonts.css), the same on every machine. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { captureWorkspace, presetWorkspace, viewportClass } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-fix-proposals-row");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1366, 768],
  [1600, 900],
  [1920, 1080],
];
const PRESETS = ["clean", "scalper", "orderflow"];
const LONG = "The bid side of the book is stacking up and funding is flat: a small passive buy joins the bid, and the spread is wide enough to make the passive entry cheaper than crossing it right now.";
const SHORT = "A small passive buy.";
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** The workspace with its positions panel on the PROPOSALS tab, and that panel the shown one of its stack. */
function showProposals(ws) {
  const walk = (node) => {
    if (node.type === "stack") {
      if (node.panels.includes("positions")) node.active = "positions";
    } else node.children.forEach(walk);
  };
  walk(ws.root);
  ws.panels.positions = { ...ws.panels.positions, tab: "proposals" };
  return ws;
}
const prefsOf = (ws) => ({ "kerf.hotkeys": "on", "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(showProposals(ws)), name: null } } }) });
const preset = (id, height) => prefsOf(presetWorkspace(id, viewportClass(height)));
/** the chart and the positions panel side by side, the positions panel's share of the window as given (the layout keeps the least a positions panel has) */
const narrow = (share) =>
  prefsOf({
    root: { type: "split", id: "s1", dir: "row", sizes: [1 - share, share], children: [{ type: "stack", id: "a", panels: ["chart"], active: "chart" }, { type: "stack", id: "b", panels: ["positions"], active: "positions" }] },
    panels: { chart: { kind: "chart" }, positions: { kind: "positions", tab: "proposals" } },
  });

const propose = (spec) => desk.page.evaluate((s) => window.__KERF_SANDBOX__.propose(s), spec);

/** Two decided (one started, one rejected) and two waiting: a long reason and a short one. Returns the waiting ones' ids. */
async function fill() {
  const done = await propose({ coin: "BTC", side: "buy", size_usd: 30, reason: "started", client: "cursor" });
  await desk.run(1);
  const refused = await propose({ coin: "ETH", side: "sell", size_usd: 40, reason: "refused", client: "mcp-strategy-runner-with-a-long-name" });
  await desk.run(1);
  await desk.post(`/api/proposals/${done.id}/confirm`, {});
  await desk.post(`/api/proposals/${refused.id}/reject`, {});
  const long = await propose({ coin: "HYPE", side: "buy", size_usd: 40, reason: LONG, client: "research-agent", ttl_seconds: 300 });
  await desk.run(1);
  const short = await propose({ coin: "SOL", side: "buy", size_usd: 25, reason: SHORT, client: "research-agent", ttl_seconds: 300 });
  await desk.run(2);
  return { long: long.id, short: short.id };
}

async function openWith(prefs, size, scene) {
  await desk.open({ width: size[0], height: size[1], prefs, workspace: true });
  await desk.asRealDesk();
  await desk.run(2);
  const ids = await fill();
  await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
  await desk.page.waitFor(() => document.querySelectorAll("[data-proposal-row]").length === 2 && document.querySelectorAll("[data-proposal-history]").length === 2, { what: `${scene}: two waiting and two decided rows in the tab` });
  await desk.settled();
  return ids;
}

/** Everything the tab must hold at this width, measured in the page. Returns the defects, one line each, and what level the tables gave way to. */
function measureTab(armed) {
  const tab = document.querySelector("[data-proposals-tab]");
  const body = tab.closest("[data-bottom-body]");
  const room = body.getBoundingClientRect();
  const EPS = 0.75;
  const defects = [];
  const inside = (r) => r.left >= room.left - EPS && r.right <= room.right + EPS;
  const named = (el) => `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 28)}"`;
  const level = (selector) => tab.querySelector(selector)?.getAttribute("data-fit") ?? "0";

  if (body.scrollWidth > body.clientWidth + 1) defects.push(`the panel scrolls sideways (${body.scrollWidth} in ${body.clientWidth})`);

  // the waiting rows: both buttons whole, inside the panel, with nothing on them
  for (const row of tab.querySelectorAll("[data-proposal-row]")) {
    row.scrollIntoView({ block: "center" });
    for (const selector of ["[data-proposal-confirm]", "[data-proposal-reject]"]) {
      const button = row.querySelector(selector);
      if (!button) {
        defects.push(`${row.dataset.proposalRow}: no ${selector}`);
        continue;
      }
      const r = button.getBoundingClientRect();
      const where = `${row.dataset.proposalRow} ${selector.slice(15, -1)}`;
      if (!inside(r)) defects.push(`${where}: box ${Math.round(r.left - room.left)}..${Math.round(r.right - room.left)} is not inside the panel (0..${Math.round(room.width)})`);
      if (r.top < room.top - EPS || r.bottom > room.bottom + EPS) defects.push(`${where}: box is not inside the panel vertically after scrolling to it`);
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!hit || !(hit === button || button.contains(hit))) defects.push(`${where}: something lies on its centre (${hit ? named(hit) : "nothing"})`);
      if (button.scrollWidth > button.clientWidth + 1) defects.push(`${where}: its own words are cut (${button.scrollWidth} in ${button.clientWidth})`);
      // one line: the word and its key cap side by side, or the word alone (the armed Confirm has a longer sentence, which may wrap)
      if (!(armed && selector === "[data-proposal-confirm]") && r.height > 38) defects.push(`${where}: its words wrap onto a second line (${Math.round(r.height)} px tall)`);
      if (!button.title) defects.push(`${where}: no tooltip`);
    }
    const confirm = row.querySelector("[data-proposal-confirm]")?.getBoundingClientRect();
    const reject = row.querySelector("[data-proposal-reject]")?.getBoundingClientRect();
    if (confirm && reject && confirm.left < reject.right - EPS && confirm.right > reject.left + EPS && confirm.top < reject.bottom - EPS && confirm.bottom > reject.top + EPS) defects.push(`${row.dataset.proposalRow}: Confirm and Reject overlap`);
    // a reason cut by its lines can be read whole: in its tooltip, or by More
    const reason = row.querySelector("[data-proposal-reason]");
    const clip = reason?.querySelector("span");
    if (reason && clip && clip.scrollHeight > clip.clientHeight + 1 && !reason.title && !reason.querySelector("[data-proposal-more]")) defects.push(`${row.dataset.proposalRow}: the reason is cut with no tooltip and no More`);
  }

  // the header line: every piece inside the panel, no two controls on each other
  const summary = tab.querySelector("[data-proposals-summary]");
  const pieces = [...summary.querySelectorAll("button, select, span.label, [data-proposals-waiting]")];
  for (const piece of pieces) if (!inside(piece.getBoundingClientRect())) defects.push(`header: ${named(piece)} is not inside the panel`);
  const controls = pieces.filter((el) => el.matches("button, select"));
  for (let i = 0; i < controls.length; i += 1) {
    for (let j = i + 1; j < controls.length; j += 1) {
      const a = controls[i].getBoundingClientRect();
      const b = controls[j].getBoundingClientRect();
      if (a.left < b.right - EPS && a.right > b.left + EPS && a.top < b.bottom - EPS && a.bottom > b.top + EPS) defects.push(`header: ${named(controls[i])} and ${named(controls[j])} overlap`);
    }
  }
  for (const button of summary.querySelectorAll("button")) if (button.scrollWidth > button.clientWidth + 1) defects.push(`header: ${named(button)} has its words cut`);

  // the decided rows (a table row or a card): inside the panel, the outcome chip whole, a long cell cut only with its tooltip
  for (const row of tab.querySelectorAll("[data-proposal-history]")) {
    if (!inside(row.getBoundingClientRect())) defects.push(`decided ${row.dataset.proposalHistory}: row is not inside the panel`);
    for (const chip of row.querySelectorAll(".chip")) if (chip.scrollWidth > chip.clientWidth + 1) defects.push(`decided ${row.dataset.proposalHistory}: outcome chip is cut`);
    for (const cell of row.querySelectorAll("td")) {
      if (cell.scrollWidth > cell.clientWidth + 1 && !cell.title && !cell.querySelector("[title]")) defects.push(`decided ${row.dataset.proposalHistory}: a cell is cut with no tooltip (${(cell.textContent ?? "").slice(0, 20)})`);
      if (!inside(cell.getBoundingClientRect())) defects.push(`decided ${row.dataset.proposalHistory}: a cell lies past the panel`);
    }
    for (const button of row.querySelectorAll("button")) if (!inside(button.getBoundingClientRect())) defects.push(`decided ${row.dataset.proposalHistory}: ${named(button)} is not inside the panel`);
  }
  for (const table of tab.querySelectorAll("table")) {
    const r = table.getBoundingClientRect();
    if (!inside(r)) defects.push(`a table is wider than the panel (${Math.round(r.width)} in ${Math.round(room.width)})`);
  }
  return { defects, panel: Math.round(room.width), pending: level("[data-proposals-pending]"), decided: level("[data-proposals-history]") };
}

/** One look at the tab as it stands, then a real click on Reject of each waiting row: each is rejected by the click. */
async function holdsAndRejects(scene, ids) {
  await desk.settled();
  const seen = await desk.page.evaluate(measureTab, false);
  assert.deepEqual(seen.defects, [], `${scene} (panel ${seen.panel} px, waiting table level ${seen.pending}, decided level ${seen.decided}): ${seen.defects.join("; ")}`);
  assert.deepEqual(errors(), [], `${scene}: no console error`);
  for (const [name, id] of Object.entries(ids)) {
    await desk.page.evaluate((want) => document.querySelector(`[data-proposal-row="${want}"]`).scrollIntoView({ block: "center" }), id);
    await desk.frame();
    // a row that has moved up takes no press for 0.7 s: the one aimed at the row before it is not for this one
    await desk.page.waitFor((want) => document.querySelector(`[data-proposal-row="${want}"] [data-proposal-reject]:not([data-fresh])`) !== null, { args: [id], what: `${scene}: the ${name}-reason row takes a press` });
    await desk.page.click((want) => document.querySelector(`[data-proposal-row="${want}"] [data-proposal-reject]`), id);
    await desk.page.waitFor((want) => document.querySelector(`[data-proposal-row="${want}"]`) === null, { args: [id], what: `${scene}: the ${name}-reason proposal leaves the waiting rows after Reject` });
    const sent = (await desk.requests(`/api/proposals/${id}/reject`)).length;
    assert.equal(sent, 1, `${scene}: one click on Reject of the ${name}-reason proposal sent one reject`);
  }
  assert.deepEqual(errors(), [], `${scene}: no console error after the clicks`);
  return seen;
}

for (const size of SIZES) {
  for (const id of PRESETS) {
    const scene = `${id} ${size[0]}x${size[1]}`;
    test(`${scene}: the waiting proposals' Confirm and Reject are whole, inside the panel and clickable, the header line and the decided rows hold`, { skip }, async () => {
      const ids = await openWith(preset(id, size[1]), size, scene);
      await holdsAndRejects(scene, ids);
    });
  }
}

test("a panel dragged to its narrowest by the divider: the same holds (the waiting table is cards, nothing scrolls sideways)", { skip }, async () => {
  const size = [1600, 900];
  const scene = "clean 1600x900, panel dragged to its narrowest";
  const ids = await openWith(preset("clean", size[1]), size, scene);
  const before = await desk.page.evaluate(() => document.querySelector("[data-proposals-tab]").closest("[data-bottom-body]").getBoundingClientRect().width);
  // the divider between the chart column and the order entry moves left until the columns stop: the order entry takes the room, the chart column keeps its least
  const bar = await desk.page.evaluate(() => {
    const dividers = [...document.querySelectorAll('[data-ws-divider][data-dir="row"]')];
    const d = dividers[dividers.length - 1];
    const r = d.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await desk.page.drag(bar.x, bar.y, 5, bar.y, 16);
  await desk.settled();
  await desk.page.waitFor((was) => document.querySelector("[data-proposals-tab]").closest("[data-bottom-body]").getBoundingClientRect().width < was - 100, { args: [before], what: "the panel to be narrower after the drag" });
  await desk.settled();
  const now = await desk.page.evaluate(() => document.querySelector("[data-proposals-tab]").closest("[data-bottom-body]").getBoundingClientRect().width);
  assert.ok(now < before - 100, `the drag narrowed the panel: ${Math.round(before)} -> ${Math.round(now)} px`);
  const seen = await holdsAndRejects(scene, ids);
  assert.equal(seen.pending, "3", `at ${seen.panel} px the waiting rows are cards`);
});

for (const [label, size] of [["300 px, the least a positions panel is given", [1280, 720]], ["300 px in a tall window", [1920, 1080]]]) {
  test(`a positions panel at ${label}: both buttons whole, no sideways scroll, a click on Reject rejects`, { skip }, async () => {
    const scene = `narrow panel ${size[0]}x${size[1]}`;
    const ids = await openWith(narrow(0.05), size, scene);
    const seen = await holdsAndRejects(scene, ids);
    assert.ok(seen.panel <= 340, `the panel is at its least: ${seen.panel} px`);
    assert.equal(seen.pending, "3", "the waiting rows are cards");
    assert.equal(seen.decided, "2", "the decided rows are cards");
  });
}

test("the giving way has an order: the reason and the cell padding, then the key chips, then cards (the keys stay in the tooltips and aria)", { skip }, async () => {
  const size = [1920, 1080];
  const ids = await openWith(narrow(0.5), size, "order");
  // the panel is the right half of the window: wide enough for the whole table; the panel narrows step by step as the window does
  const read = () =>
    desk.page.evaluate(() => {
      const tab = document.querySelector("[data-proposals-tab]");
      const confirm = tab.querySelector("[data-proposal-confirm]");
      const reject = tab.querySelector("[data-proposal-reject]");
      return {
        panel: Math.round(tab.closest("[data-bottom-body]").getBoundingClientRect().width),
        level: tab.querySelector("[data-proposals-pending]").getAttribute("data-fit") ?? "0",
        table: tab.querySelector("[data-proposals-pending-table]") !== null,
        chips: [...tab.querySelectorAll("[data-proposal-confirm] [data-proposal-key], [data-proposal-reject] [data-proposal-key]")].filter((k) => k.getBoundingClientRect().width > 0).length,
        keys: [confirm.getAttribute("aria-keyshortcuts"), reject.getAttribute("aria-keyshortcuts"), /Ctrl\+Alt\+O/.test(confirm.title), /Ctrl\+Alt\+I/.test(reject.title)],
      };
    });
  const seen = [];
  for (const width of [2400, 1920, 1500, 1360, 1280, 1100, 900, 760, 640]) {
    await desk.page.viewport(width, 1080);
    await desk.frame();
    await desk.settled();
    seen.push(await read());
  }
  // the levels never go back up as the panel narrows, the chips are there exactly while the table is at its first two levels, and every state has the keys in tooltips and aria
  const levels = seen.map((s) => Number(s.level));
  assert.deepEqual([...levels].sort((a, b) => a - b), levels, `the level only grows as the window narrows: ${JSON.stringify(seen)}`);
  assert.ok(levels.includes(0) && levels.includes(3), `from the whole table to cards: ${JSON.stringify(seen)}`);
  for (const s of seen) {
    assert.equal(s.table, s.level !== "3", `the table is there but at the cards level: ${JSON.stringify(s)}`);
    if (s.level === "2") assert.equal(s.chips, 0, `at level 2 the chips are not drawn: ${JSON.stringify(s)}`);
    if (s.level === "0" || s.level === "1") assert.equal(s.chips, 2 * 2, `at levels 0 and 1 both buttons of both rows keep their chips: ${JSON.stringify(s)}`);
    assert.deepEqual(s.keys, ["Control+Alt+O", "Control+Alt+I", true, true], `the keys are in aria-keyshortcuts and the tooltips at every level: ${JSON.stringify(s)}`);
  }
  await holdsAndRejects("order, narrowest window", ids);
});

test("the double confirm: the first press arms Confirm, its words are longer, and both buttons stay whole at the narrowest widths and at 1600x900", { skip }, async () => {
  for (const [scene, prefs, size] of [
    ["armed, narrow panel", narrow(0.05), [1280, 720]],
    ["armed, clean 1600x900", preset("clean", 900), [1600, 900]],
  ]) {
    await desk.open({ width: size[0], height: size[1], prefs, workspace: true });
    await desk.asRealDesk();
    await desk.run(2);
    const big = await propose({ coin: "HYPE", side: "buy", size_usd: 60, reason: LONG, client: "research-agent", ttl_seconds: 300 });
    await desk.run(2);
    await desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
    await desk.page.waitFor((want) => document.querySelector(`[data-proposal-row="${want}"]`) !== null, { args: [big.id], what: `${scene}: the waiting row` });
    await desk.page.evaluate((want) => document.querySelector(`[data-proposal-row="${want}"]`).scrollIntoView({ block: "center" }), big.id);
    await desk.frame();
    await desk.page.waitFor((want) => document.querySelector(`[data-proposal-row="${want}"] [data-proposal-reject]:not([data-fresh])`) !== null, { args: [big.id], what: `${scene}: the row takes a press` });
    await desk.page.click((want) => document.querySelector(`[data-proposal-row="${want}"] [data-proposal-confirm]`), big.id);
    await desk.page.waitFor((want) => document.querySelector(`[data-proposal-row="${want}"] [data-proposal-confirm]`)?.getAttribute("data-armed") === "1", { args: [big.id], what: `${scene}: Confirm armed` });
    await desk.settled();
    const seen = await desk.page.evaluate(measureTab, true);
    assert.deepEqual(seen.defects, [], `${scene} (panel ${seen.panel} px, level ${seen.pending}): ${seen.defects.join("; ")}`);
    assert.deepEqual(errors(), [], `${scene}: no console error`);
  }
});

/** The Agent Scorecard dialog as it stands: inside the window, its table inside it, every head and cell whole (or with its tooltip), the sort buttons apart. */
function measureScorecard() {
  const dialog = document.querySelector('[role="dialog"][aria-label="Execution scorecard"]');
  const box = dialog.getBoundingClientRect();
  const table = dialog.querySelector("[data-agents-table]");
  const defects = [];
  if (box.left < 0 || box.right > innerWidth || box.top < 0 || box.bottom > innerHeight) defects.push(`the dialog is not inside the window: ${Math.round(box.left)}..${Math.round(box.right)} of ${innerWidth}`);
  if (table.getBoundingClientRect().right > box.right + 1) defects.push("the table is wider than the dialog");
  const scroller = table.parentElement;
  if (scroller.scrollWidth > scroller.clientWidth + 1) defects.push(`the table's box scrolls sideways (${scroller.scrollWidth} in ${scroller.clientWidth})`);
  for (const th of table.querySelectorAll("th")) {
    if (th.scrollWidth > th.clientWidth + 1) defects.push(`a column head is cut: ${th.textContent.trim()}`);
    const r = th.getBoundingClientRect();
    if (r.left < box.left - 1 || r.right > box.right + 1) defects.push(`a column head lies outside the dialog: ${th.textContent.trim()}`);
  }
  const buttons = [...table.querySelectorAll("th button")].map((b) => b.getBoundingClientRect());
  for (let i = 0; i < buttons.length; i += 1) for (let j = i + 1; j < buttons.length; j += 1) if (buttons[i].left < buttons[j].right - 0.5 && buttons[i].right > buttons[j].left + 0.5) defects.push("two sort buttons overlap");
  for (const cell of table.querySelectorAll("tbody td")) if (cell.scrollWidth > cell.clientWidth + 1 && !cell.title && !cell.closest("tr")?.title) defects.push(`a cell is cut with no tooltip: ${cell.textContent.trim().slice(0, 20)}`);
  return { defects, width: Math.round(box.width) };
}

for (const size of SIZES) {
  test(`${size[0]}x${size[1]}: the Agent Scorecard dialog's table is whole, inside the window, its sort buttons do not overlap`, { skip }, async () => {
    const scene = `scorecard ${size[0]}x${size[1]}`;
    const ids = await openWith(preset("clean", size[1]), size, scene);
    // the notice of a waiting proposal is the page's own layer and lies over the dialog's left side at the small sizes (reported apart): the waiting ones are decided first
    for (const id of Object.values(ids)) await desk.post(`/api/proposals/${id}/reject`, {});
    await desk.page.waitFor(() => document.querySelector("[data-proposal-row]") === null && document.querySelector("[data-proposal-card]") === null, { what: `${scene}: no waiting proposal, no waiting notice` });
    await desk.page.evaluate(() => document.querySelector("[data-proposals-scorecard]").scrollIntoView({ block: "center" }));
    await desk.page.click(() => document.querySelector("[data-proposals-scorecard]"));
    await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Execution scorecard"] [data-agents-table]') !== null, { what: `${scene}: the agents table` });
    await desk.settled();
    // each column sorted in turn: the arrow of the sorted one is part of its head
    for (const key of ["name", "proposed", "pnl", "volume"]) {
      await desk.page.click((k) => document.querySelector(`[data-agents-sort="${k}"]`), key);
      await desk.settled();
      const seen = await desk.page.evaluate(measureScorecard);
      assert.deepEqual(seen.defects, [], `${scene}, sorted by ${key} (dialog ${seen.width} px): ${seen.defects.join("; ")}`);
    }
    assert.deepEqual(errors(), [], `${scene}: no console error`);
  });
}
