// v1.2.3, the design review's small defects (DR-03, 04, 05, 06, 09, 11, 12, 16, 19, 20, 21, 25), each measured in the page on the simulated core:
//   DR-03  the execution log's TIME cell shows "16:43:02.761" whole (it was cut to "16:43:02.7..." in the fonts the desk names first), in the classic
//          page and in a workspace panel; the column is as wide as twelve characters of the numbers font, not 94 px
//   DR-04  the Book header's market name is never the box that is cut: the leverage goes to a second row first
//   DR-05  the ACTIONS column head stands over the left edge of the controls under it (the row itself: v123-position-row.test.mjs)
//   DR-06  one height for the controls of the header (32 px), in the state with no account and with one
//   DR-09  CONFIRM and REJECT carry their key caps both or neither
//   DR-11  the two threshold fields of the tape are wide enough for their placeholder; a row of one fill says x1; the X-Ray footer is in a trader's words
//   DR-12  the ticket's BUY / SELL says "Sending…" while the order is on its way, keeps its size, and does not look disabled
//   DR-16  a slippage in your favour is "better by 0.7 bps (...)", not a green minus; the three paragraphs under the Agent Scorecard stand behind one line
//   DR-19  the Market Pulse trace is the quiet grey, the last value the bright one
//   DR-20  behind a dialog's veil the kill switches are two holes of their own size: no flat slab round the pair and between them
//   DR-21  FILL is not red in the log (the side colours the word BUY / SELL of the line)
//   DR-25  the empty state of the Execution Scorecard is a quiet line, not the biggest text of the card
// The desk draws in its own Inter and JetBrains Mono (src/fonts.css), the same on every machine. Needs Chrome, Chromium or Edge; every test fails on any pageerror / console.error.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { costCell } from "../src/agentScorecard.ts";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

// ---------------------------------------------------------------- no browser: the words of a slippage

test("a slippage is said in words: better by, worse by, nothing; the tone is still the colour of what it cost (DR-16)", () => {
  const cell = (bps, usd) => costCell({ bps, usd }, "none", "hint");
  assert.equal(cell(-0.7, -0.02).text, "better by 0.7 bps ($0.02)");
  assert.equal(cell(1.24, 0.05).text, "worse by 1.2 bps ($0.05)");
  assert.equal(cell(0.01, 0).text, "0.0 bps ($0.00)", "a figure that rounds to nothing has no word");
  assert.equal(cell(-0.7, -0.02).tone, "text-bid", "a better price is the buy colour");
  assert.equal(cell(1.24, 0.05).tone, "text-ask", "a worse one the sell colour");
  assert.doesNotMatch(cell(-0.7, -0.02).text, /[-+]/, "no sign in it");
  assert.equal(costCell({ bps: null, usd: null }, "No fill yet", "hint").missing, true);
});

// ---------------------------------------------------------------- the desk

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-design-rows");
});

after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const gotIt = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const workspacePrefs = (id, extra = {}) => ({ ...extra, "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });
/** a long, a short and a working ladder: the tables have rows and the log has fills of both sides */
async function trade() {
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 400 });
  await desk.run(8);
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 2, tp_pct: 4 });
  await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, orders: 3, start_bps: 20, end_bps: 80, total_usd: 150 });
  await desk.run(16);
  await desk.dismissToasts();
}
async function openClassic(size, extra = {}) {
  // the desk of a clean profile (Labs off): the classic page opens on Smart Maker & Ladder, with the ticket, the Book and the Pulse
  await desk.open({ width: size[0], height: size[1], labs: false, ...extra });
  await gotIt();
}
async function openWorkspace(size, id = "clean", extra = {}) {
  await desk.open({ width: size[0], height: size[1], labs: false, workspace: true, prefs: workspacePrefs(id, extra) });
  await gotIt();
}
const SIZES = [
  [1366, 768],
  [1600, 900],
  [1920, 1080],
];
const at = (size) => size.join("x");
const logTab = () => desk.bottomTab("^Execution log");

// ---------------------------------------------------------------- DR-03

