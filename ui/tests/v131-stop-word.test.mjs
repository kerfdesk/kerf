// v1.3.1 (LEDGER 31): the new desk says Stop and Target wherever it said SL and TP; the classic desk keeps its words of v1.2.3.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { stopWord, tellStopWords } from "../src/stopWord.ts";
import { stopAhead } from "../src/ticket.ts";

const ahead = () => stopAhead({ isBuy: true, stop: { kind: "pct", pct: 2 }, entryPx: 100, usd: 1000, formatPx: String }).text;

after(() => tellStopWords(false));

test("the line under the ticket's stop, and the words of the exchange's stop, by the desk", () => {
  assert.match(ahead(), /^SL ≈ 98/);
  assert.equal(stopWord().exchange, "Exchange SL");
  tellStopWords(true);
  assert.match(ahead(), /^Stop ≈ 98/);
  assert.deepEqual([stopWord().sl, stopWord().tp, stopWord().exchange], ["Stop", "Target", "Exchange stop"]);
});
