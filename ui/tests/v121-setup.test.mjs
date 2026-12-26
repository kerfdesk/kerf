// v1.2.1, brief D: Setup from A to Z. Inside its five tabs (their names, order and navigation are untouched) every setting is a card with a name
// and one line of words, rare parameters sit under an Advanced fold in their card, one look for buttons, switches and fields, the empty states
// say what is not there and what to do, and the window is a dialog: Esc and the veil close it, a child dialog takes its own Esc first.
//
// In headless Chrome at 1920x1080 and 1280x720, as a real desk and on the sandbox, in Basic and in Advanced. Every test fails on a pageerror
// or a console.error of the page. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { SETUP_TABS } from "../src/setupSearch.ts";
import { measureContrast, shortOfAA } from "./contrast-probe.mjs";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-setup");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1280, 720],
];
const SETUP = "[data-setup]";
const TAB_MARK = { account: "[data-setup-tab=account]", risk: "[data-setup-tab=risk]", hotkeys: "[data-hotkey-editor]", workspace: "[data-setup-tab=workspace]", feeds: "[data-setup-tab=feeds]" };
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

async function openDesk(width, height, real) {
  await desk.open({ width, height });
  if (real) await desk.asRealDesk();
}
async function openSetup() {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
}
async function goTab(id) {
  await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), id);
  await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [id], what: `the ${id} tab` });
  await desk.page.waitFor((mark) => Boolean(document.querySelector(mark)), { args: [TAB_MARK[id]], what: `${id} on screen` });
  await desk.run(2);
}
async function goLevel(value) {
  await desk.page.click((v) => document.querySelector(`[data-setup] [data-level="${v}"]`), value);
  await desk.page.waitFor((v) => document.querySelector("[data-setup-level]")?.dataset.setupLevel === v, { args: [value], what: `${value} level` });
  await desk.frame();
}
const escape = () => desk.key("Escape");
const closed = (selector) => desk.page.waitFor((s) => document.querySelector(s) === null, { args: [selector], what: `${selector} gone` });

/** The state of the window: how it scrolls, what is cut, what the cards hold. */
const measure = () =>
  desk.page.evaluate(() => {
    const root = document.querySelector("[data-setup]");
    const modal = root.querySelector(".modal");
    const body = root.querySelector("[data-setup-body]");
    const visible = (el) => el.offsetParent !== null || getComputedStyle(el).position === "fixed";
    // the vertical scrollers inside the window: the body, and nothing else
    const scrollers = [...modal.querySelectorAll("*")].filter((el) => visible(el) && /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1).map((el) => el.dataset.setupBody !== undefined ? "body" : `${el.tagName.toLowerCase()}.${el.className}`.slice(0, 60));
    // text that is cut: a label, a button or a title that is not meant to end in an ellipsis and does not fit its box
    const cut = [...modal.querySelectorAll("button, h2, h3, label, .label, [data-setting-name], [data-setting-hint], [data-step-heading]")]
      .filter((el) => visible(el) && getComputedStyle(el).textOverflow !== "ellipsis" && !el.classList.contains("truncate") && !el.closest(".truncate, [data-setup-results]"))
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => `${el.tagName.toLowerCase()}: ${el.textContent.trim().slice(0, 40)}`);
    const cards = [...body.querySelectorAll(".set-card")].filter(visible).map((card) => ({
      id: card.dataset.setupControl ?? card.dataset.setupRow ?? card.dataset.hotkeyGroup ?? card.dataset.step ?? card.dataset.mcpInspectorMode ?? "?",
      title: (card.querySelector("[data-setting-name], [data-step-heading]")?.textContent ?? "").trim(),
      words: (card.querySelector("[data-setting-hint], [data-step-line], [data-fee-rate]")?.textContent ?? "").trim(),
      inside: card.parentElement?.closest(".set-card") !== null,
    }));
    return {
      modalSide: modal.scrollWidth - modal.clientWidth,
      bodySide: body.scrollWidth - body.clientWidth,
      bodyOverflow: getComputedStyle(body).overflowY,
      scrollers,
      cut,
      cards,
      tabs: [...root.querySelectorAll('[role="tab"]')].map((el) => el.getAttribute("aria-label")),
    };
  });

