// The core refuses a request with a field it does not know (LEDGER 359): every field the page's builders write is one of the
// core's own structs, read here from its source.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { bulkBody } from "../src/bulk.ts";
import { basketBody } from "../src/basket.ts";
import { carryStartBody } from "../src/carry.ts";
import { chaseCloseBody, chaseExitBody, closeBody } from "../src/closing.ts";
import { configOf as copyConfigOf } from "../src/desks.ts";
import { DEFAULT_ENTRY_FORM, entryRequest } from "../src/entry.ts";
import { limitBody } from "../src/limitOrder.ts";
import { marketBody } from "../src/hotkeyOrders.ts";
import { pairCloseBody, pairOpenBody } from "../src/spread.ts";
import { planRequest } from "../src/plan.ts";
import { reverseBody } from "../src/reverse.ts";
import { coverBody } from "../src/stopCover.ts";
import { DEFAULT_TILT_CONFIG, configOf as tiltConfigOf, draftOf } from "../src/tilt.ts";
import { twapRequest } from "../src/twap.ts";

const KERF = new URL("../../crates/kerf/src/", import.meta.url);
const ENGINES = new URL("../../crates/hl-engines/src/", import.meta.url);
const sources = [KERF, ENGINES]
  .flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith(".rs") && !f.includes("tests")).map((f) => readFileSync(new URL(f, dir), "utf8").replaceAll("\r", "")))
  .join("\n");

/** The fields of one struct of the core. */
function fieldsOf(name) {
  const body = new RegExp(`\\n(?:pub(?:\\([a-z]+\\))? )?struct ${name} \\{\\n([\\s\\S]*?)\\n\\}`).exec(sources);
  assert.ok(body, `struct ${name}`);
  return [...body[1].matchAll(/^ {4}(?:pub(?:\([a-z]+\))? )?([a-z_0-9]+):/gm)].map((m) => m[1]);
}

const known = (body, struct, more = []) => {
  assert.ok(body && typeof body === "object", `${struct}: a request`);
  const fields = [...fieldsOf(struct), ...more];
  assert.ok(fields.length > 0, struct);
  // a field that is undefined does not travel
  const sent = Object.keys(JSON.parse(JSON.stringify(body)));
  assert.deepEqual(sent.filter((key) => !fields.includes(key)), [], struct);
  return sent;
};

test("every field the page sends is one the core takes", () => {
  known(coverBody("BTC"), "PositionStopBody");
  known(closeBody("BTC", 0.5), "CloseBody");
  known(chaseCloseBody("BTC", 1, "20"), "ChaseCloseParams");
  known(reverseBody("BTC", true), "ReverseParams");
  known(bulkBody({ action: "trim", fraction: 0.25 }, true), "BulkParams");
  known(marketBody("BTC", true, { usd: 100 }, true), "MarketOrderParams");
  known(limitBody({ coin: "BTC", isBuy: true, px: 90, usd: 100, reduceOnly: true, postOnly: true }, true), "LimitOrderParams");
  known(pairCloseBody({ id: 1 }, "maker"), "PairCloseBody");
  known(pairOpenBody({ legB: "BTC", mode: "ratio", beta: 1 }, "ETH", true, 100, { hedge: "beta", beta: 1 }), "PairParams");
  known(carryStartBody({ spot: "@107", perp: "HYPE", usd: 50, slippageBps: 10, sliceUsd: null, closeMode: "taker", shield: false, guard: null }), "PairParams");
  known(basketBody({ legs: [{ coin: "BTC", isBuy: true, weight: 1 }] }, "100", false, "20"), "BasketParams");
  known(entryRequest({ ...DEFAULT_ENTRY_FORM, level: "25.5", levelFor: "HYPE", usd: "100" }, { coin: "HYPE", spot: false, price: 25.4, stop: { stop_pct: 2 } }), "EntryParams");
  known(
    twapRequest("BTC", { isBuy: true, usd: "100000", duration: "30", interval: "", randomize: true, priceGuard: "", mode: "carry", maxSpread: "", offset: 0, shield: true, split: false, stopDraft: { on: false, mode: "pct", stop: "2", tp: "" } }, false, null),
    "TwapParams",
  );
  // the size of a plan is two fields of a flattened enum
  known(planRequest("BTC", true, { sizing: "risk", usd: "100", risk: "10", entryPx: "100", stop: "90", tpPx: "120", leverage: "3" }) ?? {}, "OrderPlanParams", ["mode", "value"]);
});

test("what the core will not guess, the page says", () => {
  assert.ok(known(chaseExitBody("BTC", 1), "ChaseExitParams").includes("fraction"));
  const saved = tiltConfigOf(draftOf(DEFAULT_TILT_CONFIG));
  assert.deepEqual(known(saved, "TiltConfig").sort(), fieldsOf("TiltConfig").sort(), "Tilt Guard is saved whole");
  assert.deepEqual(Object.keys(DEFAULT_TILT_CONFIG).sort(), fieldsOf("TiltConfig").sort());
  const row = { address: "0x" + "1".repeat(40), mode: "fixed", ratio: "1", maxOrder: "50", maxPosition: "", killLoss: "", enabled: true };
  const copy = copyConfigOf({ leader: "0x" + "2".repeat(40), slippage: "30", stagger: "", dailyLoss: "", flatten: true, followers: [row] });
  assert.ok("config" in copy, JSON.stringify(copy));
  known(copy.config, "CopyConfig");
  known(copy.config.group, "GroupLimits");
  assert.ok(known(copy.config.followers[0], "Follower").includes("max_position_usd"));
});
