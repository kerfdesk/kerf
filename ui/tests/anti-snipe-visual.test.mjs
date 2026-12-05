// The Anti-Snipe Shield in a real browser on the desk's simulated core, at 1280x720 and 1920x1080: the block in Setup, Risk & Execution
// (three presets, all off, each with its two numbers), a switch that makes an ordinary rule the Rules tab shows, the rule's "needs
// Read-Only Market Feeds" state with its way to the switch, the feeds turned on from the consent dialog, a leading market that
// moves (the sandbox's quotes follow its simulated market) firing the rule: the Smart Maker's quote is pulled and held, the hold is
// shown on the Rules tab and in Setup, and the numbers typed into a preset reach its rule.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("anti-snipe");
});

after(async () => {
  await desk?.stop();
});

const BLOCK = '[data-setup-control="anti-snipe"]';
const preset = (id) => `${BLOCK} [data-snipe-preset="${id}"]`;
const NAME = "Anti-Snipe: BTC shock (Binance)";

async function openBlock() {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="risk"]'));
  await desk.page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
  await desk.page.waitFor((block) => document.querySelector(block) !== null, { args: [BLOCK], what: "the Anti-Snipe Shield block" });
  await desk.page.evaluate((block) => document.querySelector(block).scrollIntoView({ block: "start" }), BLOCK);
  await desk.frame();
}

const rowOf = (id) =>
  desk.page.evaluate(
    (selector) => {
      const row = document.querySelector(selector);
      if (!row) return null;
      const inputs = [...row.querySelectorAll("input[type=number]")].map((i) => i.value);
      return { on: row.dataset.snipeOn === "1", status: row.dataset.snipeStatus, inputs, state: row.querySelector("[data-snipe-state]")?.textContent.replace(/\s+/g, " ").trim() ?? "" };
    },
    preset(id),
  );

const rules = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/rules").body.data);

