// KERF v1.2.1, brief E: the chart's toolbar, the Clean / Scalper / Orderflow presets, the workspace chrome and its dialogs, in headless Chrome on the
// desk's simulated core, at 1920x1080 and 1280x720.
//   1. a chart panel has exactly ONE row above its candles (`data-chart-toolbar`: the market, the timeframes, Indicators, Draw, Tools), at most 40 px
//      tall, on one line, with nothing else standing between the panel's title bar and the candles, in every preset
//   2. the Draw menu lists every drawing tool and arms the one that is picked (the arrows move, Enter picks, Esc closes); Indicators and Tools too
//   3. a drawing selected in a preset leaves the one row and the candles' height alone (its panel floats over the chart's lower edge)
//   4. the candles' pane is at least 260 px tall at 1280x720 in Clean, Scalper, Orderflow and on the classic page: plain, beside a running task, with a drawing selected
//   5. the preset switch is one control of equal segments; switching raises no console error and no horizontal scroll
//   6. the workspace bar and every panel title bar are whole at 1280x720; one height, one caption style, three icon buttons of one size with a tooltip each
//   7. the Layouts dialogs are the desk's shared dialog: one `.modal`, Esc and the veil close it, Cancel stands left of the main button, no nested vertical scrollbar;
//      the menus (Layouts, Add panel) take the arrow keys
// KERF_SHOTS=<folder> saves a screenshot of each scene. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-workspace");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1280, 720],
];
const PRESETS = ["clean", "scalper", "orderflow"];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.settled();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const GOT_IT = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const seedWorkspace = (id) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }) });

/** the desk in a preset (a free workspace), or on the classic page with its candle chart shown */
async function openLayout(layout, [width, height]) {
  if (layout === "classic") {
    await desk.open({ width, height, prefs: { "kerf.pulseChart": "candles" }, labs: false });
    await GOT_IT();
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  } else {
    await desk.open({ width, height, prefs: seedWorkspace(layout), workspace: true, labs: false });
    await GOT_IT();
  }
  await desk.page.waitFor(() => document.querySelector("[data-chart-market]") !== null, { what: "the chart" });
  await desk.run(6);
  await desk.settled();
}

/** a key as the page gets it from the keyboard (`desk.key` knows only Enter and Escape) */
const KEYS = { Enter: 13, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Tab: 9, Home: 36, End: 35 };
async function key(name, extra = {}) {
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name, windowsVirtualKeyCode: KEYS[name], text: name === "Enter" ? "\r" : undefined, ...extra });
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: KEYS[name], ...extra });
  await desk.frame();
}

const candles = () => desk.page.evaluate(() => Math.round(document.querySelector("[data-chart-market]").getBoundingClientRect().height));
const hscroll = () => desk.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const active = () => desk.page.evaluate(() => ({ tool: document.activeElement?.dataset?.drawTool ?? null, analysis: document.activeElement?.dataset?.analysisTool ?? null, label: document.activeElement?.textContent?.replace(/\s+/g, " ").trim() ?? "", role: document.activeElement?.getAttribute("role") ?? null }));

/** What stands between a chart panel's title bar and its candles, and how the one row is made. */
const toolbar = () =>
  desk.page.evaluate(() => {
    const frame = document.querySelector('[data-ws-frame][data-panel-kind="chart"]');
    const bars = [...frame.querySelectorAll("[data-chart-toolbar]")];
    const bar = bars[0];
    const box = bar.getBoundingClientRect();
    const header = frame.querySelector("[data-ws-header]").getBoundingClientRect();
    const market = frame.querySelector("[data-chart-market]").getBoundingClientRect();
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const controls = [...bar.querySelectorAll("button, select, input")].filter(visible);
    const centers = controls.map((el) => {
      const r = el.getBoundingClientRect();
      return r.top + r.height / 2;
    });
    // every control or link that is drawn between the title bar and the candles
    const between = [...frame.querySelectorAll("button, select, input, a, [role=tab]")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top >= header.bottom - 1 && r.bottom <= market.top + 1;
    });
    const rows = new Set(between.map((el) => Math.round((el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2) / 8)));
    return {
      count: bars.length,
      height: Math.round(box.height * 10) / 10,
      spread: Math.max(...centers) - Math.min(...centers),
      whole: bar.scrollWidth <= bar.clientWidth + 1,
      rows: rows.size,
      foreign: between.filter((el) => !bar.contains(el)).map((el) => el.tagName + "." + String(el.className).slice(0, 30)),
      gap: Math.round(market.top - box.bottom),
      labels: controls.map((el) => el.textContent.replace(/\s+/g, " ").trim()).filter(Boolean),
      candles: Math.round(market.height),
      toolsOver: frame.querySelector("[data-chart-tools-over]") !== null,
    };
  });

const menuOpen = (name) => desk.page.evaluate((n) => document.querySelector(`[data-strip-menu-list="${n}"]`) !== null, name);
async function openMenu(name) {
  await desk.page.click((n) => document.querySelector(`[data-strip-menu="${n}"]`), name);
  await desk.page.waitFor((n) => document.querySelector(`[data-strip-menu-list="${n}"]`) !== null, { args: [name], what: `the ${name} menu` });
  await desk.frame();
}

