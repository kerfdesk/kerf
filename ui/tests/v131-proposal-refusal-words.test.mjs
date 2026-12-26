// The owner's lead chat, 23.12 (M-14): the toast of "Send a test proposal" said "Test proposal not sent: bots_paused: PAUSE BOTS is on,
// so no proposal is taken until RESUME BOTS." The code in front is the agent's; a person reads words, and the button on the screen was
// called Resume all. The live pass of RC10: a desk with an assistant and no bot has no Resume all anywhere; the bar's chip and its Resume bots are
// there whenever something is paused, and the words name them. No DOM: the words are decided in src/proposals.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { proposalRefusalSaid } from "../src/proposals.ts";

test("a refused test proposal tells a person the words without the agent's code, and a pause in the screen's own words", () => {
  const paused = "bots_paused: PAUSE BOTS is on, so no proposal is taken until RESUME BOTS. Why it is on: a person pressed it";
  for (const error of [paused, new Error(paused), new Error(`Error: ${paused}`)]) {
    assert.equal(proposalRefusalSaid(error), "Bots are paused. Press BOTS PAUSED at the top, then Resume bots, to let proposals in.");
  }
  // every other code of the desk's proposals: the words alone, from a capital letter
  const said = {
    "limit_one_per_market: an agent already has a proposal waiting on ETH: one per market for agents, whatever the name": "An agent already has a proposal waiting on ETH: one per market for agents, whatever the name",
    "limit_per_proposal: $250.00 is over the limit of $100.00 per proposal": "$250.00 is over the limit of $100.00 per proposal",
    "limit_per_hour: $240.00 proposed in the last hour, the limit is $300.00": "$240.00 proposed in the last hour, the limit is $300.00",
    "limit_pending: 2 proposals are waiting, the limit is 2": "2 proposals are waiting, the limit is 2",
    "agent_limits: limit max_position: the desk has no price of ETH yet, so it cannot tell what the proposal is worth": "The desk has no price of ETH yet, so it cannot tell what the proposal is worth",
    "bad_proposal: size_usd is a number above zero": "Size_usd is a number above zero",
    "flattening: FLATTEN ALL is closing positions: propose again when it is over": "FLATTEN ALL is closing positions: propose again when it is over",
    "auto_confirm_refused: the limit of the hour is spent": "The limit of the hour is spent",
    "refused: the market is closed": "The market is closed",
    "not_found:": "not found.",
  };
  for (const [text, words] of Object.entries(said)) {
    const read = proposalRefusalSaid(new Error(text));
    assert.equal(read, words, text);
    assert.ok(!/^[a-z_]+: /.test(read), `no code in front: ${read}`);
  }
  // what is no refusal of the desk's is left to the page's ordinary words for an error
  for (const other of [new Error("HTTP 502"), new Error("the same press had sent this order already: nothing was sent twice"), "Failed to fetch", null, undefined, { code: "x" }, new Error("")]) {
    assert.equal(proposalRefusalSaid(other), null, String(other));
  }
});
