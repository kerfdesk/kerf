// v1.3, the BOTS mode in a real browser on the desk's simulated core (src/demo/botsDesk.ts, `?bots=1`), on the owner's approved
// layout of 19.12: F8 opens it; six tiles of the gateway; the flow; the table with the rows that need a person on top; the chosen
// bot's card (scope, cost, protection, journal in human lines, a library's start-up action grey and not a refusal); Stop says Stopped
// only with the exchange's confirmation; Move to LIVE is off only while the world holds something (the checklist is advice, the run-in a
// switch), and asks the bot's name;
// Start over and Rotate token ask twice; markets change only from an empty world; Orders in flight puts the bots' resting orders on
// the book; share mode hides sizes and dollars, never with dots. Every state at 1366x768 and 2560x1440: nothing overflows, no console
// error. With no bot, the empty screen says how a bot connects.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("bots-desk");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [2560, 1440],
];

const rows = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-bot-row]")].map((el) => ({ id: el.dataset.botRow, text: el.innerText.replace(/\s+/g, " ").trim() })));
const told = () => desk.page.evaluate(() => document.querySelector("[data-bots-told]")?.innerText ?? "");
const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);

async function openBots(query = "&bots=1", size = SIZES[0]) {
  await desk.open({ width: size[0], height: size[1], desk: "modes", labs: false, query });
  await desk.key("F8", { windowsVirtualKeyCode: 119 });
  await desk.page.waitFor(() => document.querySelector("[data-bots-page]") !== null && document.querySelector("[data-bots-loading]") === null, { what: "the BOTS mode" });
  await desk.frame();
}

const fold = async (name) => {
  const open = await desk.page.evaluate((n) => document.querySelector(`[data-fold='${n}'] button[aria-expanded]`)?.getAttribute("aria-expanded"), name);
  if (open === "false") await click(`[data-fold='${name}'] button[aria-expanded]`);
  await desk.frame();
};

test("F8 opens the bots: the day's five figures, those that need a person on top, and the first one's card", { skip }, async () => {
  for (const size of SIZES) {
    await openBots("&bots=1", size);
    const list = await rows();
    assert.equal(list.length, 5, JSON.stringify(list));
    // v1.3.1: a row is the bot's name, its world and market and what it does now in words, then its position, its day, its orders a minute and its refusals
    assert.match(list[0].text, /^ema-cross Live ETH · stopped · day loss flat −\$103 0 ✕ 3$/);
    // (the simulated bot trades by the clock: a fill that came before this look has moved its position, never over its limit of $12,000)
    assert.match(list[1].text, /^grid-eth Paper ETH · silent \d+ s · cancel in \d+ s −\$[\d.,]+k? [+−]\$[\d.,]+ 14 0$/);
    const held = /−\$([\d.,]+)(k?)/.exec(list[1].text);
    assert.ok(Number(held[1].replaceAll(",", "")) * (held[2] ? 1_000 : 1) <= 12_000, list[1].text);
    assert.match(list.at(-1).text, /^bot-5 Paper HYPE · waiting · no request yet flat 0 0 0$/);
    // the summary: five figures read at a glance; the streams and the exchange's 429 answers stand grey at the foot while nothing is wrong
    const tiles = await desk.page.evaluate(() => [...document.querySelectorAll("[data-gate-tiles] [data-gate-tile]")].map((el) => el.dataset.gateTile + ": " + el.innerText.replace(/\s+/g, " ")));
    assert.deepEqual(tiles.map((x) => x.split(":")[0]), ["day", "cost", "weight", "overhead", "trip"], JSON.stringify(tiles));
    // (the same simulated bot moves the sum by a few dollars when a fill of it came before this look)
    assert.match(tiles[0], /Today −\$(?:8\d|9[0-5]) all bots/);
    assert.match(tiles[2], /Requests a minute 68 of 1,200 desk reserve 480/);
    assert.match(tiles[3], /Delay KERF adds 0\.82 ms p95 3\.1 ms/);
    assert.match(tiles[4], /Round trip, Live and Paper 274 ms p95 410 ms/);
    assert.deepEqual(
      await desk.page.evaluate(() => [...document.querySelectorAll("[data-gate-foot]")].map((el) => `${el.dataset.gateFoot}: ${el.innerText.trim()}`)),
      ["ws: Streams 0 subs", "429: 429 answers 0"],
    );
    assert.match(await desk.page.evaluate(() => document.querySelector("[data-bot-card]").innerText), /ema-cross[\s\S]*Stopped · day loss[\s\S]*Resume[\s\S]*Limits[\s\S]*Today[\s\S]*Protection[\s\S]*Journal, UTC[\s\S]*day loss reached/);
    assert.match(await desk.page.evaluate(() => document.querySelector("[data-bots-gateway]").innerText), /^Paper · \w+ · gateway 127\.0\.0\.1:8787$/);
    // the list fits its panel (no sideways scroll), the Motion switch is a 24 px target, and the three panels use the width of the window
    const fit = await desk.page.evaluate(() => {
      const list = document.querySelector("[data-bots-list]");
      const motion = document.querySelector("[data-motion-switch] button").getBoundingClientRect();
      const panes = [...document.querySelectorAll("[data-bots-pane]")].map((p) => p.getBoundingClientRect());
      return {
        scroll: list.scrollWidth,
        client: list.clientWidth,
        heads: [...document.querySelectorAll("[data-bots-columns] > *")].map((c) => c.innerText.replace(/\s+/g, " ").trim()).filter(Boolean),
        motion: [motion.width, motion.height],
        left: Math.min(...panes.map((p) => p.left)),
        right: innerWidth - Math.max(...panes.map((p) => p.right)),
        panes: [...document.querySelectorAll("[data-bots-pane]")].map((p) => p.dataset.botsPane),
      };
    });
    assert.deepEqual(fit.panes, ["list", "log", "card"], JSON.stringify(fit));
    assert.ok(fit.scroll <= fit.client, `${size.join("x")}: the list fits: ${JSON.stringify(fit)}`);
    assert.deepEqual(fit.heads, ["Bot", "Orders on their way, simulated Motion", "Position", "Today", "Orders a minute", "Refused"], `${size.join("x")}: the columns: ${JSON.stringify(fit)}`);
    assert.ok(fit.motion[0] >= 24 && fit.motion[1] >= 24, `${size.join("x")}: the Motion switch: ${JSON.stringify(fit)}`);
    assert.ok(fit.left <= 8 && fit.right <= 8, `${size.join("x")}: the panels run to the window's edges (6 px): ${JSON.stringify(fit)}`);
    await desk.probe(`the list at ${size.join("x")}`, "[data-bots-page]");
  }
});

