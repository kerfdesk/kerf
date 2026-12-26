// A press of the ticket's button is of the order it began on (src/pressedOn.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { heldMoved, pressMoved } from "../src/pressedOn.ts";
import { windowShows } from "../src/requestKey.ts";

const desk = (exec_mode, account = "0xaa") => windowShows({ exec_mode, network: "mainnet", account });
const on = (coin, isBuy = true, more = {}) => ({ coin, name: coin, isBuy, form: '["100"]', desk: desk("paper"), ...more });

test("the same market, side, desk and form: the press holds", () => {
  assert.equal(pressMoved(on("BTC"), on("BTC")), null);
});

test("the form changed under the press (the core's answer to Max, another window): nothing goes", () => {
  assert.equal(pressMoved(on("HYPE"), on("HYPE", true, { form: '["91557"]' })), "The order changed under your press: nothing was sent. Look at it and press again.");
});

test("another market or side under the press: nothing goes, and both orders are named", () => {
  assert.equal(pressMoved(on("XRP", false), on("kPEPE", false)), "You pressed Sell XRP, and the form went to Sell kPEPE under the press: nothing was sent.");
  assert.equal(pressMoved(on("BTC", true), on("BTC", false)), "You pressed Buy BTC, and the form went to Sell BTC under the press: nothing was sent.");
  // two dexs may name a market alike: the market is its coin, not its name
  assert.match(pressMoved(on("xyz:NVDA", true, { name: "NVDA" }), on("abc:NVDA", true, { name: "NVDA" })), /nothing was sent/);
});

test("a button that is not the ticket's (Open pair, Send basket): the same form and desk, or nothing goes", () => {
  const held = (form, mode = "paper") => ({ form: JSON.stringify(form), desk: desk(mode) });
  assert.equal(heldMoved(held(["ETH", "BTC", "1000"]), held(["ETH", "BTC", "1000"])), null);
  assert.match(heldMoved(held(["ETH", "BTC", "1000"]), held(["ETH", "BTC", "91557"])), /^The order changed under your press: nothing was sent\./);
  assert.equal(heldMoved(held(["ETH"]), held(["ETH"], "live")), "The desk is Live now, nothing was sent");
});

test("the desk went to Live, or to another account, under the press: nothing goes", () => {
  assert.equal(pressMoved(on("BTC"), on("BTC", true, { desk: desk("live") })), "The desk is Live now, nothing was sent");
  assert.equal(pressMoved(on("BTC"), on("BTC", true, { desk: desk("paper", "0xbb") })), "The desk is on another account now, nothing was sent");
});
