// Connect a bot as one question (look-131: clear-connect2, clear-cloud): the rules of src/connectBot.ts and the sandbox's bots
// behind them. What a press makes, the message for an assistant, Freqtrade's file, the limits' line, the warning about what the
// account holds, the first order in words, the reasons nothing happens, and the message for a bot on another machine.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  assistantNote,
  botRequest,
  clientGuide,
  CONNECT_FLOW,
  CONNECT_LEAD,
  CONNECT_QUESTION,
  CONNECT_TAKES,
  CONNECT_WAYS,
  CONNECT_WHY,
  CONNECT_WHY_LINE,
  connectSteps,
  EARNS_ANSWER,
  EARNS_ASK,
  NOT_A_BOT,
  TO_ASSISTANT,
  EARNS_PRESS,
  ELSEWHERE,
  ELSEWHERE_ASK,
  FLOW_KEPT,
  firstOrder,
  freqtradeFile,
  heldWarning,
  LIMITS_OPTIONAL,
  limitsLine,
  nextBotName,
  NOTHING_AFTER_MS,
  nothingReasons,
  ONE_PRESS_LIMITS,
  orderLine,
  pasteKeys,
  refusedLine,
  shownRefusal,
  SERVER_PORT,
  serverNote,
  socketOf,
  tunnelCommand,
} from "../src/connectBot.ts";
import { SimBotsDesk } from "../src/demo/botsDesk.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(UI, file), "utf8");
const URL_ = "http://127.0.0.1:8787/hl/0123456789abcdef0123456789abcdef";
// the programs a message must not name (it is for whichever assistant the person uses), kept reversed: this file names none either
const back = (word) => [...word].reverse().join("");
const PROGRAMS = new RegExp(`${["edualc", "tpgtahc", "rosruc", "tolipoc", "inimeg", "xedoc", "frusdniw", "korg"].map(back).join("|")}|\\b${back("tpg")}\\b`, "i");

test("the four ways are the rows of the sample, the assistant's first: each says what the person does with what the button gives", () => {
  assert.deepEqual(
    CONNECT_WAYS.map((w) => [w.id, w.title, w.line, w.press]),
    [
      ["ai", "An AI wrote it for me", "Copy a text into the chat with your AI. It does the rest.", "Copy the text"],
      ["code", "I wrote it myself", "Put KERF's address in place of Hyperliquid's.", "Get the address"],
      ["freqtrade", "It is Freqtrade", "Put one file next to your config.json.", "Get the file"],
      ["sample", "I have no bot yet", "See KERF's own small bot trade for 10 minutes.", "Show me"],
    ],
  );
  assert.deepEqual([CONNECT_QUESTION, CONNECT_TAKES], ["How was your bot made?", "takes about a minute"]);
  assert.deepEqual([ELSEWHERE_ASK, ELSEWHERE], ["Is the bot on a server or another computer?", "Set it up there"]);
  assert.deepEqual([EARNS_ASK, EARNS_PRESS], ["What does KERF earn on?", "See the fees"]);
});