test("a library's start-up action is a grey line of the journal, not a refusal: KERF keeps the key", { skip }, async () => {
  await openBots();
  await click("[data-bot-row='2']");
  // folded by default into one grey line (owner 20.12); a click opens it
  const fold = await desk.page.evaluate(() => { const li = document.querySelector("[data-journal] li[data-journal-fold]"); return li && { state: li.dataset.journalFold, text: li.innerText.replace(/\s+/g, " ") }; });
  assert.deepEqual(fold && { state: fold.state, ok: /^\d+ routine requests? ignored/.test(fold.text.replace(/^\S+ /, "")) }, { state: "closed", ok: true }, JSON.stringify(fold));
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-journal] li")].some((li) => /approveBuilderFee ignored/.test(li.innerText))), false);
  await click("[data-journal] li[data-journal-fold]");
  const line = await desk.page.evaluate(() => [...document.querySelectorAll("[data-journal] li")].map((li) => ({ ink: li.dataset.journalKind, text: li.innerText.replace(/\s+/g, " ") })).find((l) => /approveBuilderFee/.test(l.text)));
  assert.deepEqual(line && { ink: line.ink, ok: /approveBuilderFee ignored KERF keeps the key · not counted as a refusal/.test(line.text) }, { ink: "dim", ok: true }, JSON.stringify(line));
});

test("Stop says Stopped only with the exchange's confirmation, and the two that leave no stop ask twice", { skip }, async () => {
  await openBots();
  await click("[data-bot-row='2']");
  await click("[data-bot-card] [data-stop-menu] button");
  await click("[data-stop='close']");
  assert.equal(await told(), "", "the first press only arms it");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-stop='close']").innerText), /Click again/);
  await click("[data-stop='close']");
  await desk.page.waitFor(() => /Stopped in/.test(document.querySelector("[data-bots-told]")?.innerText ?? ""), { what: "the report" });
  assert.match(await told(), /^Stopped in 1\.8 s: 2 orders canceled, nothing left · confirmed, simulated$/);
  await desk.probe("after a stop", "[data-bots-page]");
});

test("the card's Stop menu is whole on the screen and each of its three ways can be pressed", { skip }, async () => {
  for (const size of SIZES) {
    await openBots("&bots=1", size);
    await click("[data-bot-card] [data-stop-menu] button");
    await desk.frame();
    const ways = await desk.page.evaluate(() =>
      [...document.querySelectorAll("[data-stop]")].map((el) => {
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { way: el.dataset.stop, pressable: el.contains(top), inside: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth };
      }));
    assert.deepEqual(ways, ["keep", "cancel", "close"].map((way) => ({ way, pressable: true, inside: true })), `${size.join("x")}: ${JSON.stringify(ways)}`);
  }
});

test("Stop all asks twice", { skip }, async () => {
  await openBots();
  await click("[data-stop-all]");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-stop-all]").innerText), /^Click again: stop all$/);
  assert.equal(await told(), "");
});

test("share mode: no size of a coin and no dollar on the BOTS screen, no dots for a number; labels, markets, % and bps stay", { skip }, async () => {
  await openBots("&bots=1&share=1");
  const sized = /\b(?:BTC|ETH|SOL|HYPE)\s[+-−]?\d|[+-−]?\d[\d,]*\.\d+\s(?:BTC|ETH|SOL|HYPE)\b/;
  const page = () => desk.page.evaluate(() => document.querySelector("[data-bots-page]").innerText);
  for (const row of await rows()) {
    await click(`[data-bot-row='${row.id}']`);
    await desk.frame();
    const text = await page();
    assert.doesNotMatch(text, sized, `bot ${row.id}`);
    assert.doesNotMatch(text, /\$\s?\d/, `bot ${row.id}: a dollar`);
    assert.doesNotMatch(text, /•••|\*\*\*/, `bot ${row.id}: dots`);
    assert.match(text, /bps/);
  }
  await click("[data-bots-view='flight']");
  await desk.frame();
  assert.doesNotMatch(await page(), sized);
});

