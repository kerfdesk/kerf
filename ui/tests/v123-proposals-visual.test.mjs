// v1.2.3: agent proposals in the desk page, in headless Chrome on the simulated core, at 1366x768 and 1920x1080. A fake agent proposes
// (`window.__KERF_SANDBOX__.propose`, the MCP tool `propose_order` of the real desk) and the page shows it: the notice with everything a person
// decides on, the keys that confirm and reject the oldest, the double confirm, expiry, what PAUSE BOTS / CANCEL ALL / FLATTEN ALL do to the queue,
// the PROPOSALS tab, the settings in Setup and the header's AUTO-CONFIRM chip. The logic is in v123-proposals.test.mjs.
// Screenshots of the notice (single, stacked, double confirm armed) and of the tab go to KERF_SHOTS (kerf-shots in the temporary folder without it).
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { chooseIn } from "./select-drive.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-proposals");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : path.join(tmpdir(), "kerf-shots");
const shot = async (name) => {
  mkdirSync(SHOTS, { recursive: true });
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const HOTKEYS_ON = { "kerf.hotkeys": "on" };
const bindingsPrefs = (bindings) => ({ ...HOTKEYS_ON, "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { hotkeys: { v: 3, bindings } } }) });

/** The desk as a real one (no sandbox lockdown), the Execution hotkeys on, the proposal bus quiet. */
async function open(size, prefs = HOTKEYS_ON) {
  const [width, height] = size;
  await desk.open({ width, height, prefs });
  await desk.asRealDesk();
  await desk.run(2);
}

const KEYS = { confirm: ["o", "KeyO", 79], reject: ["i", "KeyI", 73] };
/** Ctrl+Alt+<key>, as the browser reports it (Alt 1, Ctrl 2), at once. */
const pressNow = (name) => desk.chord(KEYS[name][0], KEYS[name][1], 3, KEYS[name][2]);
/** The same, once the proposal on the screen has been there long enough to be read (`READ_MS`). */
async function press(name) {
  await new Promise((done) => setTimeout(done, 800));
  await pressNow(name);
}
const propose = (spec) => desk.page.evaluate((s) => window.__KERF_SANDBOX__.propose(s), spec);
/** Proposes in order, a tick apart, so each has a time of its own and "the oldest" is the first. */
async function proposeEach(specs) {
  const out = [];
  for (const spec of specs) {
    out.push(await propose(spec));
    await desk.run(1);
  }
  return out;
}
const requestsTo = (pattern) => desk.page.evaluate((source) => window.__KERF_SANDBOX__.requests.filter((r) => new RegExp(source).test(r.path)).map((r) => ({ method: r.method, path: r.path, body: r.body, ok: r.ok, error: r.error })), pattern.source);
const feed = async () => (await desk.state()).proposals;
/** The notice of a proposal (any, or the one with this id), once its buttons take a press (`READ_MS` after it has come to its place). */
const waitCard = (id) => desk.page.waitFor((want) => document.querySelector(`${want ? `[data-proposal-card="${want}"]` : "[data-proposal-card]"} [data-proposal-reject]:not([data-fresh])`) !== null, { args: [id ?? ""], what: "the notice of the proposal" });
const noErrors = () => assert.deepEqual(desk.page.errors, [], "no console error");

/** What lies under the stack: the zones the toasts keep off, CANCEL ALL, FLATTEN ALL, the ticket's action button, and any other control. */
const underStack = () =>
  desk.page.evaluate(() => {
    const stack = document.querySelector("[data-proposal-stack]");
    const s = stack.getBoundingClientRect();
    const hit = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left < s.right && r.right > s.left && r.top < s.bottom && r.bottom > s.top;
    };
    const outside = (el) => !stack.contains(el) && !el.closest("[data-toast-host]");
    const named = (el) => `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 30)}"`;
    return {
      stack: { left: Math.round(s.left), top: Math.round(s.top), right: Math.round(s.right), bottom: Math.round(s.bottom) },
      kill: [...document.querySelectorAll("header button")].filter((b) => /^(cancel all|flatten all)/i.test(b.textContent.trim()) && hit(b)).map(named),
      zones: [...document.querySelectorAll("[data-toast-keepout]")].filter((z) => outside(z) && hit(z)).map((z) => z.getAttribute("data-bottom-panel") ?? z.className.slice(0, 30)),
      tickets: [...document.querySelectorAll(".btn-buy, .btn-sell")].filter((b) => outside(b) && hit(b)).map(named),
      controls: [...document.querySelectorAll('button, a[href], input, select, textarea, [role="tab"], [role="button"], [role="switch"]')].filter((el) => outside(el) && hit(el) && getComputedStyle(el).visibility !== "hidden").map(named),
      inWindow: s.left >= 0 && s.top >= 0 && s.right <= innerWidth && s.bottom <= innerHeight,
    };
  });

const text = (selector) => desk.text(selector);
/** the words of a control drawn in capitals, in lower case: `Confirm Ctrl+Alt+O` is `confirm ctrl+alt+o` */
const words = async (selector) => (await desk.text(selector)).toLowerCase();

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: a proposal is a notice with the agent, PAPER, side, size, market, method, reason, estimate, countdown and two keyed buttons, lying on nothing that can be pressed`, { skip }, async () => {
    await open(size);
    assert.equal(await desk.count("[data-proposal-stack]"), 0, "nothing waits: no notice");
    await propose({ coin: "BTC", side: "buy", size_usd: 40, reason: "Funding turned negative and the book is thin on the offer: a passive buy joins the bid.", client: "cursor" });
    await waitCard();
    const card = '[data-proposal-card]';
    assert.equal(await text(`${card} [data-proposal-source]`), "mcp:cursor");
    assert.equal(await text(`${card} [data-proposal-mode]`), "Paper");
    assert.equal(await text(`${card} [data-proposal-usd]`), "$40.00");
    assert.equal(await text(`${card} [data-proposal-market]`), "BTC");
    assert.equal(await text(`${card} [data-proposal-method]`), "Smart Maker");
    assert.match(await text(`${card} [data-proposal-reason]`), /^Funding turned negative and the book is thin on the offer: a passive buy joins the bid\.$/);
    assert.match(await text(`${card} [data-proposal-estimate]`), /^Fee \$0\.0\d+ \(\d+\.\d bps\) · slippage 0\.0 bps$/);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-proposal-card] [role="progressbar"]').getAttribute("aria-valuenow")), "45");
    assert.match(await text(`${card} [data-proposal-left]`), /^45s$/);
    // the side is in the colour of the side, the size is the largest thing on the card
    const look = await desk.page.evaluate(() => {
      const side = document.querySelector("[data-proposal-card] .text-bid, [data-proposal-card] .text-ask");
      const usd = document.querySelector("[data-proposal-usd]");
      const market = document.querySelector("[data-proposal-market]");
      return { side: side?.textContent, buyClass: side?.className.includes("text-bid"), usd: parseFloat(getComputedStyle(usd).fontSize), market: parseFloat(getComputedStyle(market).fontSize) };
    });
    assert.deepEqual({ side: look.side, buyClass: look.buyClass }, { side: "Buy", buyClass: true });
    assert.ok(look.usd > look.market, `the size is large: ${look.usd}px against ${look.market}px`);
    // both buttons name their key
    assert.equal(await words("[data-proposal-confirm]"), "Confirm Ctrl+Alt+O".toLowerCase());
    assert.equal(await words("[data-proposal-reject]"), "Reject Ctrl+Alt+I".toLowerCase());
    // nothing was sent
    assert.deepEqual(await requestsTo(/^\/api\/(chase|oneclick|positions)/), []);
    assert.equal((await desk.state()).chases.length, 0);
    // on every page of the desk the notice lies on nothing that can be pressed: not CANCEL ALL, FLATTEN ALL, the order entry, the ticket's button
    for (const [tab, words] of [["Edge Radar", "EDGE RADAR"], ["Smart Maker", "SMART MAKER"]]) {
      await desk.mainTab(tab, words);
      await desk.run(2);
      await desk.page.waitFor(() => document.querySelector("[data-proposal-stack]") !== null, { what: "the notice" });
      await desk.settled();
      const under = await underStack();
      assert.deepEqual({ kill: under.kill, zones: under.zones, tickets: under.tickets, inWindow: under.inWindow }, { kill: [], zones: [], tickets: [], inWindow: true }, `${at} ${tab}: ${JSON.stringify(under)}`);
      assert.deepEqual(under.controls, [], `${at} ${tab}: no other control under the notice`);
      await desk.probe(`${at} ${tab}: the notice's layout holds`, "[data-proposal-stack]");
    }
    await shot(`toast-single-${at}`);
    noErrors();
  });

  test(`${at}: Ctrl+Alt+O confirms the oldest: the order form's own request starts a Smart Maker, the notice says so and links to the task`, { skip }, async () => {
    await open(size);
    const [first] = await proposeEach([{ coin: "BTC", side: "buy", size_usd: 40, reason: "x", client: "cursor" }]);
    await waitCard(first.id);
    await press("confirm");
    await desk.page.waitFor(() => document.querySelector('[data-proposal-result="executed"]') !== null, { what: "the outcome line" });
    await desk.run(2);
    assert.match(await text('[data-proposal-result="executed"]'), /^BTC Buy \$40\.00: Smart Maker started · chase#\d+ Show$/i);
    const after = await feed();
    assert.deepEqual([after.pending.length, after.finished[0].status, after.finished[0].decided_by], [0, "executed", "desk"]);
    const state = await desk.state();
    assert.equal(state.chases.length, 1, "the desk started one Smart Maker");
    assert.equal(after.finished[0].execution.task_id, state.chases[0].id);
    // what the page sent: the id in the route and nothing else in the body
    const sent = await requestsTo(/^\/api\/proposals\/pr-[0-9a-f]+\/confirm$/);
    assert.deepEqual(sent.map((r) => [r.method, r.path, r.body]), [["POST", `/api/proposals/${first.id}/confirm`, {}]]);
    assert.deepEqual(await requestsTo(/^\/api\/(chase\/start|oneclick|positions)/), [], "the page never sent an order of its own");
    // "Show" brings the task's card into view on the Smart Maker page
    await desk.page.click(() => document.querySelector("[data-proposal-show]"));
    await desk.page.waitFor((id) => document.querySelector(`[data-chase-card="${id}"]`) !== null, { args: [state.chases[0].id], what: "the task's card" });
    assert.match(await text("main"), /SMART MAKER/i);
    // the line leaves by itself, a few seconds after the proposal did
    await desk.run(70);
    await desk.page.waitFor(() => document.querySelector("[data-proposal-result]") === null, { what: "the outcome line to leave" });
    // the Execution Log has the story: waiting, then started
    const log = (await desk.state()).exec_log.filter((row) => row.kind === "proposal");
    assert.ok(log.some((row) => row.detail.endsWith("waiting for a person")) && log.some((row) => row.detail.endsWith("started")));
    noErrors();
  });

  test(`${at}: a key pressed as the proposal on the screen leaves does nothing to the one that takes its place; pressed again it acts on it`, { skip }, async () => {
    await open(size);
    const [first, second] = await proposeEach([
      { coin: "BTC", side: "buy", size_usd: 40, reason: "x", client: "cursor", urgency: "urgent" },
      { coin: "ETH", side: "sell", size_usd: 30, reason: "y", client: "cursor" },
    ]);
    await waitCard(first.id);
    assert.equal(await text(`[data-proposal-card="${first.id}"] [data-proposal-urgency]`), "Urgent: turns into a market order after about 15 s");
    assert.equal(await text(`[data-proposal-card="${first.id}"] [data-proposal-method]`), "Smart Maker · urgent");
    assert.match(await text(`[data-proposal-card="${first.id}"] [data-proposal-estimate]`), /^Fee \$0\.0180 \(4\.5 bps\) · slippage/, "a taker's fee");
    // it is decided elsewhere, and the key goes down as the queue moves up
    await desk.page.click((id) => [...document.querySelector(`[data-proposal-card="${id}"]`).querySelectorAll("button")].find((b) => /reject/i.test(b.textContent)), first.id);
    await desk.page.waitFor((id) => document.querySelector(`[data-proposal-card="${id}"]`) !== null, { args: [second.id], what: "the next card" });
    // neither the mouse, where the first one's Confirm was, nor the key
    await desk.page.click((id) => document.querySelector(`[data-proposal-card="${id}"] [data-proposal-confirm]`), second.id);
    await pressNow("confirm");
    await desk.run(2);
    assert.deepEqual(await requestsTo(/\/confirm$/), [], "nothing is confirmed unread");
    assert.deepEqual((await feed()).pending.map((p) => p.id), [second.id]);
    assert.match(await text("body"), /The proposal on the screen has just changed: nothing was done/);
    await press("confirm");
    await desk.page.waitFor(() => document.querySelector('[data-proposal-result="executed"]') !== null, { what: "the outcome line" });
    assert.deepEqual((await requestsTo(/\/confirm$/)).map((r) => r.path), [`/api/proposals/${second.id}/confirm`]);
    noErrors();
  });

  test(`${at}: Ctrl+Alt+I rejects the oldest and sends nothing; the Reject button does the same; the keys act on the oldest, new ones join at the bottom`, { skip }, async () => {
    await open(size);
    const ids = (await proposeEach([
      { coin: "BTC", side: "buy", size_usd: 30, reason: "first", client: "a" },
      { coin: "ETH", side: "sell", size_usd: 30, reason: "second", client: "a" },
      { coin: "HYPE", side: "buy", size_usd: 30, reason: "third", client: "a" },
      { coin: "SOL", side: "buy", size_usd: 30, reason: "fourth", client: "a" },
      { coin: "XRP", side: "buy", size_usd: 30, reason: "fifth", client: "a" },
    ])).map((p) => p.id);
    await waitCard(ids[0]);
    // the oldest is the full card, the next two a line each, the rest counted; the order is oldest first
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-proposal-card]").dataset.proposalCard), ids[0]);
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-proposal-line]")].map((el) => el.dataset.proposalLine)), [ids[1], ids[2]]);
    assert.equal(await words("[data-proposal-more-waiting]"), "2 more waiting".toLowerCase());
    assert.match(await text("[data-proposal-next-chip]"), /^Next of 5$/i);
    await desk.dismissToasts();
    await shot(`toast-stacked-${at}`);
    // a new proposal joins at the bottom: the full card is the same one
    await propose({ coin: "DOGE", side: "sell", size_usd: 30, client: "a" });
    await desk.run(2);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-proposal-card]").dataset.proposalCard), ids[0]);
    assert.equal(await words("[data-proposal-more-waiting]"), "3 more waiting".toLowerCase());
    // Ctrl+Alt+I rejects the oldest, and the next one is the full card now
    await press("reject");
    await desk.page.waitFor((next) => document.querySelector("[data-proposal-card]")?.dataset.proposalCard === next, { args: [ids[1]], what: "the next proposal to take the full card" });
    const rejected = (await feed()).finished[0];
    assert.deepEqual([rejected.id, rejected.status, rejected.decided_by, rejected.status_reason], [ids[0], "rejected", "desk", "rejected at the desk"]);
    assert.match(await text('[data-proposal-result="rejected"]'), /^BTC Buy \$30\.00: Rejected$/);
    // the button: the same request
    await waitCard(ids[1]);
    await desk.press("^Reject", "[data-proposal-card]");
    await desk.page.waitFor((next) => document.querySelector("[data-proposal-card]")?.dataset.proposalCard === next, { args: [ids[2]], what: "the third proposal" });
    const rejects = await requestsTo(/^\/api\/proposals\/pr-[0-9a-f]+\/reject$/);
    assert.deepEqual(rejects.map((r) => [r.path, r.body]), [[`/api/proposals/${ids[0]}/reject`, {}], [`/api/proposals/${ids[1]}/reject`, {}]]);
    // nothing was ever started
    assert.deepEqual(await requestsTo(/^\/api\/(chase|oneclick|positions|order)/), []);
    assert.equal((await desk.state()).chases.length, 0);
    noErrors();
  });

  test(`${at}: a proposal that is not decided expires: the notice leaves with a line saying why, and nothing is sent`, { skip }, async () => {
    await open(size);
    const p = await propose({ coin: "BTC", side: "buy", size_usd: 30, ttl_seconds: 5, client: "cursor" });
    await waitCard(p.id);
    assert.match(await text("[data-proposal-left]"), /^5s$/);
    await desk.run(44);
    await desk.page.waitFor(() => document.querySelector("[data-proposal-card]") === null && document.querySelector('[data-proposal-result="expired"]') !== null, { what: "the notice to leave as expired" });
    assert.match(await text('[data-proposal-result="expired"]'), /^BTC Buy \$30\.00: Expired: not decided within 5 s$/);
    assert.equal((await feed()).finished[0].status, "expired");
    assert.deepEqual(await requestsTo(/\/confirm$|^\/api\/(chase|oneclick)/), []);
    // the key finds nothing to confirm, and says so
    await press("confirm");
    await desk.page.waitFor(() => /no agent proposal is waiting/.test(document.body.innerText), { what: "the toast that says nothing waits" });
    noErrors();
  });

  test(`${at}: a size above the double-confirm limit needs the key twice within 3 s: the first press arms the button, the second sends with double; the mouse path asks the same`, { skip }, async () => {
    await open(size);
    const p = await propose({ coin: "BTC", side: "buy", size_usd: 80, reason: "a larger order", client: "cursor" });
    await waitCard(p.id);
    assert.equal((await feed()).pending[0].needs_double_confirm, true);
    await press("confirm");
    await desk.page.waitFor(() => document.querySelector("[data-proposal-confirm]")?.dataset.armed === "1", { what: "the armed button" });
    assert.equal(await words("[data-proposal-confirm]"), "Press again to confirm $80.00".toLowerCase());
    assert.deepEqual(await requestsTo(/\/confirm$/), [], "the first press sends nothing");
    await shot(`toast-double-armed-${at}`);
    await desk.probe(`${at}: the armed card holds its layout`, "[data-proposal-stack]");
    await press("confirm");
    await desk.page.waitFor(() => document.querySelector('[data-proposal-result="executed"]') !== null, { what: "the confirm" });
    const sent = await requestsTo(/\/confirm$/);
    assert.deepEqual(sent.map((r) => r.body), [{ double: true }], "the second press sends `double` and nothing else");
    assert.equal((await feed()).finished[0].status, "executed");
    // the mouse asks twice too; and the arming lapses after 3 s (the button says Confirm again)
    const q = await propose({ coin: "ETH", side: "sell", size_usd: 90, client: "cursor" });
    await waitCard(q.id);
    await desk.press("^Confirm", "[data-proposal-card]");
    await desk.page.waitFor(() => document.querySelector("[data-proposal-confirm]")?.dataset.armed === "1", { what: "the armed button" });
    assert.equal((await requestsTo(/\/confirm$/)).length, 1, "one click sends nothing");
    await desk.page.waitFor(() => document.querySelector("[data-proposal-confirm]")?.dataset.armed === "0", { what: "the arming to lapse", timeout: 8000 });
    assert.equal(await words("[data-proposal-confirm]"), "Confirm Ctrl+Alt+O".toLowerCase());
    await desk.press("^Confirm", "[data-proposal-card]");
    // a double click is not two decisions; the second press counts half a second after the first
    await desk.press("^Press again", "[data-proposal-card]");
    await new Promise((done) => setTimeout(done, 150));
    assert.equal((await requestsTo(/\/confirm$/)).length, 1, "a double click sends nothing");
    await new Promise((done) => setTimeout(done, 450));
    await desk.press("^Press again", "[data-proposal-card]");
    await desk.page.waitFor((id) => (window.__KERF_SANDBOX__.desk().state().proposals.finished[0].id === id), { args: [q.id], what: "the second proposal to be decided" });
    assert.deepEqual((await requestsTo(/\/confirm$/)).map((r) => r.body), [{ double: true }, { double: true }]);
    noErrors();
  });

  test(`${at}: typing in a field never confirms; the Execution hotkeys switch holds the Confirm key and says so, and Reject is not held`, { skip }, async () => {
    await open(size);
    const p = await propose({ coin: "BTC", side: "buy", size_usd: 30, client: "cursor" });
    await waitCard(p.id);
    await desk.mainTab("Smart Maker", "SMART MAKER");
    // the focus is in a text field of the order form: the chord goes to it and is no hotkey
    await desk.page.waitFor(() => [...document.querySelectorAll("main input")].some((input) => input.offsetParent !== null && !input.disabled && !input.readOnly), { what: "a field of the order form" });
    const field = await desk.page.evaluate(() => {
      const el = [...document.querySelectorAll("main input")].find((input) => input.offsetParent !== null && !input.disabled && !input.readOnly && ["text", "number", ""].includes(input.type));
      el?.focus();
      return el ? document.activeElement === el : false;
    });
    assert.equal(field, true, "a field has the focus");
    await press("confirm");
    await press("reject");
    await desk.run(2);
    assert.equal((await feed()).pending.length, 1, "typing in a field confirms and rejects nothing");
    assert.deepEqual(await requestsTo(/\/(confirm|reject)$/), []);
    await desk.page.evaluate(() => document.activeElement?.blur());
    // the switch off: the Confirm key is silent and the card says why; the Reject key still works
    await desk.page.evaluate(() => localStorage.setItem("kerf.hotkeys", "off"));
    await desk.page.evaluate(() => window.dispatchEvent(new StorageEvent("storage", { key: "kerf.hotkeys", newValue: "off" })));
    await desk.page.waitFor(() => document.querySelector("[data-proposal-keys-off]") !== null, { what: "the note that the key is off" });
    assert.match(await text("[data-proposal-keys-off]"), /Confirm by key is off\. Turn on Execution hotkeys in Setup\./);
    assert.equal(await words("[data-proposal-confirm]"), "Confirm".toLowerCase(), "no key is shown on a button whose key is silent");
    await press("confirm");
    await desk.run(2);
    assert.equal((await feed()).pending.length, 1, "the confirm key is silent with the switch off");
    await shot(`toast-keys-off-${at}`);
    await press("reject");
    await desk.page.waitFor(() => document.querySelector("[data-proposal-card]") === null, { what: "the reject" });
    assert.equal((await feed()).finished[0].status, "rejected");
    noErrors();
  });

  test(`${at}: PAUSE BOTS, CANCEL ALL and FLATTEN ALL clear the stack, each with its reason; no proposal is taken while PAUSE BOTS is on`, { skip }, async () => {
    await open(size);
    for (const [route, why] of [["/api/bots/pause", "PAUSE BOTS"], ["/api/cancel-all", "CANCEL ALL"], ["/api/flatten-all", "FLATTEN ALL"]]) {
      if (route !== "/api/bots/pause") await desk.post("/api/bots/resume", {});
      await proposeEach([
        { coin: "BTC", side: "buy", size_usd: 30, client: "a" },
        { coin: "ETH", side: "buy", size_usd: 30, client: "a" },
      ]);
      await desk.page.waitFor(() => document.querySelectorAll("[data-proposal-card], [data-proposal-line]").length === 2, { what: "two notices" });
      await desk.post(route, {});
      await desk.run(2);
      await desk.page.waitFor(() => document.querySelector("[data-proposal-card]") === null && document.querySelectorAll("[data-proposal-result]").length >= 1, { what: `the stack to clear on ${route}` });
      const lines = await desk.page.evaluate(() => [...document.querySelectorAll("[data-proposal-result]")].map((el) => el.textContent.replace(/\s+/g, " ").trim()));
      assert.ok(lines.length >= 1 && lines.every((line) => line.includes(`Cancelled: by ${why}`)), `${why}: ${JSON.stringify(lines)}`);
      const finished = (await feed()).finished.slice(0, 2);
      assert.deepEqual(finished.map((p) => [p.status, p.status_reason, p.decided_by]), [["cancelled", `cancelled by ${why}`, null], ["cancelled", `cancelled by ${why}`, null]]);
      // let the lines leave before the next round
      await desk.run(70);
      await desk.page.waitFor(() => document.querySelector("[data-proposal-result]") === null, { what: "the lines to leave" });
    }
    // PAUSE BOTS on: the agent is refused with the code, and a notice that is on screen cannot be confirmed
    await desk.post("/api/bots/pause", {});
    await desk.run(1);
    await assert.rejects(() => propose({ coin: "BTC", side: "buy", size_usd: 30, client: "a" }), /bots_paused: PAUSE BOTS is on/);
    assert.deepEqual(await requestsTo(/\/confirm$|^\/api\/(chase\/start|oneclick)/), []);
    noErrors();
  });

  test(`${at}: Confirm is disabled, with the reason, while the desk would refuse it: PAUSE BOTS, stale data, a window without control, expired, a limit order while 1-click is locked`, { skip }, async () => {
    await open(size);
    const p = await propose({ coin: "BTC", side: "buy", size_usd: 30, client: "cursor" });
    await waitCard(p.id);
    const state = () => desk.page.evaluate(() => ({ disabled: document.querySelector("[data-proposal-confirm]").disabled, block: document.querySelector("[data-proposal-block]")?.textContent.trim() ?? null, title: document.querySelector("[data-proposal-confirm]").title }));
    assert.deepEqual((await state()).disabled, false);
    const bend = (change) => desk.page.evaluate((source) => { window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" && message.proposals ? { ...message, proposals: new Function("p", `${source}; return p;`)(JSON.parse(JSON.stringify(message.proposals))) } : message); }, change);
    // PAUSE BOTS is on in the push (the queue is still there: a pause that was switched on a moment ago)
    await bend("p.bots_paused = true");
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-proposal-confirm]").disabled, { what: "Confirm disabled by PAUSE BOTS" });
    assert.equal((await state()).block, "PAUSE BOTS is on: resume the bots first");
    // a key press says it in a toast and sends nothing
    await press("confirm");
    await desk.page.waitFor(() => /Proposal not confirmed: PAUSE BOTS is on/.test(document.body.innerText), { what: "the toast of the blocked key" });
    // expired: the time on the proposal is past
    await bend("p.pending.forEach((q) => { q.expires_ms = q.created_ms - 1; })");
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-proposal-block]")?.textContent.trim() === "Expired", { what: "Confirm disabled as expired" });
    // stale market data
    await bend("");
    await desk.post("/api/drill/reconnect", {});
    await desk.run(2);
    await desk.page.waitFor(() => /stale/.test(document.querySelector("[data-proposal-block]")?.textContent ?? ""), { what: "Confirm disabled by stale data" });
    assert.equal((await state()).block, "Market data for BTC is stale");
    assert.equal((await state()).disabled, true);
    await desk.run(40);
    await desk.page.waitFor(() => !document.querySelector("[data-proposal-block]"), { what: "the data to come back" });
    // another window holds the control: Reject still works (the core allows it), Confirm does not
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().send({ t: "ui_sessions", count: 2, controller: 999 }));
    await desk.page.waitFor(() => /View-only window: take control to confirm/.test(document.querySelector("[data-proposal-block]")?.textContent ?? ""), { what: "Confirm disabled in a view-only window" });
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-proposal-reject]").disabled), false, "Reject is open to a view-only window");
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().send({ t: "ui_sessions", count: 1, controller: 999 }));
    await desk.page.waitFor(() => !document.querySelector("[data-proposal-block]"), { what: "the block to lift" });
    await desk.press("^Reject", "[data-proposal-card]");
    await desk.page.waitFor(() => document.querySelector("[data-proposal-card]") === null, { what: "the reject" });
    // a limit order goes through 1-click: locked, the desk would refuse it, so the card says so before the press and offers no confirm
    const limit = await propose({ coin: "HYPE", side: "buy", size_usd: 30, method: "limit", limit_price: Number(((await desk.state()).selected.ctx.mid * 0.999).toFixed(3)), client: "cursor" });
    await waitCard(limit.id);
    assert.match(await text("[data-proposal-warning]"), /^1-click trading is locked: a confirm would be refused/);
    await desk.page.waitFor(() => /1-click trading is locked: a limit order needs it unlocked/.test(document.querySelector("[data-proposal-block]")?.textContent ?? ""), { what: "Confirm disabled by the 1-click lock" });
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-proposal-confirm]").disabled), true);
    assert.match(await text("[data-proposal-method]"), /^Limit at /);
    assert.deepEqual(await requestsTo(/\/confirm$/), []);
    // unlocked: the same proposal can be confirmed, and it ends as the 1-click order of the desk
    await desk.post("/api/oneclick/arm", { on: true });
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-proposal-confirm]").disabled === false, { what: "Confirm to open once 1-click is unlocked" });
    await desk.press("^Confirm", "[data-proposal-card]");
    await desk.page.waitFor(() => document.querySelector('[data-proposal-result="executed"]') !== null, { what: "the limit order" });
    assert.match(await text('[data-proposal-result="executed"]'), /Limit order placed/);
    noErrors();
  });

  test(`${at}: a refusal of the confirm is told in words and the queue is read again: expired, already decided, a window without control, a guard of the desk`, { skip }, async () => {
    await open(size);
    const refuse = (status, error, code) =>
      desk.page.evaluate(
        (s, e, c) => {
          const box = window.__KERF_SANDBOX__;
          box.__real ??= box.transport.fetch.bind(box.transport);
          box.transport.fetch = (path, init) => (/\/confirm$/.test(path) ? Promise.resolve({ status: s, json: () => Promise.resolve({ ok: false, error: e, code: c }) }) : box.__real(path, init));
        },
        status,
        error,
        code,
      );
    const p = await propose({ coin: "BTC", side: "buy", size_usd: 30, client: "cursor" });
    await waitCard(p.id);
    await refuse(410, "expired: this proposal ran out of time (45 s): nothing was sent", "expired");
    await desk.press("^Confirm", "[data-proposal-card]");
    await desk.page.waitFor(() => /It expired before it was confirmed\. Nothing was sent\./.test(document.querySelector("[data-proposal-note]")?.textContent ?? ""), { what: "the words of the refusal" });
    // the queue was read again after the refusal
    assert.ok((await requestsTo(/^\/api\/proposals(\?|$)/)).length >= 1, "GET /api/proposals after the refusal");
    // one press is one order: a click in the same place counts again half a second later
    await new Promise((done) => setTimeout(done, 550));
    await refuse(409, "view_only: another window holds the control", "view_only");
    await desk.press("^Confirm", "[data-proposal-card]");
    await desk.page.waitFor(() => /Another window holds the control\. Take control there, then confirm\./.test(document.querySelector("[data-proposal-note]")?.textContent ?? ""), { what: "the take-control words" });
    // a guard of the desk: its own words follow the code
    await new Promise((done) => setTimeout(done, 550));
    await refuse(409, "refused: Order must have minimum value of $10.", "refused");
    await desk.press("^Confirm", "[data-proposal-card]");
    await desk.page.waitFor(() => /^Not started: Order must have minimum value of \$10\.$/.test(document.querySelector("[data-proposal-note]")?.textContent.trim() ?? ""), { what: "the guard's words" });
    noErrors();
  });

  test(`${at}: the agent's words are text and nothing else: markup, a link, control and direction characters`, { skip }, async () => {
    await open(size);
    const bad = `Buy now <img src=x onerror="window.__pwned=1"> <a href="https://evil.example/x">click here</a> javascript:alert(1)${String.fromCodePoint(0x202e)}YUB${String.fromCodePoint(0x202c)}${String.fromCodePoint(0)}${String.fromCodePoint(0x200b)}`;
    const p = await propose({ coin: "BTC", side: "buy", size_usd: 30, reason: bad, client: `<b>KERF</b>${String.fromCodePoint(0x202e)}gnirts` });
    await waitCard(p.id);
    const seen = await desk.page.evaluate(() => {
      const stack = document.querySelector("[data-proposal-stack]");
      const reason = stack.querySelector("[data-proposal-reason]");
      return { img: stack.querySelectorAll("img").length, anchors: stack.querySelectorAll("a").length, bold: stack.querySelectorAll("b").length, pwned: window.__pwned === 1, reason: reason.textContent, source: stack.querySelector("[data-proposal-source]").textContent, hasOverride: /[\u202a-\u202e\u2066-\u2069\u200b]/.test(stack.textContent) };
    });
    assert.deepEqual({ img: seen.img, anchors: seen.anchors, bold: seen.bold, pwned: seen.pwned, hasOverride: seen.hasOverride }, { img: 0, anchors: 0, bold: 0, pwned: false, hasOverride: false });
    assert.match(seen.reason, /^Buy now <img src=x onerror="window\.__pwned=1"> <a href="https:\/\/evil\.example\/x">click here<\/a> javascript:alert\(1\)YUB/);
    assert.equal(seen.source, "mcp:<b>KERF</b>gnirts");
    // a long reason is clipped with "More", the whole text one click away
    const long = await propose({ coin: "ETH", side: "buy", size_usd: 30, reason: "A reason that goes on and on. ".repeat(12), client: "long" });
    await desk.press("^Reject", "[data-proposal-card]");
    await waitCard(long.id);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-proposal-reason]").dataset.open), "0");
    const clipped = await desk.page.evaluate(() => document.querySelector("[data-proposal-reason]").textContent.length);
    await desk.press("^More", "[data-proposal-card]");
    const opened = await desk.page.evaluate(() => document.querySelector("[data-proposal-reason]").textContent.length);
    assert.ok(opened > clipped, `More shows the rest: ${clipped} then ${opened}`);
    await desk.probe(`${at}: a long reason holds the layout`, "[data-proposal-stack]");
    noErrors();
  });

  test(`${at}: an ordinary toast keeps off the notice`, { skip }, async () => {
    await open(size);
    const p = await propose({ coin: "BTC", side: "buy", size_usd: 30, client: "cursor" });
    await waitCard(p.id);
    // a blocked key raises an ordinary toast
    await desk.chord("b", "KeyB", 3, 66);
    await desk.page.waitFor(() => document.querySelector("[data-toast-card], [data-toast-ticker]") !== null, { what: "an ordinary toast" });
    await desk.settled();
    const overlap = await desk.page.evaluate(() => {
      const s = document.querySelector("[data-proposal-stack]").getBoundingClientRect();
      const boxes = [...document.querySelectorAll("[data-toast-card], [data-toast-ticker]")].map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0);
      return boxes.filter((r) => r.left < s.right && r.right > s.left && r.top < s.bottom && r.bottom > s.top).length;
    });
    assert.equal(overlap, 0, "the toast lane stands where the notice does not");
    noErrors();
  });

  test(`${at}: the PROPOSALS tab: an empty state that says what a proposal is and where to connect an agent, then the waiting ones with the same actions and the history with filters`, { skip }, async () => {
    await open(size);
    await desk.bottomTab("^Proposals");
    await desk.page.waitFor(() => document.querySelector("[data-proposals-tab]") !== null, { what: "the tab" });
    assert.equal(await text('[data-bottom-panel] [data-tab="proposals"] [data-tab-count]'), "0");
    assert.equal(await text("[data-empty-state=proposals-empty] .empty-title"), "No agent or strategy has proposed an order yet");
    assert.match(await text("[data-empty-state=proposals-empty] .empty-hint"), /A proposal is an order an AI agent or a strategy asks for\. Nothing is sent until you confirm it here or in the notice\. Connect an agent over MCP in Setup, Feeds & MCP: switch MCP on and Read-only off\. Or run a strategy in Propose mode: Scripts, Run as strategy\./);
    await desk.probe(`${at}: the empty tab holds its layout`, "[data-bottom-panel]");
    await shot(`tab-empty-${at}`);
    // the button points to Setup -> MCP
    await desk.press("^Open Setup, MCP", "[data-proposals-tab]");
    await desk.page.waitFor(() => document.querySelector('[data-overlay] .modal [data-mcp-panel]') !== null, { what: "Setup on the MCP panel" });
    await desk.key("Escape");
    await desk.page.waitFor(() => document.querySelector("[data-overlay] .modal") === null, { what: "Setup to close" });
    // history: two decided, two waiting
    const [a, b, c, d] = await proposeEach([
      { coin: "BTC", side: "buy", size_usd: 30, reason: "to be started", client: "cursor" },
      { coin: "ETH", side: "sell", size_usd: 40, reason: "to be rejected", client: "other-agent" },
      { coin: "HYPE", side: "buy", size_usd: 45, reason: "one that waits", client: "cursor", ttl_seconds: 300 },
      { coin: "SOL", side: "buy", size_usd: 25, reason: "and another", client: "other-agent", ttl_seconds: 300 },
    ]);
    await desk.dismissToasts();
    await desk.post(`/api/proposals/${a.id}/confirm`, {});
    await desk.post(`/api/proposals/${b.id}/reject`, {});
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelectorAll("[data-proposal-row]").length === 2 && document.querySelectorAll("[data-proposal-history]").length === 2, { what: "two waiting rows and two in the history" });
    assert.equal(await text('[data-bottom-panel] [data-tab="proposals"] [data-tab-count]'), "2");
    assert.equal(await text("[data-proposals-waiting]"), "2 of 10");
    // the waiting rows have the notice's actions, the first is the one the keys act on
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("[data-proposal-row]")].map((r) => [r.dataset.proposalRow, r.dataset.proposalNext ?? null])), [[c.id, "1"], [d.id, null]]);
    assert.equal(await desk.count("[data-proposal-row] [data-proposal-confirm]"), 2);
    assert.equal(await desk.count("[data-proposal-row] [data-proposal-reject]"), 2);
    // the history: time, agent, market, side, size, method, outcome, how long it took, what it became
    const rows = await desk.page.evaluate(() => [...document.querySelectorAll("[data-proposal-history]")].map((r) => [...r.children].map((td) => td.textContent.replace(/\s+/g, " ").trim())));
    assert.equal(rows.length, 2);
    const started = rows.find((r) => r[2] === "BTC");
    assert.match(started[0], /^\d\d:\d\d:\d\d$/);
    assert.deepEqual(started.slice(1, 7), ["mcp:cursor", "BTC", "Buy", "$30.00", "Smart Maker", "started"]);
    assert.match(started[7], /^\d\.\d s$/);
    assert.match(started[8], /^chase#\d+$/);
    const rejected = rows.find((r) => r[2] === "ETH");
    assert.deepEqual([rejected[1], rejected[3], rejected[6], rejected[8]], ["mcp:other-agent", "Sell", "rejected", "rejected at the desk"]);
    // the filters: by agent and by outcome
    const choose = (which, value) => chooseIn(desk.page, `[data-select][data-proposals-filter="${which}"]`, value);
    const shown = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-proposal-history]")].map((r) => r.dataset.status));
    await choose("source", "mcp:other-agent");
    await desk.frame();
    assert.deepEqual(await shown(), ["rejected"]);
    await choose("source", "all");
    await choose("status", "executed");
    await desk.frame();
    assert.deepEqual(await shown(), ["executed"]);
    await choose("status", "expired");
    await desk.frame();
    assert.equal(await desk.count("[data-proposal-history]"), 0);
    assert.equal(await text("[data-empty-state=proposals-no-match] .empty-title"), "No proposal matches this filter");
    await choose("status", "all");
    await desk.frame();
    // Confirm in the tab sends the same request as the notice
    await desk.press("^Confirm", "[data-proposal-row]");
    await desk.page.waitFor((id) => window.__KERF_SANDBOX__.desk().state().proposals.finished[0].id === id, { args: [c.id], what: "the proposal confirmed from the tab" });
    const sent = await requestsTo(/\/confirm$/);
    assert.deepEqual(sent.at(-1).path, `/api/proposals/${c.id}/confirm`);
    assert.deepEqual(sent.at(-1).body, {}, "an ordinary size is sent without double");
    await desk.probe(`${at}: the tab holds its layout`, "[data-bottom-panel]");
    await shot(`tab-history-${at}`);
    noErrors();
  });

  test(`${at}: the keys can be re-bound like any other: the buttons show the new keys, the old keys do nothing`, { skip }, async () => {
    await open(size, bindingsPrefs({ proposal_confirm: "Ctrl+Shift+K", proposal_reject: "Ctrl+Shift+J" }));
    const p = await propose({ coin: "BTC", side: "buy", size_usd: 30, client: "cursor" });
    await waitCard(p.id);
    assert.equal(await words("[data-proposal-confirm]"), "Confirm Ctrl+Shift+K".toLowerCase());
    assert.equal(await words("[data-proposal-reject]"), "Reject Ctrl+Shift+J".toLowerCase());
    // the old keys do nothing
    await press("confirm");
    await press("reject");
    await desk.run(2);
    assert.equal((await feed()).pending.length, 1);
    // the new Reject key rejects, the new Confirm key confirms
    await desk.chord("j", "KeyJ", 2 | 8, 74);
    await desk.page.waitFor(() => document.querySelector("[data-proposal-card]") === null, { what: "the new reject key" });
    assert.equal((await feed()).finished[0].status, "rejected");
    const q = await propose({ coin: "ETH", side: "buy", size_usd: 30, client: "cursor" });
    await waitCard(q.id);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-proposal-urgency]")), null, "no urgency, no words on it");
    await new Promise((done) => setTimeout(done, 700));
    await desk.chord("k", "KeyK", 2 | 8, 75);
    await desk.page.waitFor(() => document.querySelector('[data-proposal-result="executed"]') !== null, { what: "the new confirm key" });
    // both are rows of the hotkey editor with their defaults named
    await desk.press("^Setup$", "header");
    await desk.page.waitFor(() => Boolean(document.querySelector("[data-overlay] .modal")), { what: "Setup" });
    await desk.press("^Hotkeys", "[data-overlay] .modal");
    await desk.page.waitFor(() => document.querySelector('[data-hotkey-row="proposal_confirm"]') !== null, { what: "the rows of the editor" });
    assert.deepEqual(await desk.page.evaluate(() => ["proposal_confirm", "proposal_reject"].map((id) => [document.querySelector(`[data-hotkey-row="${id}"]`).dataset.hotkeyKey, /agent proposal/i.test(document.querySelector(`[data-hotkey-row="${id}"]`).textContent)])), [["Ctrl+Shift+K", true], ["Ctrl+Shift+J", true]]);
    noErrors();
  });
}

