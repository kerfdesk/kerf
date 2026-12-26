// A theme on the page, in headless Chrome on the simulated core: Setup > Workspace > Appearance lists the default look and the six palettes, a click
// writes one (the sandbox keeps it in memory, as the real core keeps kerf-theme.toml) and the desk repaints in place with no reload (the DOM, the order
// book, the chart's canvases); Back to default undoes it; a file with a problem keeps the last good look and says which line is wrong; a theme that would
// be hard to read is applied and warned about, and CANCEL ALL / FLATTEN ALL keep their own colours; a hostile value on the wire cannot become CSS text or
// HTML; an engine without theme files leaves the default look and says why there is nothing to choose.
// At 1366x768 (and 1920x1080 for the screens). KERF_SHOTS=<folder> saves a screenshot of each.
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { captureWorkspace, presetWorkspace, viewportClass } from "../src/workspaceTree.ts";
import { PALETTES } from "../src/theme/palettes.ts";
import { parseChannels } from "../src/theme/colorMath.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-theme-page");
});

after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const SETUP = "[data-overlay] .modal";
const BLOCK = '[data-setup-control="appearance"]';
const palette = (id) => PALETTES.find((p) => p.id === id);
const channels = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
};
const rgb = (hex) => `rgb(${channels(hex)})`;

async function openAppearance(width, height, query = "") {
  await desk.open({ width, height, labs: false, query });
  await desk.page.evaluate(() => {
    window.__reloaded = true;
  });
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-overlay] .modal")), { what: "Setup" });
  await desk.press("^Workspace", SETUP);
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-control="appearance"]')), { what: "the Appearance card" });
  await desk.page.evaluate(() => document.querySelector('[data-setup-control="appearance"]').scrollIntoView({ block: "start" }));
  await desk.settled();
}
const rootVar = (name) => desk.page.evaluate((n) => document.documentElement.style.getPropertyValue(n), name);
const waitVar = (name, value, what) => desk.page.waitFor((n, v) => document.documentElement.style.getPropertyValue(n) === v, { args: [name, value], what, timeout: 10_000 });
const waitNoVar = (name, what) => desk.page.waitFor((n) => document.documentElement.style.getPropertyValue(n) === "", { args: [name], what, timeout: 10_000 });
const look = (id) => desk.page.click((i) => document.querySelector(`[data-look="${i}"]`), id);
// Back to default is off while a write is on its way (the card is held until the core has answered), and the page repaints from the core's answer a moment before the card
// is let go: what a test that goes on to press it, or to read it, waits for is the button itself, not the repaint
const backIs = (disabled, what) =>
  desk.page.waitFor(
    (selector, want) => {
      const b = [...(document.querySelector(selector)?.querySelectorAll("button") ?? [])].find((x) => /^Back to default$/.test(x.textContent.trim()));
      return b !== undefined && b.disabled === want && b.getAttribute("aria-busy") !== "true";
    },
    { args: [BLOCK, disabled], what },
  );
const card = () =>
  desk.page.evaluate((selector) => {
    const root = document.querySelector(selector);
    return {
      looks: [...root.querySelectorAll("[data-look]")].map((b) => ({ id: b.dataset.look, on: b.getAttribute("aria-checked") === "true", name: b.querySelector("span.font-semibold")?.textContent.trim() ?? "", pictures: b.querySelectorAll("[data-look-preview]").length })),
      path: root.querySelector("[data-theme-path]")?.textContent.trim() ?? null,
      hint: root.querySelector("[data-theme-hint]")?.textContent.trim() ?? null,
      problems: [...root.querySelectorAll("[data-theme-problem]")].map((li) => ({ level: li.dataset.themeProblem, text: li.textContent.replace(/\s+/g, " ").trim() })),
      notes: [...root.querySelectorAll("[data-theme-note]")].map((li) => li.textContent.replace(/\s+/g, " ").trim()),
      tag: root.querySelector('[data-tag="theme-problems"]')?.textContent.trim() ?? null,
      back: (() => {
        const b = [...root.querySelectorAll("button")].find((x) => /^Back to default$/.test(x.textContent.trim()));
        return b ? { disabled: b.disabled } : null;
      })(),
    };
  }, BLOCK);