test("Move to LIVE is off only while the world holds something; Start over and a new token ask twice", { skip }, async () => {
  await openBots();
  await click("[data-bot-row='2']");
  await fold("world");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-move-live]").disabled), true);
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-live-blockers]").innerText), /^Move to Live is off: world not empty$/);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-world-held]").innerText), "Move is off: grid-eth still holds 2 resting orders, 1 position (ETH) where it trades now: press Stop and close on its card in Bots (F8).");
  // a bot on a recording: how much of it is left, and a new start only from an empty world
  await click("[data-bot-row='3']");
  await fold("world");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-tape-line]").innerText), /^The recording plays, \d+:\d\d left\.$/);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-tape-again]").disabled), true);
  await desk.probe("the world of a REPLAY bot", "[data-bots-page]");
  await click("[data-bot-row='2']");
  await fold("world");
  // markets change from an empty world only: the server's words
  await fold("limits");
  await click("[data-edit-markets]");
  // (v1.3.1) the field, Save and Cancel stay in their column: Cancel stood on the words of the next one
  const column = await desk.page.evaluate(() => { const box = document.querySelector("[data-bot-card] [data-limits]").getBoundingClientRect(); return [...document.querySelectorAll("[data-bot-card] [data-markets-edit] :is(input, button)")].map((el) => { const r = el.getBoundingClientRect(); return { what: el.innerText || "field", in: r.left >= box.left - 1 && r.right <= box.right + 1, wide: Math.round(r.width) }; }); });
  assert.ok(column.length >= 3 && column.every((x) => x.in && (x.what !== "field" || x.wide > 100)), JSON.stringify(column));
  await desk.typeInto("[data-bot-card] input[aria-label='Markets']", "SOL");
  await desk.press("^Save$", "[data-bot-card]");
  await desk.page.waitFor(() => /still holds/.test(document.querySelector("[data-bots-told]")?.innerText ?? ""), { what: "the refusal" });
  assert.match(await told(), /grid-eth still holds 2 resting orders, 1 position \(ETH\) where it trades now: press Stop and close on its card in Bots \(F8\)\. Its markets change with nothing left behind/);
  await desk.press("^Cancel$", "[data-bot-card]");
  // its limits, on the card, with the fields of Connect a bot: filled with what it has, saved with one request
  await click("[data-limits-open]");
  await desk.probe("the limits form on the card", "[data-bots-page]");
  const before = await desk.page.evaluate(() => document.querySelector("[data-bot-card] input[aria-label='Largest order in USD']").value);
  assert.match(before, /^\d+$/, "the form starts from what the bot has");
  await desk.typeInto("[data-bot-card] input[aria-label='Largest order in USD']", "5oo");
  await click("[data-limits-save]");
  await desk.page.waitFor(() => /Max order: "5oo" is not an amount/.test(document.querySelector("[data-limits-edit]")?.innerText ?? ""), { what: "the refusal in the form" });
  await desk.typeInto("[data-bot-card] input[aria-label='Largest order in USD']", "75");
  await click("[data-limits-save]");
  await desk.page.waitFor(() => /Limits saved/.test(document.querySelector("[data-bots-told]")?.innerText ?? ""), { what: "the limits saved" });
  await desk.page.waitFor(() => /\$75/.test(document.querySelector("[data-bot-card] [data-limits]")?.innerText ?? ""), { what: "the new limit on the card" });
  await click("[data-limits-open]");
  await desk.press("^No limits$", "[data-limits-edit]");
  await click("[data-limits-save]");
  await desk.page.waitFor(() => /has no limits/.test(document.querySelector("[data-bots-told]")?.innerText ?? ""), { what: "No limits saved" });
  // Start over
  await fold("checklist");
  await click("[data-start-over]");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-start-over]").textContent), /Start grid-eth's checklist from 0/);
  await click("[data-start-over]");
  await desk.page.waitFor(() => /starts from 0/.test(document.querySelector("[data-bots-told]")?.innerText ?? ""), { what: "the start over" });
  // a new token: shown once, the old one stops (v1.3.1: under "Address and token" on the card)
  await fold("token");
  await click("[data-new-token]");
  await click("[data-new-token]");
  await desk.page.waitFor(() => document.querySelector("[data-new-token-dialog]") !== null, { what: "the new token" });
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-new-token-dialog]").innerText), /old token opens nothing[\s\S]*\/hl\/sandbox-token-fedcba/);
  await desk.probe("the new token", "[data-bots-page]");
  await desk.press("^Done$", "[role=dialog]");
  await click("[data-bot-row='1']");
  await fold("world");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-move-live]").disabled), true, "ema-cross is LIVE already");
});

