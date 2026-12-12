// KERF v1.2.0, brief D item 6 (contract C1): the Anti-Snipe Shield PAUSED banner, in headless Chrome on the sandbox, at 1280x720 and 1920x1080.
//   While `state.shield.state` is "paused" (the rules are paused: after CANCEL ALL or FLATTEN ALL, or by hand) the desk shows ONE amber banner under the
//   header: `Anti-Snipe Shield is paused by <who>: its rules do not fire.` (v1.2.1 wording) and a `Resume` button that resumes the rules in ONE click, no confirmation.
//   1. Shield ON -> CANCEL ALL -> the banner and the chip say PAUSED in the same frame -> one click on Resume -> the banner is gone and the chip says Shield ON;
//      exactly one POST /api/rules/pause {paused: false}
//   2. FLATTEN ALL names itself as who paused it
//   3. the banner is not there while the Shield is OFF or has no feeds (nothing to resume), and it is whole, on screen and covers nothing
//   4. while the request is out the button says `Resuming...` and takes no second press (two presses, one request); a refusal stays in the banner and the
//      button is there to try again
//   5. a pop-out window only reads: the banner says it, and has no Resume button
// KERF_SHOTS=<folder> saves a screenshot of each. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { SNIPE_PRESETS, snipeRule } from "../src/snipePresets.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-shield-banner");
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
const GOT_IT = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const preset = (id) => SNIPE_PRESETS.find((p) => p.id === id);
const CHIP = "[data-ticket-header] [data-shield-chip]";
const BANNER = "[data-shield-banner]";

async function openDesk(size, { armed = true } = {}) {
  const [width, height] = size;
  await desk.open({ width, height });
  await GOT_IT();
  await desk.mainTab("Smart Maker", "ORDER ENTRY");
  await desk.post("/api/reference-feeds", { enabled: true, consent: true });
  await desk.run(6);
  if (!armed) return;
  const p = preset("btc-shock");
  const saved = await desk.page.evaluate((name) => window.__KERF_SANDBOX__.desk().request("GET", "/api/rules").body.data.rules.find((r) => r.name === name)?.id, p.name);
  await desk.post("/api/rules/save", { rule: snipeRule(p, p.bps, p.windowS, { id: saved, enabled: true, live: true }) });
  await desk.run(4);
  await desk.page.waitFor((sel) => document.querySelector(sel)?.dataset.shieldChip === "on", { args: [CHIP], what: "Shield ON" });
}

const bannerFacts = () =>
  desk.page.evaluate((selector) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const button = el.querySelector("button");
    const b = button?.getBoundingClientRect();
    const at = b ? document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2) : null;
    return {
      text: el.querySelector("[data-shield-banner-text]")?.textContent.trim() ?? "",
      button: button?.textContent.trim() ?? null,
      disabled: button?.disabled ?? null,
      tone: getComputedStyle(el).color,
      box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
      inWindow: r.left >= 0 && r.right <= innerWidth + 0.5 && r.top >= 0 && r.bottom <= innerHeight,
      buttonWhole: b ? b.left >= r.left && b.right <= r.right + 0.5 && b.top >= r.top - 0.5 && b.bottom <= r.bottom + 0.5 : null,
      buttonIsOnTop: button ? at === button || button.contains(at) : null,
      error: el.querySelector("[data-shield-banner-error]")?.textContent.trim() ?? null,
      role: el.getAttribute("role"),
      scroll: document.documentElement.scrollWidth - innerWidth,
    };
  }, BANNER);
