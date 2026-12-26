// The settings store that keeps the sections of the desk's settings (src/prefsStore.ts): a lenient read, a
// save 300 ms after the last change, the core's pushes, and the words of a section the core would refuse.
// A fake core and a fake clock stand in for the desk. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CHART_PREFS, parseChartPrefs } from "../src/chartNav.ts";
import { MAX_SECTIONS, PREFS_SCHEMA, SAVE_DELAY_MS, createPrefsStore, parsePrefs, sectionProblem } from "../src/prefsStore.ts";
import { SimPrefs } from "../src/demo/prefs.ts";

/** a core that keeps the sections, a clock the test moves, and the pushes it can send */
function rig({ sections = {}, fail = false } = {}) {
  const core = { sections: structuredClone(sections), posts: [], gets: 0 };
  const timers = [];
  const pushes = new Map();
  let now = 0;
  const io = {
    get: async () => {
      core.gets += 1;
      if (fail) throw new Error("no such route");
      return { schema_version: PREFS_SCHEMA, sections: core.sections };
    },
    post: async (path, body) => {
      assert.equal(path, "/api/prefs");
      core.posts.push(body);
      core.sections[body.section] = body.value;
      return { schema_version: PREFS_SCHEMA, sections: core.sections };
    },
    onPush: (tag, handler) => pushes.set(tag, handler),
    setTimer: (run, ms) => {
      const timer = { run, at: now + ms };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      const at = timers.indexOf(timer);
      if (at >= 0) timers.splice(at, 1);
    },
  };
  const advance = async (ms) => {
    now += ms;
    for (const timer of timers.filter((item) => item.at <= now)) {
      timers.splice(timers.indexOf(timer), 1);
      timer.run();
    }
    await new Promise((resolve) => setImmediate(resolve));
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const store = createPrefsStore();
  return { core, store, io, advance, settle, pushes, timers };
}

test("an answer is read leniently: a damaged section, a bad name or another schema is left out, never thrown", () => {
  assert.deepEqual(parsePrefs(undefined), {});
  assert.deepEqual(parsePrefs(null), {});
  assert.deepEqual(parsePrefs("sections"), {});
  assert.deepEqual(parsePrefs({ schema_version: 1, sections: [] }), {});
  assert.deepEqual(parsePrefs({ schema_version: 2, sections: { chart: { v: 1 } } }), {}, "a schema this page does not know says nothing it can trust");
  const read = parsePrefs({ schema_version: 1, sections: { chart: { v: 1, lock: true }, Bad: { v: 1 }, text: "x", list: [1], nothing: null, ["x".repeat(40)]: { v: 1 }, setup: { v: 1 } } });
  assert.deepEqual(Object.keys(read).sort(), ["chart", "setup"]);
  // no schema_version at all (a push of an older core) is read as the first
  assert.deepEqual(parsePrefs({ sections: { chart: { v: 1 } } }), { chart: { v: 1 } });
});

test("the words of a section the core would refuse are the core's, and the page checks first", () => {
  assert.equal(sectionProblem("chart", { v: 1 }), null);
  assert.equal(sectionProblem("a-b_c9", { v: 1 }), null);
  assert.equal(sectionProblem("Chart", { v: 1 }), "a section's name is 1-32 characters of a-z, 0-9, _ and -");
  assert.equal(sectionProblem("", { v: 1 }), "a section's name is 1-32 characters of a-z, 0-9, _ and -");
  assert.equal(sectionProblem("x".repeat(33), { v: 1 }), "a section's name is 1-32 characters of a-z, 0-9, _ and -");
  assert.equal(sectionProblem("chart", []), "a section is a JSON object");
  assert.equal(sectionProblem("chart", null), "a section is a JSON object");
  assert.equal(sectionProblem("chart", "text"), "a section is a JSON object");
  const bytes = JSON.stringify({ v: 1, text: "y".repeat(65_600) }).length;
  assert.equal(sectionProblem("chart", { v: 1, text: "y".repeat(65_600) }), `this section is ${bytes} bytes; a section holds at most 65536`);
  const names = Array.from({ length: MAX_SECTIONS }, (_, i) => `s${i}`);
  assert.equal(sectionProblem("one-more", { v: 1 }, names), "at most 32 sections");
  assert.equal(sectionProblem("s7", { v: 2 }, names), null, "a section that is there may be replaced");
  // the page's own rule: a section says which version of itself it is
  assert.equal(sectionProblem("chart", { hint_seen: true }), "a section carries its own version `v`");
  assert.equal(sectionProblem("chart", { v: 1.5 }), "a section carries its own version `v`");
  assert.equal(sectionProblem("chart", { hint_seen: true }, [], false), null, "the core's side does not ask for it");
});

test("the store reads the sections once at the start, hears pushes, and is ready even when the core cannot answer", async () => {
  const { core, store, io, settle, pushes } = rig({ sections: { chart: { v: 1, lock: true } } });
  assert.equal(store.ready(), false);
  assert.equal(store.get("chart"), undefined);
  let heard = 0;
  store.subscribe(() => (heard += 1));
  store.start(io);
  store.start(io);
  await settle();
  assert.equal(core.gets, 1, "read once");
  assert.equal(store.ready(), true);
  assert.deepEqual(store.get("chart"), { v: 1, lock: true });
  assert.ok(heard >= 1);
  // another window changed a section: the core pushes the whole object with its tag
  pushes.get("prefs")({ t: "prefs", schema_version: 1, sections: { chart: { v: 1, lock: false }, setup: { v: 1 } } });
  assert.deepEqual(store.get("chart"), { v: 1, lock: false });
  assert.deepEqual(store.get("setup"), { v: 1 });
  // an older core has no route: the defaults stand and the page is not left waiting
  const old = rig({ fail: true });
  old.store.start(old.io);
  await old.settle();
  assert.equal(old.store.ready(), true);
  assert.equal(old.store.get("chart"), undefined);
});

test("a push that comes before the answer to the first read is newer than it: the answer does not take it back", async () => {
  const { store, io, settle, pushes } = rig();
  let answer;
  store.start({ ...io, get: () => new Promise((resolve) => (answer = resolve)) });
  // another window has changed the text size while the first read was on its way
  pushes.get("prefs")({ t: "prefs", schema_version: 1, sections: { text_size: { v: 1, size: 15 } } });
  assert.equal(store.ready(), false);
  answer({ schema_version: PREFS_SCHEMA, sections: { text_size: { v: 1, size: 12 } } });
  await settle();
  assert.deepEqual(store.get("text_size"), { v: 1, size: 15 });
  assert.equal(store.ready(), true);
  assert.deepEqual(store.firstRead(), { names: ["text_size"], answered: true });
});

test("a change is kept at once and saved 300 ms after the last one, as one request with the newest value", async () => {
  const { core, store, io, advance, settle } = rig();
  store.start(io);
  await settle();
  assert.equal(store.save("chart", { v: 1, hint_seen: false }), null);
  assert.deepEqual(store.get("chart"), { v: 1, hint_seen: false }, "held at once");
  await advance(SAVE_DELAY_MS - 50);
  assert.equal(core.posts.length, 0, "not yet");
  assert.equal(store.save("chart", { v: 1, hint_seen: true }), null);
  await advance(SAVE_DELAY_MS - 50);
  assert.equal(core.posts.length, 0, "the delay starts over with each change");
  await advance(60);
  assert.deepEqual(core.posts, [{ section: "chart", value: { v: 1, hint_seen: true } }]);
  assert.deepEqual(store.get("chart"), { v: 1, hint_seen: true });
  // two sections are two requests
  store.save("setup", { v: 1, a: 1 });
  store.save("hotkeys", { v: 1, b: 2 });
  await advance(SAVE_DELAY_MS);
  assert.deepEqual(core.posts.slice(1).map((post) => post.section).sort(), ["hotkeys", "setup"]);
});

test("a change that has not been sent yet is not lost to an older answer, and flush sends it now", async () => {
  const { core, store, io, advance, settle, pushes } = rig({ sections: { chart: { v: 1, lock: false } } });
  store.start(io);
  await settle();
  store.save("chart", { v: 1, lock: true });
  // another window's push arrives while this one's change waits for its delay
  pushes.get("prefs")({ t: "prefs", sections: { chart: { v: 1, lock: false }, setup: { v: 1 } } });
  assert.deepEqual(store.get("chart"), { v: 1, lock: true }, "this window's own change stands");
  assert.deepEqual(store.get("setup"), { v: 1 });
  await store.flush();
  assert.deepEqual(core.posts, [{ section: "chart", value: { v: 1, lock: true } }]);
  await advance(SAVE_DELAY_MS * 2);
  assert.equal(core.posts.length, 1, "nothing is sent twice");
});

// "Classic (1.2.3)" saves the desk and its page one after the other. The core's push about the first of them came while the second was still on its
// way and put its old value back: the new desk's panels opened in place of the fixed page, and were saved as the person's layout.
test("a change that was sent and is not answered yet is not lost to a push about another section", async () => {
  const { core, store, io, advance, settle, pushes } = rig({ sections: { desk: { v: 1, shell: "modes" }, workspace: { v: 1, name: "Mine" } } });
  const answers = [];
  store.start({ ...io, post: (path, body) => new Promise((resolve) => answers.push(() => resolve(io.post(path, body)))) });
  await settle();
  const push = () => pushes.get("prefs")({ t: "prefs", schema_version: PREFS_SCHEMA, sections: structuredClone(core.sections) });
  store.save("workspace", { v: 1, name: "Classic" });
  store.save("desk", { v: 1, shell: "classic" });
  const seen = [];
  store.subscribe(() => seen.push(store.get("desk").shell));
  await advance(SAVE_DELAY_MS);
  assert.equal(answers.length, 2, "both are on their way");
  answers[0]();
  push();
  await settle();
  assert.equal(store.get("desk").shell, "classic", "the push knows nothing of the desk's change yet");
  answers[1]();
  await settle();
  assert.equal(store.get("desk").shell, "classic");
  assert.deepEqual([...new Set(seen)], ["classic"], "and never went back in between");
  // answered: from now on the core's word counts, another window's change included
  core.sections.desk = { v: 1, shell: "modes" };
  push();
  assert.equal(store.get("desk").shell, "modes");
});

test("a section the core would refuse is not sent, and the problem comes back", async () => {
  const { core, store, io, advance, settle } = rig();
  store.start(io);
  await settle();
  assert.equal(store.save("Chart", { v: 1 }), "a section's name is 1-32 characters of a-z, 0-9, _ and -");
  assert.equal(store.save("chart", { no_version: true }), "a section carries its own version `v`");
  await advance(SAVE_DELAY_MS * 2);
  assert.deepEqual(core.posts, []);
  assert.equal(store.get("Chart"), undefined);
});

test("the chart's choices are read leniently: wrong kinds and another version are the defaults", () => {
  assert.deepEqual(parseChartPrefs(undefined), DEFAULT_CHART_PREFS);
  assert.deepEqual(parseChartPrefs("chart"), DEFAULT_CHART_PREFS);
  assert.deepEqual(parseChartPrefs({ v: 2, lock: true }), DEFAULT_CHART_PREFS, "a version it does not know");
  assert.deepEqual(parseChartPrefs({ lock: true }), DEFAULT_CHART_PREFS, "no version");
  assert.deepEqual(parseChartPrefs({ v: 1, hint_seen: "yes", lock: 1, crosshair: null, magnet: true }), { v: 1, hint_seen: false, lock: false, crosshair: true, magnet: true });
  assert.deepEqual(parseChartPrefs({ v: 1, hint_seen: true, lock: true, crosshair: false, magnet: true, extra: 5 }), { v: 1, hint_seen: true, lock: true, crosshair: false, magnet: true });
  assert.deepEqual(DEFAULT_CHART_PREFS, { v: 1, hint_seen: false, lock: false, crosshair: true, magnet: false });
});

test("the sandbox keeps the sections in one key of the browser's storage and answers with the core's refusals", () => {
  const kept = new Map();
  const storage = { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) };
  const prefs = new SimPrefs(storage);
  assert.deepEqual(prefs.view(), { schema_version: 1, sections: {} });
  const saved = prefs.save({ section: "chart", value: { v: 1, magnet: true } });
  assert.equal(saved.refusal, null);
  assert.deepEqual(saved.view.sections.chart, { v: 1, magnet: true });
  assert.equal(kept.size, 1, "one key");
  // a new desk in the same browser has it (a reload)
  assert.deepEqual(new SimPrefs(storage).view().sections.chart, { v: 1, magnet: true });
  assert.equal(prefs.save({ section: "Bad", value: { v: 1 } }).refusal, "a section's name is 1-32 characters of a-z, 0-9, _ and -");
  assert.equal(prefs.save({ section: "chart", value: 3 }).refusal, "a section is a JSON object");
  // damaged storage is an empty list, not an exception
  kept.set([...kept.keys()][0], "{not json");
  assert.deepEqual(prefs.view().sections, {});
  // no storage at all (Node, a refused browser): kept for this desk
  const memory = new SimPrefs(null);
  memory.save({ section: "chart", value: { v: 1 } });
  assert.deepEqual(memory.view().sections, { chart: { v: 1 } });
});
