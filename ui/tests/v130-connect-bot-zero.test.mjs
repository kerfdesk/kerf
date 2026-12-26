// Audit of 1.3.0, finding 6: a typed 0 in the dollar limits of Connect a bot is refused in words, never sent as "no limit".
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// the form's module reaches React through its preferences cell; the form's rules use none of it, and this test needs no
// node_modules: `react` is answered with a stand-in
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "react")
      return { url: "data:text/javascript,export const useSyncExternalStore = () => undefined;", shortCircuit: true };
    return next(specifier, context);
  },
});

const { botRequest, limitsRequest } = await import("../src/connectBot.ts");

const form = { name: "grid", coins: "BTC", maxUsd: "100", maxPosition: "500", maxLoss: "20", silence: "cancel_60" };

test("control: 0 is refused where the form already has the rule (orders a minute, silence)", () => {
  assert.throws(() => botRequest({ ...form, ordersMin: "0" }), /Orders per minute/);
  assert.throws(() => botRequest({ ...form, silence: "cancel_0" }), /If it goes silent/);
});

test("F-06: a typed 0 in Max order, Max position or Day loss is not sent as 'no limit'", () => {
  const got = [];
  for (const field of ["maxUsd", "maxPosition", "maxLoss"]) {
    try {
      const body = botRequest({ ...form, [field]: "0" });
      const sent = { maxUsd: body.max_order_usd, maxPosition: body.limits.max_position_usd, maxLoss: body.limits.max_day_loss_usd }[field];
      got.push(`${field}: "0" was taken and sent as ${sent} (the server reads 0 as no limit)`);
    } catch {
      // refused in words: what a person expects of a 0
    }
  }
  assert.deepEqual(got, [], got.join("; "));
});

const ZEROS = ["0", "0.0", "00", "-0", "0e0", " 0 ", "$0", "0x0", "0.", ".0", "+0", "0,0", "0 000"];
const refusals = (request, draft) => {
  const taken = [];
  for (const field of ["maxUsd", "maxPosition", "maxLoss"]) {
    for (const zero of ZEROS) {
      try {
        const body = request({ ...draft, [field]: zero });
        const sent = { maxUsd: body.max_order_usd, maxPosition: body.limits.max_position_usd, maxLoss: body.limits.max_day_loss_usd }[field];
        if (!(sent > 0)) taken.push(`${field}: ${JSON.stringify(zero)} was taken and sent as ${sent}`);
      } catch {
        // refused in words
      }
    }
  }
  return taken;
};

test("no way to write a zero into a dollar limit is sent as 'no limit', in Connect a bot and in the limits of a bot's card", () => {
  assert.deepEqual(refusals(botRequest, form), []);
  assert.deepEqual(refusals(limitsRequest, { maxUsd: "100", maxPosition: "500", maxLoss: "20", ordersMin: "", silentS: "60", silent: "close", leverage: "", noLimits: false }), []);
});

test("an empty field is 'no limit' and an amount is sent as it is", () => {
  const none = botRequest({ ...form, maxUsd: "", maxPosition: "", maxLoss: "" });
  assert.deepEqual([none.max_order_usd, none.limits.max_position_usd, none.limits.max_day_loss_usd], [0, 0, 0]);
  const set = botRequest({ ...form, maxUsd: "$1 500", maxPosition: "250.5", maxLoss: "20" });
  assert.deepEqual([set.max_order_usd, set.limits.max_position_usd, set.limits.max_day_loss_usd], [1500, 250.5, 20]);
});
