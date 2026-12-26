// The Multi-Account Desk's decisions (src/multiDesk.ts): whether any of it shows (never with one saved wallet), how a follower is sized,
// what an account lacks before it may be armed and in whose words, the group's day against its limit, the words of the preview, and
// what FLATTEN ALL ACCOUNTS says it will do and did. The core makes the same checks in crates/kerf/src/desks_group.rs and refuses in the
// same words. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { armedAddresses, armingRefusal, choose, dayText, FLATTEN_LIST_FRESH_MS, flattenListAsOf, flattenListAt, flattenTargets, flattenWarning, groupLacks, groupReadout, lacksOf, multiAccountVisible, orderText, outcomeLine, parsePreview, previewTitle, readyState, reportHeadline, rowReasons, rowSummary, setupStepOf, sizingChoice, sizingWord, targetLine, todayOf, VERDICT_WORDS, COPY_CHANGED, sameCopyConfig } from "../src/multiDesk.ts";

const MAIN = "0x8c967e73e7b15087c42a10d344cff4c96d877f1d";
const SCALPS = "0x035605fc2f24d65300227189025e90a0d947f16c";
const CARRY = "0x1111111111111111111111111111111111111111";

const desk = (address, over = {}) => ({ address, name: "", shown: false, account: address, network: "mainnet", exec_mode: "paper", active: 0, account_value: 1000, upnl: 0, positions: [], copy_lead: false, ws_connected: true, ...over });
const feed = (...desks) => ({ desks, copy: null, max_desks: 3, max_desks_why: "each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address" });
const saved = (...pairs) => pairs.map(([name, address]) => ({ name, address }));
const config = (leader, ...followers) => ({ leader, followers: followers.map(([address, enabled = true]) => ({ address, sizing: { mode: "fixed", value: 1 }, enabled })), slippage_bps: 30 });

// ---- who sees any of it ----

test("with one saved wallet nothing of the Multi-Account Desk shows; two saved accounts or two desks bring it in", () => {
  assert.equal(multiAccountVisible(undefined, null), false);
  assert.equal(multiAccountVisible([], null), false);
  assert.equal(multiAccountVisible(saved(["Main", MAIN]), null), false);
  assert.equal(multiAccountVisible(saved(["Main", MAIN]), feed(desk(MAIN))), false, "one wallet, one desk");
  assert.equal(multiAccountVisible(saved(["Main", MAIN], ["Scalps", SCALPS]), null), true);
  assert.equal(multiAccountVisible(saved(["Main", MAIN]), feed(desk(MAIN), desk(SCALPS))), true, "two desks that already run");
  assert.equal(multiAccountVisible(undefined, feed(desk(MAIN), desk(SCALPS))), true);
});

// ---- how a follower is sized ----

test("a follower's sizing is a preset (0.5x, 1x, 2x), a multiplier of its own, or its share of equity", () => {
  assert.equal(sizingChoice({ mode: "fixed", ratio: "0.5" }), "0.5");
  assert.equal(sizingChoice({ mode: "fixed", ratio: "1" }), "1");
  assert.equal(sizingChoice({ mode: "fixed", ratio: "2.0" }), "2", "2.0 is the 2x preset");
  assert.equal(sizingChoice({ mode: "fixed", ratio: "1.5" }), "custom");
  assert.equal(sizingChoice({ mode: "fixed", ratio: "" }), "custom", "an empty field is no preset");
  assert.equal(sizingChoice({ mode: "equity", ratio: "1" }), "equity", "the ratio is not looked at in equity mode");
  assert.deepEqual(choose({ mode: "equity", ratio: "1" }, "0.5"), { mode: "fixed", ratio: "0.5" });
  assert.deepEqual(choose({ mode: "fixed", ratio: "0.5" }, "2"), { mode: "fixed", ratio: "2" });
  assert.deepEqual(choose({ mode: "fixed", ratio: "1" }, "equity"), { mode: "equity" });
  // Custom starts at 1.5 (no preset is that) and keeps a multiplier that was typed
  assert.deepEqual(choose({ mode: "fixed", ratio: "1" }, "custom"), { mode: "fixed", ratio: "1.5" });
  assert.deepEqual(choose({ mode: "equity", ratio: "1" }, "custom"), { mode: "fixed", ratio: "1.5" });
  assert.deepEqual(choose({ mode: "fixed", ratio: "3.25" }, "custom"), { mode: "fixed", ratio: "3.25" });
  assert.equal(sizingWord({ mode: "equity", ratio: "1" }), "equity share");
  assert.equal(sizingWord({ mode: "fixed", ratio: "0.50" }), "0.5x");
  assert.equal(sizingWord({ mode: "fixed", ratio: "1.25" }), "1.25x");
  assert.equal(sizingWord({ mode: "fixed", ratio: "abc" }), "?", "a multiplier that is not a number");
});

