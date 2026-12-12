// The frame-rate guard of the theme's panel effects (src/theme/effectsGuard.ts, wired in src/theme/themeStore.ts), with no browser: the rule
// (what counts as "too slow"), the sequence (baseline without the effects, the effects on, a settling second, the measure, the verdict), what a hidden
// page does, that a theme that asks for nothing is never measured and one that asks twice is measured once, and that a new revision of the file is
// measured again. The frame meter and the clock are stubs: no test here waits a second. The browser half (the stylesheet really draws the panels
// translucent, the blur is on the panels, a loaded page really loses the effects) is v123-theme-effects-visual.test.mjs.

import assert from "node:assert/strict";
import test from "node:test";
import { BASELINE_MS, EffectsGuard, FPS_FLOOR, LOSS_SHARE, MEASURE_MS, SETTLE_MS, offWords, shouldSwitchOff } from "../src/theme/effectsGuard.ts";
import { effectsKey, effectsGuard, panelEffectsShown, receiveTheme, themeState, useGuardDeps } from "../src/theme/themeStore.ts";

/** A meter that answers from a script: each call takes the next entry (a number of frames a second, or null for a hidden page) and records what it was asked. */
function scripted(rates) {
  const asked = [];
  const list = [...rates];
  const meter = async (ms) => {
    asked.push(ms);
    return list.length === 0 ? 60 : list.shift();
  };
  return { meter, asked };
}

