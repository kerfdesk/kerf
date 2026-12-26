// v1.2.1, brief C: the top bar in three islands, in headless Chrome on the simulated core, at 1920x1080 and 1280x720, on the desk of a clean profile
// (`labs: false`), as a real desk (the sandbox's lockdown is off) and as the sandbox itself.
//   1. the bar has three islands (data-island left / centre / right), one mode switch that holds the network choice in its menu (no TEST | MAIN pair),
//      fits in one row and nothing in it is clipped (the layout probe, which also fails on any console error)
//   2. CANCEL ALL and FLATTEN ALL: whole, on screen, FLATTEN ALL red, and they do not move when a chip comes into the bar or a position opens
//   3. Desk Health & Guardrails lists the DMS, Crash mode, API budget, Recording and Fee savings; DMS ON puts a chip in the bar and the dot on the button;
//      the API budget at 75 % does too and at 40 % does not; Crash Mode too; the fee savings row opens the Execution Scorecard
//   4. Connect wallet opens the wizard (the button's aria-expanded follows the wizard's cell); an account with an agent shows the selector instead
//   5. `Flat` with no position, `Net ...` with one
//   6. the network menu: Mainnet and Testnet, the choice posts one /api/session, a switch to mainnet asks first
//   7. the sandbox keeps its own wording; LIVE is amber, framed and the bar's lower edge turns amber
// KERF_SHOTS=<folder> saves a screenshot of each. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { measureContrast, shortOfAA } from "./contrast-probe.mjs";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v121-header");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1920, 1080],
  [1280, 720],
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

/** the page's own tweaks of the state the simulated core pushes: merged into it one level deep, read by one mangle for the whole test */
async function tweakState(patch) {
  await desk.page.evaluate((p) => {
    window.__tweak = { ...(window.__tweak ?? {}), ...p };
    const box = window.__KERF_SANDBOX__;
    if (!box.__tweaking) {
      box.__tweaking = true;
      const was = box.mangle;
      box.mangle = (message) => {
        const out = was ? was(message) : message;
        if (out.t !== "state" || !window.__tweak) return out;
        const merged = { ...out };
        for (const [key, value] of Object.entries(window.__tweak)) merged[key] = value && typeof value === "object" && !Array.isArray(value) && out[key] ? { ...out[key], ...value } : value;
        return merged;
      };
    }
  }, patch);
  await desk.run(4);
}

/** a desk with a wallet, an agent and a saved account, as a core that has one says it in its hello */
async function withAccount(extra = {}) {
  await desk.page.evaluate((fields) => {
    const box = window.__KERF_SANDBOX__;
    const was = box.mangle;
    box.mangle = (message) => {
      const out = was ? was(message) : message;
      return out.t === "hello" ? { ...out, ...fields } : out;
    };
    const core = box.desk();
    core.send(core.hello());
  }, { account: "0x00000000000000000000000000000000000000c9", accounts: [{ name: "Main desk", address: "0x00000000000000000000000000000000000000c9" }], account_role: { kind: "master" }, agent: "0x00000000000000000000000000000000000000a1", agent_approved: true, ...extra });
  await desk.page.waitFor(() => document.querySelector("[data-hdr-account]")?.dataset.accountState !== "none", { what: "the account selector" });
  await desk.frame();
}

const box = (selector) =>
  desk.page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left * 10) / 10, top: Math.round(r.top * 10) / 10, right: Math.round(r.right * 10) / 10, bottom: Math.round(r.bottom * 10) / 10 };
  }, selector);

const buttonByText = (re) =>
  desk.page.evaluate((source) => {
    const re = new RegExp(source, "i");
    const el = [...document.querySelectorAll("header button")].find((b) => re.test(b.textContent.trim()));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const cut = el.scrollWidth > el.clientWidth + 1;
    return { text: el.textContent.trim(), left: r.left, right: r.right, top: r.top, bottom: r.bottom, inWindow: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight, cut, bg: style.backgroundColor, color: style.color, w: r.width };
  }, re.source);

