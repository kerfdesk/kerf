// The desks of several accounts and Copy / Lead (src/desks.ts): the list as the core pushes it,
// who may be stopped and started, what the toasts of a switch say, the copy form's settings and
// the check the core makes of them (the Rust unit test of desks.rs holds the same cases), and how
// the copy's status and events read. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  backgroundLive,
  checkCopyConfig,
  configOf,
  copyAccounts,
  copyDesksRefusal,
  COPY_HELP,
  desksCapTitle,
  DESKS_LIMIT_WHY,
  MAX_COPYING_FOLLOWERS,
  MAX_DESKS,
  WS_PER_DESK,
  WS_PER_IP,
  copyEventText,
  copyModes,
  copyRoleOf,
  copyStartWarning,
  desyncButton,
  desyncText,
  deskCount,
  desksChip,
  draftOf,
  emptyFollower,
  equityMove,
  parseDesync,
  followerCounts,
  leftWork,
  outText,
  parseCopyStatus,
  parseDesks,
  positionsTitle,
  sameConfig,
  shortCopyAddress,
  STAGGER_AUTO_TEXT,
  STAGGER_WORDS,
  staggerLine,
  staggerMs,
  startable,
  startBlocker,
  stopBlocker,
  switchNotes,
  validStagger,
} from "../src/desks.ts";

const LEADER = "0x00000000000000000000000000000000000000a1";
const ONE = "0x00000000000000000000000000000000000000b1";
const TWO = "0x00000000000000000000000000000000000000b2";
const THREE = "0x00000000000000000000000000000000000000c3";
const SAVED = [LEADER, ONE, TWO];

const summary = (address, extra = {}) => ({
  address,
  name: "Main",
  shown: false,
  account: address,
  network: "mainnet",
  exec_mode: "paper",
  active: 0,
  account_value: 1000,
  upnl: 0,
  positions: [],
  copy_lead: false,
  ws_connected: true,
  ...extra,
});

const message = (over = {}) => ({ t: "desks", desks: [summary(LEADER, { shown: true, name: "Main Desk" }), summary(ONE, { name: "Scalps" })], copy: null, max_desks: 3, max_desks_why: "each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address", ...over });

const copyStatus = (over = {}) => ({
  running: true,
  leader: LEADER,
  started_ms: 1_000,
  fills: 3,
  missed: 0,
  followers: [{ address: ONE, copied: 2, skipped: 1, failed: 0, last: "sent []", equity_start: 1000, equity_now: 1012.4, stopped: null }],
  events: [{ t_ms: 2_000, follower: ONE, kind: "copied", text: "sent []" }],
  ...over,
});

test("the list is read as the core pushes it: the desk on screen first, a desk that did not answer by its reason, the copy's status", () => {
  const feed = parseDesks(message({ desks: [summary(LEADER, { shown: true, positions: [{ coin: "ETH", szi: "-0.5", upnl: 3.25 }] }), { address: ONE, name: "Scalps", shown: false, error: "no answer within 2 s" }], copy: copyStatus() }));
  assert.equal(feed.max_desks, 3);
  assert.equal(feed.max_desks_why, "each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address");
  assert.equal(feed.desks.length, 2);
  assert.deepEqual(feed.desks[0].positions, [{ coin: "ETH", szi: "-0.5", upnl: 3.25 }]);
  assert.equal(feed.desks[0].shown, true);
  assert.equal(feed.desks[1].error, "no answer within 2 s");
  assert.equal("exec_mode" in feed.desks[1], false);
  assert.equal(feed.copy.followers[0].equity_now, 1012.4);
  assert.equal(deskCount(feed), 2);
});

