// KERF v1.2.1, brief A: the ORDER ENTRY ticket, in headless Chrome on the desk's simulated core, at 1920x1080 and 1280x720, on the classic
// page and in the Clean workspace.
//   1. the action button is the colour of its side (emerald on a buy, red with white text on a sell) for every order type and for a spot pair;
//      an order that cannot be sent makes it really `disabled` with one short reason right under it, and a click sends nothing
//   2. the three capsules (order type, side, how the size is given) are ONE control of equal segments, whole at every panel width from 300 px
//   3. exactly one vertical scroller in ORDER ENTRY, none at all in the basic modes at 1920x1080, and the action button always on screen
//   4. one leverage control (the button), no LEV field; its popover says the margin of the typed size, or what the balance could carry, and has a risk scale
//   5. the High RTT badge once; switching the size mode moves nothing above the foot and leaves no empty box; one name for the shield
//   6. the classic page's chart keeps 300 px at 1280x720 with nothing working and 260 px beside one working Smart Maker
// KERF_SHOTS=<folder> saves a screenshot of each screen. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-order-entry");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1280, 720],
];
const LAYOUTS = ["classic", "clean"];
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

const BUY = "rgb(33, 195, 146)";
const SELL = "rgb(200, 54, 66)";
const WHITE = "rgb(255, 255, 255)";
const FOOT_BUTTON = "[data-ticket-foot] [data-ticket-action] button";
const SIZE_FIELD = '[data-ticket-group="size"] input';

/** The desk on the classic page's Smart Maker tab, or in the Clean workspace; the ticket (and its foot) is the page's. */
async function openLayout(layout, [width, height], { prefs = {}, edit = null, editArgs = [] } = {}) {
  if (layout === "classic") {
    await desk.open({ width, height, prefs, labs: false });
    await GOT_IT();
    if (edit) await rewriteState(edit, ...editArgs);
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  } else {
    await desk.open({ width, height, prefs: { ...seedWorkspace("clean"), ...prefs }, workspace: true, labs: false });
    await GOT_IT();
    if (edit) await rewriteState(edit, ...editArgs);
  }
  await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [FOOT_BUTTON], what: "the ticket's action in its foot" });
  await desk.run(6);
  await desk.settled();
}

/** the core's state messages are rewritten by `edit` (a function of the message, shipped as text) */
const rewriteState = (edit, ...args) =>
  desk.page.evaluate((source, rest) => {
    const rewrite = new Function(`return (${source})`)();
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? rewrite(message, ...rest) : message);
  }, String(edit), args);

const ACCOUNT = (m, free, equity) => ({ ...m, session: { ...m.session, account_value: equity ?? free, withdrawable: free } });
const MAX_LEVERAGE = (m, max) => ({ ...m, selected: { ...m.selected, leverage: m.selected.leverage ? { ...m.selected.leverage, max } : m.selected.leverage } });

const modeButton = (name) => (word) => [...document.querySelectorAll("[data-ticket-modes] button")].find((b) => b.getAttribute("aria-label").includes(word));
const pickMode = async (word) => {
  await desk.page.click(modeButton(), word);
  await desk.page.waitFor((w) => [...document.querySelectorAll("[data-ticket-modes] button")].find((b) => b.getAttribute("aria-label").includes(w))?.getAttribute("aria-pressed") === "true", { args: [word], what: `the ${word} form` });
  await desk.frame();
  await desk.settled();
};
const pickSide = async (side) => {
  await desk.page.click((s) => [...document.querySelectorAll("[data-ticket-form] [data-ticket-side] button")].find((b) => (s === "sell" ? /^sell/i : /^buy/i).test(b.textContent.trim())), side);
  await desk.page.waitFor((s) => [...document.querySelectorAll("[data-ticket-form] [data-ticket-side] button")].find((b) => (s === "sell" ? /^sell/i : /^buy/i).test(b.textContent.trim()))?.getAttribute("aria-pressed") === "true", { args: [side], what: `the ${side} side` });
  await desk.frame();
  await desk.settled();
};
/** the action button as the page paints it */
const action = () =>
  desk.page.evaluate((s) => {
    const b = document.querySelector(s);
    const cs = getComputedStyle(b);
    const r = b.getBoundingClientRect();
    return { bg: cs.backgroundColor, color: cs.color, disabled: b.disabled, label: b.textContent.replace(/\s+/g, " ").trim(), top: Math.round(r.top * 10) / 10, rect: [r.left, r.top, r.right, r.bottom], refusal: document.querySelector("[data-ticket-refusal]")?.textContent.trim() ?? null, lime: document.querySelectorAll("[data-ticket] .btn-lime").length };
  }, FOOT_BUTTON);

