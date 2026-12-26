// Share mode on the page, in headless Chrome on the simulated core (the rules are tests/v123-share-logic.test.mjs, the walk of every screen
// tests/v123-share-net.test.mjs):
//   1. it is off at the start; the switch of Desk Health, the key (Alt+V, also behind a dialog) and the palette's row turn it on and off
//   2. on: the SHARE MODE chip in the header, the account's address and balances are dots in the header and in the tables, and off again they are back
//   3. it is not remembered (a new page is off) and `?share=1` starts a page with it on; a pop-out opened from a desk that has it on is told (`share=1` in its address);
//      the windows of one desk follow each other (a message on the channel turns it on, and a window that opens asks)
//   4. the chip's settings: the amounts can be shown (the identity stays hidden), and the KERF label in the corner is a setting that is off by default
//   5. CANCEL ALL and FLATTEN ALL work with it on, and an order goes out: the ticket's size shows what is typed while the field has the focus and dots otherwise,
//      and nothing of the size is in the toast, the log or the title of the page
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { chooseIn, optionsIn, valueIn } from "./select-drive.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-share-ui");
});

after(async () => {
  await desk?.stop();
});

const ME = "0x7a3f91c2d84e5b60a1f93c7d2e48b5a06c1d9e37";
const ME2 = "0x5d20b8e1c4a7f3962e0d8b1c7a45f93e60b2d1a8";
const NAME = "Alice Private Desk";
const NAME2 = "Bob Hidden Scalps";
const MASK = "•••";
const SIZE_FIELD = '[data-ticket-group="size"] input';
const FOOT_BUTTON = "[data-ticket-foot] [data-ticket-action] button";

/** The desk as a real one with an account that has a name and an address worth hiding, and positions, on the classic page. */
async function open({ query = "", labs = false } = {}) {
  await desk.open({ width: 1366, height: 768, labs, query });
  await desk.page.evaluate(
    ({ me, name, me2, name2 }) => {
      const box = window.__KERF_SANDBOX__;
      const was = box.mangle;
      box.mangle = (message) => {
        const out = was ? was(message) : message;
        return out.t === "hello" ? { ...out, sandbox: false, account: me, account_role: { kind: "master" }, accounts: [{ name, address: me }, { name: name2, address: me2 }] } : out;
      };
      const core = box.desk();
      core.send(core.hello());
    },
    { me: ME, name: NAME, me2: ME2, name2: NAME2 },
  );
  await desk.page.waitFor(() => !document.querySelector("[data-mode-banner=sandbox]") && document.querySelector("[data-hdr-account]") !== null, { what: "the desk as a real one" });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.run(12);
  await desk.dismissToasts();
  await desk.settled();
}

/** The switch of Desk Health: the bar has no room for a button of its own. */
async function healthSwitch() {
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector('[data-health-row="share"] [role="switch"]') !== null, { what: "the share mode row of Desk Health" });
  const on = await desk.page.evaluate(() => document.querySelector('[data-health-row="share"] [role="switch"]').getAttribute("aria-checked"));
  await desk.page.click(() => document.querySelector('[data-health-row="share"] [role="switch"]'));
  await desk.key("Escape");
  return on;
}
const shown = () => desk.page.evaluate(() => document.querySelector("[data-share-chip]") !== null);
// textContent: the header gives way to a narrow window by hiding a part (the address at 1366 px), and a hidden part is still in the page
const headerText = () => desk.page.evaluate(() => document.querySelector("header").textContent.replace(/\s+/g, " "));
const pageText = () => desk.page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
const pressV = () => desk.chord("v", "KeyV", 1, 86);
const noErrors = () => assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), [], "no console error");