test("a message that is not a list is nothing, and a list with gaps is read without them", () => {
  assert.equal(parseDesks(null), null);
  assert.equal(parseDesks({ t: "desks" }), null);
  assert.equal(parseDesks({ desks: "x" }), null);
  const feed = parseDesks({ desks: [null, 7, { name: "no address" }, { address: ONE }], copy: "nope" });
  assert.equal(feed.desks.length, 1);
  assert.equal(feed.copy, null);
  assert.equal(feed.max_desks, 3, "the core's cap when it does not say");
  assert.equal(feed.max_desks_why, DESKS_LIMIT_WHY, "and its reason");
  const row = feed.desks[0];
  assert.deepEqual([row.shown, row.exec_mode, row.active, row.account_value, row.positions, row.copy_lead], [false, "paper", 0, null, [], false]);
  // a size the core sends as a number is shown as text
  assert.equal(parseDesks({ desks: [{ ...summary(ONE), positions: [{ coin: "BTC", szi: 2, upnl: null }] }] }).desks[0].positions[0].szi, "2");
});

test("the copy's status: counts and events kept, an event of a kind nobody knows dropped", () => {
  const status = parseCopyStatus({ ...copyStatus(), events: [{ t_ms: 1, follower: "", kind: "copied", text: "a" }, { t_ms: 2, follower: ONE, kind: "exploded", text: "b" }, { t_ms: 3, follower: ONE, kind: "stopped", text: "c" }, { kind: "failed" }] });
  assert.deepEqual(status.events.map((event) => event.kind), ["copied", "stopped"]);
  assert.equal(parseCopyStatus(null), null);
  assert.equal(parseCopyStatus([]), null);
  const bare = parseCopyStatus({});
  assert.deepEqual([bare.running, bare.leader, bare.followers, bare.events], [false, "", [], []]);
});

test("which side of the copy a desk is on, and what that does to Stop", () => {
  const copy = parseCopyStatus(copyStatus());
  assert.equal(copyRoleOf(LEADER.toUpperCase().replace("0X", "0x"), copy), "leader");
  assert.equal(copyRoleOf(ONE, copy), "follower");
  assert.equal(copyRoleOf(TWO, copy), null);
  assert.equal(copyRoleOf(ONE, null), null);
  const feed = parseDesks(message({ copy: copyStatus() }));
  assert.match(stopBlocker(feed.desks[1], copy), /^This desk is the follower of the copy: stop the copy first\.$/);
  assert.equal(stopBlocker({ address: TWO, name: "x", shown: false }, copy), null);
  assert.equal(stopBlocker(feed.desks[1], null), null);
});

test("saved accounts without a desk can be started, up to the cap; a desk that runs is an account of the copy even if it is not listed as saved", () => {
  const feed = parseDesks(message());
  const saved = [{ name: "Main", address: LEADER }, { name: "Scalps", address: ONE }, { name: "Hedge", address: TWO }];
  assert.deepEqual(startable(saved, feed).map((a) => a.name), ["Hedge"]);
  assert.deepEqual(startable(saved, null).length, 3, "no list yet: all of them");
  assert.equal(startBlocker(feed), null);
  assert.equal(startBlocker(null), null);
  // (v1.2.2) three desks, the one on screen included: each holds 3 WebSocket connections and Hyperliquid allows an IP address 10
  assert.deepEqual([MAX_DESKS, WS_PER_DESK, WS_PER_IP, MAX_COPYING_FOLLOWERS], [3, 3, 10, 2]);
  assert.ok(MAX_DESKS * WS_PER_DESK < WS_PER_IP, "one connection is left for kerf record or another tool");
  assert.equal(DESKS_LIMIT_WHY, "each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address");
  const full = parseDesks({ desks: Array.from({ length: 3 }, (_, i) => summary(`0x${String(i + 1).padStart(40, "0")}`)), max_desks: 3, max_desks_why: "each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address" });
  assert.equal(startBlocker(full), "At most 3 desks run at once (each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address): stop one in the desks list.");
  assert.equal(startBlocker(parseDesks({ desks: full.desks.slice(0, 2), max_desks: 3 })), null, "room for one more");
  assert.equal(desksCapTitle(full), "At most 3 desks run at once, the one on screen included: each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address. KERF keeps to 9 so that one is left for kerf record or another tool on this machine.");
  assert.equal(desksCapTitle(null), desksCapTitle(full), "the same words before the list is read");
  // a copy needs a desk for the leader and one for every follower that is switched on: the core's refusal, word for word
  assert.equal(copyDesksRefusal(0), null);
  assert.equal(copyDesksRefusal(2), null);
  assert.equal(copyDesksRefusal(3), "this copy has 3 followers switched on and needs 4 desks; at most 3 desks run at once (each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address): switch followers off until 2 are on");
  assert.match(COPY_HELP.desks, /at most 3 desks run at once \(each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address\): the leader and 2 followers copy at a time/);
  const accounts = copyAccounts([{ name: "Scalps", address: ONE }], feed);
  assert.deepEqual(accounts.map((a) => [a.name, a.address]), [["Scalps", ONE], ["Main Desk", LEADER]]);
});