/** the TIME cells of the log on screen: whole, with their milliseconds */
const timeCells = () =>
  desk.page.evaluate(() => {
    const rows = [...document.querySelectorAll("[data-exec-log] tbody tr[data-log-row]")];
    const cells = rows.map((tr) => tr.querySelector("td"));
    const col = document.querySelector("[data-exec-log] colgroup col");
    const cs = getComputedStyle(cells[0] ?? document.body);
    return {
      n: cells.length,
      cut: cells.filter((td) => td.scrollWidth > td.clientWidth + 0.5).map((td) => td.textContent),
      bad: cells.filter((td) => !/^\d{2}:\d{2}:\d{2}\.\d{3}$/.test(td.textContent.trim())).map((td) => td.textContent),
      font: cs.fontFamily,
      width: cells[0]?.getBoundingClientRect().width ?? 0,
      colWidth: col?.style.width ?? "",
    };
  });

for (const size of SIZES) {
  test(`${at(size)}: the log's TIME shows its milliseconds whole, in the classic page and in a workspace's positions panel, and the column is sized in characters (DR-03)`, { skip }, async () => {
    await openClassic(size);
    await trade();
    await logTab();
    await desk.page.waitFor(() => document.querySelectorAll("[data-exec-log] tbody tr[data-log-row]").length >= 3, { what: "log rows" });
    await desk.settled();
    const classic = await timeCells();
    assert.ok(classic.n >= 3, `the classic page's log has rows (${classic.n})`);
    assert.deepEqual(classic.cut, [], `${at(size)} classic: TIME cut (cell ${classic.width.toFixed(1)} px, ${classic.font})`);
    assert.deepEqual(classic.bad, [], "every TIME is hh:mm:ss.mmm");
    assert.match(classic.colWidth, /\dch/, "the column's width is a number of characters of the numbers font");
    await openWorkspace(size, "clean");
    await trade();
    await logTab();
    await desk.page.waitFor(() => document.querySelectorAll("[data-exec-log] tbody tr[data-log-row]").length >= 3, { what: "log rows in the workspace" });
    await desk.settled();
    const panel = await timeCells();
    assert.deepEqual(panel.cut, [], `${at(size)} Clean's positions panel: TIME cut (cell ${panel.width.toFixed(1)} px)`);
    assert.deepEqual(panel.bad, []);
    assert.deepEqual(errors(), [], "no console error");
  });
}

// (the log has no pop-out window of its own and a pop-out of the positions panel has no log tab: the one component serves the classic page and the workspace panels)

// ---------------------------------------------------------------- DR-04

for (const size of [[1600, 900], [1920, 1080]]) {
  test(`${at(size)}: the Book header's market name is whole, and the header does not scroll sideways (DR-04)`, { skip }, async () => {
    await openClassic(size);
    await desk.run(4);
    const head = await desk.page.evaluate(() => {
      const views = document.querySelector("[data-dom-views]");
      const header = views?.closest(".panel-hd");
      if (!header) return null;
      const name = header.querySelector("[data-market-text]");
      const head = name?.firstElementChild;
      const lev = header.querySelector("[data-leverage-button], [data-leverage-readout]");
      return {
        name: name?.textContent ?? "",
        cut: head ? head.scrollWidth > head.clientWidth + 0.5 : null,
        nameWidth: head?.clientWidth ?? 0,
        sideways: header.scrollWidth > header.clientWidth + 1,
        leverageBelow: lev ? lev.getBoundingClientRect().top >= name.getBoundingClientRect().bottom - 1 : null,
        height: header.getBoundingClientRect().height,
      };
    });
    assert.ok(head, "the Book header is on the page");
    assert.equal(head.cut, false, `${at(size)}: the market name "${head.name}" is cut (${head.nameWidth} px wide)`);
    assert.equal(head.sideways, false, "the header does not scroll sideways");
    assert.ok(head.nameWidth >= 20, "the name has its width");
    assert.deepEqual(errors(), []);
  });
}

// ---------------------------------------------------------------- DR-05

