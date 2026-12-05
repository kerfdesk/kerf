// v1.1.4 layout fixes, in headless Chrome on the sandbox (feature freeze: each test is one confirmed defect):
//   A. CLEAN at 1280x720, 1440x900 and 1920x1080
//      1. BOOK IMPACT is whole or not there: no line of its digits is ever cut by the foot of the order entry, wherever the form is scrolled to
//      2. MARKETS shows at least three whole rows, and the open market is inside the list's window: when the list opens, when the market or the
//         segment changes and when the window is resized, without taking the focus and without undoing a scroll of the person's own
//      3. the WORKSPACE row names the built-in workspace the screen is (and lights its mode), Custom only after the person rearranged it
//   B. 1. a markout label near the right edge of the chart stands on the left of its arrow, whole inside the pane
//      2. the CLOSE column of a position: the protecting buttons and the closing / reversing ones are two groups with a gap; Reverse is a group
//         away from BE and still asks first with 1-click locked (and does not with it unlocked)
//
// KERF_SHOTS=<folder> saves a screenshot of each. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { CHART, openChart, read } from "./chart-drive.mjs";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { PRESET_IDS, PRESET_NAMES, captureWorkspace, presetWorkspace, viewportClass } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v114-layout");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1440, 900],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
/** The workspace a desk opens on: the built-in `id` as the settings store it (no name: a screen that is only known by its tree). */
const seedWorkspace = (id, size) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id, size)), name: null } } }) });
/** CLEAN with the divider between the markets and the DOM moved a little: a screen of the person's own, which a resize does not refit to another size's tree. */
const seedMoved = () => {
  const stored = captureWorkspace(presetWorkspace("clean"));
  stored.root.children[0].sizes = [0.4, 0.6];
  return { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: stored, name: null } } }) };
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

async function openWorkspace(width, height, id = "clean", size, prefs = seedWorkspace(id, size)) {
  await desk.open({ width, height, prefs, workspace: true, labs: false });
  await desk.page.waitFor(() => document.getElementById("maker-start") !== null && document.querySelector("[data-ticket-summary]") !== null, { what: "the ticket" });
  await desk.run(6);
  await desk.settled();
}

// A1. BOOK IMPACT

for (const [width, height] of SIZES) {
  test(`CLEAN ${width}x${height}: BOOK IMPACT is never cut through by the foot of the order entry, wherever the form is scrolled to`, { skip }, async () => {
    // v1.2.1: Book impact is inside the Advanced execution row, which is folded by default: this test opens it
    await openWorkspace(width, height, "clean", undefined, { ...seedWorkspace("clean"), "kerf.open.maker-advanced": "1" });
    const readBook = () =>
      desk.page.evaluate(() => {
        const form = document.querySelector("[data-ticket-form]");
        const foot = document.querySelector("[data-ticket-foot]");
        const card = document.querySelector("[data-book-impact]");
        // the window the form scrolls in ends where the foot begins
        const edge = foot.getBoundingClientRect().top;
        const top = form.getBoundingClientRect().top;
        const crosses = (r) => r.top < edge - 0.5 && r.bottom > edge + 0.5;
        const c = card.getBoundingClientRect();
        const hidden = getComputedStyle(card).visibility === "hidden";
        const texts = [];
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!node.textContent.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const r = range.getBoundingClientRect();
          texts.push({ text: node.textContent.trim(), cut: crosses(r), r: [Math.round(r.top), Math.round(r.bottom)] });
        }
        return { edge, hidden, card: [Math.round(c.top), Math.round(c.bottom)], whole: c.bottom <= edge + 0.5 && c.top >= top - 0.5, cardCut: crosses(c), texts, scrollTop: form.scrollTop, room: form.scrollHeight - form.clientHeight };
      });
    const at = `clean ${width}x${height}`;
    let sawWhole = false;
    let sawHidden = false;
    const check = async (where) => {
      await desk.frame();
      const now = await readBook();
      const note = `${at} · ${where}: ${JSON.stringify(now)}`;
      // what is drawn is whole: the card and each text node of it are on one side of the edge
      if (!now.hidden) {
        assert.equal(now.cardCut, false, `the card is not cut by the foot (${note})`);
        assert.deepEqual(now.texts.filter((t) => t.cut), [], `no line of its digits is cut (${note})`);
      }
      // and what is whole is drawn: the card is not held back while it has the room
      if (now.whole) assert.equal(now.hidden, false, `a card that is wholly in the window is drawn (${note})`);
      sawWhole ||= now.whole && !now.hidden;
      sawHidden ||= now.hidden;
      return now;
    };
    const first = await check("as the desk opens");
    await shot(`book-impact-clean-${width}x${height}`);
    // every place of the scroll, a few px at a time, to the end and back
    const room = first.room;
    for (let at_ = 0; at_ <= room; at_ += 7) {
      await desk.page.evaluate((v) => (document.querySelector("[data-ticket-form]").scrollTop = v), at_);
      await check(`scrollTop ${at_}`);
    }
    await desk.page.evaluate(() => (document.querySelector("[data-ticket-form]").scrollTop = 1e6));
    const end = await check("scrolled to the end");
    assert.equal(end.hidden, false, `${at}: at the end of the form BOOK IMPACT is there`);
    assert.equal(end.whole, true, `${at}: and whole`);
    assert.ok(sawWhole, `${at}: it is drawn whole somewhere in the scroll`);
    if (room > 0) assert.ok(sawWhole || sawHidden, `${at}: a form that scrolls shows it whole or leaves it out`);
    assert.deepEqual(errors(), []);
  });
}

