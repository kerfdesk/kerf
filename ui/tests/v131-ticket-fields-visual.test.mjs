// v1.3.1 (the owner, 25.12, with Limit open in the live app: "so I cannot set a price?"): the price and the size of a ticket are fields, and a click
// followed by a number is that number.
//
// A click put the caret between the digits: 1550 typed into a price of 1666.9 was 16661550.9, and 12 typed into a size of 1000 was an order of 100,120.
// In a real browser, with the mouse and the keys a person has: one click takes the whole number and what is typed replaces it, in every field of every
// ticket, with prices moving in between; the second click puts the caret; the name of the row and its empty place are the field too.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-ticket-fields");
});
after(async () => {
  await desk?.stop();
});

const TICKET = "[data-ticket-lean]";
const SIZE = "[data-ticket-size]";
const PRICE = "[data-limit-price]";
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** where a field (or a part of the page) is, after it is scrolled into sight */
const place = (selector, index = 0) =>
  desk.page.evaluate(
    (s, i) => {
      const el = document.querySelectorAll(s)[i];
      if (!el) return null;
      el.scrollIntoView({ block: "nearest" });
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    },
    selector,
    index,
  );
async function clickAt(x, y) {
  await desk.page.mouse("mouseMoved", x, y);
  await desk.page.mouse("mousePressed", x, y);
  await desk.page.mouse("mouseReleased", x, y);
}
/** one click where the digits of a field are: at a part of its width */
async function click(selector, index = 0, part = 0.8) {
  const b = await place(selector, index);
  assert.ok(b && b.w > 0, `on screen: ${selector} ${index}`);
  await clickAt(b.x + b.w * part, b.y + b.h / 2);
}
/** the keys one by one, a tick of the market after each */
async function type(text) {
  for (const key of text) {
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key, text: key, unmodifiedText: key });
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key });
    await desk.run(1);
  }
  await desk.frame();
}
const valueOf = (selector, index = 0) => desk.page.evaluate((s, i) => document.querySelectorAll(s)[i]?.value ?? null, selector, index);
const leave = () => desk.page.evaluate(() => document.activeElement?.blur());

async function open(more = {}) {
  await desk.open({ width: 1440, height: 1000, desk: "modes", labs: false, ...more });
  await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [`${TICKET} ${SIZE} input`], what: "the ticket" });
}
async function view(name) {
  if (name === "taker" || name === "maker") await desk.page.click((n) => document.querySelector(`[data-ticket-method-option="${n}"]`), name);
  else {
    const inRow = await desk.page.evaluate((n) => (document.querySelector(`[data-ticket-method-option="${n}"]`)?.offsetWidth ?? 0) > 0, name);
    if (inRow) await desk.page.click((n) => document.querySelector(`[data-ticket-method-option="${n}"]`), name);
    else {
      await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
      await desk.page.click((n) => document.querySelector(`[data-ticket-algo="${n}"]`), name);
    }
  }
  const shown = name === "taker" ? "maker" : name;
  await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [`[data-ticket="${shown}"]`], what: `the ${name} ticket` });
  await desk.run(2);
}

/** every number field on screen in the ticket: one click, a number typed, and the field holds that number */
async function everyField(name) {
  const FIELDS = `${TICKET} [data-ticket-form] input:is([type="number"], [data-price-field]):not(:disabled)`;
  const count = await desk.count(FIELDS);
  const wrong = [];
  for (let i = 0; i < count; i++) {
    const what = await desk.page.evaluate((s, n) => {
      const el = document.querySelectorAll(s)[n];
      return el.getAttribute("aria-label") ?? el.title ?? el.closest("[data-field]")?.getAttribute("data-field") ?? "";
    }, FIELDS, i);
    const was = await valueOf(FIELDS, i);
    await click(FIELDS, i);
    await desk.run(2);
    await type("37");
    const now = await valueOf(FIELDS, i);
    if (now !== "37") wrong.push(`${what || `field ${i}`}: ${was} became ${now}`);
    await leave();
    await desk.run(1);
  }
  assert.deepEqual(wrong, [], `${name}: a click and 37 is 37`);
  return count;
}

test("one click and a number typed is that number, in every field of every ticket, while the market moves", { skip, timeout: 280_000 }, async () => {
  await open();
  // a price and a size with something in them to be cut in two
  for (const [name, least] of [["maker", 1], ["taker", 1], ["limit", 2], ["twap", 2], ["entry", 2], ["iceberg", 2], ["ladder", 3]]) {
    await view(name);
    const count = await everyField(name);
    assert.ok(count >= least, `${name}: ${count} fields walked`);
  }
  assert.deepEqual(desk.page.errors, [], "no error of the page");
});