test("the header chip: only while more than one desk runs, and it stands out when a desk in the background trades LIVE", () => {
  assert.equal(desksChip(null), null);
  assert.equal(desksChip(parseDesks(message({ desks: [summary(LEADER, { shown: true })] }))), null);
  const two = desksChip(parseDesks(message()));
  assert.equal(two.label, "2 desks");
  assert.equal(two.live, false);
  assert.match(two.title, /^2 desks run in this process: Main Desk \(on screen, PAPER\); Scalps \(PAPER\)\. Click to open the list\.$/);
  const live = parseDesks(message({ desks: [summary(LEADER, { shown: true }), summary(ONE, { name: "Scalps", exec_mode: "live", active: 2 })] }));
  assert.equal(backgroundLive(live), true);
  assert.equal(desksChip(live).live, true);
  assert.match(desksChip(live).title, /Scalps \(LIVE, 2 engines\).*A desk in the background is in Live: it trades real orders\./);
  // LIVE on the screen is the header's own switch: it does not light the chip
  const onScreen = parseDesks(message({ desks: [summary(LEADER, { shown: true, exec_mode: "live" }), summary(ONE)] }));
  assert.equal(backgroundLive(onScreen), false);
  // a desk that did not answer is listed, and is not LIVE
  const silent = parseDesks(message({ desks: [summary(LEADER, { shown: true }), { address: ONE, name: "Scalps", shown: false, error: "x" }] }));
  assert.equal(backgroundLive(silent), false);
  assert.match(desksChip(silent).title, /Scalps \(no answer\)/);
});

test("the positions of a desk, one per line, in the tooltip", () => {
  assert.equal(positionsTitle(parseDesks(message()).desks[0]), "No open position");
  const row = parseDesks({ desks: [summary(ONE, { positions: [{ coin: "ETH", szi: "1.5", upnl: 12.5 }, { coin: "BTC", szi: "-0.01", upnl: -3 }, { coin: "SOL", szi: "4", upnl: null }] })] }).desks[0];
  assert.equal(positionsTitle(row), "ETH 1.5 +$12.50\nBTC -0.01 -$3.00\nSOL 4 —");
});

test("a switch of account: the toast of the switch, of the desk that keeps running and of the desk that came back", () => {
  const target = { name: "Scalps", address: ONE };
  assert.deepEqual(switchNotes({ network: "mainnet", resumed: false, left_running: null }, target, null), [{ text: "Switched to Scalps (0x0000...00b1)", tone: "ok" }]);
  assert.deepEqual(switchNotes({ unchanged: true }, target, null), [{ text: "Scalps is the account on screen already", tone: "info" }]);
  assert.deepEqual(switchNotes({ resumed: true, left_running: null }, target, null), [{ text: "Back to Scalps: its desk ran in the background", tone: "ok" }]);
  const left = { name: "Main Desk", active: 1, copying: false };
  assert.deepEqual(switchNotes({ resumed: false, left_running: LEADER }, target, left).map((note) => note.text), ["Switched to Scalps (0x0000...00b1)", "Main Desk keeps running in the background (1 engine at work)"]);
  assert.deepEqual(switchNotes({ resumed: true, left_running: LEADER }, target, { name: "Main Desk", active: 3, copying: true }).map((note) => note.text), ["Back to Scalps: its desk ran in the background", "Main Desk keeps running in the background (3 engines at work, in the copy)"]);
  // the desk that left was not in the list: it is named by its address
  assert.equal(switchNotes({ left_running: LEADER }, target, null)[1].text, "0x0000...00a1 keeps running in the background (its stops and protectors go on)");
  assert.equal(leftWork(0, true), "in the copy");
  assert.equal(leftWork(0, false), "its stops and protectors go on");
});

