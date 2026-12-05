// FLATTEN ALL as two steps (v1.1.2), in headless Chrome on the sandbox: the Flatten Slippage Cap card of Setup (Risk & Execution, Safety) with its
// two ways to close and its cap, what it sends and shows; and, when a thin book leaves a residual, the red RESIDUAL POSITION REMAINS alert under
// the header with the exact size and one click, FORCE FLATTEN (10% CAP), that closes it. At 1280x720 and 1920x1080 nothing is cut off, the header
// does not move, and nothing is drawn while there is no residual.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("flatten");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];
const CARD = '[data-setup-control="flatten-cap"]';
const CAP = `${CARD} input[type=number]`;
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const flatten = () => desk.page.evaluate(() => JSON.parse(JSON.stringify(window.__KERF_SANDBOX__.desk().state().flatten)));
const configCalls = async () => (await desk.requests("/api/flatten/config")).filter((r) => r.method === "POST");

async function openRisk() {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="risk"]'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="flatten-cap"]') !== null, { what: "the Flatten Slippage Cap card" });
  await desk.run(2);
}

const closeSetup = async () => {
  await desk.press("^Close$", "[data-overlay]");
  await desk.page.waitFor(() => document.querySelector("[data-setup]") === null, { what: "Setup closed" });
};

/** A long on HYPE and a short on BTC of about the sizes asked, filled at market. */
async function holdPositions() {
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 3000 });
  await desk.post("/api/order/market", { coin: "BTC", is_buy: false, usd: 5000 });
  await desk.run(6);
}

/** FLATTEN ALL as a person presses it: the header's button, then its question. */
async function pressFlattenAll() {
  await desk.press("^Flatten all$", "header");
  await desk.press("^Confirm flatten\\?$", "header");
  await desk.run(6);
}

const alertBox = () =>
  desk.page.evaluate(() => {
    const el = document.querySelector("[data-residual-alert]");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const button = el.querySelector("[data-force-flatten]");
    const b = button.getBoundingClientRect();
    return {
      text: el.innerText.replace(/\s+/g, " ").trim(),
      title: el.querySelector("[data-residual-title]").innerText.trim(),
      rows: [...el.querySelectorAll("[data-residual-row]")].map((row) => ({ coin: row.dataset.residualRow, size: row.querySelector("[data-residual-size]").textContent.trim(), usd: row.querySelector("[data-residual-usd]")?.textContent.trim() ?? null, unconfirmed: row.querySelector("[data-residual-unconfirmed]") !== null, text: row.innerText.replace(/\s+/g, " ").trim() })),
      button: button.innerText.trim(),
      buttonDisabled: button.disabled,
      error: el.querySelector("[data-residual-error]")?.textContent.trim() ?? null,
      whole: el.scrollWidth <= el.clientWidth + 0.5,
      width: r.width,
      height: r.height,
      top: r.top,
      inside: b.left >= 0 && b.right <= window.innerWidth && b.top >= 0 && b.bottom <= window.innerHeight,
      role: el.getAttribute("role"),
      red: getComputedStyle(el).borderBottomColor,
    };
  });

/** The header's own geometry: nothing of it may move when the alert comes. */
const headerBox = () =>
  desk.page.evaluate(() => {
    const header = document.querySelector("header");
    const savings = header.querySelector("[data-desk-health]")?.getBoundingClientRect();
    const r = header.getBoundingClientRect();
    return { height: r.height, overflow: header.scrollWidth > header.clientWidth + 0.5, savings: savings ? [Math.round(savings.left), Math.round(savings.right), savings.right <= window.innerWidth] : null, mainTop: Math.round(document.querySelector("main")?.getBoundingClientRect().top ?? 0) };
  });

