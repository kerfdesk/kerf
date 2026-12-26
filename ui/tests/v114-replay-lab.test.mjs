// v1.1.4, the L2 Replay Lab: the note under the markout bars follows the queue model of the RESULT (only PESS. says "upper bound"), the
// STALE badge and the "run with" line (the settings a result was produced with, kept with it), the Anti-snipe switch off giving 0 retreats
// in the sandbox's engine, and an honest `Size filled` (partial fills against the tape at the order's price, whole through it: not L3).
// Pure parts and the sandbox's core; the page itself is v114-replay-lab-visual.test.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DemoDesk } from "../src/demo/sim.ts";
import {
  DEFAULT_REPLAY_FORM,
  FILL_FOOTNOTE,
  NOTE_FILL_THROUGH,
  NOTE_QUEUE_ESTIMATE,
  STALE_BADGE,
  changedSince,
  isStale,
  modelNote,
  runWithLine,
  runWithTitle,
  sizeFilledTitle,
  staleTitle,
} from "../src/replayLab.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.resolve(HERE, rel), "utf8");

const form = (over = {}) => ({ ...DEFAULT_REPLAY_FORM, ...over });
const RECORDING = "BTC-mainnet-20261202-160143.kl2";
const run = (over = {}, compare = false) => ({ recording: RECORDING, market: "BTC", form: form(over), compare });
const inputs = (over = {}, { recording = RECORDING, compare = false } = {}) => ({ recording, form: form(over), compare });

// ---- 1: the note belongs to the model of the result ----

test("the note under the markout bars: only PESS. says upper bound, PROP. and OPT. say the adverse selection may be higher", () => {
  const pess = modelNote("pessimistic");
  const prop = modelNote("proportional");
  const opt = modelNote("optimistic");
  assert.equal(pess.text, "Fill-through model: adverse selection shown is an upper bound");
  assert.equal(pess.tag, "PESS");
  assert.equal(pess.upperBound, true);
  const estimate = "Queue-position estimate (PROP/OPT): L2 approximation — actual adverse selection may be higher than shown";
  for (const note of [prop, opt]) {
    assert.equal(note.text, estimate);
    assert.equal(note.upperBound, false);
    assert.ok(!/upper bound/.test(note.text), "no upper bound for an estimated queue");
    assert.match(note.title, /may be higher than shown/);
    assert.match(note.title, /L3/);
  }
  assert.deepEqual([prop.tag, opt.tag], ["PROP", "OPT"]);
  assert.match(pess.title, /upper bound on toxicity/);
  assert.notEqual(pess.title, prop.title);
  assert.equal(NOTE_FILL_THROUGH, pess.text);
  assert.equal(NOTE_QUEUE_ESTIMATE, estimate);
});

test("the page's sentences are the core's: hl-engines l2lab.rs carries the same words", () => {
  const rust = read("../../crates/hl-engines/src/l2lab.rs");
  const constant = (name) => {
    const text = new RegExp(`pub const ${name}: &str = "((?:[^"\\\\]|\\\\.)*)";`).exec(rust)?.[1] ?? assert.fail(`${name} is not in l2lab.rs`);
    return text.replace(/\\u\{([0-9a-f]+)\}/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16))).replace(/\\'/g, "'");
  };
  assert.equal(constant("NOTE_FILL_THROUGH"), NOTE_FILL_THROUGH);
  assert.equal(constant("NOTE_QUEUE_ESTIMATE"), NOTE_QUEUE_ESTIMATE);
  assert.equal(constant("NOTE_FILL_MODEL"), FILL_FOOTNOTE);
  // and the Rust side picks them by the model the run used
  assert.match(rust, /CancelModel::Pessimistic => NOTE_FILL_THROUGH/);
  assert.match(rust, /CancelModel::Proportional \| CancelModel::Optimistic => NOTE_QUEUE_ESTIMATE/);
});

