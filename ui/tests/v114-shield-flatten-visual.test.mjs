// v1.1.4 in headless Chrome on the sandbox, at 1280x720 and 1920x1080:
//   A. The word "Shield" on the trading screen is the Anti-Snipe Shield and nothing else, with an honest state: BOOK ONLY by default,
//      OFF once the feeds are on, DRY (alerts only) with a preset on, ON only once the presets are armed for live. The per-order toggle's
//      readout is "Anti-Snipe ON / OFF" (v1.2.1; "Shield ON" stays on no screen). "Shield ON" is on no screen in the first three states; the chip's click opens Setup on the block.
//   B. FLATTEN ALL with a carry: the question is always a dialog with ONE checkbox, "Unwind spot carry legs (N)" (v1.2.0: the core sells only the
//      spot legs of active KERF carry pairs, never spot outside a pair); while it is off a large red text-only alert says the carry's spot would be
//      left unhedged, ticking the one checkbox removes it and the request carries sell_spot: true. The switch in Setup (Risk & Execution) is the
//      saved default, a request that says nothing (the Instant Flatten key) applies it, and without a carry leg the two-click button and the
//      empty body stay (spot outside a pair, with no short against it, asks nothing).
//
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { press } from "./key-press.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v114-shield");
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
const BLOCK = '[data-setup-control="anti-snipe"]';
const GOT_IT = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));

async function openDesk(size, prefs = {}) {
  const [width, height] = size;
  await desk.open({ width, height, prefs });
  await GOT_IT();
  await desk.mainTab("Smart Maker", "ORDER ENTRY");
  await desk.run(20);
}

const closeSetup = async () => {
  await desk.press("^Close$", "[data-setup]");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
};

/** every Shield chip on the page: where it is, its state and its words, and whether it is whole inside its own row */
const chips = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-shield-chip]")]
      .filter((el) => el.getBoundingClientRect().width > 0)
      .map((el) => {
        const r = el.getBoundingClientRect();
        const row = el.parentElement.getBoundingClientRect();
        // v1.2.0: the Smart Maker form's chip is pinned in the always-visible header of ORDER ENTRY, not down in its Execution group
        const where = el.closest("[data-ticket-header]") ? "ticket-header" : (el.closest("[data-ticket-group]")?.dataset.ticketGroup ?? (el.closest("[data-ready-card]") ? "ready-card" : "other"));
        return { where, state: el.dataset.shieldChip, text: el.textContent.trim(), title: el.title, whole: el.scrollWidth <= el.clientWidth + 1, inRow: r.left >= row.left - 0.5 && r.right <= row.right + 0.5, onScreen: r.left >= 0 && r.right <= innerWidth && r.width > 0 && r.height > 0 };
      }),
  );
/** the places where the page says "Shield ON": its text (any case), its tooltips and labels */
const shieldOnTexts = () =>
  desk.page.evaluate(() => {
    const re = /\bShield\s*ON\b/i;
    const hits = [];
    if (re.test(document.body.textContent ?? "")) hits.push(`text: ${(document.body.textContent.match(/.{0,30}\bShield\s*ON\b.{0,30}/i) ?? [""])[0]}`);
    for (const el of document.querySelectorAll("[title], [aria-label]")) {
      for (const name of ["title", "aria-label"]) if (re.test(el.getAttribute(name) ?? "")) hits.push(`${name}: ${el.getAttribute(name).slice(0, 80)}`);
    }
    return hits;
  });

