// /demo?embed=1 in a frame of this site, where the first page shows it in the place of its picture: the desk alone in 1280x800, nothing over or under
// it, nothing moving while it loads. By itself the same address is the whole page, and another site cannot frame it. Run after `npm run build`.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
import { DIST, headersFor, parseHeaders, serveDist } from "./dist-host.mjs";

const browser = findBrowser();
const built = existsSync(path.join(DIST, "demo.html"));
const skip = !built ? "no dist/ yet: run `npm run build` first" : browser ? false : "no Chrome, Chromium or Edge on this machine";
let host;
let page;
before(async () => {
  if (skip) return;
  host = await serveDist();
  page = await launch(browser, { width: 1440, height: 1000, labs: false });
  page.desk = "modes";
});
after(async () => {
  await page?.close();
  await host?.close();
});

test("only a page of this site may frame the demo, and no other page can be framed", { skip: !built && "no dist/ yet" }, () => {
  const rules = parseHeaders(readFileSync(path.join(DIST, "_headers"), "utf8"));
  for (const [where, ancestors, options] of [["/", "'none'", "DENY"], ["/docs", "'none'", "DENY"], ["/check", "'none'", "DENY"], ["/demo", "'self'", "SAMEORIGIN"]]) {
    const headers = headersFor(rules, where);
    assert.match(headers.get("content-security-policy"), new RegExp(`frame-ancestors ${ancestors}$`), where);
    assert.equal(headers.get("x-frame-options"), options, where);
  }
  assert.match(headersFor(rules, "/").get("content-security-policy"), /frame-src 'self';/);
});

for (const width of [1440, 800]) {
  test(`in a frame of 1280x800 on a page ${width} wide: the desk alone, and nothing in it moves while it loads`, { skip, timeout: 90_000 }, async () => {
    await page.viewport(width, 1000);
    await page.goto(`${host.origin}/docs`);
    page.errors.length = 0;
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      Object.assign(frame, { id: "try", width: "1280", height: "800", src: "/demo?embed=1&seed=7" });
      Object.assign(frame.style, { position: "fixed", left: "0", top: "0", border: "0", zIndex: "99" });
      document.body.append(frame);
    });
    await page.waitFor(() => document.querySelector("#try").contentDocument?.querySelector("[data-desk-bar]") !== null && Boolean(document.querySelector("#try").contentWindow.__KERF_SANDBOX__?.desk()), { timeout: 40_000, what: "the desk in the frame" });
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const seen = await page.evaluate(async () => {
      const inside = document.querySelector("#try").contentWindow;
      const doc = inside.document;
      const bar = doc.querySelector("[data-desk-bar]").getBoundingClientRect();
      const moved = await new Promise((resolve) => {
        const shifts = [];
        new inside.PerformanceObserver((list) => shifts.push(...list.getEntries())).observe({ type: "layout-shift", buffered: true });
        // with a cold cache the browser lays the text out before the style is there and counts the change; nothing is drawn until then, so nobody sees it
        const drawn = inside.performance.getEntriesByName("first-paint")[0]?.startTime ?? 0;
        setTimeout(() => resolve(shifts.filter((one) => one.startTime >= drawn)), 300);
      });
      const box = (rect) => [rect.x, rect.y, rect.width, rect.height].map(Math.round).join(",");
      const name = (node) => (node ? `${node.nodeName}${node.id ? `#${node.id}` : ""}.${String(node.className ?? node.data ?? "").slice(0, 60)}` : "gone");
      const shown = (selector) => [...doc.querySelectorAll(selector)].some((el) => el.getClientRects().length > 0);
      return {
        bar: [bar.left, bar.top, bar.right],
        root: ["width", "height"].map((side) => doc.querySelector("#root").getBoundingClientRect()[side]),
        scrolls: [doc.documentElement.scrollWidth > 1280, doc.documentElement.scrollHeight > 800],
        strip: shown('[aria-label="About this page"]'),
        about: shown("#about-demo"),
        moved: moved.reduce((sum, one) => sum + one.value, 0),
        // what moved and when: a shift that shows on one machine of ten is found by its words alone
        movers: moved.map((one) => `${one.value.toFixed(3)} at ${Math.round(one.startTime)} ms: ${one.sources.map((from) => `${name(from.node)} ${box(from.previousRect)} -> ${box(from.currentRect)}`).join("; ")}`),
      };
    });
    assert.deepEqual(seen.bar, [0, 0, 1280], "the desk begins at the frame's corner");
    assert.deepEqual(seen.root, [1280, 800]);
    assert.deepEqual(seen.scrolls, [false, false]);
    assert.deepEqual([seen.strip, seen.about], [false, false]);
    assert.ok(seen.moved < 0.02, `layout shift ${seen.moved}: ${seen.movers.join(" | ")}`);
    assert.deepEqual(page.errors, []);
    if (process.env.KERF_EMBED_SHOT) await page.screenshot(`${process.env.KERF_EMBED_SHOT}-${width}.png`);
  });
}

test("opened by itself, ?embed=1 is the whole page: the strip that says what it is", { skip, timeout: 60_000 }, async () => {
  await page.viewport(1440, 900);
  await page.goto(`${host.origin}/demo?embed=1&seed=7`);
  await page.waitFor(() => document.querySelector('[aria-label="About this page"]') !== null, { timeout: 30_000, what: "the strip" });
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains("embedded")), false);
});