/** every element of `root` that scrolls vertically (overflow auto or scroll, and taller inside than outside) */
const SCROLLERS = `(root) => {
  const list = [root, ...root.querySelectorAll("*")].filter((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1);
  const nested = list.filter((el) => list.some((other) => other !== el && other.contains(el)));
  const ancestors = [];
  for (let el = root.parentElement; el && el !== document.body; el = el.parentElement) if (/(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1) ancestors.push(el.tagName + "." + String(el.className).slice(0, 40));
  const name = (el) => el.tagName.toLowerCase() + (el.dataset ? Object.keys(el.dataset).map((k) => "[" + k + "]").join("") : "");
  return { count: list.length, names: list.map(name), nested: nested.map(name), ancestors };
}`;
const scrollers = () => desk.page.evaluate(`(() => { const root = document.querySelector("[data-order-entry]") ?? document.querySelector("section[data-ticket]"); return (${SCROLLERS})(root); })()`);

/** what an order type still asks for, so that its button can be pressed: the pale button of an order that is not ready has no side's colour */
const fillMode = async (word, side) => {
  if (word === "Breakout") {
    await desk.page.click((s) => [...document.querySelectorAll("[data-ticket] button")].find((b) => b.innerText.trim() === (s === "sell" ? "-1%" : "+1%")), side);
  } else if (word === "Iceberg") {
    const mark = (await desk.state()).selected.ctx.mark;
    const type = async (n, value) => {
      await desk.page.evaluate((i) => document.querySelectorAll("[data-ticket-form] input").forEach((el, at) => (at === i ? el.setAttribute("data-fill-here", "") : el.removeAttribute("data-fill-here"))), n);
      await desk.typeInto("[data-fill-here]", String(value));
    };
    await type(0, (mark * (side === "sell" ? 1.03 : 0.97)).toFixed(3));
    await type(1, 20);
    await desk.page.click(() => [...document.querySelectorAll("[data-ticket] button")].find((b) => b.innerText.trim() === "10%"));
  }
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelector("[data-ticket-foot] [data-ticket-action] button")?.disabled === false, { what: `${word} ${side}: an order that can be sent` });
  await desk.settled();
};

// ---- 1. the colour of the action

for (const size of SIZES) {
  for (const layout of LAYOUTS) {
    const at = `${layout} ${size[0]}x${size[1]}`;
    test(`${at}: the action is emerald on a buy and red with white text on a sell, in every order type`, { skip }, async () => {
      await openLayout(layout, size);
      for (const [word, label] of [["Smart Maker", /Smart Maker$/i], ["Ladder", /^Place ladder/], ["TWAP", /^Start Passive TWAP/], ["Breakout", /^Arm breakout/], ["Iceberg", /^Start iceberg/]]) {
        await pickMode(word);
        await pickSide("buy");
        await fillMode(word, "buy");
        let found = await action();
        assert.match(found.label, label, `${at} ${word}: its own action`);
        assert.equal(found.bg, BUY, `${at} ${word} buy: emerald`);
        await pickSide("sell");
        await fillMode(word, "sell");
        found = await action();
        assert.equal(found.bg, SELL, `${at} ${word} sell: red`);
        assert.equal(found.color, WHITE, `${at} ${word} sell: white text`);
        assert.equal(found.lime, 0, `${at} ${word}: no lime button in the ticket`);
        await pickSide("buy");
      }
      await shot(`colour-${layout}-${size[0]}x${size[1]}`);
      assert.deepEqual(errors(), []);
    });
  }
}

