// v1.2.0, contract C4: the FLATTEN ALL dialog. The core sells ONLY the spot legs of active Cash & Carry pairs opened in KERF
// (`state.flatten.spot_plan.carry_legs`); spot held outside a pair (`spot_plan.unhedged`) is never sold, whatever the switch says.
//   A. pure: the words (`close 1 position` / `close 3 positions`, none open), the warning (1 leg / N legs), the information line for spot outside a
//      pair (one coin, several), the size as the wallet shows it, the toast (`flattenSpotNote`), who is asked (`flattenSpotAsk`).
//   B. in headless Chrome on the sandbox at 1280x720 and 1920x1080: a carry pair + foreign spot + 1 position (exactly ONE checkbox, `Unwind spot
//      carry legs (1)`, the information line, the text-only alert while it is off, the request, the toast); two carries (plural); three positions
//      and no spot (the plain two-click button, its title, the palette's dialog); nothing open (only cancels); foreign spot alone (the dialog
//      with no checkbox, the body carries no sell_spot); an older core with no plan (one checkbox, no count); Setup's hint.
//
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { carryWarning, flattenAsked, flattenClosesText, flattenSpotAsk, flattenSpotNote, flattenTitle, spotSizeText, unhedgedLine } from "../src/carry.ts";
import { skip, startDesk } from "./desk-page.mjs";

// ---- A. pure ----

const leg = (coin, sz, extra = {}) => ({ coin, sz, usd: 10, pair_id: null, perp: coin.split("/")[0], ...extra });

test("the grammar: close 1 position, close 3 positions, and with none open it only cancels; never `close all 1 position`", () => {
  assert.equal(flattenClosesText(1), "Cancel the resting orders, then close 1 position with reduce-only orders.");
  assert.equal(flattenClosesText(3), "Cancel the resting orders, then close 3 positions with reduce-only orders.");
  assert.equal(flattenClosesText(2), "Cancel the resting orders, then close 2 positions with reduce-only orders.");
  assert.equal(flattenClosesText(0), "Cancel the resting orders; no position is open.");
  assert.equal(flattenTitle(1, " (click twice)"), "Cancel the resting orders, then close 1 position with reduce-only orders (click twice)");
  assert.equal(flattenTitle(4, " (click twice)"), "Cancel the resting orders, then close 4 positions with reduce-only orders (click twice)");
  assert.equal(flattenTitle(0, " (click twice)"), "Cancel the resting orders; no position is open (click twice)");
  for (const n of [0, 1, 2, 5]) assert.doesNotMatch(flattenClosesText(n) + flattenTitle(n), /close all/i, `${n}`);
});

test("the alert while the one checkbox is off: singular and plural, and no count on an older core", () => {
  assert.equal(carryWarning(1), 'ACTIVE CARRY: closing the perps alone leaves 1 spot leg unhedged. Tick "Unwind spot carry legs" above to sell it too.');
  assert.equal(carryWarning(2), 'ACTIVE CARRY: closing the perps alone leaves 2 spot legs unhedged. Tick "Unwind spot carry legs" above to sell them too.');
  assert.equal(carryWarning(7), 'ACTIVE CARRY: closing the perps alone leaves 7 spot legs unhedged. Tick "Unwind spot carry legs" above to sell them too.');
  assert.equal(carryWarning(null), 'ACTIVE CARRY: closing the perps alone leaves the spot unhedged. Tick "Unwind spot carry legs" above to sell it too.');
});