// ---- what an account lacks before it is armed ----

test("a PAPER desk needs no agent; a LIVE desk needs its own key, the exchange's word that it is approved, and an account that can trade", () => {
  assert.deepEqual(lacksOf(desk(SCALPS), "Scalps"), [], "PAPER sends no real order");
  const live = (over) => desk(SCALPS, { exec_mode: "live", agent: "0xa9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9", agent_approved: true, ...over });
  assert.deepEqual(lacksOf(live({}), "Scalps"), []);
  assert.deepEqual(lacksOf(live({ agent: null }), "Scalps").map((l) => [l.what, l.text]), [["agent_key", "Scalps (0x0356..f16c): no agent key of its own on this machine. Open Setup, Account & Mode, step 2 (Trade-only agent) for this account"]]);
  assert.deepEqual(lacksOf(live({ agent_approved: false }), "Scalps").map((l) => [l.what, l.text]), [["agent_not_approved", "Scalps (0x0356..f16c): its agent is not approved for this account. Approve it in Setup, Account & Mode, step 2"]]);
  assert.deepEqual(lacksOf(live({ agent_approved: null }), "Scalps").map((l) => l.what), ["agent_unverified"]);
  assert.deepEqual(lacksOf(live({ agent_approved: undefined }), "Scalps").map((l) => l.what), ["agent_unverified"], "an older core says nothing: not verified");
  // an account that cannot trade through an agent is a lack even in PAPER, in the core's words
  const vault = desk(SCALPS, { role: { kind: "unsupported", reason: "a vault is not traded by an agent" } });
  assert.deepEqual(lacksOf(vault, "Vault").map((l) => [l.what, l.text]), [["role", "Vault (0x0356..f16c): a vault is not traded by an agent"]]);
  // a desk that did not answer
  assert.deepEqual(lacksOf({ address: SCALPS, name: "", shown: false, error: "no answer within 2 s" }, "Scalps").map((l) => [l.what, l.text]), [["no_desk", "Scalps (0x0356..f16c): its desk did not answer (no answer within 2 s)"]]);
});

test("the group is the leader and every follower that is on; what each lacks is one sentence, joined into the refusal the core gives", () => {
  const settings = config(MAIN, [SCALPS], [CARRY, false]);
  assert.deepEqual(armedAddresses(settings), [MAIN, SCALPS], "a follower that is switched off is not armed");
  const accounts = saved(["Main", MAIN], ["Scalps", SCALPS], ["Carry", CARRY]);
  assert.deepEqual(groupLacks(settings, feed(desk(MAIN), desk(SCALPS)), accounts), []);
  assert.equal(armingRefusal([]), null);
  const lacks = groupLacks(settings, feed(desk(MAIN)), accounts);
  assert.deepEqual(lacks.map((l) => [l.address, l.what]), [[SCALPS, "no_desk"]]);
  assert.equal(lacks[0].text, "Scalps (0x0356..f16c): no desk runs for this account. Start it in the background first");
  const live = desk(SCALPS, { exec_mode: "live", agent: null });
  const both = groupLacks(settings, feed(desk(MAIN, { exec_mode: "live", agent: "0xa", agent_approved: false }), live), accounts);
  assert.equal(both.length, 2);
  assert.equal(armingRefusal(both), `copying is not armed: ${both.map((l) => l.text).join("; ")}`);
  // the step of Setup that gives an account what it lacks: none for a desk that does not run
  assert.equal(setupStepOf("no_desk"), null);
  assert.deepEqual(setupStepOf("agent_key"), { tab: "account", control: "agent" });
  assert.deepEqual(setupStepOf("agent_not_approved"), { tab: "account", control: "agent" });
  assert.deepEqual(setupStepOf("role"), { tab: "account", control: "connect-wallet" });
});

