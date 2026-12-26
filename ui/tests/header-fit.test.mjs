// The top bar's choice of a level (src/headerFit.ts): the first level at which the bar fits, the classes of
// a level, and the short label of the dead man's switch. Since v1.2.1 the bar has two levels (the bar is three islands and
// the rest is in Desk Health). The measuring needs a layout engine and is tested in a browser (v121-header.test.mjs). The first tests have no DOM;
// the last ones run the desk bar of 1.3 (four levels) in headless Chrome at 1280x720, 1366x768 and 1440x900 and ask that the menu at its end is inside the window,
// SHARE MODE is whole while share mode is on, and the BOTS chip is whole or gone, never a stub.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { DESK_FIT_MAX, FIT_MAX, levelClasses, pickLevel } from "../src/headerFit.ts";
import { dmsLabel, dmsShortLabel } from "../src/notices.ts";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("header-fit");
});

after(async () => {
  await desk?.stop();
});

test("the bar takes the first level at which it fits, level 0 when everything fits, the last one when nothing does", () => {
  const needs = [1400, 1250, 1100];
  const at = (width) => pickLevel((level) => needs[level] <= width);
  assert.equal(at(1920), 0, "everything in full when it fits");
  assert.equal(at(1400), 0, "a level that fits exactly is a level that fits");
  assert.equal(at(1300), 1);
  assert.equal(at(1250), 1);
  assert.equal(at(1100), 2);
  assert.equal(at(800), FIT_MAX, "nothing fits: the most compact one, which is as much as the bar can do");
  assert.equal(FIT_MAX, 2);
  // a level is asked for in order and no more than once, and the answer is not asked about after it was found
  const asked = [];
  pickLevel((level) => (asked.push(level), level >= 1));
  assert.deepEqual(asked, [0, 1]);
  const askedAll = [];
  pickLevel((level) => (askedAll.push(level), false));
  assert.deepEqual(askedAll, [0, 1], "the last level is the answer when none before it fits: it is not asked about");
  assert.equal(pickLevel(() => true), 0);
  assert.equal(pickLevel(() => false, 3), 3, "with a limit of its own");
});

test("a level is the classes of every level up to it, so a rule for a level also holds above it", () => {
  assert.deepEqual(levelClasses(0), []);
  assert.deepEqual(levelClasses(1), ["fit-1"]);
  assert.deepEqual(levelClasses(2), ["fit-1", "fit-2"]);
  assert.equal(levelClasses(FIT_MAX).length, FIT_MAX);
  assert.deepEqual(levelClasses(99), levelClasses(FIT_MAX), "no level beyond the last");
  assert.deepEqual(levelClasses(-2), []);
  assert.deepEqual(levelClasses(1.9), ["fit-1"], "a level is a whole number");
  // the desk bar of 1.3 has five levels
  assert.equal(DESK_FIT_MAX, 5);
  assert.deepEqual(levelClasses(3, DESK_FIT_MAX), ["fit-1", "fit-2", "fit-3"]);
  assert.deepEqual(levelClasses(99, DESK_FIT_MAX), ["fit-1", "fit-2", "fit-3", "fit-4", "fit-5"]);
  assert.deepEqual(levelClasses(4), levelClasses(FIT_MAX), "a bar that was not given more levels has the two of the classic header");
  const needs = [1500, 1420, 1360, 1300, 1250, 1200];
  const at = (width) => pickLevel((level) => needs[level] <= width, DESK_FIT_MAX);
  assert.deepEqual([1600, 1450, 1400, 1366, 1320, 1280, 1210, 900].map(at), [0, 1, 2, 2, 3, 4, 5, 5]);
});