/** the chip in full words, whatever level the bar is at (the short words are another span) */
const chipWords = (id) => desk.page.evaluate((i) => document.querySelector("header [data-health-chip=" + i + "] .fit-long-1")?.textContent.trim() ?? null, id);
const healthChips = () => desk.page.evaluate(() => [...document.querySelectorAll("header [data-health-chip]")].map((el) => el.dataset.healthChip));
const dot = () => desk.page.evaluate(() => document.querySelector("header [data-health-dot]")?.dataset.healthCount ?? null);
const openHealth = async () => {
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Desk Health & Guardrails"]') !== null, { what: "the Desk Health popover" });
  await desk.frame();
};
const closeHealth = async () => {
  await desk.key("Escape");
  await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Desk Health & Guardrails"]') === null, { what: "the popover closed" });
};
const healthRows = () => desk.page.evaluate(() => [...document.querySelectorAll('[role="dialog"][aria-label="Desk Health & Guardrails"] [data-health-row]')].map((el) => el.dataset.healthRow));

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: three islands, ONE mode switch with the network in its menu, no TEST | MAIN pair, one row, nothing clipped`, { skip }, async () => {
    await desk.open({ width, height, labs: false });
    await desk.asRealDesk();
    await desk.run(8);
    const facts = await desk.page.evaluate(() => {
      const bar = document.querySelector("header");
      const islands = [...bar.querySelectorAll(":scope > [data-island]")].map((el) => ({ name: el.dataset.island, left: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right, top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom }));
      const words = [...bar.querySelectorAll("button")].map((b) => b.textContent.trim().toLowerCase());
      return {
        islands,
        barHeight: bar.getBoundingClientRect().height,
        scrollOk: bar.scrollWidth <= bar.clientWidth + 1,
        switches: bar.querySelectorAll("[data-mode-switch]").length,
        networkGroup: bar.querySelectorAll('[aria-label="Network"][role="group"]').length,
        pair: words.filter((w) => /^(test|main|testnet|mainnet)$/.test(w)),
        mode: [...bar.querySelectorAll("[data-mode-switch] button")].map((b) => b.textContent.trim()),
        fit: bar.dataset.fit,
      };
    });
    assert.deepEqual(facts.islands.map((i) => i.name), ["left", "centre", "right"], "three islands, in that order");
    for (let i = 1; i < facts.islands.length; i += 1) assert.ok(facts.islands[i].left - facts.islands[i - 1].right >= 8, `air between the islands: ${JSON.stringify(facts.islands)}`);
    assert.ok(facts.islands.every((i) => i.left >= 0 && i.right <= width + 0.5 && Math.abs(i.top - facts.islands[0].top) < 20), "all three on one row, inside the window");
    assert.ok(facts.barHeight <= 56, `one row: the bar is ${facts.barHeight} px tall`);
    assert.equal(facts.scrollOk, true, "scrollWidth <= clientWidth + 1");
    assert.equal(facts.switches, 1, "one mode switch");
    assert.equal(facts.networkGroup, 0, "no separate network buttons");
    assert.deepEqual(facts.pair, [], "no TEST | MAIN pair in the bar");
    assert.deepEqual(facts.mode, ["Paper", "Live · mainnet", ""], "PAPER | Live · mainnet and the caret of the network menu");
    assert.equal(facts.fit, "0", "at this size, with an empty bar, nothing is squeezed");
    // the icon buttons of the right island have a name for the screen reader and a tooltip
    const icons = await desk.page.evaluate(() => [...document.querySelectorAll("[data-island=right] button")].filter((b) => !b.querySelector("[data-palette-key]") || true).map((b) => ({ name: b.getAttribute("aria-label") || b.textContent.trim(), title: b.title })));
    for (const label of ["Search", "Desk Health", "Setup", "Help and hotkeys", "Quit engine"]) {
      const found = icons.find((i) => i.name === label);
      assert.ok(found && found.title.length > 3, `${label}: a name and a tooltip: ${JSON.stringify(icons)}`);
    }
    assert.deepEqual(await desk.page.evaluate(() => [...document.querySelectorAll("header button")].filter((b) => !(b.getAttribute("aria-label") || b.textContent.trim())).map((b) => b.outerHTML.slice(0, 80))), [], "no button of the bar without a name");
    // the network menu is on the switch
    await desk.page.click(() => document.querySelector("[data-network-menu]"));
    await desk.page.waitFor(() => document.querySelector('[role="menu"][aria-label="Network"]') !== null, { what: "the network menu" });
    const menu = await desk.page.evaluate(() => [...document.querySelectorAll('[role="menu"][aria-label="Network"] [role="menuitemradio"]')].map((el) => [el.dataset.networkOption, el.getAttribute("aria-checked")]));
    assert.deepEqual(menu, [["mainnet", "true"], ["testnet", "false"]]);
    await shot(`header-network-menu-${at}`);
    await desk.key("Escape");
    await desk.page.waitFor(() => document.querySelector('[role="menu"][aria-label="Network"]') === null, { what: "the menu closed" });
    await shot(`header-idle-${at}`);
    await desk.probe(`the idle bar at ${at}`);
    assert.deepEqual(errors(), []);
  });

  test(`${at}: CANCEL ALL and FLATTEN ALL are whole and on screen, FLATTEN ALL is red, and neither moves when a chip comes or a position opens`, { skip }, async () => {
    await desk.open({ width, height, labs: false });
    await desk.asRealDesk();
    await desk.run(8);
    const cancel = await buttonByText(/^cancel all$/);
    const flatten = await buttonByText(/^flatten all$/);
    for (const b of [cancel, flatten]) {
      assert.ok(b && b.inWindow && !b.cut, `whole and on screen: ${JSON.stringify(b)}`);
      assert.ok(b.right <= width - 8, "and not against the edge");
    }
    // red: the solid red of the palette, white text
    const [r, g, bl] = flatten.bg.match(/\d+/g).map(Number);
    assert.ok(r > 180 && g < 90 && bl < 90, `FLATTEN ALL is the red one: ${flatten.bg}`);
    assert.equal(flatten.color, "rgb(255, 255, 255)");
    assert.notEqual(cancel.bg, flatten.bg, "and CANCEL ALL is not");
    const [cr, cg, cb] = cancel.color.match(/\d+/g).map(Number);
    assert.ok(cr > 200 && cg > 200 && cb > 200, `CANCEL ALL has a light label: ${cancel.color}`);
    // a chip comes (DMS ON) and a position opens: the two do not move
    await desk.post("/api/dms", { on: true });
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 3000 });
    await desk.run(8);
    await desk.page.waitFor(() => document.querySelector("header [data-health-chip=dms]") !== null, { what: "the DMS chip" });
    const cancel2 = await buttonByText(/^cancel all$/);
    const flatten2 = await buttonByText(/^flatten all$/);
    for (const [before, after] of [[cancel, cancel2], [flatten, flatten2]]) {
      assert.deepEqual([after.left, after.right, after.top, after.bottom], [before.left, before.right, before.top, before.bottom], `${before.text} did not move`);
    }
    // the second click of FLATTEN ALL asks in the same box: no width change, so nothing around it shifts
    await desk.press("^Flatten all$", "header");
    await desk.page.waitFor(() => [...document.querySelectorAll("header button")].some((b) => /^confirm flatten\?$/i.test(b.textContent.trim())), { what: "the question" });
    const asking = await buttonByText(/^confirm flatten\?$/);
    assert.ok(asking.inWindow && !asking.cut, "the question is whole");
    assert.deepEqual([asking.left, asking.right], [flatten.left, flatten.right], "in the box FLATTEN ALL had");
    await shot(`header-position-dms-${at}`);
    await desk.page.waitFor(() => ![...document.querySelectorAll("header button")].some((b) => /^confirm flatten\?$/i.test(b.textContent.trim())), { what: "the question lapses by itself", timeout: 6000 });
    await desk.probe(`the bar with a chip and a position at ${at}`);
    assert.deepEqual(errors(), []);
  });

  test(`${at}: Desk Health & Guardrails lists the DMS, Crash mode, API budget, Recording and Fee savings; DMS ON, a crash and an API budget over 70 % come into the bar and light the dot, 40 % does not`, { skip }, async () => {
    await desk.open({ width, height, labs: false });
    await desk.asRealDesk();
    await desk.run(8);
    assert.deepEqual(await healthChips(), [], "a quiet desk has no chip in the bar");
    assert.equal(await dot(), null, "and no dot on the button");
    // the rows
    await openHealth();
    const rows = await healthRows();
    for (const id of ["dms", "crash", "api", "rec", "fees"]) assert.ok(rows.includes(id), `a row for ${id}: ${rows}`);
    const named = await desk.page.evaluate(() => document.querySelector('[role="dialog"][aria-label="Desk Health & Guardrails"]').innerText);
    for (const word of [/Dead Man's Switch/, /Crash mode/, /API budget/, /Recording/, /Fee savings/]) assert.match(named, word);
    assert.match(await desk.text("[data-health-summary]"), /^all clear$/i);
    await shot(`health-popover-clear-${at}`);
    // every text of the bar and of the popover passes WCAG AA (4.5 to 1 for small text)
    const rowsRead = await desk.page.evaluate(measureContrast, '[data-island] *, [role="dialog"][aria-label="Desk Health & Guardrails"] *');
    assert.ok(rowsRead.length > 20, `the bar and the popover were measured (${rowsRead.length} texts)`);
    assert.deepEqual(shortOfAA(rowsRead).map((row) => JSON.stringify(row)), [], `${at}: text under AA`);
    const popup = await desk.page.evaluate(() => {
      const el = document.querySelector('[role="dialog"][aria-label="Desk Health & Guardrails"]');
      const r = el.getBoundingClientRect();
      const scrollers = [...el.querySelectorAll("*")].filter((n) => ["auto", "scroll"].includes(getComputedStyle(n).overflowY) && n.scrollHeight > n.clientHeight + 1).length;
      return { inWindow: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight, wide: el.scrollWidth <= el.clientWidth + 1, scrollers };
    });
    assert.deepEqual([popup.inWindow, popup.wide], [true, true], "whole, no horizontal scroll");
    assert.ok(popup.scrollers <= 1, "at most one scroller in it");
    await desk.probe(`the Desk Health popover at ${at}`);
    await closeHealth();

    // DMS ON: a chip and the dot
    await desk.post("/api/dms", { on: true });
    await desk.run(6);
    await desk.page.waitFor(() => document.querySelector("header [data-health-chip=dms]") !== null, { what: "the DMS chip" });
    assert.deepEqual(await healthChips(), ["dms"]);
    assert.equal(await chipWords("dms"), "DMS on");
    assert.equal(await dot(), "1");
    await openHealth();
    assert.match(await desk.text("[data-health-summary]"), /^1 item needs your eye$/i);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-health-row="dms"] [role="switch"]').getAttribute("aria-checked")), "true", "the row's switch says ON");
    // the switch of the row turns it off again, with no question
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector('[data-health-row="dms"] [role="switch"]'));
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/dms"), { what: "the request" });
    assert.deepEqual((await desk.requests("/api/dms")).map((r) => r.body), [{ on: false }]);
    await closeHealth();
    await desk.run(6);
    await desk.page.waitFor(() => document.querySelector("header [data-health-chip=dms]") === null, { what: "the chip gone" });
    assert.equal(await dot(), null);
    // turning it on from the row asks first (what firing it does)
    await openHealth();
    await desk.page.click(() => document.querySelector('[data-health-row="dms"] [role="switch"]'));
    await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Turn on the Dead Man\'s Switch"]') !== null, { what: "the confirmation" });
    assert.ok(await desk.exists('[data-callout="dms"]'), "with its warning");
    await desk.press("^Cancel$", '[role="dialog"][aria-label="Turn on the Dead Man\'s Switch"]');
    await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Turn on the Dead Man\'s Switch"]') === null, { what: "the dialog closed" });
    await closeHealth().catch(() => {});

    // the API budget: 40 % is quiet, 75 % comes into the bar
    await tweakState({ session: { rate_used: 4000, rate_cap: 10000 } });
    assert.deepEqual(await healthChips(), [], "40 % of the budget: no chip");
    assert.equal(await dot(), null, "and no dot");
    await tweakState({ session: { rate_used: 7500, rate_cap: 10000 } });
    await desk.page.waitFor(() => document.querySelector("header [data-health-chip=api]") !== null, { what: "the API chip" });
    assert.equal(await chipWords("api"), "API budget 75%");
    assert.equal(await dot(), "1");
    // Crash Mode joins it
    await tweakState({ crash_mode: { on: true, since_ms: Date.now(), rate: 900, baseline: 60, enter_at: 300, override: "auto", slowdown: 4, starts: 1, events: 5000 } });
    await desk.page.waitFor(() => document.querySelector("header [data-health-chip=crash]") !== null, { what: "the Crash Mode chip" });
    assert.deepEqual((await healthChips()).sort(), ["api", "crash"]);
    assert.equal(await dot(), "2");
    await shot(`header-chips-${at}`);
    const chipRows = await desk.page.evaluate(measureContrast, "header [data-chip]");
    assert.equal(chipRows.length, 2, "both chips were measured");
    assert.deepEqual(shortOfAA(chipRows).map((row) => JSON.stringify(row)), [], `${at}: the chips are readable`);
    await desk.probe(`the bar with two chips at ${at}`);
    // the fee savings row opens the Execution Scorecard, which hangs from the same button
    await openHealth();
    await desk.page.click(() => document.querySelector('[data-health-row="fees"]'));
    await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Execution scorecard"]') !== null, { what: "the Execution Scorecard" });
    assert.equal(await desk.exists('[role="dialog"][aria-label="Desk Health & Guardrails"]'), false, "the popover made way for it");
    const card = await desk.page.evaluate(() => { const r = document.querySelector('[role="dialog"][aria-label="Execution scorecard"]').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; });
    assert.ok(card, "whole in the window");
    await desk.key("Escape");
    await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Execution scorecard"]') === null, { what: "the scorecard closed" });
    assert.deepEqual(errors(), []);
  });

  test(`${at}: a bar full of chips keeps CANCEL ALL, FLATTEN ALL and the mode switch whole: the quietest chips leave the bar, the dot still counts them`, { skip }, async () => {
    await desk.open({ width, height, labs: false });
    await desk.asRealDesk();
    await withAccount();
    await desk.post("/api/dms", { on: true });
    await tweakState({ session: { rate_used: 9500, rate_cap: 10000 }, crash_mode: { on: true, since_ms: Date.now(), rate: 900, baseline: 60, enter_at: 300, override: "auto", slowdown: 4, starts: 1, events: 5000 }, recording: { on: true, dir: "x", written: 10, dropped: 3, bytes: 1000, ring_bytes: 64000000, segments: 1, first_ms: Date.now(), error: null } });
    await desk.run(8);
    await desk.page.waitFor(() => Number(document.querySelector("[data-health-dot]")?.dataset.healthCount) === 4, { what: "four things counted" });
    const facts = await desk.page.evaluate(() => {
      const bar = document.querySelector("header");
      return { fit: Number(bar.dataset.fit), hidden: Number(bar.dataset.chipsHidden ?? 0), shown: [...bar.querySelectorAll("[data-health-chip]")].filter((el) => getComputedStyle(el).display !== "none").length, scrollOk: bar.scrollWidth <= bar.clientWidth + 1 };
    });
    assert.equal(facts.scrollOk, true, "the bar does not overflow");
    assert.equal(facts.shown + facts.hidden, 4, `every chip is in the bar or counted as left: ${JSON.stringify(facts)}`);
    for (const re of [/^cancel all$/, /^flatten all$/]) {
      const b = await buttonByText(re);
      assert.ok(b.inWindow && !b.cut, `${b.text} whole`);
    }
    assert.ok(await desk.page.evaluate(() => { const b = document.querySelector("[data-mode-chip]"); return b.scrollWidth <= b.clientWidth + 1 && b.getBoundingClientRect().right <= innerWidth; }), "the mode switch whole");
    await shot(`header-full-${at}`);
    await desk.probe(`the full bar at ${at}`);
    // what left the bar is in the popover
    await openHealth();
    assert.match(await desk.text("[data-health-summary]"), /^4 items need your eye$/i);
    await closeHealth();
    assert.deepEqual(errors(), []);
  });

  test(`${at}: Connect wallet opens the connect wizard; an account with an agent shows the account selector, its menu and the agent's state`, { skip }, async () => {
    await desk.open({ width, height, labs: false });
    await desk.asRealDesk();
    await desk.run(8);
    const button = () => desk.page.evaluate(() => { const b = document.querySelector("[data-hdr-account]"); return { text: b.textContent.trim(), expanded: b.getAttribute("aria-expanded"), state: b.dataset.accountState, tag: b.tagName }; });
    const before = await button();
    assert.deepEqual([before.text, before.state, before.tag, before.expanded], ["Connect wallet", "none", "BUTTON", "false"]);
    // no agent column of its own: the state lives in the selector
    assert.equal(await desk.exists("header [data-agent]"), false);
    await shot(`header-connect-wallet-${at}`);
    await desk.page.click(() => document.querySelector("[data-hdr-account]"));
    // the wizard's cell is open: the button says so (brief B's wizard host draws it)
    await desk.page.waitFor(() => document.querySelector("[data-hdr-account]").getAttribute("aria-expanded") === "true", { what: "the wizard to be asked for" });
    // an account with an agent: the selector
    await desk.key("Escape").catch(() => {});
    await withAccount();
    const after = await button();
    assert.equal(after.state, "ready");
    assert.match(after.text, /^Main desk/);
    assert.equal(await desk.exists("header [data-agent]"), false, "an approved agent says nothing in the bar");
    await desk.page.click(() => document.querySelector("[data-hdr-account]"));
    await desk.page.waitFor(() => document.querySelector('[role="menu"]') !== null, { what: "the account menu" });
    assert.match(await desk.text("[data-agent-row]"), /Agent wallet 0x0000\.\.\.00a1 · Approved on chain/i);
    await shot(`header-account-menu-${at}`);
    await desk.key("Escape");
    // an agent that is not approved is a small amber word in the button itself
    await withAccount({ agent_approved: false });
    assert.equal(await desk.page.evaluate(() => document.querySelector("header [data-agent] .fit-long-2").textContent.trim()), "Approve agent");
    await desk.probe(`the account selector at ${at}`);
    assert.deepEqual(errors(), []);
  });

  test(`${at}: Flat with no position, Net with one (the split in the tooltip), Net with a short`, { skip }, async () => {
    await desk.open({ width, height, labs: false });
    await desk.asRealDesk();
    await desk.run(8);
    assert.equal(await desk.text("header [data-exposure]"), "Flat");
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 3000 });
    await desk.run(8);
    await desk.page.waitFor(() => /^Net \+\$/.test(document.querySelector("header [data-exposure]")?.innerText.replace(/\s+/g, " ").trim() ?? ""), { what: "Net +" });
    const text = await desk.text("header [data-exposure]");
    assert.match(text, /^Net \+\$[\d,]+$/, text);
    assert.match(await desk.page.evaluate(() => document.querySelector("header [data-exposure]").title), /^Open positions: 1 · gross \$[\d.]+K? · long \$[\d.]+K? \/ short \$0$/);
    await shot(`header-net-${at}`);
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: false, usd: 9000 });
    await desk.run(8);
    await desk.page.waitFor(() => /^Net −\$/.test(document.querySelector("header [data-exposure]")?.innerText.replace(/\s+/g, " ").trim() ?? ""), { what: "Net -" });
    await desk.probe(`the position status at ${at}`);
    assert.deepEqual(errors(), []);
  });
}

