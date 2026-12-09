// v1.2.2, what the reading of Hyperliquid's documentation changed on the page: an account set to Unified Account or Portfolio Margin
// is told that it has no mempool priority (words only). The desks' cap and its reason are in tests/desks.test.mjs.

import assert from "node:assert/strict";
import { test } from "node:test";
import { accountLine, priorityNote } from "../src/unifiedAccount.ts";

const account = (mode, effective = mode) => ({ mode, mode_label: "", balance: { effective, collateral_usd: 1000, available_usd: 900 } });

test("a Unified Account and a Portfolio Margin account are told they have no mempool priority; no other account is", () => {
  const unified = priorityNote(account("unified"));
  assert.equal(unified.short, "Unified Account: no mempool priority. Cancels and post-only orders can reach the book later than a Standard account's.");
  assert.match(unified.full, /^Hyperliquid's documentation \(Optimizing latency\): mempool prioritization works only for accounts in Standard mode, and latency-sensitive users should not use Unified Account or Portfolio Margin\. This account is set to Unified Account,/);
  assert.match(unified.full, /KERF trades the account as before and does not change its mode: that is done on Hyperliquid\.$/);
  const margin = priorityNote(account("portfolio_margin"));
  assert.match(margin.short, /^Portfolio Margin: no mempool priority\./);
  assert.match(margin.full, /This account is set to Portfolio Margin,/);
  // a Standard account, one whose mode is not read, and nothing at all
  for (const mode of ["manual", "unknown", "dex_abstraction", "", null, undefined]) assert.equal(priorityNote(account(mode)), null, String(mode));
  assert.equal(priorityNote(null), null);
  assert.equal(priorityNote(undefined), null);
  assert.equal(priorityNote({}), null);
});

test("the account's own setting decides, not the way its balances are read: a mode never chosen is not told anything", () => {
  // "default" with the balance in spot is READ as a unified account; the documentation does not say where such an account stands
  const never = account("default", "unified");
  assert.match(accountLine(never).text, /^Unified account/);
  assert.equal(priorityNote(never), null);
  // and an account set to Unified is told whatever its balances look like while they are being read
  assert.notEqual(priorityNote({ mode: "unified", balance: null }), null);
});
