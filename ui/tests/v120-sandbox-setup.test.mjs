// v1.2.0: Setup on the sandbox is honest.
//   - `SETUP · SANDBOX`: the network strip no longer highlights MAINNET (the sandbox is a simulated core, `hello.sandbox === true`): neither TESTNET nor
//     MAINNET is pressed or highlighted, both are disabled with a title that says why, and a third, highlighted, inert SANDBOX segment says
//     `A simulated core on simulated market data: nothing here reaches Hyperliquid.` On a real desk the strip is exactly as it was.
//   - the fee tier answer of the sandbox carries `simulated: true`: the card prints no volume as if it were an account's and draws no progress bar;
//     it says `Simulated: the sandbox has no account and no real volume. On a real desk this card shows your 14-day volume and tier.` and the rules stay.
//
// In headless Chrome at 1280x720 and 1920x1080, every test fails on any pageerror / console.error.
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { SIMULATED_VOLUME_LINE, makeFeeTierView, volumeLine } from "../src/feeTierRule.ts";
import { skip, startDesk } from "./desk-page.mjs";

// ---- pure ----

test("volumeLine: a simulated answer has no volume to speak of; an account's answer is as it was", () => {
  const M = 1_000_000;
  const real = makeFeeTierView({ vol14d: 3.4 * M, cum: 0, referredBy: null });
  assert.equal(volumeLine(real), "$3.4M traded in the last 14 days; $21.6M more reaches Pro VIP.");
  assert.equal(volumeLine({ ...real, simulated: false }), "$3.4M traded in the last 14 days; $21.6M more reaches Pro VIP.");
  assert.equal(volumeLine({ ...real, simulated: true }), "Simulated: the sandbox has no account and no real volume. On a real desk this card shows your 14-day volume and tier.");
  assert.equal(SIMULATED_VOLUME_LINE, volumeLine({ ...real, simulated: true }));
  assert.doesNotMatch(volumeLine({ ...real, simulated: true }), /\$\d|traded|reaches/);
  // even with no volume read at all
  assert.equal(volumeLine({ ...real, vol_14d_usd: null, simulated: true }), SIMULATED_VOLUME_LINE);
});

// ---- in the browser ----

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-sandbox-setup");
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
const ADDRESS = "0x00000000000000000000000000000000000000c9";

async function openSetupAccount() {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="account"]'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="network"]') !== null, { what: "the Account & Mode tab" });
  // with no account the network is in the fold "Step by step, and the network" (v1.3.1): opened as a person opens it
  await openFold('[data-fold-toggle="setup-path"]', '[data-setup-control="network"]');
  await desk.settled();
}

/** Opens a fold of the tab by its button, unless what is in it already shows. */
async function openFold(button, inside) {
  if (await desk.page.evaluate((s) => document.querySelector(s)?.getClientRects().length > 0, inside)) return;
  await desk.page.click((s) => document.querySelector(s), button);
  await desk.page.waitFor((s) => document.querySelector(s)?.getClientRects().length > 0, { args: [inside], what: inside });
}