test("LIVE without a green checklist and without the run-in goes through, and the journal says both", { skip }, async () => {
  await openBots();
  await click("[data-bot-row='5']");
  await fold("world");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-move-live]").disabled), false, "an open checklist does not hold the move");
  await click("[data-move-live]");
  await desk.page.waitFor(() => document.querySelector("[data-move-live-dialog]") !== null, { what: "Move to LIVE" });
  const text = await desk.text("[role=dialog]");
  assert.match(text, /Checklist, recommended: \d of 6 passed\. Not required to move\./);
  assert.match(text, /First 20 fills capped at \$50 an order/);
  assert.match(text, /Leverage\s+≤ 3×/);
  // the run-in off: the switch says what that means
  await click("[data-move-live-run-in] [role=switch]");
  assert.match(await desk.text("[data-move-live-run-in]"), /Off: it trades its full size from the first order/);
  await desk.typeInto("[data-move-live-name]", "bot-5");
  await desk.probe("Move to LIVE, run-in off", "[role=dialog]");
  await click("[data-move-live-confirm]");
  await desk.page.waitFor(() => /moved to LIVE/.test(document.querySelector("[data-bots-told]")?.innerText ?? ""), { what: "the move" });
  await fold("journal");
  const journal = await desk.page.evaluate(() => document.querySelector("[data-bot-card]").innerText);
  assert.match(journal, /moved to LIVE · checklist \d of 6 \(advice\)/);
  assert.match(journal, /run-in turned off/);
});

test("Orders in flight: one market's book with the bots' resting orders on it, buys lime on the left and sells sky on the right", { skip }, async () => {
  for (const size of SIZES) {
    await openBots("&bots=1", size);
    await click("[data-bots-view='flight']");
    await desk.page.waitFor(() => document.querySelectorAll("[data-flight-tag]").length > 0, { what: "the bots' orders on the book" });
    const seen = await desk.page.evaluate(() => ({
      market: document.querySelector("[data-orders-in-flight] [role=radio][aria-checked=true]")?.innerText,
      tags: [...document.querySelectorAll("[data-flight-tag]")].map((el) => el.innerText),
      tape: document.querySelector("[data-flight-tape]").innerText,
    }));
    assert.equal(seen.market, "ETH");
    assert.ok(seen.tags.some((t) => /ema-cross/.test(t)), JSON.stringify(seen));
    assert.match(seen.tape, /grid-eth .*@ \d/);
    await desk.probe(`orders in flight at ${size.join("x")}`, "[data-bots-page]");
  }
});

test("Orders in flight takes the height its panel has, with the ladder in its middle (owner 22.12: on a tall window it ended at 60 %), and never scrolls: the book has the levels that fit (owner 23.12)", { skip }, async () => {
  for (const size of [[1366, 768], [1440, 1350], [2560, 1440]]) {
    await openBots("&bots=1", size);
    await click("[data-bots-view='flight']");
    await desk.page.waitFor(() => document.querySelectorAll("[data-flight-tag]").length > 0, { what: "the bots' orders on the book" });
    await desk.frame();
    const g = await desk.page.evaluate(() => {
      const box = (el) => el.getBoundingClientRect();
      // v1.3.1: the view stands in the log's panel under the list. Until 23.12 its stage was at least 520 px (a ladder of 13 rows) and a panel
      // too low for it scrolled inside itself, with the mid and the tape off screen; now the ladder has the rows the stage has room for
      const room = document.querySelector("[data-bots-flight]");
      const view = box(document.querySelector("[data-orders-in-flight]"));
      const stage = box(document.querySelector("[data-flight-stage]"));
      // the book's own box: the ladder inside it slides by a row for 280 ms each time the price steps, so its box of a moment says nothing
      const ladder = box(document.querySelector("[data-flight-book]"));
      return { roomBottom: box(room).bottom, paneBottom: box(document.querySelector("[data-bots-pane='log']")).bottom, viewBottom: view.bottom, stageH: stage.height, stageMid: stage.top + stage.height / 2, ladderMid: ladder.top + ladder.height / 2, ladderH: ladder.height, scroll: room.scrollHeight - room.clientHeight };
    });
    const at = size.join("x");
    assert.ok(g.scroll <= 0, `${at}: the view does not scroll in its panel: ${JSON.stringify(g)}`);
    assert.ok(g.stageH >= 142 && g.ladderH <= g.stageH, `${at}: the ladder is whole in its stage: ${JSON.stringify(g)}`);
    // what is left under the view is the panel's own padding (12 px) and its line, not an empty part of the panel
    assert.ok(g.paneBottom - g.viewBottom <= 14, `${at}: the view reaches the bottom of its panel: ${JSON.stringify(g)}`);
    assert.ok(Math.abs(g.stageMid - g.ladderMid) <= 24, `${at}: the ladder sits in the stage's middle: ${JSON.stringify(g)}`);
  }
  // on the whole screen the panel has the window's height: the view takes it
  await openBots("&bots=1", [1440, 1350]);
  await click("[data-bots-view='flight']");
  await desk.page.waitFor(() => document.querySelectorAll("[data-flight-tag]").length > 0, { what: "the bots' orders on the book" });
  await desk.page.click(() => document.querySelector("[data-bots-pane='log'] [aria-label^='Maximise']"));
  await desk.page.waitFor(() => document.querySelector("[data-bots-panes]").dataset.botsFull === "log", { what: "the log on the whole screen" });
  await desk.frame();
  const full = await desk.page.evaluate(() => ({ stageH: document.querySelector("[data-flight-stage]").getBoundingClientRect().height, gap: document.querySelector("[data-bots-pane='log']").getBoundingClientRect().bottom - document.querySelector("[data-orders-in-flight]").getBoundingClientRect().bottom }));
  assert.ok(full.stageH >= 900 && full.gap <= 14, `the whole screen: ${JSON.stringify(full)}`);
});