test("the information line for spot outside a pair: one sentence, every coin, the size as the wallet shows it", () => {
  assert.equal(unhedgedLine([]), null);
  assert.equal(unhedgedLine([leg("HYPE/USDC", "0.0252")]), "Spot not in a KERF pair is never sold: HYPE 0.0252 stays; closing its perp short leaves it unhedged.");
  assert.equal(unhedgedLine([leg("HYPE/USDC", "0.0252"), leg("PURR/USDC", "12")]), "Spot not in a KERF pair is never sold: HYPE 0.0252 and PURR 12 stay; closing their perp shorts leaves them unhedged.");
  assert.equal(unhedgedLine([leg("HYPE/USDC", "1"), leg("PURR/USDC", "2"), leg("SOL/USDC", "3")]), "Spot not in a KERF pair is never sold: HYPE 1, PURR 2 and SOL 3 stay; closing their perp shorts leaves them unhedged.");
  // the token, not the spot pair; a size trimmed to four decimals
  assert.equal(spotSizeText("0.0252"), "0.0252");
  assert.equal(spotSizeText("12.0000"), "12");
  assert.equal(spotSizeText("500"), "500");
  assert.equal(spotSizeText("1.234567"), "1.2346");
  assert.equal(spotSizeText("0.10"), "0.1");
  assert.equal(spotSizeText("0.00001"), "<0.0001", "a dust is not shown as zero");
  assert.equal(spotSizeText(2), "2");
});

test("the toast: carry legs sold or kept, and spot outside a pair told as never touched", () => {
  // what was asked, what the core did
  assert.equal(flattenSpotNote(true, { spot_unwinding: 2 }), ", selling 2 spot legs");
  assert.equal(flattenSpotNote(true, { spot_unwinding: 1 }), ", selling 1 spot leg");
  assert.equal(flattenSpotNote(true, {}), ", selling the spot legs", "an older core that says nothing: what was asked");
  assert.equal(flattenSpotNote(false, { spot_unwinding: 0, spot_kept: 1 }), ", keeping the spot: it stays in your wallet");
  assert.equal(flattenSpotNote(undefined, { spot_unwinding: 0, spot_kept: 1 }), ", keeping the spot: it stays in your wallet");
  // the keeping is for carry legs that were kept: spot the core never touches is not "kept"
  assert.equal(flattenSpotNote(undefined, { spot_unwinding: 0, spot_kept: 0, spot_left: [{ token: "HYPE" }] }), "");
  assert.equal(flattenSpotNote(false, { spot_unwinding: 0, spot_kept: 0, spot_left: [{ token: "HYPE" }] }), "", "no carry leg was there to keep");
  assert.equal(flattenSpotNote(undefined, undefined), "");
  // spot outside a pair
  assert.equal(flattenSpotNote(undefined, { spot_unwinding: 0, spot_kept: 0, spot_unhedged: 1 }), "; 1 spot holding outside a pair is not touched");
  assert.equal(flattenSpotNote(undefined, { spot_unwinding: 0, spot_kept: 0, spot_unhedged: 2 }), "; 2 spot holdings outside a pair are not touched");
  assert.equal(flattenSpotNote(true, { spot_unwinding: 1, spot_kept: 0, spot_unhedged: 1 }), ", selling 1 spot leg; 1 spot holding outside a pair is not touched");
  assert.equal(flattenSpotNote(false, { spot_unwinding: 0, spot_kept: 2, spot_unhedged: 3 }), ", keeping the spot: it stays in your wallet; 3 spot holdings outside a pair are not touched");
  assert.equal(flattenSpotNote(undefined, { spot_unwinding: 0, spot_kept: 0, spot_unhedged: 0 }), "");
});