test("the ACTIONS column head stands over the left edge of the controls under it (DR-05)", { skip }, async () => {
  let measured = 0;
  for (const size of [[1920, 1080], [2560, 1440]]) {
    // the classic page's bottom panel is wide enough for the table (a workspace's narrower panel draws a card per position)
    await openClassic(size);
    await trade();
    await desk.bottomTab("^Positions");
    await desk.page.waitFor(() => document.querySelector("[data-positions-table], [data-positions-cards]") !== null, { what: "the positions" });
    await desk.settled();
    const facts = await desk.page.evaluate(() => {
      const table = document.querySelector("[data-positions-table]");
      if (!table) return null;
      const th = [...table.querySelectorAll("th")].find((h) => h.textContent.trim() === "Actions");
      const cell = table.querySelector("[data-close-cell]");
      if (!th || !cell) return null;
      const t = getComputedStyle(th);
      const ink = th.getBoundingClientRect().left + parseFloat(t.paddingLeft);
      return { align: t.textAlign, ink, controls: cell.getBoundingClientRect().left, td: getComputedStyle(cell.closest("td")).textAlign };
    });
    if (!facts) continue;
    measured += 1;
    assert.match(facts.align, /left|start/, `${at(size)}: the head is left-aligned (${facts.align})`);
    assert.ok(Math.abs(facts.ink - facts.controls) <= 3, `${at(size)}: the head's text starts ${facts.ink.toFixed(1)}, the controls ${facts.controls.toFixed(1)}`);
  }
  assert.ok(measured >= 1, "the positions table was on screen at some size");
});

// ---------------------------------------------------------------- DR-06

const HEADER = {
  mode: "[data-mode-switch]",
  account: "[data-hdr-account]",
  cancel: "[data-kill-switches] button:nth-of-type(1)",
  flatten: "[data-kill-switches] button:nth-of-type(2)",
  setup: "[data-setup-button]",
  health: "[data-desk-health]",
  quit: "[data-quit-button]",
};
const headerBoxes = () =>
  desk.page.evaluate((sel) => {
    const out = {};
    for (const [name, s] of Object.entries(sel)) {
      const el = document.querySelector(`header ${s}`) ?? document.querySelector(s);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      out[name] = [Math.round(r.height * 10) / 10, Math.round(r.top * 10) / 10];
    }
    for (const [name, label] of [["search", "Search"], ["help", "Help and hotkeys"]]) {
      const el = document.querySelector(`header button[aria-label="${label}"]`);
      if (el) {
        const r = el.getBoundingClientRect();
        out[name] = [Math.round(r.height * 10) / 10, Math.round(r.top * 10) / 10];
      }
    }
    const saved = document.querySelector("[data-saved-accounts]");
    if (saved) out.saved = [saved.getBoundingClientRect().height, saved.getBoundingClientRect().top];
    return out;
  }, HEADER);