for (const [width, height] of [
  [1280, 720],
  [1920, 1080],
]) {
  test(`${width}x${height}: three presets, off by default; a switch makes a rule that waits for the feeds, the consent turns them on, a move of BTC fires it and the hold shows`, { skip }, async () => {
    await desk.open({ width, height, frozen: false });
    await openBlock();
    // off by default, with the numbers of the brief
    assert.deepEqual(await rowOf("btc-shock"), { on: false, status: "off", inputs: ["15", "2"], state: "" });
    assert.deepEqual((await rowOf("eth-shock")).inputs, ["20", "2"]);
    assert.deepEqual((await rowOf("coinbase-lead")).inputs, ["12", "1.5"]);
    assert.deepEqual((await rules()).rules, [], "no rule exists until a switch is on");
    assert.equal(await desk.exists(`${BLOCK} [data-snipe-feeds]`), true, "the block offers the feeds' switch while they are off");
    await desk.probe(`${width}x${height} Setup with the Anti-Snipe block`, "[data-setup]");

    // a Smart Maker resting on an alt, for the hold to pull
    await desk.post("/api/select", { coin: "HYPE" });
    await desk.post("/api/chase/start", { coin: "HYPE", is_buy: true, usd: 1000, offset_ticks: 8 });
    await desk.run(40);

    // the switch makes an ordinary rule
    await desk.press("BTC shock \\(Binance\\): OFF", preset("btc-shock"));
    await desk.page.waitFor((id) => document.querySelector(`[data-snipe-preset="${id}"]`)?.dataset.snipeOn === "1", { args: ["btc-shock"], what: "the preset on" });
    const saved = (await rules()).rules;
    assert.equal(saved.length, 1);
    assert.equal(saved[0].name, NAME);
    assert.equal(saved[0].enabled, true);
    assert.equal(saved[0].live, false, "armed for live only by the person");
    assert.deepEqual(saved[0].triggers, [{ kind: "reference_move", venue: "binance", coin: "BTC", bps: 15, window_ms: 2000, direction: "either" }]);
    assert.deepEqual(saved[0].actions, [{ kind: "cancel_makers", scope: "all" }, { kind: "pause_smart_maker", seconds: 10 }]);
    // it waits for the feeds, and says so, in Setup and on the Rules tab
    await desk.page.waitFor((id) => document.querySelector(`[data-snipe-preset="${id}"]`)?.dataset.snipeStatus === "needs_feeds", { args: ["btc-shock"], what: "the rule needs the feeds" });
    assert.match((await rowOf("btc-shock")).state, /NEEDS FEEDS · needs Read-Only Market Feeds/);
    await desk.page.click(() => document.querySelector('[data-setup] button[aria-label="Close"], [data-setup-close]') ?? [...document.querySelectorAll("[data-setup] button")].find((b) => b.textContent.trim() === "Close"));
    await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
    await desk.bottomTab("^Rules");
    const row = await desk.page.evaluate((name) => {
      const tr = [...document.querySelectorAll("[data-rules-tab] [data-rule-row]")].find((r) => r.textContent.includes(name));
      return { status: tr?.dataset.ruleStatus, chip: tr?.querySelector("[data-rule-status-chip]")?.textContent.trim(), link: tr?.querySelector("[data-rule-feeds]")?.textContent.trim(), actions: [...(tr?.querySelectorAll("[data-action-chip]") ?? [])].map((c) => c.textContent.trim()) };
    }, NAME);
    assert.deepEqual(row, { status: "needs_feeds", chip: "NEEDS FEEDS", link: "Needs Read-Only Market Feeds: turn on", actions: ["Cancel makers: all markets", "Pause maker 10 s"] });

    // the way to the switch: the consent dialog, in place
    await desk.page.click(() => document.querySelector("[data-rules-tab] [data-rule-feeds]"));
    await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") !== null, { what: "the consent dialog" });
    await desk.page.click(() => document.querySelector("[data-consent-enable]"));
    await desk.page.waitFor(() => document.querySelector("[data-reference-consent]") === null, { what: "the dialog closed" });
    await desk.run(8);
    await desk.page.waitFor((name) => [...document.querySelectorAll("[data-rules-tab] [data-rule-row]")].find((r) => r.textContent.includes(name))?.dataset.ruleStatus === "dry", { args: [NAME], what: "the rule on and waiting (v1.2.0: dry, it is not armed for a live desk)", timeout: 10_000 });
    assert.equal((await rules()).reference_allowed, true);

    // BTC moves 0.3% (30 bps against 15 in 2 s): the rule fires on the tick
    await desk.page.evaluate(() => {
      const sim = window.__KERF_SANDBOX__.desk();
      sim.groups.get(sim.byCoin.get("BTC").group).u *= 1.003;
    });
    await desk.run(3);
    await desk.page.waitFor(() => document.querySelector("[data-fire-row]") !== null, { what: "the fire in the log" });
    const fire = await desk.page.evaluate(() => {
      const tr = document.querySelector("[data-fire-row]");
      return { text: tr.textContent.replace(/\s+/g, " "), actions: [...tr.querySelectorAll("[data-fire-action]")].map((a) => a.dataset.fireAction) };
    });
    assert.match(fire.text, /BTC shock/);
    assert.match(fire.text, /BTC Binance \+\d+\.\d bps in 2000 ms/);
    assert.deepEqual(fire.actions, ["ok", "ok"]);
    assert.match(fire.text, /held for 10 s/);
    assert.equal(await desk.exists("[data-rules-hold]"), true, "the Rules tab says the Smart Maker is held");
    const chase = (await desk.state()).chases.find((c) => !c.outcome);
    assert.equal(chase.phase, "paused", "the task shows the hold");
    // Setup shows it too
    await openBlock();
    assert.equal(await desk.exists(`${BLOCK} [data-snipe-holding]`), true);
    assert.match(await desk.text(`${BLOCK} [data-snipe-holding]`), /Smart Maker held for \d+ s by Anti-Snipe: BTC shock \(Binance\)/);

    // a number typed into the preset reaches its rule
    await desk.typeInto(`${preset("btc-shock")} input[type=number]`, "25");
    await desk.page.waitFor((name) => window.__KERF_SANDBOX__.desk().request("GET", "/api/rules").body.data.rules.find((r) => r.name === name)?.triggers[0].bps === 25, { args: [NAME], what: "the new number saved into the rule", timeout: 10_000 });
    assert.deepEqual((await rowOf("btc-shock")).inputs, ["25", "2"]);
    // a number the core would refuse is said and not sent
    await desk.typeInto(`${preset("btc-shock")} input[type=number]`, "5000");
    await sleep(900);
    assert.equal((await rules()).rules[0].triggers[0].bps, 25, "the refused number was not sent");
    assert.match(await desk.text(preset("btc-shock")), /1 to 2,000 bps/);
    await desk.typeInto(`${preset("btc-shock")} input[type=number]`, "15");

    // the switch off keeps the rule (off) with its numbers
    await desk.press("BTC shock \\(Binance\\): ON", preset("btc-shock"));
    await desk.page.waitFor((id) => document.querySelector(`[data-snipe-preset="${id}"]`)?.dataset.snipeOn === "0", { args: ["btc-shock"], what: "the preset off" });
    assert.equal((await rules()).rules[0].enabled, false);
    await desk.probe(`${width}x${height} Setup after the preset fired`, "[data-setup]");
    assert.deepEqual(desk.page.errors, [], "no console error");
  });
}