test("a spot pair: Buy is emerald, Sell is red", { skip }, async () => {
  await openLayout("classic", [1920, 1080]);
  // a sale on spot needs something to sell: the button is the colour of its side only when it can be pressed
  await desk.post("/api/order/market", { coin: "@107", is_buy: true, usd: 2000 });
  await desk.post("/api/select", { coin: "@107" });
  await desk.run(6);
  await desk.page.waitFor(() => /spot/i.test(document.querySelector('[data-ticket-group="size"]')?.firstElementChild.innerText ?? ""), { what: "the spot ticket" });
  await pickSide("buy");
  assert.equal((await action()).bg, BUY);
  await pickSide("sell");
  const sell = await action();
  assert.equal(sell.bg, SELL);
  assert.equal(sell.color, WHITE);
  assert.match(sell.label, /^Sell /i);
  assert.deepEqual(errors(), []);
});

// ---- the button is really off, with the reason under it

for (const size of SIZES) {
  test(`${size[0]}x${size[1]}: an order that cannot be sent makes the button disabled, says why right under it in one sentence, and a click sends nothing`, { skip }, async () => {
    await openLayout("classic", size, { edit: ACCOUNT, editArgs: [12.4] });
    const reasonIs = async (text) => {
      await desk.page.waitFor((t) => document.querySelector("[data-ticket-refusal]")?.textContent.trim() === t, { args: [text], what: `the reason "${text}"` });
      const found = await action();
      assert.equal(found.disabled, true, `${text}: the button is disabled`);
      const under = await desk.page.evaluate(() => {
        const b = document.querySelector("[data-ticket-foot] [data-ticket-action] button").getBoundingClientRect();
        const r = document.querySelector("[data-ticket-refusal]").getBoundingClientRect();
        return r.top >= b.bottom - 1 && r.bottom <= innerHeight + 0.5;
      });
      assert.equal(under, true, `${text}: under the button and on screen`);
    };
    // no size
    await desk.typeInto(SIZE_FIELD, "");
    await reasonIs("Enter a size.");
    // under the exchange's minimum
    await desk.typeInto(SIZE_FIELD, "5");
    await reasonIs("Minimum order is $10.");
    // more margin than is free: $12.40 free, $1,000 at 10x needs $100
    await desk.typeInto(SIZE_FIELD, "1000");
    await reasonIs("Not enough margin: $12.40 free, $100.00 needed.");
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-ticket-foot] [data-ticket-action] button"));
    await desk.run(3);
    assert.deepEqual(await desk.requests("/api/chase/start"), [], "a disabled button sends nothing");
    // a risk mode without a stop-loss
    await desk.typeInto(SIZE_FIELD, "20");
    await desk.page.waitFor(() => document.querySelector("[data-ticket-refusal]") === null, { what: "the reason gone" });
    assert.equal((await action()).disabled, false, "an order that can go: the button is on");
    await desk.press("^Risk [$]", '[data-ticket-group="size"]');
    await reasonIs("Add a stop-loss to size by risk.");
    // an order that can go again: Notional with a size
    await desk.press("^Notional", '[data-ticket-group="size"]');
    await desk.page.waitFor(() => document.querySelector("[data-ticket-refusal]") === null, { what: "the reason gone" });
    assert.equal((await action()).disabled, false);
    await shot(`refusal-${size[0]}x${size[1]}`);
    assert.deepEqual(errors(), []);
  });
}

test("Breakout and Iceberg start off with a reason, and the Ladder and the TWAP go off with an empty size", { skip }, async () => {
  await openLayout("classic", [1920, 1080]);
  for (const word of ["Breakout", "Iceberg"]) {
    await pickMode(word);
    const found = await action();
    assert.equal(found.disabled, true, `${word}: nothing to send yet`);
    assert.ok(found.refusal && found.refusal.length > 3, `${word}: it says why (${found.refusal})`);
  }
  for (const word of ["Ladder", "TWAP"]) {
    await pickMode(word);
    await desk.typeInto("[data-ticket-form] .field", "");
    await desk.page.waitFor(() => document.querySelector("[data-ticket-foot] [data-ticket-action] button")?.disabled === true, { what: "the button off" });
    assert.ok((await action()).refusal, `${word}: the reason is under the button`);
  }
  assert.deepEqual(errors(), []);
});

// ---- 2. the capsules

