// v1.2.0, found by the first live run on Mainnet: right after the LIVE lock was opened, and again right after it was closed, the browser's console
// had one "Failed to load resource: the server responded with a status of 400" for POST /api/impact. Opening or closing the lock stops the core and
// starts another; the ticket's BOOK IMPACT is asked once a second, and the new core has no book of the market until its own subscription answers -
// it refused the question ("no order book for this market yet", HTTP 400) for that moment.
//
// Now the page does not ask before the core of its session has sent the market's book (store.ts `coreHasBook`), shows "waiting for the order book"
// meanwhile and not the figure of the core before it, and asks as the book arrives. A market whose book does not come is asked about anyway after
// three seconds, and the core answers "not yet" as `200 {"pending": ...}` (crates/kerf/src/api.rs `impact`): no figure, no error, no HTTP 400.
//
// The sandbox's core sends its book with every tick, so the test makes the real core's order: the hello of the switched core carries a new session
// and its `book` messages are held (rewritten to nothing on their way) until the test lets them through. What a core answers to an impact asked
// while it has no book is what the page's transport returns while they are held: the v1.2.0 core's `pending`, or an older core's HTTP 400 (a page
// that asked then would log it: the test counts the asks, and there are none).
//
// The three seconds are the page's own clock (`performance.now()`), and a test that lets real seconds pass between its steps lets a hot machine
// decide whether the ticket asks "before" or "after" them. So the test owns that clock (timed.mjs, `installVirtualClock`): it is frozen while the
// scenario is set up, moved by hand (`advance`) over the two and a half seconds and over the last half second, and the real time that passes in
// between only gives the page's timers (a look every 250 ms, an ask every second) the turns they need. The one real-time check left is "asked as
// the book arrived, within a quarter of a second, not at the next whole second": it is held to 900 ms on the gate machine and to 900 ms times the
// slowness of this machine (a fixed probe in the same page, before and after) anywhere else.
//
// In headless Chrome at 1280x720 and 1920x1080; every test fails on any pageerror / console.error. KERF_SHOTS=<folder> saves screenshots. Needs
// Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { allowed, installVirtualClock, modeLine, slownessOf } from "./timed.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-impact");
  // every document of the page gets the clock the test moves (running as the real one until a test freezes it)
  await installVirtualClock(desk.page);
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const ADDRESS = "0x00000000000000000000000000000000000000c9";
const box = () =>
  desk.page.evaluate(() => {
    const el = document.querySelector("[data-book-impact]");
    // (textContent: at 1280x720 the box is below the fold of the ticket's column, where innerText is empty)
    return el ? { state: el.dataset.bookImpact, text: el.textContent.replace(/\s+/g, " ").trim() } : null;
  });

/**
 * Every ask of the page at /api/impact and what answered. While the book is held, the answer is the one of a core that has no book of the market:
 * `answer` "pending" (v1.2.0: 200 with `pending`) or "refused" (an older core: HTTP 400).
 */
async function impactLog(answer) {
  await desk.page.evaluate((how) => {
    window.__impact = { held: false, answer: how, asks: [], statuses: [] };
    const transport = window.__KERF_SANDBOX__.transport;
    const real = transport.fetch.bind(transport);
    transport.fetch = (route, init) => {
      if (route !== "/api/impact") return real(route, init);
      const held = window.__impact.held;
      window.__impact.asks.push({ at: Math.round(performance.now()), real: Date.now(), held });
      if (held) {
        const why = "no order book for this market yet";
        const refused = window.__impact.answer === "refused";
        window.__impact.statuses.push(refused ? 400 : 200);
        return Promise.resolve({ status: refused ? 400 : 200, json: () => Promise.resolve(refused ? { ok: false, error: why } : { ok: true, data: { pending: why } }) });
      }
      return real(route, init).then((response) => {
        window.__impact.statuses.push(response.status);
        return response;
      });
    };
  }, answer);
}
const log = () => desk.page.evaluate(() => JSON.parse(JSON.stringify(window.__impact)));
const asksSince = async (count) => (await log()).asks.slice(count);

/** The switched core lists its markets, a moment after its hello (the sandbox's core does not say them again on its own). */
const listMarkets = () =>
  desk.page.evaluate(() => {
    const core = window.__KERF_SANDBOX__.desk();
    core.send(core.marketsMessage());
  });
/** A switched core: its hello carries a new session, and its book is on its way (the `book` messages are held). */
const holdBook = () =>
  desk.page.evaluate(() => {
    window.__impact.held = true;
    window.__KERF_SANDBOX__.mangle = (message) => {
      if (message.t === "hello") return { ...message, session: (message.session ?? 0) + 7 };
      if (message.t === "book" && window.__impact.held) return { t: "noop" };
      return message;
    };
  });
