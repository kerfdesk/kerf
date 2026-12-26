// v1.2.3: the Agent Scorecard in the desk page, in headless Chrome on the simulated core, at 1366x768 and 1920x1080: the Agents mode of the
// Execution Scorecard (opened from Desk Health, and from the PROPOSALS tab), its rows and full cards, the range and the mode (PAPER and LIVE
// are never added together), the empty state, the sandbox's own proposals joining it, and the honest lines. The logic is in
// v123-agent-scorecard.test.mjs. Screenshots (also at 1600x900) go to KERF_SHOTS (kerf-shots in the temporary folder without it).
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { cardSections, headline, readScorecard, SHADOW_LINE } from "../src/agentScorecard.ts";
import { simScorecard } from "../src/demo/agentScorecard.ts";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-agents");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : path.join(tmpdir(), "kerf-shots");
const shot = async (name) => {
  mkdirSync(SHOTS, { recursive: true });
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

/** The desk as a real one (no sandbox lockdown), the proposal bus quiet. */
async function open(size) {
  const [width, height] = size;
  await desk.open({ width, height });
  await desk.asRealDesk();
  await desk.run(2);
}

const PANEL = '[aria-label="Execution scorecard"]';
const noErrors = () => assert.deepEqual(desk.page.errors, [], "no console error");

/** Desk Health, its Fee savings row (the Execution Scorecard) and the Agents mode of that. */
async function openAgents() {
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector('[data-health-row="fees"]') !== null, { what: "Desk Health" });
  await desk.page.click(() => document.querySelector('[data-health-row="fees"]'));
  await desk.page.waitFor((panel) => document.querySelector(panel) !== null, { args: [PANEL], what: "the Execution Scorecard" });
  await desk.page.click(() => document.querySelector("[data-scorecard-agents-tab]"));
  await waitAnswer();
}

/** The fold at the foot of the card ("How this is counted") opened: its lines are then drawn and read. */
const openNotes = async () => {
  if (!(await desk.page.evaluate(() => document.querySelector("[data-agents-notes]").open))) await desk.page.click(() => document.querySelector("[data-agents-notes] summary"));
  await desk.page.waitFor(() => document.querySelector("[data-agents-notes]").open, { what: "the notes open" });
};

/** The card of the choice made now has been read and drawn: rows, or the empty state. */
const waitAnswer = async () => {
  await desk.page.waitFor(() => document.querySelector("[data-agents-tab] [data-agent-row], [data-agents-tab] [data-empty-state]") !== null && document.querySelector("[data-agents-modeline]") !== null, { what: "the agents' card" });
  await desk.settled();
};

const choose = async (kind, value) => {
  await desk.page.click((k, v) => document.querySelector(`[data-agents-${k}-button="${v}"]`), kind, value);
  await desk.page.waitFor((k, v) => document.querySelector(`[data-agents-tab][data-agents-${k}="${v}"]`) !== null, { args: [kind, value], what: `the ${kind} ${value}` });
  // the answer of this choice, not the one before it (the old rows stay, dimmed, until the new ones are in)
  await desk.page.waitFor(() => !document.querySelector("[data-agents-tab]").parentElement.querySelector(".opacity-50") && document.querySelector("[data-agents-modeline]") !== null, { what: "the new answer" });
  await desk.settled();
};

/** What the rows of the table say, as the page prints them. */
const tableRows = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-agent-row]")].map((row) => {
      const field = (name) => row.querySelector(`[data-agent-field="${name}"]`)?.textContent.trim() ?? null;
      return { label: row.dataset.agentRow, proposed: field("Proposed"), confirmed: field("Confirmed"), pnl: field("P&L after fees"), open: field("Open"), volume: field("Volume") };
    }),
  );

/** The same rows, as the sandbox's core adds them up and the page's own words write them. */
async function expected(range, mode, own = []) {
  const now = (await desk.state()).now;
  const card = readScorecard(JSON.parse(JSON.stringify(simScorecard({ now: () => now, mode: () => "paper" }, own, range, mode))));
  return card.rows.map((row) => {
    const h = headline(row);
    return { label: row.label, proposed: String(h.proposed), confirmed: h.confirmed, pnl: h.pnl.text, open: h.open?.text ?? null, volume: h.volume.text };
  });
}