for (const [width, height] of SIZES) {
  test(`${width}x${height}: the Flatten Slippage Cap card: capped by default at 3 %, the two ways to close, the cap sent a moment after the last key, escalating greys the cap, all whole`, { skip }, async () => {
    await desk.open({ width, height });
    await openRisk();
    // the card is a Basic setting of Risk & Execution, in the Safety group, with the whole protocol written on it
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-control="flatten-cap"]').closest("[data-setup-group]").dataset.setupGroup), "safety");
    const words = await desk.text(CARD);
    assert.match(words, /^Flatten Slippage Cap /);
    assert.match(words, /Capped IOC \(SAFE\)/i);
    assert.match(words, /Escalating IOC: 2% -> 5% -> 10%/i);
    const protocol = await desk.page.evaluate(() => document.querySelector("[data-flatten-protocol]").innerText.replace(/\s+/g, " "));
    assert.match(protocol, /Step 1\. CANCEL ALL \(a new panic epoch; PAUSE BOTS when the automation API is on\), then reduce-only IOC closes inside the cap\. The cap is measured from the price at the first round/);
    assert.match(protocol, /Step 2\. If a thin book leaves a residual, a red alert, Residual position remains, shows its size, with one click: FORCE FLATTEN \(10% CAP\)\./);
    // the defaults: capped, 3
    const start = await flatten();
    assert.deepEqual([start.mode, start.slippage_cap_pct], ["capped", 3]);
    assert.equal(await desk.page.evaluate((s) => document.querySelector(s).value, CAP), "3");
    assert.equal(await desk.page.evaluate((s) => document.querySelector(s).disabled, CAP), false);
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll('[data-setup-control="flatten-cap"] [aria-pressed]')].map((b) => [b.textContent.trim().toLowerCase(), b.getAttribute("aria-pressed")]).join("|")), "capped ioc (safe),true|escalating ioc: 2% -> 5% -> 10%,false");
    // the cap: typed, sent once a moment after the last key as the number, kept by the core and carried back by the state
    await desk.clearRequests();
    await desk.typeInto(CAP, "2.5");
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten/config" && r.method === "POST" && r.ok), { what: "the cap sent" });
    assert.deepEqual((await configCalls()).map((r) => r.body), [{ slippage_cap_pct: 2.5 }], "one request, the number");
    assert.deepEqual([(await flatten()).slippage_cap_pct, (await flatten()).caps_pct], [2.5, [2.5, 2.5]]);
    await desk.run(2);
    assert.equal(await desk.page.evaluate((s) => document.querySelector(s).value, CAP), "2.5");
    // the way to close: escalating is one request, the cap input is greyed and cannot be typed in, the rounds are the core's
    await desk.clearRequests();
    await desk.press("^Escalating IOC", CARD);
    await desk.page.waitFor(() => document.querySelector('[data-setup-control="flatten-cap"]').dataset.flattenMode === "escalating", { what: "escalating mode" });
    assert.deepEqual((await configCalls()).map((r) => r.body), [{ mode: "escalating" }]);
    const escalating = await flatten();
    assert.deepEqual([escalating.mode, escalating.caps_pct, escalating.slippage_cap_pct], ["escalating", [2, 5, 10], 2.5], "the cap is kept for when capped comes back");
    await desk.settled();
    const greyed = await desk.page.evaluate((s) => ({ disabled: document.querySelector(s).disabled, opacity: Number(getComputedStyle(document.querySelector(s)).opacity), cursor: getComputedStyle(document.querySelector(s)).cursor }), CAP);
    assert.deepEqual([greyed.disabled, greyed.opacity < 0.7, greyed.cursor], [true, true, "not-allowed"]);
    assert.match(await desk.text(`${CARD} label:last-of-type`), /not used/i);
    // back to capped: the input is live again with the cap it had
    await desk.press("^Capped IOC", CARD);
    await desk.page.waitFor(() => document.querySelector('[data-setup-control="flatten-cap"]').dataset.flattenMode === "capped", { what: "capped mode" });
    assert.equal(await desk.page.evaluate((s) => [document.querySelector(s).disabled, document.querySelector(s).value].join("|"), CAP), "false|2.5");
    // the search knows the card
    await closeSetup();
    await desk.palette("slippage cap");
    assert.ok((await desk.paletteRows()).some((row) => /Flatten Slippage Cap/.test(row.text)), "the palette finds it by its name");
    await desk.key("Escape");
    // every word of the card is whole, nothing overlaps
    await openRisk();
    await desk.page.evaluate(() => document.querySelector('[data-setup-control="flatten-cap"]').scrollIntoView({ block: "center" }));
    await desk.settled();
    const whole = await desk.page.evaluate(() => [...document.querySelectorAll('[data-setup-control="flatten-cap"] button, [data-setup-control="flatten-cap"] input, [data-setup-control="flatten-cap"] p, [data-setup-control="flatten-cap"] h3')].filter((el) => el.scrollWidth > el.clientWidth + 0.5).map((el) => el.textContent.trim().slice(0, 40)));
    assert.deepEqual(whole, [], "nothing in the card is cut");
    await desk.probe(`the Flatten Slippage Cap card at ${width}x${height}`, "[data-setup]");
    assert.deepEqual(errors(), []);
  });
}