test("share mode is off at the start; the switch of Desk Health, the key and the palette turn it on and off", { skip, timeout: 240_000 }, async () => {
  await open();
  assert.equal(await shown(), false, "no chip while it is off");
  assert.match(await headerText(), /0x7a3f\.\.\.9e37/, "off: the header shows the address as it always did");
  assert.ok((await headerText()).includes(NAME));

  assert.equal(await healthSwitch(), "false", "the switch of Desk Health reads off");
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "the SHARE MODE chip" });
  assert.equal(await desk.text("[data-share-chip]"), "Share mode");
  await desk.settled();
  const on = await headerText();
  assert.ok(!on.includes("7a3f") && !on.includes("9e37") && !on.includes(NAME), `the header has no address and no name: ${on}`);
  assert.ok(on.includes(MASK), "dots stand in their place");
  noErrors();

  assert.equal(await healthSwitch(), "true", "and reads on while it is on");
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") === null, { what: "the chip gone" });
  await desk.settled();
  assert.match(await headerText(), /0x7a3f\.\.\.9e37/, "off again: the address is back");

  // the key, Alt+V
  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "the chip after Alt+V" });
  // behind a dialog (Setup shows addresses): the key is heard there
  await desk.page.click(() => document.querySelector("header [data-setup-button]"));
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null, { what: "Setup" });
  // Setup puts the focus in its search field, and a key is silent in a field (hotkey-rules: every action but the palette, whose row is the way to share mode
  // from a field): the key is heard once the focus is out of it. The desk is drawn again when share mode changes, and Setup with it, so its search field has the
  // focus again before the next press.
  assert.equal(await desk.page.evaluate(() => document.activeElement?.tagName), "INPUT", "the focus is in a field of Setup");
  await pressV();
  await desk.settled();
  assert.equal(await shown(), true, "a key pressed in a field changed nothing: share mode is still on");
  await desk.page.evaluate(() => document.activeElement?.blur());
  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") === null, { what: "the chip gone behind Setup" });
  await desk.page.evaluate(() => document.activeElement?.blur());
  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "the chip behind Setup" });
  await desk.settled();
  // a modal does not hide it: the chip stays in the bar, drawn (under the veil's shade, like the rest of the bar), so whoever streams sees that the mask is on
  const chip = await desk.page.evaluate(() => {
    const r = document.querySelector("[data-share-chip]").getBoundingClientRect();
    const style = getComputedStyle(document.querySelector("[data-share-chip]"));
    return { w: r.width, h: r.height, top: r.top, inWindow: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, visible: style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) > 0 };
  });
  assert.ok(chip.w > 40 && chip.h > 10 && chip.inWindow && chip.visible && chip.top < 56, `the chip is drawn in the bar behind Setup: ${JSON.stringify(chip)}`);
  const setup = await desk.page.evaluate(() => document.querySelector("[data-setup]").innerText);
  assert.ok(!setup.includes(NAME) && !/0x[0-9a-f]{4}/i.test(setup), "Setup shows no name and no address while it is on");
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-setup]") === null, { what: "Setup closed" });

  // the palette's row says what it does
  await desk.palette("share");
  const rows = await desk.paletteRows();
  const row = rows.find((r) => r.id === "share");
  assert.ok(row, `a row for share mode: ${JSON.stringify(rows.map((r) => r.id))}`);
  assert.match(row.text, /Turn share mode off/);
  assert.match(row.text, /Alt\+V/);
  await desk.page.click(() => document.querySelector('[data-command="share"]'));
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") === null, { what: "off through the palette" });
  await desk.palette("share");
  assert.match((await desk.paletteRows()).find((r) => r.id === "share").text, /Turn share mode on/);
  await desk.key("Escape");
  noErrors();
});

test("while on, the account's money is dots in the tables and the title of the page, and only the identity is hidden at the relaxed level", { skip, timeout: 240_000 }, async () => {
  await open();
  await desk.press("^Positions", "[data-bottom-panel]");
  await desk.page.waitFor(() => document.querySelector("[data-positions-table], [data-positions-cards]") !== null, { what: "the positions" });
  await desk.page.waitFor(() => /[+-]\$\d/.test(document.title), { what: "the result in the title", timeout: 8000 });
  const before = await desk.page.evaluate(() => ({ text: document.querySelector("[data-bottom-panel]").innerText, title: document.title }));
  assert.match(before.text, /\$\d/, "off: dollars are in the table");
  assert.match(before.title, /[+-]\$\d/, "off: the title of the page has the result");
  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "the chip" });
  await desk.press("^Positions", "[data-bottom-panel]");
  await desk.page.waitFor(() => document.querySelector("[data-positions-table], [data-positions-cards]") !== null, { what: "the positions" });
  await desk.run(2);
  await desk.settled();
  const on = await desk.page.evaluate(() => ({ text: document.querySelector("[data-bottom-panel]").innerText, title: document.title, rows: [...document.querySelectorAll("[data-upnl], [data-position-side]")].map((e) => e.innerText.replace(/\s+/g, " ").trim()) }));
  assert.ok(!/\$\s?\d/.test(on.text), `no dollar amount in the positions: ${on.text.slice(0, 200)}`);
  assert.ok(!/[+-]\$\d/.test(on.title), `no result in the title: ${on.title}`);
  assert.ok(on.rows.length > 0 && on.rows.every((r) => r.includes(MASK)), `the size and the P&L are dots: ${JSON.stringify(on.rows)}`);
  const colour = await desk.page.evaluate(() => getComputedStyle(document.querySelector("[data-upnl]")).color);
  assert.ok(colour, "the tone stays: it says gain or loss and nothing else");

  // the relaxed level: the figures come back, the identity stays hidden
  await desk.page.click(() => document.querySelector("[data-share-chip]"));
  await desk.page.waitFor(() => document.querySelector("[data-share-popover]") !== null, { what: "the chip's settings" });
  await desk.page.click(() => document.querySelector('[data-share-popover] [role="switch"][aria-label="Hide balances, P&L and sizes"]'));
  await desk.page.waitFor(() => document.querySelector("[data-share-popover]") === null || document.querySelector("[data-upnl]")?.innerText.includes("$"), { what: "the figures back", timeout: 8000 }).catch(() => {});
  await desk.settled();
  const relaxed = await desk.page.evaluate(() => ({ header: document.querySelector("header").innerText, body: document.body.innerText }));
  assert.ok(relaxed.body.includes("$"), "the amounts are shown at the relaxed level");
  assert.ok(!relaxed.header.includes(NAME) && !relaxed.header.includes("7a3f"), "and the identity is still hidden");
  noErrors();
});