// (a theme that names a picture makes the page ask the core's fixed route for it: the static server of the test has none, and says 404)
const errorsOf = () => desk.page.errors.filter((e) => !/favicon|\/api\/theme\/background/i.test(e));

for (const [width, height] of [
  [1366, 768],
  [1920, 1080],
]) {
  const at = `${width}x${height}`;

  test(`${at}: Appearance lists the default look and six palettes; a click writes one, the desk repaints with no reload, Back to default undoes it`, { skip }, async () => {
    await openAppearance(width, height);
    let found = await card();
    // the tiles come in the order of the design: the default look, KERF Night, KERF Light, then the rest as PALETTES lists them
    const tiles = ["kerf-night", "kerf-light"].map((id) => PALETTES.find((p) => p.id === id)).concat(PALETTES.filter((p) => p.id !== "kerf-night" && p.id !== "kerf-light"));
    assert.equal(found.looks.length, 9, "the default look and the eight starter palettes");
    assert.deepEqual(found.looks.map((l) => l.id), ["default", ...tiles.map((p) => p.id)]);
    assert.deepEqual(found.looks.map((l) => l.name), ["KERF", ...tiles.map((p) => p.name)]);
    assert.ok(found.looks.every((l) => l.pictures === 1), "a small picture of a desk, in the look own colours, on each tile");
    assert.deepEqual(found.looks.filter((l) => l.on).map((l) => l.id), ["default"], "no theme file: the default look is in use");
    assert.equal(found.path, "Memory only (nothing is stored)", "where the file is");
    assert.match(found.hint, /sandbox keeps the look in memory/i);
    assert.deepEqual(found.back, { disabled: true }, "nothing to go back from");
    assert.equal(found.tag, null, "nothing wrong");
    await shot(`appearance-default-${at}`);

    const nord = palette("nord");
    const before = await desk.page.evaluate(() => ({ canvas: getComputedStyle(document.body).backgroundColor, book: getComputedStyle(document.querySelector("main .text-bid, aside .text-bid, .text-bid")).color }));
    assert.equal(before.canvas, "rgb(9, 10, 12)");
    assert.equal(before.book, "rgb(33, 195, 146)");
    await look("nord");
    await waitVar("--k-canvas", channels(nord.theme.colors.canvas), "Nord applied");
    // the DOM follows by itself: the page's background and the colour of a bid price
    const after = await desk.page.evaluate(() => ({ canvas: getComputedStyle(document.body).backgroundColor, book: getComputedStyle(document.querySelector(".text-bid")).color, reloaded: window.__reloaded === true }));
    assert.equal(after.canvas, rgb(nord.theme.colors.canvas));
    assert.equal(after.book, rgb(nord.theme.colors.bid), "a class that reads a token follows the theme");
    assert.equal(after.reloaded, true, "nothing reloaded");
    const posted = (await desk.requests("/api/theme")).filter((r) => r.method === "POST");
    assert.equal(posted.length, 1);
    assert.equal(posted[0].body.theme.name, "Nord", "the palette is what the desk writes to the file");
    assert.deepEqual(posted[0].body.theme, nord.theme);
    await backIs(false, "Back to default to come on once the write is answered");
    found = await card();
    assert.deepEqual(found.looks.filter((l) => l.on).map((l) => l.id), ["nord"], "In use moves to the palette");
    assert.deepEqual(found.back, { disabled: false });
    assert.equal(found.problems.length + found.notes.length, 0, "a starter palette has nothing wrong");
    await shot(`appearance-nord-${at}`);

    // another palette replaces the first: a key that is not in it goes back
    await look("dracula");
    await waitVar("--k-canvas", channels(palette("dracula").theme.colors.canvas), "Dracula applied");
    await backIs(false, "Back to default to come on once the second write is answered");
    assert.deepEqual((await card()).looks.filter((l) => l.on).map((l) => l.id), ["dracula"]);

    // back to default
    await desk.press("^Back to default$", BLOCK);
    await waitNoVar("--k-canvas", "the default look");
    const back = await desk.page.evaluate(() => ({ canvas: getComputedStyle(document.body).backgroundColor, book: getComputedStyle(document.querySelector(".text-bid")).color, vars: [...document.documentElement.style].filter((n) => n.startsWith("--k-")).length }));
    assert.equal(back.canvas, "rgb(9, 10, 12)");
    assert.equal(back.book, "rgb(33, 195, 146)");
    assert.equal(back.vars, 0, "no variable of the theme is left on the page");
    await backIs(true, "Back to default to go off once the file is put away");
    found = await card();
    assert.deepEqual(found.looks.filter((l) => l.on).map((l) => l.id), ["default"]);
    assert.deepEqual(found.back, { disabled: true });
    assert.ok((await desk.requests("/api/theme")).some((r) => r.method === "DELETE"), "the file is put away through the route");
    assert.deepEqual(errorsOf(), [], "no console error or uncaught exception");
  });
}