// ---------------------------------------------------------------------------------------------
// the settings of the copy

test("the form of a saved setting and back: the same setting, with its limits, its ratio and its switch", () => {
  const config = {
    leader: LEADER,
    slippage_bps: 25,
    followers: [
      { address: ONE, sizing: { mode: "equity" }, max_order_usd: null, max_position_usd: 5000, kill_loss_usd: 100, enabled: true },
      { address: TWO, sizing: { mode: "fixed", value: 0.5 }, max_order_usd: 250.5, max_position_usd: null, kill_loss_usd: null, enabled: false },
    ],
  };
  const draft = draftOf(config);
  assert.deepEqual(draft.followers[0], { address: ONE, mode: "equity", ratio: "1", maxOrder: "", maxPosition: "5000", killLoss: "100", enabled: true });
  assert.deepEqual(draft.followers[1], { address: TWO, mode: "fixed", ratio: "0.5", maxOrder: "250.5", maxPosition: "", killLoss: "", enabled: false });
  assert.equal(draft.slippage, "25");
  const back = configOf(draft);
  assert.ok(sameConfig(back.config, config), "the form describes the setting it came from");
  assert.deepEqual(draftOf(null), { leader: "", followers: [], slippage: "30", dailyLoss: "", flatten: true, stagger: "" });
});

// ---------------------------------------------------------------------------------------------
// Copy Stagger (v1.1.2): 0 to 100 ms between one follower's order and the next; empty is auto and stays null

test("Copy Stagger: an empty field is null (auto), a number round-trips, and the form says what the core says of a bad one", () => {
  const base = { leader: LEADER, followers: [{ ...emptyFollower(ONE) }], slippage: "30" };
  assert.equal(configOf(base).config.stagger_ms, null, "a draft without the field is auto");
  assert.equal(configOf({ ...base, stagger: "" }).config.stagger_ms, null, "left empty it stays null");
  assert.equal(configOf({ ...base, stagger: "  " }).config.stagger_ms, null);
  for (const [text, ms] of [["0", 0], ["25", 25], ["100", 100], [" 40 ", 40]]) assert.equal(configOf({ ...base, stagger: text }).config.stagger_ms, ms, text);
  for (const text of ["101", "-1", "12.5", "fast", "1e3"]) assert.deepEqual(configOf({ ...base, stagger: text }), { error: STAGGER_WORDS }, text);
  // the form of a saved setting shows it, and an unset one shows nothing
  assert.equal(draftOf({ leader: LEADER, followers: [], slippage_bps: 30, stagger_ms: 40 }).stagger, "40");
  assert.equal(draftOf({ leader: LEADER, followers: [], slippage_bps: 30, stagger_ms: null }).stagger, "");
  assert.equal(draftOf({ leader: LEADER, followers: [], slippage_bps: 30 }).stagger, "", "an older core sends none");
  assert.equal(draftOf({ leader: LEADER, followers: [], slippage_bps: 30, stagger_ms: 0 }).stagger, "0", "0 is a choice, not nothing");
});