test("with no bot, the screen is Connect a bot itself: what it is on the left, the choice on the right, one lime button, a head with the panel's name alone", { skip }, async () => {
  for (const size of SIZES) {
    await openBots("", size);
    const text = await desk.page.evaluate(() => document.querySelector("[data-bots-empty]").innerText);
    assert.match(
      text,
      /Connect a bot[\s\S]*Your bot stays as it is\. Its orders go through KERF first\.[\s\S]*How was your bot made\?[\s\S]*takes about a minute[\s\S]*An AI wrote it for me[\s\S]*Copy the text[\s\S]*I wrote it myself[\s\S]*Get the address[\s\S]*It is Freqtrade[\s\S]*Get the file[\s\S]*I have no bot yet[\s\S]*Show me[\s\S]*Is the bot on a server or another computer\?[\s\S]*Set it up there[\s\S]*What does KERF earn on\?[\s\S]*See the fees[\s\S]*Quickstart[\s\S]*Your bot[\s\S]*sends its orders as before[\s\S]*KERF[\s\S]*signs them, checks your limits, shows each one[\s\S]*Hyperliquid[\s\S]*gets the order[\s\S]*\$0 from KERF on your bot's own orders[\s\S]*You pay only Hyperliquid's usual fee\.[\s\S]*The bot can't pass your limits[\s\S]*Simulated money first/,
    );
    // each row is whole: its words and its button fit it, and nothing runs past its box; a row is 78 px, its button 36 by 158
    const rows = await desk.page.evaluate(() =>
      [...document.querySelectorAll("[data-bots-empty] [data-connect-way]")].map((row) => ({
        way: row.dataset.connectWay,
        cut: [row, ...row.querySelectorAll("*")].filter((e) => e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== "inline").length,
        row: Math.round(row.getBoundingClientRect().height),
        button: Math.round(row.querySelector("button").getBoundingClientRect().height),
        wide: Math.round(row.querySelector("button").getBoundingClientRect().width),
      })),
    );
    // (a row after the first has the 1 px line over it)
    assert.deepEqual(rows, ["ai", "code", "freqtrade", "sample"].map((way, i) => ({ way, cut: 0, row: i === 0 ? 78 : 79, button: 36, wide: 158 })), size.join("x"));
    const box = (selector) => desk.page.evaluate((s) => { const b = document.querySelector(s).getBoundingClientRect(); return { left: Math.round(b.left), top: Math.round(b.top), right: Math.round(b.right), bottom: Math.round(b.bottom) }; }, selector);
    const tops = (selector) => desk.page.evaluate((s) => [...new Set([...document.querySelectorAll(s)].map((e) => Math.round(e.getBoundingClientRect().top)))].length, selector);
    // from 1100 px on: the explanation on the left, the way of an order top to bottom, and the choice beside it, all of it in sight
    const [why, ask, page] = [await box("[data-connect-why-side]"), await box("[data-bots-empty] [data-connect-ask]"), await box("[data-bots-pane=list]")];
    assert.ok(why.right <= ask.left, `${size.join("x")}: the explanation left of the choice: ${JSON.stringify({ why, ask })}`);
    assert.equal(await tops("[data-bots-empty] [data-connect-flow-part]"), 3, `${size.join("x")}: the way of an order top to bottom`);
    assert.equal(await tops("[data-bots-empty] [data-connect-why-part]"), 3, `${size.join("x")}: the three, one under another`);
    assert.ok(why.bottom <= page.bottom && ask.bottom <= page.bottom, `${size.join("x")}: all of it in sight: ${JSON.stringify({ why, ask, page })}`);
    // with no bot there is nothing to filter, pause or stop: the head is the panel's name, and the one lime button of the page is the first row's
    const head = await desk.page.evaluate(() => ({
      bar: document.querySelector("[data-bots-toolbar], [data-bots-filter], [data-bots-panels], [data-bots-actions]") !== null,
      lime: [...document.querySelectorAll("[data-bots-page] button")].filter((b) => b.classList.contains("btn-lime")).map((b) => b.innerText.trim()),
      name: document.querySelector("[data-bots-pane=list] [data-panel-head-title]")?.innerText.trim(),
    }));
    assert.deepEqual(head, { bar: false, lime: ["Copy the text"], name: "Bots" }, size.join("x"));
    await desk.probe(`the empty screen at ${size.join("x")}`, "[data-bots-page]");
  }
  // narrower than 1100 px: the choice first, the explanation under it, the way of an order in a row
  await openBots("", [1024, 768]);
  const narrow = await desk.page.evaluate(() => {
    const top = (s) => Math.round(document.querySelector(s).getBoundingClientRect().top);
    return {
      choiceFirst: top("[data-bots-empty] [data-connect-ask]") < top("[data-connect-why-side]"),
      flowRows: new Set([...document.querySelectorAll("[data-bots-empty] [data-connect-flow-part]")].map((e) => Math.round(e.getBoundingClientRect().top))).size,
      buttons: [...document.querySelectorAll("[data-bots-empty] [data-connect-way] button")].map((b) => Math.round(b.getBoundingClientRect().height)),
    };
  });
  assert.deepEqual(narrow, { choiceFirst: true, flowRows: 1, buttons: [36, 36, 36, 36] });
  await desk.probe("the empty screen at 1024x768", "[data-bots-page]");
  // and once a bot is there, the head has its bar again
  await openBots("&bots=1", [1440, 900]);
  assert.ok(await desk.exists("[data-bots-toolbar] [data-bots-filter]"), "the filters are back with the first bot");
  assert.ok(await desk.exists('[data-bots-toolbar] [data-connect-bot="true"]'), "and Connect a bot");
});