const CAPSULES = ["[data-ticket-modes]", "[data-ticket-side]", "[data-size-modes]"];
const capsuleFacts = () =>
  desk.page.evaluate((selectors) => {
    return selectors.map((selector) => {
      const group = document.querySelector(selector);
      if (!group) return { selector, missing: true };
      const buttons = [...group.querySelectorAll("button")];
      const widths = buttons.map((b) => b.getBoundingClientRect().width);
      return { selector, n: buttons.length, spread: Math.max(...widths) - Math.min(...widths), clipped: buttons.filter((b) => b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1).map((b) => b.textContent.trim()), width: Math.round(group.getBoundingClientRect().width), grid: getComputedStyle(group).display, even: group.classList.contains("seg-even") };
    });
  }, CAPSULES);

for (const size of SIZES) {
  for (const layout of LAYOUTS) {
    test(`${layout} ${size[0]}x${size[1]}: order type, side and size mode are each one capsule of equal segments (within 2 px), whole, at the panel's width and at 300 px`, { skip }, async () => {
      await openLayout(layout, size);
      for (const width of [null, 300, 340]) {
        if (width) {
          await desk.page.evaluate((w) => (document.querySelector("section[data-ticket]").style.width = `${w}px`), width);
          await desk.frame();
        }
        const found = await capsuleFacts();
        const at = `${layout} ${size[0]}x${size[1]} at ${width ?? "its own"} px`;
        assert.deepEqual(found.map((f) => f.n), [5, 2, 4], `${at}: five order types, two sides, four size modes`);
        for (const f of found) {
          assert.ok(f.spread <= 2, `${at}: ${f.selector} has segments ${f.spread.toFixed(1)} px apart`);
          assert.deepEqual(f.clipped, [], `${at}: ${f.selector} clips no label`);
          assert.equal(f.even, true, `${at}: ${f.selector} is the even capsule`);
        }
        const names = await desk.page.evaluate(() => [...document.querySelectorAll("[data-size-modes] button")].map((b) => [b.textContent.trim(), b.getAttribute("aria-label")]));
        assert.deepEqual(names, [["Notional $", "Notional $"], ["Size", "Size"], ["Risk $", "Risk $"], ["Risk %", "Risk % Eq."]], "the short words on the page, the whole names for a reader");
        // the choice shows: the accent on the order type and the size mode, the solid colour of the side
        const marks = await desk.page.evaluate(() => ({ type: document.querySelector("[data-ticket-modes] .seg-on.seg-accent")?.getAttribute("aria-label"), size: document.querySelector("[data-size-modes] .seg-on.seg-accent")?.textContent.trim() }));
        assert.deepEqual(marks, { type: "Smart Maker", size: "Notional $" });
        const words = await desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket-modes] button")].map((b) => [...b.childNodes].filter((n) => n.nodeType === 3 || !n.classList?.contains("hidden")).map((n) => n.textContent).join("").trim()));
        assert.deepEqual(words, ["Maker", "Ladder", "TWAP", "Breakout", "Iceberg"], "one word on each order type");
      }
      await shot(`capsules-${layout}-${size[0]}x${size[1]}`);
      assert.deepEqual(errors(), []);
    });
  }
}

// ---- 3. one scroller

for (const size of SIZES) {
  for (const layout of LAYOUTS) {
    test(`${layout} ${size[0]}x${size[1]}: ORDER ENTRY has one scroller at most, none nested, and its action is on screen wherever the form is scrolled`, { skip }, async () => {
      await openLayout(layout, size);
      for (const mode of ["^Notional", "^Size$", "^Risk [$]", "^Risk %"]) {
        await desk.press(mode, '[data-ticket-group="size"]');
        await desk.run(4);
        await desk.settled();
        const found = await scrollers();
        assert.ok(found.count <= 1, `${layout} ${size[0]}x${size[1]} ${mode}: ${found.count} scrollers (${found.names.join(", ")})`);
        assert.deepEqual(found.nested, [], `${mode}: no scroller inside a scroller`);
        assert.deepEqual(found.ancestors, [], `${mode}: nothing around the ticket scrolls`);
        const big = size[1] >= 1080 && /Notional|Size/.test(mode);
        if (big) assert.equal(found.count, 0, `${layout} 1920x1080 ${mode}: nothing scrolls at all (${found.names.join(", ")})`);
        for (const where of ["start", "end"]) {
          await desk.page.evaluate((to) => {
            const form = document.querySelector("[data-ticket-form]");
            form.scrollTop = to === "end" ? form.scrollHeight : 0;
          }, where);
          await desk.frame();
          const { rect } = await action();
          assert.ok(rect[0] >= 0 && rect[1] >= 0 && rect[2] <= size[0] && rect[3] <= size[1], `${layout} ${size[0]}x${size[1]} ${mode} (${where}): the action ${rect.map(Math.round)} is inside the window`);
          const hit = await desk.page.evaluate((s) => {
            const b = document.querySelector(s);
            const r = b.getBoundingClientRect();
            return [[r.left + 3, r.top + 3], [r.right - 3, r.bottom - 3], [(r.left + r.right) / 2, (r.top + r.bottom) / 2]].every(([x, y]) => b.contains(document.elementFromPoint(x, y)));
          }, FOOT_BUTTON);
          assert.equal(hit, true, `${mode} (${where}): nothing lies over the action`);
        }
        if (big) await shot(`one-scroller-${layout}-${size[0]}x${size[1]}-${mode.replace(/[^a-z]/gi, "")}`);
      }
      await desk.probe(`${layout} ${size[0]}x${size[1]}`);
    });
  }
}

