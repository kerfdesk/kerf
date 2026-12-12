// v1.2.3, one focus language (design review DR-01, DR-02, DR-17). Before: three looks (a themed 1 px grey ring on .btn / .tab / .seg, the sky ring of a field, the
// browser's own white `auto` ring on everything else), the bottom panel's tab strip drew its ring outside its tabs and its `overflow-hidden` cut it to two slivers,
// and `--k-focus`, the token made for the ring, was used by none of them. Now one rule at the end of src/index.css gives every control the keyboard reaches the
// ring of that token, 2 px wide, outside the control or (where a parent clips) inside it.
//
// This test walks the desk with real Tab key presses, over the screens the audit's tours open (the classic page and a workspace with positions and orders, every
// bottom tab, Setup, the popovers and menus of the header), in the default look and in two palettes, and at every stop asks the page:
//   - the control wears an outline that is not the browser's `auto`, at least 2 px wide, in the colour of the look's `--k-focus` token; or it is a text field,
//     which keeps its own ring (an accent border and a 2 px glow in the accent colour);
//   - the ring is not clipped: no ancestor that clips (overflow other than visible) and no edge of the window cuts the box the ring is drawn in.
// Plus a source check (no browser): no component names a ring of its own (`focus-visible:outline-<colour or width>`, `focus-visible:ring`, a `focus-visible:shadow`).
// Needs Chrome, Chromium or Edge for the walk. Every test fails on any pageerror / console.error.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { skip, startDesk } from "./desk-page.mjs";
import { PALETTES } from "../src/theme/palettes.ts";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(UI, "src");

// ---------------------------------------------------------------- the source check

function sourceFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

// the Connect Wallet wizard's card buttons keep the ring they had (the wizard is a screen of its own, edited elsewhere in this release)
const OWN_RING_ALLOWED = new Set(["components/wizard/steps.tsx"]);