test("the controls of the header are one height (28 px, the scale's) and one top, with no account and with one (DR-06)", { skip }, async () => {
  await openClassic([1600, 900]);
  await desk.asRealDesk();
  await desk.run(2);
  let none = await headerBoxes();
  assert.ok(none.account && none.mode && none.cancel && none.flatten, `the header's controls are there: ${Object.keys(none)}`);
  for (const [name, [height, top]] of Object.entries(none)) {
    assert.ok(Math.abs(height - 28) <= 0.6, `no account: ${name} is ${height} px high (28)`);
    assert.ok(Math.abs(top - none.cancel[1]) <= 0.6, `no account: ${name} stands at ${top}, the kill switches at ${none.cancel[1]}`);
  }
  const accounts = [
    { name: "Main desk", address: "0x00000000000000000000000000000000000000c9" },
    { name: "Scalps", address: "0x00000000000000000000000000000000000000b1" },
  ];
  await desk.page.evaluate((list) => {
    const box = window.__KERF_SANDBOX__;
    const was = box.mangle;
    box.mangle = (message) => {
      const out = was ? was(message) : message;
      return out.t === "hello" ? { ...out, accounts: list, account: list[0].address } : out;
    };
    const core = box.desk();
    core.send(core.hello());
  }, accounts);
  await desk.page.waitFor(() => document.querySelector('[data-hdr-account][data-account-state]:not([data-account-state="none"])') !== null, { what: "an account in the header" });
  await desk.settled();
  const one = await headerBoxes();
  for (const [name, [height, top]] of Object.entries(one)) {
    assert.ok(Math.abs(height - 28) <= 0.6, `with an account: ${name} is ${height} px high (28)`);
    assert.ok(Math.abs(top - one.cancel[1]) <= 0.6, `with an account: ${name} stands at ${top}, the kill switches at ${one.cancel[1]}`);
  }
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- DR-09

const propose = (spec) => desk.page.evaluate((s) => window.__KERF_SANDBOX__.propose(s), spec);
async function caps(hotkeys) {
  await desk.open({ width: 1600, height: 900, labs: false, prefs: hotkeys ? { "kerf.hotkeys": "on" } : {} });
  await desk.asRealDesk();
  await gotIt();
  await propose({ coin: "HYPE", side: "buy", size_usd: 40, reason: "A small passive buy.", client: "research-agent", ttl_seconds: 300 });
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelector("[data-proposal-confirm]") !== null && document.querySelector("[data-proposal-reject]") !== null, { what: "a proposal's buttons" });
  await desk.settled();
  return desk.page.evaluate(() => ({
    confirm: document.querySelector("[data-proposal-confirm]").querySelectorAll("[data-proposal-key]").length,
    reject: document.querySelector("[data-proposal-reject]").querySelectorAll("[data-proposal-key]").length,
  }));
}

test("CONFIRM and REJECT carry their key caps both or neither: none while the execution hotkeys are off, one each while they are on (DR-09)", { skip }, async () => {
  const off = await caps(false);
  assert.deepEqual(off, { confirm: 0, reject: 0 }, "hotkeys off: no cap on either");
  const on = await caps(true);
  assert.deepEqual(on, { confirm: 1, reject: 1 }, "hotkeys on: a cap on each");
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- DR-11

test("the tape's two threshold fields are wide enough for their hints, and the label, the field and the switch stay on one line; a single fill says x1 (DR-11)", { skip }, async () => {
  let checked = 0;
  for (const size of [[1920, 1080], [1600, 900]]) {
    await openClassic(size);
    await trade();
    await desk.press("^Tape$", "[data-dom-views]");
    await desk.page.waitFor(() => document.querySelector("[data-tape-head] input") !== null && document.querySelector("[data-whale-custom]") !== null, { what: "the tape's fields" });
    await desk.settled();
    const fields = await desk.page.evaluate(() => {
      const out = [];
      for (const input of [document.querySelector('[data-tape-head] input[type="number"]'), document.querySelector("[data-whale-custom]")]) {
        const cs = getComputedStyle(input);
        const probe = document.createElement("canvas").getContext("2d");
        probe.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        const need = probe.measureText(input.placeholder).width;
        // the room the text has: the box, less its borders and its padding (clientWidth of an input is already the content box in Chrome, so it is not used)
        const room = input.getBoundingClientRect().width - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        out.push({ placeholder: input.placeholder, need: Math.round(need * 10) / 10, room: Math.round(room * 10) / 10 });
      }
      return out;
    });
    const head = await desk.page.evaluate(() => document.querySelector("[data-tape-head]").getBoundingClientRect().height);
    assert.ok(head <= 34, `${at(size)}: the label, the field and the switch are on one line (the head is ${head} px high)`);
    for (const f of fields) {
      checked += 1;
      assert.ok(f.need <= f.room + 0.5, `${at(size)}: "${f.placeholder}" needs ${f.need} px and the field has ${f.room}`);
    }
    // the Aggressor view is the default: a row of one fill says x1 instead of an empty cell
    const fills = await desk.page.evaluate(() => [...document.querySelectorAll("[data-tape-fills]")].map((el) => el.textContent.trim()));
    if (fills.length > 0) assert.ok(fills.every((t) => /^x\d+$/.test(t)), `every Fills cell says its count: ${[...new Set(fills)]}`);
  }
  assert.equal(checked, 4);
  assert.deepEqual(errors(), []);
});

test("the X-Ray footer reads in a trader's words (DR-11)", { skip }, async () => {
  await openWorkspace([1920, 1080], "orderflow");
  await trade();
  await desk.run(20);
  const foot = await desk.page.evaluate(() => {
    const leaf = [...document.querySelectorAll("span")].find((x) => x.children.length === 0 && /^\d+ waiting$/.test(x.textContent.trim()));
    // innerText: the items of the line are blocks of a flex row, and a line break is a space once the whitespace is folded
    return leaf ? leaf.parentElement.innerText.replace(/\s+/g, " ").trim() : null;
  });
  assert.notEqual(foot, null, "the X-Ray footer is on the Orderflow workspace");
  assert.match(foot, /Using \d+ of \d+ a minute \d+ waiting \d+ read \d+ rate-limited/);
  assert.doesNotMatch(foot, /weight|queue|\b429\b/i, "no developer words");
});

// ---------------------------------------------------------------- DR-12

test("the ticket's BUY says Sending… while the order is on its way, keeps its size and does not look disabled (DR-12)", { skip }, async () => {
  await openClassic([1600, 900]);
  await desk.run(4);
  const sel = "[data-ticket-action] button";
  await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [sel], what: "the ticket's button" });
  await desk.page.waitFor((s) => document.querySelector(s) !== null && !document.querySelector(s).disabled, { args: [sel], what: "an enabled BUY button" });
  const before = await desk.page.evaluate((s) => {
    const b = document.querySelector(s);
    const r = b.getBoundingClientRect();
    return { w: r.width, h: r.height, text: b.textContent.replace(/\s+/g, " ").trim() };
  }, sel);
  await desk.page.evaluate(() => {
    const transport = window.__KERF_SANDBOX__.transport;
    const real = transport.fetch.bind(transport);
    // only the order's own route is held and counted: the page posts on its own as well (the book impact every few seconds, the settings), and those are not sends of the order
    const hold = (window.__hold = { waiting: [], orders: 0, on: true });
    transport.fetch = (path, init) => {
      if (!hold.on || !init || String(init.method ?? "GET").toUpperCase() !== "POST" || path.split("?")[0] !== "/api/chase/start") return real(path, init);
      hold.orders += 1;
      return new Promise((resolve) => hold.waiting.push(() => resolve(real(path, init))));
    };
  });
  await desk.page.click((s) => document.querySelector(s), sel);
  await desk.page.waitFor((s) => document.querySelector(s)?.hasAttribute("data-busy"), { args: [sel], what: "the button on its way" });
  const during = await desk.page.evaluate((s) => {
    const b = document.querySelector(s);
    const r = b.getBoundingClientRect();
    const cs = getComputedStyle(b);
    return { w: r.width, h: r.height, text: b.textContent.replace(/\s+/g, " ").trim(), visible: b.querySelector("[data-busy-label] > span:last-child")?.textContent, opacity: Number(cs.opacity), disabled: b.disabled, ariaDisabled: b.getAttribute("aria-disabled"), cursor: cs.cursor, busy: b.getAttribute("aria-busy") };
  }, sel);
  assert.equal(during.visible, "Sending…", "the words say it is on its way");
  assert.equal(during.busy, "true");
  // held without being disabled (a disabled button that has the keyboard gives it up: tests/v123-focus-busy.test.mjs), and a second press sends nothing
  assert.equal(during.disabled, false);
  assert.equal(during.ariaDisabled, "true", "held: it says so");
  await desk.page.click((s) => document.querySelector(s), sel);
  assert.equal(await desk.page.evaluate(() => window.__hold.orders), 1, "held: no second press, one request to the order's route however often it is pressed");
  assert.equal(await desk.page.evaluate(() => window.__hold.waiting.length), 1, "and the one is still on its way");
  assert.ok(during.opacity >= 0.6, `it does not look disabled (a disabled button is at 0.4; this one is at ${during.opacity})`);
  assert.equal(during.cursor, "progress");
  assert.ok(Math.abs(during.w - before.w) <= 0.5 && Math.abs(during.h - before.h) <= 0.5, `the button keeps its size (${before.w}x${before.h} -> ${during.w}x${during.h})`);
  await desk.page.evaluate(() => {
    window.__hold.on = false;
    window.__hold.waiting.splice(0).forEach((go) => go());
  });
  await desk.page.waitFor((s) => !document.querySelector(s)?.hasAttribute("data-busy"), { args: [sel], what: "the button back" });
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- DR-16

test("the Agent Scorecard's three paragraphs stand behind one line, How this is counted (DR-16)", { skip }, async () => {
  await desk.open({ width: 1600, height: 900 });
  await desk.asRealDesk();
  await desk.run(2);
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector('[data-health-row="fees"]') !== null, { what: "Desk Health" });
  await desk.page.click(() => document.querySelector('[data-health-row="fees"]'));
  await desk.page.waitFor(() => document.querySelector('[aria-label="Execution scorecard"]') !== null, { what: "the Execution Scorecard" });
  await desk.page.click(() => document.querySelector("[data-scorecard-agents-tab]"));
  await desk.page.waitFor(() => document.querySelector("[data-agents-notes]") !== null, { what: "the agents' card" });
  await desk.settled();
  const notes = await desk.page.evaluate(() => {
    const d = document.querySelector("[data-agents-notes]");
    // a paragraph inside a closed fold is skipped by the layout: checkVisibility() says no
    const visible = [...d.querySelectorAll("p")].filter((p) => p.checkVisibility()).length;
    return { tag: d.tagName, open: d.open, summary: d.querySelector("summary")?.textContent.trim(), paragraphs: d.querySelectorAll("p").length, visible };
  });
  assert.deepEqual({ tag: notes.tag, open: notes.open, summary: notes.summary, paragraphs: notes.paragraphs, visible: notes.visible }, { tag: "DETAILS", open: false, summary: "How this is counted", paragraphs: 3, visible: 0 });
  await desk.page.click(() => document.querySelector("[data-agents-notes] summary"));
  await desk.settled();
  const opened = await desk.page.evaluate(() => [...document.querySelectorAll("[data-agents-notes] p")].filter((p) => p.checkVisibility()).length);
  assert.equal(opened, 3, "the fold opens on a click");
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- DR-19

test("the Market Pulse trace is the quiet grey and its last value the bright one (DR-19)", { skip }, async () => {
  await openClassic([1600, 900]);
  await desk.run(30);
  const pulse = await desk.page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const rgb = (name) => `rgb(${root.getPropertyValue(name).trim().split(/[\s,]+/).join(", ")})`;
    const paths = [...document.querySelectorAll('svg path[stroke-width="1.6"]')];
    const texts = [...document.querySelectorAll("svg text")];
    return {
      strokes: paths.map((p) => getComputedStyle(p).stroke),
      brightText: texts.filter((t) => getComputedStyle(t).fill === rgb("--k-bright")).length,
      dim: rgb("--k-fg-dim"),
      bright: rgb("--k-bright"),
    };
  });
  assert.ok(pulse.strokes.length >= 1, "the Pulse is drawn");
  assert.ok(pulse.strokes.includes(pulse.dim), `a trace is fg-dim (${pulse.strokes.join(" | ")})`);
  assert.ok(!pulse.strokes.includes(pulse.bright), "no trace is the bright token");
  assert.ok(pulse.brightText >= 1, "the last value is bright");
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- DR-20

test("behind a dialog's veil the kill switches are two holes of their own size: the margin round them and the gap between them are dimmed like the bar (DR-20)", { skip }, async () => {
  await openClassic([1600, 900]);
  await desk.page.click(() => document.querySelector("header [data-setup-button]"));
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null && document.querySelector(".modal-veil")?.style.clipPath !== "", { what: "Setup with the veil cut open" });
  await desk.settled();
  const hit = await desk.page.evaluate(() => {
    const buttons = [...document.querySelectorAll("[data-kill-switches] button")];
    const [a, b] = buttons.map((x) => x.getBoundingClientRect());
    const topAt = (x, y) => document.elementFromPoint(x, y);
    const isVeil = (el) => el?.classList.contains("modal-veil");
    const mid = (r) => [r.left + r.width / 2, r.top + r.height / 2];
    return {
      buttons: buttons.length,
      onA: buttons[0].contains(topAt(...mid(a))),
      onB: buttons[1].contains(topAt(...mid(b))),
      gap: isVeil(topAt((a.right + b.left) / 2, a.top + a.height / 2)),
      above: isVeil(topAt(a.left + a.width / 2, a.top - 2)),
      below: isVeil(topAt(b.left + b.width / 2, b.bottom + 2)),
      left: isVeil(topAt(a.left - 2, a.top + a.height / 2)),
      right: isVeil(topAt(b.right + 2, b.top + b.height / 2)),
      gapPx: b.left - a.right,
    };
  });
  assert.equal(hit.buttons, 2);
  assert.ok(hit.gapPx >= 3, `the buttons have a gap (${hit.gapPx} px)`);
  assert.deepEqual({ onA: hit.onA, onB: hit.onB }, { onA: true, onB: true }, "a click reaches both buttons");
  assert.deepEqual({ gap: hit.gap, above: hit.above, below: hit.below, left: hit.left, right: hit.right }, { gap: true, above: true, below: true, left: true, right: true }, "the veil covers the gap and the margin round the pair");
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- DR-21

test("FILL is not red in the log: the action is the same white on a sell, and the side colours the word SELL of the line (DR-21)", { skip }, async () => {
  await openClassic([1600, 900]);
  await trade();
  await logTab();
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-exec-log] tbody tr[data-log-row]")].some((tr) => /^fill$/i.test(tr.children[2]?.textContent.trim())), { what: "a fill in the log" });
  const rows = await desk.page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const rgb = (name) => `rgb(${root.getPropertyValue(name).trim().split(/[\s,]+/).join(", ")})`;
    const fills = [...document.querySelectorAll("[data-exec-log] tbody tr[data-log-row]")].filter((tr) => /^fill$/i.test(tr.children[2]?.textContent.trim()));
    return {
      ask: rgb("--k-ask"),
      bid: rgb("--k-bid"),
      strong: rgb("--k-fg-strong"),
      fills: fills.map((tr) => ({ action: getComputedStyle(tr.children[2]).color, side: tr.querySelector("[data-log-side]")?.dataset.logSide ?? null, sideColour: tr.querySelector("[data-log-side]") ? getComputedStyle(tr.querySelector("[data-log-side]")).color : null })),
    };
  });
  assert.ok(rows.fills.length >= 2, "fills of both sides");
  for (const f of rows.fills) assert.equal(f.action, rows.strong, "the action FILL is the strong white, never a side's colour");
  const sell = rows.fills.find((f) => f.side === "sell");
  const buy = rows.fills.find((f) => f.side === "buy");
  assert.ok(sell && buy, `both sides are named in the line (${rows.fills.map((f) => f.side)})`);
  assert.equal(sell.sideColour, rows.ask);
  assert.equal(buy.sideColour, rows.bid);
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- DR-25

test("the Execution Scorecard's empty state is a quiet line, not the biggest text of the card (DR-25)", { skip }, async () => {
  await openClassic([1600, 900]);
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector('[data-health-row="fees"]') !== null, { what: "Desk Health" });
  await desk.page.click(() => document.querySelector('[data-health-row="fees"]'));
  await desk.page.waitFor(() => document.querySelector('[aria-label="Execution scorecard"] [data-scorecard-empty]') !== null, { what: "the empty state of the net value" });
  const facts = await desk.page.evaluate(() => {
    const el = document.querySelector('[aria-label="Execution scorecard"] [data-scorecard-empty]');
    const cs = getComputedStyle(el);
    const sizes = [...document.querySelectorAll('[aria-label="Execution scorecard"] *')].filter((n) => n.childElementCount === 0 && n.textContent.trim()).map((n) => parseFloat(getComputedStyle(n).fontSize));
    return { text: el.textContent, size: parseFloat(cs.fontSize), weight: Number(cs.fontWeight), biggest: Math.max(...sizes) };
  });
  assert.equal(facts.text, "No fills yet");
  assert.ok(facts.size <= 12 && facts.weight <= 400, `a quiet line (${facts.size} px, weight ${facts.weight})`);
  assert.ok(facts.size < facts.biggest || facts.biggest <= 12, "not the biggest text of the card");
  assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------- C-3, C-4, C-5 (the second look at the review set)

test("a fresh desk's Shield chip does not read as an error: BOOK ONLY (the reference feeds are off by default), grey (C-3)", { skip }, async () => {
  await openClassic([1600, 900]);
  await desk.page.waitFor(() => document.querySelector("[data-ticket-header] [data-shield-chip]") !== null, { what: "the ticket's Shield chip" });
  const chip = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-ticket-header] [data-shield-chip]");
    const root = getComputedStyle(document.documentElement);
    const cs = getComputedStyle(el);
    return { state: el.dataset.shieldChip, text: el.textContent.replace(/\s+/g, " ").trim(), title: el.title, color: cs.color, ask: `rgb(${root.getPropertyValue("--k-ask").trim().split(/[\s,]+/).join(", ")})`, amber: `rgb(${root.getPropertyValue("--k-amber").trim().split(/[\s,]+/).join(", ")})` };
  });
  assert.equal(chip.state, "no_feeds");
  assert.equal(chip.text, "Shield BOOK ONLY");
  assert.doesNotMatch(chip.text + chip.title, /NO FEEDS/);
  assert.match(chip.title, /the read-only market feeds are off/, "the tooltip says why, and what the Shield has instead");
  assert.notEqual(chip.color, chip.ask, "not the colour of an error");
  assert.notEqual(chip.color, chip.amber, "not the colour of a warning");
  assert.deepEqual(errors(), []);
});

test("the PERP PULSE card without the feeds is one short line with a control that opens the switch it names (C-4)", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false, prefs: { "kerf.perpPulse": "open" }, coin: "BTC" });
  await gotIt();
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-perp-pulse]")), { what: "the card" });
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = new Function("message", 'return message.t === "state" ? { ...message, pulse: { allowed: false } } : message;');
  });
  await desk.run(4);
  await desk.page.waitFor(() => document.querySelector('[data-perp-pulse][data-pulse-mode="off"]') !== null, { what: "the card without feeds" });
  const card = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-perp-pulse]");
    const button = el.querySelector("[data-pulse-turn-on]");
    const r = el.getBoundingClientRect();
    return { text: el.innerText.replace(/\s+/g, " ").trim(), height: r.height, title: button?.title ?? null, oneLine: el.scrollWidth <= el.clientWidth + 1 };
  });
  assert.equal(card.text, "Perp pulse Compare with other venues Turn on");
  assert.ok(card.height <= 34, `one line (${card.height} px)`);
  assert.match(card.title, /Turn on Enable Read-Only Market Feeds in Setup, Feeds & MCP to compare Binance, Bybit, OKX and Coinbase/, "the long sentence is its tooltip");
  await desk.page.click(() => document.querySelector("[data-pulse-turn-on]"));
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null && document.querySelector('[data-setup-tab-button="feeds"]')?.getAttribute("aria-selected") === "true", { what: "Setup on Feeds & MCP" });
  assert.deepEqual(errors(), []);
});