// ---- 4. one leverage control

test("one leverage control in ORDER ENTRY and no LEV field, in every size mode", { skip }, async () => {
  await openLayout("classic", [1920, 1080]);
  for (const mode of ["^Notional", "^Risk [$]", "^Risk %", "^Size$"]) {
    await desk.press(mode, '[data-ticket-group="size"]');
    await desk.run(3);
    assert.equal(await desk.count("[data-ticket] [data-leverage-button]"), 1, `${mode}: one leverage button`);
    const lev = await desk.page.evaluate(() => [...document.querySelectorAll("[data-ticket] label, [data-ticket] .label")].filter((el) => /^lev\b/i.test(el.textContent.trim())).length + [...document.querySelectorAll("[data-ticket] input")].filter((el) => /^lev/i.test(el.title || el.getAttribute("aria-label") || "")).length);
    assert.equal(lev, 0, `${mode}: no LEV field`);
  }
  // the plan is asked as it was with the field empty: the market's own leverage, no `leverage` key
  await desk.press("^Risk [$]", '[data-ticket-group="size"]');
  await desk.clearRequests();
  await desk.typeInto('[data-ticket-group="protection"] input[placeholder="required"]', "60");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === "/api/order/plan"), { what: "the plan request" });
  const plans = await desk.requests("/api/order/plan");
  assert.ok(plans.length > 0, "the plan was asked");
  for (const request of plans) assert.equal("leverage" in request.body, false, `the plan request carries no leverage: ${JSON.stringify(request.body)}`);
  assert.deepEqual(errors(), []);
});