test("a cap outside 0.1 to 10 % is refused in the card and never sent; the core refuses it in the same words", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  await openRisk();
  await desk.clearRequests();
  for (const text of ["11", "10.01", "0.05", "0", "-1", "abc"]) {
    await desk.typeInto(CAP, text);
    await desk.page.waitFor((s) => document.querySelector(s).getAttribute("aria-invalid") === "true", { args: [CAP], what: `${text} refused` });
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll('[data-setup-control="flatten-cap"] .text-ask')].map((el) => el.textContent.trim()).join("|")), "0.1 to 10 %", `"${text}" is refused with the range`);
  }
  // an empty field is refused too; nothing was sent for any of them, and the core still holds 3
  await desk.typeInto(CAP, "");
  await desk.page.waitFor((s) => document.querySelector(s).getAttribute("aria-invalid") === "true", { args: [CAP], what: "empty refused" });
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.deepEqual(await configCalls(), [], "no request for a cap the core would refuse");
  assert.equal((await flatten()).slippage_cap_pct, 3);
  // a value in range clears the message and is sent
  await desk.typeInto(CAP, "0.1");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten/config" && r.method === "POST" && r.ok), { what: "0.1 sent" });
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll('[data-setup-control="flatten-cap"] .text-ask').length), 0);
  assert.deepEqual((await configCalls()).map((r) => r.body), [{ slippage_cap_pct: 0.1 }]);
  await desk.typeInto(CAP, "10");
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/flatten/config" && r.method === "POST" && r.ok).length === 2, { what: "10 sent" });
  assert.equal((await flatten()).slippage_cap_pct, 10);
  // the core's own refusal, as the page would show it
  const refused = await desk.page.evaluate(() => {
    try {
      return Promise.resolve(window.__KERF_SANDBOX__.post("/api/flatten/config", { slippage_cap_pct: 11 })).then(() => null, (e) => String(e.message ?? e));
    } catch (e) {
      return String(e.message ?? e);
    }
  });
  assert.equal(refused, "the Flatten Slippage Cap is 0.1-10 % of the touch");
  assert.deepEqual(errors().filter((e) => !/api\/flatten\/config|Flatten Slippage Cap/.test(e)), []);
});