async function openSetupFromChip() {
  await desk.page.click(() => document.querySelector("[data-ticket-header] [data-shield-chip]"));
  await desk.page.waitFor((block) => document.querySelector("[data-setup]") !== null && document.querySelector(block) !== null, { args: [BLOCK], what: "Setup on the Anti-Snipe block" });
  await desk.run(2);
}

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: Shield is BOOK ONLY by default, OFF with the feeds on, DRY with a preset on, ON only once armed; the per-order readout says Anti-Snipe`, { skip }, async () => {
    await openDesk(size);
    // 1. the sandbox's default: the feeds are off
    let found = await chips();
    const ticket = found.find((c) => c.where === "ticket-header");
    assert.ok(ticket, "ORDER ENTRY has the chip pinned in its header");
    assert.equal(ticket.text, "Shield BOOK ONLY");
    assert.ok(found.length >= 1 && found.every((c) => c.state === "no_feeds" && c.whole && c.inRow && c.onScreen), JSON.stringify(found));
    assert.match(ticket.title, /feeds are off/);
    assert.deepEqual(await shieldOnTexts(), [], "no Shield ON anywhere with the feeds off");
    // v1.2.1: the per-order readout is Anti-Snipe on / off, never Shield ON (the folded Advanced execution row says it)
    await desk.page.evaluate(() => document.querySelector('[data-ticket-group="execution"]').scrollIntoView({ block: "center" }));
    await desk.frame();
    const summary = await desk.text('[data-ticket-group="execution"] [aria-expanded]');
    assert.match(summary, /Anti-Snipe on/);
    assert.doesNotMatch(summary, /\bShield\b/, "the Advanced execution line does not say Shield");
    await shot(`v114-${at}-1-no-feeds`);
    // the other forms say the same
    await desk.press("^Passive TWAP$", "[data-ticket-modes]");
    await desk.page.waitFor(() => document.querySelector('[data-ticket-group="twap-execution"] [data-shield-chip]') !== null, { what: "the TWAP form's chip" });
    found = await chips();
    const twap = found.find((c) => c.where === "twap-execution");
    assert.equal(twap?.text, "Shield BOOK ONLY");
    assert.ok(found.every((c) => c.whole && c.inRow && c.onScreen), JSON.stringify(found));
    // the default way of the TWAP was measured without the shield, so its form starts with it off
    assert.match(await desk.text('[data-ticket-group="twap-execution"] [aria-expanded]'), /Anti-Snipe off/);
    await desk.press("^Smart Maker$", "[data-ticket-modes]");
    await desk.page.waitFor(() => document.querySelector('[data-ticket-group="execution"]') !== null && document.querySelector("[data-ticket-header] [data-shield-chip]") !== null, { what: "the Maker form again" });

    // 2. the chip's click opens Setup, Risk & Execution, on the Anti-Snipe block
    await openSetupFromChip();
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-setup-tab]")?.dataset.setupTab), "risk", "the Risk & Execution tab");
    assert.equal(await desk.exists(BLOCK), true);
    const inView = await desk.page.evaluate((block) => {
      const r = document.querySelector(block).getBoundingClientRect();
      const body = document.querySelector("[data-setup-body]").getBoundingClientRect();
      return r.top < body.bottom && r.bottom > body.top;
    }, BLOCK);
    assert.equal(inView, true, "the block is on screen");
    await shot(`v114-${at}-2-setup-from-chip`);

    // 3. the feeds on (the consent dialog), no preset on: OFF
    await desk.press("^Turn on market feeds$", BLOCK);
    await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") !== null, { what: "the consent dialog" });
    await desk.page.click(() => document.querySelector("[data-consent-enable]"));
    await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") === null, { what: "the dialog closed" });
    await desk.run(4);
    await desk.page.waitFor(() => document.querySelector("[data-shield-chip]")?.dataset.shieldChip === "off", { what: "Shield OFF" });
    assert.deepEqual(await shieldOnTexts(), [], "feeds on, nothing enabled: no Shield ON");

    // 4. a preset on: DRY, alerts only
    await desk.press("BTC shock \\(Binance\\): OFF", `${BLOCK} [data-snipe-preset="btc-shock"]`);
    await desk.page.waitFor(() => document.querySelector("[data-shield-chip]")?.dataset.shieldChip === "dry", { what: "Shield DRY" });
    await closeSetup();
    await desk.page.evaluate(() => document.querySelector('[data-ticket-group="execution"]').scrollIntoView({ block: "center" }));
    await desk.frame();
    found = await chips();
    assert.ok(found.length >= 1 && found.every((c) => c.state === "dry" && c.text === "Shield DRY (alerts only)" && c.whole && c.inRow && c.onScreen), JSON.stringify(found));
    // v1.2.0: the tooltip is the core's own reason (the sandbox's core judges the Shield), then the leader lines, then where the click goes
    assert.match(found[0].title, /no rule is armed for a live desk: there the rules would only alert/);
    assert.deepEqual(await shieldOnTexts(), [], "a preset on but not armed: still no Shield ON");
    await shot(`v114-${at}-3-dry`);

    // 5. armed for a live desk: ON
    await openSetupFromChip();
    await desk.press("Anti-Snipe presets armed for live: OFF", BLOCK);
    await desk.page.waitFor(() => document.querySelector("[data-shield-chip]")?.dataset.shieldChip === "on", { what: "Shield ON", timeout: 10_000 });
    await closeSetup();
    await desk.page.evaluate(() => document.querySelector('[data-ticket-group="execution"]').scrollIntoView({ block: "center" }));
    await desk.frame();
    found = await chips();
    assert.ok(found.length >= 1 && found.every((c) => c.state === "on" && c.text === "Shield ON" && c.whole && c.inRow && c.onScreen), JSON.stringify(found));
    assert.match(found[0].title, /on and armed for live/);
    await shot(`v114-${at}-4-on`);

    // 6. armed but nothing on (the preset switched off, its rule keeps the LIVE switch): OFF, never ON
    await openSetupFromChip();
    await desk.press("BTC shock \\(Binance\\): ON", `${BLOCK} [data-snipe-preset="btc-shock"]`);
    await desk.page.waitFor(() => document.querySelector("[data-shield-chip]")?.dataset.shieldChip === "off", { what: "Shield OFF with the rule armed but off" });
    assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/rules").body.data.rules.some((r) => r.live && !r.enabled)), true, "the rule is armed and off");
    await closeSetup();
    assert.deepEqual(await shieldOnTexts(), [], "armed, nothing on: no Shield ON");
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: Pairs and the ready card print the chip next to the Anti-Snipe readout, whole`, { skip }, async () => {
    await openDesk(size);
    await desk.mainTab("Pairs / Spread", "PAIR ENTRY");
    await desk.run(10);
    await desk.page.waitFor(() => document.querySelector('[data-ticket-group="pairs-execution"] [data-shield-chip]') !== null, { what: "the Pairs form's chip" });
    let found = await chips();
    assert.ok(found.some((c) => c.where === "pairs-execution"), "the entry form's Execution group has it");
    assert.ok(found.every((c) => c.state === "no_feeds" && c.text === "Shield BOOK ONLY" && c.whole && c.inRow && c.onScreen), JSON.stringify(found));
    assert.match(await desk.text('[data-ticket-group="pairs-execution"] [aria-expanded]'), /Anti-Snipe (ON|OFF)/);
    assert.doesNotMatch(await desk.text('[data-ticket-group="pairs-execution"] [aria-expanded]'), /\bShield\b/);
    // the card that stands for the pair before it runs says it too ("Anti-Snipe ON" and the chip on the exits line)
    const ready = await desk.page.evaluate(() => {
      const card = [...document.querySelectorAll("main section")].find((s) => /ready to execute/i.test(s.querySelector(".panel-title")?.textContent ?? ""));
      if (!card) return null;
      const chip = card.querySelector("[data-shield-chip]");
      const row = chip?.parentElement.getBoundingClientRect();
      const r = chip?.getBoundingClientRect();
      return { text: card.innerText.replace(/\s+/g, " "), chip: chip?.textContent.trim() ?? null, whole: !chip || (r.left >= row.left - 0.5 && r.right <= row.right + 0.5 && chip.scrollWidth <= chip.clientWidth + 1) };
    });
    if (ready) {
      assert.match(ready.text, /Anti-Snipe (ON|OFF)/);
      assert.equal(ready.chip, "Shield BOOK ONLY");
      assert.equal(ready.whole, true);
      assert.doesNotMatch(ready.text.replace(/Shield BOOK ONLY/gi, ""), /\bShield\b/, "the card says Shield only in the chip");
    }
    assert.deepEqual(await shieldOnTexts(), []);
    await shot(`v114-${at}-5-pairs`);
    // the Smart Maker's ready card
    await desk.mainTab("Smart Maker", "ORDER ENTRY");
    await desk.run(6);
    const maker = await desk.page.evaluate(() => {
      const card = document.querySelector("[data-ready-card]");
      if (!card) return null;
      const chip = card.querySelector("[data-shield-chip]");
      const r = chip?.getBoundingClientRect();
      const row = chip?.parentElement.getBoundingClientRect();
      return { text: card.innerText.replace(/\s+/g, " "), chip: chip?.textContent.trim() ?? null, whole: !chip || (r.left >= row.left - 0.5 && r.right <= row.right + 0.5 && chip.scrollWidth <= chip.clientWidth + 1) };
    });
    if (maker) {
      assert.match(maker.text, /Anti-Snipe (on|off)/);
      assert.equal(maker.chip, "Shield BOOK ONLY");
      assert.equal(maker.whole, true);
    }
    assert.deepEqual(errors(), [], "no console error");
  });
}