test("the bot has come: the steps over it are done and calm, and Watch it is the one lime button of the dialog", { skip }, async () => {
  await openBots("&bots=empty", [1440, 900]);
  await click('[data-bots-empty] [data-connect-press="ai"]');
  await desk.page.waitFor(() => document.querySelector('[data-connect-screen="ai"] [data-connect-state="waiting"]') !== null, { what: "Waiting for your bot" });
  const steps = () =>
    desk.page.evaluate(() => ({
      copied: document.querySelector('[data-connect-screen="ai"]').dataset.connectCopied,
      done: [...document.querySelectorAll('[data-connect-screen="ai"] [data-connect-step]')].map((step) => `${step.dataset.connectStep} ${step.dataset.connectStepDone}`),
      lime: [...document.querySelectorAll("[role=dialog] button")].filter((b) => b.classList.contains("btn-lime")).map((b) => b.innerText.trim()),
    }));
  // while it waits: the one lime button is the copy that did not happen by itself (a headless page's clipboard may refuse), or none
  const waiting = await steps();
  assert.deepEqual(waiting.lime, waiting.copied === "yes" ? [] : ["Copy the text"]);
  assert.deepEqual(waiting.done, waiting.copied === "yes" ? ["1 yes", "2 no", "3 no"] : ["1 no", "2 no", "3 no"]);
  // the bot comes: whatever the clipboard said, the text reached the bot, so both steps over it are done and their buttons are plain
  await desk.run(240);
  await desk.page.waitFor(() => document.querySelector('[data-connect-screen="ai"] [data-connect-state="connected"]') !== null, { what: "Your bot is connected" });
  const here = await steps();
  assert.deepEqual(here.done, ["1 yes", "2 yes", "3 yes"]);
  assert.deepEqual(here.lime, ["Watch it"]);
  assert.match(await desk.text('[data-connect-screen="ai"] [data-connect-step="1"]'), /The text is copied[\s\S]*Show the text/);
  // and its card does not say "no client seen yet" under a bot that is on line
  await click("[data-connect-watch]");
  await desk.page.waitFor(() => document.querySelector("[role=dialog]") === null && document.querySelector("[data-bot-client]") !== null, { what: "the bot's card" });
  assert.doesNotMatch(await desk.text("[data-bot-now]"), /no client seen yet/);
  await desk.probe("the card of a bot that has come", "[data-bots-page]");
});

test("855 px: the list does not slide sideways (the first-timer's audit, 29): its Refused column is away, the name, the lane, the position, the day and Stop stay", { skip }, async () => {
  await openBots("&bots=1", [855, 893]);
  const fit = await desk.page.evaluate(() => {
    const list = document.querySelector("[data-bots-list]");
    const box = list.getBoundingClientRect();
    return {
      scroll: list.scrollWidth,
      client: list.clientWidth,
      narrow: list.hasAttribute("data-bots-narrow"),
      heads: [...document.querySelectorAll("[data-bots-columns] > *")].map((c) => c.innerText.replace(/\s+/g, " ").trim()).filter(Boolean),
      // every row's Stop is inside the list
      stops: [...list.querySelectorAll("[data-bot-row] button")].every((b) => b.getBoundingClientRect().right <= box.right + 0.5 && b.getBoundingClientRect().width > 0),
      rows: list.querySelectorAll("[data-bot-row]").length,
      motion: document.querySelector("[data-motion-switch] button").getBoundingClientRect().width,
      refusedFilter: [...document.querySelectorAll("[data-bots-toolbar] button")].some((b) => /^Refused/.test(b.innerText.trim())),
    };
  });
  assert.ok(fit.scroll <= fit.client, `the list fits: ${JSON.stringify(fit)}`);
  assert.equal(fit.narrow, true, JSON.stringify(fit));
  assert.deepEqual(fit.heads, ["Bot", "Motion", "Position", "Today"], JSON.stringify(fit));
  assert.ok(fit.stops && fit.rows === 5 && fit.motion >= 24, JSON.stringify(fit));
  // what the column said is still one press away: the head's filter counts the refused
  assert.equal(fit.refusedFilter, true, JSON.stringify(fit));
  // (no probe of the whole page here: at 855 px the top bar of this branch's base is wider than the window, its gear and its menu end at
  // 929 px. That is the header's, and is said in the report; what is asked of Bots is asserted above)
  // the log under it does not slide sideways either (a long line of it wraps, as it did)
  const log = await desk.page.evaluate(() => {
    const box = document.querySelector("[data-bots-activity]");
    return { scroll: box.scrollWidth, client: box.clientWidth };
  });
  assert.ok(log.scroll <= log.client, `the log fits: ${JSON.stringify(log)}`);
});