const popover = () => desk.page.evaluate(() => {
  const el = document.querySelector("[data-leverage-popover]");
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { text: el.innerText.replace(/\s+/g, " ").trim(), margin: el.querySelector("[data-leverage-margin]")?.innerText.replace(/\s+/g, " ").trim(), note: el.querySelector("[data-leverage-note]")?.textContent, tone: el.querySelector("[data-leverage-value]")?.dataset.leverageTone, value: el.querySelector("[data-leverage-value]")?.textContent, inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, apply: [...el.querySelectorAll("button")].map((b) => b.textContent.trim()).find((t) => /^Apply/.test(t)) };
});
const openLeverage = async () => {
  await desk.page.click(() => document.querySelector('[data-ticket-group="size"] [data-leverage-button] > button'));
  await desk.page.waitFor(() => document.querySelector("[data-leverage-popover]") !== null, { what: "the popover" });
  await desk.frame();
};
const preset = (label) => desk.page.click((l) => [...document.querySelectorAll("[data-leverage-popover] .seg")].find((b) => b.textContent.trim().toLowerCase() === l.toLowerCase()), label);
const slide = async (value) => {
  await desk.page.evaluate((v) => {
    const input = document.querySelector("[data-leverage-slider]");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(v));
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
  await desk.frame();
};

test("the leverage popover on a $12 account: the margin of the typed size, else what the balance could carry, never a fixed $1,000", { skip }, async () => {
  await openLayout("classic", [1920, 1080], { edit: ACCOUNT, editArgs: [12.71] });
  // no size typed: what the free balance could carry at the chosen leverage
  await desk.typeInto(SIZE_FIELD, "");
  await openLeverage();
  await preset("3x");
  let found = await popover();
  assert.equal(found.margin, "$12.71 available → up to $38.13 at 3x");
  assert.doesNotMatch(found.text, /\$1,000/, "no fixed $1,000 position");
  assert.match(found.text, /Paper: simulated locally\./, "no jargon, no updateLeverage");
  assert.doesNotMatch(found.text, /updateLeverage|agent wallet/i);
  assert.equal(found.inside, true, "inside the window");
  assert.equal(found.apply, "Apply 3x Cross");
  await shot("leverage-popover-balance");
  // Esc closes it
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-leverage-popover]") === null, { what: "Esc to close it" });
  // a size typed: its margin at the chosen leverage
  await desk.typeInto(SIZE_FIELD, "250");
  await openLeverage();
  await preset("3x");
  found = await popover();
  assert.equal(found.margin, "$250 order → $83.33 margin at 3x");
  assert.doesNotMatch(found.text, /\$1,000/);
  // a click outside closes it
  await desk.page.click(() => document.querySelector("[data-ticket-header] .panel-title"));
  await desk.page.waitFor(() => document.querySelector("[data-leverage-popover]") === null, { what: "a click outside to close it" });
  // Apply sends one request and closes the popover
  await openLeverage();
  await preset("5x");
  await desk.clearRequests();
  await desk.page.click(() => [...document.querySelectorAll("[data-leverage-popover] button")].find((b) => /^Apply 5x Cross$/.test(b.textContent.trim())));
  await desk.page.waitFor(() => document.querySelector("[data-leverage-popover]") === null, { what: "the popover to close" });
  assert.equal((await desk.requests("/api/leverage")).length, 1);
  assert.deepEqual(errors(), []);
});

test("the leverage popover's risk scale and presets: calm to 5x, amber from 10x, red from 20x; presets above the market's maximum are off, not gone", { skip }, async () => {
  // a market that allows 40x, then one that allows 5x
  await openLayout("classic", [1920, 1080], { edit: MAX_LEVERAGE, editArgs: [40] });
  await openLeverage();
  const expect = [[3, "Conservative", "calm"], [5, "Conservative", "calm"], [7, "Moderate", "moderate"], [10, "Elevated", "elevated"], [19, "Elevated", "elevated"], [20, "High risk", "high"], [25, "High risk", "high"]];
  for (const [value, word, tone] of expect) {
    await slide(value);
    const found = await popover();
    assert.equal(found.value, `${value}x`);
    assert.equal(found.note, word, `${value}x`);
    assert.equal(found.tone, tone, `${value}x`);
  }
  const colours = await desk.page.evaluate(() => {
    const color = (value) => {
      const input = document.querySelector("[data-leverage-slider]");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(value));
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(getComputedStyle(document.querySelector("[data-leverage-value]")).color))));
    };
    return (async () => {
      const out = [];
      for (const value of [3, 10, 25]) out.push(await color(value));
      return out;
    })();
  });
  assert.equal(new Set(colours).size, 3, `the value is a different colour at 3x, 10x and 25x: ${colours}`);
  await slide(25);
  await shot("leverage-popover-high");
  await desk.key("Escape");
  // the 5x market
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
  await rewriteState(MAX_LEVERAGE, 5);
  await desk.run(6);
  await openLeverage();
  const presets = await desk.page.evaluate(() => [...document.querySelectorAll('[data-leverage-popover] [role="group"][aria-label="Leverage presets"] button')].map((b) => [b.textContent.trim(), b.getAttribute("aria-disabled") === "true", Math.round(b.getBoundingClientRect().width)]));
  assert.deepEqual(presets.map((p) => p[0]), ["1x", "3x", "5x", "10x", "Max"], "the same five presets");
  assert.deepEqual(presets.map((p) => p[1]), [false, false, false, true, false], "10x is above the maximum: off, not hidden");
  assert.ok(Math.max(...presets.map((p) => p[2])) - Math.min(...presets.map((p) => p[2])) <= 2, "equal widths");
  assert.deepEqual(errors(), []);
});

// ---- 5. the High RTT badge, the jumps, the words