test("Copy Stagger: the core's check, the same-setting rule and the auto rule (25 ms from three followers on)", () => {
  const follower = (address) => ({ address, sizing: { mode: "equity" }, enabled: true });
  const config = (over = {}) => ({ leader: LEADER, followers: [follower(ONE)], slippage_bps: 30, ...over });
  assert.equal(checkCopyConfig(config(), SAVED).config.stagger_ms, null, "omitted comes back null");
  assert.equal(checkCopyConfig(config({ stagger_ms: 25 }), SAVED).config.stagger_ms, 25);
  for (const stagger_ms of [-1, 101, 12.5, NaN, Infinity]) assert.equal(checkCopyConfig(config({ stagger_ms }), SAVED).error, STAGGER_WORDS, String(stagger_ms));
  assert.ok(validStagger(0) && validStagger(100) && !validStagger(101) && !validStagger(-1) && !validStagger(0.5));
  assert.equal(sameConfig(config(), config({ stagger_ms: null })), true, "none and null are the same");
  assert.equal(sameConfig(config(), config({ stagger_ms: 25 })), false);
  assert.equal(sameConfig(config({ stagger_ms: 25 }), config({ stagger_ms: 30 })), false);
  assert.deepEqual([staggerMs(null, 2), staggerMs(null, 3), staggerMs(undefined, 7), staggerMs(0, 5), staggerMs(60, 1)], [{ ms: 0, auto: true }, { ms: 25, auto: true }, { ms: 25, auto: true }, { ms: 0, auto: false }, { ms: 60, auto: false }]);
  assert.equal(STAGGER_AUTO_TEXT, "auto: 25 ms from 3 followers");
  assert.equal(staggerLine(null, 2), "auto: no pause with 2 followers (from 3: 25 ms)");
  assert.equal(staggerLine(null, 3), "auto: 25 ms between followers' orders with 3 followers");
  assert.equal(staggerLine(0, 5), "no pause between followers' orders");
  assert.equal(staggerLine(60, 1), "60 ms between followers' orders");
});

test("the form is read before anything is sent: what is not a number is named like the core names it", () => {
  const base = { leader: LEADER, followers: [{ ...emptyFollower(ONE) }], slippage: "30" };
  assert.deepEqual(configOf(base).config.followers[0], { address: ONE, sizing: { mode: "equity" }, enabled: true, max_order_usd: null, max_position_usd: null, kill_loss_usd: null });
  assert.deepEqual(configOf({ ...base, leader: "" }), { error: "choose the leader" });
  assert.deepEqual(configOf({ ...base, followers: [emptyFollower("")] }), { error: "choose the account of follower 1" });
  assert.deepEqual(configOf({ ...base, slippage: "" }), { error: "the slippage cap is 1 to 500 bps" });
  assert.deepEqual(configOf({ ...base, slippage: "fast" }), { error: "the slippage cap is 1 to 500 bps" });
  assert.deepEqual(configOf({ ...base, followers: [{ ...emptyFollower(ONE), mode: "fixed", ratio: "" }] }), { error: "0x0000..00b1: a fixed multiplier is from 0.01 to 10" });
  assert.deepEqual(configOf({ ...base, followers: [{ ...emptyFollower(ONE), mode: "fixed", ratio: "0.25" }] }).config.followers[0].sizing, { mode: "fixed", value: 0.25 });
  assert.deepEqual(configOf({ ...base, followers: [{ ...emptyFollower(ONE), maxPosition: "lots" }] }), { error: "0x0000..00b1: the largest position is a positive amount in USD, or empty" });
  assert.deepEqual(configOf({ ...base, followers: [{ ...emptyFollower(ONE), killLoss: "x" }] }), { error: "0x0000..00b1: the loss limit is a positive amount in USD, or empty" });
  // an equity follower's ratio field is not read
  assert.ok(configOf({ ...base, followers: [{ ...emptyFollower(ONE), ratio: "garbage" }] }).config);
});