test("who is asked: the plan of the core decides (a carry leg: the one checkbox; spot outside a pair: an information line); an older core falls back to the old detection", () => {
  const pair = { config: { kind: "carry" }, state: "open", leg_a: { position: 1 }, leg_b: { position: -1 } };
  const holding = (token, value) => ({ token, market: `${token}/USDC`, name: `${token}/USDC`, total: 1, hold: 0, available: 1, value_usd: value });
  const none = flattenSpotAsk({ carry_legs: [], unhedged: [] }, [pair], { holdings: [holding("HYPE", 500)] });
  assert.deepEqual([none.asked, none.checkbox, none.legs], [false, false, 0], "a plan with nothing in it: nothing to ask, whatever the old detection would say");
  assert.deepEqual(none.body(true), {}, "no sell_spot without a carry leg");
  const carry = flattenSpotAsk({ carry_legs: [leg("HYPE/USDC", "10", { pair_id: 3 })], unhedged: [] }, [], { holdings: [] });
  assert.deepEqual([carry.asked, carry.checkbox, carry.legs], [true, true, 1]);
  assert.deepEqual([carry.body(true), carry.body(false)], [{ sell_spot: true }, { sell_spot: false }]);
  const foreign = flattenSpotAsk({ carry_legs: [], unhedged: [leg("PURR/USDC", "500")] }, [], { holdings: [] });
  assert.deepEqual([foreign.asked, foreign.checkbox, foreign.unhedged.length], [true, false, 1], "asked, but no checkbox");
  assert.deepEqual(foreign.body(true), {}, "the request carries no sell_spot: there is no leg to choose about");
  // an older core: the old detection (a carry that holds a leg, or a token worth $10 or more), one checkbox, no count
  const old = flattenSpotAsk(undefined, [pair], { holdings: [] });
  assert.deepEqual([old.asked, old.checkbox, old.legs], [true, true, null]);
  assert.deepEqual(old.body(false), { sell_spot: false });
  assert.deepEqual(flattenSpotAsk(null, [], { holdings: [holding("HYPE", 50)] }).checkbox, true);
  assert.deepEqual(flattenSpotAsk(undefined, [], { holdings: [holding("HYPE", 5)] }).asked, false, "under $10 is dust");
  assert.equal(flattenAsked({ carry_legs: [], unhedged: [leg("HYPE/USDC", "1")] }, [], undefined), true);
  assert.equal(flattenAsked(undefined, undefined, undefined), false);
});

// ---- B. in the browser ----

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-flatten");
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
const DIALOG = '[role="dialog"][aria-label="Flatten all"]';
const bodies = async (route) => (await desk.requests(route)).filter((r) => r.method === "POST").map((r) => r.body);
const holdings = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().inspect().holdings);
const plan = () => desk.page.evaluate(() => JSON.parse(JSON.stringify(window.__KERF_SANDBOX__.desk().state().flatten.spot_plan ?? null)));
const giveSpot = (coin, sz) => desk.page.evaluate((c, s) => window.__KERF_SANDBOX__.giveSpot(c, s), coin, sz);
const toastText = () => desk.page.evaluate(() => [...document.querySelectorAll('[role="status"] > div')].map((el) => el.innerText.replace(/\s+/g, " ")).join(" | "));

async function openDesk(size) {
  const [width, height] = size;
  await desk.open({ width, height });
  await GOT_IT();
  await desk.mainTab("Smart Maker", "ORDER ENTRY");
  await desk.run(20);
}

/** a carry on a spot market and its perp, with the clock run until the legs are filled */
async function openCarry(spotCoin = "@107", perp = "HYPE") {
  await desk.post("/api/pairs/start", { leg_a: spotCoin, leg_b: perp, usd_per_leg: 1000, kind: "carry" });
  const isOpen = (p) => window.__KERF_SANDBOX__.desk().state().pairs.some((pair) => pair.config.kind === "carry" && pair.config.leg_b === p && pair.state === "open");
  // a thin spot book (PURR) fills its passive entry later than HYPE's
  for (let i = 0; i < 12 && !(await desk.page.evaluate(isOpen, perp)); i += 1) await desk.run(200);
  await desk.page.waitFor((p) => window.__KERF_SANDBOX__.desk().state().pairs.some((pair) => pair.config.kind === "carry" && pair.config.leg_b === p && pair.state === "open"), { args: [perp], what: `the carry on ${perp} open`, timeout: 15_000 });
  await desk.frame();
}