const RTT = (m) => ({ ...m, rtt: { ack_p50_ms: 980, ack_samples: 20, ws_p50_ms: null, ws_samples: 0, high: true, shown_ms: 980, text: "High RTT (~980 ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses" } });

for (const layout of LAYOUTS) {
  test(`${layout}: while the link is slow the High RTT badge is in ORDER ENTRY once, next to the Shield chip in the ticket's header`, { skip }, async () => {
    await openLayout(layout, [1920, 1080], { edit: RTT });
    await desk.page.waitFor(() => document.querySelector("[data-ticket-header] [data-rtt-badge]") !== null, { what: "the badge" });
    await desk.page.click(() => [...document.querySelectorAll('[data-ticket-modes] button')][0]);
    // every form of the ticket, the advanced row open: still one
    await desk.press("Advanced execution", "[data-ticket]");
    await desk.run(2);
    for (const word of ["Smart Maker", "TWAP", "Ladder"]) {
      await pickMode(word);
      assert.equal(await desk.count("[data-ticket] [data-rtt-badge]"), 1, `${word}: one High RTT badge`);
      assert.equal(await desk.count("[data-ticket-header] [data-rtt-badge]"), 1, `${word}: it is the header's`);
      assert.equal(await desk.count("[data-ticket-form] [data-rtt-badge]"), 0, `${word}: none in the form`);
    }
    const beside = await desk.page.evaluate(() => {
      const chip = document.querySelector("[data-ticket-header] [data-shield-chip]").getBoundingClientRect();
      const badge = document.querySelector("[data-ticket-header] [data-rtt-badge]").getBoundingClientRect();
      return badge.left >= chip.right - 0.5 && badge.left - chip.right < 16 && Math.abs(badge.top - chip.top) < 6;
    });
    assert.equal(beside, true, "right beside the chip");
    assert.deepEqual(errors(), []);
  });
}

for (const size of SIZES) {
  test(`${size[0]}x${size[1]}: Notional, Risk $, Risk %, Size: the action does not move, and no box is tall for one line of grey text`, { skip }, async () => {
    await openLayout("classic", size);
    const tops = [];
    const tall = () =>
      desk.page.evaluate(() => {
        const grey = (c) => {
          const [r, g, b] = c.match(/\d+(\.\d+)?/g).map(Number);
          return !(r > 235 && g > 235 && b > 235);
        };
        return [...document.querySelectorAll("[data-ticket-form] *")]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            if (r.height <= 60 || r.width === 0) return false;
            const text = el.innerText?.trim() ?? "";
            // one line of text, and no control or picture inside
            return text !== "" && !text.includes("\n") && el.querySelector("input, button, canvas, svg") === null && grey(getComputedStyle(el).color);
          })
          .map((el) => `${el.tagName.toLowerCase()}[${el.className.toString().slice(0, 40)}] "${el.innerText.trim().slice(0, 40)}" ${Math.round(el.getBoundingClientRect().height)} px`);
      });
    for (const [mode, expectNone] of [["^Notional", false], ["^Risk [$]", true], ["^Risk %", true], ["^Size$", false], ["^Notional", false]]) {
      await desk.press(mode, '[data-ticket-group="size"]');
      await desk.run(4);
      await desk.settled();
      tops.push((await action()).top);
      assert.deepEqual(await tall(), [], `${mode}: no tall box holding one line of grey text`);
      if (expectNone) assert.equal(await desk.count('[data-ticket-form] [data-order-plan="none"]') <= 1, true);
      // the three prices of the plan are on one row in the risk modes, and Stop-loss and Take-profit are among them
      if (expectNone) {
        const labels = await desk.page.evaluate(() => [...document.querySelectorAll('[data-ticket-group="protection"] label > div > .label')].map((el) => el.textContent.trim()));
        assert.deepEqual(labels, ["Entry", "Stop-loss", "Take-profit"], `${mode}: the fields this mode needs`);
      }
    }
    assert.equal(new Set(tops).size, 1, `the action's top is the same in every mode: ${tops}`);
    // a stop-loss typed in a risk mode: the plan's answer is a real box with numbers in it, and the action still has not moved
    await desk.press("^Risk [$]", '[data-ticket-group="size"]');
    await desk.typeInto('[data-ticket-group="protection"] input[placeholder="required"]', "60");
    await desk.page.waitFor(() => document.querySelector('[data-order-plan="fresh"]') !== null || document.querySelector('[data-order-plan="none"]') === null, { what: "the plan's answer" });
    await desk.run(4);
    assert.equal((await action()).top, tops[0], "the action has not moved with the plan's answer");
    assert.deepEqual(errors(), []);
  });
}