test("a bot or an AI assistant: one line tells them apart, and its button goes to the assistant (the first-timer's audit, 17)", { skip }, async () => {
  await openBots("&bots=empty", [1440, 900]);
  assert.match(await desk.text("[data-bots-empty] [data-connect-assistant]"), /A bot is a program that trades by itself\. An AI assistant proposes, you confirm\.\s*AI assistant/);
  await click("[data-bots-empty] [data-connect-to-assistant]");
  await desk.page.waitFor(() => document.querySelector("[data-desk-automation]") !== null, { what: "Automation" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-desk-automation]").dataset.deskAutomation), "agent");
  assert.equal(await desk.exists("[data-bots-page]"), false);
});

// The owner's lead chat, 23.12 (M-13): at text size 15 the time of a journal line of the card stood over what happened ("15:19:51" on
// "ETH buy order sent"), and in a narrow Activity and Refused the time broke in two lines. The columns were widths in pixels alone.
test("text size 15: the time of a line of the card's journal, of Activity and of Refused is one line and clear of what stands beside it", { skip }, async () => {
  for (const size of [[855, 893], [1366, 768]]) {
    await openBots("&bots=1", size);
    await desk.page.evaluate(() => document.documentElement.style.setProperty("--k-fs-step", "3px"));
    await click("[data-bot-row='2']");
    await desk.frame();
    const read = () =>
      desk.page.evaluate(() => {
        const lines = (time, beside) =>
          [...document.querySelectorAll(time)].map((el) => {
            const box = el.getBoundingClientRect();
            const next = beside(el).getBoundingClientRect();
            // the lines the words themselves take: the box of the time is as tall as its row (a line beside it that breaks in two
            // makes it 37 px), so its height says nothing of the time
            const words = document.createRange();
            words.selectNodeContents(el);
            const rows = new Set([...words.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
            return { text: el.innerText, right: Math.round(box.right * 10) / 10, next: Math.round(next.left * 10) / 10, rows };
          });
        return {
          journal: lines("[data-bot-journal] [data-journal-time]", (el) => el.nextElementSibling),
          activity: lines("[data-activity-row] [data-activity-time]", (el) => el.nextElementSibling),
        };
      });
    const check = (rows, what) => {
      assert.ok(rows.length > 0, `${what} has lines at ${size[0]} px`);
      for (const r of rows) {
        assert.match(r.text, /^\d\d:\d\d:\d\d$/, `${what}: ${JSON.stringify(r)}`);
        assert.ok(r.right <= r.next + 0.5, `${what} at ${size[0]} px: the time ends before what stands beside it: ${JSON.stringify(r)}`);
        assert.equal(r.rows, 1, `${what} at ${size[0]} px: the time is one line: ${JSON.stringify(r)}`);
      }
    };
    const all = await read();
    check(all.journal, "the card's journal");
    check(all.activity, "Activity");
    // Refused is the same log with the refusals alone
    const refused = await desk.page.evaluate(() => {
      const b = [...document.querySelectorAll("[data-bots-toolbar] button, [data-bots-activity] button")].find((x) => /^Refused/.test(x.innerText.trim()));
      b?.click();
      return Boolean(b);
    });
    if (refused) {
      await desk.frame();
      const only = await read();
      if (only.activity.length) check(only.activity, "Refused");
    }
    await desk.page.evaluate(() => document.documentElement.style.removeProperty("--k-fs-step"));
  }
});

test("1440x810 at text size 14: no line of a client's change is cut in Connect a bot, and no name on the looks", { skip }, async () => {
  await openBots("&bots=1", [1440, 810]);
  await desk.page.evaluate(() => document.documentElement.style.setProperty("--k-fs-step", "2px"));
  await click('[data-connect-bot="true"]');
  await desk.page.waitFor(() => document.querySelector('[data-connect-press="freqtrade"]') !== null, { what: "Connect a bot" });
  // the dialog moves by some 47 px in its first 40 ms, while its text comes in: the press waits until it stands still
  await desk.page.waitFor(() => {
    const at = document.querySelector('[data-connect-press="freqtrade"]')?.getBoundingClientRect();
    const key = at && `${Math.round(at.left)} ${Math.round(at.top)}`;
    window.__still = key && window.__still?.key === key ? { key, n: window.__still.n + 1 } : { key, n: 0 };
    return window.__still.n >= 5;
  }, { what: "Connect a bot stands still" });
  await click('[data-connect-press="freqtrade"]');
  await desk.page.waitFor(() => document.querySelector('[data-connect-screen="freqtrade"] [data-connect-step="3"]') !== null, { what: "Freqtrade's steps" });
  // the file is folded under its step: Show the file opens it
  await click('[data-connect-show="freqtrade"]');
  await desk.page.waitFor(() => document.querySelector('[data-connect-screen="freqtrade"] [data-connect-bot="snippet"]') !== null, { what: "Freqtrade's file" });
  const cut = (selector) => desk.page.evaluate((s) => [...document.querySelectorAll(s)].flatMap((e) => [e, ...e.querySelectorAll("*")]).filter((e) => e.clientWidth > 0 && !e.classList.contains("sr-only") && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== "inline").map((e) => e.textContent.trim().slice(0, 90)), selector);
  // Freqtrade's file and its command first, then each client of "My own code" (the same bot: one bot a dialog)
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[role=dialog] pre").length), 2, "the file and the command");
  assert.deepEqual(await cut("[role=dialog] pre"), [], "Freqtrade: whole lines");
  await click("[data-connect-back]");
  await desk.page.waitFor(() => document.querySelector('[data-connect-press="code"]') !== null, { what: "the question again" });
  await click('[data-connect-press="code"]');
  await desk.page.waitFor(() => document.querySelector('[data-connect-screen="code"] [data-connect-bot="snippet"]') !== null, { what: "My own code" });
  for (const tab of ["CCXT", "Python SDK", "TypeScript", "Other"]) {
    await desk.page.click((name) => [...document.querySelectorAll("[role=dialog] [role=tab]")].find((b) => b.textContent.trim() === name), tab);
    await desk.frame();
    assert.ok((await desk.page.evaluate(() => document.querySelectorAll("[role=dialog] pre").length)) > 0, `${tab}: its change`);
    assert.deepEqual(await cut("[role=dialog] pre"), [], `${tab}: whole lines`);
  }
  await desk.page.click(() => [...document.querySelectorAll("[role=dialog] button")].find((b) => b.textContent.trim() === "Done"));
  await click('[aria-label="Setup"]');
  await desk.page.waitFor(() => document.querySelector("[data-setup-tab-button='workspace']") !== null, { what: "Setup" });
  await click("[data-setup-tab-button='workspace']");
  await desk.page.waitFor(() => document.querySelector('[data-look="catppuccin-mocha"]') !== null, { what: "the looks" });
  await click('[data-look="catppuccin-mocha"]');
  await desk.page.waitFor(() => document.querySelector('[data-look="catppuccin-mocha"]').hasAttribute("data-look-active"), { what: "the look chosen" });
  // the narrow window of the film: three looks in a row
  await desk.page.evaluate(() => document.querySelector("[data-setup-panel]").style.setProperty("width", "760px", "important"));
  await desk.frame();
  assert.deepEqual(await cut("[data-look]"), [], "every look's whole name, the chosen one's beside its tick");
  await desk.page.evaluate(() => document.documentElement.style.removeProperty("--k-fs-step"));
});

test("the flow moves only with what happened; Motion off stills it; DEMO said", { skip }, async () => {
  const flow = () => desk.page.evaluate(() => ({ drawn: Number(document.querySelector("[data-bots-flow] canvas")?.dataset.drawn ?? -1), mode: document.querySelector("[data-bots-flow]")?.dataset.botsFlow }));
  for (const [query, events] of [["&bots=1&flow=0", false], ["&bots=1&flow=5", true]]) {
    await desk.open({ width: 1366, height: 768, desk: "modes", labs: false, query, frozen: false });
    await desk.key("F8", { windowsVirtualKeyCode: 119 });
    await desk.page.waitFor(() => document.querySelector("[data-bots-live]") !== null, { what: "the flow" });
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-bots-demo]")?.innerText), "Demo data");
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const seen = await flow();
    assert.equal(seen.mode, "motion");
    if (events) assert.ok(seen.drawn > 0, `pulses for what happened: ${JSON.stringify(seen)}`);
    else assert.equal(seen.drawn, 0, "no event, no pulse");
  }
  // the canvas's words are text too, one line a lane (a screen reader cannot read a canvas): the lane says what it shows now
  const lanes = await desk.page.evaluate(() => [...document.querySelectorAll("[data-flow-said] [data-lane-said]")].map((e) => e.textContent));
  assert.equal(lanes.length, await desk.page.evaluate(() => document.querySelectorAll("[data-bot-row]").length), "a line a lane");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-lane-said]")].some((e) => /order|filled|cancel|stopped/.test(e.textContent ?? "")), { what: "a lane's words as text" });
  await desk.page.click(() => document.querySelector("[data-motion-switch]"));
  assert.equal((await flow()).mode, "still");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-bots-page]").dataset.motion), "off");
  await desk.page.click(() => document.querySelector("[data-motion-switch]"));
  await desk.probe("the flow at 1366x768", "[data-bots-page]");
});