test("the veil of a dialog is 60 % of the look's scrim token, for Setup and for the shared shell alike (C-5)", { skip }, async () => {
  await openClassic([1600, 900]);
  await desk.page.click(() => document.querySelector("header [data-setup-button]"));
  await desk.page.waitFor(() => document.querySelector("[data-setup].modal-veil") !== null, { what: "Setup" });
  await desk.settled();
  const veil = await desk.page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const scrim = root.getPropertyValue("--k-scrim").trim().split(/[\s,]+/).map(Number);
    const bg = getComputedStyle(document.querySelector("[data-setup].modal-veil")).backgroundColor;
    const m = /rgba?\(([^)]+)\)/.exec(bg)[1].split(",").map((x) => Number(x.trim()));
    return { scrim, rgb: m.slice(0, 3), alpha: m[3] ?? 1 };
  });
  assert.deepEqual(veil.rgb, veil.scrim, "the colour is the look's scrim token");
  assert.ok(Math.abs(veil.alpha - 0.6) < 0.01, `60 %: the desk stays in sight (${veil.alpha})`);
  // a dialog of the shared shell: the Hotkeys window (the "?" button)
  await desk.key("Escape");
  await desk.page.click(() => document.querySelector('header button[aria-label="Help and hotkeys"]'));
  await desk.page.waitFor(() => document.querySelector(".modal-veil") !== null, { what: "a dialog of the shared shell" });
  const shell = await desk.page.evaluate(() => getComputedStyle(document.querySelector(".modal-veil")).backgroundColor);
  assert.match(shell, /0\.6\)$/);
  assert.deepEqual(errors(), []);
});