/** a click on the chart that the chart takes for one: the pointer arrives first, and the page is waited on for what the click makes */
async function clickChart(fx, fy) {
  const r = await desk.page.evaluate(() => {
    const x = document.querySelector("[data-chart-market]").getBoundingClientRect();
    return { left: x.left, top: x.top, width: x.width, height: x.height };
  });
  const x = r.left + r.width * fx;
  const y = r.top + r.height * fy;
  await desk.page.mouse("mouseMoved", x, y);
  await desk.frame();
  await desk.page.mouse("mousePressed", x, y);
  await desk.page.mouse("mouseReleased", x, y);
  await desk.frame();
}

/** arms a drawing tool from the Draw menu and puts a line on the chart: its panel is the one of a selected drawing */
async function drawALine(layout) {
  if (layout === "classic") {
    await desk.page.click(() => [...document.querySelectorAll("[data-chart-tools] [data-draw-tool]")].find((b) => b.dataset.drawTool === "hline"));
  } else {
    await openMenu("draw");
    await desk.page.click(() => document.querySelector('[data-strip-menu-list="draw"] [data-draw-tool="hline"]'));
    await desk.page.waitFor(() => document.querySelector("[data-strip-menu-list]") === null, { what: "the menu to close on a pick" });
  }
  await desk.page.waitFor(() => document.querySelector("[data-strip-armed]") !== null || document.querySelector('[data-chart-tools] [data-draw-tool][aria-pressed="true"]') !== null, { what: "the tool to be armed" });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await clickChart(0.35, 0.3);
    try {
      await desk.page.waitFor(() => document.querySelector("[data-draw-panel]") !== null, { what: "the panel of the drawing", timeout: 2500 });
      break;
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
  await desk.run(2);
  await desk.settled();
}

/** one working Smart Maker on the market */
async function startTask() {
  const id = (await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 13, offset_ticks: 20 })).id;
  await desk.page.waitFor((chase) => window.__KERF_SANDBOX__.desk().state().chases.some((c) => c.id === chase && c.outcome === null), { args: [id], what: "the task to work" });
  await desk.run(4);
  await desk.settled();
  return id;
}

/** every element of `root` that scrolls vertically (overflow auto or scroll, and taller inside than outside) */
const SCROLLERS = `(root) => {
  const list = [root, ...root.querySelectorAll("*")].filter((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1);
  const nested = list.filter((el) => list.some((other) => other !== el && other.contains(el)));
  const name = (el) => el.tagName.toLowerCase() + "." + String(el.className).slice(0, 40);
  return { count: list.length, names: list.map(name), nested: nested.map(name) };
}`;
const scrollersOf = (selector) => desk.page.evaluate(`(() => { const root = document.querySelector(${JSON.stringify(selector)}); return (${SCROLLERS})(root); })()`);

// ---- 1, 3, 4. the one row, the candles' height

for (const size of SIZES) {
  for (const preset of PRESETS) {
    test(`${preset} ${size[0]}x${size[1]}: ONE toolbar row above the candles, on one line; a task or a drawing leaves the row and the candles as they are`, { skip }, async () => {
      await openLayout(preset, size);
      const at = `${preset} ${size[0]}x${size[1]}`;
      const plain = await toolbar();
      assert.equal(plain.count, 1, `${at}: one element with data-chart-toolbar`);
      assert.ok(plain.height <= 40, `${at}: the row is ${plain.height} px tall`);
      assert.ok(plain.spread <= 4, `${at}: every control of the row is on one line (their centres are ${plain.spread} px apart)`);
      assert.equal(plain.whole, true, `${at}: nothing of the row is clipped`);
      assert.equal(plain.rows, 1, `${at}: one row of controls between the title bar and the candles`);
      assert.deepEqual(plain.foreign, [], `${at}: nothing but the row stands above the candles`);
      assert.ok(plain.gap <= 8, `${at}: the candles start ${plain.gap} px under the row`);
      for (const word of ["Indicators", "Draw", "Tools"]) assert.ok(plain.labels.includes(word) || plain.labels.some((l) => l.startsWith(word)), `${at}: ${word} is in the row (${plain.labels.join(" | ")})`);
      assert.equal(plain.toolsOver, false, `${at}: the tools are not open on their own`);
      assert.ok(plain.candles >= (size[1] === 720 ? 260 : 300), `${at}: the candles are ${plain.candles} px`);
      assert.equal(await hscroll(), 0, `${at}: no horizontal scroll`);
      console.log(`# ${at}: candles ${plain.candles} px, the row ${plain.height} px`);
      await shot(`${preset}-${size[0]}x${size[1]}-plain`);

      // a working Smart Maker is on the market: the chart's panel is the same
      await startTask();
      const working = await toolbar();
      assert.equal(working.candles, plain.candles, `${at}: a running task takes nothing from the candles`);

      // a drawing selected: still one row, the candles keep their height (within 2 px), the panel floats over their lower edge
      await drawALine(preset);
      const drawn = await toolbar();
      assert.equal(drawn.count, 1, `${at}: still one toolbar`);
      assert.equal(drawn.rows, 1, `${at}: still one row above the candles with a drawing selected`);
      assert.deepEqual(drawn.foreign, [], `${at}: the panel of the drawing is not above the candles`);
      assert.ok(Math.abs(drawn.candles - plain.candles) <= 2, `${at}: the candles were ${plain.candles} px and are ${drawn.candles} px with a drawing selected`);
      assert.ok(drawn.candles >= (size[1] === 720 ? 260 : 300), `${at}: ${drawn.candles} px with a task and a drawing`);
      const inside = await desk.page.evaluate(() => {
        const panel = document.querySelector("[data-draw-panel]").getBoundingClientRect();
        const chart = document.querySelector("[data-chart-market]").getBoundingClientRect();
        return { top: panel.top - chart.top, bottom: chart.bottom - panel.bottom, share: panel.height / chart.height, left: panel.left - chart.left, right: chart.right - panel.right };
      });
      assert.ok(inside.top >= 0 && inside.bottom >= 0 && inside.left >= 0 && inside.right >= 0, `${at}: the panel of the drawing lies inside the chart: ${JSON.stringify(inside)}`);
      assert.ok(inside.share <= 0.45, `${at}: the panel takes ${(inside.share * 100).toFixed(0)} % of the chart`);
      assert.equal(await hscroll(), 0, `${at}: no horizontal scroll with a drawing selected`);
      console.log(`# ${at}: candles ${drawn.candles} px with a task and a drawing, its panel ${(inside.share * 100).toFixed(0)} % of the chart`);
      await shot(`${preset}-${size[0]}x${size[1]}-drawing`);
      assert.deepEqual(errors(), [], `${at}: no console error`);
    });
  }
}