test("the stop and the take-profit of the ticket, and all of its advanced fields, take a click the same way", { skip, timeout: 280_000 }, async () => {
  await open();
  await view("maker");
  await desk.page.click(() => document.querySelector('[data-ticket-stop] [role="switch"]'));
  await desk.frame();
  assert.ok(await desk.exists('[data-ticket-stop="on"] input'), "the stop's field");
  await everyField("maker with its stop");
  await desk.page.click(() => document.querySelector("[data-stop-unit-switch]"));
  await everyField("maker with a stop price");
  await desk.page.click(() => document.querySelector('[data-ticket-method-option="more"]'));
  await desk.page.click(() => document.querySelector("[data-ticket-advanced-item]"));
  await desk.page.waitFor(() => document.querySelector("[data-ticket-advanced]") !== null, { what: "the advanced settings" });
  const count = await everyField("advanced");
  assert.ok(count >= 4, `${count} fields walked`);
});

test("the size on the button is the size typed: 12 over 1000 is not 100,120", { skip, timeout: 120_000 }, async () => {
  await open();
  await view("limit");
  assert.equal(await valueOf(`${SIZE} input`), "1000");
  await click(`${SIZE} input`);
  await type("12");
  await leave();
  await desk.clearRequests();
  assert.equal(await valueOf(`${SIZE} input`), "12");
  const px = Number(await valueOf(`${PRICE} input`));
  await desk.page.click(() => document.querySelector("[data-ticket-action] button:not([data-ticket-earns]):not([aria-haspopup])"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.method !== "GET" && /order|limit/.test(r.path)), { what: "the order" });
  const sent = await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.method !== "GET" && /order|limit/.test(r.path)).at(-1).body);
  const worth = sent.usd ?? Number(sent.size) * Number(sent.px ?? sent.price ?? px);
  assert.ok(worth > 10 && worth <= 12.01, `an order of $12: ${JSON.stringify(sent)}`);
});

test("the second click puts the caret, a part marked with the mouse stays marked, and arrows walk", { skip, timeout: 120_000 }, async () => {
  await open();
  await view("limit");
  const field = `${SIZE} input`;
  await click(field);
  await desk.run(2);
  await wait(600);
  // the second click at the right end of the number, then a digit: it is added
  await click(field, 0, 0.99);
  await desk.run(2);
  await type("5");
  assert.equal(await valueOf(field), "10005", "the caret of the second click");
  await wait(600);
  await click(field, 0, 0.99);
  await type("6");
  assert.equal(await valueOf(field), "100056", "and of the third");

  await leave();
  await click(field);
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  await desk.run(2);
  await type("7");
  assert.equal(await valueOf(field), "1000567", "an arrow puts the caret at the end");

  // a drag over the last digits marks them, and they alone are replaced
  await leave();
  const b = await place(field);
  await desk.page.mouse("mouseMoved", b.x + b.w - 1, b.y + b.h / 2);
  await desk.page.mouse("mousePressed", b.x + b.w - 1, b.y + b.h / 2);
  await desk.page.mouse("mouseMoved", b.x + b.w - 14, b.y + b.h / 2, 1);
  await desk.page.mouse("mouseReleased", b.x + b.w - 14, b.y + b.h / 2);
  await desk.run(2);
  await type("9");
  const dragged = await valueOf(field);
  assert.ok(/^100\d*9$/.test(dragged) && dragged.length < 8, `only what was marked is replaced: ${dragged}`);
});

