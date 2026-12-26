// The first screen of Setup (Account & Mode, Basic) at 1280x720, 1440x900 and 1920x1080, in every state a person meets:
// no account, an address typed, a look-up that timed out, an account connected, the agent not approved yet, a refused
// address, LIVE, Advanced, and Feeds & MCP with the consent dialog. In each: nothing clipped or overlapping, no sideways
// scroll, no console error, the value strip on one line, exactly one primary (lime) button on the step that is next, body
// text in sentence case (no capitals but the status and network words), no box with a border inside a box with a border, and
// no tick next to a cross. Set KERF_SHOTS=<folder> to also save a PNG of each state (the folder is made).
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

const SIZES = [
  [1280, 720],
  [1440, 900],
  [1920, 1080],
];
const SETUP = "[data-setup]";
const ADDRESS = "0x00000000000000000000000000000000000000c9";
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("setup-first-screen");
});

after(async () => {
  await desk?.stop();
});

const openSetup = async () => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")) && Boolean(document.querySelector("[data-setup-tab=account]")), { what: "Setup on Account & Mode" });
  await desk.unfoldAccount();
};
const tell = async (patch) => {
  await desk.page.evaluate((over) => {
    const sandbox = window.__KERF_SANDBOX__;
    sandbox.mangle = over === null ? null : (message) => (message.t === "hello" ? { ...message, ...over, builder: { ...message.builder, ...(over.builder ?? {}) } } : message);
    const d = sandbox.desk();
    d.send(d.hello());
  }, patch);
  await desk.run(2);
};
const useAccount = async () => {
  await desk.typeInto("[data-address-field]", ADDRESS);
  await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview" });
  await desk.press("^Use this account$", "[data-setup-tab=account]");
  await desk.page.waitFor(() => document.querySelector("[data-setup-tab=account]")?.dataset.wizardCurrent === "live", { what: "step 3" });
  await desk.frame();
};
const showStep = async (id) => {
  await desk.page.click((i) => document.querySelector(`[data-rail-step="${i}"]`), id);
  await desk.page.waitFor((i) => document.querySelector("[data-setup-tab=account] section[data-step]")?.dataset.step === i, { args: [id], what: `step ${id}` });
  await desk.frame();
};
const level = async (value) => {
  await desk.page.click((v) => document.querySelector(`[data-setup] [data-level="${v}"]`), value);
  await desk.page.waitFor((v) => document.querySelector("[data-setup-level]")?.dataset.setupLevel === v, { args: [value], what: `${value} level` });
  await desk.frame();
};

