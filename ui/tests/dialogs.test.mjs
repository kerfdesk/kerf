import assert from "node:assert/strict";
import { test } from "node:test";
import { DMS_REQUIREMENT, dmsConfirmNote, dmsRequirementText } from "../src/notices.ts";

const KNOWN = "The exchange-side switch (scheduleCancel) requires >= $1M cumulative volume on exchange.";

test("the switch's confirmation says Hyperliquid's condition in one plain sentence", () => {
  const note = `The switch stays off while an exchange stop is managed. ${KNOWN}`;
  assert.equal(dmsConfirmNote(null), note);
  assert.equal(dmsConfirmNote(undefined), note);
  assert.equal(dmsConfirmNote(DMS_REQUIREMENT), note);
  // the core's phrase may end with a full stop of its own
  assert.equal(dmsConfirmNote("requires >= $1M cumulative volume on exchange."), note);
  // a sentence of the core's own goes in as it is
  assert.equal(dmsConfirmNote("Hyperliquid refused scheduleCancel on this account"), "The switch stays off while an exchange stop is managed. Hyperliquid refused scheduleCancel on this account.");
  // seen in the dialog: "Hyperliquid accepts it only from The exchange-side switch (scheduleCancel) requires ... exchange.."
  for (const requirement of [null, DMS_REQUIREMENT, "requires >= $1M cumulative volume on exchange..", "A sentence of the core."]) {
    const text = dmsConfirmNote(requirement);
    assert.ok(!/only from the\b/i.test(text) && !/\.\./.test(text), text);
  }
});

test("every dead man's switch text carries the requirement the same way", () => {
  assert.equal(dmsRequirementText(null), KNOWN);
  assert.equal(dmsRequirementText("  requires >= $1M cumulative volume on exchange...  "), KNOWN);
  assert.equal(dmsRequirementText("Hyperliquid refused it."), "Hyperliquid refused it.");
});
