// What a new order and a new protection start with, and the cap on a hotkey order: the settings section `trading`, read leniently,
// put on the Smart Maker form once the settings have been read. The density of the desk, read from its section and agreed with the
// stylesheet. No DOM.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DENSITIES, ROW_PX, applyDensity, parseDensity } from "../src/density.ts";
import { DEFAULT_PROTECT } from "../src/protect.ts";
import {
  DEFAULT_TRADING,
  MAX_CAP_USD,
  MIN_CAP_USD,
  capText,
  makerFormPatch,
  protectDraftOf,
  readTrading,
  toxicitySection,
} from "../src/tradingDefaults.ts";
import { DEFAULT_TOXICITY } from "../src/toxicity.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("a desk nobody set up starts the forms as they always started: dollars, the engine's own pace, no cap, the protector as it opened", () => {
  const nothing = readTrading(undefined);
  assert.deepEqual(nothing, DEFAULT_TRADING);
  assert.equal(nothing.sizing, "usd");
  assert.equal(nothing.usd, "1000");
  assert.equal(nothing.risk, "100");
  assert.equal(nothing.risk_pct, "0.5");
  assert.equal(nothing.max_notional_usd, null);
  assert.deepEqual(nothing.maker, { offset: 0, max_chase: "50", strict: false, requote_ms: "" });
  assert.deepEqual(nothing.toxicity, DEFAULT_TOXICITY);
  assert.equal(nothing.toxicity.enabled, false, "the Toxicity Guard is off by default, as it always was");
  assert.deepEqual(protectDraftOf(nothing.protect), DEFAULT_PROTECT, "the protector's popover opens as it always opened");
});

test("a saved section is read back, every field in its range", () => {
  const read = readTrading({
    v: 1,
    sizing: "risk",
    usd: "2500",
    risk: "75.5",
    risk_pct: "1.25",
    max_notional_usd: 5000,
    maker: { offset: 1, max_chase: "80", strict: true, requote_ms: "300" },
    toxicity: { enabled: true, vpin_high: "0.5", vpin_pause: "0.7", obi_against: "0.25", hold_s: "2" },
    protect: { mode: "trail", trigger: "1.5", trigger_unit: "pct", after_tp1: true, offset: "5", start: "now", activate: "2", trail: "40", trail_unit: "bps", min_step: "10" },
  });
  assert.deepEqual([read.sizing, read.usd, read.risk, read.risk_pct, read.max_notional_usd], ["risk", "2500", "75.5", "1.25", 5000]);
  assert.deepEqual(read.maker, { offset: 1, max_chase: "80", strict: true, requote_ms: "300" });
  assert.deepEqual(read.toxicity, { enabled: true, vpinHigh: "0.5", vpinPause: "0.7", obiAgainst: "0.25", holdS: "2" });
  assert.deepEqual(read.protect, { mode: "trail", trigger: "1.5", trigger_unit: "pct", after_tp1: true, offset: "5", start: "now", activate: "2", trail: "40", trail_unit: "bps", min_step: "10" });
});