const TEXTS = ":where(h2, h3, p, label, button, .label, span, li, dt, dd, td, th, a)";
// a disabled control is not asked to read (WCAG 1.4.3), and neither is anything inside it: ConfirmButton draws its label in a span of its own
const NOT_FADED = ':not([aria-disabled="true"], [aria-disabled="true"] *, :disabled, :disabled *, .opacity-40, .opacity-40 *, .opacity-50, .opacity-50 *, .opacity-60, .opacity-60 *)';

for (const real of [true, false]) {
  for (const [width, height] of SIZES) {
    test(`${real ? "real desk" : "sandbox"} ${width}x${height}: every tab, Basic and Advanced, fits and scrolls once; its cards have a name and words and none holds another; the words read`, { skip }, async () => {
      await openDesk(width, height, real);
      await openSetup();
      for (const level of ["basic", "advanced"]) {
        await goLevel(level);
        for (const tab of SETUP_TABS) {
          const at = `${real ? "real" : "sandbox"} ${width}x${height} · ${tab.label} · ${level}`;
          await goTab(tab.id);
          // the sandbox's panels answer in a moment
          await desk.page.evaluate(() => {
            document.querySelector("[data-setup-body]").scrollTop = 0;
          });
          await desk.probe(at, SETUP);
          const m = await measure();
          assert.deepEqual(m.tabs, SETUP_TABS.map((t) => t.label), `${at}: the five tabs, in their order`);
          assert.ok(m.modalSide <= 1, `${at}: the window does not scroll sideways (${m.modalSide})`);
          assert.ok(m.bodySide <= 1, `${at}: nor does its body (${m.bodySide})`);
          assert.equal(m.bodyOverflow === "auto" || m.bodyOverflow === "scroll", true, `${at}: the body is the one scroller`);
          assert.deepEqual(m.scrollers.filter((s) => s !== "body"), [], `${at}: no scroller inside the window but its body`);
          assert.deepEqual(m.cut, [], `${at}: no text is cut`);
          assert.ok(m.cards.length >= 1, `${at}: the tab holds cards`);
          for (const card of m.cards) {
            assert.ok(card.title !== "", `${at} · ${card.id}: a card has a name`);
            assert.ok(card.words !== "", `${at} · ${card.id}: and a line of words`);
            assert.equal(card.inside, false, `${at} · ${card.id}: a card is not inside another`);
          }
          // the contrast of the words: AA, 3:1 for large text
          const rows = await desk.page.evaluate(measureContrast, `[data-setup-body] ${TEXTS}${NOT_FADED}`);
          assert.ok(rows.length > 5, `${at}: something was measured`);
          assert.deepEqual(shortOfAA(rows).slice(0, 5), [], `${at}: AA contrast`);
        }
      }
      assert.deepEqual(errors(), []);
    });
  }
}