test("the network menu: the choice posts one /api/session, a switch to mainnet asks first, and the lit segment says the network", { skip }, async () => {
  await desk.open({ labs: false });
  await desk.asRealDesk();
  await desk.run(8);
  const label = () => desk.page.evaluate(() => [...document.querySelectorAll("header [data-mode-switch] button")].map((b) => b.textContent.trim()).filter(Boolean));
  assert.deepEqual(await label(), ["Paper", "Live · mainnet"]);
  // the sandbox's core refuses a network of its own: the switch is answered here, as a core that has one would
  await desk.page.evaluate(() => {
    const transport = window.__KERF_TRANSPORT__;
    const real = transport.fetch;
    window.__sessionBodies = [];
    transport.fetch = (path, init) => {
      if (path !== "/api/session") return real(path, init);
      const body = JSON.parse(init.body);
      window.__sessionBodies.push(body);
      const core = window.__KERF_SANDBOX__.desk();
      core.send({ ...core.hello(), network: body.network ?? "mainnet" });
      return Promise.resolve({ status: 200, json: () => Promise.resolve({ ok: true, data: { network: body.network, exec_mode: "paper" } }) });
    };
  });
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-network-menu]"));
  await desk.page.waitFor(() => document.querySelector('[data-network-option="testnet"]') !== null, { what: "the menu" });
  await desk.page.click(() => document.querySelector('[data-network-option="testnet"]'));
  await desk.page.waitFor(() => document.querySelector("[data-mode-switch]").dataset.network === "testnet", { what: "testnet" });
  assert.deepEqual(await desk.page.evaluate(() => window.__sessionBodies), [{ network: "testnet" }], "one request, naming the network");
  assert.deepEqual(await label(), ["Paper", "Live · testnet"]);
  // back to mainnet: asks first, Cancel changes nothing
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-network-menu]"));
  await desk.page.click(() => document.querySelector('[data-network-option="mainnet"]'));
  await desk.page.waitFor(() => document.querySelector('[role="dialog"][aria-label="Switch to mainnet"]') !== null, { what: "the question" });
  assert.equal(await desk.page.evaluate(() => window.__sessionBodies.length), 1, "nothing more sent before the answer");
  await desk.press("^Cancel$", '[role="dialog"][aria-label="Switch to mainnet"]');
  await desk.page.waitFor(() => document.querySelector('[role="dialog"]') === null, { what: "the question closed" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-mode-switch]").dataset.network), "testnet");
  assert.deepEqual(errors(), []);
});

