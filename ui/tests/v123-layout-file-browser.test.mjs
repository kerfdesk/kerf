// The layouts file in a real browser, on the desk's simulated core (brief C4, part 2): a screen is exported with the dialog, the desk is wiped (the
// factory reset), the file is imported and applied, and the screen is the one that was exported; the same file read on another desk brings the look
// with it, the drawings and the theme only when they are ticked after the review has shown them, and the notes of what the desk left out.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one. One browser, one test after the other.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { captureWorkspace, normalise } from "../src/workspaceTree.ts";

let desk;
/** the file the first test exports, for the second to read on another desk */
let exported = "";

before(async () => {
  if (skip) return;
  desk = await startDesk("layout-file");
});

after(async () => {
  await desk?.stop();
});

const stackJson = (id, ...panels) => ({ type: "stack", id, panels, active: panels[0] });
const split = (id, dir, sizes, ...children) => ({ type: "split", id, dir, sizes, children });
const entries = (...kinds) => Object.fromEntries(kinds.map((kind) => [kind, { kind }]));
const tree = () =>
  normalise({
    root: split("r", "row", [0.5, 0.5], split("c1", "column", [0.6, 0.4], stackJson("a", "chart"), split("c1r", "row", [0.5, 0.5], stackJson("b", "positions"), stackJson("c", "rules"))), split("c2", "column", [0.5, 0.5], stackJson("d", "dom"), split("c2r", "row", [0.5, 0.5], stackJson("e", "order"), stackJson("f", "radar")))),
    panels: { ...entries("chart", "positions", "rules", "dom", "order", "radar"), chart: { kind: "chart", layout: "2", flow: "cvd" } },
  });

const HLINE = { id: "h1", kind: "hline", a: { t: 1_700_000_000_000, px: 60.5 }, b: null, alerts: [{ id: 3, what: "line" }] };
const BOX = { id: "box1", kind: "long", a: { t: 1_700_000_000_000, px: 60 }, b: { t: 1_700_000_600_000, px: 58 }, rr: { targets: [{ px: 64, share: 100 }], risk: { mode: "usd", value: 250 } } };

const frames = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-ws-frame]")]
      .map((f) => {
        const r = f.getBoundingClientRect();
        return { stack: f.dataset.wsFrame, id: f.dataset.panelId, kind: f.dataset.panelKind, tabs: [...f.querySelectorAll("[data-ws-tab]")].map((t) => t.dataset.wsTab), x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
      })
      .sort((a, b) => a.stack.localeCompare(b.stack)),
  );

/** the files the page hands the user: every blob it makes for a download, and the names it gives them */
const watchDownloads = () =>
  desk.page.evaluate(() => {
    window.__files = [];
    window.__names = [];
    const real = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      window.__files.push(blob);
      return real(blob);
    };
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) window.__names.push(this.download);
      return click.call(this);
    };
  });
const fileAt = async (n) => desk.page.evaluate((i) => window.__files[i].text(), n);

const openMenu = async (scope) => {
  await desk.press("^Layouts", scope);
  await desk.page.waitFor(() => document.querySelector("[data-layouts-menu]") !== null && !/Loading the saved layouts/.test(document.querySelector("[data-layouts-menu]").innerText), { what: "the Layouts menu" });
};
/** the words of a part of the page as they are written (innerText would give the upper case some labels are drawn in) */
const text = (selector) => desk.page.evaluate((s) => document.querySelector(s)?.textContent.replace(/\s+/g, " ").trim() ?? "", selector);
const requests = (route) => desk.requests(route);
/** the core says what its theme is, as it does after a hello and whenever the file changes: `{"t": "theme"}` */
const pushTheme = (theme, { file = "", source = "file", rev = 1 } = {}) =>
  desk.page.evaluate((message) => window.__KERF_SANDBOX__.desk().send(message), { t: "theme", theme, problems: [], file, source, rev });