test("the words: no Anti-Toxic, no cliche of the copy rules, no long dash; a description or a hint never starts with a lower-case letter", { skip }, async () => {
  await openDesk(1920, 1080, true);
  await openSetup();
  const BAD = /anti-toxic|toxic shield|seamless|robust|comprehensive|effortless|empower|supercharge|elevate|cutting-edge|next-generation|institutional-grade|game-changer|revolutioniz|delve|—/i;
  // a value that is code-like or a unit may start small
  const ALLOWED = /^(kerf|api\.|0x|python|curl|x-kerf|\d)/i;
  for (const level of ["basic", "advanced"]) {
    await goLevel(level);
    for (const tab of SETUP_TABS) {
      const at = `${tab.label} · ${level}`;
      await goTab(tab.id);
      const found = await desk.page.evaluate(() => {
        const root = document.querySelector("[data-setup-body]");
        const visible = (el) => el.offsetParent !== null;
        const words = [...root.querySelectorAll("[data-setting-hint], .set-card-hint, [data-step-line], .empty-title, .empty-hint, [data-field-hint], [data-advanced-toggle], [data-details-toggle]")].filter(visible).map((el) => el.textContent.trim()).filter(Boolean);
        return { all: document.querySelector("[data-setup]").textContent, words };
      });
      const bad = found.all.match(BAD);
      assert.equal(bad, null, `${at}: ${bad?.[0]}`);
      const small = found.words.filter((text) => /^[a-z]/.test(text) && !ALLOWED.test(text));
      assert.deepEqual(small, [], `${at}: a sentence starts with a capital letter`);
    }
  }
  assert.deepEqual(errors(), []);
});

test("the rare parameters of a card sit under its own Advanced fold: v1.3.1 the two cards are in All settings, their folds open there, a click folds them and the controls stay on the page, a search opens them", { skip }, async () => {
  await openDesk(1920, 1080, true);
  await openSetup();
  await goTab("risk");
  const fold = (id) => desk.page.evaluate((i) => {
    const el = document.querySelector(`[data-setup-control="${i}"] [data-advanced-fold]`);
    return el ? { open: el.dataset.advancedOpen, inputs: el.querySelectorAll("input, button").length, shown: el.querySelector("[data-advanced-body]").offsetParent !== null } : null;
  }, id);
  await goLevel("basic");
  for (const id of ["auto-be", "trailing"]) assert.equal(await fold(id), null, `${id}: rarely changed, not in Basic`);
  await goLevel("advanced");
  for (const id of ["auto-be", "trailing"]) {
    assert.equal((await fold(id))?.open, "1", `${id}: open in All settings at once`);
    await desk.page.click((i) => document.querySelector(`[data-setup-control="${i}"] [data-advanced-toggle]`), id);
    await desk.frame();
    const closedFold = await fold(id);
    assert.deepEqual([closedFold.open, closedFold.shown], ["0", false], `${id}: a click folds it`);
    assert.ok(closedFold.inputs > 0, `${id}: its controls are on the page, folded`);
  }
  // the card's main control is not behind the fold
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-control="auto-be"] input[aria-label^="The profit"]').offsetParent !== null), true, "the trigger is shown");
  await desk.page.click(() => document.querySelector('[data-setup-control="auto-be"] [data-advanced-toggle]'));
  await desk.frame();
  assert.deepEqual(Object.values(await fold("auto-be")).slice(0, 1), ["1"], "a click opens it");
  assert.equal((await fold("trailing")).open, "0", "the other card is as it was left");
  // the search takes the user into a fold: the card's own hit shows it
  await desk.typeInto("[data-setup-search]", "trailing defaults");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-results] [data-setup-hit="trailing"]')), { what: "the hit" });
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="trailing"] [data-advanced-fold]')?.dataset.advancedOpen === "1", { what: "the fold opened by the search" });
  assert.deepEqual(errors(), []);
});