test("no component draws a focus ring of its own: the rule of src/index.css is the only one (an offset to draw it inside is the one thing a class may say)", () => {
  const own = [];
  for (const file of sourceFiles(SRC)) {
    const rel = path.relative(SRC, file).replace(/\\/g, "/");
    if (OWN_RING_ALLOWED.has(rel)) continue;
    readFileSync(file, "utf8")
      .split(/\r?\n/)
      .forEach((line, i) => {
        for (const m of line.matchAll(/(?:^|[\s"'`])(?:group-)?focus(?:-visible|-within)?:(outline-(?!none\b|offset|-)\S+|-?outline-(?!offset)\S+|ring\S*|shadow\S*)/g)) {
          if (/^outline-(none|offset)/.test(m[1])) continue;
          own.push(`${rel}:${i + 1}: ${m[0].trim()}`);
        }
      });
  }
  assert.deepEqual(own, [], "a ring of its own in a component");
  const css = readFileSync(path.join(SRC, "index.css"), "utf8");
  assert.deepEqual([...css.matchAll(/^\s*[^\n{]*:focus-visible[^{]*\{[^}]*\boutline(?:-color|-width|-style)?\s*:[^}]*\}/gm)].map((m) => m[0].trim().split("\n")[0]).filter((l) => !/^:where\(/.test(l)), [], "index.css has no per-class focus ring besides the base rule");
  assert.match(css, /outline: 2px solid rgb\(var\(--k-focus\)\);/, "the one rule is 2 px in the focus token");
});

// ---------------------------------------------------------------- the walk

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-focus-ring");
});

after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** a real Tab through the protocol */
async function tab(shift = false) {
  const base = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 };
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

/** Runs in the page: what the focused control looks like, and whether its ring is cut. */
function inspect(recheck) {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  const known = (window.__stops ??= new WeakSet());
  const again = !recheck && known.has(el);
  known.add(el);
  const root = getComputedStyle(document.documentElement);
  const channels = (name) => root.getPropertyValue(name).trim().split(/[\s,]+/).join(", ");
  const cs = getComputedStyle(el);
  const hook = [...el.attributes].filter((a) => /^data-/.test(a.name)).map((a) => a.name).slice(0, 2).join(" ");
  const text = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("title") || el.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim().slice(0, 28);
  const id = `${el.tagName.toLowerCase()}${el.getAttribute("role") ? `[${el.getAttribute("role")}]` : ""}${hook ? ` ${hook}` : ""} "${text}"`;
  const textField = el.matches('textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="file"]):not([type="button"]):not([type="submit"]), select.field, button.field');
  const out = { id, again, field: textField, problems: [] };
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) {
    out.problems.push("a stop with no box (hidden or zero size)");
    return out;
  }
  let ring = rect;
  if (textField) {
    // the field's own ring: an accent border and a 2 px glow in the accent colour, on the field or on the frame that holds it
    const frame = el.closest(".field-box") ?? el;
    const f = getComputedStyle(frame);
    const accent = channels("--k-accent");
    const okBorder = f.borderColor === `rgb(${accent})` || f.borderBottomColor === `rgb(${accent})`;
    const okGlow = f.boxShadow.includes(`rgba(${accent}`) && /\b2px\b/.test(f.boxShadow);
    if (!okBorder || !okGlow) out.problems.push(`a field without its ring (border ${f.borderColor}, shadow ${f.boxShadow})`);
    ring = frame.getBoundingClientRect();
  } else {
    const width = parseFloat(cs.outlineWidth);
    const offset = parseFloat(cs.outlineOffset);
    const want = `rgb(${channels("--k-focus")})`;
    if (cs.outlineStyle === "auto" || cs.outlineStyle === "none") out.problems.push(`outline-style ${cs.outlineStyle}`);
    else {
      if (!(width >= 2)) out.problems.push(`outline ${width}px wide`);
      if (cs.outlineColor !== want) out.problems.push(`outline colour ${cs.outlineColor}, the token is ${want}`);
      const grow = Math.max(0, offset + width);
      ring = { left: rect.left - grow, top: rect.top - grow, right: rect.right + grow, bottom: rect.bottom + grow };
    }
  }
  // the ring's outer box against every box that clips it: the ancestors that hide overflow, and the window
  const box = { left: ring.left, top: ring.top, right: ring.right ?? ring.left + ring.width, bottom: ring.bottom ?? ring.top + ring.height };
  const tolerance = 0.6;
  const cuts = [];
  // a side counts only where the control itself is inside the clip: a block taller than its scroller (a code sample) is cut by the scroller, ring or none
  const against = (name, c) => {
    if (box.left < c.left - tolerance && rect.left >= c.left - tolerance) cuts.push(`${name} cuts ${Math.round(c.left - box.left)} px at the left`);
    if (box.top < c.top - tolerance && rect.top >= c.top - tolerance) cuts.push(`${name} cuts ${Math.round(c.top - box.top)} px at the top`);
    if (box.right > c.right + tolerance && rect.right <= c.right + tolerance) cuts.push(`${name} cuts ${Math.round(box.right - c.right)} px at the right`);
    if (box.bottom > c.bottom + tolerance && rect.bottom <= c.bottom + tolerance) cuts.push(`${name} cuts ${Math.round(box.bottom - c.bottom)} px at the bottom`);
  };
  against("the window", { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight });
  let node = el;
  while (node && node !== document.documentElement && node !== document.body) {
    const position = getComputedStyle(node).position;
    if (position === "fixed") break;
    let up = node.parentElement;
    // an absolutely placed box is clipped by the boxes of its containing block and outside it, not by the ones between
    if (position === "absolute") while (up && up !== document.documentElement && getComputedStyle(up).position === "static") up = up.parentElement;
    if (!up || up === document.documentElement || up === document.body) break;
    const u = getComputedStyle(up);
    if (u.overflowX !== "visible" || u.overflowY !== "visible") {
      const r = up.getBoundingClientRect();
      const c = { left: r.left + up.clientLeft, top: r.top + up.clientTop, right: r.left + up.clientLeft + up.clientWidth, bottom: r.top + up.clientTop + up.clientHeight };
      if (u.overflowX === "visible") (c.left = -1e9), (c.right = 1e9);
      if (u.overflowY === "visible") (c.top = -1e9), (c.bottom = 1e9);
      against(`${up.tagName.toLowerCase()}${up.className && typeof up.className === "string" ? `.${up.className.split(/\s+/).slice(0, 3).join(".")}` : ""} (overflow ${u.overflowX}/${u.overflowY})`, c);
    }
    node = up;
  }
  if (cuts.length > 0) out.problems.push(`the ring is cut: ${cuts.slice(0, 2).join("; ")}`);
  return out;
}

/** Tabs from the current focus until a stop comes round again (or `max`), and returns the problems of every stop as "scene: stop: problem". */
async function walk(scene, { max = 240, from = null } = {}) {
  await desk.page.evaluate((selector) => {
    window.__stops = new WeakSet();
    if (selector) document.querySelector(selector)?.focus();
    else document.activeElement?.blur();
  }, from);
  const found = [];
  let lost = 0;
  let stops = 0;
  for (let i = 0; i < max; i += 1) {
    await tab();
    let info = await desk.page.evaluate(inspect);
    // a field's ring fades in (the desk's 120 ms transition on borders and shadows): look again once the page is still
    if (info !== null && info.problems.length > 0 && info.field) {
      await desk.settled();
      info = await desk.page.evaluate(inspect, true);
    }
    if (info === null) {
      lost += 1;
      if (lost >= 2) break;
      continue;
    }
    lost = 0;
    if (process.env.KERF_FOCUS_LOG) console.log(`  stop ${stops + 1} ${scene}: ${info.id}${info.again ? " (again)" : ""}`);
    if (info.again) break;
    stops += 1;
    for (const problem of info.problems) found.push(`${scene}: ${info.id}: ${problem}`);
  }
  return { found, stops };
}

const trade = async () => {
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 400 });
  await desk.run(8);
  await desk.post("/api/positions/stop", { coin: "HYPE", stop_pct: 2, tp_pct: 4 });
  await desk.post("/api/ladder/start", { coin: "HYPE", is_buy: true, orders: 3, start_bps: 20, end_bps: 80, total_usd: 150 });
  await desk.post("/api/alerts", { coin: "HYPE", px: 90, note: "breakout" });
  await desk.run(16);
};
const gotIt = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const applyPalette = async (id) => {
  const palette = PALETTES.find((p) => p.id === id);
  const canvas = palette.theme.colors.canvas;
  const wanted = [1, 3, 5].map((i) => parseInt(canvas.slice(i, i + 2), 16)).join(", ");
  await desk.page.evaluate((theme) => window.__KERF_SANDBOX__.post("/api/theme", { theme }), palette.theme);
  await desk.page.waitFor((value) => document.documentElement.style.getPropertyValue("--k-canvas") === value, { args: [wanted], what: `the palette ${id} applied` });
  await desk.frame();
};
const closeAll = async () => {
  await desk.key("Escape");
  await desk.dismissToasts();
};