test("the classic page: the candles stay at 260 px or more at 1280x720 (300 plain), plain, beside a running task and with a drawing selected", { skip }, async () => {
  await openLayout("classic", [1280, 720]);
  const plain = await candles();
  assert.ok(plain >= 300, `plain: ${plain} px`);
  await startTask();
  const working = await candles();
  assert.ok(working >= 260, `with a task: ${working} px`);
  await drawALine("classic");
  const drawn = await candles();
  assert.ok(drawn >= 260, `with a task and a drawing: ${drawn} px`);
  assert.ok(Math.abs(drawn - working) <= 2, `a drawing takes nothing from the candles (${working} -> ${drawn})`);
  assert.equal(await hscroll(), 0);
  assert.equal(await desk.page.evaluate(() => { const c = document.querySelector("[data-center-column]"); return c.scrollHeight - c.clientHeight; }), 0, "the centre column does not scroll");
  console.log(`# classic 1280x720: candles ${plain} px plain, ${working} px with a task, ${drawn} px with a task and a drawing`);
  await shot("classic-1280x720-drawing");
  assert.deepEqual(errors(), []);
});

test("the classic page at 1920x1080: the candles stay over 400 px with a task and a drawing", { skip }, async () => {
  await openLayout("classic", [1920, 1080]);
  await startTask();
  await drawALine("classic");
  const drawn = await candles();
  assert.ok(drawn >= 400, `${drawn} px`);
  assert.deepEqual(errors(), []);
});

// ---- 2. the menus of the row

