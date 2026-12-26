// v1.2.3 (design review DR-14): Setup > Account & Mode said the same thing twice - a card "Connect your wallet" with the wizard's button, and two cards down "Connect your Hyperliquid
// account" with two more connect buttons - three connect buttons, two headings, and a lime button that was disabled in an olive that read as another colour. With no account the tab
// has ONE entry card now: its heading, the wizard's button, the one quiet line of what KERF is, a fold with the two ways that are not the wizard (a browser wallet in one click, a
// pasted public address), and its foot (only the public address is needed, Explore in PAPER Mode). The fold is shut where a wallet is at hand (the wizard is the way) and open where
// none is (the address is the way). A disabled primary is the flat disabled button, not a dimmed lime. The one door to LIVE is not touched (tests/v123-first-run.test.mjs and the
// wizard tests hold it). Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { Context } from "./v123-audit-run.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-setup-entry");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1920, 1080],
];
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));

/** the desk as a real one (not the sandbox), with the page's own wallet or the desk's own window: `place` is "native" (a wallet is at hand: the wizard is the way) or "none" */
async function open(size, place) {
  await desk.open({ width: size[0], height: size[1], labs: false });
  const c = new Context(desk, { id: "entry" }, size, 1, [], null);
  await c.gotIt();
  await desk.asRealDesk();
  if (place === "native") {
    await desk.page.evaluate(() => {
      const box = window.__KERF_SANDBOX__;
      const was = box.mangle;
      box.mangle = (message) => {
        const out = was ? was(message) : message;
        return out.t === "hello" ? { ...out, window: { ...(out.window ?? {}), shown: "native" } } : out;
      };
      const core = box.desk();
      core.send(core.hello());
    });
    await desk.frame();
  }
  await c.openSetup();
  await c.setupLevel("basic");
  await c.setupTab("account");
  await desk.page.waitFor(() => document.querySelector("[data-wizard-card]") !== null, { what: "the entry card" });
  await desk.settled();
  return c;
}

const look = () =>
  desk.page.evaluate(() => {
    const tab = document.querySelector("[data-setup-tab=account]");
    const shown = (el) => el.offsetParent !== null && el.getBoundingClientRect().width > 0;
    const cards = [...tab.querySelectorAll("[data-wizard-card]")];
    const lime = [...tab.querySelectorAll(".btn-lime")].filter(shown).map((b) => ({ text: b.textContent.trim(), disabled: b.disabled }));
    const headings = [...tab.querySelectorAll("[data-setting-name], [data-step-heading]")].filter(shown).map((h) => h.textContent.trim());
    const card = cards[0];
    return {
      cards: cards.length,
      firstCard: card === tab.querySelector(".set-card"),
      wizardButtons: [...tab.querySelectorAll("[data-open-wizard]")].filter(shown).length,
      wizardLime: card?.querySelector("[data-open-wizard]")?.classList.contains("btn-lime") ?? null,
      buttonsInCard: [...(card?.querySelectorAll("button") ?? [])].filter(shown).map((b) => b.textContent.replace(/^\s*▸/, "").trim().replace(/\s+/g, " ")),
      headings,
      lime,
      foldOpen: card?.querySelector("[data-manual-way]")?.dataset.manualOpen ?? null,
      addressField: Boolean(card?.querySelector("[data-address-field]") && shown(card.querySelector("[data-address-field]"))),
      keyStays: Boolean(card?.querySelector("[data-key-stays]") && shown(card.querySelector("[data-key-stays]"))),
      skipPaper: Boolean(card?.querySelector("[data-skip-paper]") && shown(card.querySelector("[data-skip-paper]"))),
      stepPanels: [...tab.querySelectorAll('[data-step="wallet"]')].filter((el) => !el.closest("[data-wizard-card]")).length,
      foldIsStep: card?.querySelector('section[data-step="wallet"][data-manual-way]') !== null,
    };
  });