test("the first screen says what connecting changes and why, in the docs' own facts", async () => {
  assert.equal(CONNECT_LEAD, "Your bot stays as it is. Its orders go through KERF first.");
  assert.deepEqual(CONNECT_FLOW.map((p) => `${p.name}: ${p.line}`), ["Your bot: sends its orders as before", "KERF: signs them, checks your limits, shows each one", "Hyperliquid: gets the order"]);
  assert.deepEqual(
    CONNECT_WHY.map((w) => `${w.name}. ${w.line}`),
    [
      "$0 from KERF on your bot's own orders. You pay only Hyperliquid's usual fee.",
      "The bot can't pass your limits. You set the most it may hold, lose or send.",
      "Simulated money first. Move it to Live when you like what you see.",
    ],
  );
  // the dialog has the same three in one line
  assert.equal(CONNECT_WHY_LINE, "$0 from KERF on your bot's own orders. It can't pass the limits you set. Simulated money first.");
  // docs/bots.md: "A bot's own orders pay none", and the one thing that does pay
  const docs = read("../docs/bots.md");
  assert.match(docs, /KERF's fee: up to 0\.5 bps of what rested and filled .* A bot's own orders pay none\./);
  assert.match(EARNS_ANSWER, /^Up to 0\.5 bps, and only when your bot asks KERF to work an order for it \(a Smart Maker or a slice\): on the limit part that filled\. Everything else pays KERF 0\.$/);
  // the question opens the desk's one window of it, whose words and sums come from the fee rule (src/earns.ts)
  assert.match(read("src/components/bots/ConnectParts.tsx"), /onClick=\{openEarns\}\s+data-connect-earns/);
  const { FREE_WORK, PAID_WORK } = await import("../src/earns.ts");
  assert.ok(FREE_WORK.some((w) => w.id === "bot" && w.name === "Orders your bot sends itself"));
  assert.ok(PAID_WORK.some((w) => w.id === "bot-algo" && w.name === "A bot asks KERF to work its order"));
  // no limit is on by default, so the screen says who sets them ("your limits", "You set", "the limits you set") and promises none
  const why = `${CONNECT_WHY.map((w) => `${w.name} ${w.line}`).join(" ")} ${CONNECT_WHY_LINE} ${CONNECT_FLOW.map((p) => p.line).join(" ")}`;
  assert.doesNotMatch(why, /by default|always|closes/i);
  assert.match(why, /your limits[\s\S]*You set the most[\s\S]*the limits you set/);
});

test("after a press: what the press did, what the person does, in two steps; the keys of Paste are this computer's", () => {
  assert.deepEqual(connectSteps("ai", true, "Ctrl+V"), [
    { name: "The text is copied", line: "It tells the AI which address to put into your bot." },
    { name: "Open the chat where the AI wrote your bot", line: "Press Ctrl+V, send it, and let the AI start the bot." },
  ]);
  // a webview that refused the clipboard: the first step is not done, and says what to press
  assert.deepEqual(connectSteps("ai", false, "Cmd+V")[0], { name: "Copy the text", line: "It tells the AI which address to put into your bot. It was not copied by itself: press Copy the text." });
  assert.match(connectSteps("ai", false, "Cmd+V")[1].line, /^Press Cmd\+V,/);
  assert.deepEqual(connectSteps("freqtrade", true, "Ctrl+V").map((s) => s.name), ["The file is saved", "Put it next to config.json and start the bot"]);
  assert.deepEqual(connectSteps("code", true, "Ctrl+V").map((s) => s.name), ["The address is copied", "Put it in place of Hyperliquid's address"]);
  assert.equal(connectSteps("code", false, "Ctrl+V")[0].name, "Copy the address");
  assert.equal(pasteKeys("MacIntel"), "Cmd+V");
  assert.equal(pasteKeys("Win32"), "Ctrl+V");
  assert.equal(pasteKeys("Linux x86_64"), "Ctrl+V");
  assert.equal(pasteKeys(""), "Ctrl+V");
});

test("one press makes bot-1 on every market with no limit and no rule of silence", () => {
  assert.equal(nextBotName([]), "bot-1");
  assert.equal(nextBotName(["bot-1", "mm", "bot-2"]), "bot-3");
  assert.equal(nextBotName(["bot-2"]), "bot-1");
  const body = botRequest({ name: "bot-1", coins: "", ...ONE_PRESS_LIMITS, silence: "off" });
  assert.equal(body.mode, "paper");
  assert.deepEqual(body.coins, []);
  assert.equal(body.max_order_usd, 0);
  assert.equal(body.limits.silence_s, 0, "silence is off, as the desk's own default is");
  assert.equal(body.limits.silence, "stay");
  assert.equal(body.limits.no_limits, undefined, "No limits is a person's choice, not a default");
});

