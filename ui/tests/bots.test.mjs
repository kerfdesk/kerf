// The BOTS chip's rules (src/botsView.ts), the palette's rows for PAUSE BOTS (src/commands.ts), the simulated bots of the
// sandbox (src/demo/bots.ts) and the Quick Start's Python client: what shows and when, the words, and that the page's copy of
// the client is the file of the examples folder and compiles.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { botsChip, botsPalette, botsShown, botsSummary, intentName, isActive, parseBots, stateWord, taskRow } from "../src/botsView.ts";
import { buildCommands } from "../src/commands.ts";
import { botRequest, limitsChange, limitsDraft, NEW_LIMITS, nothingSet } from "../src/connectBot.ts";
import { SimBots } from "../src/demo/bots.ts";
import { check } from "../scripts/quick-start.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const task = (extra = {}) => ({
  task_id: 7,
  intent_id: "int-1",
  client_id: "grid-1",
  intent: "smart_maker",
  kind: "smart_maker",
  coin: "BTC",
  side: "buy",
  state: "working",
  phase: "resting",
  progress: 0.4,
  size: "0.01",
  size_usd: 400,
  filled_sz: "0.004",
  filled_usd: 160.2,
  avg_px: 40100,
  fees: { total_usd: 0.032, exchange_usd: 0.024, builder_usd: 0.008, fills: 2, maker_fills: 2 },
  reduce_only: false,
  reason: "",
  label: "Smart Maker BUY $400.00 BTC · intent grid-1",
  source: "grid-bot",
  started_ms: 1,
  finished_ms: null,
  ...extra,
});
const view = (extra = {}) => parseBots({ api_on: true, paused: false, headless: false, tasks: [], ...extra });

test("the chip is there only while there is something to say", () => {
  assert.equal(botsShown(null), false);
  assert.equal(botsChip(null), null);
  // the API on, a desk with its own window, nothing running: no chip (a desk nobody automates looks as it did)
  assert.equal(botsShown(view()), false);
  assert.equal(botsChip(view()), null);
  // the API on in a desk that shows nothing: the chip is the page's way in
  assert.equal(botsShown(view({ headless: true })), true);
  assert.equal(botsChip(view({ headless: true })).label, "BOTS");
  // the API off in a headless desk: nothing to look at
  assert.equal(botsShown(view({ headless: true, api_on: false })), false);
  // a task is listed
  assert.equal(botsShown(view({ tasks: [task()] })), true);
  // the hold alone shows it
  assert.equal(botsShown(view({ paused: true })), true);
});

test("the chip says how many tasks work, and says PAUSED in amber", () => {
  const working = botsChip(view({ tasks: [task(), task({ task_id: 8, state: "done" }), task({ task_id: 9, state: "paused" })] }));
  assert.equal(working.label, "BOTS 2", "a held task still counts: it is not over");
  assert.equal(working.tone, "calm");
  assert.match(working.title, /2 tasks started through the local automation API are working/);
  assert.match(botsChip(view({ tasks: [task()] })).title, /1 task started through the local automation API is working/);
  const idle = botsChip(view({ tasks: [task({ state: "done" })] }));
  assert.equal(idle.label, "BOTS");
  assert.match(idle.title, /no task of a bot is working/);
  const headless = botsChip(view({ headless: true, tasks: [task()] }));
  assert.match(headless.title, /^The desk runs headless, and 1 task/);
  const paused = botsChip(view({ paused: true, tasks: [task({ state: "paused" })] }));
  assert.deepEqual([paused.label, paused.short, paused.tone], ["BOTS PAUSED", "PAUSED", "amber"]);
  assert.match(paused.title, /pulled; positions and exchange stops stay/);
});

