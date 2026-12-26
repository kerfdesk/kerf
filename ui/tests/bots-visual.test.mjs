// The BOTS chip of the top bar and its list in a real browser, on the desk's simulated core (src/demo/bots.ts): not in the bar
// of a desk nobody automates, there once a bot has a task (`?bots=1` starts three), the list with each task's progress and the
// bot's own id, PAUSE BOTS and RESUME BOTS (the chip turns amber, the rows are held, the palette offers the other word), Cancel
// on one task, FLATTEN ALL asking first, the palette's row, and the Quick Start of Setup -> Feeds & MCP. Every state is also
// checked for layout at 1920x1080, 1536x864 and 1280x720: nothing overflows, the list stays inside the window, no console error.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk, VIEWPORTS } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("bots");
});

after(async () => {
  await desk?.stop();
});

const chip = () => desk.page.evaluate(() => {
  const el = document.querySelector("[data-bots-chip]");
  return el ? { text: el.innerText.replace(/\s+/g, " ").trim(), paused: el.dataset.paused, title: el.title } : null;
});
const rows = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-bots-task]")].map((el) => ({ id: el.dataset.botsTask, state: el.dataset.state, text: el.innerText.replace(/\s+/g, " ").trim() })));
const startBots = async () => {
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().bots.demo());
  await desk.run(12);
  await desk.page.waitFor(() => document.querySelector("[data-bots-chip]") !== null, { what: "the BOTS chip" });
};
const openPanel = async () => {
  if (!(await desk.exists("[data-bots-panel]"))) await desk.page.click(() => document.querySelector("[data-bots-chip]"));
  await desk.page.waitFor(() => document.querySelector("[data-bots-panel]") !== null, { what: "the bots list" });
  await desk.frame();
};
const closePanel = async () => {
  if (await desk.exists("[data-bots-panel]")) await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-bots-panel]") === null, { what: "the list closed" });
};

test("a desk nobody automates has no BOTS chip, and no PAUSE BOTS in the palette", { skip }, async () => {
  await desk.open();
  assert.equal(await chip(), null);
  assert.equal(await desk.exists("[data-bots]"), false);
  await desk.palette("pause bots");
  const found = await desk.paletteRows();
  assert.ok(!found.some((row) => row.id === "bots:pause"), JSON.stringify(found));
  await desk.key("Escape");
  await desk.probe("the default desk");
});

test("once a bot has tasks the chip is in the bar, and the list says how far each got", { skip }, async () => {
  await desk.open();
  await startBots();
  const now = await chip();
  assert.match(now.text, /^BOTS 3$/);
  assert.equal(now.paused, "0");
  await openPanel();
  const list = await rows();
  assert.equal(list.length, 3);
  const maker = list.find((row) => /grid-bot-btc-1/.test(row.text));
  assert.match(maker.text, /Smart Maker BTC BUY working/i);
  assert.match(maker.text, /\d+%/);
  assert.ok(list.some((row) => /TWAP ETH SELL/.test(row.text) && /rebalance-eth-0930/.test(row.text)));
  assert.ok(list.some((row) => /Scaled Ladder HYPE BUY/.test(row.text) && /dip-ladder-hype/.test(row.text)));
  const summary = await desk.text("[data-bots-summary]");
  assert.match(summary, /3 tasks are working\. Intents of a bot take the same path as your own clicks/);
  // the buttons that matter when something is wrong
  assert.ok(await desk.has("^Pause bots$", "[data-bots-panel]"));
  assert.ok(await desk.has("^Flatten all$", "[data-bots-panel]"));
  // progress moves with the clock
  const before = (await rows()).map((row) => row.text);
  await desk.run(80);
  const after = (await rows()).map((row) => row.text);
  assert.notDeepEqual(after, before);
  await closePanel();
});