/** Lets the sequence run to its end: every step awaits a stub that is already settled. */
const settle = async () => {
  for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const waits = [];
const wait = async (ms) => {
  waits.push(ms);
};

function guardWith(rates) {
  const stub = scripted(rates);
  const shown = [];
  const offs = [];
  const watchers = [];
  const guard = new EffectsGuard({
    meter: stub.meter,
    wait,
    show: (on) => shown.push(on),
    off: (words) => offs.push(words),
    visible: (resume) => {
      watchers.push(resume);
      return () => watchers.splice(watchers.indexOf(resume), 1);
    },
  });
  return { guard, stub, shown, offs, watchers };
}

test("the rule: 40 or more with the effects keeps them; under 40 where it was at 40 or more takes them off; a rate that was under 40 already loses them only for a loss of a third", () => {
  assert.equal(FPS_FLOOR, 40);
  assert.equal(shouldSwitchOff(60, 60), false);
  assert.equal(shouldSwitchOff(60, 40), false, "exactly the floor stays");
  assert.equal(shouldSwitchOff(60, 39.9), true, "a hair under, where it was above before");
  assert.equal(shouldSwitchOff(41, 39), true);
  assert.equal(shouldSwitchOff(120, 38), true);
  assert.equal(shouldSwitchOff(30, 29), false, "a slow machine is slow with or without them");
  assert.equal(shouldSwitchOff(30, 30 * LOSS_SHARE + 0.5), false);
  assert.equal(shouldSwitchOff(30, 30 * LOSS_SHARE - 0.5), true, "more than a third of a slow rate is the effects' doing");
  assert.equal(shouldSwitchOff(39.9, 41), false, "never off for a rate that is over the floor");
  assert.equal(shouldSwitchOff(5, 1), true);
});

test("the words of a verdict carry both rates and say how long the effects stay off", () => {
  const words = offWords(58.4, 31.2, "panel opacity and blur");
  assert.equal(words.note, "The desk switched off the panel opacity and blur: it ran at 31 frames a second with them (58 without), under the 40 it keeps. They stay off until the theme file changes.");
  assert.equal(words.log, "KERF: the theme's panel opacity and blur were switched off: the desk ran at 31 frames a second with them and 58 without. They stay off until kerf-theme.toml changes.");
  const one = offWords(41, 12, "panel opacity");
  assert.equal(one.note, "The desk switched off the panel opacity: it ran at 12 frames a second with it (41 without), under the 40 it keeps. It stays off until the theme file changes.");
  assert.match(one.log, /^KERF: the theme's panel opacity was switched off: the desk ran at 12 frames a second with it and 41 without\. It stays off/);
});

test("the sequence: the effects are left out, the baseline is counted, they go on, the browser settles, three seconds are counted, and a good rate keeps them", async () => {
  waits.length = 0;
  const { guard, stub, shown, offs } = guardWith([58, 55]);
  guard.begin("k1", "panel opacity");
  assert.equal(guard.state, "baseline");
  assert.deepEqual(shown, [false], "the page draws the theme without them first");
  await settle();
  assert.deepEqual(stub.asked, [BASELINE_MS, MEASURE_MS]);
  assert.deepEqual(waits, [SETTLE_MS]);
  assert.deepEqual(shown, [false, true], "and then with them");
  assert.equal(guard.state, "kept");
  assert.equal(guard.baseline, 58);
  assert.equal(guard.after, 55);
  assert.deepEqual(offs, []);
  assert.equal(guard.shows("k1"), true);
  assert.equal(guard.isOff("k1"), false);
});

test("a rate under the floor with the effects, over it without: they go off, the verdict is told once with both rates, and the page draws without them", async () => {
  const { guard, shown, offs } = guardWith([60, 33]);
  guard.begin("k2", "panel opacity and blur");
  await settle();
  assert.deepEqual(shown, [false, true, false], "off, on, and off again");
  assert.equal(guard.state, "off");
  assert.equal(guard.isOff("k2"), true);
  assert.equal(guard.shows("k2"), false);
  assert.equal(offs.length, 1);
  assert.equal(offs[0].baseline, 60);
  assert.equal(offs[0].after, 33);
  assert.match(offs[0].note, /^The desk switched off the panel opacity and blur: it ran at 33 frames a second with them \(60 without\)/);
  // the same file again is not measured again: off it stays
  guard.begin("k2", "panel opacity and blur");
  await settle();
  assert.equal(offs.length, 1);
  assert.equal(guard.isOff("k2"), true);
});

test("a machine that is slow with or without the effects keeps them; one that loses a third of a slow rate does not", async () => {
  const keep = guardWith([30, 28]);
  keep.guard.begin("a", "panel opacity");
  await settle();
  assert.equal(keep.guard.state, "kept");
  const lose = guardWith([30, 15]);
  lose.guard.begin("a", "panel opacity");
  await settle();
  assert.equal(lose.guard.state, "off");
});

test("a new revision of the file is a new theme: it is measured again, and a theme that asks for nothing forgets the verdict", async () => {
  const { guard, stub, offs } = guardWith([60, 20, 60, 50]);
  guard.begin("rev1", "panel opacity");
  await settle();
  assert.equal(guard.isOff("rev1"), true);
  guard.begin("rev2", "panel opacity");
  await settle();
  assert.equal(guard.state, "kept", "the file changed: the effects get their chance again");
  assert.equal(guard.isOff("rev1"), false);
  assert.equal(stub.asked.length, 4);
  assert.equal(offs.length, 1);
  guard.forget();
  assert.equal(guard.state, "idle");
  assert.equal(guard.key, "");
});

test("a page that is hidden has no frames to count: the count waits for the page to be seen and starts again, and a theme that arrives meanwhile replaces it", async () => {
  const { guard, stub, watchers, shown } = guardWith([null, 60, 58]);
  guard.begin("h", "panel opacity");
  await settle();
  assert.equal(guard.state, "baseline", "no baseline yet: the effects have not gone on");
  assert.deepEqual(shown, [false]);
  assert.equal(watchers.length, 1, "it waits to be seen");
  watchers[0]();
  await settle();
  assert.equal(guard.state, "kept");
  assert.deepEqual(stub.asked, [BASELINE_MS, BASELINE_MS, MEASURE_MS]);
  assert.equal(watchers.length, 0);
  // hidden during the baseline, and a new theme comes before the page is seen: the old sequence ends there and measures nothing
  const second = guardWith([null, 60, 60, 60, 60]);
  second.guard.begin("old", "panel opacity");
  await settle();
  second.guard.forget();
  assert.equal(second.watchers.length, 0, "the watch is dropped");
  second.guard.begin("new", "panel opacity");
  await settle();
  assert.equal(second.guard.state, "kept");
  assert.equal(second.guard.key, "new");
});

test("a sequence that is replaced while it counts does not touch the page afterwards", async () => {
  const shown = [];
  const gates = [];
  const guard = new EffectsGuard({
    meter: () => new Promise((resolve) => gates.push(resolve)),
    wait,
    show: (on) => shown.push(on),
    off: () => assert.fail("a replaced sequence says nothing"),
    visible: () => () => {},
  });
  guard.begin("first", "panel opacity");
  await settle();
  guard.begin("second", "panel opacity");
  await settle();
  assert.equal(gates.length, 2, "the second sequence counts for itself");
  gates[0](10);
  await settle();
  assert.deepEqual(shown, [false, false], "the first one's late answer put nothing on the page");
  gates[1](60);
  await settle();
  assert.deepEqual(shown, [false, false, true]);
  assert.equal(guard.key, "second");
});

// ---- the store: a theme message with the effects asks the guard, and the card and the log say what it decided

const theme = (extra = {}, rev = 1) => ({ theme: { background: { image: "wall.png", dim: 0.3, blur_px: 12 }, panels: { opacity: 0.8 }, ...extra }, problems: [], file: "kerf-theme.toml", source: "file", rev });

function withWarnings(run) {
  return async () => {
    const lines = [];
    const real = console.warn;
    console.warn = (...args) => lines.push(args.join(" "));
    try {
      await run(lines);
    } finally {
      console.warn = real;
    }
  };
}

test(
  "a theme with the effects: drawn without them first, with them when the page can carry them; a rate under the floor takes them off, puts one note on the card and one line in the log, and a new revision tries again",
  withWarnings(async (lines) => {
    const stub = scripted([60, 30, 60, 55]);
    const watchers = [];
    useGuardDeps({ meter: stub.meter, wait, visible: (resume) => (watchers.push(resume), () => {}) });
    // no effects asked: nothing is measured
    assert.equal(receiveTheme({ theme: {}, problems: [], file: "kerf-theme.toml", source: "default", rev: 1 }), true);
    assert.equal(panelEffectsShown(), false);
    assert.equal(stub.asked.length, 0, "a theme with no panel effects never costs a measurement");
    // a theme that asks for them
    receiveTheme(theme({}, 2));
    assert.equal(panelEffectsShown(), false, "the first thing the page draws is the theme without them");
    await settle();
    assert.equal(stub.asked.length, 2);
    assert.equal(effectsGuard().state, "off");
    assert.equal(panelEffectsShown(), false, "off");
    const notes = themeState.get().notes.filter((n) => /The desk switched off the panel/.test(n.text));
    assert.equal(notes.length, 1, "one note on the card");
    assert.equal(notes[0].level, "warning");
    assert.match(notes[0].text, /it ran at 30 frames a second with them \(60 without\)/);
    assert.equal(lines.length, 1, "one line in the log");
    assert.match(lines[0], /^KERF: the theme's panel opacity and blur were switched off/);
    // the same file sent again (the core does it after every hello): nothing new is measured, said or logged
    receiveTheme({ ...theme({}, 2), problems: [{ level: "warning", key: "x", value: "y", why: "z" }] });
    await settle();
    assert.equal(stub.asked.length, 2);
    assert.equal(lines.length, 1);
    assert.equal(themeState.get().notes.filter((n) => /The desk switched off the panel/.test(n.text)).length, 1, "the note is still on the card");
    assert.equal(panelEffectsShown(), false);
    // the file changes: a new revision, a new measure, and this time the page can carry them
    receiveTheme(theme({}, 3));
    assert.equal(themeState.get().notes.filter((n) => /The desk switched off the panel/.test(n.text)).length, 0, "the note goes with the file that earned it");
    await settle();
    assert.equal(stub.asked.length, 4);
    assert.equal(effectsGuard().state, "kept");
    assert.equal(panelEffectsShown(), true);
    assert.equal(lines.length, 1);
    // a theme without them again: the effects are gone and the guard is idle
    receiveTheme({ theme: { colors: { bid: "#a6e3a1" } }, problems: [], file: "kerf-theme.toml", source: "file", rev: 4 });
    assert.equal(panelEffectsShown(), false);
    assert.equal(effectsGuard().state, "idle");
  }),
);

test("the key of the file: its revision and the five numbers and flags the effects read, nothing else", () => {
  const a = effectsKey(normalizeFor(theme({}, 5)));
  assert.equal(a, effectsKey(normalizeFor({ ...theme({ colors: { bid: "#ff00ff" } }, 5) })), "a colour does not change what is measured");
  assert.notEqual(a, effectsKey(normalizeFor(theme({}, 6))), "a new revision does");
  assert.notEqual(a, effectsKey(normalizeFor(theme({ panels: { opacity: 0.7 } }, 5))));
  assert.notEqual(a, effectsKey(normalizeFor(theme({ borders: { gradient: ["#000", "#fff"] } }, 5))));
});

function normalizeFor(message) {
  return { theme: message.theme, problems: [], file: message.file, source: message.source, rev: message.rev };
}