test("the Limits row promises nothing that is not on", () => {
  assert.equal(limitsLine(ONE_PRESS_LIMITS), LIMITS_OPTIONAL);
  assert.equal(LIMITS_OPTIONAL, "Limits are optional. Set them now or later on the bot's card.");
  assert.doesNotMatch(limitsLine(ONE_PRESS_LIMITS), /closes|60 s|KERF/);
  assert.equal(
    limitsLine({ ...ONE_PRESS_LIMITS, maxUsd: "100", maxLoss: "25", dayLoss: "close" }),
    "order up to $100 · day loss $25, then close",
  );
  assert.match(limitsLine({ ...ONE_PRESS_LIMITS, silentS: "90", silent: "close" }), /silent for 90 s: close its positions/);
  assert.match(limitsLine({ ...ONE_PRESS_LIMITS, noLimits: true }), /^No limits/);
});

test("the message for an assistant: the address, the key, what to leave alone, this computer only, start and tell", () => {
  const note = assistantNote(URL_);
  assert.ok(note.includes(`   ${URL_}\n`), "the address on a line of its own");
  assert.ok(note.includes(socketOf(URL_)));
  assert.equal(socketOf(URL_), "ws://127.0.0.1:8787/hl/0123456789abcdef0123456789abcdef/ws");
  for (const n of [1, 2, 3, 4, 5]) assert.match(note, new RegExp(`^${n}\\. `, "m"));
  assert.doesNotMatch(note, /^6\. /m);
  assert.match(note, /Take my private key out of the bot/);
  assert.match(note, /put any\s+made-up key of the same length in its place/);
  // it reads in a box 76 characters wide without a line of words breaking in two (the address lines are as long as the token)
  for (const line of note.split("\n")) if (!line.includes("/hl/")) assert.ok(line.length <= 80, line);
  assert.match(note, /Never print my real key/);
  assert.match(note, /Do not change the strategy, the markets or the sizes/);
  assert.match(note, /works on this computer only[\s\S]*stop and tell me/);
  assert.match(note, /Start the bot and tell me when it is running/);
  // no program is named: the message is for whichever assistant the person uses
  assert.doesNotMatch(note, PROGRAMS);
});

test("Freqtrade's file is the example's, whole, with the bot's address in its three places", () => {
  const example = JSON.parse(read("../examples/bots/freqtrade/kerf.json").replaceAll("http://127.0.0.1:8787/hl/PASTE-THE-TOKEN", URL_).replaceAll("ws://127.0.0.1:8787/hl/PASTE-THE-TOKEN", URL_.replace("http", "ws")));
  assert.deepEqual(JSON.parse(freqtradeFile(URL_)), example);
  const guide = clientGuide("freqtrade", URL_);
  assert.equal(guide.file.name, "kerf.json");
  assert.equal(guide.command, "freqtrade trade -c config.json -c kerf.json");
  for (const kind of ["ccxt", "sdk", "ts", "other"]) assert.ok(clientGuide(kind, URL_).code.includes(URL_), kind);
});

test("what the account holds is said before the bot's first refusal", () => {
  assert.equal(heldWarning([], []), null);
  assert.equal(heldWarning([], [{ coin: "BTC", szi: "0" }]), null);
  const one = heldWarning([], [{ coin: "BTC", szi: "-0.01099" }]);
  assert.match(one, /The account holds 0\.01099 BTC now/);
  assert.match(one, /refuses a bot's orders on a market where the account holds a position that is not the bot's/);
  assert.equal(heldWarning(["ETH"], [{ coin: "BTC", szi: "1" }]), null, "not one of the bot's markets");
  assert.match(heldWarning(["ETH"], [{ coin: "ETH", szi: "2" }, { coin: "BTC", szi: "1" }]), /holds 2 ETH now/);
  assert.match(heldWarning([], [1, 2, 3, 4, 5].map((n) => ({ coin: `C${n}`, szi: "1" }))), /and 2 more/);
});