for (const size of SIZES) {
  for (const preset of ["clean", "scalper"]) {
    test(`${preset} ${size[0]}x${size[1]}: Draw lists every tool and arms the one picked; Indicators and Tools open and close; the arrows move, Enter picks, Esc closes`, { skip }, async () => {
      await openLayout(preset, size);
      const at = `${preset} ${size[0]}x${size[1]}`;
      // Draw
      await openMenu("draw");
      const rows = await desk.page.evaluate(() => [...document.querySelectorAll('[data-strip-menu-list="draw"] [role^="menuitem"]')].map((b) => b.dataset.drawTool ?? b.dataset.analysisTool));
      assert.deepEqual(rows, ["hline", "trend", "channel", "rect", "measure", "note", "fib", "fibext", "long", "short", "avwap", "frvp"], `${at}: every drawing tool is in the menu`);
      assert.equal((await active()).tool, "hline", `${at}: the keyboard is on the first tool when the menu opens`);
      await shot(`${preset}-${size[0]}x${size[1]}-draw-menu`);
      await key("ArrowDown");
      assert.equal((await active()).tool, "trend", `${at}: the arrow moves to the next tool`);
      await key("End");
      assert.equal((await active()).analysis, "frvp", `${at}: End goes to the last`);
      await key("Home");
      assert.equal((await active()).tool, "hline", `${at}: Home goes to the first`);
      await key("ArrowUp");
      assert.equal((await active()).analysis, "frvp", `${at}: the arrows go round`);
      await key("ArrowDown");
      await key("ArrowDown");
      await key("Enter");
      assert.equal(await menuOpen("draw"), false, `${at}: a pick closes the menu`);
      assert.equal(await desk.text("[data-strip-armed]").then((t) => /^Trendline:/.test(t)), true, `${at}: Enter armed the trendline: ${await desk.text("[data-strip-armed]")}`);
      // the armed tool is ticked when the menu is open again; a second pick lets go of it
      await openMenu("draw");
      assert.equal(await desk.page.evaluate(() => document.querySelector('[data-strip-menu-list="draw"] [data-draw-tool="trend"]').getAttribute("aria-checked")), "true", `${at}: the armed tool is ticked`);
      await key("Escape");
      assert.equal(await menuOpen("draw"), false, `${at}: Esc closes the menu`);
      assert.ok(await desk.exists("[data-strip-armed]"), `${at}: and leaves the tool armed`);
      // an analysis tool, and a pick with the mouse
      await openMenu("draw");
      await desk.page.click(() => document.querySelector('[data-strip-menu-list="draw"] [data-analysis-tool="avwap"]'));
      await desk.page.waitFor(() => /^Anchored VWAP|^AVWAP/i.test(document.querySelector("[data-strip-armed]")?.textContent ?? ""), { what: "the anchored VWAP to be armed" });
      // a second pick of the same tool lets go of it
      await openMenu("draw");
      assert.equal(await desk.page.evaluate(() => document.querySelector('[data-strip-menu-list="draw"] [data-analysis-tool="avwap"]').getAttribute("aria-checked")), "true", `${at}: the anchored VWAP is ticked`);
      await desk.page.click(() => document.querySelector('[data-strip-menu-list="draw"] [data-analysis-tool="avwap"]'));
      await desk.page.waitFor(() => document.querySelector("[data-strip-armed]") === null, { what: "the second pick to let go of the tool" });

      // Indicators: a row ticks and unticks, the menu stays for the next one, Esc closes it
      await openMenu("indicators");
      assert.ok((await desk.page.evaluate(() => document.querySelectorAll('[data-strip-menu-list="indicators"] [role="menuitemcheckbox"]').length)) >= 5, `${at}: the indicators are listed`);
      const first = await desk.page.evaluate(() => document.querySelector('[data-strip-menu-list="indicators"] [role="menuitemcheckbox"]').getAttribute("aria-checked"));
      await key("Enter");
      assert.notEqual(await desk.page.evaluate(() => document.querySelector('[data-strip-menu-list="indicators"] [role="menuitemcheckbox"]').getAttribute("aria-checked")), first, `${at}: Enter toggled the first indicator`);
      assert.equal(await menuOpen("indicators"), true, `${at}: the menu stays open for the next choice`);
      await key("Enter");
      await key("Escape");
      assert.equal(await menuOpen("indicators"), false, `${at}: Esc closes Indicators`);

      // Tools: opens over the chart and takes no room from the candles; Esc closes it
      const before = await toolbar();
      await desk.page.click(() => document.querySelector("[data-chart-tools-toggle]"));
      await desk.page.waitFor(() => document.querySelector("[data-chart-tools-over]") !== null, { what: "the tools" });
      const open = await toolbar();
      assert.equal(open.candles, before.candles, `${at}: the tools take nothing from the candles`);
      assert.equal(open.count, 1, `${at}: and are no second toolbar`);
      assert.equal(open.rows, 1, `${at}: nothing is pushed above the candles by the tools`);
      assert.equal(await desk.page.evaluate(() => document.querySelector("[data-chart-tools-toggle]").getAttribute("aria-pressed")), "true");
      assert.equal(await desk.count("[data-chart-tools-over] [data-draw-group]"), 0, `${at}: the drawing tools are in the Draw menu, not here`);
      for (const group of ["[data-overlay-group]", "[data-pane-group]", "[data-flow-group]", "[data-studies-button]"]) assert.ok(await desk.exists(`[data-chart-tools-over] ${group}`), `${at}: ${group} is in the tools`);
      // the move into the tools waits one frame (popFocus.ts: a popover placed in a layout effect is hidden until then): the test waits for that frame too
      await desk.page.waitFor(() => document.activeElement?.closest("[data-chart-tools-over]") != null, { what: `${at}: the keyboard in the tools when they open`, timeout: 4000 });
      await shot(`${preset}-${size[0]}x${size[1]}-tools`);
      // the arrows go from button to button
      await desk.page.evaluate(() => document.querySelector("[data-chart-tools-over] button").focus());
      const one = await desk.page.evaluate(() => document.activeElement.textContent);
      await key("ArrowRight");
      const two = await desk.page.evaluate(() => document.activeElement.textContent);
      assert.notEqual(one, two, `${at}: an arrow moved from ${one} to ${two}`);
      await key("Escape");
      await desk.page.waitFor(() => document.querySelector("[data-chart-tools-over]") === null, { what: "Esc to close the tools" });
      assert.equal(await desk.page.evaluate(() => document.querySelector("[data-chart-tools-toggle]").getAttribute("aria-pressed")), "false");
      assert.equal(await desk.page.evaluate(() => document.activeElement?.hasAttribute("data-chart-tools-toggle")), true, `${at}: the keyboard goes back to the Tools button`);
      assert.deepEqual(errors(), [], `${at}: no console error`);
    });
  }
}

// ---- 5. the preset switch