test("1366x768: a file with a problem keeps the last good look and says which line is wrong; the same message again draws nothing", { skip }, async () => {
  await openAppearance(1366, 768);
  const nord = palette("nord");
  const good = { theme: nord.theme, problems: [], file: "C:\\Users\\me\\AppData\\Roaming\\kerf\\kerf-theme.toml", source: "file", rev: 100 };
  await desk.page.evaluate((m) => window.__KERF_SANDBOX__.theme(m), good);
  await waitVar("--k-canvas", channels(nord.theme.colors.canvas), "the theme of the file");
  let found = await card();
  // owner 22.12: the row shows the file's name only (a picture of the desk shows no path of this computer); the whole path is its tooltip
  assert.equal(found.path, "kerf-theme.toml", "the file's name, as text");
  assert.equal(
    await desk.page.evaluate(() => document.querySelector("[data-theme-path]").getAttribute("title")),
    "The theme file: C:\\Users\\me\\AppData\\Roaming\\kerf\\kerf-theme.toml. It may not exist yet",
    "the whole path in the tooltip",
  );
  assert.equal(await desk.count("[data-theme-open-folder]"), 0, "the sandbox has no folder to open");
  assert.deepEqual(found.looks.filter((l) => l.on).map((l) => l.id), ["nord"], "the file holds Nord's colours: Nord is in use");
  assert.match(found.hint, /sandbox keeps the look in memory/i);
  // a real desk (the hello says it is not the sandbox) says how to edit the file, and has the button that opens its folder
  await desk.asRealDesk();
  await desk.page.waitFor(() => /Edit the file in any editor/.test(document.querySelector("[data-theme-hint]")?.textContent ?? ""), { what: "the real desk's hint" });
  assert.ok(await desk.has("^Open folder$", BLOCK), "the button that opens the folder of the file");
  assert.equal(await desk.count("div:has(> div [data-theme-path]) > span [data-theme-open-folder]"), 1, "it is on the file's row, after its name");

  // the person saves a line that is wrong: the core keeps the last good theme and lists the problem; the page keeps what it shows
  const broken = { ...good, rev: 101, problems: [{ level: "error", line: 7, key: "colors.bid", value: "salmon", why: "a colour is #rgb, #rrggbb or #rrggbbaa in quotes" }, { level: "warning", line: 9, key: "colors.hotpink", value: "", why: "this is not a colour name of the desk" }] };
  await desk.page.evaluate((m) => window.__KERF_SANDBOX__.theme(m), broken);
  await desk.page.waitFor(() => document.querySelectorAll("[data-theme-problem]").length === 2, { what: "the problem lines" });
  found = await card();
  assert.equal(await rootVar("--k-canvas"), channels(nord.theme.colors.canvas), "the last good look stays");
  assert.deepEqual(found.problems.map((p) => p.level), ["error", "warning"], "errors first");
  assert.match(found.problems[0].text, /^Error\s+line 7 · colors\.bid · "salmon": a colour is #rgb, #rrggbb or #rrggbbaa in quotes$/);
  assert.match(found.problems[1].text, /^Note\s+line 9 · colors\.hotpink: /);
  assert.match(found.tag, /^2 lines to read$/);
  await shot("appearance-problems-1366x768");

  // a file that is not TOML at all: one error for the whole file, the look is still the last good one
  await desk.page.evaluate((m) => window.__KERF_SANDBOX__.theme(m), { ...good, rev: 102, problems: [{ level: "error", line: 3, key: "", value: "", why: "not valid TOML: expected `=`" }] });
  await desk.page.waitFor(() => document.querySelectorAll("[data-theme-problem]").length === 1 && /not valid TOML/.test(document.querySelector("[data-theme-problem]").textContent), { what: "the file-wide problem" });
  assert.match((await card()).problems[0].text, /^Error\s+line 3: not valid TOML/);
  assert.equal(await rootVar("--k-canvas"), channels(nord.theme.colors.canvas));

  // fixed: the problems go; the same content once more (the core says it again after a hello) draws nothing
  await desk.page.evaluate((m) => window.__KERF_SANDBOX__.theme(m), { ...good, rev: 103 });
  await desk.page.waitFor(() => document.querySelectorAll("[data-theme-problem]").length === 0, { what: "the problems gone" });
  const version = await desk.page.evaluate(() => window.__KERF_THEME__.version());
  await desk.page.evaluate((m) => window.__KERF_SANDBOX__.theme(m), { ...good, rev: 103 });
  await desk.frame();
  assert.equal(await desk.page.evaluate(() => window.__KERF_THEME__.version()), version, "the same message again repaints nothing");
  // the file is deleted: the default look
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.theme({ theme: {}, problems: [], file: "C:\\Users\\me\\AppData\\Roaming\\kerf\\kerf-theme.toml", source: "default", rev: 104 }));
  await waitNoVar("--k-canvas", "the default look");
  assert.deepEqual((await card()).looks.filter((l) => l.on).map((l) => l.id), ["default"]);
  assert.deepEqual(errorsOf(), []);
});