test("the name of the row and its empty place are the field, and its buttons stay buttons", { skip, timeout: 120_000 }, async () => {
  await open();
  await view("limit");
  for (const [row, text] of [[PRICE, "61.5"], [SIZE + " .field-box", "250"]]) {
    for (const x of [18, 90]) {
      const b = await place(row);
      await clickAt(b.x + x, b.y + b.h / 2);
      await desk.run(2);
      await type(text);
      assert.equal(await valueOf(`${row} input`), text, `${row}: a click ${x} px from its left edge`);
      await leave();
    }
  }
  await desk.page.click(() => document.querySelector("[data-limit-best]"));
  await desk.run(2);
  assert.notEqual(await valueOf(`${PRICE} input`), "61.5", "Best goes with the book again");
  assert.equal(await desk.page.evaluate(() => document.activeElement?.closest("[data-limit-price]") !== null && document.activeElement?.tagName === "INPUT"), false, "and puts no cursor in the price");
  await desk.page.click(() => document.querySelector("[data-size-unit-switch]"));
  await desk.run(2);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-ticket-size]").dataset.sizeUnit), "pct");
  await click(`${SIZE} input`);
  await desk.run(3);
  await type("20");
  assert.equal(await valueOf(`${SIZE} input`), "20", "a percent of the buying power");
  await wait(600);
  assert.equal(await valueOf(`${SIZE} input`), "20", "and it stays when its dollars are counted");
  // the caption over a field of the TWAP is a label of it
  await desk.page.click(() => document.querySelector("[data-size-unit-switch]"));
  await view("twap");
  await desk.page.click(() => document.querySelector("[data-ticket-form] [data-field] .label"));
  await desk.run(2);
  await type("44");
  assert.equal(await valueOf("[data-ticket-form] [data-field] input"), "44", "its caption");
});

test("the row says it is a field: a text cursor all over it, a lighter frame under the pointer, another one while it is typed in", { skip, timeout: 120_000 }, async () => {
  await open();
  await view("limit");
  const look = (row) =>
    desk.page.evaluate((s) => {
      const c = getComputedStyle(document.querySelector(s));
      return { cursor: c.cursor, light: c.borderTopColor.match(/\d+/g).slice(0, 3).reduce((sum, n) => sum + Number(n), 0), ring: c.boxShadow };
    }, row);
  for (const row of [PRICE, SIZE + " .field-box"]) {
    await leave();
    await desk.page.mouse("mouseMoved", 5, 5);
    await wait(300);
    const rest = await look(row);
    const b = await place(row);
    await desk.page.mouse("mouseMoved", b.x + 60, b.y + b.h / 2);
    await wait(300);
    const hover = await look(row);
    await clickAt(b.x + 60, b.y + b.h / 2);
    await wait(300);
    const typing = await look(row);
    assert.equal(hover.cursor, "text", row);
    assert.ok(hover.light - rest.light >= 90, `${row}: the frame lights up under the pointer: ${rest.light} to ${hover.light}`);
    assert.ok(typing.light - hover.light >= 90, `${row}: and stands out while it is typed in: ${hover.light} to ${typing.light}`);
    assert.notEqual(typing.ring, rest.ring, `${row}: a ring while it is typed in`);
  }
});

test("inside the field of the price there is its name, its number and Best; what the price means is under it, and nothing jumps", { skip, timeout: 120_000 }, async () => {
  await open();
  await view("limit");
  const read = () =>
    desk.page.evaluate((row) => {
      const field = document.querySelector(row);
      const means = document.querySelector("[data-limit-means]");
      const [best, input] = [document.querySelector("[data-limit-best]"), field.querySelector("input")].map((el) => getComputedStyle(el));
      const alpha = (colour) => (/rgba\(.*, 0\)|transparent/.test(colour) ? 0 : 1);
      return {
        words: field.innerText.replace(/\s+/g, " ").trim(),
        inside: field.contains(means),
        means: means.innerText.trim(),
        size: document.querySelector("[data-ticket-size]").getBoundingClientRect().y,
        filled: alpha(best.backgroundColor) || parseFloat(best.borderTopWidth),
        smaller: parseFloat(best.fontSize) < parseFloat(input.fontSize),
      };
    }, PRICE);
  const waits = await read();
  assert.deepEqual([waits.words, waits.inside, waits.means, waits.filled, waits.smaller], ["Price (USD) Best", false, "Waits in the book", 0, true]);
  await click(`${PRICE} input`);
  await type("99");
  const fills = await read();
  assert.equal(fills.means, "Fills now");
  assert.equal(fills.size, waits.size, "the size stays where it is");
  await click(`${PRICE} input`);
  await desk.page.evaluate(() => document.activeElement.select());
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
  await desk.frame();
  assert.equal((await read()).size, waits.size, "and with no price as well");
});