const chipState = () => desk.page.evaluate((sel) => document.querySelector(sel)?.dataset.shieldChip ?? null, CHIP);
const pauseBodies = async () => (await desk.requests("/api/rules/pause")).filter((r) => r.method === "POST").map((r) => r.body);

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: ON -> CANCEL ALL -> banner and chip say PAUSED in the same frame -> one click on Resume -> both are gone; exactly one POST /api/rules/pause {paused: false}`, { skip }, async () => {
    await openDesk(size);
    assert.equal(await bannerFacts(), null, "no banner while the Shield is ON");
    // the frames after the press: in every one of them the chip and the banner agree
    await desk.page.evaluate((chipSel, bannerSel) => {
      window.__frames = [];
      const sample = () => {
        window.__frames.push({ chip: document.querySelector(chipSel)?.dataset.shieldChip ?? null, banner: document.querySelector(bannerSel) !== null });
        if (window.__frames.length < 400) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }, CHIP, BANNER);
    await desk.press("^Cancel all$", "header");
    await desk.page.waitFor((sel) => document.querySelector(sel) !== null, { args: [BANNER], what: "the PAUSED banner" });
    await desk.run(2);
    const frames = await desk.page.evaluate(() => window.__frames);
    const disagree = frames.filter((f) => (f.chip === "paused") !== f.banner);
    assert.deepEqual(disagree, [], `the chip and the banner say PAUSED in the same frame (${frames.length} frames sampled)`);
    assert.ok(frames.some((f) => f.chip === "paused" && f.banner), "and they did say it");
    const banner = await bannerFacts();
    assert.equal(banner.text, "Anti-Snipe Shield is paused by CANCEL ALL: its rules do not fire.");
    assert.equal(banner.button, "Resume");
    assert.equal(banner.role, "alert");
    assert.ok(banner.inWindow && banner.buttonWhole && banner.buttonIsOnTop, `the banner is whole and its button is the thing at its own centre: ${JSON.stringify(banner)}`);
    assert.ok(banner.scroll <= 0, "no horizontal scroll");
    assert.equal(await chipState(), "paused");
    await shot(`v120-banner-${at}-paused`);

    // one click, no confirmation: one request, and both are gone
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-shield-banner] button"));
    await desk.page.waitFor((sel) => document.querySelector(sel) === null, { args: [BANNER], what: "the banner gone" });
    await desk.page.waitFor((sel) => document.querySelector(sel)?.dataset.shieldChip === "on", { args: [CHIP], what: "Shield ON again" });
    assert.deepEqual(await pauseBodies(), [{ paused: false }], "exactly one POST /api/rules/pause {paused: false}");
    assert.equal(await desk.exists('[aria-modal="true"]'), false, "no confirmation was asked");
    assert.equal(await desk.text(CHIP), "Shield ON");
    assert.deepEqual(errors(), []);
  });

  test(`${at}: FLATTEN ALL names itself; the banner leaves when the chip's own Resume is used (the same request)`, { skip }, async () => {
    await openDesk(size);
    await desk.press("^Flatten all$", "header");
    await desk.page.waitFor(() => [...document.querySelectorAll("header button")].some((b) => /confirm flatten\?/i.test(b.textContent)), { what: "the button's own question" });
    await desk.press("^Confirm flatten\\?$", "header");
    await desk.page.waitFor((sel) => document.querySelector(sel) !== null, { args: [BANNER], what: "the PAUSED banner" });
    assert.equal((await bannerFacts()).text, "Anti-Snipe Shield is paused by FLATTEN ALL: its rules do not fire.");
    await desk.dismissToasts();
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-ticket-header] [data-shield-chip]"));
    await desk.page.waitFor((sel) => document.querySelector(sel) === null, { args: [BANNER], what: "the banner gone after the chip's click" });
    assert.deepEqual(await pauseBodies(), [{ paused: false }]);
    assert.deepEqual(errors(), []);
  });
}

test("no banner while the Shield is OFF (feeds on, no Anti-Snipe rule) or has no feeds: there is nothing to resume, whatever paused the rules", { skip }, async () => {
  // no feeds: the chip says BOOK ONLY
  await desk.open({ width: 1920, height: 1080 });
  await GOT_IT();
  await desk.mainTab("Smart Maker", "ORDER ENTRY");
  await desk.post("/api/cancel-all", {});
  await desk.run(4);
  assert.notEqual(await chipState(), "paused");
  assert.equal(await bannerFacts(), null, `no banner with the shield ${await chipState()}`);
  // feeds on, no rule: OFF
  await desk.post("/api/reference-feeds", { enabled: true, consent: true });
  await desk.run(6);
  await desk.post("/api/cancel-all", {});
  await desk.run(4);
  assert.equal(await chipState(), "off");
  assert.equal(await bannerFacts(), null, "no banner with the shield OFF");
  assert.deepEqual(errors(), []);
});