test("the sample started again does not show what was refused in its last run", () => {
  const journal = [{ kind: "rejected", at_ms: 30 }, { kind: "refusal", at_ms: 10 }];
  assert.equal(shownRefusal(journal, true, 20), undefined);
  assert.equal(shownRefusal([{ kind: "refusal", at_ms: 25 }, ...journal], true, 20).at_ms, 25, "a refusal of this run is shown");
  assert.equal(shownRefusal(journal, false).kind, "rejected", "the person's own bot: the newest, whoever refused it");
});

// LEDGER 367: the desk keeps the newest 64 events; the oldest of them was called the bot's first order, another one every few seconds
test("the first order is called so while it is known, and later the line names the latest one", () => {
  const order = (at_ms, sz) => ({ kind: "order", at_ms, coin: "ETH", buy: true, sz });
  const state = (flow, orders = []) => ({ heard_ms: 1, now_ms: 2, flow, orders });
  const many = (from, count) => Array.from({ length: count }, (_, i) => order(from + i, `0.${from + i}`));
  assert.equal(orderLine(state([])), null);
  assert.equal(orderLine(state(many(100, 3), [{ coin: "ETH", buy: true }])), "First order: buy 0.100 ETH");
  assert.equal(orderLine(state([order(100, "0.1")], [{ coin: "ETH", buy: true }]), 100), "First order: buy 0.1 ETH, resting");
  // the window is full and has slid: the oldest one in it is not the first
  const slid = many(500, FLOW_KEPT);
  assert.equal(orderLine(state(slid, [{ coin: "ETH", buy: true }]), 100), "Latest order: buy 0.563 ETH, resting");
  assert.equal(orderLine(state([...slid.slice(1), { kind: "fill", at_ms: 600, coin: "ETH", buy: true }]), 100), "Latest order: buy 0.563 ETH, filled");
  // full, but with the last run's events still in it: all of this run is there, and what came before it is not its first order
  assert.equal(orderLine(state(slid), 520), "First order: buy 0.520 ETH");
  assert.equal(orderLine(state(many(100, 3)), 200), null, "this run has sent nothing yet");
  assert.equal(orderLine(state(slid.map((p) => ({ ...p, kind: "refusal" }))), 100), "No order among its last 64 events");
  const kept = read("../crates/kerf/src/bot_flow.rs").match(/PULSES_KEPT: usize = (\d+)/);
  assert.equal(Number(kept[1]), FLOW_KEPT, "as many as the desk keeps");
});

test("the first order in words, and the three reasons nothing happens", () => {
  assert.equal(firstOrder({ heard_ms: null, now_ms: 0 }), null);
  assert.equal(firstOrder({ heard_ms: 1, now_ms: 2, flow: [{ kind: "cancel" }] }), null);
  assert.equal(firstOrder({ heard_ms: 1, now_ms: 2, flow: [{ kind: "order", coin: "ETH", buy: true, sz: "0.02" }], orders: [{ coin: "ETH", buy: true }] }), "buy 0.02 ETH, resting");
  assert.equal(firstOrder({ heard_ms: 1, now_ms: 2, flow: [{ kind: "order", coin: "BTC", buy: false, sz: "0.001" }, { kind: "fill", coin: "BTC", buy: false }] }), "sell 0.001 BTC, filled");
  // the sample on RC12: it bought and sold, and only the sale was filled. "First order: buy, filled" was said of it
  const buy = { kind: "order", coin: "ETH", buy: true, sz: "0.03" };
  const sell = { ...buy, buy: false };
  const quoting = { heard_ms: 1, now_ms: 2, flow: [buy, sell, { ...sell, kind: "fill" }] };
  assert.equal(firstOrder({ ...quoting, orders: [{ coin: "ETH", buy: true }] }), "buy 0.03 ETH, resting");
  assert.equal(firstOrder({ ...quoting, orders: [{ coin: "ETH", buy: false }] }), "buy 0.03 ETH", "canceled or turned down: nobody says it rests");
  assert.equal(firstOrder({ ...quoting, flow: [buy, buy, { ...buy, kind: "fill" }], orders: [] }), "buy 0.03 ETH", "which of the two was filled is not known");
  assert.equal(NOTHING_AFTER_MS, 60_000);
  for (const way of ["ai", "freqtrade", "code"]) {
    const reasons = nothingReasons(way, "127.0.0.1:8787");
    assert.equal(reasons.length, 3, way);
    assert.match(reasons[0].why, /not running/);
    assert.match(reasons[2].why, /another computer/);
    assert.ok(reasons[2].then.includes("127.0.0.1:8787"));
  }
  assert.match(nothingReasons("freqtrade", "h")[1].why, /kerf\.json/);
  assert.match(nothingReasons("ai", "h")[1].why, /Another file/);
});