for (const size of SIZES) {
  test(`${size[0]}x${size[1]}: the three presets are one control of equal segments; switching them raises no error and no horizontal scroll`, { skip }, async () => {
    await openLayout("clean", size);
    const at = `${size[0]}x${size[1]}`;
    const widths = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-workspace-bar] [data-cockpit-switch] button")].map((b) => Math.round(b.getBoundingClientRect().width * 10) / 10));
    const labels = await desk.page.evaluate(() => [...document.querySelectorAll("[data-workspace-bar] [data-cockpit-switch] button")].map((b) => b.textContent.trim()));
    assert.deepEqual(labels, ["Clean", "Scalper", "Orderflow"], `${at}: the three presets, in this order`);
    const w = await widths();
    assert.ok(Math.max(...w) - Math.min(...w) <= 2, `${at}: segment widths ${w.join(", ")}`);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-workspace-bar] [data-cockpit-mode=clean]").getAttribute("aria-pressed")), "true");
    for (const next of ["scalper", "orderflow", "clean", "orderflow", "scalper"]) {
      await desk.page.click((m) => document.querySelector(`[data-workspace-bar] [data-cockpit-mode="${m}"]`), next);
      await desk.page.waitFor((m) => document.querySelector("[data-workspace-name]")?.dataset.workspaceName.toLowerCase() === m && document.querySelector("[data-chart-toolbar]") !== null, { args: [next], what: `the ${next} workspace` });
      await desk.run(2);
      await desk.settled();
      assert.equal(await hscroll(), 0, `${at}: no horizontal scroll in ${next}`);
      const row = await toolbar();
      assert.equal(row.count, 1, `${at}: one toolbar in ${next}`);
      assert.equal(row.rows, 1, `${at}: one row in ${next}`);
      const after = await widths();
      assert.ok(Math.max(...after) - Math.min(...after) <= 2, `${at}: segment widths in ${next}: ${after.join(", ")}`);
    }
    // Layouts is a menu button with a caret, Add panel a quiet button; the workspace's name is level 1, the count level 3
    const bar = await desk.page.evaluate(() => {
      const root = document.querySelector("[data-workspace-bar]");
      const layouts = root.querySelector("[data-layouts-button]");
      const add = root.querySelector("[data-add-panel]");
      const name = root.querySelector("[data-workspace-name]");
      const color = (el) => getComputedStyle(el).color;
      const count = [...root.querySelectorAll("span")].find((el) => /panels?$/.test(el.textContent.trim()) && el.children.length === 0);
      return { caret: layouts.querySelector("svg") !== null, expanded: layouts.getAttribute("aria-haspopup"), addGhost: add.classList.contains("btn-ghost"), addText: add.textContent.trim(), name: color(name), count: count ? color(count) : null, nameWeight: getComputedStyle(name).fontWeight };
    });
    assert.equal(bar.caret, true, `${at}: Layouts has a caret`);
    assert.equal(bar.expanded, "menu");
    assert.equal(bar.addGhost, true, `${at}: Add panel is a quiet button`);
    assert.match(bar.addText, /Add panel/i);
    assert.equal(bar.name, "rgb(255, 255, 255)", `${at}: the workspace's name is level 1`);
    assert.ok(Number(bar.nameWeight) >= 600);
    assert.equal(bar.count, "rgb(131, 145, 166)", `${at}: the panel count is level 3`);
    await shot(`bar-${at}`);
    assert.deepEqual(errors(), [], `${at}: no console error`);
  });
}

// ---- 6. the workspace bar and the panel title bars