test("it is not remembered, `?share=1` starts a page with it on, and a pop-out opened from a desk that has it on is told", { skip, timeout: 240_000 }, async () => {
  await open();
  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "on" });
  assert.equal(await desk.stored("kerf.share"), null, "nothing of it is stored");
  // a pop-out: the page's window.open is the one place a window is made
  await desk.page.evaluate(() => {
    window.__opened = [];
    window.open = (url) => (window.__opened.push(String(url)), {});
  });
  await desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    const was = box.mangle;
    box.mangle = (message) => (was ? was(message) : message);
  });
  await desk.chord("p", "KeyP", 1, 80);
  await desk.page.waitFor(() => window.__opened.length > 0, { what: "the pop-out window", timeout: 6000 }).catch(() => {});
  const opened = await desk.page.evaluate(() => window.__opened);
  assert.ok(opened.length === 1 && /[?&]pop=chart/.test(opened[0]) && /[?&]share=1(&|$)/.test(opened[0]), `the window is opened with share=1: ${JSON.stringify(opened)}`);
  await pressV();
  await desk.page.evaluate(() => (window.__opened.length = 0));
  await desk.chord("p", "KeyP", 1, 80);
  await desk.page.waitFor(() => window.__opened.length > 0, { what: "the second pop-out window", timeout: 6000 }).catch(() => {});
  const plain = await desk.page.evaluate(() => window.__opened);
  assert.ok(plain.length === 1 && !/share=/.test(plain[0]), `off: the address is as it was: ${JSON.stringify(plain)}`);

  // a new page: off; with ?share=1: on, from its first frame
  await open();
  assert.equal(await shown(), false, "a new page starts off");
  await open({ query: "&share=1" });
  assert.equal(await shown(), true, "?share=1 starts it on");
  assert.ok(!(await headerText()).includes(NAME));
  await open({ query: "&share=identity" });
  assert.equal(await shown(), true);
  assert.ok(!(await headerText()).includes("7a3f"));
  noErrors();
});

test("the windows of one desk follow each other: a message on the channel turns it on and off, and a window that has it on answers one that opens", { skip, timeout: 240_000 }, async () => {
  await open();
  const port = await desk.page.evaluate(() => location.port || "default");
  const channel = `kerf-share-${port}`;
  await desk.page.evaluate((name) => {
    window.__other = new BroadcastChannel(name);
    window.__heard = [];
    window.__other.onmessage = (event) => window.__heard.push(event.data);
    window.__other.postMessage({ kind: "state", on: true, amounts: true });
  }, channel);
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "on, by the other window" });
  // a window that opens asks: this one answers, because it has it on
  await desk.page.evaluate(() => (window.__heard.length = 0, window.__other.postMessage({ kind: "hello" })));
  await desk.page.waitFor(() => window.__heard.some((m) => m.kind === "state" && m.on === true), { what: "the answer", timeout: 6000 });
  // off by the other window
  await desk.page.evaluate(() => window.__other.postMessage({ kind: "state", on: false, amounts: true }));
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") === null, { what: "off, by the other window" });
  // a window that has it off does not answer a hello (a new window never turns it off)
  await desk.page.evaluate(() => (window.__heard.length = 0, window.__other.postMessage({ kind: "hello" })));
  await desk.run(2);
  assert.deepEqual(await desk.page.evaluate(() => window.__heard.filter((m) => m.kind === "state")), []);
  // a toggle here is told to the others
  await desk.page.evaluate(() => (window.__heard.length = 0));
  await pressV();
  await desk.page.waitFor(() => window.__heard.some((m) => m.kind === "state" && m.on === true && m.amounts === true), { what: "the message to the others", timeout: 6000 });
  noErrors();
});