test("Esc closes Setup, a click on the veil closes it, and a child dialog takes its own Esc and its own veil first", { skip }, async () => {
  await openDesk(1920, 1080, true);
  await openSetup();
  // the window is a .modal and, since v1.2.3, a modal dialog for the keyboard and the screen reader (role=dialog, aria-modal): the one dialog of the page until it opens a child
  assert.deepEqual(await desk.page.evaluate(() => [document.querySelector("[data-setup] .modal") !== null, document.querySelectorAll('[role="dialog"]').length, document.querySelector("[data-setup] .modal").getAttribute("aria-modal")]), [true, 1, "true"]);
  await escape();
  await closed(SETUP);

  // a click on the dimmed page closes it
  await openSetup();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: 4, y: 4, button: "left", clickCount: 1 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: 4, y: 4, button: "left", clickCount: 1 });
  await closed(SETUP);

  // the consent dialog of the market feeds is a child: its Esc closes it alone, the second closes Setup
  await openSetup();
  await goLevel("advanced");
  await goTab("feeds");
  await desk.page.click(() => document.querySelector('[data-setup-control="reference-feeds"] [role=switch]'));
  await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") !== null, { what: "the consent dialog" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-reference-consent]").getAttribute("aria-modal")), "true");
  // the focus goes round the dialog and the two kill switches of the page behind its veil (v1.2.3: CANCEL ALL and FLATTEN ALL stay open over a dialog) and never anywhere else
  for (let i = 0; i < 5; i += 1) {
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-reference-consent]").contains(document.activeElement) || document.activeElement?.closest("[data-kill-switches]") !== null), true, `Tab ${i + 1} stays in the dialog or on a kill switch`);
  }
  await escape();
  await closed("[data-reference-consent]");
  assert.equal(await desk.exists(SETUP), true, "Setup is still open");
  // a click on the veil of the child closes the child only
  await desk.page.click(() => document.querySelector('[data-setup-control="reference-feeds"] [role=switch]'));
  await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") !== null, { what: "the consent dialog again" });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: 4, y: 4, button: "left", clickCount: 1 });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: 4, y: 4, button: "left", clickCount: 1 });
  await closed("[data-reference-consent]");
  assert.equal(await desk.exists(SETUP), true, "Setup is still open after the child's veil");
  await escape();
  await closed(SETUP);
  assert.deepEqual(errors(), []);
});

test("the Connect wallet wizard button is at the top of Account & Mode: it opens the wizard and closes Setup", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await openDesk(width, height, true);
    await openSetup();
    await goTab("account");
    const first = await desk.page.evaluate(() => {
      const button = document.querySelector("[data-open-wizard]");
      const card = document.querySelector("[data-setup-body] .set-card");
      return { text: button?.textContent.trim(), firstCard: card?.contains(button) ?? false, shown: button?.offsetParent !== null };
    });
    assert.deepEqual(first, { text: "Open the Connect wallet wizard", firstCard: true, shown: true }, `${width}x${height}: the first card of the tab`);
    await desk.page.click(() => document.querySelector("[data-open-wizard]"));
    await desk.page.waitFor(() => document.querySelector("[data-connect-wizard]") !== null, { what: "the wizard" });
    await desk.page.waitFor(() => document.querySelector("[data-setup]") === null, { what: "Setup closed" });
    assert.deepEqual(errors(), [], `${width}x${height}`);
  }
});

test("empty states: what is not there in one line and the one next thing to do", { skip }, async () => {
  await openDesk(1920, 1080, true);
  await openSetup();
  // no agent key: Advanced, the key's card
  await goLevel("advanced");
  await goTab("account");
  await desk.page.click(() => document.querySelector('[data-setup-control="key-storage"] [data-fold-toggle]'));
  await desk.frame();
  const agent = await desk.page.evaluate(() => {
    const empty = document.querySelector('[data-setup-control="key-storage"] .empty-state');
    return empty ? { title: empty.querySelector(".empty-title")?.textContent, hint: empty.querySelector(".empty-hint")?.textContent } : null;
  });
  assert.deepEqual(agent, { title: "No agent key yet", hint: "The first one is made in step 2." });
  // no hotkey matches the filter
  await goTab("hotkeys");
  await desk.typeInto("[data-hotkey-filter]", "qqqqqq");
  await desk.frame();
  assert.match(await desk.text('[data-empty-state="no-action"]'), /^No action matches "qqqqqq" Try another word/);
  // no MCP client, no call in the audit log
  await goTab("feeds");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-empty-state="no-clients"]')), { what: "the clients' empty state" });
  assert.match(await desk.text('[data-empty-state="no-clients"]'), /^No assistant has called the server yet Connect one/);
  assert.match(await desk.text('[data-empty-state="no-audit"]'), /^No calls yet /);
  // the Inspector with the server off
  assert.match(await desk.text('[data-empty-state="mcp-off"]'), /^The MCP server is off Switch it on above/);
  await desk.probe("empty states", SETUP);
  assert.deepEqual(errors(), []);
});