test("one name for the shield: the ticket says Anti-Snipe, never Anti-Toxic; the sentences are sentences", { skip }, async () => {
  await openLayout("classic", [1920, 1080]);
  const summary = await desk.text('[data-ticket-group="execution"] [aria-expanded]');
  assert.match(summary, /Anti-Snipe on/);
  await desk.press("Advanced execution", "[data-ticket]");
  await desk.run(3);
  const text = await desk.page.evaluate(() => document.querySelector("[data-ticket]").innerText);
  assert.doesNotMatch(text, /anti-toxic|toxic shield/i, "no Anti-Toxic");
  assert.match(text, /Anti-Snipe Shield/);
  assert.doesNotMatch(text, /no stop: risk is the whole position/);
  assert.match(text, /No stop-loss: the whole position is at risk\./);
  assert.doesNotMatch(text, /the plan appears once|computing the plan/);
  await desk.press("Advanced execution", "[data-ticket]");
  assert.deepEqual(errors(), []);
});

// ---- 6. the classic chart

test("1280x720, the classic page's candle chart keeps 300 px with nothing working and 260 px beside one working Smart Maker", { skip }, async () => {
  await desk.open({ width: 1280, height: 720, prefs: { "kerf.pulseChart": "candles" }, labs: false });
  await desk.page.waitFor(() => document.querySelector("[data-chart-market]") !== null, { what: "the chart" });
  await GOT_IT();
  await desk.run(4);
  await desk.settled();
  const chart = () => desk.page.evaluate(() => ({ height: Math.round(document.querySelector("[data-chart-market]").getBoundingClientRect().height), column: (() => { const c = document.querySelector("[data-center-column]"); return c.scrollHeight - c.clientHeight; })(), hscroll: document.documentElement.scrollWidth - innerWidth }));
  const idle = await chart();
  console.log(`# 1280x720 chart ${idle.height} px with nothing working`);
  assert.ok(idle.height >= 300, `idle: the chart is ${idle.height} px`);
  assert.equal(idle.column, 0, "the centre column does not scroll");
  await shot("chart-idle-1280x720");
  const id = (await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 13, offset_ticks: 20 })).id;
  await desk.run(4);
  await desk.settled();
  assert.equal((await desk.state()).chases.find((c) => c.id === id).outcome, null, "the task is working");
  await desk.page.waitFor(() => document.querySelector("[data-chase-strip]") !== null, { what: "the working task's strip" });
  const working = await chart();
  console.log(`# 1280x720 chart ${working.height} px beside one working Smart Maker`);
  assert.ok(working.height >= 260, `working: the chart is ${working.height} px`);
  assert.equal(working.column, 0, "the centre column does not scroll");
  assert.equal(working.hscroll, 0, "no horizontal scroll");
  // the working task is one folded card, its strip one line
  const strip = await desk.page.evaluate(() => { const s = document.querySelector("[data-chase-strip]"); return { height: Math.round(s.getBoundingClientRect().height), clipped: s.scrollWidth > s.clientWidth + 1 }; });
  assert.ok(strip.height <= 22, `the strip is one line (${strip.height} px)`);
  await shot("chart-working-1280x720");
  await desk.post("/api/chase/cancel", { id });
  await desk.run(4);
  assert.deepEqual(errors(), []);
});

test("1920x1080, the classic page keeps its Perp Pulse line and a chart over 400 px", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, prefs: { "kerf.pulseChart": "candles" }, labs: false });
  await desk.page.waitFor(() => document.querySelector("[data-chart-market]") !== null && document.querySelector("[data-perp-pulse]") !== null, { what: "the chart and the Perp Pulse" });
  await GOT_IT();
  await desk.run(4);
  await desk.settled();
  assert.ok((await desk.page.evaluate(() => document.querySelector("[data-chart-market]").getBoundingClientRect().height)) >= 400);
  assert.deepEqual(errors(), []);
});