test("a push is read as it is, and a field an older core lacks is its quiet value", () => {
  const parsed = parseBots({ t: "bots", api_on: true, paused: true, headless: true, working: 2, tasks: [task()] });
  assert.deepEqual([parsed.api_on, parsed.paused, parsed.headless, parsed.working, parsed.tasks.length], [true, true, true, 2, 1]);
  const bare = parseBots({});
  assert.deepEqual([bare.api_on, bare.paused, bare.headless, bare.working, bare.tasks], [false, false, false, 0, []]);
  assert.equal(parseBots({ tasks: [task(), task({ state: "done" })] }).working, 1, "counted from the tasks when the core does not say");
});

test("the list's rows carry the progress, the filled dollars and the bot's own id", () => {
  const row = taskRow(task());
  assert.deepEqual([row.name, row.market, row.progress, row.filled, row.client], ["Smart Maker", "BTC BUY", "40%", "$160", "grid-1"]);
  assert.match(row.title, /state: working \(resting\)/);
  assert.match(row.title, /average price 40,100/);
  assert.match(row.title, /fees \$0\.0320 in 2 fills/);
  const sell = taskRow(task({ side: "sell", filled_usd: 0, avg_px: null, fees: { total_usd: 0, exchange_usd: 0, builder_usd: 0, fills: 0, maker_fills: 0 }, client_id: null, source: "tv-adapter", progress: 1.4, reason: "filled" }));
  assert.deepEqual([sell.market, sell.filled, sell.client, sell.progress], ["BTC SELL", "-", "tv-adapter", "100%"]);
  assert.match(sell.title, /filled$/);
  assert.equal(taskRow(task({ client_id: null, source: null })).client, "#7");
  assert.equal(intentName("scaled_ladder"), "Scaled Ladder");
  assert.equal(intentName("twap"), "TWAP");
  assert.equal(intentName("something_new"), "something_new");
  assert.equal(stateWord("paused"), "held");
  assert.ok(isActive({ state: "paused" }) && isActive({ state: "working" }) && !isActive({ state: "done" }) && !isActive({ state: "canceled" }) && !isActive({ state: "failed" }));
});

test("the panel's first line says what the bots are doing", () => {
  assert.match(botsSummary(view({ paused: true })), /^PAUSED: new intents are refused/);
  assert.match(botsSummary(view({ tasks: [task()] })), /^1 task is working\. Intents of a bot take the same path as your own clicks/);
  assert.match(botsSummary(view({ tasks: [task(), task({ task_id: 8 })] })), /^2 tasks are working/);
  assert.equal(botsSummary(view({ tasks: [task({ state: "done" })] })), "The automation API is on. No task of a bot is working.");
});

// the command palette

const palette = (extra = {}) => ({
  popout: null,
  sandbox: false,
  coin: "BTC",
  name: "BTC",
  spot: false,
  hasPosition: true,
  openPositions: 2,
  oneClick: false,
  execHotkeys: true,
  sound: true,
  chartLayout: "1",
  chartMode: "pulse",
  interval: "1m",
  domView: "book",
  bottomTab: "log",
  bottomHeight: "standard",
  accounts: [],
  account: null,
  workspaces: [],
  panels: [],
  flow: { absorption: false, oiProfile: false, whaleVwap: false, toxicity: false, adaptive: false },
  rulesPaused: false,
  awake: { on: false, display: false, active: false, method: null, error: null },
  ...extra,
});

function spy() {
  const calls = [];
  const act = new Proxy({}, { get: (_, name) => (...args) => (calls.push([name, ...args]), Promise.resolve()) });
  return { act, calls };
}