for (const size of SIZES) {
  test(`${size[0]}x${size[1]}: the workspace bar and every panel title bar are whole: nothing clipped, one height, one caption style, three icon buttons of one size with a tooltip each`, { skip }, async () => {
    const at = `${size[0]}x${size[1]}`;
    for (const preset of PRESETS) {
      await openLayout(preset, size);
      const facts = await desk.page.evaluate(() => {
        const bar = document.querySelector("[data-workspace-bar]");
        const barKids = [...bar.querySelectorAll("button, [data-workspace-name]")].map((el) => el.getBoundingClientRect());
        const bb = bar.getBoundingClientRect();
        const headers = [...document.querySelectorAll("[data-ws-header]")].map((header) => {
          const r = header.getBoundingClientRect();
          const tabs = header.querySelector('[role="tablist"]');
          const buttons = [...header.querySelectorAll("[data-ws-btn]")];
          const sizes = buttons.map((b) => `${Math.round(b.getBoundingClientRect().width)}x${Math.round(b.getBoundingClientRect().height)}`);
          return {
            panel: header.closest("[data-ws-frame]").dataset.panelKind,
            height: Math.round(r.height),
            whole: header.scrollWidth <= header.clientWidth + 1 && tabs.scrollWidth <= tabs.clientWidth + 1,
            caption: [...header.querySelectorAll("[data-ws-tab] .panel-title")].length === header.querySelectorAll("[data-ws-tab]").length,
            sizes,
            tips: buttons.every((b) => (b.title ?? "").length > 3 && (b.getAttribute("aria-label") ?? "").length > 3),
            kinds: buttons.map((b) => b.dataset.wsBtn),
          };
        });
        return { barWhole: bar.scrollWidth <= bar.clientWidth + 1, barKidsInside: barKids.every((r) => r.left >= bb.left - 1 && r.right <= bb.right + 1 && r.top >= bb.top - 1 && r.bottom <= bb.bottom + 1), headers, barHeight: Math.round(bb.height) };
      });
      const where = `${at} ${preset}`;
      assert.equal(facts.barWhole, true, `${where}: the workspace bar is whole`);
      assert.equal(facts.barKidsInside, true, `${where}: everything in the workspace bar is inside it`);
      assert.ok(facts.barHeight <= 40, `${where}: the bar is ${facts.barHeight} px tall`);
      assert.ok(facts.headers.length >= 5, `${where}: the panels are there`);
      const heights = new Set(facts.headers.map((h) => h.height));
      assert.equal(heights.size, 1, `${where}: one title bar height (${[...heights].join(", ")})`);
      for (const header of facts.headers) {
        assert.equal(header.whole, true, `${where}: the ${header.panel} title bar is whole`);
        assert.equal(header.caption, true, `${where}: the ${header.panel} caption is a .panel-title`);
        assert.deepEqual(header.kinds, ["pop", "maximise", "close"], `${where}: ${header.panel} has the three buttons`);
        assert.equal(new Set(header.sizes).size, 1, `${where}: the ${header.panel} buttons are of one size (${header.sizes.join(", ")})`);
        assert.equal(header.tips, true, `${where}: each ${header.panel} button has a tooltip and a name`);
      }
      assert.equal(new Set(facts.headers.flatMap((h) => h.sizes)).size, 1, `${where}: the buttons of every title bar are of one size`);
    }
    // a hover shows on a title bar's button, and the keyboard's ring is the accent
    await openLayout("clean", size);
    const target = await desk.page.evaluate(() => {
      const r = document.querySelector('[data-ws-frame][data-panel-kind="chart"] [data-ws-btn="maximise"]').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: target.x, y: target.y });
    await desk.page.waitFor(() => getComputedStyle(document.querySelector('[data-ws-frame][data-panel-kind="chart"] [data-ws-btn="maximise"]')).backgroundColor !== "rgba(0, 0, 0, 0)", { what: "the hover to show" });
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
    await desk.page.evaluate(() => document.querySelector('[data-ws-frame][data-panel-kind="chart"] [data-ws-btn="maximise"]').focus());
    await key("Tab");
    const ring = await desk.page.evaluate(() => {
      const el = document.activeElement;
      // v1.2.3 (design review DR-01): one focus ring for every control, the look's `focus` token (it was this button's own accent ring)
      const token = getComputedStyle(document.documentElement).getPropertyValue("--k-focus").trim().split(/[\s,]+/).join(", ");
      return { is: el?.dataset?.wsBtn ?? null, style: getComputedStyle(el).outlineStyle, color: getComputedStyle(el).outlineColor, token: `rgb(${token})` };
    });
    assert.equal(ring.is, "close", "Tab went to the next button");
    assert.notEqual(ring.style, "none", "the focused button has a ring");
    assert.equal(ring.color, ring.token, "the ring is the focus token's colour");
    assert.deepEqual(errors(), []);
  });
}

// ---- 7. the dialogs and the menus of the workspace

/** every `.modal` on the page, and whether the one we asked for is one of them */
const modals = () => desk.page.evaluate(() => [...document.querySelectorAll(".modal")].map((m) => m.dataset.wsDialog ?? m.getAttribute("aria-label")));