/** The switched core's book subscription answers: its books reach the page from now on. */
const sendBook = async () => {
  await desk.page.evaluate(() => {
    window.__impact.held = false;
  });
  await desk.run(4);
};
/** The page's clock (performance.now(), the one the ticket's three seconds are counted on): held, moved by hand, let go. */
const clock = {
  freeze: () => desk.page.evaluate(() => window.__vclock.freeze()),
  advance: (ms) => desk.page.evaluate((by) => window.__vclock.advance(by), ms),
  thaw: () => desk.page.evaluate(() => window.__vclock.thaw()),
};
/** Real time passes (the ticket's timers run on it) while the simulated core ticks. */
const pass = async (ms) => {
  for (let left = ms; left > 0; left -= 200) {
    await sleep(Math.min(200, left));
    await desk.run(1);
  }
};
const fresh = (what) => desk.page.waitFor(() => document.querySelector("[data-book-impact]")?.dataset.bookImpact === "fresh", { what, timeout: 8000 });
/** An account and a simulated LIVE session: what the lock closes. */
async function goLive() {
  await desk.post("/api/onboarding/account", { address: ADDRESS, name: "Main" });
  await desk.run(4);
  await desk.post("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: ADDRESS, go_live: true });
  await desk.run(4);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().simulatedLive === true, { what: "a simulated LIVE desk" });
}

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: the LIVE lock closes and the switched core's book comes a moment after its hello: the ticket asks for no book impact until it has (an older core would answer 400), shows "waiting", then asks and shows the figure`, { skip }, async (t) => {
    // v1.2.1: Book impact is inside the Advanced execution row, folded by default: this test opens it
    await desk.open({ width, height, frozen: false, prefs: { "kerf.open.maker-advanced": "1" } });
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await fresh("the book impact of the ticket");
    // an older core refuses an impact asked before its book is there: any ask while the book is held would be an HTTP 400 in the console
    await impactLog("refused");
    await goLive();
    await pass(1300);
    assert.ok((await log()).asks.length >= 1, "the ticket asks once a second while the core has the book");
    await holdBook();
    // from here the page's clock is the test's: the switched core lists its markets at this instant, and two and a half seconds of it go by
    await clock.freeze();
    await desk.post("/api/live/lock");
    await listMarkets();
    await desk.run(6);
    const before = (await log()).asks.length;
    // the page has the switched core's hello and markets, and no book of it yet
    await clock.advance(2400);
    await pass(1300);
    assert.deepEqual(await asksSince(before), [], "no ask before the core of this session has sent the book");
    assert.equal((await log()).statuses.filter((s) => s === 400).length, 0, "so no answer with status 400");
    const waiting = await box();
    assert.equal(waiting?.state, "waiting", `the ticket waits: ${JSON.stringify(waiting)}`);
    assert.match(waiting.text, /waiting for the order book/i, "and says what for, not a figure measured against the book of the core before");
    // (no screenshot here: the next test has the frame)
    // the book arrives: the figure is asked for within a quarter of a second, not at the next whole second
    const slowBefore = await slownessOf(desk.page);
    const released = await desk.page.evaluate(() => Date.now());
    await sendBook();
    await fresh("the book impact after the switched core's book arrived");
    const asked = await asksSince(before);
    assert.ok(asked.length >= 1 && asked.every((a) => a.held === false), JSON.stringify(asked));
    const late = asked[0].real - released;
    const limit = allowed(900, Math.max(slowBefore, await slownessOf(desk.page)));
    t.diagnostic(`the figure was asked ${late} ms after the book arrived (limit ${Math.round(limit)} ms, ${modeLine(limit / 900)})`);
    assert.ok(late < limit, `asked as the book arrived: ${late} ms after it`);
    // the page's clock runs again from where the test left it
    await clock.thaw();
    await pass(2200);
    const final = await log();
    assert.ok(final.asks.length - before - asked.length >= 1, "and once a second from then on");
    assert.equal(final.statuses.filter((s) => s !== 200).length, 0, `every answer is 200: ${JSON.stringify(final.statuses)}`);
    assert.equal((await box())?.state, "fresh");
    await shot(`e-${at}-15-impact-back`);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: a book that does not come within three seconds: the ticket asks anyway, the core answers "not yet" (200, pending) - no figure, no error text, no console error - and the figure follows the book`, { skip }, async () => {
    // v1.2.1: Book impact is inside the Advanced execution row, folded by default: this test opens it
    await desk.open({ width, height, frozen: false, prefs: { "kerf.open.maker-advanced": "1" } });
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await fresh("the book impact of the ticket");
    await impactLog("pending");
    await goLive();
    await holdBook();
    await clock.freeze();
    await desk.post("/api/live/lock");
    await listMarkets();
    await desk.run(6);
    const before = (await log()).asks.length;
    // three seconds (of the page's clock) after the switched core listed its markets the ticket asks anyway, and is told "not yet"
    await clock.advance(2400);
    await pass(1300);
    assert.deepEqual(await asksSince(before), [], "not within the three seconds");
    await clock.advance(700);
    await desk.page.waitFor((n) => window.__impact.asks.length > n, { args: [before], what: "the ask after the three seconds", timeout: 6000 });
    await pass(400);
    const asked = await asksSince(before);
    assert.ok(asked.length >= 1 && asked.every((a) => a.held), `the core's own answer is asked for: ${JSON.stringify(asked)}`);
    const mid = await log();
    assert.equal(mid.statuses.filter((s) => s !== 200).length, 0, "answered 200, not 400");
    const waiting = await box();
    assert.equal(waiting?.state, "waiting", JSON.stringify(waiting));
    assert.match(waiting.text, /waiting for the order book/i, `"not yet" is no error to show: ${waiting.text}`);
    await shot(`e-${at}-14-impact-waiting`);
    await clock.thaw();
    await sendBook();
    await fresh("the book impact after the book arrived");
    assert.deepEqual(errors(), [], "no console error");
  });
}