test("1366x768: a theme that would be hard to read is applied and warned about, and CANCEL ALL and FLATTEN ALL keep the desk's own colours", { skip }, async () => {
  await openAppearance(1366, 768);
  // faint text on the card: applied, and the pair is named
  const nord = palette("nord").theme;
  const faint = { ...nord, name: "Mine", colors: { ...nord.colors, "fg-faint": nord.colors.panel } };
  await desk.page.evaluate((theme) => window.__KERF_SANDBOX__.post("/api/theme", { theme }), faint);
  await waitVar("--k-fg-faint", channels(nord.colors.panel), "the theme applied");
  await desk.page.waitFor(() => document.querySelectorAll("[data-theme-note]").length > 0, { what: "the contrast warning" });
  const found = await card();
  assert.equal(found.notes.length, 1, "one line for one colour: " + JSON.stringify(found.notes));
  assert.match(found.notes[0], /^Note\s*fg-faint on panel: 1\.0:1 \(3:1 needed\); also on canvas, elevated, input\.$/, "the worst surface, then the others");
  assert.equal(found.tag, "1 line to read");
  assert.equal(found.looks.find((l) => l.on)?.id ?? null, null, "none of the palettes: the colours are the person's own");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-look-custom]")?.textContent ?? ""), /your own theme: Mine/);
  await shot("appearance-contrast-1366x768");
  // FLATTEN ALL and CANCEL ALL: with the colours of the palette they read; with ones that do not, the desk's own
  const red = await desk.page.evaluate(() => {
    const flatten = [...document.querySelectorAll("[data-kill-switches] button")].find((b) => /flatten all/i.test(b.textContent));
    const style = getComputedStyle(flatten);
    return { bg: style.backgroundColor, ink: style.color, safe: document.documentElement.hasAttribute("data-kill-safe") };
  });
  assert.equal(red.safe, false, "the palette's own colours read: no fallback");
  const bad = { ...nord, name: "Mine", colors: { ...nord.colors, sell: "#a6e3a1", "sell-hover": "#a6e3a1", "sell-press": "#a6e3a1", "sell-ink": "#b4e9af", "fg-strong": "#1b1f27", "ink-700": "#1b1f27", "ink-650": "#1b1f27" } };
  await desk.page.evaluate((theme) => window.__KERF_SANDBOX__.post("/api/theme", { theme }), bad);
  await desk.page.waitFor(() => document.documentElement.hasAttribute("data-kill-safe"), { what: "the kill switches' guard" });
  // the theme keeps its own graphite and light green everywhere else
  assert.equal(await rootVar("--k-ink-700"), "27, 31, 39");
  // (a button fades between two colours in 120 ms, its background and its ink each on their own clock: the read waits for the end of both, under load the ink
  // may still be on its way when the background has arrived)
  await desk.page.waitFor(
    () => {
      const of = (re) => getComputedStyle([...document.querySelectorAll("[data-kill-switches] button")].find((b) => re.test(b.textContent)));
      const flatten = of(/flatten all/i);
      const cancel = of(/cancel all/i);
      return flatten.backgroundColor === "rgb(200, 54, 66)" && flatten.color === "rgb(255, 255, 255)" && cancel.backgroundColor === "rgb(57, 62, 69)" && cancel.color === "rgb(243, 245, 246)";
    },
    { what: "the kill switches in the desk's colours", timeout: 10_000 },
  );
  const kept = await desk.page.evaluate(() => {
    const read = (re) => {
      const button = [...document.querySelectorAll("[data-kill-switches] button")].find((b) => re.test(b.textContent));
      const style = getComputedStyle(button);
      return { bg: style.backgroundColor, ink: style.color };
    };
    return { flatten: read(/flatten all/i), cancel: read(/cancel all/i) };
  });
  assert.deepEqual(kept.flatten, { bg: "rgb(200, 54, 66)", ink: "rgb(255, 255, 255)" }, "FLATTEN ALL: white on the desk's red");
  assert.deepEqual(kept.cancel, { bg: "rgb(57, 62, 69)", ink: "rgb(243, 245, 246)" }, "CANCEL ALL: white on the desk's graphite");
  const notes = (await card()).notes;
  assert.ok(notes.some((n) => /FLATTEN ALL and the other red buttons keep the desk's own red/.test(n)), "the page says so");
  assert.ok(notes.some((n) => /CANCEL ALL keeps the desk's own colours/.test(n)), "for both");
  // the ticket's red button is the same red: it reads too
  assert.equal(await rootVar("--k-sell"), "200, 54, 66");
  await desk.press("^Back to default$", BLOCK);
  await waitNoVar("--k-sell", "default");
  assert.equal(await desk.page.evaluate(() => document.documentElement.hasAttribute("data-kill-safe")), false, "back to default: no guard");
  assert.deepEqual(errorsOf(), []);
});

test("1366x768: a hostile theme on the wire is data: no style, no script, no markup, and the problem lines are drawn as text", { skip }, async () => {
  await openAppearance(1366, 768);
  const styles = await desk.page.evaluate(() => document.querySelectorAll("style, script").length);
  const evil = '<img src=x onerror="window.__pwned=1">';
  await desk.page.evaluate(
    (markup) =>
      window.__KERF_SANDBOX__.theme({
        theme: {
          name: markup,
          author: "</style><script>window.__pwned=2</script>",
          colors: { bid: "red; background: url(//evil.example/x)", ask: "#ff0000; } body { display: none", panel: "#102030" },
          chart: { up: "expression(alert(1))" },
          fonts: { numbers: { family: ['x"; } body { display: none', "@import url(//evil.example)", "Safe Name"], size_px: 12.5, weight: 500 } },
          shape: { radius_card_px: "4px; background: red" },
          background: { image: "../../secret.png", dim: 0.3 },
        },
        problems: [{ level: "error", line: 1, key: markup, value: markup, why: markup }],
        file: markup,
        source: "file",
        rev: 200,
      }),
    evil,
  );
  await desk.page.waitFor(() => document.documentElement.style.getPropertyValue("--k-panel") !== "", { what: "the safe part of it applied" });
  const state = await desk.page.evaluate(() => {
    const root = document.documentElement;
    const names = [...root.style];
    const values = names.map((n) => [n, root.style.getPropertyValue(n)]);
    return {
      names,
      values,
      styles: document.querySelectorAll("style, script").length,
      pwned: window.__pwned ?? null,
      bodyDisplay: getComputedStyle(document.body).display,
      img: document.querySelectorAll('[data-setup-control="appearance"] img, [data-setup-control="appearance"] script').length,
      problemText: document.querySelector("[data-theme-problem]")?.textContent ?? "",
      pathText: document.querySelector("[data-theme-path]")?.textContent ?? "",
      cssText: root.getAttribute("style") ?? "",
    };
  });
  assert.equal(state.styles, styles, "no <style> or <script> was added");
  assert.equal(state.pwned, null, "nothing ran");
  assert.notEqual(state.bodyDisplay, "none");
  assert.equal(state.img, 0, "no element was made from a string of the wire");
  assert.ok(state.names.every((n) => /^--k-[a-z0-9-]+$/.test(n)), `only the desk's own variables: ${state.names.join(", ")}`);
  for (const [name, value] of state.values) {
    if (name === "--k-bg-image") assert.equal(value, 'url("/api/theme/background?v=200")');
    else assert.doesNotMatch(value, /[;{}<>\\@]|url\(|expression/i, `${name}: ${value}`);
  }
  assert.equal(state.values.find(([n]) => n === "--k-panel")[1], "16, 32, 48", "the safe colour in the same theme is applied");
  assert.equal(state.values.find(([n]) => n === "--k-bid"), undefined, "a colour that is not one is left out");
  assert.equal(state.values.find(([n]) => n === "--k-font-numbers")[1], '"Safe Name", Inter, "Segoe UI", system-ui, -apple-system, sans-serif');
  assert.equal(state.values.find(([n]) => n === "--k-radius-card"), undefined);
  // the strings of the wire are text where they are shown
  assert.ok(state.problemText.includes(evil.slice(0, 20)), "the markup is shown as the characters it is");
  assert.ok(state.pathText.includes("<img"), "the path line is text too");
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.theme({ theme: {}, problems: [], file: "", source: "default", rev: 201 }));
  await waitNoVar("--k-panel", "default");
  assert.deepEqual(errorsOf(), []);
});

test("1366x768: the picture behind the desk comes from the core's fixed route with the revision after it, never from a name in the theme", { skip }, async () => {
  await openAppearance(1366, 768);
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.theme({ theme: { background: { image: "wall.png", dim: 0.4 } }, problems: [], file: "kerf-theme.toml", source: "file", rev: 777 }));
  await waitVar("--k-bg-image", 'url("/api/theme/background?v=777")', "the picture's address");
  const found = await desk.page.evaluate(() => ({ attr: document.documentElement.getAttribute("data-bg"), dim: document.documentElement.style.getPropertyValue("--k-bg-dim"), image: getComputedStyle(document.documentElement).backgroundImage, bodyAlpha: getComputedStyle(document.body).backgroundColor }));
  assert.equal(found.attr, "1");
  assert.equal(found.dim, "0.4");
  assert.match(found.image, /^url\("http:\/\/127\.0\.0\.1:\d+\/api\/theme\/background\?v=777"\)$/, "the route of the core, same origin");
  assert.equal(found.bodyAlpha, "rgba(9, 10, 12, 0.4)", "the canvas colour laid over the picture is the dimming");
  // the revision changes: the address does too, so a replaced picture is fetched again
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.theme({ theme: { background: { image: "wall.png", dim: 0.4 } }, problems: [], file: "kerf-theme.toml", source: "file", rev: 778 }));
  await waitVar("--k-bg-image", 'url("/api/theme/background?v=778")', "the new revision");
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.theme({ theme: {}, problems: [], file: "kerf-theme.toml", source: "default", rev: 779 }));
  await waitNoVar("--k-bg-image", "no picture");
  assert.equal(await desk.page.evaluate(() => document.documentElement.hasAttribute("data-bg")), false);
});

