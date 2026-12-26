// A theme and a layout an agent proposes, in a real browser on the desk's simulated core (v1.2.3): the notice (the name, the colours that tell most, the three buttons
// of a theme and the two of a layout, the agent's words as text), Preview (this page only: the page's colours change, no route that writes is called, the bar says whose
// theme it is, Discard goes back), Apply (a person's click: the theme is the desk's now, one click to take it back; a layout is saved as a new one of its own and the
// person switches to it), Reject, a hostile proposal that makes none, and that none of it sits outside the window at 1280x720.
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
let page;

before(async () => {
  if (skip) return;
  desk = await startDesk("look-proposals");
  page = desk.page;
});

after(async () => {
  await desk?.stop();
});

const ACCENT = "136, 192, 208";
const theme = (name = "Dusk") => ({ name, colors: { canvas: "#0e1117", accent: "#88c0d0", bid: "#a5bf8e", ask: "#d48d92" }, shape: { gap_px: 4 } });
const accent = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--k-accent").trim());
const propose = (kind, args, client) => page.evaluate((k, a, c) => window.__KERF_SANDBOX__.proposeLook(k, a, c), kind, args, client);
const tryPropose = (kind, args) =>
  page.evaluate(
    (k, a) => {
      try {
        window.__KERF_SANDBOX__.proposeLook(k, a);
        return "taken";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    kind,
    args,
  );
const card = () => page.evaluate(() => document.querySelector("[data-look-card]")?.getAttribute("data-look-card") ?? null);
const writes = () => page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/theme" && r.method !== "GET").length);
const click = async (selector) => {
  await page.click(`(() => document.querySelector(${JSON.stringify(selector)}))`);
  await desk.frame();
};

test("a theme proposal shows its name and colours as text, and the three buttons of a look: no key to confirm it", async () => {
  if (skip) return;
  await desk.open({ width: 1536, height: 864 });
  const before = await accent();
  const row = await propose("theme", { theme: theme("Dusk"), reason: "a calmer look for the evening" });
  assert.equal(row.kind, "theme");
  await page.waitFor(() => document.querySelector("[data-look-card]") !== null, { what: "the card of the proposal" });
  const view = await page.evaluate(() => {
    const el = document.querySelector("[data-look-card]");
    return {
      label: el.querySelector("[data-look-label]").textContent,
      source: el.querySelector("[data-look-source]").textContent,
      title: el.querySelector("[data-look-title]").textContent,
      swatches: [...el.querySelectorAll("[data-look-swatch]")].map((s) => s.getAttribute("data-look-swatch")),
      buttons: [...el.querySelectorAll("button")].map((b) => b.textContent.trim()),
      keys: el.querySelectorAll("kbd, [aria-keyshortcuts]").length,
      html: el.querySelectorAll("a, img, script, style, iframe").length,
    };
  });
  assert.deepEqual([view.label, view.source, view.title], ["Theme", "mcp:test-agent", "Dusk"]);
  assert.deepEqual(view.swatches, ["canvas", "accent", "bid", "ask"], "the colours that tell most, in their order");
  assert.deepEqual(view.buttons, ["Preview", "Apply", "Reject"]);
  assert.equal(view.keys, 0, "a look has no hotkey");
  assert.equal(view.html, 0, "an agent's words are text: no link, no picture, no script");
  assert.equal(await accent(), before, "a proposal changes nothing of the page");
  assert.equal(await writes(), 0);
});

test("Preview changes this page and writes nothing; the bar says whose theme it is; Discard goes back", async () => {
  if (skip) return;
  const before = await accent();
  await click("[data-look-preview]");
  await page.waitFor(() => document.querySelector("[data-look-preview-bar]") !== null, { what: "the preview bar" });
  assert.equal(await accent(), ACCENT, "the page shows the proposed accent");
  assert.equal(await desk.text("[data-look-preview-bar] span"), "Previewing mcp:test-agent's theme");
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-look-preview-bar] button")].map((b) => b.textContent.trim())), ["Apply", "Discard"]);
  assert.equal(await writes(), 0, "a preview writes no theme");
  assert.equal(await page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/theme", {}).body.data.source), "default", "the desk's own theme is as it was");
  await click("[data-look-bar-discard]");
  assert.equal(await desk.exists("[data-look-preview-bar]"), false);
  assert.equal(await accent(), before, "Discard puts the page's own look back");
  assert.equal(await card() !== null, true, "the proposal still waits");
});

test("Apply is a click: the theme becomes the desk's, a line says so, and one click takes it back", async () => {
  if (skip) return;
  const before = await accent();
  await page.waitFor(() => document.querySelector("[data-look-apply]:not([disabled])") !== null, { what: "the card, read" });
  await click("[data-look-preview]");
  await page.waitFor(() => document.querySelector("[data-look-preview-bar]") !== null, { what: "the preview bar" });
  await click("[data-look-bar-apply]");
  await page.waitFor(() => document.querySelector("[data-look-result='applied']") !== null, { what: "the line of what became of it" });
  assert.equal(await desk.exists("[data-look-preview-bar]"), false, "the preview is over");
  assert.equal(await desk.exists("[data-look-card]"), false, "the proposal left the queue");
  assert.equal(await accent(), ACCENT);
  assert.equal(await page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/theme", {}).body.data.theme.colors.accent), "#88c0d0");
  assert.match(await desk.text("[data-look-result='applied']"), /^Theme "Dusk" applied/);
  assert.equal(await writes(), 0, "the page never writes a theme itself: the desk does, on the proposal's own route");
  assert.equal(await page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path.startsWith("/api/look-proposals/") && r.path.endsWith("/apply")).length), 1);
  await click("[data-look-undo]");
  await page.waitFor(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/theme", {}).body.data.source === "default", { what: "the earlier theme back" });
  assert.equal(await accent(), before);
});

test("Reject changes nothing, and a hostile proposal makes none", async () => {
  if (skip) return;
  await propose("theme", { theme: theme("Another") }, "second-agent");
  // one of a kind waits, whatever the agents call themselves: the second look is a layout
  await propose("layout", { layout: { v: 1, tab: "smart" }, name: "Third" }, "third-agent");
  await page.waitFor(() => document.querySelectorAll("[data-look-card]").length >= 1 && document.querySelector("[data-look-reject]:not([disabled])") !== null, { what: "the card, read" });
  const rejects = () => page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path.endsWith("/reject")).length);
  const sent = await rejects();
  await click("[data-look-reject]");
  await page.waitFor((n) => window.__KERF_SANDBOX__.requests.filter((r) => r.path.endsWith("/reject")).length === n, { args: [sent + 1], what: "the reject sent" });
  await desk.run(1);
  // the look that takes the rejected one's place has not been read: the press aimed at the one before it does nothing (the screen audit of 1.3.0, U-7)
  await page.waitFor(() => /Third/.test(document.querySelector("[data-look-card]")?.textContent ?? ""), { what: "the next look" });
  await click("[data-look-reject]");
  assert.equal(await rejects(), sent + 1, "a press on a look that has just come up is not for it");
  await page.waitFor(() => document.querySelector("[data-look-reject]:not([disabled])") !== null, { what: "the next look, read" });
  await click("[data-look-reject]");
  await page.waitFor(() => document.querySelector("[data-look-card]") === null, { what: "both gone" });
  await page.waitFor(() => document.querySelector("[data-look-result='rejected']") !== null, { what: "the rejected line" });
  assert.match(await desk.text("[data-look-result='rejected']"), /^(Theme "Another"|Layout "Third") rejected/);
  for (const [args, word] of [
    [{ theme: { name: "<script>alert(1)</script>" } }, "bad_look: name is plain words"],
    [{ theme: { colors: { bid: "nope" } } }, "theme_invalid: colors.bid"],
    [{ theme: { mood: 1 } }, "theme_invalid: mood"],
    [{ theme: { background: { image: "https://evil.example/w.png" } } }, "theme_invalid: background.image"],
  ]) assert.ok((await tryPropose("theme", args)).includes(word), word);
  assert.equal(await desk.exists("[data-look-card]"), false, "no card for a refused proposal");
  assert.equal(await writes(), 0);
});

