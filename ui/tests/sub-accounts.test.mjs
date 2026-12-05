// The sub-accounts of the connected master wallet as a list in the Multi-Account Desk (src/subAccounts.ts): which wallet is asked
// about, what each row says, which button each row gets, and how the answer follows the desk's settings after one joins. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  actionOf,
  ADD_TITLE,
  addedText,
  addRequest,
  afterSettings,
  ASK_TTL_MS,
  askedMaster,
  askFresh,
  askKey,
  equityText,
  IN_DESK_WORDS,
  inSettings,
  MAX_FOLLOWERS,
  nameOfSub,
  shown,
  standingOf,
  summaryOf,
  viewsOf,
} from "../src/subAccounts.ts";

const MASTER = "0x8c967e73e7b15087c42a10d344cff4c96d877f1d";
const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000a2";
const C = "0x00000000000000000000000000000000000000b1";

const sub = (address, over = {}) => ({ name: "Scalps", address, account_value: 29.78, spot_usdc: 0.22, equity_usd: 30, withdrawable_usd: 22.5, saved: false, in_group: false, ...over });
const answer = (...subs) => ({ master: MASTER, sub_accounts: subs });
const off = { copy: "off", followers: 0 };
const follower = (address, enabled = false) => ({ address, sizing: { mode: "fixed", value: 1 }, max_order_usd: null, max_position_usd: null, kill_loss_usd: null, enabled });
const config = (...followers) => ({ leader: MASTER, followers, slippage_bps: 30, group: { daily_loss_usd: null, flatten_on_breach: true } });

test("only a connected wallet that is a master is asked about; everything else lists nothing", () => {
  assert.equal(askedMaster({ account: MASTER, account_role: { kind: "master" } }), MASTER);
  assert.equal(askedMaster({ account: A, account_role: { kind: "sub", master: MASTER } }), null, "a sub-account has no sub-accounts of its own to list");
  assert.equal(askedMaster({ account: MASTER, account_role: { kind: "unknown" } }), null, "a role Hyperliquid has not confirmed yet");
  assert.equal(askedMaster({ account: MASTER, account_role: { kind: "unsupported", reason: "a vault" } }), null);
  assert.equal(askedMaster({ account: null, account_role: { kind: "master" } }), null, "no wallet is connected");
  assert.equal(askedMaster(null), null);
  assert.equal(askedMaster(undefined), null);
});

test("the answer belongs to a wallet of a network and is kept for a minute, so a panel that opens again does not ask again", () => {
  assert.equal(askKey("mainnet", MASTER.toUpperCase().replace("0X", "0x")), askKey("mainnet", MASTER), "the letter case of an address is no other wallet");
  assert.notEqual(askKey("mainnet", MASTER), askKey("testnet", MASTER));
  assert.equal(ASK_TTL_MS, 60_000);
  assert.equal(askFresh(1_000, 1_000 + ASK_TTL_MS - 1), true);
  assert.equal(askFresh(1_000, 1_000 + ASK_TTL_MS), false);
  assert.equal(askFresh(5_000, 4_000), false, "a clock that stepped back asks again");
});

test("a row's button: add, already in the desk, or why it cannot be added now, in the core's words", () => {
  const free = sub(A);
  assert.deepEqual(actionOf(free, off), { kind: "add" });
  assert.deepEqual(actionOf(sub(A, { in_group: true }), off), { kind: "in_desk" });
  // copying runs: its settings are not touched, the core says "copying runs: stop copying first"
  assert.deepEqual(actionOf(free, { copy: "running", followers: 2 }), { kind: "blocked", why: "Copying runs: stop copying first" });
  // a copy that ended is kept until Stop, and the core refuses just the same: the page says what to press
  const ended = actionOf(free, { copy: "ended", followers: 2 });
  assert.equal(ended.kind, "blocked");
  assert.match(ended.why, /^The last copy ended and is not cleared yet: press Stop copying first$/);
  // the seventh follower is the last
  assert.deepEqual(actionOf(free, { copy: "off", followers: MAX_FOLLOWERS - 1 }), { kind: "add" });
  const full = actionOf(free, { copy: "off", followers: MAX_FOLLOWERS });
  assert.equal(full.kind, "blocked");
  assert.match(full.why, /^The desk has 7 followers already, the most: remove one in the Multi-Account Desk first$/);
  // an account that is in the desk is said to be, whatever else is the case
  assert.deepEqual(actionOf(sub(A, { in_group: true }), { copy: "running", followers: 7 }), { kind: "in_desk" });
});

test("the standing comes from the settings the page holds and the status the core pushes", () => {
  assert.deepEqual(standingOf(null, null), { copy: "off", followers: 0 });
  assert.deepEqual(standingOf(config(follower(A), follower(B)), null), { copy: "off", followers: 2 });
  assert.deepEqual(standingOf(config(follower(A)), { running: true }), { copy: "running", followers: 1 });
  assert.deepEqual(standingOf(config(follower(A)), { running: false }), { copy: "ended", followers: 1 });
  assert.deepEqual(standingOf(undefined, undefined), { copy: "off", followers: 0 });
});