/** what the dialog shows, as the eye reads it */
const dialog = () =>
  desk.page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const warning = el.querySelector("[data-flatten-spot-warning]");
    const w = warning?.getBoundingClientRect();
    const buttons = [...el.querySelectorAll("button")].map((b) => b.getBoundingClientRect());
    return {
      text: el.innerText.replace(/\s+/g, " ").trim(),
      body: el.querySelector("p")?.innerText.trim() ?? "",
      checkboxes: el.querySelectorAll('input[type="checkbox"]').length,
      label: el.querySelector("label")?.innerText.replace(/\s+/g, " ").trim() ?? null,
      checked: el.querySelector('input[type="checkbox"]')?.checked ?? null,
      warning: warning ? warning.innerText.replace(/\s+/g, " ").trim() : null,
      warningControls: warning ? warning.querySelectorAll("input, button, label, a").length : 0,
      unhedged: el.querySelector("[data-flatten-unhedged]")?.innerText.replace(/\s+/g, " ").trim() ?? null,
      unhedgedControls: el.querySelector("[data-flatten-unhedged]")?.querySelectorAll("input, button, label, a").length ?? 0,
      whole: el.scrollWidth <= el.clientWidth + 0.5 && r.top >= 0 && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && buttons.every((b) => b.top >= r.top && b.bottom <= r.bottom && b.left >= r.left && b.right <= r.right) && (!w || (w.left >= r.left && w.right <= r.right)),
    };
  }, DIALOG);

