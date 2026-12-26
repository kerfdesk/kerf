// v1.2.2, found live on 2026-12-09: a PAUSE BOTS says why it is on (src/botsView.ts), and FLATTEN ALL's toast says what the run found on the
// account, not only what it cancelled (src/carry.ts). The simulated bots of the sandbox give their pause a reason too.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { botsChip, botsSummary, parseBots, pauseWhy } from "../src/botsView.ts";
import { flattenFoundNote } from "../src/carry.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const view = (extra = {}) => parseBots({ api_on: true, paused: false, headless: false, tasks: [], ...extra });
const FOUND = "the start-up check found 1 position(s), 0 resting order(s) and 0 exchange stop(s) on the account when this desk went LIVE: compare them with what you expect, then RESUME BOTS";

test("a pause carries its reason, and only a pause does", () => {
  const held = view({ paused: true, pause: { reason: "startup_check", text: FOUND, since_ms: 1765000000000 } });
  assert.deepEqual(held.pause, { reason: "startup_check", text: FOUND, since_ms: 1765000000000 });
  // (the words are for the person: the button is named as it reads on the screen)
  assert.deepEqual(pauseWhy(held), { name: "start-up check", text: FOUND.replace("RESUME BOTS", "Resume bots") });
  // the chip's tooltip says it too, and the first line of the panel stays what it was
  assert.match(botsChip(held).title, /new intents are refused\. Why: the start-up check found 1 position\(s\)/);
  assert.match(botsSummary(held), /^PAUSED: new intents are refused/);
  // each reason has a short name; one the page does not know is shown as the core names it
  for (const [reason, name] of [["requested", "asked for"], ["kill_switch", "kill switch"], ["agent_gone", "agent wallet refused"], ["later_reason", "later_reason"]]) {
    assert.equal(pauseWhy(view({ paused: true, pause: { reason, text: "x", since_ms: null } })).name, name);
  }
  // not paused: a reason left in the message is not shown
  assert.equal(view({ paused: false, pause: { reason: "requested", text: "x", since_ms: 1 } }).pause, null);
  assert.equal(pauseWhy(view()), null);
});

test("a core that gives no reason, or a broken one, shows the hold as before", () => {
  for (const pause of [undefined, null, "requested", [], {}, { reason: "requested" }, { reason: 7, text: "x" }, { reason: "requested", text: "" }]) {
    const held = view({ paused: true, pause });
    assert.equal(held.pause, null, JSON.stringify(pause));
    assert.equal(pauseWhy(held), null);
    assert.doesNotMatch(botsChip(held).title, /Why:/);
  }
  // a time that is not a number is no time
  assert.equal(view({ paused: true, pause: { reason: "requested", text: "x", since_ms: "soon" } }).pause.since_ms, null);
});