for (const size of SIZES) {
  test(`${size.join("x")}: a wallet is at hand: one entry card, the wizard's button is the lime one and the only visible button of the card but the fold's, the other ways are folded`, { skip }, async () => {
    await open(size, "native");
    const found = await look();
    assert.equal(found.cards, 1, "one entry card");
    assert.equal(found.firstCard, true, "and it is the first card of the tab");
    assert.equal(found.wizardButtons, 1, "one wizard button");
    assert.equal(found.wizardLime, true, "the wizard's button is the one lime button of the tab");
    assert.deepEqual(found.lime, [{ text: "Open the Connect wallet wizard", disabled: false }]);
    assert.deepEqual(found.buttonsInCard, ["Open the Connect wallet wizard", "Without the wizard: a browser wallet or a public address"], "the buttons of the card: the wizard and the fold's toggle");
    assert.equal(found.foldOpen, "0", "the other ways are folded where a wallet is at hand");
    assert.equal(found.addressField, false, "the address form is not on show");
    assert.equal(found.keyStays || found.skipPaper, false, "the way to go on in Paper is in the fold too (owner 23.12: the wizard, the rest folded)");
    assert.equal(found.stepPanels, 0, "the card of the Wallet step is not drawn a second time: the step is the fold of the entry card");
    assert.equal(found.foldIsStep, true, "and the fold is the section of the selected step");
    assert.equal(found.headings.filter((h) => /connect your (hyperliquid account|wallet)/i.test(h)).length, 1, `one heading that says connect: ${found.headings.join(" | ")}`);
    assert.equal(found.headings.some((h) => /Connect your Hyperliquid account/.test(h)), false);
    assert.deepEqual(errors(), []);
  });

  test(`${size.join("x")}: the fold opens by its button and by a click on the first step; what was typed in it stays when it is folded again`, { skip }, async () => {
    await open(size, "native");
    await desk.page.click(() => document.querySelector("[data-manual-toggle]"));
    await desk.page.waitFor(() => document.querySelector("[data-manual-way]").dataset.manualOpen === "1", { what: "the fold open" });
    const field = "[data-wizard-card] [data-address-field]";
    await desk.page.waitFor((s) => document.querySelector(s)?.offsetParent !== null, { args: [field], what: "the address field" });
    const unfolded = await look();
    assert.equal(unfolded.addressField, true);
    assert.equal(unfolded.keyStays && unfolded.skipPaper, true, "with it: only the public address is needed, and the way to go on in Paper");
    // two ways, both quiet: the wallet's and the address's buttons are graphite, never a second lime
    assert.deepEqual(unfolded.lime.map((b) => b.text), ["Open the Connect wallet wizard"], "still the one lime button");
    await desk.typeInto(field, "0x00000000000000000000000000000000000000c9");
    await desk.page.click(() => document.querySelector("[data-manual-toggle]"));
    await desk.page.waitFor(() => document.querySelector("[data-manual-way]").dataset.manualOpen === "0", { what: "the fold shut" });
    assert.equal((await look()).addressField, false);
    // the step rail's first step opens it again, with the address still there
    await desk.page.click(() => document.querySelector("[data-path-fold] [data-fold-toggle]"));
    await desk.page.click(() => document.querySelector('[data-rail-step="wallet"]'));
    await desk.page.waitFor(() => document.querySelector("[data-manual-way]").dataset.manualOpen === "1", { what: "the fold opened by the rail" });
    assert.equal(await desk.page.evaluate((s) => document.querySelector(s).value, field), "0x00000000000000000000000000000000000000c9", "the address typed is kept");
  });

  test(`${size.join("x")}: no wallet to press: the wizard is the way in; with the other ways unfolded "Use this account" is the one lime button; disabled it is the flat disabled button`, { skip }, async () => {
    await open(size, "none");
    // owner 23.12: one way in at the start, here too (the wizard takes a pasted address)
    const shut = await look();
    assert.equal(shut.foldOpen, "0");
    assert.deepEqual(shut.lime, [{ text: "Open the Connect wallet wizard", disabled: false }]);
    await desk.page.click(() => document.querySelector("[data-manual-toggle]"));
    await desk.settled();
    const found = await look();
    assert.equal(found.cards, 1);
    assert.equal(found.addressField, true);
    assert.equal(found.wizardLime, false, "the form in sight is the way on: the wizard's button is graphite");
    assert.deepEqual(found.lime, [{ text: "Use this account", disabled: true }], "the one lime button, and nothing to use yet");
    // the disabled primary reads as disabled: the flat graphite of any disabled button, not the lime dimmed to an olive
    const colours = await desk.page.evaluate(() => {
      const lime = document.querySelector("[data-setup-tab=account] .btn-lime");
      const plain = document.querySelector("[data-wallet-connect] .btn:not(.btn-lime)") ?? document.querySelector("[data-wizard-card] .btn:not(.btn-lime)");
      const swatch = document.createElement("span");
      swatch.style.cssText = "background:rgb(var(--k-lime));position:fixed;left:-9px;top:-9px;width:1px;height:1px";
      document.body.append(swatch);
      const limeToken = getComputedStyle(swatch).backgroundColor;
      swatch.remove();
      return { limeToken, button: getComputedStyle(lime).backgroundColor, plain: getComputedStyle(plain).backgroundColor, opacity: getComputedStyle(lime).opacity, plainOpacity: getComputedStyle(plain).opacity };
    });
    assert.notEqual(colours.button, colours.limeToken, "not the lime");
    assert.equal(colours.button, "rgb(34, 37, 42)", "v1.3.1: a button that waits is a paler surface than the graphite ones around it");
    assert.notEqual(colours.button, colours.plain);
    // typed whole, it becomes the lime again
    await desk.typeInto("[data-wizard-card] [data-address-field]", "0x00000000000000000000000000000000000000c9");
    await desk.page.waitFor(() => !document.querySelector("[data-setup-tab=account] .btn-lime").disabled, { what: "the button to be pressable", timeout: 10_000 });
    // the colour comes in over a transition of 120 ms: it is waited for
    await desk.page.waitFor(() => {
      const b = document.querySelector("[data-setup-tab=account] .btn-lime");
      const swatch = document.createElement("span");
      swatch.style.cssText = "background:rgb(var(--k-lime));position:fixed;left:-9px;top:-9px;width:1px;height:1px";
      document.body.append(swatch);
      const token = getComputedStyle(swatch).backgroundColor;
      swatch.remove();
      return getComputedStyle(b).backgroundColor === token;
    }, { what: "the pressable button to be the lime" });
    assert.deepEqual(errors(), []);
  });
}