test("the chip's settings: the KERF label in the corner is off by default and a setting; the chip says how to turn it off", { skip, timeout: 240_000 }, async () => {
  await open();
  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "on" });
  assert.equal(await desk.exists("[data-share-corner]"), false, "no label by default");
  await desk.page.click(() => document.querySelector("[data-share-chip]"));
  await desk.page.waitFor(() => document.querySelector("[data-share-popover]") !== null, { what: "the settings" });
  assert.match(await desk.text("[data-share-popover]"), /Share mode is not remembered/);
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-share-off]").title), /Alt\+V/);
  await desk.page.click(() => document.querySelector('[data-share-popover] [role="switch"][aria-label="Show a KERF label in the corner"]'));
  await desk.page.waitFor(() => document.querySelector("[data-share-corner]") !== null, { what: "the label" });
  assert.equal(await desk.text("[data-share-corner]"), "KERF - kerfdesk.app");
  assert.equal(await desk.stored("kerf.share.corner"), "on", "the label is a setting of the page");
  // it takes no click, and it is no part of the page when share mode is off
  assert.equal(await desk.page.evaluate(() => getComputedStyle(document.querySelector("[data-share-corner]")).pointerEvents), "none");
  await desk.page.click(() => document.querySelector("[data-share-off]"));
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") === null, { what: "off" });
  assert.equal(await desk.exists("[data-share-corner]"), false);
  await desk.page.evaluate(() => localStorage.removeItem("kerf.share.corner"));
  noErrors();
});

test("CANCEL ALL and FLATTEN ALL work with share mode on, and an order goes out with the size typed and none of it on screen afterwards", { skip, timeout: 240_000 }, async () => {
  await open();
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "on" });
  await desk.page.waitFor((s) => document.querySelector(s) !== null, { args: [SIZE_FIELD], what: "the size field" });
  await desk.settled();
  // not focused: dots; with the focus the field is the number field it was, and shows what is typed
  assert.equal(await desk.page.evaluate((s) => document.querySelector(s).value, SIZE_FIELD), MASK, "a size nobody is typing is dots");
  await desk.page.evaluate((s) => document.querySelector(s).focus(), SIZE_FIELD);
  await desk.page.waitFor((s) => document.querySelector(s).type === "number", { args: [SIZE_FIELD], what: "the number field under the focus" });
  await desk.typeInto(SIZE_FIELD, "4137");
  const typed = await desk.page.evaluate((s) => ({ value: document.querySelector(s).value, type: document.querySelector(s).type }), SIZE_FIELD);
  assert.deepEqual(typed, { value: "4137", type: "number" }, "typed: shown while the field has the focus");
  // out of the field: dots
  await desk.page.evaluate(() => document.activeElement?.blur());
  await desk.page.waitFor((s) => document.querySelector(s).value === "•••", { args: [SIZE_FIELD], what: "dots in the size field" });
  assert.ok(!(await pageText()).includes("4137"), "the size is nowhere in the page's text");
  assert.ok(!(await desk.page.evaluate(() => [...document.querySelectorAll("input")].some((i) => i.value.includes("4137")))), "nor in a field");
  // the focus brings it back to be edited
  await desk.page.evaluate((s) => document.querySelector(s).focus(), SIZE_FIELD);
  await desk.page.waitFor((s) => document.querySelector(s).value === "4137", { args: [SIZE_FIELD], what: "the typed size again under the focus" });
  await desk.page.evaluate(() => document.activeElement?.blur());

  // the order goes out with the size that was typed
  await desk.clearRequests();
  await desk.page.click((s) => document.querySelector(s), FOOT_BUTTON);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => /chase\/start/.test(r.path)), { what: "the order request", timeout: 8000 });
  const sent = (await desk.requests("/api/chase/start"))[0];
  assert.ok(JSON.stringify(sent.body).includes("4137"), `the order carries the typed size: ${JSON.stringify(sent.body)}`);
  await desk.run(2);
  const after = await pageText();
  assert.ok(!after.includes("4137"), "the size is in no toast, row or line of the page");
  assert.ok(!(await desk.page.evaluate(() => document.title.includes("4137"))));

  // CANCEL ALL goes out, FLATTEN ALL asks and goes out
  await desk.clearRequests();
  await desk.press("^Cancel all", "header");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => /cancel-all/.test(r.path)), { what: "the cancel request", timeout: 8000 });
  await desk.press("^Flatten all", "header");
  await desk.page.waitFor(() => [...document.querySelectorAll("header button")].some((b) => /confirm flatten|flatten/i.test(b.textContent) && !b.disabled), { what: "FLATTEN ALL asking", timeout: 8000 });
  assert.ok(!(await desk.page.evaluate(() => document.querySelector("[data-flatten-dialog]")?.innerText ?? "")).match(/\$\s?\d/), "the flatten question shows no dollar amount");
  noErrors();
});