test("a price from the order book goes into the field, and a click and a number replace it", { skip, timeout: 120_000 }, async () => {
  await open();
  await view("limit");
  // the book moves on its own: the row is read as it is pressed, not before
  await desk.page.evaluate(() => {
    const read = (event) => (window.pressedRow = event.target.closest("[data-book-row]")?.dataset.bookRow);
    window.addEventListener("pointerdown", read, { capture: true, once: true });
  });
  await click("[data-book-row]", 2, 0.2);
  await desk.run(2);
  const picked = await desk.page.evaluate(() => window.pressedRow);
  assert.ok(Number(picked) > 0, "a row of the book was pressed");
  assert.equal(Number(await valueOf(`${PRICE} input`)), Number(picked), "the price of the row pressed");
  await click(`${PRICE} input`);
  await desk.run(3);
  await type("60");
  assert.equal(await valueOf(`${PRICE} input`), "60");
});

test("in Share mode the dots go and the number typed is the number", { skip, timeout: 120_000 }, async () => {
  await open({ query: "&share=1" });
  await view("limit");
  for (const [field, text] of [[`${SIZE} input`, "12"], [`${PRICE} input`, "61"]]) {
    assert.ok(!/\d/.test(await valueOf(field)), "dots before the click");
    await click(field);
    await desk.run(3);
    await type(text);
    assert.equal(await valueOf(field), text);
    await leave();
  }
});

test("the classic desk keeps the browser's own click", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1440, height: 1000 });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await desk.run(2);
  const field = await desk.page.evaluate(() => {
    const el = [...document.querySelectorAll('main [data-ticket] [data-field] input[type="number"]')].find((i) => Number(i.value) >= 100 && i.offsetWidth > 0);
    el?.setAttribute("data-test-size", "");
    return Boolean(el);
  });
  assert.ok(field, "the size of the classic ticket");
  await click("[data-test-size]", 0, 0.03);
  await type("2");
  assert.notEqual(await valueOf("[data-test-size]"), "2", "the caret where it was pressed, as in 1.2.3");
});

const tab = async (back = false) => {
  for (const kind of ["keyDown", "keyUp"]) await desk.page.cdp("Input.dispatchKeyEvent", { type: kind, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: back ? 8 : 0 });
  await desk.run(2);
};
const inside = (selector) => desk.page.evaluate((s) => document.activeElement === document.querySelector(s), selector);

for (const query of ["", "&share=1"])
  test(`a field reached with Tab takes what is typed as the whole number${query ? ", its dots in Share mode too, and a window that was left for a moment goes on with it" : ""}`, { skip, timeout: 120_000 }, async () => {
    await open({ query });
    await view("limit");
    for (const field of [`${SIZE} input`, `${PRICE} input`]) {
      await click(field);
      await tab();
      assert.equal(await inside(field), false);
      await tab(true);
      assert.equal(await inside(field), true, "back in it with the keyboard alone");
      await type("12");
      assert.equal(await valueOf(field), "12", field);
      // the window loses the focus and gets it back while the field keeps its place in the page: nothing typed is taken away
      await desk.page.evaluate((s) => document.querySelector(s).dispatchEvent(new FocusEvent("focusout", { bubbles: true })), field);
      await desk.run(1);
      await desk.page.evaluate((s) => document.querySelector(s).dispatchEvent(new FocusEvent("focusin", { bubbles: true })), field);
      await desk.run(1);
      await type("5");
      assert.equal(await valueOf(field), "125", `${field}: the next digit goes on`);
      await leave();
      await desk.run(1);
    }
  });

for (const query of ["", "&share=1"])
  test(`a press in the field that is let go beside it is a click in it${query ? ", in Share mode too" : ""}`, { skip, timeout: 120_000 }, async () => {
    await open({ query });
    await view("limit");
    const wrong = [];
    for (const field of [`${SIZE} input`, `${PRICE} input`])
      for (const [dx, dy] of [[0, 3], [2, 30], [-2, -14]]) {
        const b = await place(field);
        const [x, y] = [b.x + b.w * 0.8, b.y + b.h / 2];
        const end = [x + dx, dy > 0 ? b.y + b.h + dy : b.y + dy];
        await desk.page.mouse("mouseMoved", x, y);
        await desk.page.mouse("mousePressed", x, y);
        await desk.page.mouse("mouseMoved", ...end, 1);
        await desk.page.mouse("mouseReleased", ...end);
        await desk.run(2);
        const was = await valueOf(field);
        await type("12");
        const now = await valueOf(field);
        if (now !== "12") wrong.push(`${field}, let go at ${dx}, ${dy}: ${was} became ${now}`);
        await leave();
        await desk.run(1);
      }
    assert.deepEqual(wrong, []);
  });
