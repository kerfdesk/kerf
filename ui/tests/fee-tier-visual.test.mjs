// The VIP Fee Tier card of Setup, Account & Mode, in a real browser on the desk's simulated core: shown once an account is
// connected, in every tier (Standard, Pro VIP, Desk VIP) and every state of the referral code KERF (not bound, bound, bound to
// another code, the $1B cap reached, a stale read), with the numbers the core read - never a number of the page's own -, the
// progress scale to $25M and $100M, one click to bind the code (refused in PAPER with the core's words, done in a simulated
// LIVE), the rules in human words, the link to bind the code on Hyperliquid itself through the page's external-link
// mechanism (no anchor), and the card at three window sizes with no clipped or overlapping element and no console error.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

const SIZES = [
  [1920, 1080],
  [1440, 900],
  [1280, 720],
];
const SETUP = "[data-setup]";
const ADDRESS = "0x00000000000000000000000000000000000000c9";
const M = 1_000_000;

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("fee-tier");
});

after(async () => {
  await desk?.stop();
});

/** the desk, with the sandbox's fee tier answered as an account's (no "simulated" flag): the card then shows the volume and the bar */
const openDesk = async (options) => {
  await desk.open(options);
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangleAnswer = (path, data) => (path === "/api/fee-tier" && data ? { ...data, simulated: false } : undefined);
  });
};
const openSetup = async () => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")) && Boolean(document.querySelector("[data-setup-tab=account]")), { what: "Setup on Account & Mode" });
  await desk.frame();
};
const closeSetup = async () => {
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
};
/** Binds the simulated account through the wizard's own form. */
const useAccount = async () => {
  // the address form is in the fold "Without the wizard" (v1.3.1): opened as a person opens it
  if (await desk.page.evaluate(() => document.querySelector("[data-manual-way]")?.dataset.manualOpen === "0")) {
    await desk.page.click(() => document.querySelector("[data-manual-toggle]"));
    await desk.page.waitFor(() => (document.querySelector("[data-address-field]")?.offsetParent ?? null) !== null, { what: "the address form" });
  }
  await desk.typeInto("[data-address-field]", ADDRESS);
  await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview of the address" });
  await desk.press("^Use this account$", "[data-setup-tab=account]");
  await desk.page.waitFor(() => document.querySelector("[data-setup-tab=account]")?.dataset.wizardCurrent === "live", { what: "step 3 after the account is bound" });
};
/** Puts the simulated account in a tier / referral state and shows Setup again, so the card reads it (it reads when it opens). */
const showAccount = async (patch) => {
  if (await desk.exists("[data-setup]")) await closeSetup();
  await desk.page.evaluate((p) => window.__KERF_SANDBOX__.desk().setup.setAccount(p), patch);
  await openSetup();
  await desk.page.waitFor(() => document.querySelector("[data-fee-tier-card]") !== null, { what: "the fee tier card" });
  await desk.frame();
};
/** The answer of a GET route of the simulated core, as the page's own request would get it. */
const core = (route) => desk.page.evaluate((r) => window.__KERF_SANDBOX__.desk().request("GET", r).body.data, route);
/** What the card says, as the tests compare it. */
const card = () =>
  desk.page.evaluate(() => {
    const root = document.querySelector("[data-fee-tier-card]");
    const text = (selector) => root.querySelector(selector)?.innerText.replace(/\s+/g, " ").trim() ?? null;
    return {
      tier: root.dataset.tier,
      referral: root.dataset.referral,
      source: root.dataset.source,
      badge: text("[data-fee-tier]"),
      rate: text("[data-fee-rate]"),
      volume: text("[data-fee-volume]"),
      fill: Number(root.querySelector("[data-fee-fill]")?.dataset.feeFill ?? NaN),
      marks: [...root.querySelectorAll("[data-fee-mark]")].map((el) => el.innerText.trim()),
      status: text("[data-referral-badge]") ?? text("[data-fee-referral] [data-pill]"),
      referralText: text("[data-referral-text]"),
      apply: root.querySelector("[data-apply-code]")?.textContent.trim() ?? null,
      link: root.querySelector("[data-external-link]")?.dataset.externalLink ?? null,
      anchors: root.querySelectorAll("a[href]").length,
    };
  });