/** What the first screen has to be, whatever state it is in. `main`: whether the step that is next is the one shown (then there is exactly one primary button). */
async function holds(at, name, { main = true } = {}) {
  // a button that has just stopped being the main one fades from lime for 120 ms
  await desk.settled();
  const found = await desk.page.evaluate(() => {
    const tab = document.querySelector("[data-setup-tab=account]");
    const visible = (el) => el.offsetParent !== null;
    const boxy = (el) => {
      const s = getComputedStyle(el);
      const sides = [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].filter((w) => parseFloat(w) > 0).length;
      return sides >= 3 && s.borderTopStyle !== "none" && !/rgba\(\d+, \d+, \d+, 0\)/.test(s.borderTopColor);
    };
    const isControl = (el) => el.closest("button, input, select, textarea, [role=switch], svg, [data-pill], [data-network-switch], .seg-group, [data-reference-consent]") !== null;
    // a box with a border inside a box with a border, within a card of the first screen
    const nested = [];
    for (const card of tab.querySelectorAll("section[data-step], [data-fee-tier-card]")) {
      for (const el of card.querySelectorAll("*")) {
        if (!visible(el) || isControl(el) || !boxy(el)) continue;
        if (boxy(card) && el !== card) nested.push(`${el.tagName.toLowerCase()}.${String(el.className).split(" ").slice(0, 3).join(".")}`);
      }
    }
    // text in capitals (the status words and the network switch are the only ones allowed)
    const capitals = [];
    for (const el of tab.querySelectorAll("section[data-step] *, [data-step-rail] *, [data-trust-strip], [data-trust-strip] *, [data-fee-tier-card] *")) {
      if (!visible(el) || !el.childNodes.length || ![...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim())) continue;
      if (el.closest("[data-network-switch]")) continue;
      // v1.2.1: a button is the shared .btn, in capitals
      if (el.closest(".btn")) continue;
      if (getComputedStyle(el).textTransform === "uppercase") capitals.push(el.innerText.trim().slice(0, 40));
    }
    const strip = tab.querySelector("[data-trust-strip]");
    return {
      strong: [...tab.querySelectorAll(".btn-lime")].filter(visible).map((b) => b.textContent.trim()),
      lime: [...tab.querySelectorAll("button")].filter(visible).filter((b) => getComputedStyle(b).backgroundColor === "rgb(184, 255, 44)").length,
      nested,
      capitals,
      crosses: [...tab.querySelectorAll("*")].filter((el) => visible(el) && el.children.length === 0 && /^[×✗✕]$/.test(el.textContent.trim())).length,
      stripLines: strip ? Math.round(strip.getBoundingClientRect().height / 16) : null,
      stripWidth: strip ? [Math.round(strip.getBoundingClientRect().right), Math.round(tab.getBoundingClientRect().right)] : null,
      sideways: document.querySelector("[data-setup-body]").scrollWidth - document.querySelector("[data-setup-body]").clientWidth,
    };
  });
  const where = `${at} · ${name}`;
  assert.deepEqual(found.nested, [], `${where}: no box with a border inside a box with a border`);
  assert.deepEqual(found.capitals, [], `${where}: body text in sentence case`);
  assert.equal(found.crosses, 0, `${where}: no cross`);
  assert.equal(found.stripLines, 1, `${where}: the value strip is one line`);
  assert.ok(found.sideways <= 1, `${where}: no sideways scroll`);
  if (main) {
    assert.equal(found.strong.length, 1, `${where}: exactly one primary button, found ${JSON.stringify(found.strong)}`);
    assert.ok(found.lime <= 1, `${where}: at most one lime button`);
  } else {
    assert.equal(found.lime, 0, `${where}: no lime button on a step that is only being looked at`);
  }
  await desk.probe(where, SETUP);
  if (SHOTS) await shot(at, name);
}

/** A PNG of the page once everything has settled (a dialog's pop-in is 120 ms). */
async function shot(at, name) {
  // only the animations that end (the pulse of a status that is being read goes on for ever)
  await desk.page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => {}))));
  await desk.frame();
  mkdirSync(path.join(SHOTS, at), { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, at, `${name}.png`));
}