/** a theme that names a background image makes the page ask the core for it; the sandbox keeps no files and answers 404, which the browser logs: not a defect of the page */
const forgetImageErrors = async () => {
  await desk.settled();
  for (let i = desk.page.errors.length - 1; i >= 0; i -= 1) if (/theme\/background/.test(desk.page.errors[i])) desk.page.errors.splice(i, 1);
};
const bidVar = () => desk.page.evaluate(() => document.documentElement.style.getPropertyValue("--k-bid"));

test("a screen is exported, the desk is wiped, the file is imported and applied: the screen is the one that was exported", { skip, timeout: 900_000 }, async () => {
  await desk.open({
    workspace: true,
    prefs: {
      "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(tree()), name: null }, density: { v: 1, density: "compact" } } }),
      "kerf.chart.analysis": "tpo,oi",
      "kerf.links": JSON.stringify({ choices: { chart1: "lime" }, markets: { lime: "ETH" } }),
      "kerf.tape.grouping": "trade",
      "kerf.chart.layout": "2",
      "kerf.chart.flow": "cvd",
      "kerf.chart.drawings:HYPE": JSON.stringify([HLINE, BOX]),
    },
  });
  await desk.page.waitFor(() => document.querySelectorAll("[data-ws-frame]").length === 6, { what: "six panels" });
  await desk.run(6);
  const before = await frames();
  assert.equal(before.length, 6);
  await watchDownloads();

  // the menu names the two ways plainly
  await openMenu("[data-workspace-bar]");
  assert.match(await text("[data-layouts-menu]"), /Export layouts\.\.\..*Import layouts\.\.\..*Manage layouts\.\.\./i);
  await desk.press("^Export layouts", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="export"]') !== null, { what: "the export dialog" });
  const dialog = await text('[data-ws-dialog="export"]');
  assert.match(dialog, /never holds an account, an address, a key, a balance or the code of a script/i);
  assert.match(dialog, /the screen as it is now/i);
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-export-pick="screen"] input').checked), true, "the screen is ticked");
  assert.equal(await desk.exists("[data-export-theme]"), false, "no theme to offer on a desk that has none");
  assert.match(await text("[data-export-drawings]"), /1 on 1 market these layouts name\..*R:R boxes stay out/);
  await desk.probe("the export dialog", '[data-ws-dialog="export"]');
  assert.equal((await requests("/api/layouts/save")).length, 0, "nothing is saved by an export");
  // without the tick there are no drawings in the file
  await desk.press("^Export 1 layout$", '[data-ws-dialog="export"]');
  await desk.page.waitFor(() => window.__files.length === 1, { what: "the file" });
  const plain = JSON.parse(await fileAt(0));
  assert.deepEqual(Object.keys(plain), ["kerf_layouts", "exported_ms", "layouts"]);
  assert.equal(plain.layouts.length, 1);
  assert.equal(plain.layouts[0].name, "My workspace");
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="export"]') === null, { what: "the dialog closed" });
  // and with it
  await openMenu("[data-workspace-bar]");
  await desk.press("^Export layouts", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="export"]') !== null);
  await desk.page.click(() => document.querySelector("[data-export-drawings] input"));
  await desk.press("^Export 1 layout$", '[data-ws-dialog="export"]');
  await desk.page.waitFor(() => window.__files.length === 2, { what: "the second file" });
  const raw = await fileAt(1);
  exported = raw;
  const file = JSON.parse(raw);
  assert.match(await desk.page.evaluate(() => window.__names.at(-1)), /^kerf-layout-my-workspace\.json$/);
  assert.deepEqual(Object.keys(file), ["kerf_layouts", "exported_ms", "layouts", "drawings"]);
  assert.deepEqual(Object.keys(file.drawings), ["HYPE"]);
  assert.deepEqual(file.drawings.HYPE.map((d) => d.id), ["h1"], "the R:R box stays home, and the alert link of the line");
  assert.ok(!/alerts|"rr"|250/.test(JSON.stringify(file.drawings)));
  assert.ok(!/0x[0-9a-fA-F]{4,}|[A-Za-z]:\\\\|"account"|address/i.test(raw), "no address, no path, no account in the file");
  const layout = file.layouts[0].layout;
  assert.equal(layout.look.density, "compact");
  assert.equal(layout.look.studies, "tpo,oi");
  assert.deepEqual(layout.look.links.choices, { chart1: "lime" });
  assert.equal(layout.look.tape.grouping, "trade");
  assert.equal(Object.keys(layout.workspace.panels).length, 6);
  assert.deepEqual(layout.workspace.panels.chart, { kind: "chart", layout: "2", flow: "cvd" });

  // wipe: the factory reset
  await openMenu("[data-workspace-bar]");
  await desk.press("^Reset to factory", "[data-layouts-menu]");
  await desk.press("^Reset to CLASSIC$", '[role="dialog"][aria-label="Reset to factory"]');
  await desk.page.waitFor(() => document.querySelector("[data-workspace]") === null && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "CLASSIC" });
  assert.equal((await frames()).length, 0);

  // import: the file is dropped on the manager's list, read, shown, taken; then applied
  await openMenu("main");
  await desk.press("^Manage layouts", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="manager"]') !== null);
  await desk.clearRequests();
  await desk.dropFile("[data-manager-drop]", "mine.json", raw);
  await desk.page.waitFor(() => document.querySelector("[data-manager-import-review]") !== null, { what: "the review" });
  assert.match(await text('[data-import-item="My workspace"]'), /new/);
  assert.match(await text("[data-import-drawings]"), /Also add the drawings of the file: 1 on 1 market \(HYPE\)\. They are added to yours; nothing of yours is removed\./);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-import-drawings] input").checked), false, "drawings are not taken unless they are ticked");
  assert.equal((await requests("/api/layouts/save")).length, 0, "nothing is saved before it is asked for");
  await desk.probe("the import review", '[data-ws-dialog="manager"]');
  await desk.press("^Import 1$", "[data-manager-import-review]");
  await desk.page.waitFor(() => document.querySelector("[data-manager-import-review]") === null && document.querySelector('[data-manager-row="My workspace"]') !== null, { what: "the import" });
  const saved = (await requests("/api/layouts/save")).map((r) => r.body);
  assert.deepEqual(saved.map((s) => s.name), ["My workspace"]);
  assert.deepEqual(saved[0].layout, layout, "what is saved is the cleaned layout of the file");
  assert.equal(await desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.chart.drawings:HYPE")).length), 2, "the drawings of this desk are as they were: the tick was off");
  await desk.press("^Apply$", '[data-manager-row="My workspace"]');
  await desk.page.waitFor(() => document.querySelectorAll("[data-ws-frame]").length === 6, { what: "the six panels again" });
  await desk.run(6);
  await desk.settled();
  const after = await frames();
  assert.deepEqual(after, before, "the same panels, in the same places, at the same sizes");
  await desk.probe("the imported screen");
});