const requestsTo = () => desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path.startsWith("/api/proposals/scorecard")).map((r) => r.path));
const inWindow = (size) =>
  desk.page.evaluate((panel) => {
    const r = document.querySelector(panel).getBoundingClientRect();
    return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), width: innerWidth, height: innerHeight };
  }, PANEL);

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: the Agents mode lists one row per agent with the headline numbers, the P&L after fees apart from what is open, and the honest line`, { skip }, async () => {
    await open(size);
    await openAgents();
    // PAPER is this desk's mode and 7 days the range it opens on: the busiest agent first
    assert.equal(await desk.text("[data-agents-tab]").then((t) => t.length > 0), true);
    const mode = await desk.page.evaluate(() => document.querySelector("[data-agents-tab]").dataset.agentsMode);
    assert.equal(mode, "paper");
    assert.equal(await desk.text("[data-agents-modeline]"), "Paper on a made-up market: this desk's mode");
    const rows = await tableRows();
    const want = await expected("7d", "paper");
    assert.deepEqual(
      rows.map((r) => r.label),
      ["mcp:night-desk", "mcp:research-bot", "mcp:momentum"],
    );
    assert.deepEqual(rows, want, `${at}: the rows say what the core's numbers say`);
    const cursor = rows[0];
    assert.equal(cursor.proposed, "8");
    assert.equal(cursor.confirmed, "4", "confirmed by hand");
    assert.equal(rows[1].confirmed, "0 + 2 auto", "two of research-bot's ran by the PAPER auto-confirm");
    assert.match(cursor.pnl, /^[+-]\$\d/, "a P&L with its sign");
    assert.match(cursor.open, /^open [+-]\$\d/, "what is open is labelled and apart");
    assert.notEqual(cursor.open, cursor.pnl);
    // an agent that executed nothing made, lost and traded nothing: zeros in the faint ink (1.3.0: no dash), the reason in the tooltip
    const blank = rows[2];
    assert.deepEqual([blank.pnl, blank.volume, blank.open], ["$0.00", "$0.00", null]);
    const why = await desk.page.evaluate(() => document.querySelector('[data-agent-row="mcp:momentum"] [data-agent-field="P&L after fees"]').title);
    assert.match(why, /filled/);
    // the colours are the palette's: gains in the buy colour, losses in the sell colour
    const tone = await desk.page.evaluate(() => {
      const el = document.querySelector('[data-agent-row="mcp:night-desk"] [data-agent-field="P&L after fees"]');
      return /text-(bid|ask|fg-dim)/.exec(el.className)?.[1];
    });
    assert.ok(["bid", "ask", "fg-dim"].includes(tone), tone);
    // the lines at the foot say what the numbers are not: they stand behind "How this is counted" (v1.2.3, DR-16), opened here
    await openNotes();
    assert.equal(await desk.text("[data-agents-honesty]"), SHADOW_LINE);
    assert.match(await desk.text("[data-agents-store]"), /^The desk keeps the last 300 decided proposals \(\d+ now\)\.$/);
    // it works at this window: the panel is inside it, nothing is clipped or overlapped
    const box = await inWindow(size);
    assert.ok(box.left >= 0 && box.right <= box.width && box.top >= 0 && box.bottom <= box.height, `${at}: the panel is inside the window ${JSON.stringify(box)}`);
    await desk.probe(`${at}: the agents' table holds`, PANEL);
    // reading it placed nothing
    assert.deepEqual((await desk.state()).chases, []);
    noErrors();
  });

  test(`${at}: a row opens to the full card: decisions, what executed, what was not, every missing number a dash with its reason`, { skip }, async () => {
    await open(size);
    await openAgents();
    await desk.page.click(() => document.querySelector('[data-agent-row="mcp:night-desk"]'));
    await desk.page.waitFor(() => document.querySelector('[data-agent-card="mcp:night-desk"]') !== null, { what: "the card" });
    await desk.settled();
    const now = (await desk.state()).now;
    const row = readScorecard(JSON.parse(JSON.stringify(simScorecard({ now: () => now, mode: () => "paper" }, [], "7d", "paper")))).rows.find((r) => r.label === "mcp:night-desk");
    // every figure of the card is the page's own text for the core's number, with its tooltip
    const shown = await desk.page.evaluate(() =>
      [...document.querySelectorAll('[data-agent-card="mcp:night-desk"] [data-agent-field]')].map((el) => ({ field: el.dataset.agentField, text: el.textContent.trim(), missing: el.dataset.missing === "1", title: el.title })),
    );
    for (const section of cardSections(row)) {
      for (const line of section.lines) {
        const found = shown.find((s) => s.field === line.label);
        assert.ok(found, `${line.label} is on the card`);
        assert.equal(found.text, line.cell.text, `${at}: ${line.label}`);
        assert.equal(found.missing, line.cell.missing, `${at}: ${line.label} is missing or not as the core says`);
        assert.ok(found.title.length > 8, `${at}: ${line.label} says what it is or why it is missing`);
      }
    }
    const field = (name) => shown.find((s) => s.field === name);
    assert.equal(field("Proposed").text, "8");
    assert.equal(field("Refused by a limit").text, "1");
    // the shadow of the rejected ones, and one horizon that had no price for the cancelled one
    assert.match(field("Rejected, +30 s").text, /^[+-]\$\d/);
    assert.match(field("Rejected, +30 s").title, /ignores fees and slippage/);
    assert.equal(await desk.text("[data-agent-shadow-coverage]"), "Rejected: 30 s 2 of 2 measured; 5 min 2 of 2 measured.");
    // a card of one agent at a time: opening another closes it
    await desk.page.click(() => document.querySelector('[data-agent-row="mcp:research-bot"]'));
    await desk.page.waitFor(() => document.querySelector('[data-agent-card="mcp:research-bot"]') !== null && document.querySelector('[data-agent-card="mcp:night-desk"]') === null, { what: "the other card" });
    assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[data-agent-card]").length), 1);
    // a press on the open row closes it
    await desk.page.click(() => document.querySelector('[data-agent-row="mcp:research-bot"]'));
    await desk.page.waitFor(() => document.querySelector("[data-agent-card]") === null, { what: "the card closed" });
    const box = await inWindow(size);
    assert.ok(box.right <= box.width && box.bottom <= box.height, `${at}: the panel stays inside the window ${JSON.stringify(box)}`);
    await desk.page.click(() => document.querySelector('[data-agent-row="mcp:night-desk"]'));
    await desk.settled();
    await desk.probe(`${at}: the open card holds`, PANEL);
    await shot(`agents-expanded-${at}`);
    noErrors();
  });

  test(`${at}: the range and the mode are asked of the core, remembered, and PAPER and LIVE are never on one card`, { skip }, async () => {
    await open(size);
    await openAgents();
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.splice(0));
    // another range: the core is asked for it, the rows are the narrower range's, the choice is kept
    await choose("range", "24h");
    assert.deepEqual(await tableRows(), await expected("24h", "paper"));
    assert.ok((await requestsTo()).includes("/api/proposals/scorecard?range=24h&mode=paper"), `asked: ${await requestsTo()}`);
    assert.equal(await desk.stored("kerf.agentsRange"), "24h");
    await choose("range", "session");
    const session = await tableRows();
    assert.deepEqual(session, await expected("session", "paper"));
    assert.ok(session.length >= 1 && session.length < 3, "a session has fewer agents than a week");
    // LIVE: its own proposals, its own agent, and it says it cannot price what is open
    await choose("range", "all");
    await choose("mode", "live");
    assert.equal(await desk.text("[data-agents-modeline]"), "Live on a made-up market: not this desk's mode, so open positions cannot be priced");
    const live = await tableRows();
    assert.deepEqual(live, await expected("all", "live"));
    assert.deepEqual(live.map((r) => r.label), ["mcp:night-desk"], "no PAPER agent on the LIVE card");
    assert.equal(live[0].open, "open unpriced", "the open part has no price in a mode the desk is not running");
    const why = await desk.page.evaluate(() => document.querySelector('[data-agent-row="mcp:night-desk"] [data-agent-field="Open"]').title);
    assert.match(why, /not running in live/);
    assert.ok((await requestsTo()).includes("/api/proposals/scorecard?range=all&mode=live"));
    // and back: the PAPER numbers are the ones they were
    await choose("mode", "paper");
    assert.deepEqual(await tableRows(), await expected("all", "paper"));
    // the range is remembered by the page: the panel opened again starts on it
    await desk.key("Escape");
    await desk.page.waitFor((panel) => document.querySelector(panel) === null, { args: [PANEL], what: "the panel closed" });
    await openAgents();
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-agents-tab]").dataset.agentsRange), "all");
    await desk.probe(`${at}: the choices hold`, PANEL);
    noErrors();
  });

  test(`${at}: with no agent in the range the card says how an agent earns a row, and its own proposals join the card`, { skip }, async () => {
    await open(size);
    await openAgents();
    // LIVE in this session has no agent
    await choose("mode", "live");
    await choose("range", "session");
    assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[data-agent-row]").length), 0);
    assert.equal(await desk.text('[data-empty-state="agents-empty"] .empty-title'), "No agent has a row yet");
    const hint = await desk.text('[data-empty-state="agents-empty"] .empty-hint');
    assert.match(hint, /proposes an order/);
    assert.match(hint, /Auto-confirm/);
    assert.match(hint, /confirm here/);
    await openNotes();
    assert.equal(await desk.text("[data-agents-honesty]"), SHADOW_LINE, "the honest line stands under the empty state too");
    await shot(`agents-empty-${at}`);
    // the fake agent proposes in the sandbox and the person rejects it: it has a row, with a rejection and no P&L
    await choose("mode", "paper");
    const sent = await desk.page.evaluate(() => window.__KERF_SANDBOX__.propose({ coin: "BTC", side: "buy", size_usd: 20, reason: "scorecard test", client: "sandbox-agent" }));
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector('[data-agent-row="mcp:sandbox-agent"]') !== null, { what: "the sandbox agent's row (one pending proposal)" });
    assert.equal((await tableRows()).find((r) => r.label === "mcp:sandbox-agent").proposed, "1");
    await desk.post(`/api/proposals/${sent.id}/reject`);
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector('[data-agent-row="mcp:sandbox-agent"] [data-agent-field="Proposed"]')?.textContent.trim() === "1", { what: "the row after the rejection" });
    const own = (await tableRows()).find((r) => r.label === "mcp:sandbox-agent");
    assert.deepEqual([own.pnl, own.volume], ["$0.00", "$0.00"], "nothing executed: zeros, no dash");
    // its own row opens to a card with the rejection counted and the shadow not measured in the sandbox
    await desk.page.click(() => document.querySelector('[data-agent-row="mcp:sandbox-agent"]'));
    await desk.page.waitFor(() => document.querySelector('[data-agent-card="mcp:sandbox-agent"]') !== null, { what: "its card" });
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-agent-card="mcp:sandbox-agent"] [data-agent-field="Rejected"]').textContent.trim()), "1");
    const shadow = await desk.page.evaluate(() => {
      const el = document.querySelector('[data-agent-card="mcp:sandbox-agent"] [data-agent-field="Rejected, +30 s"]');
      return { text: el.textContent.trim(), missing: el.dataset.missing };
    });
    assert.deepEqual(shadow, { text: "—", missing: "1" });
    await desk.probe(`${at}: the card of a new agent holds`, PANEL);
    noErrors();
  });

  test(`${at}: the PROPOSALS tab links to the Agents mode, and Desk Health still opens the Execution Scorecard first`, { skip }, async () => {
    await open(size);
    // Desk Health -> Fee savings opens the Scorecard mode as it always did
    await desk.page.click(() => document.querySelector("[data-desk-health]"));
    await desk.page.waitFor(() => document.querySelector('[data-health-row="fees"]') !== null, { what: "Desk Health" });
    await desk.page.click(() => document.querySelector('[data-health-row="fees"]'));
    await desk.page.waitFor((panel) => document.querySelector(panel) !== null && document.querySelector("[data-scorecard-fee-savings]") !== null, { args: [PANEL], what: "the Execution Scorecard" });
    assert.equal(await desk.exists("[data-agents-tab]"), false);
    await desk.key("Escape");
    await desk.page.waitFor((panel) => document.querySelector(panel) === null, { args: [PANEL], what: "the panel closed" });
    // a proposal waits: the tab shows its summary and a link
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.propose({ coin: "ETH", side: "buy", size_usd: 30, reason: "link", client: "night-desk" }));
    await desk.run(2);
    await desk.bottomTab("^Proposals");
    await desk.page.waitFor(() => document.querySelector("[data-proposals-scorecard]") !== null, { what: "the link" });
    await desk.page.click(() => document.querySelector("[data-proposals-scorecard]"));
    await desk.page.waitFor(() => document.querySelector("[data-agents-tab]") !== null, { what: "the Agents mode" });
    await waitAnswer();
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-scorecard-agents-tab]").getAttribute("aria-pressed")), "true");
    // the waiting proposal is on the card as pending, and counted as proposed
    const cursor = (await tableRows()).find((r) => r.label === "mcp:night-desk");
    assert.equal(cursor.proposed, "9");
    noErrors();
  });
}

test("1600x900: the populated Agents mode and an opened card, for the screenshots", { skip }, async () => {
  await open([1600, 900]);
  await openAgents();
  await shot("agents-populated-1600x900");
  await desk.page.click(() => document.querySelector('[data-agent-row="mcp:night-desk"]'));
  await desk.page.waitFor(() => document.querySelector('[data-agent-card="mcp:night-desk"]') !== null, { what: "the card" });
  await shot("agents-expanded-1600x900");
  await choose("mode", "live");
  await shot("agents-live-1600x900");
  await desk.probe("1600x900: the populated card holds", PANEL);
  noErrors();
});