test("a damaged section never throws: each damaged field is its own default, the others are kept", () => {
  for (const damaged of [null, 0, "text", [], {}, { v: 2, sizing: "risk" }, { v: "1", sizing: "risk" }, { sizing: "risk" }]) assert.deepEqual(readTrading(damaged), DEFAULT_TRADING, JSON.stringify(damaged));
  const read = readTrading({
    v: 1,
    sizing: "everything",
    usd: "-5",
    risk: "abc",
    risk_pct: "400",
    max_notional_usd: 3,
    maker: { offset: 7, max_chase: "-1", strict: "yes", requote_ms: "10" },
    toxicity: { enabled: true, vpin_high: "0.9", vpin_pause: "0.2", obi_against: "x", hold_s: "99" },
    protect: { mode: "other", trigger: "5000", trigger_unit: "pct", start: "px", activate: "0", trail: "9", trail_unit: "bps", min_step: "" },
  });
  assert.equal(read.sizing, "usd");
  assert.equal(read.usd, "1000");
  assert.equal(read.risk, "100");
  assert.equal(read.risk_pct, "0.5");
  assert.equal(read.max_notional_usd, null, "a cap under $10 is no cap");
  assert.deepEqual(read.maker, DEFAULT_TRADING.maker);
  assert.deepEqual(read.toxicity, DEFAULT_TOXICITY, "a guard with one threshold wrong is the defaults, never half of one");
  // the protector: a trigger the popover would refuse and a trail it would refuse are each put back; the mode stays a mode
  assert.equal(read.protect.mode, "auto_be");
  assert.equal(read.protect.trigger, DEFAULT_TRADING.protect.trigger);
  assert.equal(read.protect.start, "pct", "a trail that starts at a price names one market's price: not a default");
  const mixed = readTrading({ v: 1, maker: { offset: -1, max_chase: "10", strict: true, requote_ms: "5000" }, usd: "50" });
  assert.deepEqual(mixed.maker, { offset: -1, max_chase: "10", strict: true, requote_ms: "5000" });
  assert.equal(mixed.usd, "50");
});

test("the cap: $10 to $10,000,000, or empty for none", () => {
  assert.deepEqual(capText(""), { value: null, problem: null });
  assert.deepEqual(capText("  "), { value: null, problem: null });
  assert.deepEqual(capText("250"), { value: 250, problem: null });
  assert.deepEqual(capText(String(MIN_CAP_USD)), { value: MIN_CAP_USD, problem: null });
  assert.deepEqual(capText(String(MAX_CAP_USD)), { value: MAX_CAP_USD, problem: null });
  for (const bad of ["9.99", "0", "-1", "abc", String(MAX_CAP_USD + 1), "NaN"]) assert.match(capText(bad).problem, /^\$10 to \$10,000,000, or empty for no cap$/, bad);
  assert.equal(readTrading({ v: 1, max_notional_usd: 10 }).max_notional_usd, 10);
  assert.equal(readTrading({ v: 1, max_notional_usd: 10_000_001 }).max_notional_usd, null);
  assert.equal(readTrading({ v: 1, max_notional_usd: "500" }).max_notional_usd, null, "a number, not text");
});

test("the Smart Maker form gets the defaults in its own fields", () => {
  const read = readTrading({ v: 1, sizing: "risk_pct", usd: "300", risk: "40", risk_pct: "2", maker: { offset: 2, max_chase: "25", strict: true, requote_ms: "250" }, toxicity: toxicitySection({ ...DEFAULT_TOXICITY, enabled: true }) });
  assert.deepEqual(makerFormPatch(read), {
    sizing: "risk_pct",
    usd: "300",
    risk: "40",
    riskPct: "2",
    offset: 2,
    maxChase: "25",
    strict: true,
    requoteMs: "250",
    toxicity: { ...DEFAULT_TOXICITY, enabled: true },
  });
  assert.deepEqual(makerFormPatch(DEFAULT_TRADING).toxicity, DEFAULT_TOXICITY);
  assert.notEqual(makerFormPatch(DEFAULT_TRADING).toxicity, DEFAULT_TOXICITY, "the form gets a copy: changing it never changes the defaults");
});

