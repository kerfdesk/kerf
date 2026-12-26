// The number fields under real keys, a real paste and a real wheel, and a core that hangs with its socket open (the screen audit of 1.3.0: U-14, U-17,
// U-15; its U-11: a figure the core has not read), in headless Chrome on the sandbox.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("number-fields");
});
after(async () => {
  await desk?.stop();
});

const SIZE = "[data-ticket-size] input";
const read = () => desk.page.evaluate((s) => ({ value: document.querySelector(s).value, focused: document.activeElement === document.querySelector(s), button: document.querySelector("#maker-start").innerText.replace(/\s+/g, " ").trim() }), SIZE);

async function open() {
  await desk.open({ width: 1920, height: 1080, coin: "ETH", desk: "modes" });
  await desk.asRealDesk();
  await desk.run(4);
  await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [SIZE], what: "the size" });
}

const empty = () =>
  desk.page.evaluate((s) => {
    const el = document.querySelector(s);
    el.focus();
    el.select();
    document.execCommand("delete");
  }, SIZE);

async function keys(text) {
  await empty();
  const codes = { ",": ["Comma", 188], ".": ["Period", 190] };
  for (const ch of text) {
    const [code, vk] = codes[ch] ?? [`Digit${ch}`, ch.charCodeAt(0)];
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: ch, code, windowsVirtualKeyCode: vk, text: ch, unmodifiedText: ch });
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: ch, code, windowsVirtualKeyCode: vk });
  }
  await desk.frame();
  return read();
}

async function paste(text) {
  await empty();
  await desk.page.evaluate(
    (s, said) => {
      const data = new DataTransfer();
      data.setData("text/plain", said);
      document.querySelector(s).dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    },
    SIZE,
    text,
  );
  await desk.frame();
  return read();
}

test("the keys 1 5 , 5 make 15.5, on the button too; a pasted 1,5 and 1,234.5 are what they say, and 1,000 is asked about", { skip }, async () => {
  await open();
  const typed = await keys("15,5");
  assert.equal(typed.value, "15.5");
  // the button says the order in coins (v1.3.1): $15.50 of ETH, to a lot of 0.0001
  const mark = (await desk.state()).selected.ctx.mark;
  assert.ok(Math.abs(Number(/^Buy ([\d.]+) ETH$/.exec(typed.button)?.[1]) - 15.5 / mark) < 0.00011, `${typed.button} is $15.50 at ${mark}`);
  assert.equal((await keys("15.5")).value, "15.5", "a point as ever");
  assert.equal((await paste("15,5")).value, "15.5");
  assert.equal((await paste("1,234.5")).value, "1234.5");
  await desk.dismissToasts();
  assert.equal((await paste("1,000")).value, "", "nothing is put in");
  await desk.page.waitFor(() => /"1,000" can be read two ways: 1\.000 or 1000/.test(document.body.innerText), { what: "the words" });
});

/** A text put into the field in one piece and not from the clipboard: what dictation, an on-screen keyboard and an IME send (`Input.insertText`). */
async function whole(text) {
  await empty();
  await desk.page.cdp("Input.insertText", { text });
  await desk.frame();
  return read();
}

// TASK part R, point 13 (the rest of U-14): typed and pasted commas were read, a number that came whole another way was not, and 1,5 was 15 again
test("a number that comes whole without the clipboard (dictation, an on-screen keyboard) is read like a pasted one: 1,5 is 1.5, never 15", { skip }, async () => {
  await open();
  assert.equal((await whole("1,5")).value, "1.5");
  assert.equal((await whole("0,25")).value, "0.25");
  assert.equal((await whole("86,500.5")).value, "86500.5");
  assert.equal((await whole("1.000,50")).value, "1000.50");
  assert.equal((await whole("250")).value, "250", "a number without a comma as ever");
  assert.equal((await whole("15.5")).value, "15.5");
  await desk.dismissToasts();
  assert.equal((await whole("1,000")).value, "", "one that can be read two ways is not put in");
  await desk.page.waitFor(() => /"1,000" can be read two ways: 1\.000 or 1000\. Nothing was entered: type the number\./.test(document.body.innerText), { what: "the words" });
  await desk.dismissToasts();
});

test("the wheel over a field that has the keyboard changes no figure", { skip }, async () => {
  await open();
  await keys("250");
  const at = await desk.page.evaluate((s) => {
    const r = document.querySelector(s).getBoundingClientRect();
    return { x: r.left + r.width / 3, y: r.top + r.height / 2 };
  }, SIZE);
  for (const deltaY of [120, 120, -120, 120]) {
    await desk.page.evaluate((s) => document.querySelector(s).focus(), SIZE);
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", ...at, deltaX: 0, deltaY });
    await sleep(60);
    assert.equal((await read()).value, "250");
  }
});

test("a core that hangs with its socket open: after five seconds the page says the link is lost, takes no entry, and gives up what it was sending", { skip }, async () => {
  await open();
  await keys("250");
  // the simulated desk stands still between two `run`s, as a frozen process does: the page is told that this one should not
  await desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    const was = box.transport.fetch;
    box.transport.fetch = (path, init) => (path.startsWith("/api/order/") || path.startsWith("/api/chase/") ? new Promise(() => {}) : was(path, init));
    box.transport.quiet = false;
  });
  await desk.page.click(() => document.querySelector("#maker-start"));
  await desk.page.waitFor(() => document.querySelector("[data-link-lost]") !== null, { what: "the banner", timeout: 9000 });
  await desk.page.waitFor(() => /has stopped answering\. What you just sent may still go out/.test(document.body.innerText), { what: "the words of the order that got no answer" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("#maker-start").disabled || document.querySelector("#maker-start").getAttribute("aria-disabled") === "true"), true, "no entry");
});

test("a realized figure the core has not read is a dash; one it has read says it is the market's, this session", { skip }, async () => {
  await desk.open({ width: 1600, height: 900 });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 1500 });
  await desk.run(30);
  await desk.bottomTab("^Positions");
  const cell = () => desk.page.evaluate(() => ({ text: document.querySelector("[data-bottom-panel] [data-realized]").innerText.trim(), title: document.querySelector("[data-bottom-panel] [data-realized]").title }));
  assert.match((await cell()).text, /\$\d/);
  assert.match((await cell()).title, /^Realized on this market since the desk started, after fees and funding/);
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" ? { ...m, positions: m.positions.map((p) => ({ ...p, realized: null })) } : m);
  });
  await desk.run(6);
  await desk.page.waitFor(() => /—/.test(document.querySelector("[data-bottom-panel] [data-realized]").innerText), { what: "the dash" });
  assert.doesNotMatch((await cell()).text, /\$/);
});