test("while the request is out the button says `Resuming...` and takes no second press (two presses, one request); a refusal stays in the banner, and the button is there to try again", { skip }, async () => {
  await openDesk([1920, 1080]);
  await desk.press("^Cancel all$", "header");
  await desk.page.waitFor((sel) => document.querySelector(sel) !== null, { args: [BANNER], what: "the PAUSED banner" });
  await desk.dismissToasts();
  // the engine answers slowly
  await desk.page.evaluate(() => {
    const transport = window.__KERF_TRANSPORT__;
    const real = transport.fetch.bind(transport);
    window.__realFetch = real;
    transport.fetch = (url, init) => (String(url).includes("/api/rules/pause") ? new Promise((resolve) => setTimeout(() => resolve(real(url, init)), 700)) : real(url, init));
  });
  await desk.clearRequests();
  // two presses in the same turn
  await desk.page.evaluate(() => {
    const button = document.querySelector("[data-shield-banner] button");
    button.click();
    button.click();
  });
  await desk.frame();
  const during = await bannerFacts();
  assert.equal(during.button, "Resuming...", "the button says what is going on");
  assert.equal(during.disabled, true, "and takes no second press");
  await desk.page.waitFor((sel) => document.querySelector(sel) === null, { args: [BANNER], what: "the banner gone once the engine answered", timeout: 5000 });
  assert.equal((await pauseBodies()).length, 1, "two presses, one request");
  // a refusal: the banner stays, says so, and the button is back
  await desk.page.evaluate(() => {
    window.__KERF_TRANSPORT__.fetch = (url, init) => (String(url).includes("/api/rules/pause") ? Promise.reject(new Error("the engine refused")) : window.__realFetch(url, init));
  });
  await desk.press("^Cancel all$", "header");
  await desk.page.waitFor((sel) => document.querySelector(sel) !== null, { args: [BANNER], what: "the PAUSED banner again" });
  await desk.dismissToasts();
  await desk.page.click(() => document.querySelector("[data-shield-banner] button"));
  await desk.page.waitFor((sel) => /not resumed/i.test(document.querySelector(sel)?.querySelector("[data-shield-banner-error]")?.textContent ?? ""), { args: [BANNER], what: "the refusal in the banner" });
  const stuck = await bannerFacts();
  assert.equal(stuck.button, "Resume", "the button is there to try again");
  assert.equal(stuck.disabled, false);
  assert.equal(await chipState(), "paused", "the Shield is still paused");
  await shot("v120-banner-refused");
  // and the next press, with the engine back, resumes
  await desk.page.evaluate(() => {
    window.__KERF_TRANSPORT__.fetch = window.__realFetch;
  });
  await desk.dismissToasts();
  await desk.page.click(() => document.querySelector("[data-shield-banner] button"));
  await desk.page.waitFor((sel) => document.querySelector(sel) === null, { args: [BANNER], what: "the banner gone" });
  assert.deepEqual(errors().filter((e) => !/refused/i.test(e)), []);
});

test("a pop-out window only reads: the banner says who paused the rules and where to resume them, and has no Resume button", { skip }, async () => {
  await openDesk([1280, 720]);
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&pop=panel&kind=order`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-shield-chip]") !== null, { what: "the order entry in a pop-out window" });
  await desk.post("/api/reference-feeds", { enabled: true, consent: true });
  const p = preset("btc-shock");
  await desk.post("/api/rules/save", { rule: snipeRule(p, p.bps, p.windowS, { enabled: true, live: true }) });
  await desk.post("/api/cancel-all", {});
  await desk.run(6);
  await desk.page.waitFor((sel) => document.querySelector(sel) !== null, { args: [BANNER], what: "the banner in the pop-out" });
  const banner = await desk.page.evaluate((sel) => ({ text: document.querySelector(sel).innerText.replace(/\s+/g, " "), buttons: document.querySelectorAll(`${sel} button`).length }), BANNER);
  assert.match(banner.text, /Anti-Snipe Shield is paused by CANCEL ALL: its rules do not fire\. Resume them in the desk's main window\./);
  assert.equal(banner.buttons, 0, "no button");
  await desk.clearRequests();
  await sleep(100);
  assert.deepEqual(await pauseBodies(), [], "nothing was sent");
  assert.deepEqual(errors(), []);
});
