// v1.3.1: connecting a wallet said nothing while it waited (the owner's first connection took 90 seconds). What is waited for comes after a second, why
// and what can be done after five.
import assert from "node:assert/strict";
import { test } from "node:test";
import { waitWords } from "../src/connectWizard.ts";
import { trustsPage } from "../src/walletPick.ts";

const EVERY = ["connect", "account", "agent", "approveAgent", "approveFee", "confirm", "preview"];

test("a wait is said after a second, and its reason after five", () => {
  for (const on of EVERY) {
    assert.equal(waitWords(on, 999, null), null, `${on}: a short wait says nothing`);
    const soon = waitWords(on, 1_000, null);
    assert.ok(soon.what.length > 10 && soon.why === null && !soon.retry, `${on}: ${JSON.stringify(soon)}`);
    assert.equal(waitWords(on, 4_999, null).why, null);
    const late = waitWords(on, 5_000, null);
    assert.ok(late.what === soon.what && late.why.length > 10, `${on}: ${JSON.stringify(late)}`);
  }
});

test("Retry is offered only where one more question to Hyperliquid can help", () => {
  assert.deepEqual(EVERY.filter((on) => waitWords(on, 6_000, null).retry), ["confirm", "preview"]);
});

test("the desk's own line of requests is named with its seconds, and is no refusal of Hyperliquid's", () => {
  const line = { reads: 3, next_ms: 11_400 };
  for (const on of ["confirm", "preview"]) {
    const words = waitWords(on, 6_000, line);
    assert.match(words.why, /^KERF has used its share of requests for this minute and asks again in about 12 s\.$/);
    assert.equal(words.retry, false, "one more question would stand in the same line");
  }
  assert.doesNotMatch(waitWords("approveAgent", 6_000, line).why, /requests/, "the wallet is what is waited for there");
  assert.match(waitWords("confirm", 6_000, { reads: 0, next_ms: 0 }).why, /has not shown it yet/);
  assert.match(waitWords("confirm", 6_000, { reads: 1, next_ms: 0 }).why, /about 1 s/);
});

test("a wallet that knows the page is told from one that will ask, and one that cannot say is asked", async () => {
  const wallet = (answer) => ({ request: async ({ method }) => (assert.equal(method, "eth_accounts", "nothing that opens a window"), answer()) });
  assert.equal(await trustsPage(wallet(() => ["0x" + "a1".repeat(20)])), true);
  assert.equal(await trustsPage(wallet(() => [])), false);
  assert.equal(await trustsPage(wallet(() => { throw new Error("no such method"); })), false);
});