test("1366x768: shape, fonts, borders and effects of a theme file reach the page: radii, the gap, the font of the numbers, a thicker border, animations off", { skip }, async () => {
  await openAppearance(1366, 768);
  await desk.page.evaluate(() =>
    window.__KERF_SANDBOX__.theme({
      theme: { shape: { radius_card_px: 12, radius_control_px: 8, gap_px: 12 }, fonts: { numbers: { family: ["Courier New"], size_px: 13, weight: 700 }, headings: { weight: 800 } }, borders: { width_px: 2, color: "#ff00ff" }, effects: { animations: false, price_flash: false } },
      problems: [],
      file: "kerf-theme.toml",
      source: "file",
      rev: 300,
    }),
  );
  await waitVar("--k-radius-card", "12px", "the radius");
  const found = await desk.page.evaluate(() => {
    const panel = document.querySelector(".panel");
    const field = document.querySelector(".field");
    const num = document.querySelector(".num");
    const flex = document.querySelector("[data-workspace], .flex.min-h-0.flex-1.gap-\\[var\\(--k-gap\\,6px\\)\\]");
    return {
      card: getComputedStyle(panel).borderTopLeftRadius,
      control: field ? getComputedStyle(field).borderTopLeftRadius : null,
      border: getComputedStyle(panel).borderTopWidth,
      borderColor: getComputedStyle(panel).borderTopColor,
      family: getComputedStyle(num).fontFamily,
      weight: getComputedStyle(num).fontWeight,
      transition: getComputedStyle(document.querySelector("button")).transitionDuration,
      gap: flex ? getComputedStyle(flex).gap : null,
    };
  });
  assert.equal(found.card, "12px");
  assert.equal(found.control, "8px");
  assert.equal(found.border, "2px");
  assert.equal(found.borderColor, "rgb(255, 0, 255)");
  assert.match(found.family, /^"Courier New", Inter/, "the person's font first, then the desk's own stack");
  assert.equal(found.weight, "700");
  assert.equal(found.transition, "0s", "animations off");
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.theme({ theme: {}, problems: [], file: "", source: "default", rev: 301 }));
  await waitNoVar("--k-radius-card", "default");
  const defaults = await desk.page.evaluate(() => ({ card: getComputedStyle(document.querySelector(".panel")).borderTopLeftRadius, border: getComputedStyle(document.querySelector(".panel")).borderTopWidth, family: getComputedStyle(document.querySelector(".num")).fontFamily }));
  assert.equal(defaults.card, "10px");
  assert.equal(defaults.border, "1px");
  assert.match(defaults.family, /^Inter, "Segoe UI"/);
  assert.deepEqual(errorsOf(), []);
});