test("on another desk the same file brings the look; the drawings and the theme come only when ticked after the review, and what the desk left out is said", { skip, timeout: 900_000 }, async () => {
  const file = JSON.parse(exported);
  const posted = {
    ...file,
    theme: { name: "Night Desk", author: "A. Person", colors: { bid: "#a6e3a1", ask: "not a colour" }, background: { image: "../../secret.png", dim: 0.4 } },
    layouts: file.layouts.map((item) => ({
      ...item,
      layout: { ...item.layout, account: "0x1234567890abcdef1234567890abcdef12345678", charts: { ...item.layout.charts, scripts: [[{ uid: "u", name: "EMA cross", source: "plot(close)", inputs: {}, hidden: false }], [], [], []] }, workspace: { ...item.layout.workspace, panels: { ...item.layout.workspace.panels, hologram: { kind: "hologram" } } } },
    })),
  };
  const postedText = JSON.stringify(posted);
  // another desk: nothing saved, comfortable, no studies, no links, the fixed page
  await desk.open({ workspace: false, prefs: {} });
  assert.equal(await desk.page.evaluate(() => document.documentElement.getAttribute("data-density")), "comfortable");
  assert.equal(await desk.page.evaluate(() => document.documentElement.style.getPropertyValue("--k-bid")), "", "this desk wears its default look");
  await openMenu("main");
  await desk.clearRequests();
  // the menu's own file picker
  await desk.page.evaluate((body) => {
    const input = document.querySelector("[data-layouts-file]");
    const data = new DataTransfer();
    data.items.add(new File([body], "posted.json", { type: "application/json" }));
    input.files = data.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, postedText);
  await desk.page.waitFor(() => document.querySelector("[data-manager-import-review]") !== null, { what: "the review of the picked file" });
  assert.match(await text("[data-import-notes]"), /panel "hologram" is a "hologram" panel, a kind this KERF does not have: left out/);
  assert.match(await text("[data-import-notes]"), /scripts named in the file are not taken \("EMA cross" \(chart 1\)\)/);
  assert.match(await text("[data-import-theme]"), /Also apply the theme of the file: "Night Desk" by "A\. Person" · 1 colour .*kerf-theme\.toml\.bak/);
  assert.match(await text("[data-import-theme]"), /not taken/, "the value that is not a colour is said");
  assert.match(await text("[data-import-drawings]"), /1 on 1 market \(HYPE\)/);
  await desk.probe("the review with a theme and drawings", '[data-ws-dialog="manager"]');
  assert.equal((await requests("/api/theme")).length, 0, "the theme is not posted by looking at it");
  await desk.page.click(() => document.querySelector("[data-import-drawings] input"));
  await desk.page.click(() => document.querySelector("[data-import-theme] input"));
  await desk.press("^Import 1$", "[data-manager-import-review]");
  await desk.page.waitFor(() => document.querySelector("[data-manager-import-review]") === null && document.querySelector('[data-manager-row="My workspace"]') !== null, { what: "the import" });
  const saved = (await requests("/api/layouts/save"))[0].body;
  assert.ok(!JSON.stringify(saved).match(/hologram|0x1234|plot\(close\)|account/), "the saved layout is the cleaned one");
  const themes = await requests("/api/theme");
  assert.equal(themes.filter((r) => r.method === "POST").length, 1, "the ticked theme is posted once");
  assert.deepEqual(themes.find((r) => r.method === "POST").body, { theme: { name: "Night Desk", author: "A. Person", colors: { bid: "#a6e3a1" }, background: { dim: 0.4 } } }, "without the colour that is none and without the image");
  const drawn = await desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.chart.drawings:HYPE")).map((d) => d.id));
  assert.deepEqual(drawn, ["h1"], "the drawing of the file is on the chart's market now");
  // apply: the look comes with the layout
  await desk.press("^Apply$", '[data-manager-row="My workspace"]');
  await desk.page.waitFor(() => document.querySelectorAll("[data-ws-frame]").length === 6, { what: "the six panels" });
  await desk.page.waitFor(() => document.documentElement.getAttribute("data-density") === "compact", { what: "the density of the file" });
  assert.equal(await desk.stored("kerf.chart.analysis"), "tpo,oi");
  assert.equal(await desk.stored("kerf.tape.grouping"), "trade");
  assert.deepEqual(JSON.parse(await desk.stored("kerf.links")).choices, { chart1: "lime" });
  assert.deepEqual((await frames()).map((f) => f.kind).sort(), ["chart", "dom", "order", "positions", "radar", "rules"]);
});

test("the export dialog: a row's Export starts with that layout; the theme is offered when the desk has one and goes into the file without its image or its path; a layout of a newer KERF is left out and said", { skip, timeout: 900_000 }, async () => {
  await desk.open({ workspace: true, prefs: { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(tree()), name: "Mine" } } }) } });
  await desk.page.waitFor(() => document.querySelectorAll("[data-ws-frame]").length === 6, { what: "six panels" });
  await watchDownloads();
  await pushTheme({ name: "Dusk", colors: { bid: "#a6e3a1" }, background: { image: "wall.png", dim: 0.3 } }, { file: "C:\\Users\\someone\\AppData\\Roaming\\kerf\\kerf-theme.toml", rev: 5 });
  await forgetImageErrors();
  await desk.post("/api/layouts/save", { name: "Flow", layout: { v: 2, workspace: captureWorkspace(tree()), account: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef" } });
  await desk.post("/api/layouts/save", { name: "From the future", layout: { v: 9 } });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().layouts.list().layouts.length === 2, { what: "two saved layouts" });
  await openMenu("[data-workspace-bar]");
  await desk.press("^Manage layouts", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelectorAll("[data-manager-row]").length === 2);
  await desk.press("^Export$", '[data-manager-row="Flow"]');
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="export"] [data-export-theme]') !== null, { what: "the theme option" });
  const ticks = await desk.page.evaluate(() => [...document.querySelectorAll("[data-export-pick]")].map((l) => [l.dataset.exportPick, l.querySelector("input").checked]));
  assert.deepEqual(ticks, [["screen", false], ["Flow", true], ["From the future", false]], "the row's layout, and only it");
  assert.match(await text("[data-export-theme]"), /Include the theme.*"Dusk" · 1 colour.*A background image does not travel/);
  await desk.page.click(() => document.querySelector("[data-export-theme] input"));
  await desk.page.click(() => document.querySelector('[data-export-pick="From the future"] input'));
  await desk.press("^Export 2 layouts$", '[data-ws-dialog="export"]');
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="export"] [data-error-line], [data-ws-dialog="export"] [role="alert"]') !== null || window.__files.length === 1, { what: "the answer" });
  const file = JSON.parse(await fileAt(0));
  assert.deepEqual(file.layouts.map((l) => l.name), ["Flow"], "the layout of a newer KERF could not be written");
  assert.deepEqual(file.theme, { name: "Dusk", colors: { bid: "#a6e3a1" }, background: { dim: 0.3 } });
  assert.ok(!/0xdead|account|AppData|wall\.png/.test(JSON.stringify(file)));
  assert.match(await text('[data-ws-dialog="export"]'), /Left out: "From the future": this layout was saved by a newer KERF \(format 9\)/, "and it is said");
  await forgetImageErrors();
  await desk.probe("the export dialog with its notice", '[data-ws-dialog="export"]');
});

