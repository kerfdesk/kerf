// src/typeScale.ts: the roles' pixels for code that draws text itself, and the step of the page's base size (--k-fs-step on the root) they follow. The same numbers are in
// index.css (tests/v123-type-roles.test.mjs holds the two equal).
import assert from "node:assert/strict";
import test from "node:test";
import { CHART_PX, TYPE_PX, chartFont, typePx, typeStep } from "../src/typeScale.ts";

const withStep = (value, run) => {
  globalThis.document = { documentElement: {} };
  globalThis.getComputedStyle = () => ({ getPropertyValue: (name) => (name === "--k-fs-step" ? value : "") });
  try {
    return run();
  } finally {
    delete globalThis.document;
    delete globalThis.getComputedStyle;
  }
};

test("with no page, or no step set, the base is 12: the roles are their own pixels", () => {
  assert.equal(typeStep(), 0);
  assert.deepEqual(Object.fromEntries(Object.keys(TYPE_PX).map((role) => [role, typePx(role)])), TYPE_PX);
  withStep("", () => assert.equal(typeStep(), 0));
  withStep(" nonsense", () => assert.equal(typeStep(), 0));
  withStep("0px", () => assert.equal(typePx("read"), 12));
});

test("a step of 1px moves every role by 1: 12 becomes 13, a title 15, a hero 21; at step 3 (text 15) a caption is 15 like the text it labels", () => {
  withStep(" 1px", () => {
    assert.equal(typeStep(), 1);
    assert.deepEqual([typePx("caption"), typePx("read"), typePx("value"), typePx("title"), typePx("heroSm"), typePx("hero")], [13, 13, 14, 15, 17, 21]);
  });
  withStep(" 3px", () => assert.equal(typePx("caption"), 15));
});

test("the charts' canvas fonts: the label size, the two small tags, in the font of the desk", () => {
  assert.equal(CHART_PX.label, 10, "a chart label has a size of its own and does not follow the step");
  assert.equal(chartFont(CHART_PX.label), '10px Inter, "Segoe UI", system-ui, sans-serif');
  assert.equal(chartFont(CHART_PX.tag, "sans-serif"), "9px sans-serif");
  assert.equal(chartFont(CHART_PX.place).split(" ")[0], "8.5px");
});