const openDialog = async () => {
  await desk.press("^Flatten all$", "header");
  await desk.page.waitFor((sel) => document.querySelector(sel) !== null, { args: [DIALOG], what: "the FLATTEN ALL dialog" });
  await desk.frame();
};
const closeDialog = async () => {
  await desk.press("^Cancel$", DIALOG);
  await desk.page.waitFor(() => document.querySelector('[role="dialog"]') === null, { what: "the dialog closed" });
};
const headerButtonTitle = () => desk.page.evaluate(() => [...document.querySelectorAll("header button")].find((b) => /^flatten all$/i.test(b.textContent.trim()) || /^confirm flatten\?$/i.test(b.textContent.trim()))?.title ?? "");

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: a carry pair + spot outside a pair + 1 position: ONE checkbox "Unwind spot carry legs (1)", the information line, a text-only alert while it is off, sell_spot: true sells only the carry's leg`, { skip }, async () => {
    await openDesk(size);
    await openCarry();
    await giveSpot("HYPE", 0.0252);
    await desk.run(2);
    const found = await plan();
    assert.equal(found.carry_legs.length, 1, JSON.stringify(found));
    assert.deepEqual(found.unhedged.map((u) => [u.coin, u.sz, u.pair_id]), [["HYPE/USDC", "0.0252", null]]);
    // the header's button is the dialog's door, with its title in the right grammar
    assert.equal(await headerButtonTitle(), "Cancel the resting orders, then close 1 position with reduce-only orders (it asks first: there is spot to decide about)");
    await openDialog();
    assert.equal(await desk.has("^Confirm flatten\\?$", "header"), false, "no plain two-click button while the core has spot to say something about");
    let box = await dialog();
    assert.equal(box.body, "Cancel the resting orders, then close 1 position with reduce-only orders.");
    assert.doesNotMatch(box.text, /close all/i);
    assert.equal(box.checkboxes, 1, "exactly one checkbox");
    assert.equal(box.label.startsWith("Unwind spot carry legs (1)"), true, box.label);
    assert.equal(box.checked, true, "the saved default is on: the box starts checked");
    assert.match(box.text, /The spot leg is sold with a capped IOC order \(no builder fee\) and the perp short is bought back\./);
    assert.equal(box.warning, null, "checked: no alert");
    assert.equal(box.unhedged, "Spot not in a KERF pair is never sold: HYPE 0.0252 stays; closing its perp short leaves it unhedged.");
    assert.equal(box.unhedgedControls, 0, "the information line has no control");
    assert.equal(box.whole, true, JSON.stringify(box));
    await shot(`e-${at}-1-carry-foreign-spot-1-position`);
    // unticked: the text-only alert, the second line of the box says the spot stays; still one checkbox
    await desk.page.click(() => document.querySelector("[data-flatten-unwind-spot]"));
    await desk.frame();
    box = await dialog();
    assert.equal(box.checked, false);
    assert.equal(box.checkboxes, 1, "one checkbox with the alert too");
    assert.equal(box.warning, 'ACTIVE CARRY: closing the perps alone leaves 1 spot leg unhedged. Tick "Unwind spot carry legs" above to sell it too.');
    assert.equal(box.warningControls, 0, "the alert is text only");
    assert.match(box.text, /Only the perps are closed: the spot stays in your wallet\./);
    assert.equal(box.unhedged !== null, true, "the information line stays");
    assert.equal(box.whole, true, JSON.stringify(box));
    await shot(`e-${at}-2-alert-while-off`);
    // ticked again: the alert goes
    await desk.page.click(() => document.querySelector("[data-flatten-unwind-spot]"));
    await desk.frame();
    assert.equal((await dialog()).warning, null);
    // the request: sell_spot: true; the carry's leg goes, the spot outside a pair stays
    await desk.clearRequests();
    await desk.press("^Flatten all$", DIALOG);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "FLATTEN ALL sent" });
    assert.deepEqual(await bodies("/api/flatten-all"), [{ sell_spot: true }]);
    await desk.run(60);
    const held = (await holdings()).HYPE;
    assert.ok(Math.abs(held - 0.0252) < 1e-6, `only the carry's leg was sold; the spot outside the pair stays: ${held}`);
    const toast = await toastText();
    assert.match(toast, /Flatten all: .*closing every position \(reduce-only\), selling 1 spot leg; 1 spot holding outside a pair is not touched/);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: two carries: the plural everywhere (2 positions, 2 spot legs, "sell them too"); unticking one checkbox is all there is`, { skip }, async () => {
    await openDesk(size);
    await openCarry("@107", "HYPE");
    await openCarry("PURR/USDC", "PURR");
    await openDialog();
    const box = await dialog();
    assert.equal(box.body, "Cancel the resting orders, then close 2 positions with reduce-only orders.");
    assert.equal(box.checkboxes, 1);
    assert.equal(box.label.startsWith("Unwind spot carry legs (2)"), true, box.label);
    assert.equal(box.unhedged, null, "no spot outside a pair: no information line");
    await desk.page.click(() => document.querySelector("[data-flatten-unwind-spot]"));
    await desk.frame();
    const off = await dialog();
    assert.equal(off.warning, 'ACTIVE CARRY: closing the perps alone leaves 2 spot legs unhedged. Tick "Unwind spot carry legs" above to sell them too.');
    assert.equal(off.checkboxes, 1);
    assert.equal(off.whole, true, JSON.stringify(off));
    await shot(`e-${at}-3-two-carries`);
    // confirmed with the box off: sell_spot: false, the spot stays, the toast says so
    await desk.clearRequests();
    await desk.press("^Flatten all$", DIALOG);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "FLATTEN ALL sent" });
    assert.deepEqual(await bodies("/api/flatten-all"), [{ sell_spot: false }]);
    await desk.run(60);
    assert.match(await toastText(), /closing every position \(reduce-only\), keeping the spot: it stays in your wallet/);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: 3 positions and no spot: the plain two-click button ("close 3 positions" in its title, an empty body); the palette's dialog has no checkbox; with nothing open it says it only cancels`, { skip }, async () => {
    await openDesk(size);
    for (const [coin, usd] of [["HYPE", 3000], ["SOL", 2000], ["BTC", 2000]]) await desk.post("/api/order/market", { coin, is_buy: true, usd });
    await desk.run(8);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().positions.length === 3, { what: "three positions" });
    assert.equal(await headerButtonTitle(), "Cancel the resting orders, then close 3 positions with reduce-only orders (click twice)");
    // the palette asks with a dialog, never without one
    await desk.palette("flatten");
    await desk.key("Enter");
    await desk.page.waitFor((sel) => document.querySelector(sel) !== null, { args: [DIALOG], what: "the palette's FLATTEN ALL dialog" });
    await desk.frame();
    const box = await dialog();
    assert.equal(box.body, "Cancel the resting orders, then close 3 positions with reduce-only orders.");
    assert.equal(box.checkboxes, 0, "no spot: no checkbox");
    assert.equal(box.warning, null);
    assert.equal(box.unhedged, null);
    assert.equal(box.whole, true, JSON.stringify(box));
    await shot(`e-${at}-4-three-positions-palette-dialog`);
    await closeDialog();
    // the header's button is the plain two-click one
    await desk.clearRequests();
    await desk.press("^Flatten all$", "header");
    await desk.page.waitFor(() => [...document.querySelectorAll("header button")].some((b) => /^confirm flatten\?$/i.test(b.textContent.trim())), { what: "the button's own question" });
    assert.equal(await desk.exists('[role="dialog"]'), false, "no dialog without spot");
    assert.deepEqual(await bodies("/api/flatten-all"), [], "the first press sends nothing");
    await shot(`e-${at}-5-three-positions-button`);
    await desk.press("^Confirm flatten\\?$", "header");
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "FLATTEN ALL sent" });
    assert.deepEqual(await bodies("/api/flatten-all"), [{}], "no sell_spot without spot");
    await desk.run(30);
    assert.equal((await desk.state()).positions.length, 0);
    // nothing is open now: the dialog from the palette says it only cancels
    await desk.dismissToasts();
    await desk.palette("flatten");
    await desk.key("Enter");
    await desk.page.waitFor((sel) => document.querySelector(sel) !== null, { args: [DIALOG], what: "the dialog with nothing open" });
    assert.equal((await dialog()).body, "Cancel the resting orders; no position is open.");
    assert.equal(await headerButtonTitle(), "Cancel the resting orders; no position is open (click twice)");
    await closeDialog();
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: spot outside a pair under a perp short and no carry: the dialog with no checkbox and the information line (one coin, then several); the request carries no sell_spot and the spot is never touched`, { skip }, async () => {
    await openDesk(size);
    await giveSpot("PURR/USDC", 500);
    await desk.post("/api/order/market", { coin: "PURR", is_buy: false, usd: 200 });
    await desk.run(4);
    assert.deepEqual((await plan()).carry_legs, []);
    await openDialog();
    let box = await dialog();
    assert.equal(box.body, "Cancel the resting orders, then close 1 position with reduce-only orders.");
    assert.equal(box.checkboxes, 0, "no carry leg: no checkbox");
    assert.equal(box.warning, null, "and no alert");
    assert.equal(box.unhedged, "Spot not in a KERF pair is never sold: PURR 500 stays; closing its perp short leaves it unhedged.");
    assert.equal(box.unhedgedControls, 0);
    assert.equal(box.whole, true, JSON.stringify(box));
    await shot(`e-${at}-6-foreign-spot-only`);
    await closeDialog();
    // a second coin: one sentence for both
    await giveSpot("HYPE", 0.0252);
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: false, usd: 300 });
    await desk.run(4);
    await openDialog();
    box = await dialog();
    assert.equal(box.body, "Cancel the resting orders, then close 2 positions with reduce-only orders.");
    assert.match(box.unhedged, /^Spot not in a KERF pair is never sold: (HYPE 0\.0252 and PURR 500|PURR 500 and HYPE 0\.0252) stay; closing their perp shorts leaves them unhedged\.$/);
    assert.equal(box.checkboxes, 0);
    assert.equal(box.whole, true, JSON.stringify(box));
    await shot(`e-${at}-7-two-foreign-spots`);
    await desk.clearRequests();
    await desk.press("^Flatten all$", DIALOG);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "FLATTEN ALL sent" });
    assert.deepEqual(await bodies("/api/flatten-all"), [{}], "no sell_spot: there is no carry leg to choose about");
    await desk.run(60);
    const held = await holdings();
    assert.equal(held.PURR, 500, "the spot outside a pair is untouched");
    assert.ok(Math.abs(held.HYPE - 0.0252) < 1e-6);
    assert.match(await toastText(), /closing every position \(reduce-only\); 2 spot holdings outside a pair are not touched/);
    assert.equal((await desk.state()).positions.length, 0, "the perp shorts are closed all the same");
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: an older core that sends no plan: the old detection decides and the dialog still has ONE checkbox (no count), the alert says so without a number`, { skip }, async () => {
    await openDesk(size);
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" && message.flatten ? { ...message, flatten: { ...message.flatten, spot_plan: undefined } } : message);
    });
    await openCarry();
    await desk.run(4);
    await openDialog();
    let box = await dialog();
    assert.equal(box.checkboxes, 1, "one checkbox");
    assert.equal(box.label.startsWith("Unwind spot carry legs"), true);
    assert.doesNotMatch(box.label, /\(\d+\)/, "no count: an older core cannot say how many");
    assert.equal(box.unhedged, null);
    await desk.page.click(() => document.querySelector("[data-flatten-unwind-spot]"));
    await desk.frame();
    box = await dialog();
    assert.equal(box.warning, 'ACTIVE CARRY: closing the perps alone leaves the spot unhedged. Tick "Unwind spot carry legs" above to sell it too.');
    assert.equal(box.checkboxes, 1);
    await desk.page.click(() => document.querySelector("[data-flatten-unwind-spot]"));
    await desk.frame();
    await desk.clearRequests();
    await desk.press("^Flatten all$", DIALOG);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "FLATTEN ALL sent" });
    assert.deepEqual(await bodies("/api/flatten-all"), [{ sell_spot: true }]);
    assert.deepEqual(errors(), [], "no console error");
  });
}