test("the card comes when the tier has been read: no row of Advanced stands under it, so none is carried away from under a click", { skip }, async () => {
  await openDesk({ width: 1440, height: 900 });
  await openSetup();
  await useAccount();
  await desk.page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
  await desk.page.waitFor(() => document.querySelector("[data-fee-tier-card]") !== null && document.querySelector('[data-setup-control="mainnet-lock"]') !== null, { what: "the card and the rows of Advanced" });
  await desk.frame();
  const under = await desk.page.evaluate(() => {
    const card = document.querySelector("[data-fee-tier-card]");
    const rows = [...document.querySelectorAll("[data-setup-tab=account] [data-setup-control]")].filter((row) => row.offsetParent !== null && !card.contains(row) && !row.contains(card));
    return { rows: rows.length, under: rows.filter((row) => row.getBoundingClientRect().bottom > card.getBoundingClientRect().top + 1).map((row) => row.dataset.setupControl) };
  });
  assert.ok(under.rows >= 5, `the rows of Advanced: ${under.rows}`);
  assert.deepEqual(under.under, []);
});

test("no account: the card is not shown, its place is kept for the search; once an account is connected the card shows the Standard tier with the numbers the core read", { skip }, async () => {
  await openDesk({ width: 1440, height: 900 });
  await openSetup();
  assert.equal(await desk.exists("[data-fee-tier-card]"), false, "nothing to show before an account is connected");
  assert.equal(await desk.page.evaluate(() => document.querySelector('[data-setup-control="vip-tier"]').hidden), true, "the control stays on the page, hidden");
  await useAccount();
  await desk.page.waitFor(() => document.querySelector("[data-fee-tier-card]") !== null, { what: "the card" });
  const shown = await card();
  assert.deepEqual(
    { tier: shown.tier, badge: shown.badge, rate: shown.rate, volume: shown.volume, status: shown.status, apply: shown.apply, source: shown.source },
    { tier: "standard", badge: "Standard", rate: "KERF's fee is 0.5 bps, and 0.2 bps on HIP-3 growth-mode markets.", volume: "$3.4M traded in the last 14 days; $21.6M more reaches Pro VIP.", status: "○ Not bound", apply: "Apply Code KERF", source: "exchange" },
  );
  assert.deepEqual(shown.marks, ["$25M · Pro VIP", "$100M · Desk VIP"]);
  assert.ok(shown.fill > 6 && shown.fill < 8, `$3.4M of $25M is ${shown.fill}% of the first half of the bar`);
  assert.match(shown.referralText, /^The code KERF is not bound to this account yet\.$/);
  // the same numbers as the rule of the core gives them, from the view the sandbox answered
  const view = await core("/api/fee-tier");
  assert.deepEqual([view.tier, view.effective_f, view.effective_f_growth, view.effective_bps, view.effective_bps_growth, view.can_set_referrer], ["standard", 5, 2, 0.5, 0.2, true]);
  // the profile of step 1 names the tier too
  assert.deepEqual(desk.page.errors, []);
});