test("1366x768: a palette recolours the chart's canvases and the order book without a reload (the Scalper workspace)", { skip }, async () => {
  const workspace = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace("scalper", viewportClass(768))), name: null } } }) };
  await desk.open({ width: 1366, height: 768, labs: false, workspace: true, prefs: workspace });
  await desk.run(40);
  await desk.page.evaluate(() => {
    window.__reloaded = true;
  });
  const cat = palette("catppuccin-mocha");
  const [r, g, b] = parseChannels(channels(cat.theme.chart.up)) ?? [0, 0, 0];
  const count = () =>
    desk.page.evaluate(
      (target) => {
        let up = 0;
        let green = 0;
        for (const canvas of document.querySelectorAll('[data-ws-body-kind="chart"] canvas')) {
          try {
            const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
            for (let i = 0; i < data.length; i += 4) {
              if (data[i + 3] === 0) continue;
              if (Math.abs(data[i] - target[0]) < 8 && Math.abs(data[i + 1] - target[1]) < 8 && Math.abs(data[i + 2] - target[2]) < 8) up += 1;
              if (data[i + 1] > 150 && data[i] < 60 && data[i + 2] > 90 && data[i + 2] < 170) green += 1;
            }
          } catch {
            // not the chart's canvas
          }
        }
        const ladder = document.querySelector("[data-dom-ladder] .text-bid");
        return { up, green, ladder: ladder ? getComputedStyle(ladder).color : null };
      },
      [r, g, b],
    );
  await desk.page.waitFor(() => document.querySelectorAll('[data-ws-body-kind="chart"] canvas').length > 0, { what: "the chart" });
  let before = await count();
  for (let i = 0; i < 100 && !(before.green > 200 && before.ladder); i += 1) {
    await desk.run(2);
    before = await count();
  }
  assert.ok(before.green > 200, `the chart draws its candles in the default green (${before.green} px)`);
  assert.equal(before.up, 0);
  assert.equal(before.ladder, "rgb(33, 195, 146)");
  await desk.page.evaluate((theme) => window.__KERF_SANDBOX__.post("/api/theme", { theme }), cat.theme);
  await desk.page.waitFor(
    (target) => {
      let up = 0;
      for (const canvas of document.querySelectorAll('[data-ws-body-kind="chart"] canvas')) {
        try {
          const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
          for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 0 && Math.abs(data[i] - target[0]) < 8 && Math.abs(data[i + 1] - target[1]) < 8 && Math.abs(data[i + 2] - target[2]) < 8) up += 1;
        } catch {
          // not the chart's
        }
      }
      return up > 200;
    },
    { args: [[r, g, b]], what: "the chart repainted in Catppuccin's up colour", timeout: 10_000 },
  );
  const after = await count();
  assert.ok(after.green < before.green / 4, `the old green is gone from the chart (${before.green} -> ${after.green} px)`);
  assert.equal(after.ladder, rgb(cat.theme.colors.bid), "the order book's bid price follows");
  assert.equal(await desk.page.evaluate(() => window.__reloaded === true), true, "the page was not reloaded");
  await shot("scalper-catppuccin-1366x768");
  assert.deepEqual(errorsOf(), []);
});

test("1366x768: an engine with no theme file (1.2.2) sends no theme and has no route: the default look, and the card says there is nothing to choose", { skip }, async () => {
  await openAppearance(1366, 768, "&theme=0");
  const found = await desk.page.evaluate(() => ({
    text: document.querySelector('[data-setup-control="appearance"]').textContent.replace(/\s+/g, " ").trim(),
    looks: document.querySelectorAll("[data-look]").length,
    path: document.querySelector("[data-theme-path]"),
    vars: [...document.documentElement.style].filter((n) => n.startsWith("--k-")).length,
    canvas: getComputedStyle(document.body).backgroundColor,
  }));
  assert.match(found.text, /This engine has no theme file yet/);
  assert.equal(found.looks, 0, "nothing to choose");
  assert.equal(found.path, null, "no file hint");
  assert.equal(found.vars, 0);
  assert.equal(found.canvas, "rgb(9, 10, 12)");
  // the route answers nothing a theme could be read from
  const answer = await desk.page.evaluate(() => window.__KERF_SANDBOX__.transport.fetch("/api/theme").then((r) => r.json()));
  assert.equal(answer.ok, false);
  assert.deepEqual(errorsOf(), []);
});