/** the strip as it stands: each segment's words, whether it is pressed, disabled, highlighted, and its title */
const strip = () =>
  desk.page.evaluate(() => {
    const root = document.querySelector('[data-setup-control="network"]');
    const on = getComputedStyle(document.querySelector("[data-setup-title-word]")).color;
    return {
      kind: root.dataset.networkSwitch,
      segments: [...root.querySelectorAll("button")].map((b) => ({
        text: b.textContent.trim(),
        pressed: b.getAttribute("aria-pressed"),
        disabled: b.disabled,
        ariaDisabled: b.getAttribute("aria-disabled"),
        highlighted: /\bseg-on\b/.test(b.className) || /amber/.test(b.className),
        title: b.title,
        box: (({ left, right, top, bottom }) => ({ left, right, top, bottom }))(b.getBoundingClientRect()),
      })),
      group: root.querySelector("[role=group]")?.getAttribute("aria-label"),
      whole: root.scrollWidth <= root.clientWidth + 1 && root.getBoundingClientRect().right <= innerWidth,
      title: document.querySelector("[data-setup-title-word]").textContent.trim(),
      on,
    };
  });

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: SETUP · SANDBOX: neither TESTNET nor MAINNET is pressed or highlighted, both are disabled with the reason, a third highlighted inert SANDBOX segment stands there`, { skip }, async () => {
    await desk.open({ width, height });
    await GOT_IT();
    await openSetupAccount();
    const found = await strip();
    assert.equal(found.title, "Sandbox", "the title of Setup says Sandbox");
    assert.equal(found.kind, "sandbox");
    assert.equal(found.group, "Network");
    assert.deepEqual(found.segments.map((s) => s.text.toLowerCase()), ["testnet", "mainnet", "sandbox"]);
    const [testnet, mainnet, sandbox] = found.segments;
    for (const real of [testnet, mainnet]) {
      assert.equal(real.pressed, "false", `${real.text} is not pressed`);
      assert.equal(real.highlighted, false, `${real.text} is not highlighted`);
      assert.equal(real.disabled, true, `${real.text} cannot be pressed`);
      assert.match(real.title, /Not available in the sandbox: it runs a simulated core on simulated market data/, `${real.text}'s title says why`);
    }
    assert.equal(sandbox.pressed, "true");
    assert.equal(sandbox.highlighted, true, "SANDBOX is the highlighted one");
    assert.equal(sandbox.ariaDisabled, "true", "and inert");
    assert.equal(sandbox.title, "A simulated core on simulated market data: nothing here reaches Hyperliquid.");
    assert.equal(found.whole, true, "the strip is whole");
    // the segments sit side by side in one row, none over another
    assert.ok(testnet.box.right <= mainnet.box.left + 1 && mainnet.box.right <= sandbox.box.left + 1, JSON.stringify(found.segments.map((s) => s.box)));
    // nothing is sent when a disabled segment is pressed
    await desk.clearRequests();
    await desk.page.click(() => document.querySelectorAll('[data-setup-control="network"] button')[1]);
    await desk.page.click(() => document.querySelectorAll('[data-setup-control="network"] button')[2]);
    await desk.run(2);
    assert.deepEqual(await desk.requests("/api/session"), [], "no request for a network, none for SANDBOX");
    assert.equal(await desk.exists("[aria-modal=true]:not([data-setup-panel])"), false, "no 'switch to mainnet' question either");
    await desk.probe(`${at} · Setup, Account & Mode on the sandbox`, "[data-setup]");
    await shot(`e-${at}-17-setup-sandbox-network`);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: on a real desk the strip is as it was: TESTNET | MAINNET with the network of the desk pressed, MAINNET amber and asking first`, { skip }, async () => {
    await desk.open({ width, height });
    await GOT_IT();
    await desk.asRealDesk();
    await openSetupAccount();
    const found = await strip();
    assert.equal(found.kind, "mainnet");
    assert.deepEqual(found.segments.map((s) => s.text.toLowerCase()), ["testnet", "mainnet"]);
    assert.deepEqual(found.segments.map((s) => [s.pressed, s.disabled]), [["false", false], ["true", false]]);
    assert.equal(found.segments[1].highlighted, true, "MAINNET is the pressed, amber one");
    assert.match(found.segments[1].title, /^Market data comes from Hyperliquid mainnet\. In Paper orders stay on this computer\./);
    assert.match(found.segments[0].title, /^Switch to Hyperliquid testnet/);
    assert.equal(found.title, "mainnet");
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: the fee tier card of the sandbox prints no volume and draws no bar: it says it is simulated; the rules of the fee stay; a real account's answer still shows both`, { skip }, async () => {
    await desk.open({ width, height });
    await GOT_IT();
    await openSetupAccount();
    // an account is bound through the wizard's own form, so the card is drawn
    await openFold("[data-manual-toggle]", "[data-address-field]");
    await desk.typeInto("[data-address-field]", ADDRESS);
    await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview of the address" });
    await desk.press("^Use this account$", "[data-setup-tab=account]");
    await desk.page.waitFor(() => document.querySelector("[data-fee-tier-card]") !== null, { what: "the fee tier card" });
    await desk.settled();
    const view = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/fee-tier").body.data);
    assert.equal(view.simulated, true, "the sandbox's answer says it is simulated");
    const card = () =>
      desk.page.evaluate(() => {
        const root = document.querySelector("[data-fee-tier-card]");
        return {
          volume: root.querySelector("[data-fee-volume]").innerText.replace(/\s+/g, " ").trim(),
          bar: root.querySelector("[data-fee-scale-bar]") !== null,
          fill: root.querySelector("[data-fee-fill]") !== null,
          progress: root.querySelector("[role=progressbar]") !== null,
          marks: root.querySelectorAll("[data-fee-mark]").length,
          rate: root.querySelector("[data-fee-rate]").innerText.replace(/\s+/g, " ").trim(),
          badge: root.querySelector("[data-fee-tier]").innerText.trim(),
          text: root.innerText.replace(/\s+/g, " "),
          simulated: root.dataset.simulated ?? null,
        };
      });
    let shown = await card();
    assert.equal(shown.volume, "Simulated: the sandbox has no account and no real volume. On a real desk this card shows your 14-day volume and tier.");
    assert.deepEqual([shown.bar, shown.fill, shown.progress, shown.marks], [false, false, false, 0], "no progress bar toward a next tier");
    assert.doesNotMatch(shown.text, /traded in the last 14 days|more reaches|\$3\.4M/, "no volume as if it were an account's");
    assert.equal(shown.simulated, "1");
    assert.match(shown.rate, /^KERF's fee is \d\.\d bps/, "the rate stays");
    // the rules of the fee stay
    await desk.page.click(() => document.querySelector("[data-fee-tier-card] [data-details-toggle]"));
    await desk.page.waitFor(() => document.querySelector("[data-fee-rules]").offsetParent !== null, { what: "the rules" });
    assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[data-fee-rules] li").length), 5, "the five rules");
    await desk.probe(`${at} · the fee tier card on the sandbox`, "[data-setup]");
    await desk.page.evaluate(() => document.querySelector("[data-fee-tier-card]").scrollIntoView({ block: "nearest" }));
    await shot(`e-${at}-18-fee-tier-simulated`);
    // the same card on an answer that is an account's (no flag): the volume line and the bar, as before
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangleAnswer = (p, data) => (p === "/api/fee-tier" && data ? { ...data, simulated: undefined } : undefined);
    });
    await desk.press("^Close$", "[data-setup]");
    await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
    await openSetupAccount();
    await desk.page.waitFor(() => document.querySelector("[data-fee-volume]")?.innerText.includes("traded in the last 14 days"), { what: "an account's volume line" });
    shown = await card();
    assert.match(shown.volume, /^\$3\.4M traded in the last 14 days; \$21\.6M more reaches Pro VIP\.$/);
    assert.deepEqual([shown.bar, shown.fill, shown.progress], [true, true, true], "the bar is drawn for an account's volume");
    assert.equal(shown.simulated, null);
    assert.deepEqual(errors(), [], "no console error");
  });
}