test("the dead man's switch is the dot and 'DMS' alone on a crowded bar while it is fine, and keeps its words when it is not", () => {
  const dms = (extra = {}) => ({ enabled: true, armed: false, error: null, unavailable: null, held_for_stop: false, ...extra });
  assert.equal(dmsShortLabel(dms({ armed: true })), "DMS");
  assert.equal(dmsShortLabel(dms()), "DMS");
  for (const odd of [dms({ enabled: false }), dms({ unavailable: "needs $1M" }), dms({ error: "refused" }), dms({ held_for_stop: true })]) {
    assert.equal(dmsShortLabel(odd), dmsLabel(odd), "a state that says something is wrong says it in full");
    assert.notEqual(dmsShortLabel(odd), "DMS");
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------
// the desk bar of 1.3 in a real browser: the menu at its end (Desk health, Quit) is the one control that must always be reachable

const ADDRESS = "0x7a3f91c2d84e5b60a1f93c7d2e48b5a06c1d9e37";
const OTHER = "0x1111111111111111111111111111111111111111";
const AGENT = "0xc41e07b93d5a82f6014be9d7a3c8f21e5d60b9a4";
const LONG_NAME = "Simulated account of the main desk";

/** the desk as a real one (a hello that says so), with two saved accounts (the bar shows the account then), PAPER or LIVE, and the bots of `?bots=1` */
async function openBar({ width, height, live = false, share = false, name = LONG_NAME, dms = false, health = false, approved = true }) {
  await desk.open({ width, height, desk: "modes", labs: false, query: `&bots=1${share ? "&share=1" : ""}` });
  await desk.page.evaluate(
    (fields) => {
      const box = window.__KERF_SANDBOX__;
      box.mangle = (message) => (message.t === "hello" ? { ...message, ...fields } : message);
      const core = box.desk();
      core.send(core.hello());
    },
    {
      sandbox: false,
      ...(live ? { exec_mode: "live", mode: "live", network: "mainnet", allow_mainnet_live: true, live_blockers: [], live_ready: true, builder: { approved_tenths: 5 } } : {}),
      account: ADDRESS,
      accounts: [{ name, address: ADDRESS }, { name: "Second desk", address: OTHER }],
      account_role: { kind: "master" },
      agent: AGENT,
      agent_approved: approved,
    },
  );
  await desk.page.waitFor((state) => document.querySelector("[data-hdr-account]")?.dataset.accountState === state, { args: [approved ? "ready" : "needs-agent"], what: "the account in the bar" });
  if (dms) {
    await desk.post("/api/dms", { on: true });
    await desk.page.waitFor(() => document.querySelector("[data-desk-bar] [data-health-chip=dms]") !== null, { what: "the DMS chip" });
  }
  await desk.run(12);
  if (health) {
    await desk.page.click(() => document.querySelector("[data-desk-more]"));
    await desk.page.click(() => document.querySelector("[data-desk-health-open]"));
    await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Desk Health & Guardrails"]') !== null, { what: "Desk Health open" });
  }
  await desk.frame();
}

/** where the parts of the bar are, in the window's own coordinates */
const barFacts = () =>
  desk.page.evaluate(() => {
    const bar = document.querySelector("[data-desk-bar]");
    const rect = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, width: r.width, cut: el.scrollWidth > el.clientWidth + 1 };
    };
    // the name the bar shows (the long form or the short one, whichever is drawn)
    const names = [...document.querySelectorAll("[data-hdr-account] .fit-long-2, [data-hdr-account] .fit-short-2")].filter((el) => el.offsetParent !== null);
    return {
      width: innerWidth,
      pageWidth: document.documentElement.scrollWidth,
      barScrolls: bar.scrollWidth > bar.clientWidth + 1,
      level: Number(bar.dataset.fit),
      more: rect("[data-desk-more]"),
      share: rect("[data-share-chip]"),
      bots: rect("[data-bots-chip]"),
      cancel: rect("[data-kill-switches]"),
      mode: rect("[data-mode-chip]"),
      name: names.map((el) => ({ text: el.textContent, cut: el.scrollWidth > el.clientWidth + 1, title: document.querySelector("[data-hdr-account]").title })),
    };
  });

for (const [width, height] of [
  [1280, 720],
  [1366, 768],
  [1440, 900],
]) {
  const at = `${width}x${height}`;
  for (const state of [
    { id: "PAPER, share mode on, a long account name, bots", share: true },
    { id: "LIVE, share mode on, a long account name, bots, the DMS chip, Desk Health open", live: true, share: true, dms: true, health: true },
    { id: "LIVE, share mode off, a long account name, bots, the DMS chip, Desk Health open", live: true, dms: true, health: true },
    { id: "PAPER, share mode off, a short account name, bots", name: "Main desk" },
    { id: "PAPER, share mode on, an agent to approve, a long account name, bots, the DMS chip", share: true, approved: false, dms: true },
  ]) {
    test(`${at}: ${state.id}: the menu at the end of the bar is inside the window, SHARE MODE is whole, BOTS is whole or gone`, { skip }, async () => {
      await openBar({ width, height, ...state });
      const facts = await barFacts();
      assert.ok(facts.more && facts.more.right <= width + 0.5 && facts.more.left >= 0, `the menu (More) is inside the window: ${JSON.stringify(facts.more)}`);
      assert.equal(facts.pageWidth, width, "the page is no wider than the window");
      assert.equal(facts.barScrolls, false, "the bar holds all it has");
      for (const part of ["cancel", "mode"]) assert.ok(facts[part] && facts[part].right <= width && !facts[part].cut, `${part} whole: ${JSON.stringify(facts[part])}`);
      if (state.share) assert.ok(facts.share && facts.share.width > 60 && facts.share.right <= width && !facts.share.cut, `the Share mode chip is whole while share mode is on: ${JSON.stringify(facts.share)}`);
      else assert.equal(facts.share, null, "no Share mode chip while it is off");
      assert.ok(facts.bots === null || facts.bots.width === 0 || (facts.bots.width > 30 && !facts.bots.cut && facts.bots.right <= width), `the BOTS chip is whole or gone, never a stub: ${JSON.stringify(facts.bots)}`);
      // the name is a name, not the front of one cut in the middle, wherever the bar has had to shorten it: the cut that is left is the cap of a very long name, and then the whole is in the tooltip
      for (const name of facts.name) assert.ok(!name.cut || name.title.includes(LONG_NAME), `the account's name: ${JSON.stringify(name)}`);
      await desk.probe(`the desk bar, ${state.id}, at ${at}`, "[data-desk-bar]");
    });
  }
}

// a window narrower than any the desk is drawn for (owner, 23.12: 855 px, and the gear was past its edge): what opens Setup and the menu, and what stops trading, stay whole
for (const width of [800, 829, 855, 868, 900]) {
  for (const state of [
    { id: "Paper, no wallet" },
    { id: "Live, share mode on, a long account name, bots, the DMS chip", live: true, share: true, dms: true, health: false, full: true },
    { id: "Paper, an agent to approve, a long account name", approved: false, full: true },
  ]) {
    test(`${width} px: ${state.id}: the gear, the menu and the kill switches with their words are inside the window on all four modes`, { skip }, async () => {
      if (state.full) await openBar({ width, height: 720, ...state });
      else await desk.open({ width, height: 720, desk: "modes", labs: false });
      for (const mode of ["trading", "review", "automation", "bots"]) {
        await desk.page.click((id) => document.querySelector(`[data-desk-mode="${id}"]`), mode);
        await desk.frame();
        await desk.frame();
        const seen = await desk.page.evaluate(() => {
          const whole = (el) => {
            if (!el) return "missing";
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.left >= 0 && r.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1 ? "whole" : `${Math.round(r.left)}..${Math.round(r.right)} of ${innerWidth}`;
          };
          const bar = document.querySelector("[data-desk-bar]");
          return {
            gear: whole(bar.querySelector("[data-setup-gear]")),
            more: whole(bar.querySelector("[data-desk-more]")),
            mode: whole(bar.querySelector("[data-mode-chip]")),
            kills: [...bar.querySelectorAll("[data-kill-switches] button")].map((b) => `${b.innerText.trim()}: ${whole(b)}`),
            scrolls: bar.scrollWidth > bar.clientWidth + 1,
          };
        });
        assert.deepEqual(seen, { gear: "whole", more: "whole", mode: "whole", kills: ["Cancel all: whole", "Flatten all: whole"], scrolls: false }, `${mode} at ${width}`);
      }
    });
  }
}

test("in a bar too narrow for the search button the menu has a Search row that opens the same window; in a wide one it has none", { skip }, async () => {
  for (const [width, inMenu] of [[800, true], [1440, false]]) {
    await openBar({ width, height: 720, approved: false });
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-desk-search]").offsetParent !== null), !inMenu, `${width}: the button`);
    await desk.page.click(() => document.querySelector("[data-desk-more]"));
    await desk.page.waitFor(() => document.querySelector("[data-desk-menu=more]") !== null, { what: "the menu" });
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-desk-menu-search]") !== null), inMenu, `${width}: the row`);
    if (inMenu) {
      await desk.page.click(() => document.querySelector("[data-desk-menu-search]"));
      await desk.page.waitFor(() => document.querySelector("[data-command-palette], [role=dialog] input") !== null, { what: "the search" });
    }
  }
});

test("an account called 'Simulated account' is read whole in the bar while it has the room (1366x768), and as 'Simulated' (the whole name in the tooltip) when it has not (1024x768)", { skip }, async () => {
  await openBar({ width: 1366, height: 768, name: "Simulated account" });
  await desk.page.click(() => document.querySelector('[data-desk-mode="bots"]'));
  await desk.page.waitFor(() => document.querySelector('[data-desk-mode="bots"][aria-selected="true"]') !== null, { what: "the Bots mode" });
  await desk.run(4);
  const roomy = await barFacts();
  assert.deepEqual(roomy.name.map((n) => [n.text, n.cut]), [["Simulated account", false]], "with the room, the whole name");
  await openBar({ width: 1024, height: 768, name: "Simulated account", dms: true, live: true });
  const tight = await barFacts();
  assert.ok(tight.level >= 2, `the bar is at level 2 or beyond at this width: ${tight.level}`);
  assert.deepEqual(tight.name.map((n) => [n.text, n.cut]), [["Simulated", false]], "short of room, a name: its first word");
  assert.match(tight.name[0].title, /^Simulated account \(0x/, "the whole name is in the tooltip");
  assert.ok(tight.more.right <= 1024);
});