for (const [width, height] of SIZES) {
  test(`${width}x${height}: a thin book leaves a residual: RESIDUAL POSITION REMAINS with the exact size and about what it is worth, the header does not move, FORCE FLATTEN (10% CAP) closes it with one click`, { skip }, async () => {
    await desk.open({ width, height });
    // nothing is drawn while there is no residual: not with positions open either
    assert.equal(await alertBox(), null, "no alert normally");
    await holdPositions();
    assert.equal(await alertBox(), null, "no alert with positions open");
    const quiet = await headerBox();
    assert.equal(quiet.overflow, false);
    assert.ok(quiet.savings && quiet.savings[2], `the Desk Health button (where the fee savings are) is on screen: ${quiet.savings}`);
    // a deep book: FLATTEN ALL from the header closes everything in one round, no alert
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().setThinBook(false));
    await pressFlattenAll();
    assert.equal((await desk.state()).positions.length, 0);
    assert.equal(await alertBox(), null, "a deep book leaves nothing: no alert");
    assert.equal((await flatten()).last.state, "flat");
    // a thin book: the same press leaves a part of each position, and the strip says what and how much
    await holdPositions();
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().setThinBook(true, 0.4));
    await pressFlattenAll();
    await desk.page.waitFor(() => document.querySelector("[data-residual-alert]") !== null, { what: "the residual alert" });
    const left = (await desk.state()).positions.map((p) => ({ coin: p.coin, szi: p.szi }));
    assert.equal(left.length, 2, "a part of both positions is left");
    const shown = await alertBox();
    assert.equal(shown.title, "Residual position remains");
    assert.equal(shown.role, "alert");
    assert.equal(shown.button, "FORCE FLATTEN (10% CAP)");
    const byCoin = (a, b) => a[0].localeCompare(b[0]);
    assert.deepEqual(
      shown.rows.map((r) => [r.coin, Number(r.size)]).sort(byCoin),
      left.map((p) => [p.coin, Number(p.szi)]).sort(byCoin),
      "the exact size the account holds, coin by coin",
    );
    for (const row of shown.rows) {
      assert.match(row.usd, /^~\$[\d,]+$/, `${row.coin}: about what it is worth`);
      assert.equal(row.unconfirmed, false);
      assert.match(row.text, new RegExp(`${Number(row.size) < 0 ? "short" : "long"}`), `${row.coin}: the side in words`);
    }
    assert.match(shown.text, /The book did not take it within 3 % of the price at the press./);
    assert.ok(/^rgba?\(/.test(shown.red) && Number(shown.red.match(/\d+/g)[0]) > 170, `the banner is the red one: ${shown.red}`);
    // it fits: whole, on screen, one or two lines, the button in the window, and the header is exactly where it was
    assert.equal(shown.whole, true);
    assert.equal(shown.inside, true, "the button is inside the window");
    assert.ok(shown.height <= 64, `${shown.height}px tall`);
    const loud = await headerBox();
    // the readout's own width follows its number: its right edge is what stays put
    assert.deepEqual([loud.height, loud.overflow, loud.savings[1], loud.savings[2]], [quiet.height, quiet.overflow, quiet.savings[1], quiet.savings[2]], "the header did not move and the Desk Health button is where it was");
    await desk.settled();
    await desk.probe(`the residual alert at ${width}x${height}`);
    // the account could not be read after the last round: the position is "as last seen"
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" && message.flatten ? { ...message, flatten: { ...message.flatten, residual: message.flatten.residual.map((row) => ({ ...row, confirmed: false })) } } : message);
    });
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-residual-unconfirmed]") !== null, { what: "as last seen" });
    const unconfirmed = await alertBox();
    assert.ok(unconfirmed.rows.every((r) => r.unconfirmed && /as last seen$/.test(r.text)), JSON.stringify(unconfirmed.rows));
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangle = null;
    });
    await desk.run(2);
    // FORCE FLATTEN: one click, one request, the positions are closed and the alert is gone
    await desk.clearRequests();
    await desk.press("^FORCE FLATTEN \\(10% CAP\\)$", "[data-residual-alert]");
    await desk.page.waitFor(() => document.querySelector("[data-residual-alert]") === null, { what: "the alert to go" });
    assert.deepEqual((await desk.requests("/api/flatten/force")).map((r) => [r.method, r.body, r.ok]), [["POST", {}, true]], "one request");
    assert.equal((await desk.state()).positions.length, 0);
    const after = await flatten();
    assert.deepEqual([after.residual, after.last.reason, after.last.state], [[], "FORCE FLATTEN", "flat"]);
    assert.match(await desk.page.evaluate(() => document.body.innerText), /FORCE FLATTEN: closing 2 positions with reduce-only IOC orders capped at 10 % of the touch/);
    const back = await headerBox();
    assert.deepEqual([back.height, back.mainTop], [quiet.height, quiet.mainTop], "and the page is where it was before the alert");
    assert.deepEqual(errors(), []);
  });
}

test("a refused FORCE FLATTEN is said in the strip, in the core's words, and the alert stays until the residual is gone", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  // the page is told of a residual the account no longer has: the core answers "nothing to force"
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? { ...message, flatten: { ...message.flatten, residual: [{ coin: "HYPE", szi: "12.5", usd: 800, confirmed: true }], residual_ms: Date.now(), residual_cap_pct: 3 } } : message);
  });
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelector("[data-residual-alert]") !== null, { what: "the alert" });
  const shown = await alertBox();
  assert.deepEqual(shown.rows.map((r) => [r.coin, r.size, r.usd]), [["HYPE", "12.5", "~$800"]]);
  await desk.press("^FORCE FLATTEN \\(10% CAP\\)$", "[data-residual-alert]");
  await desk.page.waitFor(() => document.querySelector("[data-residual-error]") !== null, { what: "the refusal in the strip" });
  const refused = await alertBox();
  assert.equal(refused.error, "no position is open: nothing to force");
  assert.equal(refused.buttonDisabled, false, "the button is back for another try");
  assert.equal(refused.title, "Residual position remains", "the alert stays: the page does not decide the residual is gone");
  assert.equal(refused.whole && refused.inside, true);
  await desk.probe("the refused FORCE FLATTEN at 1280x720");
  // the residual empties: the alert and its message go
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelector("[data-residual-alert]") === null, { what: "the alert to go when the residual is empty" });
  assert.deepEqual(errors().filter((e) => !/api\/flatten\/force|nothing to force/.test(e)), []);
});