test("the sandbox keeps its own wording, and LIVE is amber, framed and the bar's lower edge turns amber", { skip }, async () => {
  await desk.open({ labs: false });
  await desk.run(8);
  const facts = await desk.page.evaluate(() => ({ words: [...document.querySelectorAll("header [data-mode-switch] button")].map((b) => b.textContent.trim()).filter(Boolean), menu: document.querySelector("[data-network-menu]") !== null, status: document.querySelector("header [data-sandbox-status]")?.innerText.trim() ?? null, connect: document.querySelector("[data-hdr-account]")?.textContent.trim() }));
  assert.deepEqual(facts.words, ["Paper", "Live"], "the sandbox has no network to name");
  assert.equal(facts.menu, false, "and no network menu");
  assert.equal(facts.status, "Sandbox · simulated feed");
  assert.equal(facts.connect, "Connect wallet");
  await desk.probe("the sandbox bar");
  // a real desk that is LIVE
  await desk.asRealDesk();
  await desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    const was = box.mangle;
    box.mangle = (m) => { const o = was ? was(m) : m; return o.t === "hello" ? { ...o, exec_mode: "live", mode: "live", network: "mainnet" } : o; };
    box.desk().send({ ...box.desk().hello(), exec_mode: "live", mode: "live", network: "mainnet", sandbox: false });
  });
  await desk.page.waitFor(() => document.querySelector("[data-mode-chip]")?.dataset.modeChip === "live" && getComputedStyle(document.querySelector("[data-mode-chip]")).color === "rgb(239, 195, 88)", { what: "LIVE, in amber once its colour has settled" });
  await desk.frame();
  const live = await desk.page.evaluate(() => {
    const chip = document.querySelector("[data-mode-chip]");
    const style = getComputedStyle(chip);
    const bar = getComputedStyle(document.querySelector("header"));
    return { text: chip.textContent.trim(), color: style.color, weight: Number(style.fontWeight), dot: chip.querySelector("[data-live-dot]") !== null, border: style.borderColor, edge: bar.borderBottomColor, whole: chip.scrollWidth <= chip.clientWidth + 1 };
  });
  assert.equal(live.text, "Live · mainnet");
  assert.equal(live.color, "rgb(239, 195, 88)", "amber");
  assert.ok(live.weight >= 700, "bold");
  assert.ok(live.dot, "with its status dot");
  assert.ok(live.whole, "whole");
  assert.match(live.border, /rgb\(239, 195, 88\)/, "framed in amber");
  assert.match(live.edge, /239, 195, 88/, "the bar's lower edge is amber while LIVE");
  await desk.probe("the LIVE bar");
  assert.deepEqual(errors(), []);
});