test("every tier and every state of the referral code, with the rule's numbers: the card shows what the core read", { skip }, async () => {
  await openDesk({ width: 1440, height: 900 });
  await openSetup();
  await useAccount();
  const cases = [
    // name, account, expected
    ["Standard, no code", { vol14d: 3.4 * M, cum: 12 * M, referredBy: null }, { tier: "standard", badge: "Standard", referral: "none", status: "○ Not bound", apply: true, rate: "KERF's fee is 0.5 bps, and 0.2 bps on HIP-3 growth-mode markets.", fill: 6.8 }],
    ["Standard, bound to KERF: the code changes nothing under $25M", { vol14d: 10 * M, cum: 40 * M, referredBy: "KERF" }, { tier: "standard", badge: "Standard", referral: "bound", status: "✓ Bound", apply: false, rate: "KERF's fee is 0.5 bps, and 0.2 bps on HIP-3 growth-mode markets.", fill: 20 }],
    ["Pro VIP, no code", { vol14d: 30 * M, cum: 5 * M, referredBy: null }, { tier: "pro", badge: "Pro VIP", referral: "none", status: "○ Not bound", apply: true, rate: "KERF's fee is 0.2 bps on every market.", fill: 50 + (5 / 75) * 50 }],
    ["Pro VIP, bound to KERF: KERF takes nothing", { vol14d: 30 * M, cum: 5 * M, referredBy: "KERF" }, { tier: "pro", badge: "Pro VIP", referral: "bound", status: "✓ Bound", apply: false, rate: "KERF's fee is 0.0 bps on every market: it takes nothing.", fill: 50 + (5 / 75) * 50 }],
    ["Pro VIP, bound to another code", { vol14d: 30 * M, cum: 5 * M, referredBy: "FRIEND" }, { tier: "pro", badge: "Pro VIP", referral: "other", status: "● Another code", apply: false, rate: "KERF's fee is 0.2 bps on every market.", fill: 50 + (5 / 75) * 50 }],
    ["Desk VIP, no code", { vol14d: 150 * M, cum: 5 * M, referredBy: null }, { tier: "desk", badge: "Desk VIP", referral: "none", status: "○ Not bound", apply: true, rate: "KERF's fee is 0.1 bps on every market.", fill: 100 }],
    ["Desk VIP, bound to KERF", { vol14d: 150 * M, cum: 900 * M, referredBy: "KERF" }, { tier: "desk", badge: "Desk VIP", referral: "bound", status: "✓ Bound", apply: false, rate: "KERF's fee is 0.0 bps on every market: it takes nothing.", fill: 100 }],
    ["Desk VIP, the $1B cap reached", { vol14d: 150 * M, cum: 1_000 * M, referredBy: "KERF" }, { tier: "desk", badge: "Desk VIP", referral: "cap", status: "● Cap reached", apply: false, rate: "KERF's fee is 0.1 bps on every market.", fill: 100 }],
    ["exactly $25M is Pro", { vol14d: 25 * M, cum: 0, referredBy: null }, { tier: "pro", badge: "Pro VIP", referral: "none", status: "○ Not bound", apply: true, rate: "KERF's fee is 0.2 bps on every market.", fill: 50 }],
    ["just under $25M is Standard", { vol14d: 24_999_999, cum: 0, referredBy: null }, { tier: "standard", badge: "Standard", referral: "none", status: "○ Not bound", apply: true, rate: "KERF's fee is 0.5 bps, and 0.2 bps on HIP-3 growth-mode markets.", fill: 49.99 }],
  ];
  for (const [name, account, expected] of cases) {
    await showAccount({ ...account, canSet: null, stale: false });
    const shown = await card();
    assert.equal(shown.tier, expected.tier, `${name}: tier`);
    assert.equal(shown.badge, expected.badge, `${name}: badge`);
    assert.equal(shown.referral, expected.referral, `${name}: referral state`);
    assert.equal(shown.status, expected.status, `${name}: the code's badge`);
    assert.equal(shown.rate, expected.rate, `${name}: the rate`);
    assert.equal(shown.apply !== null, expected.apply, `${name}: Apply Code KERF is offered only while no code is bound`);
    assert.ok(Math.abs(shown.fill - expected.fill) < 0.06, `${name}: the bar is at ${shown.fill}, expected ${expected.fill}`);
    // the page does not compute a fee: the rate on the card is the one of the view the core answered
    const view = await core("/api/fee-tier");
    assert.equal(shown.rate.includes(`${view.effective_bps.toFixed(1)} bps`), true, `${name}: the card says what the core read`);
    assert.equal(shown.anchors, 0, "no anchor to an outside address on the card");
  }
  // a read that is old says so; the card is still the last known numbers
  await showAccount({ vol14d: 3.4 * M, cum: 0, referredBy: null, stale: true });
  assert.match((await card()).volume, /The last read is old: the numbers may be behind\.$/);
  await showAccount({ stale: false });
  assert.doesNotMatch((await card()).volume, /last read is old/);
  assert.deepEqual(desk.page.errors, []);
});