for (const size of SIZES) {
  test(`${size[0]}x${size[1]}: the layouts manager, Save As and the reset are the shared dialog: one .modal, Esc and the veil close it, Cancel left of the main button, no nested vertical scrollbar, an empty state`, { skip }, async () => {
    const at = `${size[0]}x${size[1]}`;
    await openLayout("clean", size);
    // the menu lists the saved layouts once the desk has answered, and its buttons move down with them: a press waits for the list it expects
    const open = async (what, saved = 0) => {
      await desk.page.click(() => document.querySelector("[data-layouts-button]"));
      await desk.page.waitFor((n) => document.querySelector("[data-layouts-menu]") !== null && document.querySelectorAll("[data-layouts-menu] [data-layout-row]").length === n && !/Loading the saved layouts/.test(document.querySelector("[data-layouts-menu]").innerText), { args: [saved], what: "the Layouts menu with its saved layouts" });
      await desk.settled();
      await desk.page.click((w) => document.querySelector(w), what);
    };
    const gone = (what) => desk.page.waitFor(() => document.querySelector(".modal") === null, { what });
    // the manager with nothing saved: an empty state with its one next step
    await open("[data-layouts-manage]");
    await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="manager"]') !== null, { what: "the manager" });
    assert.deepEqual(await modals(), ["manager"], `${at}: one dialog`);
    assert.ok(await desk.exists('[data-ws-dialog="manager"] [data-empty-state="layouts"]'), `${at}: an empty state when nothing is saved`);
    assert.match(await desk.text('[data-ws-dialog="manager"] [data-empty-state="layouts"]'), /No saved layouts yet/);
    await shot(`layouts-manager-empty-${at}`);
    await key("Escape");
    await gone("Esc to close the manager");
    // twelve layouts: the body scrolls, once; header and foot stay; nothing inside scrolls on its own
    for (let i = 1; i <= 12; i += 1) await desk.post("/api/layouts/save", { name: `Layout ${String(i).padStart(2, "0")}`, layout: { v: 2, workspace: captureWorkspace(presetWorkspace(i % 2 ? "scalper" : "orderflow")) } });
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().layouts.list().layouts.length === 12, { what: "the saved layouts" });
    await open("[data-layouts-manage]", 12);
    await desk.page.waitFor(() => document.querySelectorAll("[data-manager-row]").length === 12, { what: "the rows" });
    await desk.settled();
    const scrolling = await scrollersOf('[data-ws-dialog="manager"]');
    assert.deepEqual(scrolling.nested, [], `${at}: no scroller inside a scroller: ${scrolling.names.join(", ")}`);
    assert.ok(scrolling.count <= 1, `${at}: at most one scroller in the dialog: ${scrolling.names.join(", ")}`);
    const frame = await desk.page.evaluate(() => {
      const modal = document.querySelector('[data-ws-dialog="manager"]').getBoundingClientRect();
      const head = document.querySelector('[data-ws-dialog="manager"] .modal-hd').getBoundingClientRect();
      const foot = document.querySelector('[data-ws-dialog="manager"] .modal-ft').getBoundingClientRect();
      return { fits: modal.top >= 0 && modal.bottom <= innerHeight + 1 && modal.left >= 0 && modal.right <= innerWidth + 1, headIn: head.top >= modal.top - 1 && head.bottom <= innerHeight, footIn: foot.bottom <= innerHeight + 1, hscroll: document.querySelector('[data-ws-dialog="manager"]').scrollWidth - document.querySelector('[data-ws-dialog="manager"]').clientWidth };
    });
    assert.equal(frame.fits, true, `${at}: the dialog is inside the window`);
    assert.equal(frame.footIn, true, `${at}: its foot is on screen`);
    assert.ok(frame.hscroll <= 1, `${at}: no sideways scroll`);
    // the rows are of one style: the same buttons in the same order
    const rows = await desk.page.evaluate(() => [...document.querySelectorAll("[data-manager-row]")].map((row) => [...row.querySelectorAll("button")].map((b) => b.textContent.trim()).join("|")));
    assert.equal(new Set(rows).size, 1, `${at}: every row has the same buttons: ${[...new Set(rows)].join(" ; ")}`);
    await shot(`layouts-manager-${at}`);
    // the veil closes it
    await desk.page.mouse("mouseMoved", 6, 6);
    await desk.page.mouse("mousePressed", 6, 6);
    await desk.page.mouse("mouseReleased", 6, 6);
    await gone("the veil to close the manager");
    // Save As: Cancel stands left of the main button; Esc and Cancel close it
    await open("[data-layouts-manage]", 12);
    await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="manager"]') !== null);
    await desk.page.click(() => document.querySelector("[data-manager-save-as]"));
    await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="save"]') !== null, { what: "Save As" });
    assert.deepEqual(await modals(), ["save"], `${at}: one dialog at a time`);
    const order = await desk.page.evaluate(() => {
      const foot = [...document.querySelectorAll('[data-ws-dialog="save"] .modal-ft button')];
      return { names: foot.map((b) => b.textContent.trim()), xs: foot.map((b) => b.getBoundingClientRect().left), focus: document.activeElement?.hasAttribute("data-ws-save-name") };
    });
    assert.deepEqual(order.names, ["Cancel", "Save"], `${at}: Cancel, then the main button`);
    assert.ok(order.xs[0] < order.xs[1], `${at}: Cancel is on the left`);
    assert.equal(order.focus, true, `${at}: the name field has the keyboard`);
    await shot(`layouts-save-${at}`);
    await desk.typeInto("[data-ws-save-name]", "Layout 03");
    await desk.page.waitFor(() => document.querySelector("[data-ws-save]").textContent.trim() === "Replace", { what: "the button to say Replace" });
    // a replacement asks first: the question alone, Cancel left of Replace, and Esc gives the name back
    await desk.page.click(() => document.querySelector("[data-ws-save]"));
    await desk.page.waitFor(() => document.querySelector('.modal[aria-label="Replace layout"]') !== null, { what: "the question" });
    assert.deepEqual(await modals(), ["Replace layout"], `${at}: the question is the one dialog`);
    const ask = await desk.page.evaluate(() => [...document.querySelectorAll(".modal-ft button")].map((b) => [b.textContent.trim(), b.getBoundingClientRect().left]));
    assert.deepEqual(ask.map((a) => a[0]), ["Cancel", "Replace"]);
    assert.ok(ask[0][1] < ask[1][1], `${at}: Cancel is left of Replace`);
    await key("Escape");
    await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="save"]') !== null && document.querySelector('.modal[aria-label="Replace layout"]') === null, { what: "the Save As dialog back" });
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ws-save-name]").value), "Layout 03", `${at}: the typed name is kept`);
    await key("Escape");
    await gone("Esc to close Save As");
    // the reset is a question too
    await open("[data-layouts-reset]", 12);
    await desk.page.waitFor(() => document.querySelector('.modal[aria-label="Reset to factory"]') !== null, { what: "the reset question" });
    const reset = await desk.page.evaluate(() => [...document.querySelectorAll(".modal-ft button")].map((b) => b.textContent.trim()));
    assert.deepEqual(reset, ["Cancel", "Reset to CLASSIC"], `${at}: Cancel, then the main button`);
    await key("Escape");
    await gone("Esc to close the reset question");
    assert.equal(await desk.exists("[data-workspace]"), true, `${at}: Cancel left the workspace as it was`);
    assert.deepEqual(errors(), [], `${at}: no console error`);
  });
}