test("the ready state of a follower's row: off, no desk, what it lacks, PAPER or LIVE verified", () => {
  assert.deepEqual(readyState(false, desk(SCALPS), "Scalps"), { kind: "off", label: "Off", title: "Left out of the copy by its switch" });
  assert.equal(readyState(true, undefined, "Scalps").label, "No desk");
  assert.equal(readyState(true, desk(SCALPS), "Scalps").kind, "paper");
  const live = desk(SCALPS, { exec_mode: "live", agent: "0xa", agent_approved: true });
  assert.deepEqual([readyState(true, live, "Scalps").kind, readyState(true, live, "Scalps").label], ["ready", "Live · verified"]);
  assert.equal(readyState(true, { ...live, agent: null }, "Scalps").label, "No agent");
  assert.equal(readyState(true, { ...live, agent_approved: false }, "Scalps").label, "Agent not approved");
  assert.equal(readyState(true, { ...live, agent_approved: null }, "Scalps").label, "Agent not verified");
  assert.equal(readyState(true, { ...desk(SCALPS), role: { kind: "unsupported", reason: "x" } }, "Scalps").label, "Cannot trade");
  assert.equal(readyState(true, { address: SCALPS, name: "", shown: false, error: "x" }, "Scalps").label, "No answer");
});

// ---- the group's day ----

test("an account's day is the copy's figure while it runs, else its row's; none read is a dash, never $0.00", () => {
  const day = (total) => ({ realized_usd: total, unrealized_usd: 0, total_usd: total, fills: 1, complete: true });
  const rows = feed(desk(MAIN, { day: day(-12.3) }), desk(SCALPS));
  assert.equal(todayOf(MAIN, null, rows), -12.3);
  assert.equal(todayOf(SCALPS, null, rows), null, "no figure read");
  const status = { followers: [{ address: SCALPS.toUpperCase().replace("0X", "0x"), day_pnl_usd: 4 }] };
  assert.equal(todayOf(SCALPS, status, rows), 4, "the copy's figure first, whatever the letter case");
  assert.equal(todayOf(CARRY, null, null), null);
  assert.equal(dayText(null), "—");
  assert.equal(dayText(undefined), "—");
  assert.equal(dayText(4), "+$4.00");
  assert.equal(dayText(-12.3), "-$12.30");
  assert.equal(dayText(0), "$0.00", "a real zero is a zero");
});

test("the group's day against its limit: a tone for how much of the limit is used", () => {
  assert.deepEqual(groupReadout(null, null), { text: "no shared limit", used: null, tone: "quiet" });
  assert.deepEqual(groupReadout(500, null), { text: "limit $500.00 · not read yet", used: null, tone: "quiet" });
  assert.deepEqual(groupReadout(null, 12), { text: "today +$12.00 · no shared limit", used: null, tone: "quiet" });
  assert.deepEqual(groupReadout(500, 40), { text: "today +$40.00 of a $500.00 limit (0% used)", used: 0, tone: "ok" });
  assert.deepEqual(groupReadout(500, -100), { text: "today -$100.00 of a $500.00 limit (20% used)", used: 0.2, tone: "ok" });
  assert.equal(groupReadout(500, -349).tone, "ok");
  assert.equal(groupReadout(500, -350).tone, "warn", "from 70% on");
  assert.equal(groupReadout(500, -499.99).tone, "warn");
  assert.deepEqual(groupReadout(500, -500), { text: "today -$500.00 of a $500.00 limit (100% used)", used: 1, tone: "breach" });
  assert.equal(groupReadout(500, -900).used, 1, "never more than all of it");
});

// ---- the preview ----

