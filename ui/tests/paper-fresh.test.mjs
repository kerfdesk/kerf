// PAPER keeps no account between starts (src/paperFresh.ts): the one line after a start, when it is due, and what the Today figure says it counts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { paperDayHint, paperFreshDue, paperFreshLine, paperKeepsNothing, youngerThanTheDay } from "../src/paperFresh.ts";

const usd = (value) => "$" + Math.round(value).toLocaleString("en-US");

test("the line names the balance the account starts at and where the earlier trades are; nothing to say without earlier trades or a balance", () => {
  assert.equal(paperFreshLine({ since_ms: 5, earlier_trades: true }, 10_000, usd), "Paper starts fresh at $10,000. Earlier trades stay in Review.");
  assert.equal(paperFreshLine({ since_ms: 5, earlier_trades: false }, 10_000, usd), null, "a first start: no earlier trade to speak of");
  assert.equal(paperFreshLine(null, 10_000, usd), null, "a LIVE desk, an older core");
  assert.equal(paperFreshLine({ since_ms: 5, earlier_trades: true }, null, usd), null, "the balance is not known yet");
  assert.equal(paperFreshLine({ since_ms: 5, earlier_trades: true }, 0, usd), null);
});

test("the line is due once for each start: the browser remembers the start it said it for", () => {
  const account = { since_ms: 1_800_000_000_000, earlier_trades: true };
  assert.equal(paperFreshDue(account, null), true);
  assert.equal(paperFreshDue(account, "1800000000000"), false, "said for this start");
  assert.equal(paperFreshDue(account, "1700000000000"), true, "said for the start before");
  assert.equal(paperFreshDue({ ...account, earlier_trades: false }, null), false);
  assert.equal(paperFreshDue(null, null), false);
});

test("an account that began after the day did: the Today figure says it counts that account", () => {
  const day = { start_ms: 1_000, ends_ms: 2_000 };
  assert.equal(youngerThanTheDay({ account: { since_ms: 1_500, earlier_trades: true }, day }), true);
  assert.equal(youngerThanTheDay({ account: { since_ms: 900, earlier_trades: true }, day }), false, "it ran through the day's start: the figure is the whole day's");
  assert.equal(youngerThanTheDay({ day }), false);
  assert.equal(youngerThanTheDay(null), false);
  assert.equal(
    paperDayHint({ since_ms: 1_500, earlier_trades: true }, () => "14:02 UTC"),
    "What this Paper account made since it began at 14:02 UTC, after fees. Paper starts fresh with every start of KERF: earlier trades stay in Review.",
  );
});

test("the stopped screen of a PAPER desk says that nothing of it is kept", () => {
  assert.equal(paperKeepsNothing(true), "Paper keeps none of it: positions, orders and tasks end with this KERF. The next start has a fresh Paper account; the trades stay in Review.");
  assert.equal(paperKeepsNothing(false), "The next start has a fresh Paper account; the trades stay in Review.");
});