// A2. MARKETS

const marketList = () =>
  desk.page.evaluate(() => {
    const list = document.querySelector("[data-market-list]");
    const lr = list.getBoundingClientRect();
    const inside = (r) => r.top >= lr.top - 0.5 && r.bottom <= lr.bottom + 0.5;
    const rows = [...list.querySelectorAll("[data-market-row]")];
    const active = list.querySelector("[data-market-row][data-active]");
    const ar = active?.getBoundingClientRect();
    return {
      height: Math.round(lr.height),
      scrollTop: list.scrollTop,
      rows: rows.length,
      whole: rows.filter((row) => inside(row.getBoundingClientRect())).length,
      active: active ? { coin: active.dataset.marketRow, inside: inside(ar), top: Math.round(ar.top - lr.top), bottom: Math.round(ar.bottom - lr.top) } : null,
      focused: document.activeElement?.getAttribute("placeholder") ?? document.activeElement?.tagName ?? "",
    };
  });
const select = async (coin) => {
  await desk.post("/api/select", { coin });
  await desk.page.waitFor((c) => window.__KERF_SANDBOX__.desk().state().selected.coin === c, { args: [coin], what: `${coin} selected` });
  await desk.run(2);
  await desk.frame();
};

for (const [width, height] of SIZES) {
  test(`CLEAN ${width}x${height}: the markets list shows three or more whole rows with the open market inside its window`, { skip }, async () => {
    await openWorkspace(width, height);
    const now = await marketList();
    const at = `clean ${width}x${height}`;
    assert.ok(now.whole >= 3, `${at}: ${now.whole} whole rows in a window of ${now.height} px (${JSON.stringify(now)})`);
    assert.equal(now.active?.coin, "HYPE", `${at}: HYPE is the open market`);
    assert.equal(now.active?.inside, true, `${at}: HYPE is inside the window (${JSON.stringify(now)})`);
    await shot(`markets-clean-${width}x${height}`);
    // the market changes (to one further down the list, and back up)
    await select("DOGE");
    let after = await marketList();
    assert.equal(after.active?.inside, true, `${at}: DOGE is brought into view (${JSON.stringify(after)})`);
    await select("BTC");
    after = await marketList();
    assert.equal(after.active?.inside, true, `${at}: BTC is brought back into view (${JSON.stringify(after)})`);
    assert.equal(after.scrollTop, 0, `${at}: at the top of the list`);
    // the segment changes: another one has no open market and starts at the top; coming back shows it again
    await select("SOL");
    await desk.press("^HIP-3", '[data-ws-body-kind="markets"]');
    await desk.run(2);
    after = await marketList();
    assert.equal(after.active, null, `${at}: no open market in HIP-3`);
    assert.equal(after.scrollTop, 0, `${at}: HIP-3 starts at the top`);
    await desk.press("^Crypto", '[data-ws-body-kind="markets"]');
    await desk.run(2);
    after = await marketList();
    assert.equal(after.active?.coin, "SOL");
    assert.equal(after.active?.inside, true, `${at}: back in Crypto the open market is in the window (${JSON.stringify(after)})`);
    assert.deepEqual(errors(), []);
  });
}