test("the defaults are put on the form once, when the settings have been read, and never again", async () => {
  // a fresh module of its own: the store of this process is the one the module reads
  const { prefsStore } = await import("../src/prefsStore.ts");
  const { startTradingDefaults } = await import("../src/tradingDefaults.ts");
  const applied = [];
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  prefsStore.start({
    get: () => gate,
    post: async () => ({}),
    onPush: () => {},
  });
  startTradingDefaults((defaults) => applied.push(defaults));
  assert.equal(applied.length, 0, "nothing is applied before the settings are read");
  release({ schema_version: 1, sections: { trading: { v: 1, usd: "777", sizing: "usd", maker: { offset: -1, max_chase: "30", strict: false, requote_ms: "" } } } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(applied.length, 1);
  assert.equal(applied[0].usd, "777");
  assert.equal(applied[0].maker.offset, -1);
  // a later change of the settings (another window) does not put the form back
  prefsStore.save("trading", { v: 1, usd: "888" });
  startTradingDefaults(() => applied.push("again"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(applied.length, 1);
});

// the density

test("the density is read from its section, leniently; Comfortable is the default", () => {
  assert.deepEqual(DENSITIES, ["comfortable", "compact", "large"]);
  assert.equal(parseDensity({ v: 1, density: "compact" }), "compact");
  assert.equal(parseDensity({ v: 1, density: "comfortable" }), "comfortable");
  for (const damaged of [undefined, null, 3, "compact", [], {}, { v: 2, density: "compact" }, { v: 1, density: "huge" }, { v: 1 }, { density: "compact" }]) assert.equal(parseDensity(damaged), "comfortable", JSON.stringify(damaged));
});

test("the attribute goes on the root element", () => {
  const seen = [];
  const root = { setAttribute: (name, value) => seen.push([name, value]) };
  applyDensity("compact", root);
  applyDensity("comfortable", root);
  assert.deepEqual(seen, [["data-density", "compact"], ["data-density", "comfortable"]]);
  assert.doesNotThrow(() => applyDensity("compact", null));
});

test("the rows the page counts and hit-tests with are the rows the stylesheet draws: index.css and src/density.ts say the same numbers", () => {
  const css = readFileSync(path.join(UI, "src", "index.css"), "utf8");
  const block = (selector) => {
    const at = css.indexOf(selector);
    assert.ok(at >= 0, `no ${selector} in index.css`);
    return css.slice(at, css.indexOf("}", at));
  };
  const variable = (text, name) => Number(new RegExp(`${name}:\\s*(\\d+)px`).exec(text)?.[1]);
  const comfortable = block(':root[data-density="comfortable"]');
  const compact = block(':root[data-density="compact"]');
  assert.equal(variable(comfortable, "--row-ladder"), ROW_PX.comfortable.ladder);
  assert.equal(variable(comfortable, "--row-tape"), ROW_PX.comfortable.tape);
  assert.equal(variable(compact, "--row-ladder"), ROW_PX.compact.ladder);
  assert.equal(variable(compact, "--row-tape"), ROW_PX.compact.tape);
  // Compact is shorter in every row and in every padding it changes
  for (const name of ["--row-ladder", "--row-tape", "--td-py", "--th-py", "--panel-hd-min"]) assert.ok(variable(compact, name) < variable(comfortable, name), name);
  // the Comfortable rows are the page's original ones
  assert.equal(ROW_PX.comfortable.ladder, 19);
  assert.equal(ROW_PX.comfortable.tape, 16);
  assert.ok(ROW_PX.compact.ladder < ROW_PX.comfortable.ladder && ROW_PX.compact.tape < ROW_PX.comfortable.tape);
});

test("Instant Flatten (no confirm) is off by default and only a real true turns it on", () => {
  assert.equal(DEFAULT_TRADING.instant_flatten, false);
  assert.equal(readTrading(undefined).instant_flatten, false);
  assert.equal(readTrading({ v: 1 }).instant_flatten, false);
  assert.equal(readTrading({ v: 1, instant_flatten: true }).instant_flatten, true);
  // a damaged value is the safe default: the key keeps asking
  for (const odd of ["true", 1, "on", null, [], {}, 0, false]) assert.equal(readTrading({ v: 1, instant_flatten: odd }).instant_flatten, false, JSON.stringify(odd));
  // the other settings do not change it, nor it them
  const read = readTrading({ v: 1, usd: "2500", instant_flatten: true });
  assert.equal(read.usd, "2500");
  assert.equal(read.instant_flatten, true);
  // a section of another version is the defaults, the switch off included
  assert.equal(readTrading({ v: 2, instant_flatten: true }).instant_flatten, false);
});