test("the core's check of the settings, case by case (the cases of desks.rs)", () => {
  const follower = (address, over = {}) => ({ address, sizing: { mode: "equity" }, enabled: true, ...over });
  const config = (followers, over = {}) => ({ leader: LEADER, followers, slippage_bps: 30, ...over });
  const checked = checkCopyConfig(config([follower(ONE), follower(TWO.toUpperCase().replace("0X", "0x"), { sizing: { mode: "fixed", value: 0.5 } })]), SAVED);
  assert.equal(checked.config.followers[1].address, TWO, "addresses in one form");
  assert.equal(checkCopyConfig(config([follower(ONE)], { leader: LEADER.toUpperCase().replace("0X", "0x") }), SAVED).config.leader, LEADER);
  const refused = (c, saved = SAVED) => checkCopyConfig(c, saved).error;
  assert.equal(refused(config([])), "a leader has 1 to 7 followers, these settings 0");
  assert.equal(refused(config(Array.from({ length: 8 }, (_, i) => follower(`0x${String(i + 1).padStart(40, "0")}`)))), "a leader has 1 to 7 followers, these settings 8");
  assert.equal(refused(config([follower(LEADER)])), "the leader cannot follow itself");
  assert.equal(refused(config([follower(ONE), follower(ONE)])), "0x0000..00b1 follows twice");
  assert.equal(refused(config([follower(THREE)])), "the follower 0x0000..00c3 is not a saved account of this network");
  assert.equal(refused(config([follower(ONE)]), [ONE, TWO]), "the leader 0x0000..00a1 is not a saved account of this network");
  for (const value of [0, 0.005, -1, NaN, 10.5, 100, Infinity]) assert.equal(refused(config([follower(ONE, { sizing: { mode: "fixed", value } })])), "0x0000..00b1: a fixed multiplier is from 0.01 to 10", String(value));
  for (const value of [0.01, 0.5, 1, 2, 10]) assert.ok(checkCopyConfig(config([follower(ONE, { sizing: { mode: "fixed", value } })]), SAVED).config, `${value} is allowed`);
  // the group's limit: a positive amount or none (the words of GroupLimits in desks.rs)
  for (const daily_loss_usd of [0, -5, NaN, 100_000_001]) assert.equal(refused(config([follower(ONE)], { group: { daily_loss_usd, flatten_on_breach: true } })), "the group's daily loss limit is a positive amount in USD, or empty", String(daily_loss_usd));
  assert.deepEqual(checkCopyConfig(config([follower(ONE)], { group: { daily_loss_usd: 150, flatten_on_breach: false } }), SAVED).config.group, { daily_loss_usd: 150, flatten_on_breach: false });
  assert.deepEqual(checkCopyConfig(config([follower(ONE)]), SAVED).config.group, { daily_loss_usd: null, flatten_on_breach: true }, "an older setting has no limit and flattens");
  assert.equal(refused(config([follower("nope")])), '"nope" is not an account address');
  assert.equal(refused(config([follower(ONE)], { leader: "0x12" })), '"0x12" is not an account address');
  assert.equal(refused(config([follower(ONE, { max_order_usd: -5 })])), "0x0000..00b1: the largest order is a positive amount in USD, or empty");
  assert.equal(refused(config([follower(ONE, { max_position_usd: 0 })])), "0x0000..00b1: the largest position is a positive amount in USD, or empty");
  assert.equal(refused(config([follower(ONE, { kill_loss_usd: NaN })])), "0x0000..00b1: the loss limit is a positive amount in USD, or empty");
  assert.ok(checkCopyConfig(config([follower(ONE, { max_order_usd: null, max_position_usd: undefined })]), SAVED).config, "empty limits are fine");
  for (const slippage_bps of [0.5, 0, 501, NaN]) assert.equal(refused(config([follower(ONE)], { slippage_bps })), "the slippage cap is 1 to 500 bps", String(slippage_bps));
  assert.ok(checkCopyConfig(config([follower(ONE)], { slippage_bps: 500 }), SAVED).config);
  assert.equal(shortCopyAddress(LEADER), "0x0000..00a1");
  assert.equal(shortCopyAddress("0x12"), "0x12");
});