/** the bottom panel's tabs, each walked from its strip on */
async function bottomTabs(scene) {
  const found = [];
  let stops = 0;
  for (const id of ["log", "orders", "positions", "alerts", "analytics", "desks", "rules"]) {
    const where = await desk.page.evaluate((tabId) => {
      const button = document.querySelector(`[data-bottom-panel] [role="tablist"] [data-tab="${tabId}"]`);
      return !button ? "none" : button.offsetParent !== null ? "strip" : "more";
    }, id);
    if (where === "none") continue;
    if (where === "strip") await desk.page.click((s) => document.querySelector(s), `[data-bottom-panel] [role="tablist"] [data-tab="${id}"]`);
    else {
      await desk.press("^More", '[data-bottom-panel] [role="tablist"]');
      await desk.page.waitFor(() => document.querySelector("[data-bottom-more-menu]") !== null, { what: "the More menu" });
      await desk.page.click((s) => document.querySelector(s), `[data-bottom-more-menu] [data-more-item="${id}"]`);
    }
    await desk.page.waitFor((tabId) => document.querySelector(`[data-bottom-panel] [role="tablist"] [data-tab="${tabId}"]`)?.getAttribute("aria-selected") === "true", { args: [id], what: `the ${id} tab` });
    await desk.run(2);
    const result = await walk(`${scene} bottom ${id}`, { max: 90, from: `[data-bottom-panel] [role="tablist"] [data-tab="${id}"]` });
    found.push(...result.found);
    stops += result.stops;
  }
  return { found, stops };
}

/** The stops without the ring, grouped by the kind of control and the fault, with one example each: a table of 150 rows is one line, not 150. */
function report(all) {
  const groups = new Map();
  for (const line of all) {
    const [scene, id, ...rest] = line.split(": ");
    const kind = id.replace(/ "[^"]*"$/, "");
    const problem = rest.join(": ").replace(/[0-9]+(\.[0-9]+)? px/g, "N px");
    const key = `${kind} | ${problem}`;
    const g = groups.get(key) ?? { n: 0, example: `${scene}: ${id}` };
    g.n += 1;
    groups.set(key, g);
  }
  return [...groups].map(([key, g]) => `${String(g.n).padStart(3)} x ${key}   e.g. ${g.example}`).join("\n  ");
}