test("a bot on another machine: the message is docs/server.md in order", () => {
  const docs = read("../docs/server.md");
  const note = serverNote("1.3.0", "bot-1");
  assert.equal(SERVER_PORT, 8790);
  assert.match(note, /Linux \(x86-64\) with systemd and sudo\.\s+If it is not, stop and tell me/);
  for (const line of note.split("\n")) assert.ok(line.length <= 80, line);
  // the release's files as the workflow names them: kerf-<tag>-linux-x64.tar.gz under the tag
  assert.ok(docs.includes("f=kerf-$v-linux-x64.tar.gz; b=https://github.com/kerfdesk/kerf/releases/download/$v"));
  assert.ok(note.includes("b=https://github.com/kerfdesk/kerf/releases/download/v1.3.0\n"));
  assert.ok(note.includes("curl -LO $b/kerf-v1.3.0-linux-x64.tar.gz -O $b/SHA256SUMS.txt"));
  assert.ok(note.includes("tar -xzf kerf-v1.3.0-linux-x64.tar.gz") && note.includes("cd kerf-v1.3.0-linux-x64 && "));
  assert.ok(note.includes("sha256sum -c SHA256SUMS.txt --ignore-missing") && docs.includes("sha256sum -c SHA256SUMS.txt --ignore-missing"));
  assert.ok(note.includes("sudo ./kerf server install --port 8790") && docs.includes("sudo ./kerf server install") && docs.includes("`--port 8790`"));
  assert.ok(note.includes("sudo kerf server as bots new --name bot-1") && docs.includes("sudo kerf server as bots new --name"));
  assert.match(note, /Take my private key out of the bot/);
  assert.match(note, /Never switch LIVE on, never open port 8790\s+to the internet, do not change the strategy/);
  assert.match(note, /^6\. Start the bot and tell me when it is running\.$/m);
  assert.doesNotMatch(note, PROGRAMS);
  // a build with no release of its own number takes the latest, in the docs' own lines
  const latest = serverNote("1.3.0-rc10", "bot-1");
  assert.ok(latest.includes("v=$(curl -sL -o /dev/null -w '%{url_effective}' https://github.com/kerfdesk/kerf/releases/latest); v=${v##*/}"));
  assert.ok(docs.includes("v=$(curl -sL -o /dev/null -w '%{url_effective}' https://github.com/kerfdesk/kerf/releases/latest); v=${v##*/}"));
  assert.equal(tunnelCommand(), "ssh -N -L 8790:127.0.0.1:8790 you@your-server");
  assert.ok(docs.includes("sudo kerf server as attach --print"));
});