test("the panel takes the note from the result's report and the setting words from the run kept in the store, never from the form", () => {
  const panel = read("../src/components/ReplayLab.tsx");
  const store = read("../src/replayLabStore.ts");
  assert.match(panel, /modelNote\(props\.report\.params\.cancel_model\)/);
  // the run's own copy of the form is taken when the replay starts
  assert.match(store, /const run: RunSettings = \{ recording: name, .*form: \{ \.\.\.state\.form \}, compare: state\.compare \}/);
  assert.match(store, /patchReplay\(\{ busy: true, error: "", job: null, shown: 0, run \}\)/);
  assert.match(panel, /const run = replay\.run;/);
  assert.match(panel, /runWithLine\(run\)/);
  assert.ok(!/runWithLine\(lab\.form|runWithLine\(form/.test(panel), "the line is never made from the form");
  // the badge sits at the top of the result block, before the line and the numbers
  const body = panel.slice(panel.indexOf("function ResultBody("));
  assert.ok(body.indexOf("l2lab-stale") < body.indexOf("l2lab-runwith") && body.indexOf("l2lab-runwith") < body.indexOf("data-replay-subject"));
  assert.match(panel, /rounded-ctl border border-amber\/60 bg-amber\/10 .* text-amber/);
});

// ---- 2: the STALE badge ----

const MUTATIONS = {
  recording: (now) => ({ ...now, recording: "ETH-mainnet-20261202-170000.kl2" }),
  strategy: (now) => ({ ...now, form: { ...now.form, strategy: "join" } }),
  side: (now) => ({ ...now, form: { ...now.form, side: "both" } }),
  size: (now) => ({ ...now, form: { ...now.form, size: "1000" } }),
  offset: (now) => ({ ...now, form: { ...now.form, offset: "2" } }),
  latency: (now) => ({ ...now, form: { ...now.form, latency: "60" } }),
  shield: (now) => ({ ...now, form: { ...now.form, shield: false } }),
  model: (now) => ({ ...now, form: { ...now.form, model: "pessimistic" } }),
  tier: (now) => ({ ...now, form: { ...now.form, tier: "pro" } }),
  referral: (now) => ({ ...now, form: { ...now.form, referral: true } }),
  compare: (now) => ({ ...now, compare: true }),
};

test("the same inputs as the run are not stale", () => {
  assert.equal(isStale(run(), inputs()), false);
  assert.deepEqual(changedSince(run(), inputs()), []);
});

test("changing any one input after the run makes the result stale, and changing it back makes it fresh again", () => {
  for (const [field, mutate] of Object.entries(MUTATIONS)) {
    const settings = run();
    const changed = mutate(inputs());
    assert.deepEqual(changedSince(settings, changed), [field], `${field} changed`);
    assert.equal(isStale(settings, changed), true, field);
    // back to the value of the run: fresh
    assert.equal(isStale(settings, inputs()), false, `${field} changed back`);
  }
});

test("several changes are all named, in the words of the controls", () => {
  const now = inputs({ model: "pessimistic", shield: false, size: "1000" });
  assert.deepEqual(changedSince(run(), now), ["size", "shield", "model"]);
  const title = staleTitle(run(), now);
  assert.match(title, /SIZE, ANTI-SNIPE, QUEUE/);
  assert.equal(STALE_BADGE, "STALE: settings changed (re-run to update)");
});

test("a number typed another way is the same number; a half-typed or empty field is a change", () => {
  assert.equal(isStale(run({ size: "150" }), inputs({ size: "150.0" })), false);
  assert.equal(isStale(run({ size: "150" }), inputs({ size: " 150 " })), false);
  assert.equal(isStale(run({ latency: "50" }), inputs({ latency: "5e1" })), false);
  assert.equal(isStale(run({ size: "150" }), inputs({ size: "15" })), true);
  assert.equal(isStale(run({ size: "150" }), inputs({ size: "" })), true);
  assert.equal(isStale(run({ size: "150" }), inputs({ size: "1,5" })), true);
  assert.equal(isStale(run({ offset: "0" }), inputs({ offset: "-0" })), false);
  assert.equal(isStale(run({ offset: "0" }), inputs({ offset: "1" })), true);
});

test("a setting the run did not use does not make it stale", () => {
  // the join reference has no offset and no shield
  const joined = run({ strategy: "join", offset: "0", shield: true });
  assert.equal(isStale(joined, inputs({ strategy: "join", offset: "3", shield: false })), false);
  // but leaving the join reference does
  assert.deepEqual(changedSince(joined, inputs({ strategy: "smart_maker", offset: "3" })), ["strategy", "offset"]);
  // a run that compared latencies took no latency from the field
  const compared = run({ latency: "50" }, true);
  assert.equal(isStale(compared, inputs({ latency: "500" }, { compare: true })), false);
  assert.deepEqual(changedSince(compared, inputs({ latency: "500" }, { compare: false })), ["latency", "compare"]);
  // no recording in the picker now (it was deleted): the result is of a recording that is not chosen
  assert.deepEqual(changedSince(run(), { recording: null, form: form(), compare: false }), ["recording"]);
});

// ---- 3: the run-with line ----

test("the line says the settings the result was produced with", () => {
  assert.equal(runWithLine(run({ model: "proportional", shield: true, latency: "60", size: "1000", offset: "0", tier: "standard", side: "both" })), "run with: QUEUE PROP · Anti-snipe ON · LATENCY 60 ms · SIZE $1,000 · OFFSET 0 · FEE STD · both sides");
  assert.equal(runWithLine(run({ model: "pessimistic", shield: false, latency: "0", size: "250.5", offset: "-2", tier: "desk", referral: true, side: "sell" })), "run with: QUEUE PESS · Anti-snipe OFF · LATENCY 0 ms · SIZE $250.50 · OFFSET -2 · FEE DESK + referral · sell");
  assert.match(runWithLine(run({ model: "optimistic" })), /^run with: QUEUE OPT · Anti-snipe ON/);
  assert.match(runWithLine(run({}, true)), /LATENCY 0 \/ 50 \/ 200 ms/);
  assert.match(runWithLine(run({ strategy: "join" })), /Anti-snipe n\/a \(join best\).*OFFSET n\/a/);
  assert.match(runWithTitle(run()), /BTC, run on BTC-mainnet-20261202-160143\.kl2/);
  // the line is made of the run's own copy: another form object gives the same line after the form was changed
  const settings = run({ model: "proportional", shield: true });
  const before = runWithLine(settings);
  settings.form = { ...settings.form }; // a copy, as the store takes one
  assert.equal(runWithLine(settings), before);
  assert.equal(runWithLine({ ...settings, form: { ...settings.form } }), before);
});

// ---- 4: the Anti-snipe switch in the sandbox's engine ----

const NOW = 1_795_800_000_000;

function desk() {
  const sim = new DemoDesk({ seed: 7, now: NOW, warmupTicks: 40 });
  sim.attach(() => {});
  const ok = (route, body = {}) => {
    const answer = route.startsWith("GET ") ? sim.request("GET", route.slice(4)) : sim.request("POST", route, body);
    assert.equal(answer.body.ok, true, `${route}: ${answer.body.error}`);
    return answer.body.data;
  };
  const name = ok("GET /api/l2/recordings").recordings[0].name;
  const replay = (params, compare = false) => {
    const { id } = ok("/api/l2/replay/start", { name, params, compare_latency: compare });
    for (let i = 0; i < 10; i += 1) {
      const job = ok(`GET /api/l2/replay?id=${id}`);
      if (job.state !== "running") return job.results;
    }
    assert.fail("the replay never finished");
  };
  return { replay };
}

test("sandbox: the switch off gives exactly 0 shield retreats on the data where it on gives some, for every model and side", () => {
  const d = desk();
  const base = { strategy: "smart_maker", size_usd: 150, offset_ticks: 0, latency_ms: 50 };
  for (const side of ["buy", "sell", "both"]) {
    for (const cancel_model of ["proportional", "pessimistic", "optimistic"]) {
      const on = d.replay({ ...base, side, cancel_model, anti_snipe: true })[0].report;
      const off = d.replay({ ...base, side, cancel_model, anti_snipe: false })[0].report;
      assert.ok(on.orders.shield_retreats > 0, `${side}/${cancel_model}: the shield on steps back (${on.orders.shield_retreats})`);
      assert.equal(off.orders.shield_retreats, 0, `${side}/${cancel_model}: the shield off steps back never`);
    }
  }
  // the compared latencies as well
  for (const result of d.replay({ ...base, side: "both", cancel_model: "proportional", anti_snipe: false }, true)) assert.equal(result.report.orders.shield_retreats, 0);
  // and the join reference has none whatever the switch says
  assert.equal(d.replay({ ...base, strategy: "join", cancel_model: "proportional", anti_snipe: true })[0].report.orders.shield_retreats, 0);
});

test("sandbox: a report carries the note of the model it ran with, and a fill model that is not L3", () => {
  const d = desk();
  const report = (cancel_model) => d.replay({ side: "both", size_usd: 150, cancel_model })[0].report;
  assert.equal(report("pessimistic").queue_model_note, NOTE_FILL_THROUGH);
  assert.equal(report("proportional").queue_model_note, NOTE_QUEUE_ESTIMATE);
  assert.equal(report("optimistic").queue_model_note, NOTE_QUEUE_ESTIMATE);
  assert.equal(report("proportional").fill_model_note, FILL_FOOTNOTE);
});

// ---- 5: an honest Size filled ----

test("size filled says how a fill is modelled and is never 100.0% for a tape that ended with a round still working", () => {
  assert.match(FILL_FOOTNOTE, /partial fills follow the tape/);
  assert.match(FILL_FOOTNOTE, /through the price fills no more than the size that came through/);
  assert.match(FILL_FOOTNOTE, /not L3 precision/);
  assert.ok(!/atomic/i.test(FILL_FOOTNOTE), "fills against the tape are partial in this model: not called atomic");
  const title = sizeFilledTitle(250, 300);
  assert.match(title, /^\$250\.00 of the \$300\.00 of the orders started/);
  assert.match(title, /Partial fills are modeled against the tape/);
  assert.match(title, /not L3 precision/);
  const d = desk();
  for (const params of [{ side: "buy", size_usd: 100 }, { side: "both", size_usd: 150 }, { side: "both", size_usd: 150, latency_ms: 0, offset_ticks: -3 }, { side: "sell", size_usd: 500, strategy: "join" }]) {
    const r = d.replay(params)[0].report;
    assert.ok(r.orders.fill_rate_size > 0 && r.orders.fill_rate_size < 1, `${JSON.stringify(params)}: ${r.orders.fill_rate_size}`);
    // the target is the size of the rounds started: the one still working included
    assert.equal(r.orders.target_usd, r.orders.rounds_started * r.params.size_usd);
  }
});