// the desk of a clean profile opens on Smart Maker & Ladder (the ticket, the Book, the Pulse); with Labs on it opens on the Edge Radar
for (const labs of [false, true]) {
  test(`the classic page (Labs ${labs ? "on" : "off"}), every bottom tab, in the default look: every stop of Tab wears the ring of the focus token and none is cut`, { skip }, async () => {
    await desk.open({ width: 1600, height: 900, labs });
    await gotIt();
    await trade();
    const page = await walk("classic", { max: 320 });
    const tabs = await bottomTabs("classic");
    console.log(`focus ring: classic (Labs ${labs}) ${page.stops} stops, bottom tabs ${tabs.stops} stops`);
    assert.ok(page.stops >= 60, `the walk reached the page's controls (${page.stops} stops)`);
    assert.ok(tabs.stops >= 30, `and the bottom tabs' (${tabs.stops} stops)`);
    assert.deepEqual([...page.found, ...tabs.found], [], `stops without the ring\n  ${report([...page.found, ...tabs.found])}`);
    assert.deepEqual(errors(), [], "no console error");
  });
}

test("the Clean workspace with positions and orders: every stop wears the ring and none is cut (the positions table's cells, the panel tabs and buttons)", { skip }, async () => {
  const prefs = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace("clean")), name: null } } }) };
  await desk.open({ width: 1600, height: 900, labs: false, workspace: true, prefs });
  await gotIt();
  await trade();
  await desk.run(40);
  const result = await walk("clean", { max: 420 });
  console.log(`focus ring: clean ${result.stops} stops`);
  assert.ok(result.stops >= 80, `the walk reached the workspace's controls (${result.stops} stops)`);
  assert.deepEqual(result.found, [], `stops without the ring\n  ${report(result.found)}`);
  assert.deepEqual(errors(), [], "no console error");
});

test("Setup, its tabs, and the popovers and menus of the header: every stop wears the ring and none is cut", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, labs: true });
  await gotIt();
  await trade();
  const found = [];
  let stops = 0;
  // Setup: a dialog; Tab goes round it
  await desk.page.click(() => document.querySelector("header [data-setup-button]"));
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null, { what: "Setup" });
  for (const tabId of ["account", "feeds", "workspace", "risk", "hotkeys"]) {
    await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), tabId);
    await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [tabId], what: `Setup ${tabId}` });
    await desk.openDetails();
    const result = await walk(`setup ${tabId}`, { max: 130, from: `[data-setup-tab-button="${tabId}"]` });
    found.push(...result.found);
    stops += result.stops;
  }
  await closeAll();
  // the header's popovers and the ticket's leverage menu, each opened with the keyboard's own key on its button
  const menus = [
    ["layouts menu", "[data-layouts-button]"],
    ["leverage", "[data-leverage-button] > button"],
    ["desk health", "[data-desk-health]"],
  ];
  for (const [name, selector] of menus) {
    const there = await desk.page.evaluate((s) => document.querySelector(s) !== null, selector);
    if (!there) continue;
    await desk.page.evaluate((s) => document.querySelector(s).click(), selector);
    await desk.frame();
    const result = await walk(name, { max: 40, from: selector.split(",")[0] });
    found.push(...result.found);
    stops += result.stops;
    await closeAll();
  }
  console.log(`focus ring: setup and menus ${stops} stops`);
  assert.ok(stops >= 60, `the walk reached the dialogs' controls (${stops} stops)`);
  assert.deepEqual(found, [], `stops without the ring\n  ${report(found)}`);
  assert.deepEqual(errors(), [], "no console error");
});