// ---- B. FLATTEN ALL and the spot of a carry ----

const WARNING = 'ACTIVE CARRY: closing the perps alone leaves 1 spot leg unhedged. Tick "Unwind spot carry legs" above to sell it too.';
const DIALOG = '[role="dialog"][aria-label="Flatten all"]';
const flattenView = () => desk.page.evaluate(() => JSON.parse(JSON.stringify(window.__KERF_SANDBOX__.desk().state().flatten)));
const holdings = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().inspect().holdings);
const bodies = async (route) => (await desk.requests(route)).filter((r) => r.method === "POST").map((r) => r.body);

/** a carry on HYPE/USDC and its perp, opened on the sandbox's core, with the clock run until the legs are filled */
async function openCarry() {
  await desk.post("/api/pairs/start", { leg_a: "@107", leg_b: "HYPE", usd_per_leg: 1000, kind: "carry" });
  await desk.run(300);
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().pairs.some((p) => p.config.kind === "carry" && p.state === "open"), { what: "the carry open", timeout: 15_000 });
  await desk.frame();
}

async function openSetupRisk(control) {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="risk"]'));
  await desk.page.waitFor((c) => document.querySelector(`[data-setup-control="${c}"]`) !== null, { args: [control], what: `the ${control} card` });
  await desk.run(2);
}

