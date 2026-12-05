// The multi-account overview of Setup (src/accounts.ts): a figure the exchange did not give is a
// dash and never a zero, the order of the rows, the totals row, and the sub-accounts offered for
// saving. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACCOUNTS_REFRESH_MS,
  accountTotals,
  cellText,
  defaultSubName,
  discoverBlocker,
  exactText,
  masterOf,
  moneyText,
  nameProblem,
  nextSort,
  pnlText,
  readAtText,
  readText,
  skippedText,
  sortAccounts,
  unsavedSubs,
} from "../src/accounts.ts";

const MASTER = "0x8c967e73e7b15087c42a10d344cff4c96d877f1d";
const SUB = "0x035605fc2f24d65300227189025e90a0d947f16c";

function glance(over = {}) {
  return { address: MASTER, name: "Main", selected: false, account_value: 100, margin_used: 10, withdrawable: 90, positions: 1, unrealized_pnl: 2.5, spot_usdc: 5, error: null, ...over };
}

const blank = { account_value: null, margin_used: null, withdrawable: null, positions: null, unrealized_pnl: null, spot_usdc: null };

test("a figure the exchange did not give is a dash, never $0.00; a real zero stays $0.00", () => {
  const unknown = glance(blank);
  for (const column of ["account_value", "margin_used", "withdrawable", "positions", "unrealized_pnl", "spot_usdc"]) assert.equal(cellText(unknown, column), "—", column);
  const zero = glance({ account_value: 0, margin_used: 0, withdrawable: 0, positions: 0, unrealized_pnl: 0, spot_usdc: 0 });
  assert.equal(cellText(zero, "account_value"), "$0.00");
  assert.equal(cellText(zero, "positions"), "0");
  assert.equal(cellText(zero, "unrealized_pnl"), "+$0.00");
  assert.equal(cellText(glance({ unrealized_pnl: -4.25, account_value: 1520.555 }), "unrealized_pnl"), "-$4.25");
  assert.equal(cellText(glance({ account_value: 1520.555 }), "account_value"), "$1,520.56");
  assert.equal(cellText(glance({ account_value: Number.NaN }), "account_value"), "—");
});

test("from $10,000 a figure is shown in whole dollars, to the cent below it; the exact figure is on offer for the tooltip", () => {
  assert.equal(moneyText(9_999.99), "$9,999.99");
  assert.equal(moneyText(10_000), "$10,000");
  assert.equal(moneyText(123_456.78), "$123,457");
  assert.equal(moneyText(1_123_456.77), "$1,123,457");
  assert.equal(moneyText(0), "$0.00");
  assert.equal(moneyText(null), "—");
  assert.equal(pnlText(-12_345.67), "-$12,346");
  assert.equal(pnlText(12_345.67), "+$12,346");
  assert.equal(pnlText(-9_999.5), "-$9,999.50");
  assert.equal(pnlText(undefined), "—");
  assert.equal(cellText(glance({ account_value: 123_456.78 }), "account_value"), "$123,457");
  assert.equal(exactText(123_456.78), "$123,456.78");
  assert.equal(exactText(-12_345.67, true), "-$12,345.67");
  assert.equal(exactText(1_520.55), null, "already shown to the cent");
  assert.equal(exactText(null), null);
  const totals = accountTotals([glance({ account_value: 9_000.5 }), glance({ address: "0x02", account_value: 9_000.5 })]);
  assert.equal(moneyText(totals.account_value), "$18,001", "a total is rounded after it is added up");
});

test("the refresh is every 30 s", () => {
  assert.equal(ACCOUNTS_REFRESH_MS, 30_000);
});

test("sorting: figures from the largest, names from A, an unknown figure always last, the order they came in on a tie", () => {
  const rows = [
    glance({ address: "0x01", name: "beta", account_value: 50 }),
    glance({ address: "0x02", name: "Alpha", account_value: null }),
    glance({ address: "0x03", name: "gamma", account_value: 900 }),
    glance({ address: "0x04", name: "delta", account_value: 50 }),
    glance({ address: "0x05", name: "eps", account_value: 0 }),
  ];
  const ids = (sort) => sortAccounts(rows, sort).map((row) => row.address.slice(-2));
  assert.deepEqual(ids(null), ["01", "02", "03", "04", "05"], "no sort: as they came");
  assert.deepEqual(ids({ column: "account_value", descending: true }), ["03", "01", "04", "05", "02"]);
  assert.deepEqual(ids({ column: "account_value", descending: false }), ["05", "01", "04", "03", "02"], "unknown stays last when ascending too");
  assert.deepEqual(ids({ column: "name", descending: false }), ["02", "01", "04", "05", "03"]);
  assert.deepEqual(ids({ column: "name", descending: true }), ["03", "05", "04", "01", "02"]);
  assert.deepEqual(rows.map((row) => row.address.slice(-2)), ["01", "02", "03", "04", "05"], "the input is not reordered");
});

test("a click on a header: first its natural order, then the reverse, then the saved order again", () => {
  let sort = null;
  sort = nextSort(sort, "account_value");
  assert.deepEqual(sort, { column: "account_value", descending: true });
  sort = nextSort(sort, "account_value");
  assert.deepEqual(sort, { column: "account_value", descending: false });
  sort = nextSort(sort, "account_value");
  assert.equal(sort, null);
  sort = nextSort(null, "name");
  assert.deepEqual(sort, { column: "name", descending: false });
  assert.deepEqual(nextSort(sort, "positions"), { column: "positions", descending: true }, "another column starts over");
  assert.deepEqual(nextSort(nextSort(sort, "name"), "name"), null);
});