test("the panel shows the reason beside RESUME BOTS", () => {
  const source = readFileSync(path.join(UI, "src/components/BotsChip.tsx"), "utf8");
  assert.match(source, /const why = pauseWhy\(view\);/);
  assert.match(source, /\{why && \(\s*<p [^>]*data-bots-why[^>]*>/);
  // above the row of the buttons, under the summary
  assert.ok(source.indexOf("data-bots-why") > source.indexOf("data-bots-summary"));
  assert.ok(source.indexOf("data-bots-why") < source.indexOf("data-bots-pause"));
});

test("FLATTEN ALL's toast says what the run found", () => {
  // an older core and the sandbox say nothing of it: the words of before
  assert.deepEqual(flattenFoundNote({}), { text: "closing every position (reduce-only)", tone: "ok" });
  assert.deepEqual(flattenFoundNote(undefined), { text: "closing every position (reduce-only)", tone: "ok" });
  assert.deepEqual(flattenFoundNote({ state: "closing", closes: [{ coin: "ETH", szi: "0.0083" }, { coin: "SOL", szi: "-1.2" }] }), { text: "closing ETH 0.0083, SOL -1.2 (reduce-only)", tone: "ok" });
  assert.deepEqual(flattenFoundNote({ state: "closing", closes: [] }), { text: "the pairs close their own legs (reduce-only)", tone: "ok" });
  assert.deepEqual(flattenFoundNote({ state: "flat", closes: [] }), { text: "the account was read after the press: no position to close", tone: "ok" });
  const open = flattenFoundNote({ state: "positions_open", message: "the account was read after the press and shows ETH 1 - no close has been sent for it yet" });
  assert.equal(open.tone, "warn");
  assert.match(open.text, /shows ETH 1/);
  assert.equal(flattenFoundNote({ state: "positions_open" }).tone, "warn");
});

test("an account that was not read is never a success", () => {
  const unread = flattenFoundNote({ state: "unverified", account_read: false, closes: [] });
  assert.equal(unread.tone, "error");
  assert.match(unread.text, /positions are UNKNOWN, not closed/);
  assert.doesNotMatch(unread.text, /closing every position/);
  // the toast is built from it, with the tone it gives
  const source = readFileSync(path.join(UI, "src/components/RiskControls.tsx"), "utf8");
  assert.match(source, /const found = flattenFoundNote\(result\);/);
  assert.match(source, /\$\{found\.text\}\$\{flattenSpotNote\(body\.sell_spot, result\)\}`, found\.tone\);/);
});

// Behaviour, not the source line: since the kill switch holds the agents' proposals the sandbox's hold has a reason of its own
// (`pauseBecause`), and a person's press is still "requested".
test("the sandbox's bots say why they are paused: a person's press is requested, a kill switch says so, a hold that is on keeps its reason", async () => {
  const { SimBots } = await import("../src/demo/bots.ts");
  assert.equal(typeof SimBots, "function");
  let clock = 1765000000000;
  const bots = new SimBots({ now: () => clock, refuse: (message) => { throw new Error(message); }, mid: () => 100 });
  bots.start({ intent: "twap", coin: "ETH", side: "sell", usd: 100, seconds: 60 });
  // running: no pause in the message
  assert.equal(bots.message().paused, false);
  assert.equal(bots.message().pause, null);
  assert.equal(bots.pauseText, null);
  // PAUSE BOTS as a person's press (the route the chip uses): reason "requested", with the time it was put on
  bots.request("POST", "/api/bots/pause", {});
  let held = bots.message();
  assert.equal(held.paused, true);
  assert.equal(held.pause.reason, "requested");
  assert.match(held.pause.text, /PAUSE BOTS was asked for/);
  assert.equal(held.pause.since_ms, clock);
  assert.equal(bots.pauseText, null);
  // the working task is held
  assert.equal(held.tasks[0].state, "paused");
  // a kill switch while the hold is on does not rewrite why it is on
  bots.pauseBecause("kill_switch", "FLATTEN ALL was pressed");
  assert.equal(bots.message().pause.reason, "requested");
  // RESUME BOTS clears it, and the next hold the desk puts on itself carries its own reason and words
  bots.request("POST", "/api/bots/resume", {});
  assert.equal(bots.message().paused, false);
  assert.equal(bots.message().pause, null);
  assert.equal(bots.message().tasks[0].state, "working");
  clock += 5000;
  const words = "FLATTEN ALL was pressed: the kill switch holds the agents' proposals until RESUME BOTS";
  bots.pauseBecause("kill_switch", words);
  held = bots.message();
  assert.equal(held.paused, true);
  assert.equal(held.pause.reason, "kill_switch");
  assert.equal(held.pause.text, words);
  assert.equal(held.pause.since_ms, clock);
  assert.equal(bots.pauseText, words);
  assert.equal(held.tasks[0].state, "paused");
  // a person's own press after a resume is "requested" again: the kill switch's reason does not stay behind
  bots.request("POST", "/api/bots/resume", {});
  bots.request("POST", "/api/bots/pause", {});
  assert.equal(bots.message().pause.reason, "requested");
  assert.equal(bots.pauseText, null);
  // the page reads what the sandbox sends the way it reads the core's
  assert.equal(pauseWhy(parseBots(bots.message())).name, "asked for");
});