const dialogBox = () =>
  desk.page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const warning = el.querySelector("[data-flatten-spot-warning]");
    const body = el.querySelector("p")?.parentElement;
    const buttons = [...el.querySelectorAll("button")].map((b) => b.getBoundingClientRect());
    const w = warning?.getBoundingClientRect();
    const title = warning?.querySelector("p");
    const bodyFont = parseFloat(getComputedStyle(body).fontSize);
    return {
      text: el.innerText.replace(/\s+/g, " ").trim(),
      inside: r.top >= 0 && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
      buttonsInside: buttons.every((b) => b.top >= r.top && b.bottom <= r.bottom && b.left >= r.left && b.right <= r.right),
      whole: el.scrollWidth <= el.clientWidth + 0.5,
      unwind: el.querySelector("[data-flatten-unwind-spot]")?.checked ?? null,
      checkboxes: el.querySelectorAll('input[type="checkbox"]').length,
      warning: warning
        ? {
            text: title.textContent.trim(),
            // v1.2.0: the alert has no control of its own: the one checkbox stands above it
            include: warning.querySelector("input, label, button") !== null,
            color: getComputedStyle(title).color,
            border: getComputedStyle(warning).borderTopColor,
            borderWidth: parseFloat(getComputedStyle(warning).borderTopWidth),
            font: parseFloat(getComputedStyle(title).fontSize),
            bold: Number(getComputedStyle(title).fontWeight) >= 600,
            bodyFont,
            whole: warning.scrollWidth <= warning.clientWidth + 0.5 && w.left >= r.left && w.right <= r.right,
          }
        : null,
    };
  }, DIALOG);

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: with a carry open FLATTEN ALL is always the dialog; with Unwind spot carry legs off it shows the red warning, one click includes the spot and the request says sell_spot: true`, { skip }, async () => {
    await openDesk(size);
    await openCarry();
    // the header's button is the dialog's door, never the plain "Confirm flatten?" button
    await desk.press("^Flatten all$", "header");
    await desk.page.waitFor((sel) => document.querySelector(sel) !== null, { args: [DIALOG], what: "the dialog" });
    assert.equal(await desk.has("^Confirm flatten\\?$", "header"), false, "no plain two-click button while a carry holds a leg");
    let box = await dialogBox();
    assert.equal(box.unwind, true, "the saved default is on: the box starts checked");
    assert.equal(box.warning, null, "checked: no warning");
    assert.equal(box.checkboxes, 1, "exactly one checkbox");
    assert.match(box.text, /Unwind spot carry legs \(1\)/);
    assert.match(box.text, /capped IOC order \(no builder fee\)/);
    assert.equal(box.inside && box.buttonsInside && box.whole, true, JSON.stringify(box));
    await shot(`v114-${at}-6-dialog-on`);
    await desk.press("^Cancel$", DIALOG);
    await desk.page.waitFor(() => document.querySelector('[role="dialog"]') === null, { what: "the dialog closed" });
    assert.deepEqual(await bodies("/api/flatten-all"), [], "cancel sends nothing");

    // the saved default off, in Setup: the switch round-trips through the core
    await desk.clearRequests();
    await openSetupRisk("flatten-unwind-spot");
    const card = '[data-setup-control="flatten-unwind-spot"]';
    assert.match(await desk.text(`${card} [data-setting-name]`), /^Unwind spot carry legs$/);
    assert.match(await desk.text(`${card} [data-setting-hint]`), /FLATTEN ALL also sells the spot legs of Cash & Carry pairs opened in KERF \(capped IOC, no builder fee\)\. Spot you hold outside a pair is never sold\./);
    const sw = () => desk.page.evaluate((c) => document.querySelector(`${c} [role="switch"]`).getAttribute("aria-checked"), card);
    assert.equal(await sw(), "true");
    await desk.page.click((c) => document.querySelector(`${c} [role="switch"]`), card);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().flatten.unwind_spot === false, { what: "the core keeps it off" });
    await desk.run(2);
    assert.equal(await sw(), "false");
    assert.deepEqual(await bodies("/api/flatten/config"), [{ unwind_spot: false }]);
    assert.equal((await flattenView()).unwind_spot, false);
    // it is a Basic setting beside the others of FLATTEN ALL, and whole
    assert.equal(await desk.page.evaluate((c) => document.querySelector(c).closest("[data-setup-group]").dataset.setupGroup, card), "safety");
    await desk.page.evaluate((c) => document.querySelector(c).scrollIntoView({ block: "center" }), card);
    await desk.frame();
    const whole = await desk.page.evaluate((c) => {
      const el = document.querySelector(c);
      const r = el.getBoundingClientRect();
      const body = document.querySelector("[data-setup-body]").getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth + 0.5 && r.left >= body.left && r.right <= body.right && r.top >= body.top - 1 && r.bottom <= body.bottom + 1;
    }, card);
    assert.equal(whole, true, "the card is whole in Setup");
    await shot(`v114-${at}-7-setup-switch`);
    await closeSetup();

    // the dialog now starts unchecked, with the red warning
    await desk.press("^Flatten all$", "header");
    await desk.page.waitFor((sel) => document.querySelector(sel) !== null, { args: [DIALOG], what: "the dialog" });
    box = await dialogBox();
    assert.equal(box.unwind, false, "the box starts as the saved default");
    assert.ok(box.warning, "unchecked: the red warning");
    assert.equal(box.warning.text, WARNING, "the exact words");
    assert.equal(box.warning.include, false, "text only: no checkbox, label or button in the alert");
    assert.equal(box.checkboxes, 1, "exactly one checkbox, with the warning too");
    // red text on a red tint is the palette's lighter red (v1.2.1: it reads at AA there); the frame is the full red
    assert.match(box.warning.color, /^rgb\((236, 97, 107|245, 141, 149)\)$/, "red text");
    assert.match(box.warning.border, /^rgb\(236, 97, 107\)$/, "red border");
    assert.ok(box.warning.borderWidth >= 2, "a heavy frame");
    assert.ok(box.warning.font >= box.warning.bodyFont + 3 && box.warning.bold, `clearly bigger than the body text: ${box.warning.font}px against ${box.warning.bodyFont}px`);
    assert.equal(box.inside && box.buttonsInside && box.whole && box.warning.whole, true, `nothing cut off: ${JSON.stringify(box)}`);
    await shot(`v114-${at}-8-dialog-warning`);
    // one click on the one checkbox: the warning is gone and the option is checked
    await desk.page.click(() => document.querySelector("[data-flatten-unwind-spot]"));
    await desk.frame();
    box = await dialogBox();
    assert.equal(box.warning, null, "the warning disappears");
    assert.equal(box.unwind, true, "the option is checked");
    assert.match(box.text, /The spot leg is sold with a capped IOC order/);
    // and unchecking the option brings it back
    await desk.page.click(() => document.querySelector("[data-flatten-unwind-spot]"));
    await desk.frame();
    assert.ok((await dialogBox()).warning, "unchecked again: the warning is back");
    await desk.page.click(() => document.querySelector("[data-flatten-unwind-spot]"));
    await desk.frame();
    // confirm: the request says sell_spot: true; the spot is sold
    assert.ok((await holdings()).HYPE > 0, "the spot leg is held");
    await desk.clearRequests();
    await desk.press("^Flatten all$", DIALOG);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "FLATTEN ALL sent" });
    assert.deepEqual(await bodies("/api/flatten-all"), [{ sell_spot: true }]);
    await desk.run(40);
    assert.equal((await holdings()).HYPE ?? 0, 0, "the spot leg is sold");
    const toast = await desk.page.evaluate(() => document.querySelector('[role="status"]')?.innerText.replace(/\s+/g, " ") ?? "");
    assert.match(toast, /Flatten all: .*closing every position \(reduce-only\), selling 1 spot leg/);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: with the option off and left off the request says sell_spot: false and the spot stays; the Instant Flatten key sends no choice and the saved default applies`, { skip }, async () => {
    await openDesk(size, { "kerf.hotkeys": "on" });
    await openCarry();
    // the saved default off
    await desk.post("/api/flatten/config", { unwind_spot: false });
    await desk.run(2);
    assert.equal((await flattenView()).unwind_spot, false);
    await desk.clearRequests();
    await desk.press("^Flatten all$", "header");
    await desk.page.waitFor((sel) => document.querySelector(sel) !== null, { args: [DIALOG], what: "the dialog" });
    assert.equal((await dialogBox()).warning?.text, WARNING);
    await desk.press("^Flatten all$", DIALOG);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "FLATTEN ALL sent" });
    assert.deepEqual(await bodies("/api/flatten-all"), [{ sell_spot: false }]);
    await desk.run(40);
    assert.ok((await holdings()).HYPE > 0, "the spot stays in the wallet, as asked");
    assert.match(await desk.page.evaluate(() => document.querySelector('[role="status"]')?.innerText.replace(/\s+/g, " ") ?? ""), /keeping the spot: it stays in your wallet/);
    // v1.2.0: the spot the closed carry left in the wallet is held outside any KERF pair and no perp short stands against it (the new perp is a long):
    // the core would sell none of it and has nothing to warn about, so FLATTEN ALL is the plain two-click button
    await desk.dismissToasts();
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 500 });
    await desk.run(6);
    await desk.press("^Flatten all$", "header");
    await desk.page.waitFor(() => [...document.querySelectorAll("header button")].some((b) => /confirm flatten\?/i.test(b.textContent)), { what: "the button's own question" });
    assert.equal(await desk.exists('[role="dialog"]'), false, "spot outside a pair with no short against it: no dialog");
    // the first press only arms it: three seconds and it is the plain button again
    await desk.page.waitFor(() => ![...document.querySelectorAll("header button")].some((b) => /confirm flatten\?/i.test(b.textContent)), { timeout: 8000, what: "the arming lapsed" });

    // Instant Flatten: the key sends no choice: the core applies the saved default (off: the spot stays)
    await openSetupRisk("instant-flatten");
    await desk.page.click(() => document.querySelector('[data-setup-control="instant-flatten"] [role="switch"]'));
    await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.trading?.instant_flatten === true, { what: "Instant Flatten saved" });
    await closeSetup();
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 500 });
    await desk.run(6);
    await desk.clearRequests();
    await press(desk, "Ctrl+Shift+F");
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "FLATTEN ALL sent by the key" });
    assert.deepEqual(await bodies("/api/flatten-all"), [{}], "the key says nothing about the spot");
    assert.equal(await desk.exists('[role="dialog"]'), false, "no dialog");
    await desk.run(40);
    assert.ok((await holdings()).HYPE > 0, "the saved default (off) kept the spot");
    // the default on: the same key sells it
    await desk.post("/api/flatten/config", { unwind_spot: true });
    await desk.run(2);
    await desk.dismissToasts();
    await desk.clearRequests();
    await press(desk, "Ctrl+Shift+F");
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "FLATTEN ALL sent by the key again" });
    assert.deepEqual(await bodies("/api/flatten-all"), [{}]);
    await desk.run(40);
    // v1.2.0: this spot is held outside any KERF pair (no carry is open), so FLATTEN ALL never sells it, whatever the saved default says
    assert.ok((await holdings()).HYPE > 0, "the saved default (on) sells only the spot legs of active carry pairs: spot outside a pair stays");
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: without spot FLATTEN ALL is the plain two-click button and sends an empty body`, { skip }, async () => {
    await openDesk(size);
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 3000 });
    await desk.run(6);
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.desk().state().positions.some((p) => p.coin === "HYPE"), { what: "a perp position" });
    await desk.clearRequests();
    await desk.press("^Flatten all$", "header");
    await desk.page.waitFor(() => [...document.querySelectorAll("header button")].some((b) => /confirm flatten\?/i.test(b.textContent)), { what: "the button's own question" });
    assert.equal(await desk.exists('[role="dialog"]'), false, "no dialog without spot");
    assert.deepEqual(await bodies("/api/flatten-all"), []);
    await desk.press("^Confirm flatten\\?$", "header");
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "FLATTEN ALL sent" });
    assert.deepEqual(await bodies("/api/flatten-all"), [{}]);
    assert.deepEqual(errors(), [], "no console error");
  });
}