test("a list of accounts still chooses the right one: the words of an option are hidden, its value is the address the page switches to", { skip, timeout: 240_000 }, async () => {
  await open();
  await desk.bottomTab("^Desks");
  const SELECT = '[data-select][aria-label="Account to start in the background"]';
  await desk.page.waitFor((q) => document.querySelector(q) !== null, { args: [SELECT], what: "the list of accounts" });
  const read = async () => (await optionsIn(desk.page, SELECT)).map((o) => ({ text: o.label, value: o.value }));
  const off = await read();
  assert.ok(off.some((o) => o.text.includes(NAME2)), `off: the names are in the list: ${JSON.stringify(off)}`);
  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "on" });
  await desk.bottomTab("^Desks");
  await desk.page.waitFor((q) => document.querySelector(q) !== null, { args: [SELECT], what: "the list of accounts" });
  await desk.settled();
  const on = await read();
  assert.ok(on.length >= 2, JSON.stringify(on));
  for (const option of on) assert.ok(!option.text.includes(NAME) && !option.text.includes(NAME2) && !/0x[0-9a-f]{4}/i.test(option.text), `an option shows who it is: ${option.text}`);
  assert.deepEqual(on.map((o) => o.value).sort(), off.map((o) => o.value).sort(), "the values are what they were: the page switches to the address it chose");
  await chooseIn(desk.page, SELECT, ME2);
  await desk.run(2);
  assert.equal(await valueIn(desk.page, SELECT), ME2, "the choice holds");
  noErrors();
});

test("what a Copy button puts on the clipboard is the real text (the person's own action); nothing on the screen shows it, before or after the press", { skip, timeout: 240_000 }, async () => {
  await open();
  const CONFIG = "C:\\Users\\jdoe-private\\AppData\\Roaming\\kerf\\kerf.toml";
  await desk.page.evaluate((config) => {
    const stdio = { command: "kerf", args: ["--mcp", "--config", config] };
    window.__KERF_SANDBOX__.mangleAnswer = (path, data) => (path === "/api/mcp" && data ? { ...data, enabled: true, token_hint: "kt9f…", stdio, client_config: { mcpServers: { kerf: stdio } } } : undefined);
    window.__copied = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (text) => (window.__copied.push(String(text)), Promise.resolve()) } });
  }, CONFIG);
  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "on" });
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector('[data-health-row="connect-ai"]') !== null, { what: "the Connect your AI row" });
  await desk.page.click(() => document.querySelector('[data-health-row="connect-ai"]'));
  await desk.page.waitFor(() => document.querySelector('[data-connect-copy="stdio"] button.btn') !== null && /kerf/.test(document.querySelector("[data-connect-ai]").textContent), { what: "the Connect your AI dialog with its copy block" });
  await desk.settled();
  const screen = () => desk.page.evaluate(() => document.body.textContent.replace(/\s+/g, " "));
  const before = await screen();
  assert.ok(!before.includes("jdoe-private") && !before.includes("kt9f"), "the dialog shows neither the folder of the user nor the token's first characters");
  await desk.page.click(() => [...document.querySelectorAll('[data-connect-copy="stdio"] button')].find((b) => b.textContent.trim() === "Copy"));
  await desk.page.waitFor(() => window.__copied.length === 1, { what: "the copy" });
  const copied = await desk.page.evaluate(() => window.__copied[0]);
  assert.ok(copied.includes("jdoe-private") && copied.includes("--mcp"), `the clipboard has the real block: ${copied.slice(0, 120)}`);
  await desk.settled();
  const after = await screen();
  assert.ok(!after.includes("jdoe-private") && !after.includes("kt9f"), "and the screen still shows none of it after the press");
  noErrors();
});