test("the palette lists PAUSE BOTS only while the chip is in the bar, and FLATTEN ALL always", () => {
  const { act, calls } = spy();
  const without = buildCommands(palette(), act);
  assert.equal(without.find((e) => e.id === "bots:pause"), undefined, "no bots, no row");
  assert.ok(without.find((e) => e.id === "flatten-all"), "FLATTEN ALL is a command already");
  assert.equal(botsPalette(view()), null);
  assert.deepEqual(botsPalette(view({ tasks: [task(), task({ state: "done" })] })), { paused: false, working: 1 });
  const on = buildCommands(palette({ bots: botsPalette(view({ tasks: [task()] })) }), act);
  const row = on.find((e) => e.id === "bots:pause");
  assert.deepEqual([row.label, row.group, row.tone], ["Pause Bots", "Risk", "ask"]);
  row.run();
  assert.deepEqual(calls.at(-1), ["botsPause", true]);
  const held = buildCommands(palette({ bots: botsPalette(view({ paused: true, tasks: [task({ state: "paused" })] })) }), act);
  const resume = held.find((e) => e.id === "bots:pause");
  assert.deepEqual([resume.label, resume.tone], ["Resume Bots", undefined]);
  resume.run();
  assert.deepEqual(calls.at(-1), ["botsPause", false]);
});

// the sandbox's simulated bots

function sim() {
  let now = 1_800_000_000_000;
  const clock = { advance: (ms) => (now += ms) };
  const refusals = [];
  const bots = new SimBots({
    now: () => now,
    refuse: (message, status) => {
      refusals.push([message, status]);
      throw new Error(message);
    },
    mid: (coin) => ({ BTC: 40_000, ETH: 2_000, HYPE: 40 })[coin] ?? null,
  });
  return { bots, clock, refusals };
}

test("the sandbox has no bots until one is started, and says nothing then", () => {
  const { bots } = sim();
  assert.equal(bots.push(true), null, "nothing to say: no message, no chip");
  assert.equal(bots.push(), null);
  assert.equal(bots.message().tasks.length, 0);
});

test("a simulated bot's task fills with the clock, at the tier's fee, and ends done", () => {
  const { bots, clock } = sim();
  const started = bots.start({ intent: "smart_maker", coin: "BTC", side: "buy", usd: 400, client_id: "t-1", seconds: 40 });
  assert.equal(started.state, "working");
  assert.match(started.intent_id, /^int-\d+$/);
  assert.equal(bots.push(true).api_on, true);
  for (let i = 0; i < 20; i += 1) {
    clock.advance(1000);
    bots.step();
  }
  let now = bots.message().tasks[0];
  assert.equal(now.state, "working");
  assert.ok(now.progress > 0.45 && now.progress < 0.55, `${now.progress}`);
  assert.ok(now.avg_px < 40_000, "a passive buy fills a little under the mid");
  assert.ok(now.fees.builder_usd > 0 && Math.abs(now.fees.total_usd - now.fees.builder_usd - now.fees.exchange_usd) < 1e-6);
  assert.ok(Math.abs(now.filled_usd - 200) < 5);
  for (let i = 0; i < 25; i += 1) {
    clock.advance(1000);
    bots.step();
  }
  now = bots.message().tasks[0];
  assert.deepEqual([now.state, now.progress, now.reason], ["done", 1, "filled"]);
  assert.ok(now.finished_ms > now.started_ms);
});

test("the sandbox's PAUSE BOTS holds the working tasks, RESUME lets them go on, and Cancel ends one", () => {
  const { bots, clock, refusals } = sim();
  bots.demo();
  assert.equal(bots.message().tasks.length, 3);
  clock.advance(10_000);
  bots.step();
  const before = bots.message().tasks.map((t) => t.progress);
  assert.ok(before.every((p) => p > 0));
  assert.ok(bots.handles("POST", "/api/bots/pause") && bots.handles("POST", "/api/bots/resume") && bots.handles("POST", "/api/bots/cancel"));
  assert.ok(!bots.handles("GET", "/api/bots/pause") && !bots.handles("POST", "/api/bots/other"));
  const held = bots.request("POST", "/api/bots/pause", {});
  assert.deepEqual([held.paused, held.held], [true, 3]);
  assert.ok(bots.message().tasks.every((t) => t.state === "paused") && bots.message().paused === true);
  clock.advance(10_000);
  bots.step();
  assert.deepEqual(
    bots.message().tasks.map((t) => t.progress),
    before,
    "a held task stands still",
  );
  const resumed = bots.request("POST", "/api/bots/resume", {});
  assert.equal(resumed.paused, false);
  assert.ok(bots.message().tasks.every((t) => t.state === "working"));
  const id = bots.message().tasks[0].task_id;
  const canceled = bots.request("POST", "/api/bots/cancel", { id });
  assert.equal(canceled.cancel_requested, true);
  assert.equal(bots.message().tasks.find((t) => t.task_id === id).state, "canceled");
  assert.equal(bots.request("POST", "/api/bots/cancel", { id }).cancel_requested, false, "a second cancel is the same answer");
  assert.throws(() => bots.request("POST", "/api/bots/cancel", { id: 9999 }), /no such intent/);
  assert.deepEqual(refusals, [["no such intent", undefined]]);
});