test("the dialog asks no name, no markets and no limits before the address is made", () => {
  const dialog = read("src/components/ConnectBot.tsx");
  assert.doesNotMatch(dialog, /MarketPicker|LimitFields|aria-label="Bot name"/);
  assert.match(dialog, /botsApi\.create\(\s*botRequest\(\{ name: nextBotName\(taken\), coins: "", \.\.\.ONE_PRESS_LIMITS, silence: "off" \}\)/);
  // the empty Bots screen and the dialog show the same first screen
  assert.match(dialog, /<ConnectAsk /);
  assert.match(read("src/components/bots/ConnectParts.tsx"), /export function ConnectAsk[\s\S]*?<ConnectChoice onWay=\{props\.onWay\}/);
  assert.match(read("src/components/bots/BotsEmpty.tsx"), /<ConnectChoice onWay=\{openConnectWay\}/);
  // "Copy the text" copies inside the press: the copy is asked for before the desk has answered with the bot's address
  assert.match(dialog, /const making = create\(\);\s+if \(way === "ai"\) \{\s+const ok = await copyLater\(making\.then\(\(bot\) => assistantNote\(bot\.base_url\)\)\);/);
  // and the name is not lost: the bot is renamed on its card
  assert.match(read("src/components/bots/BotCard.tsx"), /botsApi\.rename\(row\.id, name\)/);
});

test("the sandbox: a bot made by a press joins the list, is silent, then asks, then places its first order", () => {
  let now = 1_800_000_000_000;
  const desk = new SimBotsDesk({ now: () => now, mid: () => 2000, refuse: (m, status) => { throw Object.assign(new Error(m), { status }); } }, true);
  const row = (id) => desk.request("GET", "/api/bots/state", {}).bots.find((b) => b.id === id);
  assert.ok(desk.handles("POST", "/api/bots") && desk.handles("POST", "/api/bots/sample"));
  const made = desk.request("POST", "/api/bots", botRequest({ name: "bot-1", coins: "", ...ONE_PRESS_LIMITS, silence: "off" }));
  assert.equal(made.bot.name, "bot-1");
  assert.match(made.base_url, /^http:\/\/127\.0\.0\.1:8787\/hl\//);
  assert.equal(row(made.bot.id).state.heard_ms, null);
  assert.equal(row(made.bot.id).limits.silence_s, 0);
  assert.throws(() => desk.request("POST", "/api/bots", { name: "bot-1" }), /is there already/);
  now += 7_000;
  assert.notEqual(row(made.bot.id).state.heard_ms, null);
  assert.equal(firstOrder(row(made.bot.id).state), null, "it has asked, and placed nothing yet");
  now += 3_000;
  assert.equal(firstOrder(row(made.bot.id).state), "buy 0.02 ETH, resting");
});

test("the sandbox is one state (the first-timer's audit, 29): a bot's order stands at the market's price, and not beside what the account holds", () => {
  let now = 1_800_000_000_000;
  const mids = { ETH: 1669, BTC: 60_000 };
  let held = { ETH: 0.0299 };
  const desk = new SimBotsDesk({ now: () => now, mid: (coin) => mids[coin] ?? null, position: (coin) => held[coin] ?? 0, refuse: (m, status) => { throw Object.assign(new Error(m), { status }); } }, true);
  const row = (id) => desk.request("GET", "/api/bots/state", {}).bots.find((b) => b.id === id);
  // the account holds ETH: a bot of all markets sends its first order to the next market, at that market's price
  const one = desk.request("POST", "/api/bots", botRequest({ name: "bot-1", coins: "", ...ONE_PRESS_LIMITS, silence: "off" }));
  now += 10_000;
  assert.equal(firstOrder(row(one.bot.id).state), "buy 0.02 BTC, resting");
  const order = row(one.bot.id).state.orders[0];
  assert.equal(order.coin, "BTC");
  assert.ok(Math.abs(Number(order.px) / mids.BTC - 1) < 0.001, `the order's price ${order.px} is the market's ${mids.BTC}`);
  for (const event of row(one.bot.id).state.flow) assert.ok(Math.abs(Number(event.px) / mids[event.coin] - 1) < 0.001, JSON.stringify(event));
  // the sample trades ETH only: beside the account's ETH it is refused before it is made, in the desk's words
  assert.throws(() => desk.request("POST", "/api/bots/sample", {}), (e) => e.status === 409 && /the PAPER account is long 0\.0299 ETH, and that is not the sample bot's[\s\S]*Close that position, then start the sample/.test(e.message));
  assert.equal(desk.request("GET", "/api/bots/state", {}).bots.length, 1);
  // nothing held: ETH, at ETH's price
  held = {};
  const two = desk.request("POST", "/api/bots", botRequest({ name: "bot-2", coins: "", ...ONE_PRESS_LIMITS, silence: "off" }));
  now += 10_000;
  assert.equal(firstOrder(row(two.bot.id).state), "buy 0.02 ETH, resting");
  assert.ok(Math.abs(Number(row(two.bot.id).state.orders[0].px) / mids.ETH - 1) < 0.001);
  assert.equal(desk.request("POST", "/api/bots/sample", {}).coin, "ETH");
  // the page's own sandbox gives the bots both: the market's price and what the account holds
  assert.match(read("src/demo/sim.ts"), /botsDesk = new SimBotsDesk\(\s*\{[\s\S]{0,400}?this\.bookMid\(m\)[\s\S]{0,120}?position: \(coin\) => this\.positions\.get\(coin\)\?\.szi \?\? 0/);
});

test("the warning of a market the account holds stands while the bot is still to come, not beside \"Your bot is connected\"", () => {
  const parts = read("src/components/bots/ConnectParts.tsx");
  assert.match(parts, /\{held && !sample && !heard && \(\s*<div[^>]*data-connect-held/);
  // a request the desk refused is said with its reason, connected or not
  assert.match(parts, /\{refused && \(\s*<div[^>]*data-connect-refused>\s*\{refusedLine\(refused, row\?\.mode\)\}/);
  // in the name of who refused it: a post-only order the simulated exchange turned down was "KERF refused" beside a count of 0 refusals
  assert.equal(refusedLine({ kind: "refusal", text: "limit max_order" }, "paper"), "KERF refused a request of the bot: limit max_order");
  assert.equal(refusedLine({ kind: "rejected", text: "Post only" }, "paper"), "The simulated exchange rejected an order of the bot: Post only");
  assert.equal(refusedLine({ kind: "rejected", text: "Post only" }, "live"), "The exchange rejected an order of the bot: Post only");
  // and the sample, a newcomer's first bot, does not open with the exchange's everyday no
  assert.match(parts, /const refused = shownRefusal\(row\?\.journal \?\? \[\], sample, props\.since\);/);
  const no = { kind: "rejected", at_ms: 5 };
  assert.equal(shownRefusal([no], true), undefined);
  assert.equal(shownRefusal([no], false), no);
  assert.equal(shownRefusal([no, { kind: "refusal", at_ms: 4 }], true).kind, "refusal", "KERF's own refusal is shown on the sample too");
});

test("no second look of Bots is passed by a double click (the screen audit, N-1): each arm-then-send button drops the second click of a double", () => {
  const stop = read("src/components/bots/BotStop.tsx");
  const card = read("src/components/bots/BotCard.tsx");
  assert.equal((stop.match(/!secondOfDouble\(event, false\) && void run\(/g) ?? []).length, 2, "the Stop menu's rows and Stop all");
  assert.equal((card.match(/!secondOfDouble\(event, false\) && run\(\)/g) ?? []).length, 2, "Start over and Rotate token");
  // no button of the Bots files arms itself and sends on a bare onClick={run}
  for (const [name, text] of [["BotStop.tsx", stop], ["BotCard.tsx", card]]) assert.doesNotMatch(text, /setArmed\(true\)[\s\S]{0,900}onClick=\{(?:run|\(\) => void run\(\))\}/, name);
});

test("a bot and the AI assistant are told apart in one line, with the way to the other (the first-timer's audit, 17)", () => {
  assert.equal(NOT_A_BOT, "A bot is a program that trades by itself. An AI assistant proposes, you confirm.");
  assert.equal(TO_ASSISTANT, "AI assistant");
  const parts = read("src/components/bots/ConnectParts.tsx");
  assert.match(parts, /data-connect-assistant>[\s\S]{0,200}\{NOT_A_BOT\}[\s\S]{0,500}closeConnectBot\(\);\s*saveDesk\(\{ shell: "modes", mode: "automation", automation: "agent" \}\);[\s\S]{0,120}data-connect-to-assistant/);
});

test("the sandbox: a bot is renamed on its card, by the rule of a new bot's name; the sample keeps its own", () => {
  const desk = new SimBotsDesk({ now: () => 1_800_000_000_000, mid: () => 2000, refuse: (m, status) => { throw Object.assign(new Error(m), { status }); } }, true);
  const names = () => desk.request("GET", "/api/bots/state", {}).bots.map((b) => b.name);
  const made = desk.request("POST", "/api/bots", botRequest({ name: "bot-1", coins: "", ...ONE_PRESS_LIMITS, silence: "off" }));
  assert.ok(desk.handles("POST", `/api/bots/${made.bot.id}/name`));
  assert.deepEqual(desk.request("POST", `/api/bots/${made.bot.id}/name`, { name: "  eth maker  " }).bot, { id: made.bot.id, name: "eth maker" });
  assert.deepEqual(names(), ["eth maker"]);
  assert.throws(() => desk.request("POST", `/api/bots/${made.bot.id}/name`, { name: "   " }), /a bot needs a name/);
  assert.throws(() => desk.request("POST", `/api/bots/${made.bot.id}/name`, { name: "two\nlines" }), /a bot needs a name/);
  assert.equal(desk.request("POST", `/api/bots/${made.bot.id}/name`, { name: "n".repeat(90) }).bot.name, "n".repeat(40));
  const sample = desk.request("POST", "/api/bots/sample", {});
  assert.throws(() => desk.request("POST", `/api/bots/${sample.bot.id}/name`, { name: "mine" }), /the sample bot keeps its name/);
});

test("the sandbox: the sample bot quotes both sides, stays in Paper and stops", () => {
  let now = 1_800_000_000_000;
  const desk = new SimBotsDesk({ now: () => now, mid: () => 2000, refuse: (m, status) => { throw Object.assign(new Error(m), { status }); } }, true);
  const row = (id) => desk.request("GET", "/api/bots/state", {}).bots.find((b) => b.id === id);
  const made = desk.request("POST", "/api/bots/sample", {});
  assert.equal(made.bot.name, "quoter-eth", "its name says what it does; the mark in the list says it is the sample");
  assert.equal(made.ends_ms, now + 600_000);
  assert.deepEqual(row(made.bot.id).sample, { coin: "ETH", ends_ms: now + 600_000 });
  now += 4_000;
  const quoting = row(made.bot.id).state;
  assert.deepEqual(quoting.orders.map((o) => o.buy), [true, false], "a buy and a sell rest");
  assert.ok(now - made.ends_ms + 600_000 <= 10_000 && firstOrder(quoting) !== null, "its first order within 10 s");
  assert.throws(() => desk.request("POST", `/api/bots/${made.bot.id}/world`, { world: "live" }), /stays in Paper/);
  assert.throws(() => desk.request("POST", `/api/bots/${made.bot.id}/options`, { chaos: true }), /stays in Paper/);
  // a second press takes the same bot, and its ten minutes end when they did
  const again = desk.request("POST", "/api/bots/sample", {});
  assert.equal(again.bot.id, made.bot.id);
  assert.equal(again.ends_ms, made.ends_ms);
  assert.equal(made.bot.max_order_usd, 100, "the limits the desk gives its sample");
  assert.equal(row(made.bot.id).limits.max_position_usd, 300);
  desk.request("POST", `/api/bots/${made.bot.id}/stop`, { flatten: true, keep_reduce_only: false });
  now += 1_000;
  assert.deepEqual(row(made.bot.id).state.orders, []);
});