test("PAUSE BOTS holds the tasks, the chip says so in amber, the palette offers RESUME, and RESUME lets them go on", { skip }, async () => {
  await desk.open();
  await startBots();
  await desk.clearRequests();
  await openPanel();
  await desk.press("^Pause bots$", "[data-bots-panel]");
  await desk.page.waitFor(() => document.querySelector("[data-bots-chip]")?.dataset.paused === "1", { what: "the pause" });
  assert.equal((await desk.requests("/api/bots/pause")).length, 1);
  assert.match((await chip()).text, /^BOTS PAUSED$/);
  const held = await rows();
  assert.ok(held.length === 3 && held.every((row) => row.state === "paused"), JSON.stringify(held));
  assert.match(await desk.text("[data-bots-summary]"), /^PAUSED: new intents are refused/);
  assert.ok(await desk.has("^Resume bots$", "[data-bots-panel]"));
  // held tasks stand still
  const standing = (await rows()).map((row) => row.text);
  await desk.run(40);
  assert.deepEqual((await rows()).map((row) => row.text), standing);
  await closePanel();
  // the palette's row says the other word
  await desk.palette("bots");
  const palette = await desk.paletteRows();
  const row = palette.find((r) => r.id === "bots:pause");
  assert.ok(row && /Resume Bots/.test(row.text), JSON.stringify(palette));
  await desk.page.evaluate(() => document.querySelector('[data-overlay] [data-command="bots:pause"]').click());
  await desk.page.waitFor(() => document.querySelector("[data-bots-chip]")?.dataset.paused === "0", { what: "the resume" });
  assert.equal((await desk.requests("/api/bots/resume")).length, 1);
  await desk.run(10);
  await openPanel();
  assert.ok((await rows()).every((row) => row.state === "working"));
  await closePanel();
});

test("Cancel ends one task and leaves the others; FLATTEN ALL asks before it sends", { skip }, async () => {
  await desk.open();
  await startBots();
  await openPanel();
  const target = (await rows()).find((row) => /rebalance-eth-0930/.test(row.text));
  await desk.page.click((id) => document.querySelector(`[data-bots-cancel="${id}"]`), target.id);
  await desk.page.waitFor((id) => document.querySelector(`[data-bots-task="${id}"]`)?.dataset.state === "canceled", { args: [target.id], what: "the canceled task" });
  const list = await rows();
  assert.equal(list.filter((row) => row.state === "working").length, 2);
  assert.equal(await desk.exists(`[data-bots-cancel="${target.id}"]`), false, "a task that ended has nothing to cancel");
  assert.match((await chip()).text, /^BOTS 2$/);
  // FLATTEN ALL: the list closes and the desk's own confirmation opens; nothing is sent until it is confirmed
  await desk.clearRequests();
  await desk.press("^Flatten all$", "[data-bots-panel]");
  await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Flatten all"]') !== null, { what: "the flatten confirmation" });
  assert.equal((await desk.requests("/api/flatten-all")).length, 0, "asked first");
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector('[role="dialog"]'), { what: "the confirmation closed" });
  assert.equal((await desk.requests("/api/flatten-all")).length, 0);
});

test("the address ?bots=1 starts the desk with the bots at work", { skip }, async () => {
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&bots=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelectorAll('nav[aria-label="Main tabs"] [role="tab"]').length === 4, { what: "the desk" });
  await desk.run(8);
  await desk.page.waitFor(() => document.querySelector("[data-bots-chip]") !== null, { what: "the chip" });
  assert.match((await chip()).text, /^BOTS 3$/);
});

test("the chip and its list keep the layout at three window sizes", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    await desk.open({ width, height });
    await startBots();
    await desk.probe(`${width}x${height}: the chip in the bar`);
    await openPanel();
    const inside = await desk.page.evaluate(() => {
      const box = document.querySelector("[data-bots-panel]").getBoundingClientRect();
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: innerWidth, height: innerHeight };
    });
    assert.ok(inside.left >= 0 && inside.right <= inside.width && inside.top >= 0 && inside.bottom <= inside.height, `${width}x${height}: the list is inside the window: ${JSON.stringify(inside)}`);
    await desk.press("^Pause bots$", "[data-bots-panel]");
    await closePanel();
    await desk.probe(`${width}x${height}: paused, list closed`);
    // the mode chip keeps its words at every size
    assert.match(await desk.text("[data-exec-mode]"), /PAPER/i);
  }
});

test("Setup -> Feeds & MCP has a folded Python starter client", { skip }, async () => {
  await desk.open();
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  // v1.3.1: Setup opens in Basic, and the starter client with its Connect a bot button is one of All settings
  await desk.press("^All settings$", "[data-setup]");
  await desk.press("Feeds", "[data-setup]");
  await desk.page.waitFor(() => document.querySelector("[data-setup-control=quick-start]") !== null, { what: "the Python starter client" });
  const block = await desk.text("[data-setup-control=quick-start]");
  assert.match(block, /Python starter client/);
  assert.doesNotMatch(block, /Quick Start/, "the other Quick start of the tab is the snippets, so this one has another name");
  assert.match(block, /ready Python client/);
  assert.ok(await desk.has("^Copy Python client$", "[data-setup-control=quick-start]"));
  // folded: the code is not shown until it is asked for
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-quick-start-code]")?.offsetParent ?? null), null);
  await desk.page.evaluate(() => document.querySelector("[data-setup-control=quick-start] [data-details-toggle]").click());
  await desk.page.waitFor(() => document.querySelector("[data-quick-start-code]")?.offsetParent != null, { what: "the code" });
  const code = await desk.page.evaluate(() => document.querySelector("[data-quick-start-code]").textContent);
  assert.match(code, /def intent\(\*\*fields\)/);
  assert.match(code, /import json, os, sys, time, urllib\.error, urllib\.request/);
  assert.equal(await desk.text("[data-copy-line=daemon]"), "kerf run --headless --api --paper");
  await desk.probe("Setup with the Python starter client open", "[data-setup]");
});