test("one look: the buttons of Setup are one height, every switch is the same switch, every field is a .field with the accent ring", { skip }, async () => {
  await openDesk(1920, 1080, true);
  await openSetup();
  await goLevel("advanced");
  const seen = { heights: new Set(), switches: new Set(), fieldsBad: [] };
  for (const tab of ["account", "risk", "workspace", "feeds"]) {
    await goTab(tab);
    const found = await desk.page.evaluate(() => {
      const visible = (el) => el.offsetParent !== null;
      const body = document.querySelector("[data-setup-body]");
      // the buttons that are not a row action, a tab or a segment: the ones at the right of a row of Setup
      const heights = [...body.querySelectorAll(".set-row > div:not(.order-5) > .btn, .set-row > .btn")].filter(visible).filter((b) => !b.classList.contains("btn-lime")).map((b) => Math.round(b.getBoundingClientRect().height));
      const switches = [...body.querySelectorAll('[role="switch"]')].filter(visible).map((el) => {
        const track = el.firstElementChild?.getBoundingClientRect();
        return track ? `${Math.round(track.width)}x${Math.round(track.height)}` : "none";
      });
      const fieldsBad = [...body.querySelectorAll("input:not([type=checkbox]):not([type=hidden]), select")].filter(visible).filter((el) => !el.classList.contains("field")).map((el) => el.getAttribute("aria-label") ?? el.placeholder ?? el.tagName);
      return { heights, switches, fieldsBad };
    });
    for (const h of found.heights) seen.heights.add(h);
    for (const s of found.switches) seen.switches.add(s);
    seen.fieldsBad.push(...found.fieldsBad);
  }
  assert.equal(seen.heights.size, 1, `the buttons of the cards share one height: ${[...seen.heights]}`);
  assert.deepEqual([...seen.switches], ["32x18"], "every switch is 32 x 18");
  assert.deepEqual(seen.fieldsBad, [], "every field is a .field");
  // the focus ring of a field
  await goTab("risk");
  // the white ring is the keyboard's (v1.3.1): a key first, then the field
  await desk.key("Tab");
  await desk.page.evaluate(() => document.querySelector('[data-setup-control="max-notional"] input').focus());
  await desk.settled();
  const ring = await desk.page.evaluate(() => {
    const style = getComputedStyle(document.querySelector('[data-setup-control="max-notional"] input'));
    return { border: style.borderTopColor, shadow: style.boxShadow };
  });
  assert.equal(ring.border, "rgb(182, 187, 193)", "the accent border");
  assert.match(ring.shadow, /rgba\(182, 187, 193/, "and its ring");
  assert.deepEqual(errors(), []);
});

test("the shared primitives: Empty and EmptyState draw .empty-state; a switch that is on is lime and the lime button is the one of its screen", { skip }, async () => {
  await openDesk(1920, 1080, true);
  await openSetup();
  await goTab("account");
  // no account: one card and one lime button, the wizard's (v1.3.1); the browser wallet and the pasted address are in the fold under it, graphite
  const lime = await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-body] .btn-lime")].map((b) => b.textContent.trim()));
  assert.deepEqual(lime, ["Open the Connect wallet wizard"], "one lime button on the tab");
  await goLevel("advanced");
  await goTab("workspace");
  const on = await desk.page.evaluate(() => [...document.querySelectorAll('[role="switch"][aria-checked="true"] > span')].filter((el) => el.offsetParent !== null).every((el) => el.classList.contains("sw-on")));
  assert.equal(on, true, "an ON switch wears sw-on");
  assert.deepEqual(errors(), []);
});