test("CLEAN 1280x720: the open market follows a resize of the window, keeps the focus where it is, and leaves a scroll of the person's own alone", { skip }, async () => {
  await openWorkspace(1280, 720, "clean", undefined, seedMoved());
  await select("DOGE");
  let now = await marketList();
  assert.equal(now.active?.inside, true);
  assert.ok(now.scrollTop > 0, `a short window scrolls to the sixth market: ${JSON.stringify(now)}`);
  // the focus stays where the person put it: the search field
  await desk.page.evaluate(() => document.querySelector('[data-ws-body-kind="markets"] input').focus());
  await select("SUI");
  now = await marketList();
  assert.equal(now.active?.inside, true, `SUI is in view (${JSON.stringify(now)})`);
  assert.equal(now.focused, "Search market...", "the search field keeps the focus");
  await desk.page.evaluate(() => document.activeElement.blur());
  // a resize of the window (a smaller and a taller one of the same class) keeps the open market in view
  for (const height of [700, 740, 720]) {
    await desk.page.viewport(1280, height);
    await desk.run(2);
    await desk.settled();
    now = await marketList();
    assert.equal(now.active?.inside, true, `after a window of 1280x${height} the open market is in the window (${JSON.stringify(now)})`);
  }
  // the person scrolls the list up by hand: a resize leaves it where they put it
  await desk.page.evaluate(() => (document.querySelector("[data-market-list]").scrollTop = 0));
  await desk.frame();
  await desk.page.viewport(1280, 700);
  await desk.run(2);
  await desk.settled();
  now = await marketList();
  assert.equal(now.scrollTop, 0, `a scroll of the person's own stays through a resize (${JSON.stringify(now)})`);
  // a new market (or segment) is followed again
  await select("ETH");
  await select("XRP");
  now = await marketList();
  assert.equal(now.active?.inside, true, `XRP is followed again (${JSON.stringify(now)})`);
  assert.deepEqual(errors(), []);
});

// A3. the WORKSPACE row