// ---- Setup: the limits, Auto-confirm in PAPER, LIVE, and the header's chip

const openSetupOnMcp = async () => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-overlay] .modal")), { what: "Setup" });
  await desk.press("^Feeds & MCP", "[data-overlay] .modal");
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="agent-proposals"]') !== null, { what: "the Agent proposals block" });
  await desk.run(2);
};
const closeSetup = async () => {
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-overlay] .modal") === null, { what: "Setup to close" });
};

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: Setup: the limits are sent one at a time and checked before they are, the core's refusal is shown, and Read-only MCP says proposals are off and why`, { skip }, async () => {
    await open(size);
    // the desk's MCP is read-only (the default): the page says proposals are off, and why
    await desk.page.evaluate(() => { window.__KERF_SANDBOX__.mangleAnswer = (route, data) => (route === "/api/mcp" ? { ...data, enabled: true, read_only: true } : undefined); });
    await openSetupOnMcp();
    await desk.page.waitFor(() => document.querySelector("[data-proposals-off]") !== null, { what: "the note that proposals are off" });
    assert.match(await text("[data-proposals-off]"), /^Proposals are off\. Read-only is on: an agent can read the desk but cannot propose\. Switch Read-only off above to let it propose\.$/);
    // read-only off: the note goes, and the block says an agent can propose
    await desk.page.evaluate(() => { window.__KERF_SANDBOX__.mangleAnswer = (route, data) => (route === "/api/mcp" ? { ...data, enabled: true, read_only: false } : undefined); });
    await desk.page.waitFor(() => document.querySelector("[data-proposals-off]") === null, { what: "the note to go", timeout: 8000 });
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-control="agent-proposals"] [data-state]').textContent.trim()), "Can propose");
    // the five limits show what the desk holds
    const values = () => desk.page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-proposal-limit-input]")].map((el) => [el.dataset.proposalLimitInput, el.value])));
    assert.deepEqual(await values(), { max_usd_per_proposal: "100", max_usd_per_hour: "500", max_pending: "10", double_confirm_usd: "50", ttl_default_s: "45" });
    // a good value is sent alone, as a number, and the desk's answer is the new starting point
    await desk.clearRequests();
    await desk.typeInto('[data-proposal-limit-input="max_usd_per_proposal"]', "80");
    await desk.key("Enter");
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().proposals.settings.max_usd_per_proposal === 80, { what: "the limit saved" });
    assert.deepEqual((await requestsTo(/^\/api\/proposals\/settings$/)).map((r) => r.body), [{ max_usd_per_proposal: 80 }]);
    assert.equal((await values()).double_confirm_usd, "40", "half the limit while none is set");
    assert.match(await text('[data-proposal-limit="double_confirm_usd"]'), /Half the limit per proposal\./);
    // a bad value is said next to its field and is not sent
    await desk.clearRequests();
    await desk.typeInto('[data-proposal-limit-input="max_pending"]', "51");
    await desk.key("Enter");
    assert.equal(await text('[data-proposal-limit="max_pending"] [data-proposal-limit-error]'), "From 1 to 50.");
    assert.deepEqual(await requestsTo(/^\/api\/proposals\/settings$/), []);
    await desk.typeInto('[data-proposal-limit-input="max_usd_per_hour"]', "50");
    await desk.key("Enter");
    assert.equal(await text('[data-proposal-limit="max_usd_per_hour"] [data-proposal-limit-error]'), "Not below the limit per proposal.");
    // the core's own refusal (the page's check passed: the core is asked, and decides) is shown in its words
    await desk.page.evaluate(() => { const box = window.__KERF_SANDBOX__; box.__real ??= box.transport.fetch.bind(box.transport); box.transport.fetch = (path, init) => (path === "/api/proposals/settings" ? Promise.resolve({ status: 400, json: () => Promise.resolve({ ok: false, error: "the limit per hour cannot be smaller than the limit per proposal", code: "error" }) }) : box.__real(path, init)); });
    await desk.typeInto('[data-proposal-limit-input="max_usd_per_hour"]', "300");
    await desk.key("Enter");
    await desk.page.waitFor(() => /cannot be smaller than the limit per proposal/.test(document.querySelector('[data-proposal-limit="max_usd_per_hour"] [data-proposal-limit-error]')?.textContent ?? ""), { what: "the core's words" });
    await desk.page.evaluate(() => { window.__KERF_SANDBOX__.transport.fetch = window.__KERF_SANDBOX__.__real; });
    // the double-confirm limit of its own, then back to the default
    await desk.typeInto('[data-proposal-limit-input="double_confirm_usd"]', "30");
    await desk.key("Enter");
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().proposals.settings.double_confirm_is_default === false, { what: "an own limit" });
    await desk.press("^Use the default", '[data-proposal-limit="double_confirm_usd"]');
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().proposals.settings.double_confirm_is_default === true, { what: "the default again" });
    // the time a proposal waits when the agent names none: a new proposal takes it
    await desk.typeInto('[data-proposal-limit-input="ttl_default_s"]', "90");
    await desk.key("Enter");
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().proposals.ttl.default_s === 90, { what: "the default time saved" });
    await desk.probe(`${at}: the block holds its layout`, "[data-overlay] .modal");
    await shot(`setup-proposals-${at}`);
    await closeSetup();
    const p = await propose({ coin: "BTC", side: "buy", size_usd: 30, client: "cursor" });
    assert.equal(p.ttl_s, 90);
    noErrors();
  });

  test(`${at}: Setup: a limit is saved once per change, also when the core answers late (the field is switched off while the save is on its way and the blur that causes saves nothing)`, { skip }, async () => {
    await open(size);
    await openSetupOnMcp();
    // a real core answers over HTTP, not in the same task: the answer is held back until the test lets it go, so the blur of the switched-off field
    // comes before it (held by the test and not by a timer: a page that is slow under load cannot miss the state in between)
    await desk.page.evaluate(() => { const box = window.__KERF_SANDBOX__; box.__real ??= box.transport.fetch.bind(box.transport); const gate = new Promise((go) => { box.__letGo = go; }); box.transport.fetch = (path, init) => (path === "/api/proposals/settings" ? gate.then(() => box.__real(path, init)) : box.__real(path, init)); });
    const idle = () => desk.page.waitFor(() => document.querySelector('[data-proposal-limit-input="max_usd_per_proposal"]')?.disabled === false, { what: "the field to be free again" });
    await desk.clearRequests();
    await desk.typeInto('[data-proposal-limit-input="max_usd_per_proposal"]', "80");
    await desk.key("Enter");
    await desk.page.waitFor(() => document.querySelector('[data-proposal-limit-input="max_usd_per_proposal"]')?.disabled === true, { what: "the field switched off for its save" });
    // switched off, the field has lost the focus: the blur has happened, and it sent nothing
    assert.equal(await desk.page.evaluate(() => document.activeElement?.matches('[data-proposal-limit-input="max_usd_per_proposal"]') ?? false), false, "the field switched off is not the focused one");
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.__letGo());
    await idle();
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().proposals.settings.max_usd_per_proposal === 80, { what: "the limit saved" });
    assert.deepEqual((await requestsTo(/^\/api\/proposals\/settings$/)).map((r) => r.body), [{ max_usd_per_proposal: 80 }], "Enter and the blur after it are one save");
    // leaving the field with a changed text saves it once as well
    await desk.clearRequests();
    await desk.typeInto('[data-proposal-limit-input="max_pending"]', "7");
    await desk.page.evaluate(() => document.querySelector('[data-proposal-limit-input="max_pending"]').blur());
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().proposals.settings.max_pending === 7, { what: "the limit saved on leaving" });
    await desk.page.waitFor(() => document.querySelector('[data-proposal-limit-input="max_pending"]')?.disabled === false, { what: "the field to be free again" });
    assert.deepEqual((await requestsTo(/^\/api\/proposals\/settings$/)).map((r) => r.body), [{ max_pending: 7 }]);
    noErrors();
  });

  test(`${at}: Auto-confirm in PAPER: a switch with a permanent AUTO-CONFIRM - PAPER chip in the header; in LIVE the switch is visibly disabled with the words 'Never in LIVE' and the chip is gone`, { skip }, async () => {
    await open(size);
    assert.equal(await desk.count("[data-auto-confirm-chip]"), 0, "off by default: no chip");
    await openSetupOnMcp();
    const sw = () => desk.page.evaluate(() => { const el = document.querySelector('[data-proposal-auto] [role="switch"]'); return { checked: el.getAttribute("aria-checked"), disabled: el.getAttribute("aria-disabled"), locked: document.querySelector("[data-proposal-auto]").dataset.locked, never: document.querySelector("[data-proposal-never-live]")?.textContent.trim() ?? null, note: document.querySelector("[data-proposal-auto-note]").textContent.trim() }; });
    assert.deepEqual(await sw(), { checked: "false", disabled: null, locked: "0", never: null, note: "Off: every proposal waits for you." });
    await desk.press("Auto-confirm in Paper", '[data-proposal-auto]');
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().proposals.settings.auto_confirm_paper === true, { what: "the switch saved" });
    assert.deepEqual((await requestsTo(/^\/api\/proposals\/settings$/)).at(-1).body, { auto_confirm_paper: true });
    assert.match((await sw()).note, /^On: in Paper an agent's proposal is confirmed at once/);
    await closeSetup();
    // the chip: permanent, in the header, beside the mode
    await desk.page.waitFor(() => document.querySelector("header [data-auto-confirm-chip]") !== null, { what: "the chip" });
    assert.match(await text("header [data-auto-confirm-chip]"), /^Auto-confirm - Paper$/);
    const chip = await desk.page.evaluate(() => { const r = document.querySelector("[data-auto-confirm-chip]").getBoundingClientRect(); const h = document.querySelector("header").getBoundingClientRect(); return { inside: r.left >= h.left && r.right <= h.right && r.top >= h.top && r.bottom <= h.bottom, scroll: document.documentElement.scrollWidth - innerWidth }; });
    assert.deepEqual(chip, { inside: true, scroll: 0 });
    await desk.probe(`${at}: the header holds with the chip`, "header");
    await shot(`header-auto-confirm-${at}`);
    // a proposal is confirmed at once, as `auto_paper`, and the page says so: a line, no buttons to press
    const p = await propose({ coin: "BTC", side: "buy", size_usd: 30, reason: "no one is here", client: "cursor" });
    assert.deepEqual([p.status, p.decided_by], ["executed", "auto_paper"]);
    await desk.page.waitFor(() => document.querySelector('[data-proposal-result="executed"]') !== null, { what: "the line of an auto-confirmed proposal" });
    assert.match(await text('[data-proposal-result="executed"]'), /Smart Maker started · chase#\d+ \(auto-confirmed in Paper\)/);
    assert.equal(await desk.count("[data-proposal-card]"), 0);
    assert.equal((await desk.state()).chases.length, 1);
    // the desk is LIVE: the core says so and says nothing is active. The switch keeps what it holds, is out of reach, and says "Never in LIVE"
    await desk.page.evaluate(() => {
      const box = window.__KERF_SANDBOX__;
      const was = box.mangle;
      box.mangle = (message) => {
        const out = was ? was(message) : message;
        if (out.t === "hello") return { ...out, exec_mode: "live", mode: "live" };
        if (out.t === "state" && out.proposals) return { ...out, proposals: { ...out.proposals, mode: "live", auto_confirm_active: false } };
        return out;
      };
      const core = box.desk();
      core.send(core.hello());
    });
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-auto-confirm-chip]") === null, { what: "the chip to go in LIVE" });
    await openSetupOnMcp();
    assert.deepEqual(await sw(), { checked: "true", disabled: "true", locked: "1", never: "Never in Live", note: "Never in Live: this desk is Live, so every proposal waits for you. The switch applies again in Paper." });
    // a click on the disabled switch changes nothing
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector('[data-proposal-auto] [role="switch"]'));
    await desk.frame();
    assert.deepEqual(await requestsTo(/^\/api\/proposals\/settings$/), []);
    assert.equal((await sw()).checked, "true");
    // on, and it cannot be switched: the track is not the green of an ON
    const track = await desk.page.evaluate(() => getComputedStyle(document.querySelector('[data-proposal-auto] [role="switch"] > span')).backgroundColor);
    assert.equal(track, "rgb(34, 37, 42)", "the switch is visibly disabled: a pale track, not the green one");
    await shot(`setup-auto-confirm-live-${at}`);
    await closeSetup();
    // a LIVE desk leaves a proposal to a person, whatever the setting holds (the sandbox core reads its own mode, as the real one does)
    noErrors();
  });
}