test("the first screen in every state a person meets, at three sizes", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height, level: "basic" });
    await openSetup();
    await holds(at, "01-no-account");

    // a whole address and its look-up; then a look-up that ran out of time: one block, with a Retry
    await desk.typeInto("[data-address-field]", ADDRESS);
    await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview" });
    await holds(at, "02-address-preview");
    await desk.page.evaluate(() => {
      const sim = window.__KERF_SANDBOX__.desk();
      window.__REAL_REQUEST__ = sim.request.bind(sim);
      sim.request = (method, route, payload, raw) => (route.split("?")[0] === "/api/accounts/preview" ? { status: 400, body: { ok: false, error: "check timed out after 5 s - Retry" } } : window.__REAL_REQUEST__(method, route, payload, raw));
    });
    await desk.typeInto("[data-address-field]", `0x${"e".repeat(40)}`);
    await desk.page.waitFor(() => document.querySelector("[data-problem]") !== null, { what: "the block" });
    await holds(at, "03-lookup-timed-out");
    assert.equal(await desk.count("[data-problem]"), 1);
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.desk().request = window.__REAL_REQUEST__;
    });

    // connected: Go Live is next
    await desk.typeInto("[data-address-field]", ADDRESS);
    await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview" });
    await desk.press("^Use this account$", "[data-setup-tab=account]");
    await desk.page.waitFor(() => document.querySelector("[data-setup-tab=account]")?.dataset.wizardCurrent === "live", { what: "step 3" });
    await holds(at, "04-connected-go-live");
    await showStep("wallet");
    await holds(at, "05-profile", { main: false });
    await showStep("agent");
    await holds(at, "06-agent-verified", { main: false });

    // the agent is not approved yet: the step that is next is Trade-only agent
    await tell({ agent_approved: false, builder: { approved_tenths: null } });
    await holds(at, "07-agent-needs-approval");
    await tell({ agent: null, agent_approved: null, live_blockers: ["no agent key on this machine"] });
    await holds(at, "08-no-agent-key");
    await tell(null);

    // a refused address
    await tell({ account_role: { kind: "unsupported", reason: "this address is a vault" } });
    await holds(at, "09-refused-address");
    await tell(null);

    // LIVE (simulated)
    await desk.post("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: ADDRESS, go_live: true });
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-live-kind]")?.dataset.liveKind === "live", { what: "LIVE" });
    await holds(at, "10-live");

    // Advanced keeps everything it had, below the wizard
    await level("advanced");
    await desk.page.waitFor(() => document.querySelector("[data-fee-tier-card]") !== null, { what: "the fee card, in All settings" });
    await holds(at, "11-advanced");
    await level("basic");

    // Feeds & MCP: the switch, and its consent
    await desk.page.click(() => document.querySelector('[data-setup-tab-button="feeds"]'));
    await desk.page.waitFor(() => document.querySelector('[data-setup-control="reference-feeds"] [role=switch]') !== null, { what: "the feeds tab" });
    await desk.run(2);
    await desk.page.evaluate(() => document.querySelector('[data-setup-control="reference-feeds"]').scrollIntoView({ block: "center" }));
    await desk.probe(`${at} · feeds`, SETUP);
    await desk.page.click(() => document.querySelector('[data-setup-control="reference-feeds"] [role=switch]'));
    await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") !== null, { what: "the consent" });
    await desk.probe(`${at} · the consent dialog`, "[data-reference-consent]");
    if (SHOTS) await shot(at, "12-consent");
    await desk.press("^Cancel$", "[data-reference-consent]");
    assert.deepEqual(desk.page.errors, [], at);
  }
});

test("the unlock dialog at three sizes, in the same look: sentence case, tinted blocks, the confirm still off until both boxes and the word", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height, level: "basic" });
    await openSetup();
    await useAccount();
    // the dialog is the real desk's: the sandbox shows its lockdown modal there instead (tests/demo-lock-visual.test.mjs)
    await desk.asRealDesk();
    await desk.press("^Unlock & go live on mainnet$", "[data-setup-tab=account]");
    await desk.page.waitFor(() => document.querySelector("[data-unlock-dialog]") !== null, { what: "the dialog" });
    await desk.frame();
    await desk.probe(`${at} · the unlock dialog`, "[data-unlock-dialog]");
    const look = await desk.page.evaluate(() => ({
      buttons: [...document.querySelectorAll("[data-unlock-dialog] button")].map((b) => [b.textContent.trim(), b.classList.contains("bv-btn") ? "bv-btn" : getComputedStyle(b).textTransform]),
      wallet: getComputedStyle(document.querySelector("[data-unlock-wallet]")).borderTopWidth,
      confirmOff: document.querySelector("[data-unlock-confirm]").disabled,
    }));
    assert.equal(look.confirmOff, true);
    assert.equal(look.wallet, "0px", "the wallet block is a tinted block, not a box in a box");
    for (const [text, transform] of look.buttons.filter(([text]) => ["Cancel", "Unlock & Go live"].includes(text))) assert.ok(["none", "bv-btn"].includes(transform), `${at}: "${text}" is a shared button (.btn, or .bv-btn of the 1.3 layout)`);
    if (SHOTS) await shot(at, "13-unlock-dialog");
    await desk.key("Escape");
  }
});