const workspaceRow = () =>
  desk.page.evaluate(() => {
    const name = document.querySelector("[data-workspace-name]");
    return {
      name: name?.textContent.replace(/\s+/g, " ").trim() ?? null,
      mode: name?.dataset.workspaceMode ?? null,
      lit: [...document.querySelectorAll("[data-cockpit-mode]")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.dataset.cockpitMode),
      count: document.querySelector("[data-workspace-bar]")?.innerText.match(/(\d+) panels?/)?.[1] ?? null,
    };
  });

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the WORKSPACE row names the built-in workspace the screen is and lights its mode (CLEAN, SCALPER, ORDERFLOW; the tree of this window and the larger one)`, { skip }, async () => {
    for (const id of PRESET_IDS) {
      for (const size of [undefined, viewportClass(height)]) {
        await openWorkspace(width, height, id, size);
        const row = await workspaceRow();
        const at = `${id} (${size ?? "large"} tree) ${width}x${height}`;
        assert.equal(row.name, PRESET_NAMES[id], `${at}: the row says ${PRESET_NAMES[id]} (${JSON.stringify(row)})`);
        assert.equal(row.mode, id, `${at}: and which mode it is`);
        assert.deepEqual(row.lit, [id], `${at}: only its own mode is lit (${JSON.stringify(row)})`);
        if (id === "clean" && size === undefined) await shot(`workspace-row-clean-${width}x${height}`);
      }
    }
    assert.deepEqual(errors(), []);
  });
}

test("the WORKSPACE row says Custom only once the person has rearranged the screen, and CLEAN again when it is the built-in tree again", { skip }, async () => {
  await openWorkspace(1280, 720);
  let row = await workspaceRow();
  assert.equal(row.name, "Clean");
  assert.deepEqual(row.lit, ["clean"]);
  // a maximised panel is a view, not a rearrangement: the tree under it is CLEAN's
  await desk.page.click(() => document.querySelector('[data-ws-btn="maximise"][aria-label="Maximise Chart"]'));
  await desk.run(2);
  row = await workspaceRow();
  assert.equal(row.name, "Clean", `maximised: ${JSON.stringify(row)}`);
  await desk.page.click(() => document.querySelector('[data-ws-btn="maximise"][aria-label="Restore Chart"]'));
  await desk.run(2);
  assert.equal((await workspaceRow()).name, "Clean");
  // a panel closed is a rearranged screen
  await desk.page.click(() => document.querySelector('[data-ws-btn="close"][aria-label="Close DOM"]'));
  await desk.run(2);
  row = await workspaceRow();
  assert.equal(row.name, "Custom", `a panel closed: ${JSON.stringify(row)}`);
  assert.deepEqual(row.lit, [], "no mode is lit for an arrangement of the person's own");
  assert.equal(row.count, "4");
  assert.deepEqual(errors(), []);
});

test("a mode the person applied keeps its name and its light when they change it (the row says it was changed), and the three buttons apply the built-in screens by name", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, workspace: false, labs: false });
  await desk.press("^Scalper$", "[data-cockpit-switch]");
  await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null, { what: "the workspace" });
  await desk.run(4);
  let row = await workspaceRow();
  assert.equal(row.name, "Scalper");
  assert.deepEqual(row.lit, ["scalper"]);
  await desk.page.click(() => document.querySelector('[data-ws-btn="close"][aria-label="Close X-Ray Tape"]'));
  await desk.run(2);
  row = await workspaceRow();
  assert.match(row.name, /^Scalper · changed$/);
  assert.deepEqual(row.lit, ["scalper"], "still the Scalper mode, changed");
  assert.deepEqual(errors(), []);
});

// B1. the markout labels at the right edge of the chart

test("a markout label near the right edge of the chart stands on the left of its arrow, whole inside the pane, in the font it is drawn in", { skip }, async () => {
  const off = { on: false };
  const only = { v: 1, walls: { ...off, mode: "median", usd: 250000, median: 5 }, liq: { ...off, minUsd: 1000, count: 8 }, ghost: { ...off, venue: "auto" }, bubbles: { ...off, minUsd: 5000 }, fills: { on: true }, levels: { ...off } };
  for (const [width, height] of [SIZES[0], SIZES[2]]) {
    await openChart(desk, { width, height, prefs: { "kerf.chart.overlays": JSON.stringify(only) } });
    // a position, and then a few fills on it: each is an arrow at the newest bar, at the right edge of the pane
    await desk.post("/api/oneclick/arm", { on: true });
    await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: -1, max_chase_bps: 500, zero_overfill: true });
    for (let i = 0; i < 40 && !(await desk.state()).positions.some((p) => p.coin === "HYPE"); i += 1) await desk.run(60);
    for (let i = 0; i < 3; i += 1) {
      await desk.post("/api/order/market", { coin: "HYPE", is_buy: i % 2 === 0, usd: 60 }).catch(() => {});
      await desk.run(30);
    }
    await desk.run(200);
    await sleep(300);
    const at = `${width}x${height}`;
    const sum = await desk.page.evaluate((selector) => JSON.parse(document.querySelector(selector).dataset.chartOverlays), CHART);
    const s = await read(desk);
    assert.ok(sum.fills.length >= 2, `${at}: fills: ${sum.fills.length}`);
    assert.ok(sum.markouts.length >= 1, `${at}: a label is drawn: ${JSON.stringify(sum)}`);
    // the font the layer draws a label in: 9 px of the chart's face
    const widths = await desk.page.evaluate((labels) => {
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.font = '9px "JetBrains Mono", "Cascadia Mono", Consolas, ui-monospace, monospace';
      return labels.map((label) => ctx.measureText(label).width);
    }, sum.fills.map((f) => f.label));
    let leftOfArrow = 0;
    for (const box of sum.markouts) {
      const index = sum.fills.findIndex((f) => f.id === box.id);
      const fill = sum.fills[index];
      assert.ok(box.x >= 1.9 && box.x + box.w <= s.paneW - 9.9, `${at}: label ${box.id} is inside the pane (${s.paneW} px) with the strip beside the price scale clear: ${JSON.stringify(box)}`);
      // the text (drawn 3 px in) ends inside its own box, so the pane's edge cuts nothing
      assert.ok(3 + widths[index] <= box.w + 0.75, `${at}: the text of ${box.id} (${widths[index].toFixed(1)} px) fits its box (${box.w} px)`);
      // an arrow whose label would not fit on its right (the pane's end with the margin) has it on its left
      if (fill.x + 6 + box.w > s.paneW - 10) {
        leftOfArrow += 1;
        assert.ok(box.x + box.w <= fill.x + 0.5, `${at}: label ${box.id} stands on the left of its arrow at ${fill.x}: ${JSON.stringify(box)}`);
      }
    }
    assert.ok(leftOfArrow >= 1, `${at}: a label at the right edge was drawn: ${JSON.stringify(sum.markouts)} for ${JSON.stringify(sum.fills)}`);
    await shot(`markout-edge-${at}`);
    assert.deepEqual(errors(), []);
  }
});

// B2. the CLOSE column of the positions table

const gapBetween = (a, b) => Math.max(0, a.left - b.right, b.left - a.right, a.top - b.bottom, b.top - a.bottom);

for (const [width, height] of SIZES) {
  test(`POSITIONS ${width}x${height}: the protecting buttons and the closing ones are two groups with a gap, Reverse is a group away from BE and asks first unless 1-click is unlocked`, { skip }, async () => {
    await openWorkspace(width, height);
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 1000 });
    await desk.run(30);
    await desk.bottomTab("^Positions");
    await desk.page.waitFor(() => document.querySelector("[data-close-cell]") !== null, { what: "the close controls of the position" });
    await desk.settled();
    const at = `${width}x${height}`;
    const geo = await desk.page.evaluate(() => {
      const rect = (el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      };
      const cell = document.querySelector("[data-close-cell]");
      const protect = cell.querySelector('[data-close-group="protect"]');
      const close = cell.querySelector('[data-close-group="close"]');
      const be = cell.querySelector("[data-breakeven]");
      const reverse = cell.querySelector("[data-reverse]");
      const labels = (el) => [...el.querySelectorAll("button")].map((b) => b.textContent.trim());
      return {
        groups: [...cell.querySelectorAll("[data-close-group]")].map((el) => el.dataset.closeGroup),
        nested: protect.contains(close) || close.contains(protect),
        parentsAreTheCell: protect.parentElement === cell && close.parentElement === cell,
        protectLabels: labels(protect),
        closeLabels: labels(close),
        beInProtect: protect.contains(be),
        reverseInClose: close.contains(reverse),
        reverseNotInProtect: !protect.contains(reverse),
        percentInClose: [...cell.querySelectorAll("[data-close-share]")].every((el) => close.contains(el)),
        protectRect: rect(protect),
        closeRect: rect(close),
        be: rect(be),
        reverse: rect(reverse),
      };
    });
    assert.deepEqual(geo.groups, ["protect", "close"], `${at}: two groups, the protecting one first`);
    assert.equal(geo.nested, false, `${at}: separate containers`);
    assert.equal(geo.parentsAreTheCell, true, `${at}: side by side in the cell`);
    assert.ok(geo.beInProtect && geo.reverseInClose && geo.reverseNotInProtect && geo.percentInClose, `${at}: BE with the stop and Protect; Reverse and the shares with the closes (${JSON.stringify(geo)})`);
    assert.ok(geo.protectLabels.some((t) => /^(Set|Move) SL$/.test(t)) && geo.protectLabels.includes("BE") && geo.protectLabels.some((t) => /^Protect|^Trail|^Arm/i.test(t)), `${at}: protecting buttons: ${geo.protectLabels.join(" | ")}`);
    assert.ok(["25%", "50%", "75%", "100%"].every((t) => geo.closeLabels.includes(t)) && geo.closeLabels.some((t) => /^Reverse$/i.test(t)), `${at}: closing buttons: ${geo.closeLabels.join(" | ")}`);
    assert.ok(gapBetween(geo.protectRect, geo.closeRect) >= 8, `${at}: the groups are a gap apart (${gapBetween(geo.protectRect, geo.closeRect)} px)`);
    const gap = gapBetween(geo.be, geo.reverse);
    assert.ok(gap >= 24, `${at}: BE and Reverse are ${gap.toFixed(1)} px apart: ${JSON.stringify([geo.be, geo.reverse])}`);
    await shot(`close-column-${at}`);

    // Reverse asks first with 1-click locked: a confirmation, and nothing is sent until it is confirmed
    const reverseButton = () => document.querySelector("[data-close-cell] [data-reverse]");
    await desk.clearRequests();
    await desk.page.click(reverseButton);
    await desk.page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 1, { what: "the confirmation of Reverse" });
    assert.match(await desk.text('[role="dialog"]'), /^REVERSE HYPE /i);
    assert.equal((await desk.requests("/api/positions/reverse")).length, 0, `${at}: nothing is sent before the confirmation`);
    await desk.press("^Cancel$", '[role="dialog"]');
    await desk.page.waitFor(() => document.querySelectorAll('[role="dialog"]').length === 0, { what: "the confirmation closed" });
    assert.equal((await desk.requests("/api/positions/reverse")).length, 0, `${at}: Cancel sends nothing`);

    // 1-click unlocked: no confirmation, the request goes out at once
    await desk.post("/api/oneclick/arm", { on: true });
    await desk.run(2);
    await desk.page.click(reverseButton);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/reverse"), { what: "the reverse of an unlocked desk" });
    assert.equal(await desk.count('[role="dialog"]'), 0, `${at}: no confirmation with 1-click unlocked`);
    assert.deepEqual(errors(), []);
  });
}