test("the Layouts menu and the Add panel menu take the arrow keys: the arrows move, Enter picks, Esc closes and gives the keyboard back to the button", { skip }, async () => {
  await openLayout("clean", [1280, 720]);
  // Layouts: the name field has the keyboard, the arrows go down the rows
  await desk.page.click(() => document.querySelector("[data-layouts-button]"));
  await desk.page.waitFor(() => document.querySelector("[data-layouts-menu]") !== null, { what: "the Layouts menu" });
  assert.equal(await desk.page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Layout name");
  await key("ArrowDown");
  const first = await desk.page.evaluate(() => ({ role: document.activeElement.getAttribute("role"), choice: document.activeElement.dataset.workspaceChoice }));
  assert.equal(first.role, "menuitem");
  assert.equal(first.choice, "Classic", "the first row of the menu");
  await key("ArrowDown");
  assert.equal(await desk.page.evaluate(() => document.activeElement.dataset.workspaceChoice), "Clean");
  // Enter picks: Scalper becomes the workspace
  await key("ArrowDown");
  await key("ArrowDown");
  assert.equal(await desk.page.evaluate(() => document.activeElement.dataset.workspaceChoice), "Orderflow");
  await key("ArrowUp");
  assert.equal(await desk.page.evaluate(() => document.activeElement.dataset.workspaceChoice), "Scalper");
  await key("Enter");
  await desk.page.waitFor(() => document.querySelector("[data-layouts-menu]") === null && document.querySelector("[data-workspace-name]")?.dataset.workspaceName === "Scalper", { what: "the Scalper workspace" });
  // Esc closes the menu wherever the keyboard is, and the keyboard is on the button again
  await desk.page.click(() => document.querySelector("[data-layouts-button]"));
  await desk.page.waitFor(() => document.querySelector("[data-layouts-menu]") !== null);
  await key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-layouts-menu]") === null, { what: "Esc to close the menu" });
  assert.equal(await desk.page.evaluate(() => document.activeElement?.hasAttribute("data-layouts-button")), true, "the keyboard is back on the Layouts button");
  // Add panel
  await desk.page.click(() => document.querySelector("[data-add-panel]"));
  await desk.page.waitFor(() => document.querySelector("[data-add-panel-menu]") !== null, { what: "the Add panel menu" });
  assert.equal(await desk.page.evaluate(() => document.activeElement?.dataset.addKind), "chart", "the keyboard is on the first kind");
  await key("ArrowDown");
  const second = await desk.page.evaluate(() => document.activeElement.dataset.addKind);
  assert.notEqual(second, "chart", "an arrow moved on");
  await key("End");
  assert.notEqual(await desk.page.evaluate(() => document.activeElement.dataset.addKind), second, "End goes to the last kind");
  await key("Home");
  assert.equal(await desk.page.evaluate(() => document.activeElement.dataset.addKind), "chart");
  await key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-add-panel-menu]") === null, { what: "Esc to close the menu" });
  assert.equal(await desk.page.evaluate(() => document.activeElement?.hasAttribute("data-add-panel")), true, "the keyboard is back on the Add panel button");
  // Enter picks a kind: the Rules panel is added
  await desk.page.click(() => document.querySelector("[data-add-panel]"));
  await desk.page.waitFor(() => document.querySelector("[data-add-panel-menu]") !== null);
  await desk.page.evaluate(() => document.querySelector('[data-add-kind="rules"]').focus());
  await key("Enter");
  await desk.page.waitFor(() => document.querySelector('[data-ws-frame][data-panel-kind="rules"]') !== null && document.querySelector("[data-add-panel-menu]") === null, { what: "the Rules panel" });
  // the menus are the elevated surface with the stronger border
  await desk.page.click(() => document.querySelector("[data-add-panel]"));
  await desk.page.waitFor(() => document.querySelector("[data-add-panel-menu]") !== null);
  const surface = await desk.page.evaluate(() => {
    const cs = getComputedStyle(document.querySelector("[data-add-panel-menu]"));
    return { bg: cs.backgroundColor, border: cs.borderTopColor, radius: cs.borderTopLeftRadius };
  });
  assert.deepEqual(surface, { bg: "rgb(19, 26, 38)", border: "rgb(44, 57, 76)", radius: "4px" }, "elevated, border-line-strong, the control radius");
  await key("Escape");
  assert.deepEqual(errors(), []);
});
