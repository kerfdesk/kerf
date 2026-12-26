// What an error says on screen: the hint for a refusal the desk knows, the original text under
// it, and nothing raw (no JSON, no "[object Object]"). Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { errorText, explain, explainError, refusalHint } from "../src/errors.ts";

// the exchange's texts as the core passes them on, and the hint each must get
const KNOWN = [
  ["Order must have minimum value of $10.", /below Hyperliquid's \$10 minimum\. Raise the size/],
  ["Order must have minimum value of $10. asset=110002", /below Hyperliquid's \$10 minimum/],
  ["Insufficient margin to place order. asset=0", /Not enough free margin.*Lower the size, raise the leverage or add collateral/],
  ["Price too far from oracle", /outside the band Hyperliquid allows around the oracle price\. Move it closer/],
  ["Order price cannot be more than 95% away from the reference price", /outside the band/],
  ["Reduce only order would increase position.", /reduce-only order can only shrink a position.*switch Reduce only off/],
  ["Post only order would have immediately matched, bbo was 141.64@141.65.", /would have crossed the spread.*at or behind the best bid \/ ask/],
  ["Builder fee has not been approved.", /builder fee is not approved.*Open Setup/],
  ["User or API Wallet 0x1f3a9c7b5d2e4f60718293a4b5c6d7e8f9012345 does not exist.", /does not recognize the agent wallet.*Open Setup and approve the agent/],
  ["Too many cumulative requests sent (10001 > 10000) for cumulative volume traded $4290.00.", /request budget of this address is used up.*1 request per 1 USDC traded/],
  ["rate limited by Hyperliquid (HTTP 429)", /rate limiting this address.*wait a few seconds/],
  ["HTTP 429: rate limited", /rate limiting this address/],
  ["Order was never placed, already canceled, or filled.", /no longer on the book.*Nothing to do/],
  ["Order could not immediately match against any resting orders.", /Nothing rests on the book within the order's price limit/],
  ["Insufficient spot balance asset=10107", /Not enough free balance on the spot wallet/],
];

test("every known exchange refusal gets a hint, and keeps the exchange's words on a second line", () => {
  for (const [raw, hint] of KNOWN) {
    const shown = explain(raw);
    const [first, second, ...more] = shown.split("\n");
    assert.match(first, hint, raw);
    assert.equal(second, `Hyperliquid: ${raw}`, "the original text, as it came");
    assert.deepEqual(more, []);
    assert.match(first, /\.$/, "the hint is a sentence");
    assert.ok(first.length <= 190, `one or two plain sentences: ${first.length} characters`);
  }
});

test("the refusal is found inside what the engine wraps around it", () => {
  for (const raw of [
    "exchange rejected the request: User or API Wallet 0xabc does not exist.",
    "pair#7 failed: hedge rejected: Insufficient margin to place order. asset=0 - could not sell the spot back",
    "chase#12 xyz:NVDA: place rejected: Post only order would have immediately matched, bbo was 147.46@147.47. asset=110002",
  ]) {
    const [hint, original] = explain(raw).split("\n");
    assert.ok(refusalHint(raw), raw);
    assert.equal(hint, refusalHint(raw).hint);
    assert.equal(original, `Hyperliquid: ${raw}`);
  }
});

test("a text the desk has no hint for comes back as it is", () => {
  for (const raw of ["Stop active engines before switching account: 1 Smart Maker task", "xyz:NVDA allows 1x to 10x", "no such task", "KERF is shutting down: nothing new starts"]) {
    assert.equal(explain(raw), raw);
    assert.equal(refusalHint(raw), null);
  }
  // digits that only look like a status code are not a rate limit
  assert.equal(refusalHint("the order of 429 contracts at 1429.5 was refused"), null);
});

test("explaining twice changes nothing", () => {
  for (const [raw] of KNOWN) {
    const once = explain(raw);
    assert.equal(explain(once), once);
    // a caller that puts its own words in front
    assert.equal(explain(`HYPE: 50% not closed: ${once}`), `HYPE: 50% not closed: ${once}`);
  }
});

test("anything thrown becomes a sentence: never [object Object], never raw JSON", () => {
  assert.equal(errorText(new Error("no such task")), "no such task");
  assert.equal(errorText("plain text"), "plain text");
  // a browser wallet rejects with an object, not an Error
  assert.equal(errorText({ code: 4001, message: "User rejected the request." }), "User rejected the request.");
  assert.equal(errorText({ error: { message: "nested reason" } }), "nested reason");
  assert.equal(errorText('{"status":"err","response":"Insufficient margin to place order."}'), "Insufficient margin to place order.");
  assert.equal(errorText(new Error('{"ok":false,"error":"Builder fee has not been approved."}')), "Builder fee has not been approved.");
  assert.equal(errorText(["first", { message: "second" }]), "first; second");
  for (const empty of [null, undefined, {}, [], "", new Error("")]) assert.equal(errorText(empty), "", JSON.stringify(empty));
  assert.equal(errorText(503), "503");
  for (const thrown of [{ code: 4001, message: "User rejected the request." }, {}, null, new Error(""), '{"status":"err","response":"x"}']) {
    const shown = explainError(thrown);
    assert.ok(shown.length > 0 && !/\[object|^\s*[{[]/.test(shown), shown);
  }
});

test("the wallet, a lost engine and an answer with no reason each say what to do", () => {
  const declined = explainError({ code: 4001, message: "MetaMask Tx Signature: User denied transaction signature." });
  assert.match(declined, /^The request was declined in the wallet, so nothing was signed\. Press the button again/);
  assert.match(declined, /\nWallet: MetaMask Tx Signature: User denied transaction signature\.$/);

  const offline = explainError(new TypeError("Failed to fetch"));
  assert.match(offline, /^No answer from the local KERF engine\. Check that kerf is still running/);
  assert.match(offline, /\nBrowser: Failed to fetch$/);

  const mute = explain("HTTP 502");
  assert.match(mute, /^The local KERF engine answered without an explanation\. Try again; if it repeats, use Copy sanitized diagnostics in Setup\.\nKERF: HTTP 502$/);

  assert.match(explain(""), /^Something failed without a message\. Try again/);
  assert.match(explainError(undefined), /^Something failed without a message/);
});

test("a code of the core before the words is not shown to a person", () => {
  assert.equal(explain("theme_invalid: not valid TOML: expected `.`, `=`"), "not valid TOML: expected `.`, `=`");
  assert.equal(explainError(new Error("view_only: another KERF window controls this desk")), "another KERF window controls this desk");
  // a word and a colon is a sentence, and a code alone is all there is to say
  assert.equal(explain("stop: the price is above the mark"), "stop: the price is above the mark");
  assert.equal(explain("no_price:"), "no_price:");
});

// Found on LIVE, 25.12: Cross asked for with an open position was answered with "The request was declined in the wallet".
test("a refusal of the exchange is never told as a prompt closed in the wallet", () => {
  const mode = explain("Hyperliquid refused the leverage change: exchange rejected the request: Cannot switch leverage type with open position.");
  assert.match(mode, /Close the position first/);
  assert.match(mode, /Cannot switch leverage type with open position/, "the exchange's own words stay");
  for (const raw of ["exchange rejected the request: Something new.", "Hyperliquid refused the leverage change: exchange rejected the request: L1 error."]) assert.doesNotMatch(explain(raw), /wallet/i, raw);
  assert.match(explain("User rejected the request."), /declined in the wallet/);
  assert.match(explain("Rejected the request"), /declined in the wallet/);
});