test("a row says the name, the short address and the equity; a balance the exchange did not give is a dash, never $0.00", () => {
  const rows = viewsOf(answer(sub(A, { name: "Scalps", equity_usd: 30 }), sub(B, { name: "  ", equity_usd: null, withdrawable_usd: null }), sub(C, { name: "Carry", equity_usd: 1650.5, saved: true })), off);
  assert.deepEqual(rows.map((row) => [row.name, row.short, row.equity, row.saved]), [
    ["Scalps", "0x0000...00a1", "$30.00", false],
    ["Sub 0x0000...00a2", "0x0000...00a2", "—", false],
    ["Carry", "0x0000...00b1", "$1,650.50", true],
  ]);
  assert.match(rows[1].equityTitle, /did not report this account's balance/);
  assert.match(rows[0].equityTitle, /^Equity \$30\.00 · withdrawable \$22\.50 \(perps wallet and spot USDC\)$/);
  assert.equal(equityText(0), "$0.00", "a real zero is a zero");
  assert.equal(equityText(null), "—");
  assert.equal(equityText(undefined), "—");
  assert.equal(equityText(Number.NaN), "—");
  assert.equal(equityText(12_345.67), "$12,346", "whole dollars from five figures on: a row is short");
  assert.equal(equityText(9_999.99), "$9,999.99");
  assert.equal(nameOfSub({ name: "Hedge", address: A }), "Hedge");
  assert.equal(viewsOf(null, off).length, 0);
});

test("a row without a withdrawable figure has the equity alone in its title", () => {
  const [row] = viewsOf(answer(sub(A, { withdrawable_usd: null })), off);
  assert.equal(row.equityTitle, "Equity $30.00 (perps wallet and spot USDC)");
});

test("the block is there only when the wallet has sub-accounts", () => {
  assert.equal(shown(null), false, "an ask that failed shows nothing");
  assert.equal(shown(answer()), false, "a master with none shows nothing");
  assert.equal(shown(answer(sub(A))), true);
});

test("the summary counts the sub-accounts and the ones the desk holds", () => {
  assert.equal(summaryOf(answer(sub(A))), "1 sub-account");
  assert.equal(summaryOf(answer(sub(A), sub(B))), "2 sub-accounts");
  assert.equal(summaryOf(answer(sub(A), sub(B, { in_group: true }), sub(C, { in_group: true }))), "3 sub-accounts · 2 in the desk");
  assert.equal(summaryOf(null), "0 sub-accounts");
});

test("after the settings change every row follows them, and an account that joined is saved", () => {
  const before = answer(sub(A), sub(B), sub(C, { saved: true }));
  const joined = afterSettings(before, config(follower(A)));
  assert.deepEqual(joined.sub_accounts.map((s) => [s.address, s.in_group, s.saved]), [
    [A, true, true],
    [B, false, false],
    [C, false, true],
  ]);
  assert.equal(before.sub_accounts[0].in_group, false, "the answer it was made from is not changed");
  // the leader is in the desk too, whatever the letter case of its address
  const leading = afterSettings(answer(sub(MASTER.toUpperCase().replace("0X", "0x"))), config());
  assert.equal(leading.sub_accounts[0].in_group, true);
  // settings that were removed take the rows out of the desk again (a saved account stays saved)
  const gone = afterSettings(joined, null);
  assert.deepEqual(gone.sub_accounts.map((s) => s.in_group), [false, false, false]);
  assert.equal(gone.sub_accounts[0].saved, true);
  assert.equal(inSettings(config(follower(A)), A.toUpperCase().replace("0X", "0x")), true);
  assert.equal(inSettings(config(follower(A)), B), false);
  assert.equal(inSettings(null, A), false);
  assert.equal(inSettings(config(), MASTER), true, "the leader");
});

test("the add request carries the address and the name Hyperliquid gave it; with no name the core names it", () => {
  assert.deepEqual(addRequest(sub(A, { name: "Scalps" })), { address: A, name: "Scalps" });
  assert.deepEqual(addRequest(sub(A, { name: "  Scalps  " })), { address: A, name: "Scalps" });
  assert.deepEqual(addRequest(sub(A, { name: "" })), { address: A });
  assert.deepEqual(addRequest(sub(A, { name: "   " })), { address: A });
});

test("the words say what the button does and what is left to do", () => {
  assert.match(ADD_TITLE, /switched off/);
  assert.match(ADD_TITLE, /fixed 1x, no cap/);
  assert.match(ADD_TITLE, /verified agent/);
  assert.match(addedText("Scalps"), /^Scalps is in the Multi-Account Desk as a follower, switched off\./);
  assert.match(addedText("Scalps"), /switch it on when its agent is verified/);
  assert.equal(IN_DESK_WORDS, "In the desk");
});