test("two forms of one setting are the same, a change is not", () => {
  const a = { leader: LEADER, slippage_bps: 30, followers: [{ address: ONE, sizing: { mode: "equity" }, enabled: true }] };
  const b = { leader: LEADER.toUpperCase().replace("0X", "0x"), slippage_bps: 30, followers: [{ address: ONE, sizing: { mode: "equity" }, max_order_usd: null, max_position_usd: null, kill_loss_usd: null, enabled: true }] };
  assert.equal(sameConfig(a, b), true);
  assert.equal(sameConfig(a, { ...b, slippage_bps: 31 }), false);
  assert.equal(sameConfig(a, { ...b, followers: [{ ...b.followers[0], enabled: false }] }), false);
  assert.equal(sameConfig(a, { ...b, followers: [{ ...b.followers[0], sizing: { mode: "fixed", value: 1 } }] }), false);
  assert.equal(sameConfig(a, { ...b, followers: [{ ...b.followers[0], max_order_usd: 10 }] }), false);
  assert.equal(sameConfig(a, { ...b, followers: [] }), false);
  // the group's limit is part of the setting; no group and the default group are the same
  assert.equal(sameConfig(a, { ...b, group: { daily_loss_usd: null, flatten_on_breach: true } }), true);
  assert.equal(sameConfig(a, { ...b, group: { daily_loss_usd: 50, flatten_on_breach: true } }), false);
  assert.equal(sameConfig(a, { ...b, group: { daily_loss_usd: null, flatten_on_breach: false } }), false);
});

// ---------------------------------------------------------------------------------------------
// what the copy's status shows

test("a follower's line: the counts, the equity from the start to now, the way it left", () => {
  assert.equal(followerCounts({ copied: 12, skipped: 3, failed: 0 }), "12 copied · 3 skipped · 0 failed");
  assert.equal(equityMove(1000, 1012.4), "$1,000.00 → $1,012.40 (+$12.40)");
  assert.equal(equityMove(1000, 985), "$1,000.00 → $985.00 (-$15.00)");
  assert.equal(equityMove(null, 50), "— → $50.00");
  assert.equal(equityMove(50, null), "$50.00 → —");
  assert.equal(equityMove(null, null), "—");
  assert.equal(outText({ stopped: "equity fell $12.00 since copying started (limit $10.00)" }), "Out: equity fell $12.00 since copying started (limit $10.00)");
  assert.equal(outText({ stopped: null }), null);
});

test("the events: an order the core sent as a list reads as a sentence, anything else as it is", () => {
  const sent = (text) => copyEventText({ kind: "copied", text });
  assert.equal(sent('sent [{"limit_px":"1601.2","reduce_only":true,"size":"0.5"}]'), "sent 0.5 reduce-only no worse than 1601.2");
  assert.equal(sent('sent [{"limit_px":"1601.2","reduce_only":true,"size":"0.5"},{"limit_px":"1601.2","reduce_only":false,"size":"1"}]'), "sent 0.5 reduce-only no worse than 1601.2 + 1 open no worse than 1601.2");
  assert.equal(sent('nothing sent: ["an open of 0.001 ($1.20) is under the $10 minimum"]'), "nothing sent: an open of 0.001 ($1.20) is under the $10 minimum");
  assert.equal(sent('nothing sent: ["clipped by the largest order of $50.00: 0.03 instead of 0.1","an open of 0.001 ($1.20) is under the $10 minimum"]'), "nothing sent: clipped by the largest order of $50.00: 0.03 instead of 0.1; an open of 0.001 ($1.20) is under the $10 minimum");
  assert.equal(sent("sent []"), "sent []", "nothing to say about an empty list");
  assert.equal(sent("sent [not json]"), "sent [not json]");
  assert.equal(sent("copying 0xa1 to 2 follower(s)"), "copying 0xa1 to 2 follower(s)");
  assert.equal(sent("the follower desk did not answer in 10 s"), "the follower desk did not answer in 10 s");
});