test("the theme goes round: a desk with a theme exports it, the file is read on a desk without one, and the ticked theme is the look of the page afterwards (through the core's own validation)", { skip, timeout: 900_000 }, async () => {
  await desk.open({ workspace: true, prefs: { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(tree()), name: "Mine" } } }) } });
  await desk.page.waitFor(() => document.querySelectorAll("[data-ws-frame]").length === 6, { what: "six panels" });
  await watchDownloads();
  // this desk's theme file: the page's theme store holds what the core pushed, and the page wears it
  await pushTheme({ name: "Dusk", author: "A. Person", colors: { bid: "#a6e3a1" }, shape: { radius_card_px: 3 } }, { file: "C:\\Users\\someone\\AppData\\Roaming\\kerf\\kerf-theme.toml", rev: 2 });
  await desk.page.waitFor(() => document.documentElement.style.getPropertyValue("--k-bid") !== "", { what: "the page in the theme's colours" });
  const worn = await bidVar();
  assert.equal(worn, "166, 227, 161");
  // the dialog offers it, says what it is, and the file carries it (reduced to what a layouts file may hold)
  await openMenu("[data-workspace-bar]");
  await desk.press("^Export layouts", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="export"] [data-export-theme]') !== null, { what: "the theme option" });
  assert.match(await text("[data-export-theme]"), /"Dusk" by "A\. Person" · 1 colour/);
  await desk.page.click(() => document.querySelector("[data-export-theme] input"));
  await desk.press("^Export 1 layout$", '[data-ws-dialog="export"]');
  await desk.page.waitFor(() => window.__files.length === 1, { what: "the file" });
  const raw = await fileAt(0);
  const file = JSON.parse(raw);
  assert.deepEqual(file.theme, { name: "Dusk", author: "A. Person", colors: { bid: "#a6e3a1" }, shape: { radius_card_px: 3 } });
  assert.ok(!/AppData|someone|\.toml/.test(raw), "the path of the theme file does not travel");
  // another desk: no theme file (the core says so), the page is in its own colours again
  await pushTheme({}, { source: "default", rev: 3 });
  await desk.page.waitFor(() => document.documentElement.style.getPropertyValue("--k-bid") === "", { what: "the default look" });
  await desk.open({ workspace: false, prefs: {} });
  assert.equal(await bidVar(), "");
  // the file is read: the theme is shown and not applied until it is ticked
  await desk.clearRequests();
  await openMenu("main");
  await desk.press("^Manage layouts", "[data-layouts-menu]");
  await desk.page.waitFor(() => document.querySelector('[data-ws-dialog="manager"]') !== null);
  await desk.dropFile("[data-manager-drop]", "mine.json", raw);
  await desk.page.waitFor(() => document.querySelector("[data-manager-import-review]") !== null, { what: "the review" });
  assert.match(await text("[data-import-theme]"), /Also apply the theme of the file: "Dusk" by "A\. Person"/);
  assert.equal(await bidVar(), "", "looking at it changes nothing");
  assert.equal((await requests("/api/theme")).filter((r) => r.method === "POST").length, 0);
  // not ticked: the layout is imported and the look stays
  await desk.press("^Import 1$", "[data-manager-import-review]");
  await desk.page.waitFor(() => document.querySelector("[data-manager-import-review]") === null && document.querySelector('[data-manager-row="Mine"]') !== null, { what: "the import" });
  assert.equal(await bidVar(), "", "the theme was not ticked: the desk keeps its look");
  assert.equal((await requests("/api/theme")).filter((r) => r.method === "POST").length, 0);
  // ticked (the same file again, over the layout that is there): the core is asked once, and the page wears what the core answered
  await desk.dropFile("[data-manager-drop]", "mine.json", raw);
  await desk.page.waitFor(() => document.querySelector("[data-manager-import-review]") !== null, { what: "the review again" });
  await desk.page.click(() => document.querySelector("[data-import-theme] input"));
  await desk.press("^(Import 1|Replace 1 and import 1)$", "[data-manager-import-review]");
  await desk.page.waitFor(() => document.documentElement.style.getPropertyValue("--k-bid") !== "", { what: "the page in the theme of the file" });
  assert.equal(await bidVar(), worn, "the same colours as on the desk that exported it");
  const posts = (await requests("/api/theme")).filter((r) => r.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { theme: { name: "Dusk", author: "A. Person", colors: { bid: "#a6e3a1" }, shape: { radius_card_px: 3 } } });
  // text is never put into the page's style: a colour that is not one, a value out of range and a name that is CSS are refused or dropped before the core sees them
  await desk.clearRequests();
  const hostile = JSON.parse(raw);
  hostile.theme = { name: "x; } body { display: none", colors: { bid: "red; background: url(//evil)", ask: "#112233" }, shape: { radius_card_px: 99 }, "../evil": { a: 1 } };
  await desk.dropFile("[data-manager-drop]", "hostile.json", JSON.stringify(hostile));
  await desk.page.waitFor(() => document.querySelector("[data-manager-import-review]") !== null, { what: "the review of the hostile file" });
  await desk.page.click(() => document.querySelector("[data-import-theme] input"));
  await desk.press("^(Import 1|Replace 1 and import 1)$", "[data-manager-import-review]");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/theme" && r.method === "POST"), { what: "the post of the hostile theme", timeout: 8000 }).catch(() => {});
  const hostilePosts = (await requests("/api/theme")).filter((r) => r.method === "POST");
  for (const post of hostilePosts) assert.deepEqual(Object.keys(post.body.theme).sort(), ["colors", "name"], "only a name and a colour that is one reached the core");
  assert.equal(await desk.page.evaluate(() => document.querySelector("style")?.textContent.includes("evil") ?? false), false);
  assert.notEqual(await desk.page.evaluate(() => getComputedStyle(document.body).display), "none");
});