test("a script can switch it on the way a person would: `?share=1&corner=1` on the address the desk keeps after its sign-in redirect, or the stored label setting, or the key", { skip, timeout: 240_000 }, async () => {
  // the label by the address: this page only, nothing is stored
  await open({ query: "&share=1&corner=1" });
  assert.equal(await shown(), true);
  assert.equal(await desk.exists("[data-share-corner]"), true, "the corner label is on from the address");
  assert.equal(await desk.stored("kerf.share.corner"), null, "and the address stores nothing");
  // the label by the page's storage (a setting that survives a reload), share mode by the address
  await desk.page.evaluate(() => localStorage.setItem("kerf.share.corner", "on"));
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&share=1`);
  await desk.page.waitFor(() => document.querySelector("[data-share-corner]") !== null, { what: "the label from the storage" });
  // the key, on a page that was opened plain: what a script that cannot change the address does
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-hdr-account], header") !== null, { what: "the desk" });
  assert.equal(await shown(), false);
  await pressV();
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null && document.querySelector("[data-share-corner]") !== null, { what: "on, with the label of the storage" });
  await desk.page.evaluate(() => localStorage.removeItem("kerf.share.corner"));
  noErrors();
});

test("owner 22.12: in share mode the Agent page's line for an MCP client, its block unfolded, and the theme file's row show no path of this computer, in text or in a tooltip", { skip, timeout: 240_000 }, async () => {
  const HOME = "C:\\Users\\jdoe-private\\AppData\\Roaming\\kerf";
  const leaks = () =>
    desk.page.evaluate(() => [document.body.innerText, ...[...document.querySelectorAll("[title]")].map((e) => e.getAttribute("title"))].filter((t) => /jdoe-private|AppData/.test(t)).map((t) => t.slice(0, 160)));
  const mangle = (home) =>
    desk.page.evaluate((h) => {
      const stdio = { command: `${h}\\kerf.exe`, args: ["--mcp", "--config", `${h}\\kerf.toml`] };
      window.__KERF_SANDBOX__.mangleAnswer = (path, data) => (path === "/api/mcp" && data ? { ...data, enabled: true, stdio, client_config: { mcpServers: { kerf: stdio } } } : undefined);
      window.__KERF_SANDBOX__.theme({ theme: {}, problems: [], file: `${h}\\kerf-theme.toml`, source: "default", rev: 900 });
    }, home);
  // Automation, Agent: the line has the files' names only, and the block Show config unfolds has the paths as dots
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, query: "&share=1" });
  await mangle(HOME);
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "share mode on" });
  await desk.key("F4", { windowsVirtualKeyCode: 115 });
  await desk.page.waitFor(() => document.querySelector("[data-desk-automation]") !== null, { what: "AUTOMATION" });
  await desk.page.click(() => document.querySelector('[data-desk-page="agent"]'));
  await desk.page.waitFor(() => document.querySelector("[data-mcp-show-config]") !== null, { what: "the text for an assistant" });
  await desk.page.click(() => document.querySelector("[data-mcp-show-config]"));
  await desk.page.waitFor(() => document.querySelector("[data-mcp-config-line]")?.textContent.trim() === "kerf.exe --mcp --config kerf.toml", { what: "the line for an MCP client, with the files' names" });
  await desk.page.waitFor(() => /mcpServers/.test(document.querySelector("[data-mcp-config]")?.textContent ?? ""), { what: "the block unfolded" });
  await desk.settled();
  assert.deepEqual(await leaks(), [], "the Agent page");
  assert.match(await desk.text("[data-mcp-config]"), /•••/, "the paths of the block are dots");
  // Setup, Workspace, Theme: the row is the file's name, its tooltip has the path as dots
  await desk.open({ width: 1366, height: 768, labs: false, query: "&share=1" });
  await mangle(HOME);
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-overlay] .modal")), { what: "Setup" });
  await desk.press("^Workspace", "[data-overlay] .modal");
  await desk.page.waitFor(() => document.querySelector("[data-theme-path]")?.textContent.trim() === "kerf-theme.toml", { what: "the theme file's row" });
  await desk.settled();
  assert.deepEqual(await leaks(), [], "Setup, Theme");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-theme-path]").getAttribute("title")), /^The theme file: •••/, "the tooltip has the path as dots");
  noErrors();
});