test("starting a copy says which desks trade real orders", () => {
  const feed = parseDesks(message({ desks: [summary(LEADER, { shown: true, name: "Main Desk", exec_mode: "live" }), summary(ONE, { name: "Scalps" }), summary(TWO, { name: "Hedge", exec_mode: "live" })] }));
  const config = { leader: LEADER, followers: [{ address: ONE, sizing: { mode: "equity" }, enabled: true }, { address: TWO, sizing: { mode: "equity" }, enabled: false }] };
  assert.deepEqual(copyModes(config, feed), { live: ["Main Desk"], paper: ["Scalps"] }, "a follower that is switched off trades nothing");
  const lines = copyStartWarning(copyModes(config, feed));
  assert.match(lines[0], /^These desks are in Live and trade real orders on Hyperliquid: Main Desk\.$/);
  assert.match(lines[1], /real money, until you press Stop\.$/);
  assert.ok(lines.includes("In Paper, simulated: Scalps."));
  assert.equal(lines.at(-1), "Copying is off at every start of KERF.");
  const paper = copyStartWarning({ live: [], paper: ["A", "B"] });
  assert.deepEqual(paper, ["Every desk of this copy is in Paper: the copied orders are simulated.", "Copying is off at every start of KERF."]);
  assert.deepEqual(copyModes(config, null), { live: [], paper: [] });
});

test("a group direction desync is read as the core sends it, and said with who is on which side of the leader", () => {
  const FOLLOWER = "0x00000000000000000000000000000000000000b1";
  const rows = parseDesync([
    { follower: FOLLOWER, coin: "HYPE", leader_szi: "-2.5", follower_szi: "1.5", since_ms: 1234 },
    { follower: FOLLOWER, coin: "@107", leader_szi: 3, follower_szi: -0.25, since_ms: 5 },
    { follower: "", coin: "BTC", leader_szi: "1", follower_szi: "-1", since_ms: 1 },
    { follower: FOLLOWER, coin: "", leader_szi: "1", follower_szi: "-1", since_ms: 1 },
    { follower: FOLLOWER, coin: "ETH", leader_szi: "x", follower_szi: "-1", since_ms: 1 },
    { follower: FOLLOWER, coin: "ETH", follower_szi: "-1" },
    null,
    "text",
  ]);
  assert.deepEqual(rows, [
    { follower: FOLLOWER, coin: "HYPE", leader_szi: "-2.5", follower_szi: "1.5", since_ms: 1234 },
    { follower: FOLLOWER, coin: "@107", leader_szi: "3", follower_szi: "-0.25", since_ms: 5 },
  ]);
  for (const odd of [undefined, null, 0, "x", {}, []]) assert.deepEqual(parseDesync(odd), [], JSON.stringify(odd));
  assert.equal(desyncText(rows[0], "HYPE"), "Group direction desync: 0x0000...00b1 is long 1.5 HYPE while the leader is short 2.5");
  assert.equal(desyncText(rows[1], "HYPE/USDC"), "Group direction desync: 0x0000...00b1 is short 0.25 HYPE/USDC while the leader is long 3");
  assert.equal(desyncText({ ...rows[0], leader_szi: "0.0" }, "HYPE"), "Group direction desync: 0x0000...00b1 is still long 1.5 HYPE while the leader is flat");
  assert.equal(desyncButton("HYPE"), "Align (close follower's HYPE)");
  // the copy's status carries them; an older core sends none: an empty list
  const status = parseCopyStatus({ running: true, leader: "0xaa", followers: [], events: [], desync: [{ follower: FOLLOWER, coin: "HYPE", leader_szi: "-2.5", follower_szi: "1.5", since_ms: 9 }] });
  assert.equal(status.desync.length, 1);
  assert.deepEqual(parseCopyStatus({ running: true, leader: "0xaa", followers: [], events: [] }).desync, []);
});
