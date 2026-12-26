// A question that holds an order is of the desk it was asked on (src/askedOn.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { deskMoved } from "../src/askedOn.ts";
import { windowShows } from "../src/requestKey.ts";

const on = (exec_mode, network = "mainnet", account = "0xaa") => windowShows({ exec_mode, network, account });

test("the same desk: the question holds", () => {
  assert.equal(deskMoved(on("paper"), on("paper")), null);
  assert.equal(deskMoved(on("live"), on("live")), null);
});

test("another mode, network or account: it is over, and says which", () => {
  assert.equal(deskMoved(on("paper"), on("live")), "the desk is Live now, nothing was sent");
  assert.equal(deskMoved(on("live"), on("paper")), "the desk is Paper now, nothing was sent");
  assert.equal(deskMoved(on("live", "testnet"), on("live", "mainnet")), "the desk is on mainnet now, nothing was sent");
  assert.equal(deskMoved(on("live", "mainnet", "0xaa"), on("live", "mainnet", "0xbb")), "the desk is on another account now, nothing was sent");
  assert.equal(deskMoved(on("live", "mainnet", null), on("live", "mainnet", "0xbb")), "the desk is on another account now, nothing was sent");
});

test("a window that has not heard the desk holds nothing against it", () => {
  assert.equal(deskMoved(null, on("live")), null);
  assert.equal(deskMoved(on("paper"), null), null);
});
