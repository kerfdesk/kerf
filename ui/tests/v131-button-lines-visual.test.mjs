// No button lies on the words of another line (lead, 24.12: "Use the default" under a field of its own limit was carried to the next line and its edge ran over
// the letters above). Every page of the four modes and Setup, folds open, at 1280, 1440 and 1920; and a text button in a paragraph of every width.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buttonsOnWords } from "./button-lines.mjs";
import { skip, startDesk } from "./desk-page.mjs";

const SIZES = [[1280, 800], [1440, 900], [1920, 1080]];
let desk;
before(async () => {
  if (!skip) desk = await startDesk("v131-button-lines");
});
after(async () => {
  await desk?.stop();
});

const wait = (code, what, args = []) => desk.page.waitFor(code, { what, args });
const key = (name, code) => desk.key(name, { windowsVirtualKeyCode: code });
/** What lies on words here, and further down every box that scrolls. */
async function look(where, root = "body") {
  const found = [];
  for (let screen = 0; screen < 12; screen += 1) {
    await desk.frame();
    for (const hit of await desk.page.evaluate(buttonsOnWords, root)) found.push({ where, ...hit });
    const more = await desk.page.evaluate((r) => {
      let moved = false;
      for (const box of document.querySelectorAll(`${r} *`)) {
        if (box.scrollHeight - box.clientHeight < 8 || !/auto|scroll/.test(getComputedStyle(box).overflowY) || box.clientHeight < 80) continue;
        const from = box.scrollTop;
        box.scrollTop += Math.round(box.clientHeight * 0.8);
        moved ||= box.scrollTop !== from;
      }
      return moved;
    }, root);
    if (!more) break;
  }
  return found;
}
const unfold = (root) =>
  desk.page.evaluate((r) => {
    for (const head of document.querySelectorAll(`${r} [data-fold-toggle][aria-expanded="false"]`)) head.click();
  }, root);

test("the four modes, every page, folds open: no button lies on the words of another line", { skip, timeout: 300_000 }, async () => {
  const found = [];
  for (const [width, height] of SIZES) {
    await desk.open({ width, height, desk: "modes", labs: false });
    await desk.post("/api/proposals/settings", { double_confirm_usd: 70 });
    await desk.post("/api/mcp/config", { read_only: false });
    await desk.post("/api/proposals/simulate", { coin: "HYPE" });
    for (const [name, code] of [["F2", 113], ["F3", 114], ["F4", 115], ["F8", 119]]) {
      await key(name, code);
      await desk.frame();
      const pages = await desk.page.evaluate(() => [...document.querySelectorAll("[data-desk-page]")].filter((b) => b.offsetParent).map((b) => b.dataset.deskPage));
      for (const page of pages.length > 0 ? pages : [""]) {
        if (page) await desk.page.click((id) => document.querySelector(`[data-desk-page="${id}"]`), page);
        await desk.frame();
        await unfold("main");
        found.push(...(await look(`${width} ${name} ${page}`)));
      }
    }
  }
  assert.deepEqual(found, []);
  assert.deepEqual(desk.page.errors, []);
});

test("Setup, every tab, folds open: no button lies on the words of another line", { skip, timeout: 300_000 }, async () => {
  const found = [];
  for (const [width, height] of SIZES) {
    await desk.open({ width, height, desk: "modes", labs: false });
    await desk.page.click(() => document.querySelector("[data-setup-open], [data-desk-setup]") ?? [...document.querySelectorAll("header button")].find((b) => /setup/i.test(`${b.title} ${b.ariaLabel}`)));
    await wait(() => document.querySelector("[data-setup-tab-button]") !== null, "Setup");
    const tabs = await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-tab-button]")].map((b) => b.dataset.setupTabButton));
    assert.ok(tabs.length >= 4, `the tabs of Setup: ${tabs}`);
    for (const tab of tabs) {
      await desk.page.click((id) => document.querySelector(`[data-setup-tab-button="${id}"]`), tab);
      await desk.frame();
      await unfold('[role="dialog"]');
      found.push(...(await look(`${width} Setup ${tab}`, '[role="dialog"]')));
    }
  }
  assert.deepEqual(found, []);
});

test("a limit of one's own has its button on a line of its own", { skip }, async () => {
  await desk.open({ width: 1280, height: 800, desk: "modes", labs: false });
  await desk.post("/api/proposals/settings", { double_confirm_usd: 70 });
  await key("F4", 115);
  await desk.page.click(() => document.querySelector('[data-desk-page="agent"]'));
  await wait(() => document.querySelector("[data-proposal-limit-default]") !== null, "Use the default");
  const [words, button] = await desk.page.evaluate(() => ["[data-proposal-limit-own] p", "[data-proposal-limit-default]"].map((s) => document.querySelector(s).getBoundingClientRect().toJSON()));
  assert.ok(button.top - words.bottom >= 4, `the button is ${button.top - words.bottom} px under the words`);
});

test("a text button in a paragraph of any width stays off the line above and the line below", { skip }, async () => {
  await desk.open({ width: 1280, height: 800, desk: "modes", labs: false });
  const { bad, carried } = await desk.page.evaluate(() => {
    const p = document.createElement("p");
    p.className = "text-read leading-snug";
    p.style.cssText = "position:fixed;left:20px;top:60px;z-index:9999";
    p.innerHTML = 'Some words that stand before the button of this paragraph <button type="button" class="link-btn">Use the default</button> and some that come after it, as long again.';
    document.body.append(p);
    const button = p.querySelector("button");
    const out = { bad: [], carried: 0 };
    for (let width = 160; width <= 640; width += 7) {
      p.style.width = `${width}px`;
      const b = button.getBoundingClientRect();
      if (b.left < 22) out.carried += 1;
      for (const node of [p.firstChild, p.lastChild]) {
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) {
          const mid = (r.top + r.bottom) / 2;
          // another line: its middle is not within the button
          if (mid > b.top && mid < b.bottom) continue;
          if (Math.min(b.bottom, r.bottom) - Math.max(b.top, r.top + 2.5) > 0) out.bad.push(width);
        }
      }
    }
    p.remove();
    return out;
  });
  assert.ok(carried > 3, "the button was carried to a line of its own at some widths, so the check says something");
  assert.deepEqual(bad, []);
});