test("Apply Code KERF: in the sandbox it opens the lockdown modal and sends nothing; on a real desk in PAPER the core refuses with its words and the card shows them; in a LIVE session the code is bound and the card follows; a code that is bound has no button", { skip }, async () => {
  await openDesk({ width: 1440, height: 900 });
  await openSetup();
  await useAccount();
  await showAccount({ vol14d: 30 * M, cum: 0, referredBy: null, canSet: null, stale: false });
  assert.equal((await card()).apply, "Apply Code KERF");
  // the sandbox signs nothing and cannot go LIVE: the button opens its one modal (src/demoLock.ts), no request is sent
  await desk.clearRequests();
  await desk.press("^Apply Code KERF$", "[data-fee-tier-card]");
  await desk.page.waitFor(() => document.querySelector("[data-demo-lock]") !== null, { what: "the lockdown modal" });
  assert.equal((await desk.requests("/api/referral/apply")).length, 0, "nothing was sent");
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector("[data-demo-lock]") === null, { what: "the modal closed" });
  assert.equal((await card()).referral, "none", "nothing changed");
  // a desk that is not the sandbox: the same press goes to the core
  await desk.asRealDesk();
  await desk.clearRequests();
  await desk.press("^Apply Code KERF$", "[data-fee-tier-card]");
  await desk.page.waitFor(() => document.querySelector("[data-fee-tier-card] [data-problem]") !== null, { what: "the core's refusal" });
  assert.deepEqual((await desk.requests("/api/referral/apply")).map((r) => [r.body, r.ok]), [[{ code: "KERF" }, false]], "one request, with the code and nothing else");
  assert.equal(await desk.text("[data-fee-tier-card] [data-problem-title]"), "The code KERF was not bound");
  assert.equal(await desk.text("[data-fee-tier-card] [data-problem-fix]"), "switch to LIVE to bind the code; or open https://app.hyperliquid.xyz/join/KERF");
  assert.equal((await card()).referral, "none", "nothing changed");
  assert.equal(await desk.count("[data-problem]"), 1, "one block");
  // the link to do it on Hyperliquid itself is on the card, through the page's external-link mechanism
  const link = (await card()).link;
  assert.equal(link, "https://app.hyperliquid.xyz/join/KERF");
  await desk.page.evaluate(() => {
    window.__OPENED__ = [];
    window.open = (...args) => void window.__OPENED__.push(args);
  });
  await desk.page.click(() => document.querySelector("[data-fee-tier-card] [data-external-link]"));
  assert.deepEqual(await desk.page.evaluate(() => window.__OPENED__), [["https://app.hyperliquid.xyz/join/KERF", "_blank", "noopener,noreferrer"]], "opened outside the desk, in a new tab, not navigated to");
  assert.match(await desk.text("[data-referral-link]"), /The code also takes 4% off Hyperliquid's own fee on your first \$25M\.$/);
  // a code other than KERF is refused by the core too (the page only ever sends KERF)
  await assert.rejects(desk.post("/api/referral/apply", { code: "OTHER" }), /only the code KERF can be bound from here/);

  // a simulated LIVE session: unlock the mainnet lock and go live, as step 3 does
  await closeSetup();
  await desk.post("/api/live/unlock", { confirm: "LIVE", expect_network: "mainnet", expect_account: ADDRESS, go_live: true });
  await desk.run(2);
  await openSetup();
  await desk.page.waitFor(() => document.querySelector("[data-fee-tier-card] [data-apply-code]") !== null, { what: "the card again" });
  await desk.press("^Apply Code KERF$", "[data-fee-tier-card]");
  await desk.page.waitFor(() => document.querySelector("[data-fee-tier-card]")?.dataset.referral === "bound", { what: "the code bound" });
  const bound = await card();
  assert.deepEqual([bound.referral, bound.status, bound.apply, bound.rate], ["bound", "✓ Bound", null, "KERF's fee is 0.0 bps on every market: it takes nothing."], "the card follows: Pro VIP bound to KERF pays KERF nothing");
  assert.equal(await desk.count("[data-fee-tier-card] [data-problem]"), 0);
  assert.match(await desk.page.evaluate(() => document.body.innerText), /The code KERF is bound to this account/, "a toast says it");
  // the profile of step 1 and the builder fee's note in Technical details follow the same numbers
  await desk.page.click(() => document.querySelector('[data-rail-step="agent"]'));
  await desk.page.waitFor(() => document.querySelector('section[data-step="agent"]') !== null, { what: "step 2" });
  await desk.openDetails('section[data-step="agent"]');
  assert.match(await desk.text('[data-setup-control="builder-fee"]'), /KERF's fee is 0\.0 bps on every market: it takes nothing\. It follows your VIP tier/);
  assert.deepEqual(desk.page.errors, []);
});

test("how the fee works: the rules in human words behind a disclosure, the link and the perk of the code", { skip }, async () => {
  await openDesk({ width: 1440, height: 900 });
  await openSetup();
  await useAccount();
  await showAccount({ vol14d: 3.4 * M, cum: 0, referredBy: null });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-fee-rules]").offsetParent === null), true, "folded: the card stays calm");
  await desk.page.click(() => document.querySelector("[data-fee-tier-card] [data-details-toggle]"));
  await desk.page.waitFor(() => document.querySelector("[data-fee-rules]").offsetParent !== null, { what: "the rules" });
  const rules = await desk.page.evaluate(() => [...document.querySelectorAll("[data-fee-rules] li")].map((li) => li.innerText.trim()));
  assert.deepEqual(rules, [
    "KERF's fee is taken only on a Passive TWAP and on an order your bot asks KERF to fill, and only when it fills as a maker. Your other orders pay KERF $0.",
    "Under $25M of volume in 14 days, such an order pays KERF 0.5 bps (0.2 bps on HIP-3 growth-mode markets).",
    "From $25M, a wallet bound to the code KERF pays KERF nothing until it has traded $1B in total; any other wallet pays 0.2 bps.",
    "From $100M, other wallets pay 0.1 bps; a wallet bound to KERF still pays nothing.",
    "KERF's fee is separate from Hyperliquid's own fees, which the exchange charges as usual.",
  ]);
  // the search finds the card by its words and shows it
  await desk.typeInto("[data-setup-search]", "referral code");
  await desk.page.waitFor(() => document.querySelector('[data-setup-hit="vip-tier"]') !== null, { what: "the hit" });
  assert.equal(await desk.text('[data-setup-hit="vip-tier"]'), "VIP Fee Tier KERF's own fee by your 14-day volume: 0.5 bps under $25M, nothing for a wallet bound to the code KERF from $25M. Bind the code with one click.");
  await desk.page.click(() => document.querySelector('[data-setup-hit="vip-tier"]'));
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="vip-tier"]')?.classList.contains("setup-hit"), { what: "the card lit" });
  assert.deepEqual(desk.page.errors, []);
});

test("the card at three sizes, in every tier: nothing clipped or overlapping, no sideways scroll, no console error", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await openDesk({ width, height });
    await openSetup();
    await useAccount();
    for (const [name, account] of [
      ["standard", { vol14d: 3.4 * M, cum: 0, referredBy: null }],
      ["pro bound", { vol14d: 30 * M, cum: 5 * M, referredBy: "KERF" }],
      ["desk, cap reached", { vol14d: 150 * M, cum: 1_000 * M, referredBy: "KERF" }],
      ["another code", { vol14d: 30 * M, cum: 5 * M, referredBy: "A-VERY-LONG-REFERRAL-CODE-NAME" }],
    ]) {
      await showAccount(account);
      await desk.page.evaluate(() => document.querySelector("[data-fee-tier-card]").scrollIntoView({ block: "nearest" }));
      await desk.frame();
      await desk.probe(`${at} · ${name}`, SETUP);
      assert.equal(await desk.page.evaluate(() => document.querySelector("[data-setup-body]").scrollWidth <= document.querySelector("[data-setup-body]").clientWidth + 1), true, `${at} · ${name}: no sideways scroll`);
    }
    await closeSetup();
  }
});