const previewAnswer = (over = {}) => ({
  source: "example",
  leader: MAIN,
  leader_equity: 1000,
  fill: { coin: "SOAK2", is_buy: true, sz: 2, reduce: 0.5, open: 1.5, px: 12.3, spot: false, start_position: -0.5 },
  rows: [
    { address: SCALPS, name: "Scalps", enabled: true, verdict: "cut", ratio_words: "0.5x of every fill", orders: [{ size: "0.5", reduce_only: true, notional_usd: 6.15 }, { size: "0.81", reduce_only: false, notional_usd: 9.96 }], skipped: ["clipped by the largest order of $10.00: 0.81 instead of 1.5"], held_back: null, fee_bps: 0.5, fee_tier: "standard" },
    { address: CARRY, name: "Carry", enabled: false, verdict: "off", orders: [], skipped: [], held_back: null, note: "switched off in the settings" },
  ],
  ...over,
});

test("the preview is read leniently: an answer that is not one is null, a row that does not read is left out, an unknown verdict is a refusal", () => {
  assert.equal(parsePreview(null), null);
  assert.equal(parsePreview({}), null);
  assert.equal(parsePreview({ fill: {}, rows: "x" }), null);
  const parsed = parsePreview(previewAnswer());
  assert.equal(parsed.source, "example");
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].verdict, "cut");
  assert.deepEqual(parsed.rows[0].orders.map((o) => o.reduce_only), [true, false]);
  assert.equal(parsed.rows[1].note, "switched off in the settings");
  assert.equal(parsePreview(previewAnswer({ source: "anything" })).source, "last fill");
  const odd = parsePreview(previewAnswer({ rows: [{ address: SCALPS, verdict: "teleports" }, "junk", { name: "no address" }] }));
  assert.deepEqual(odd.rows.map((r) => [r.address, r.verdict]), [[SCALPS, "error"]]);
  assert.equal(parsePreview(previewAnswer({ fill: { coin: "X", sz: "not a number" } })).fill.sz, 0);
});

test("the preview says what each follower would do and why: orders, the cut, the hold-back and the fee its own tier puts on", () => {
  const preview = parsePreview(previewAnswer());
  assert.equal(previewTitle(preview, "SOAK2"), "Buy 2 SOAK2 (example): 0.5 closes, 1.5 opens");
  assert.equal(previewTitle({ ...preview, source: "last fill", fill: { ...preview.fill, is_buy: false, reduce: 0, open: 2 } }, "SOAK2"), "Sell 2 SOAK2 (the leader's last fill): 2 opens");
  assert.equal(orderText({ size: "0.81", reduce_only: false, notional_usd: 19.93 }, true), "Buys 0.81 open ($19.93)");
  assert.equal(orderText({ size: "1", reduce_only: true, notional_usd: 24.6 }, false), "Sells 1 reduce-only ($24.60)");
  assert.equal(rowSummary(preview.rows[0], true), "Buys 0.5 reduce-only ($6.15) + Buys 0.81 open ($9.96)");
  assert.equal(rowSummary(preview.rows[1], true), "switched off in the settings");
  assert.equal(rowSummary({ ...preview.rows[1], note: null, skipped: ["under the $10 minimum"] }, true), "nothing is sent");
  assert.equal(rowSummary({ ...preview.rows[1], note: null }, true), "nothing to send");
  assert.deepEqual(rowReasons(preview.rows[0]), ["Sizing: 0.5x of every fill", "clipped by the largest order of $10.00: 0.81 instead of 1.5", "Fee: 0.5 bps builder fee (its own standard tier)"]);
  assert.deepEqual(rowReasons({ ...preview.rows[0], held_back: "the market data is stale", fee_bps: 0, fee_tier: undefined, skipped: [] }), ["Sizing: 0.5x of every fill", "Held back: the market data is stale", "Fee: no builder fee"]);
  assert.deepEqual(rowReasons(preview.rows[1]), [], "a follower that sends nothing has no fee to speak of");
  assert.deepEqual(Object.keys(VERDICT_WORDS).sort(), ["cut", "error", "held", "no_desk", "nothing", "off", "sends"]);
  assert.equal(VERDICT_WORDS.cut, "Sends, cut");
});

// ---- FLATTEN ALL ACCOUNTS ----