test("a task started while the bots are held starts held", () => {
  const { bots } = sim();
  bots.request("POST", "/api/bots/pause", {});
  assert.equal(bots.start({ intent: "twap", coin: "ETH", side: "sell", usd: 600, client_id: "h-1" }).state, "paused");
  assert.equal(bots.push(true).paused, true, "the hold alone is a message");
});

// the Quick Start's client

test("the Quick Start shows the file of the examples folder, and the file compiles", (t) => {
  const result = check();
  assert.equal(result.ok, true, "src/quickStart.ts is not what examples/extensions/kerf_client.py says: run `node scripts/quick-start.mjs`");
  const file = path.join(UI, "..", "examples", "extensions", "kerf_client.py");
  if (!existsSync(file)) return t.skip("no examples/ next to ui/");
  const source = readFileSync(file, "utf8");
  // about 60 lines of client, the stream apart at the end, nothing but the standard library
  const [client, stream] = source.split("# --- optional: the event stream");
  assert.ok(stream && stream.includes("def stream"), "the event stream part is separated");
  assert.ok(client.split("\n").length < 100, `${client.split("\n").length} lines before the stream`);
  const imports = [...source.matchAll(/^\s*(?:import|from)\s+([a-z0-9_., ]+)/gm)].flatMap((m) => m[1].split(/[ ,]+/).filter(Boolean));
  const standard = new Set(["json", "os", "sys", "time", "urllib", "urllib.error", "urllib.request", "urllib.parse", "base64", "socket", "struct", "import"]);
  for (const name of imports) assert.ok(standard.has(name.replace(/,$/, "")), `${name} is not in the standard library list of the client`);
  const python = spawnSync("python", ["--version"], { encoding: "utf8" });
  if (python.error || python.status !== 0) return t.skip("no python on this machine");
  const out = mkdtempSync(path.join(os.tmpdir(), "kerf-client-"));
  try {
    const compiled = spawnSync("python", ["-c", `import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)`, file, path.join(out, "kerf_client.pyc")], { encoding: "utf8" });
    assert.equal(compiled.status, 0, compiled.stderr);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("Connect a bot: a bot is made in PAPER only (LIVE is a move in Bots); every limit is optional, empty is no limit; an unreadable number is not 'no limit'; NO LIMITS sends none", () => {
  const form = { name: "grid", coins: "BTC, ETH", maxUsd: "", maxPosition: "$1500", maxLoss: "40", silence: "close_60" };
  assert.deepEqual(botRequest(form), {
    name: "grid",
    mode: "paper",
    coins: ["BTC", "ETH"],
    max_order_usd: 0,
    limits: { max_position_usd: 1500, max_day_loss_usd: 40, day_loss: "cancel", silence_s: 60, silence: "close", max_orders_min: 0 },
  });
  assert.equal(JSON.stringify(botRequest({ ...form, live: true, confirmed: true })).includes("live"), false, "no form makes a LIVE bot at once");
  assert.throws(() => botRequest({ ...form, maxUsd: "5oo" }), /not an amount/);
  // a refusal names the field by the label the dialog gives it, and says which field it is about
  for (const [patch, words, field] of [
    [{ maxUsd: "two thousand" }, /^Max order: "two thousand" is not an amount in USD$/, "maxUsd"],
    [{ maxPosition: "x" }, /^Max position per market: "x" is not an amount in USD$/, "maxPosition"],
    [{ maxLoss: "x" }, /^Day loss: "x" is not an amount in USD$/, "maxLoss"],
    [{ ordersMin: "1.5" }, /^Orders per minute: "1.5" is not a whole number$/, "ordersMin"],
    [{ silence: "close_x" }, /^If it goes silent: "x" is not a number of seconds$/, "silence"],
  ]) {
    assert.throws(
      () => botRequest({ ...form, ...patch }),
      (error) => words.test(error.message) && error.field === field,
      `${field}: ${JSON.stringify(patch)}`,
    );
  }
  const paper = botRequest({ ...form, maxPosition: "", maxLoss: "", silence: "" });
  assert.deepEqual(paper.limits, { max_position_usd: 0, max_day_loss_usd: 0, day_loss: "cancel", silence_s: 0, silence: "stay", max_orders_min: 0 });
  // one limit: only it is set
  const one = botRequest({ name: "one", coins: "", maxUsd: "200", maxPosition: "", maxLoss: "", silence: "" });
  assert.equal(one.max_order_usd, 200);
  assert.deepEqual(one.coins, []);
  assert.deepEqual(one.limits, { max_position_usd: 0, max_day_loss_usd: 0, day_loss: "cancel", silence_s: 0, silence: "stay", max_orders_min: 0 });
  // NO LIMITS: the fields are not read, even one that cannot be; it is said in a word of its own, so the desk knows a person chose it
  const none = botRequest({ ...form, maxUsd: "5oo", noLimits: true });
  assert.deepEqual(none, { name: "grid", mode: "paper", coins: [], max_order_usd: 0, limits: { no_limits: true, max_position_usd: 0, max_day_loss_usd: 0, max_price_bps: 0, max_orders_min: 0, silence_s: 0, silence: "stay" } });
});

test("the limits form of a bot's card: filled with what the bot has, saved with one request; a form with nothing in it is told from NO LIMITS", () => {
  const bot = { max_order_usd: 100, max_leverage: 5, limits: { max_position_usd: 300, max_total_usd: 900, max_day_loss_usd: 0, day_loss: "close", max_orders_min: 120, silence_s: null, silence: "cancel" } };
  const draft = limitsDraft(bot);
  assert.deepEqual(draft, { maxUsd: "100", maxPosition: "300", maxLoss: "", dayLoss: "close", ordersMin: "120", silentS: "", silent: "cancel", leverage: "5", noLimits: false });
  // what the form has no field for (all markets, hours, the price) is not in the request, so it stays
  assert.deepEqual(limitsChange({ ...draft, maxLoss: "25", silentS: "90" }), {
    max_order_usd: 100,
    max_leverage: 5,
    limits: { max_position_usd: 300, max_day_loss_usd: 25, day_loss: "close", max_orders_min: 120, silence_s: 90, silence: "cancel" },
  });
  assert.deepEqual(limitsChange({ ...draft, noLimits: true }), { max_order_usd: 0, max_leverage: 0, limits: { no_limits: true } });
  assert.throws(() => limitsChange({ ...draft, leverage: "0" }), (e) => e.field === "leverage");
  assert.equal(nothingSet(draft), false);
  const empty = { ...NEW_LIMITS, silentS: "" };
  assert.equal(nothingSet(empty), true);
  assert.equal(nothingSet({ ...empty, noLimits: true }), false);
  assert.equal(limitsDraft({ ...bot, limits: { ...bot.limits, no_limits: true } }).noLimits, true);
});

test("the page's copy of the TypeScript bot client is the file of the examples folder", async () => {
  const { check: botClientCheck } = await import("../scripts/bot-client.mjs");
  assert.equal(botClientCheck().ok, true, "run `node scripts/bot-client.mjs` after changing examples/bots/ts/kerf_bot.ts");
});