for (const id of ["nord", "rose-pine"]) {
  test(`in the palette ${id} the ring is that palette's focus token, on the classic page and its bottom tabs`, { skip }, async () => {
    await desk.open({ width: 1600, height: 900, labs: false });
    await gotIt();
    await applyPalette(id);
    await trade();
    const page = await walk(`${id} classic`, { max: 200 });
    const tabs = await bottomTabs(id);
    const focus = PALETTES.find((p) => p.id === id).theme.colors.focus;
    const wanted = `rgb(${[1, 3, 5].map((i) => parseInt(focus.slice(i, i + 2), 16)).join(", ")})`;
    const seen = await desk.page.evaluate(() => {
      const el = document.querySelector("[data-bottom-panel] [role=tab]");
      el.focus();
      return getComputedStyle(document.documentElement).getPropertyValue("--k-focus").trim();
    });
    assert.equal(`rgb(${seen})`, wanted, "the page carries the palette's focus colour");
    assert.deepEqual([...page.found, ...tabs.found], [], `stops without the ring\n  ${report([...page.found, ...tabs.found])}`);
    assert.deepEqual(errors(), [], "no console error");
  });
}

test("the ring is told from the control it is on: the tab strip's ring lies inside the strip (it was cut to two slivers) and a disclosure and the leverage button wear it", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, labs: true });
  await gotIt();
  // the strip's first tab, reached by the keyboard (a script's focus() after a click does not count as a keyboard focus)
  await desk.page.evaluate(() => document.activeElement?.blur());
  for (let i = 0; i < 250; i += 1) {
    await tab();
    const on = await desk.page.evaluate(() => document.activeElement?.closest?.('[data-bottom-panel] [role="tablist"]') !== null && document.activeElement?.getAttribute("role") === "tab");
    if (on) break;
  }
  const rings = await desk.page.evaluate(() => {
    const tab = document.activeElement;
    if (tab?.getAttribute("role") !== "tab") return null;
    const list = tab.closest('[role="tablist"]');
    const t = tab.getBoundingClientRect();
    const l = list.getBoundingClientRect();
    const cs = getComputedStyle(tab);
    const offset = parseFloat(cs.outlineOffset);
    const width = parseFloat(cs.outlineWidth);
    const grow = Math.max(0, offset + width);
    return { width, offset, top: t.top - grow - l.top, bottom: l.bottom - (t.bottom + grow), overflow: getComputedStyle(list).overflowY, focusVisible: tab.matches(":focus-visible") };
  });
  assert.ok(rings, "Tab reached a tab of the bottom strip");
  assert.equal(rings.focusVisible, true, "the tab is focus-visible");
  assert.ok(rings.width >= 2, "2 px");
  assert.ok(rings.top >= -0.6 && rings.bottom >= -0.6, `the ring of a bottom tab stays inside its strip (${rings.top.toFixed(1)} / ${rings.bottom.toFixed(1)} px of room, strip overflow ${rings.overflow})`);
  // the others by name
  for (const [what, selector] of [
    ["the leverage button", "[data-leverage-button] > button"],
    ["a disclosure", "button[aria-expanded]"],
  ]) {
    const info = await desk.page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      el.focus();
      const cs = getComputedStyle(el);
      return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth), color: cs.outlineColor, visible: el.matches(":focus-visible") };
    }, selector);
    assert.ok(info, `${what} is on the page`);
    assert.equal(info.visible, true, `${what} takes a keyboard focus`);
    assert.ok(info.style === "solid" && info.width >= 2, `${what}: a solid ring of 2 px or more (${info.style} ${info.width}px)`);
  }
  assert.deepEqual(errors(), [], "no console error");
});

test("the leverage button hovers like every button: graphite, no accent border (DR-17)", { skip }, async () => {
  await desk.open({ width: 1600, height: 900, labs: true });
  await gotIt();
  const spot = await desk.page.evaluate(() => {
    const b = document.querySelector("[data-leverage-button] > button");
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: spot.x, y: spot.y });
  await desk.settled();
  const hovered = await desk.page.evaluate(() => {
    const b = document.querySelector("[data-leverage-button] > button");
    const root = getComputedStyle(document.documentElement);
    const rgb = (name) => `rgb(${root.getPropertyValue(name).trim().split(/[\s,]+/).join(", ")})`;
    const cs = getComputedStyle(b);
    return { hover: b.matches(":hover"), border: cs.borderTopColor, background: cs.backgroundColor, accent: rgb("--k-accent"), btnBorder: rgb("--k-ink-600"), btnBackground: rgb("--k-ink-750") };
  });
  assert.equal(hovered.hover, true, "the pointer is over the button");
  assert.notEqual(hovered.border, hovered.accent, "no accent border on hover");
  assert.equal(hovered.border, hovered.btnBorder, "the border of a hovered .btn");
  assert.equal(hovered.background, hovered.btnBackground, "the background of a hovered .btn");
});