test("the accounts FLATTEN ALL ACCOUNTS closes: the leader and every follower, the ones switched off too; with no settings every desk that runs", () => {
  const rows = feed(desk(MAIN, { name: "Main Desk", positions: [{ coin: "ETH", szi: "1", upnl: 0 }, { coin: "BTC", szi: "-1", upnl: 0 }] }), desk(SCALPS, { name: "Scalps", exec_mode: "live", positions: [{ coin: "SOL", szi: "4", upnl: 0 }] }), desk(CARRY));
  assert.deepEqual(
    flattenTargets(config(MAIN, [SCALPS], [CARRY, false]), rows).map((t) => [t.name, t.positions, t.live, t.off]),
    [["Main Desk", 2, false, false], ["Scalps", 1, true, false], ["0x1111...1111", 0, false, true]],
  );
  // an account of the settings without a desk is not on the list: nothing to flatten
  assert.deepEqual(flattenTargets(config(MAIN, [SCALPS]), feed(desk(MAIN))).map((t) => t.address), [MAIN]);
  // no settings: every desk
  assert.equal(flattenTargets(null, rows).length, 3);
  assert.equal(flattenTargets(null, null).length, 0);
  // an account named twice is listed once; a desk that did not answer is listed with nothing known of it
  assert.equal(flattenTargets(config(MAIN, [MAIN]), rows).length, 1);
  const unreachable = feed(desk(MAIN), { address: SCALPS, name: "Scalps", shown: false, error: "no answer" });
  assert.deepEqual(flattenTargets(config(MAIN, [SCALPS]), unreachable).map((t) => [t.positions, t.live]), [[0, false], [0, false]]);
});

test("the confirmation says what is about to happen, account by account, and says so when a desk is in LIVE", () => {
  const paper = [{ address: MAIN, name: "Main", positions: 0, live: false, off: false }];
  const live = [...paper, { address: SCALPS, name: "Scalps", positions: 2, live: true, off: true }];
  assert.equal(flattenWarning(paper).length, 2);
  assert.match(flattenWarning(paper)[0], /^Copying stops\. Then every account below cancels its resting orders and closes its positions with reduce-only orders/);
  assert.match(flattenWarning(paper)[1], /^The stops and targets of a closed position go with it\./);
  const lines = flattenWarning(live);
  assert.equal(lines.length, 3);
  assert.equal(lines[1], "A desk in Live sends real orders to Hyperliquid.");
  assert.equal(targetLine(paper[0]), "Main · no open position · Paper");
  assert.equal(targetLine(live[1]), "Scalps · 2 open positions · Live · switched off in the copy");
  assert.equal(targetLine({ ...live[1], positions: 1, live: false, off: false }), "Scalps · 1 open position · Paper");
});

// TASK part R, point 13: the list in the question is what the page last got; it says as of when, and an old one says how old
test("the question says as of when its list of accounts is: fresh by the clock, old with its age, and none when the page has none", () => {
  const clock = (ms) => `t${ms}`;
  const does = "KERF flattens the group as it has it when you press: the report names each account.";
  assert.deepEqual(flattenListAsOf(1_000, 1_900, clock, true), { text: `The list as read from KERF at t1000. ${does}`, old: false, short: "" });
  assert.equal(flattenListAsOf(1_000, 1_000 + FLATTEN_LIST_FRESH_MS, clock, true).old, false, "the list is read again as the pointer comes to the button: a few seconds is that read");
  // the read did not come: the list says how old it is
  assert.deepEqual(flattenListAsOf(1_000, 43_000, clock, true), { text: `The list is 42 s old (read from KERF at t1000): accounts and positions may have changed since. ${does}`, old: true, short: "list 42 s old" });
  // the page has lost KERF: so does a list of a second ago
  assert.deepEqual(flattenListAsOf(1_000, 3_000, clock, false), { text: `The list is 2 s old (read from KERF at t1000), and this page does not hear KERF now: accounts and positions may have changed since. ${does}`, old: true, short: "list 2 s old" });
  assert.equal(flattenListAsOf(0, 600_000, clock, false).short, "list 10 min old");
  assert.deepEqual(flattenListAsOf(null, 5, clock, true), { text: `This page has not read the group from KERF yet: the list may be incomplete. ${does}`, old: true, short: "group not read yet" });
  assert.equal(flattenListAsOf(2_000, 1_000, clock, false).short, "list 0 s old", "a clock that stepped back gives no negative age");
  // the list is as old as the older of its two parts: who is in the group, and what each account holds
  assert.equal(flattenListAt(5_000, 9_000), 5_000);
  assert.equal(flattenListAt(9_000, 5_000), 5_000);
  assert.equal(flattenListAt(null, 5_000), null);
  assert.equal(flattenListAt(5_000, null), null);
});