test("totals add up the accounts that were read; an account that failed adds nothing anywhere", () => {
  const rows = [
    glance({ address: "0x01", account_value: 1500.25, margin_used: 200, withdrawable: 1000, positions: 2, unrealized_pnl: -10.5, spot_usdc: 50 }),
    glance({ address: "0x02", account_value: 29.75, margin_used: 0, withdrawable: 29.75, positions: 0, unrealized_pnl: 0, spot_usdc: 0.25 }),
    glance({ address: "0x03", ...blank, error: "Hyperliquid answered 429" }),
  ];
  const totals = accountTotals(rows);
  assert.equal(totals.read, 2);
  assert.equal(totals.of, 3);
  assert.ok(Math.abs(totals.account_value - 1530) < 1e-9);
  assert.equal(totals.margin_used, 200);
  assert.equal(totals.positions, 2);
  assert.ok(Math.abs(totals.unrealized_pnl + 10.5) < 1e-9);
  assert.ok(Math.abs(totals.spot_usdc - 50.25) < 1e-9);
  assert.equal(readText(totals), "2 of 3 read");
  // a failed account with figures left over from before still adds nothing
  const stale = accountTotals([glance({ account_value: 1000, error: "timed out" }), glance({ address: "0x02", account_value: 5 })]);
  assert.equal(stale.account_value, 5);
  assert.equal(stale.read, 1);
});

test("totals: a column nobody gave is null, not $0.00; no accounts at all give nothing", () => {
  const rows = [glance({ address: "0x01", ...blank, account_value: 10 }), glance({ address: "0x02", ...blank, account_value: 20, spot_usdc: 0 })];
  const totals = accountTotals(rows);
  assert.equal(totals.account_value, 30);
  assert.equal(totals.margin_used, null);
  assert.equal(totals.positions, null);
  assert.equal(totals.spot_usdc, 0, "a real zero is a total of 0");
  assert.equal(cellText({ ...glance(blank), spot_usdc: totals.margin_used }, "spot_usdc"), "—");
  const none = accountTotals([]);
  assert.deepEqual(none, { read: 0, of: 0, account_value: null, margin_used: null, withdrawable: null, positions: null, unrealized_pnl: null, spot_usdc: null });
  const allFailed = accountTotals([glance({ ...blank, error: "x" })]);
  assert.equal(allFailed.account_value, null);
  assert.equal(readText(allFailed), "0 of 1 read");
});

test("when it was read, and what an overview leaves out", () => {
  assert.equal(readAtText(0), "not read yet");
  assert.equal(readAtText(null), "not read yet");
  assert.match(readAtText(1_795_800_000_000), /^read \d\d:\d\d:\d\d$/);
  assert.equal(skippedText(0), null);
  assert.equal(skippedText(1), "1 more saved account is not shown: an overview reads 20 at a time.");
  assert.equal(skippedText(7), "7 more saved accounts are not shown: an overview reads 20 at a time.");
});

test("the master whose sub-accounts are listed: the active master, or the master of the active sub-account", () => {
  assert.equal(masterOf({ account: MASTER, account_role: { kind: "master" } }), MASTER);
  assert.equal(masterOf({ account: SUB, account_role: { kind: "sub", master: MASTER } }), MASTER);
  assert.equal(masterOf({ account: MASTER, account_role: { kind: "unknown" } }), null);
  assert.equal(masterOf({ account: MASTER, account_role: { kind: "unsupported", reason: "x" } }), null);
  assert.equal(masterOf({ account: null, account_role: { kind: "master" } }), null);
  assert.equal(discoverBlocker({ account: MASTER, account_role: { kind: "master" } }), null);
  assert.equal(discoverBlocker({ account: SUB, account_role: { kind: "sub", master: MASTER } }), null);
  assert.match(discoverBlocker({ account: null, account_role: { kind: "unknown" } }), /Save an account first/);
  assert.match(discoverBlocker({ account: MASTER, account_role: { kind: "unknown" } }), /not confirmed the role/);
  assert.match(discoverBlocker({ account: MASTER, account_role: { kind: "unsupported", reason: "a vault" } }), /cannot be traded: a vault/);
});

test("sub-accounts: Hyperliquid's name is the default, an empty one gets the address, what is saved is not offered again", () => {
  assert.equal(defaultSubName({ name: " Scalps ", address: SUB }), "Scalps");
  assert.equal(defaultSubName({ name: "", address: SUB }), "Sub 0x0356...f16c");
  assert.equal(nameProblem("  "), "give the account a name");
  assert.equal(nameProblem("Carry"), null);
  const subs = [
    { name: "Scalps", address: SUB, account_value: 29.78, spot_usdc: 0.22, saved: false },
    { name: "Carry", address: "0x1111111111111111111111111111111111111111", account_value: null, spot_usdc: null, saved: true },
    { name: "New", address: "0x2222222222222222222222222222222222222222", account_value: 1, spot_usdc: 0, saved: false },
  ];
  assert.deepEqual(unsavedSubs(subs, []).map((sub) => sub.name), ["Scalps", "New"]);
  assert.deepEqual(unsavedSubs(subs, [SUB.toUpperCase().replace("0X", "0x")]).map((sub) => sub.name), ["New"], "saved since, in another letter case");
});