test("Connect a bot: one question, one press from it to the message and the waiting box; the token is shown short and copied whole", { skip }, async () => {
  await desk.open();
  const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
  // press 1: the palette's row (Ctrl+K and the words are the way to it, the row's Enter is the press)
  await desk.palette("connect a bot");
  const found = await desk.paletteRows();
  assert.ok(found.some((row) => row.id === "connect-bot"), JSON.stringify(found));
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector("[data-connect-screen=ask]") !== null, { what: "the dialog's question" });
  // one question: four ways and the bot that runs elsewhere. No name, no markets and no limits are asked, and there is no way to LIVE here
  assert.deepEqual(
    await desk.page.evaluate(() => [...document.querySelectorAll("[data-connect-press]")].map((b) => `${b.dataset.connectPress}: ${b.innerText.trim()}`)),
    ["ai: Copy the text", "code: Get the address", "freqtrade: Get the file", "sample: Show me", "cloud: Set it up there"],
  );
  // before the question: what connecting changes, and why connect at all, in one line (a bot's own orders pay KERF nothing)
  assert.match(
    await desk.text("[role=dialog]"),
    /Connect a bot[\s\S]*Your bot stays as it is\. Its orders go through KERF first\.[\s\S]*\$0 from KERF on your bot's own orders\. It can't pass the limits you set\. Simulated money first\.[\s\S]*How was your bot made\?[\s\S]*takes about a minute[\s\S]*Copy a text into the chat with your AI\. It does the rest\.[\s\S]*Is the bot on a server or another computer\?[\s\S]*What does KERF earn on\?[\s\S]*See the fees[\s\S]*Quickstart/,
  );
  // "See the fees" opens the desk's one window of it over this dialog: a bot's own orders are among what costs nothing
  await click("[data-connect-earns]");
  await desk.page.waitFor(() => document.querySelector("[data-how-kerf-earns]") !== null, { what: "How KERF earns" });
  assert.match(await desk.text("[data-how-kerf-earns]"), /How KERF earns[\s\S]*You pay KERF nothing[\s\S]*Orders your bot sends itself\s*\$0[\s\S]*A bot asks KERF to work its order/);
  await desk.page.click(() => document.querySelector("[data-how-kerf-earns] button[aria-label='Close']"));
  await desk.page.waitFor(() => document.querySelector("[data-how-kerf-earns]") === null, { what: "How KERF earns closed" });
  assert.ok(await desk.exists("[data-connect-screen=ask]"), "and the question is where it was");
  assert.equal(await desk.exists("[role=dialog] input, [role=dialog] [role=checkbox]"), false);
  assert.match(await desk.text("[data-connect-bot=paper-first]"), /Simulated money first\. Nothing reaches Hyperliquid until you move a bot to Live yourself/);
  assert.doesNotMatch(await desk.text("[role=dialog]"), /expires in|lives \d+ days/i);
  // press 2: the main card. The bot is made in PAPER and the message is on the screen with the box that waits for the bot
  // (the clipboard of a headless page may refuse: the screen then offers the copy and does not say "copied")
  await click("[data-connect-press=ai]");
  await desk.page.waitFor(() => document.querySelector("[data-connect-screen=ai] [data-connect-state=waiting]") !== null, { what: "Waiting for your bot" });
  // three steps: what the press did (a tick when the text is in the clipboard), what the person does, and the desk waiting
  const said = await desk.page.evaluate(() => ({
    copied: document.querySelector("[data-connect-screen=ai]").dataset.connectCopied,
    steps: [...document.querySelectorAll("[data-connect-screen=ai] [data-connect-step]")].map((step) => `${step.dataset.connectStep} ${step.dataset.connectStepDone}`),
    first: document.querySelector('[data-connect-screen=ai] [data-connect-step="1"]').innerText.replace(/\s*\n\s*/g, " | ").trim(),
  }));
  assert.deepEqual(
    said,
    said.copied === "yes"
      ? { copied: "yes", steps: ["1 yes", "2 no", "3 no"], first: "The text is copied | It tells the AI which address to put into your bot. | Copy again | Show the text" }
      : { copied: "no", steps: ["1 no", "2 no", "3 no"], first: "1 | Copy the text | It tells the AI which address to put into your bot. It was not copied by itself: press Copy the text. | Copy the text | Show the text" },
  );
  assert.match(
    await desk.text("[role=dialog]"),
    /Now paste it to your AI[\s\S]*Open the chat where the AI wrote your bot[\s\S]*Press (Ctrl|Cmd)\+V, send it, and let the AI start the bot\.[\s\S]*Waiting for your bot[\s\S]*It shows up here by itself as soon as it starts\.[\s\S]*Nothing happens\?[\s\S]*Limits are optional\. Set them now or later on the bot's card\.[\s\S]*Set limits[\s\S]*bot-1 · Paper/,
  );
  // the text itself is folded: Show the text opens it, with the word about its address
  assert.equal(await desk.exists("[data-connect-bot=note]"), false);
  await click("[data-connect-show=ai]");
  await desk.page.waitFor(() => document.querySelector("[data-connect-bot=note]") !== null, { what: "the text of the message" });
  assert.match(await desk.text("[data-connect-secret]"), /The text holds your bot's address\. Paste it to your AI only: do not post it anywhere\./);
  // nothing is promised that is not on: the bot is made with no rule of silence
  assert.doesNotMatch(await desk.text("[role=dialog]"), /closes its positions|60 s/);
  // the message shows the token as its first four … last four, so a picture of the dialog gives nobody the address; what is copied is whole
  assert.match(await desk.text("[data-connect-bot=note]"), /http:\/\/127\.0\.0\.1:\d+\/hl\/sand…\w{4}\s/);
  const copied = (name) => desk.page.evaluate((n) => document.querySelector(`[data-connect-bot=${n}]`).dataset.copy, name);
  assert.match(await copied("note"), /\n   http:\/\/127\.0\.0\.1:\d+\/hl\/sandbox-token-\w+\n/, "the copy holds the whole token");
  // a selection copied by hand takes the whole token too, never "sand…abcd"
  const selected = (sel) => desk.page.evaluate((q) => {
    const el = document.querySelector(q);
    const range = document.createRange();
    range.selectNodeContents(el);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    const data = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    getSelection().removeAllRanges();
    return data.getData("text/plain");
  }, sel);
  const whole = async (sel) => {
    const text = await selected(sel);
    assert.match(text, /\/hl\/sandbox-token-/, `${sel}: the whole token in ${text}`);
    assert.doesNotMatch(text, /…/, `${sel}: nothing shortened`);
  };
  await whole("[data-connect-bot=note]");
  // "Nothing happens?": the three reasons a first-timer meets
  await click("[data-connect-nothing]");
  assert.match(await desk.text("[data-connect-reasons]"), /The bot is not running[\s\S]*Another file was changed[\s\S]*The bot runs on another computer[\s\S]*127\.0\.0\.1:\d+ is this computer only/);
  await click("[data-connect-nothing]");
  // the limits are a row of this screen: every one optional, an empty field says what empty means
  await click("[data-connect-limits]");
  await desk.page.waitFor(() => document.querySelector("[role=dialog] [data-limits-edit]") !== null, { what: "the limits' fields" });
  assert.match(await desk.text("[role=dialog] [data-limits-edit]"), /Limits[\s\S]*All optional\. An empty field is no limit\.[\s\S]*My limits[\s\S]*No limits/);
  const empties = await desk.page.evaluate(() => [...document.querySelectorAll("[role=dialog] [data-limits-edit] input[placeholder]")].map((i) => i.placeholder));
  for (const word of ["no limit", "off", "market max"]) assert.ok(empties.some((p) => p === word), `${word} in ${JSON.stringify(empties)}`);
  assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[role=dialog] [data-limits-edit] input")].map((i) => i.value)), ["", "", "", "", "", ""], "no field is filled for the person");
  // No limits: the fields go, one yellow line says what that means
  await desk.press("^No limits$", "[data-connect-bot=limits-mode]");
  assert.match(await desk.text("[data-connect-bot=no-limits]"), /any market at any size and leverage the account allows[\s\S]*signs trades only/);
  assert.equal(await desk.exists('[aria-label="Largest order in USD"]'), false);
  await desk.press("^Save limits$", "[role=dialog]");
  await desk.page.waitFor(() => /^No limits/.test(document.querySelector("[data-connect-limits-line]")?.innerText ?? ""), { what: "the saved limits in the row" });
  // Back is the question again, and another way takes the bot already made: one bot a dialog
  await click("[data-connect-back]");
  await desk.page.waitFor(() => document.querySelector("[data-connect-screen=ask]") !== null, { what: "the question again" });
  await click("[data-connect-press=code]");
  await desk.page.waitFor(() => document.querySelector("[data-connect-screen=code]") !== null, { what: "My own code" });
  assert.match(await desk.text("[data-connect-bot=paper-first]"), /^bot-1 · Paper/);
  assert.match(await desk.text("[data-connect-bot=snippet]"), /URL = "http:\/\/127\.0\.0\.1:\d+\/hl\/sand…\w{4}"[\s\S]*ex\.urls\["api"\] = \{"public": URL, "private": URL\}/, "CCXT first");
  assert.match(await copied("snippet"), /URL = "http:\/\/127\.0\.0\.1:\d+\/hl\/sandbox-token-/, "and copied whole");
  for (const sel of ["[data-connect-bot=address]", "[data-connect-bot=snippet]"]) await whole(sel);
  await desk.press("^Python SDK$", "[role=dialog] [role=tablist]");
  const sdk = await desk.text("[data-connect-bot=snippet]");
  assert.match(sdk, /URL = "http:\/\/127\.0\.0\.1:\d+\/hl\/sand…\w{4}"/, "the one line of the SDK, with the token in it");
  assert.match(await copied("snippet"), /URL = "http:\/\/127\.0\.0\.1:\d+\/hl\/sandbox-token-/, "and copied whole");
  assert.match(sdk, /Info\(URL, skip_ws=True\)[\s\S]*Exchange\(wallet, URL, account_address=wallet\.address\)/);
  // Copy (the clipboard of a headless page may refuse: the press is what counts, the text is what is shown)
  await desk.press("^Copy$", "[role=dialog]");
  assert.ok(await desk.has("^kerf_bot\\.ts$", "[role=dialog]"), "the TypeScript client is a download");
  assert.ok(await desk.has("^kerf_client\\.py$", "[role=dialog]"), "the Python client is a download");
  await desk.press("^TypeScript$", "[role=dialog] [role=tablist]");
  assert.match(await desk.text("[data-connect-bot=snippet]"), /const URL = "http:\/\/127\.0\.0\.1:\d+\/hl\/sand…\w{4}";[\s\S]*new HttpTransport\(\{ apiUrl: URL \}\)/);
  assert.match(await copied("snippet"), /const URL = "http:\/\/127\.0\.0\.1:\d+\/hl\/sandbox-token-/);
  // every tab's lines fit the card: none runs under its right edge (a frame of the film read the token cut there, "sand…", as three dots: 22.12)
  const tabs = await desk.page.evaluate(() => [...document.querySelectorAll("[role=dialog] [role=tablist] [role=tab]")].map((t) => t.textContent.trim()));
  assert.deepEqual(tabs, ["CCXT", "Python SDK", "TypeScript", "Other"]);
  for (const tab of tabs) {
    await desk.press(`^${tab}$`, "[role=dialog] [role=tablist]");
    const over = await desk.page.evaluate(() => {
      const pre = document.querySelector("[data-connect-bot=snippet]");
      return { past: pre.scrollWidth - pre.clientWidth, text: pre.textContent };
    });
    assert.ok(over.past <= 1, `${tab}: the lines run ${over.past} px past the card: ${over.text}`);
  }
  await desk.probe("Connect a bot, made", "[role=dialog]");
});

test("the BOTS panel and Setup -> Feeds & MCP both have a Connect a bot button", { skip }, async () => {
  await desk.open();
  await startBots();
  await openPanel();
  assert.ok(await desk.exists("[data-bots-connect]"));
  await desk.press("^Connect a bot$", "[data-bots-panel]");
  await desk.page.waitFor(() => document.querySelector("[data-connect-screen=ask]") !== null, { what: "the dialog from the panel" });
  await desk.key("Escape");
  await desk.open();
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  // v1.3.1: Setup opens in Basic, and the starter client with its Connect a bot button is one of All settings
  await desk.press("^All settings$", "[data-setup]");
  await desk.press("Feeds", "[data-setup]");
  await desk.page.waitFor(() => document.querySelector("[data-quick-start-connect]") !== null, { what: "the button in Feeds & MCP" });
});