test("a layout proposal lists what the page's import takes, is saved as a new layout of its own, and offers the switch", async () => {
  if (skip) return;
  await propose("layout", { layout: { v: 1, tab: "smart", charts: { layout: "2" } }, name: "Beside", reason: "the order panel next to the chart" });
  await page.waitFor(() => document.querySelector("[data-look-card][data-look-kind='layout']") !== null, { what: "the layout card" });
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-look-card] button")].map((b) => b.textContent.trim())), ["Apply", "Reject"]);
  await page.waitFor(() => document.querySelector("[data-look-panels]") !== null, { what: "the panels the page read" });
  assert.equal(await desk.text("[data-look-panels]"), "no panels: the classic page");
  const taken = await page.evaluate(() => window.__KERF_SANDBOX__.desk().request("POST", "/api/layouts/save", { name: "test-agent: Beside", layout: { v: 1, tab: "radar" } }).body.ok);
  assert.equal(taken, true, "a layout of the person's own, with the very name the proposal would take");
  await page.waitFor(() => document.querySelector("[data-look-apply]:not([disabled])") !== null, { what: "the card, read" });
  await click("[data-look-apply]");
  // the line of the theme before it may still stand: wait for the layout's own
  await page.waitFor(() => /^Layout/.test(document.querySelector("[data-look-result='applied']")?.textContent ?? ""), { what: "the saved line" });
  assert.match(await desk.text("[data-look-result='applied']"), /^Layout "Beside" saved as the layout "test-agent: Beside 2"/, "never over the person's own");
  const saved = await page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/layouts", {}).body.data.layouts.map((l) => [l.name, l.layout.tab]));
  assert.deepEqual(saved, [["test-agent: Beside", "radar"], ["test-agent: Beside 2", "smart"]]);
  assert.equal(await desk.exists("[data-look-switch]"), true);
});

test("the notice sits inside the window at 1280x720", async () => {
  if (skip) return;
  await desk.open({ width: 1280, height: 720 });
  await propose("theme", { theme: theme("Edge case with a rather long name that goes on and on for a while") });
  await page.waitFor(() => document.querySelector("[data-look-card]") !== null, { what: "the card" });
  const box = await page.evaluate(() => {
    const r = document.querySelector("[data-look-card]").getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: innerWidth, h: innerHeight };
  });
  assert.ok(box.left >= 0 && box.right <= box.w && box.top >= 0 && box.bottom <= box.h, JSON.stringify(box));
  assert.equal(await page.evaluate(() => document.querySelector("[data-look-card]").scrollWidth <= document.querySelector("[data-look-card]").clientWidth + 1), true, "the long name is cut, not spilled");
});