test("Setup, Risk & Execution: the card of Unwind spot carry legs says the new truth; its switch is named Unwind spot carry legs and flips the saved default", { skip }, async () => {
  await openDesk([1280, 720]);
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="risk"]'));
  const card = '[data-setup-control="flatten-unwind-spot"]';
  await desk.page.waitFor((c) => document.querySelector(c) !== null, { args: [card], what: "the card" });
  assert.equal(await desk.text(`${card} [data-setting-name]`), "Unwind spot carry legs");
  assert.equal(await desk.text(`${card} [data-setting-hint]`), "FLATTEN ALL also sells the spot legs of Cash & Carry pairs opened in KERF (capped IOC, no builder fee). Spot you hold outside a pair is never sold.");
  const sw = `${card} [role="switch"]`;
  assert.equal(await desk.page.evaluate((s) => document.querySelector(s).getAttribute("aria-label"), sw), "Unwind spot carry legs", "the stable name; the state is aria-checked");
  assert.equal(await desk.page.evaluate((s) => document.querySelector(s).getAttribute("aria-checked"), sw), "true");
  await desk.page.click((s) => document.querySelector(s), sw);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().flatten.unwind_spot === false, { what: "the core keeps it off" });
  await desk.run(2);
  assert.equal(await desk.page.evaluate((s) => document.querySelector(s).getAttribute("aria-checked"), sw), "false");
  // the search finds the card by its new words
  await desk.typeInto("[data-setup-search]", "unwind");
  await desk.page.waitFor(() => document.querySelector('[data-setup-hit="flatten-unwind-spot"]') !== null, { what: "the hit" });
  assert.match(await desk.text('[data-setup-hit="flatten-unwind-spot"]'), /Spot you hold outside a pair is never sold\.$/);
  assert.deepEqual(errors(), [], "no console error");
});
