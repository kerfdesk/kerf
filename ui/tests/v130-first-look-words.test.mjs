// What a newcomer read on the first look at 1.3.0 and what it says now: each phrase tells what is on the desk, not more and not less.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "react") return { url: "data:text/javascript,export const useSyncExternalStore = () => undefined;", shortCircuit: true };
    try {
      return next(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".")) throw error;
      return next(`${specifier}.ts`, context);
    }
  },
});

const source = (name) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

test("no list of markets: the ticket says why, not 'Pick a market first'", async () => {
  const { makerRefusal } = await import("../src/components/ticket/rules.ts");
  const why = "No connection to api.hyperliquid.xyz. Check the internet, VPN, firewall. Retrying.";
  assert.equal(makerRefusal({ hasMarket: false, marketsError: why }), why);
  assert.equal(makerRefusal({ hasMarket: false, marketsError: null }), "Pick a market first.");
});

test("a proposal that opens and brings no stop says so; one that only closes does not", async () => {
  const { stopWords, NO_STOP } = await import("../src/proposals.ts");
  assert.equal(stopWords({ method: "smart_maker", stop_px: null }), NO_STOP);
  assert.equal(stopWords({ method: "taker" }), "No stop");
  assert.equal(stopWords({ method: "chase_exit" }), null);
  assert.match(stopWords({ method: "taker", stop_px: 95 }), /^Exchange stop at \$95/);
});

test("the card's protection: what is off has no green tick", async () => {
  const { protection } = await import("../src/botsLook.ts");
  const row = (armed) => ({ limits: { max_day_loss_usd: 40, day_loss: "close", silence_s: null }, state: { insurance: { armed, until_ms: null, why: null } } });
  const [off, loss] = protection(row(false));
  assert.equal(off.text, "dead man's switch off");
  assert.equal(off.off, true);
  assert.equal(loss.off, undefined);
  assert.equal(protection(row(true))[0].off, undefined);
});

test("a recording that is being made is still recording, not broken", async () => {
  const { recordingWarning } = await import("../src/replayLab.ts");
  const info = { active: true, complete: false, problem: "the recording was not finished: it has no end", dropped: 0 };
  assert.equal(recordingWarning(info), "still recording");
  assert.equal(recordingWarning({ ...info, active: false }), info.problem);
});

test("the CCXT snippet runs as it is: a made-up pair of the right length, and no pause that is multiplied by a request's weight", async () => {
  const { clientChange, changeText } = await import("../src/connectBot.ts");
  const text = changeText(clientChange("ccxt", "http://127.0.0.1:8787/hl/abc"));
  assert.match(text, /"walletAddress": "0x" \+ "0" \* 39 \+ "1"/);
  assert.match(text, /"privateKey": "0x" \+ "0" \* 63 \+ "1"/);
  for (const file of ["../docs/bots-quickstart.md", "../examples/bots/py/ccxt_quoter.py"])
    assert.doesNotMatch(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), /"rateLimit": 2000/, file);
});

test("where the MCP block goes is said in general: no client is named, and the file and its key are", async () => {
  const { PASTE_WORDS } = await import("../src/connectAi.ts");
  assert.match(PASTE_WORDS, /MCP client/);
  assert.match(PASTE_WORDS, /"mcpServers"/);
  assert.match(PASTE_WORDS, /restart the client/);
});

test("TRIM and Close all: the closing orders were sent, nothing says that a position is closed", () => {
  const dialog = source("components/PositionActions.tsx");
  assert.doesNotMatch(dialog, /Every position that matched was closed/);
  assert.match(dialog, /rests on the book until it is filled: the position stays until then/);
});