test("the report: how many accounts took the order and how many were seen flat, and one line each in the tone of what happened", () => {
  const outcome = (over) => ({ address: MAIN, name: "Main", ok: true, settled: true, text: "flat", engines_stopped: 0, orders_cancelled: 0, positions_before: 1, positions_left: 0, ...over });
  const flattened = { t_ms: 1, reason: "FLATTEN ALL ACCOUNTS", flattened: true, accounts: [outcome({}), outcome({ address: SCALPS, name: "Scalps", settled: false, text: "1 position left" }), outcome({ address: CARRY, name: "", ok: false, settled: false, text: "its desk did not answer" })] };
  assert.equal(reportHeadline(flattened), "FLATTEN ALL ACCOUNTS: 2 of 3 accounts took the order, 1 seen flat");
  assert.equal(reportHeadline({ ...flattened, accounts: [outcome({})] }), "FLATTEN ALL ACCOUNTS: 1 of 1 account took the order, 1 seen flat");
  assert.equal(reportHeadline({ t_ms: 1, reason: "the group's limit", flattened: false, accounts: [outcome({}), outcome({ ok: false })] }), "the group's limit: cancelled on 1 of 2 accounts");
  assert.deepEqual(outcomeLine(flattened.accounts[0]), { text: "Main: flat", tone: "ok" });
  assert.deepEqual(outcomeLine(flattened.accounts[1]), { text: "Scalps: 1 position left", tone: "warn" }, "took the order, not flat yet");
  assert.deepEqual(outcomeLine(flattened.accounts[2]), { text: "0x1111..1111: its desk did not answer", tone: "bad" }, "named by its short address when it has no name");
});

// v1.3.1 (look-131, L): the question of Start copying lists the settings the page read; the core starts with the ones it holds. The two are
// compared at the answer, and a difference is shown before anything starts.
test("the copy settings of the question against the core's: the same, or changed elsewhere", () => {
  const config = { leader: "0xAAAA", followers: [{ address: "0xB1", enabled: true, sizing: { mode: "ratio", value: 1 } }, { address: "0xB2", enabled: false, sizing: { mode: "ratio", value: 1 } }], slippage_bps: 30, group: { daily_loss_usd: 500, flatten_on_breach: true } };
  const copy = () => JSON.parse(JSON.stringify(config));
  assert.equal(sameCopyConfig(config, copy()), true);
  assert.equal(sameCopyConfig({ ...copy(), leader: "0xaaaa" }, config), true, "an address is the same in either case");
  assert.equal(sameCopyConfig({ ...copy(), stagger_ms: null }, config), true, "no stagger and auto are the same");
  const on = copy();
  on.followers[1].enabled = true;
  assert.equal(sameCopyConfig(on, config), false, "a follower switched on");
  const added = copy();
  added.followers.push({ address: "0xB3", enabled: true, sizing: { mode: "ratio", value: 1 } });
  assert.equal(sameCopyConfig(added, config), false, "a follower added");
  const sized = copy();
  sized.followers[0].sizing.value = 3;
  assert.equal(sameCopyConfig(sized, config), false, "a follower's size");
  assert.equal(sameCopyConfig({ ...copy(), leader: "0xCCCC" }, config), false, "the leader");
  assert.equal(sameCopyConfig({ ...copy(), group: { daily_loss_usd: null, flatten_on_breach: true } }, config), false, "the group's limit");
  assert.equal(sameCopyConfig(null, config), false);
  assert.equal(sameCopyConfig(null, null), true);
  assert.match(COPY_CHANGED, /^The copy settings were changed elsewhere since this question opened\. Nothing was started\./);
});
