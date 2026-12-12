// Share mode and the names agents gave themselves on a THEME or a LAYOUT proposal (v1.2.3), in headless Chrome on the simulated core. The rules of the terms are
// tests/v123-share-agents.test.mjs (`agentTermsOf`, which reads the looks too); this is the page: with "Show agent names in share mode" off (the default) the agent's
// name is dots like an account's in every place a look proposal says it (the notice and the lines behind it, the PROPOSALS tab's cards and its history, the Execution
// Log's line, the bar of a preview, and the words and tooltips of each), with it on the name stays, cleaned, and an address inside a name is dots either way.
// At 1366x768. Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-look-share");
});

after(async () => {
  await desk?.stop();
});

const MASK = "•••";
const AGENT = "acme-agent";
const ME = "0x7a3f91c2d84e5b60a1f93c7d2e48b5a06c1d9e37";
/** a client that names itself with an address (the desk keeps 40 characters of a client, which cuts this one inside its address) */
const HOSTILE = `scout-${ME}`;
const SWITCH = '[data-share-popover] [role="switch"][aria-label="Show agent names in share mode"]';
const THEME = (name) => ({ name, colors: { canvas: "#0e1117", accent: "#88c0d0", bid: "#a5bf8e", ask: "#d48d92" }, shape: { gap_px: 4 } });
const LAYOUT = { v: 1, tab: "smart", charts: { layout: "2" } };

const proposeLook = (kind, args, client) => desk.page.evaluate((k, a, c) => window.__KERF_SANDBOX__.proposeLook(k, a, c), kind, args, client);

/** What a region of the page says: its words and the words of its tooltips and labels (a person reads both). */
const said = (selector) =>
  desk.page.evaluate((sel) => {
    const out = [];
    for (const root of document.querySelectorAll(sel)) {
      out.push(root.innerText.replace(/\s+/g, " ").trim());
      for (const el of [root, ...root.querySelectorAll("[title], [aria-label]")]) out.push(`${el.getAttribute("title") ?? ""} ${el.getAttribute("aria-label") ?? ""}`.trim());
    }
    return out.filter(Boolean).join(" | ");
  }, selector);

/** The notice's own cards and lines: the cards of the PROPOSALS tab are the same component and are read apart. */
const NOTICE = "[data-look-card]:not([data-looks-section] *), [data-look-line]";
const noticeSources = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-look-card]:not([data-looks-section] *) [data-look-source]")].map((el) => el.textContent.trim()));
const tabSources = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-looks-section] [data-look-source], [data-looks-section] [data-look-history] td:nth-child(2) bdi")].map((el) => el.textContent.trim()));
const logLines = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-log-row] [data-log-detail]")].map((el) => el.textContent.replace(/\s+/g, " ").trim()).filter((line) => /proposal/.test(line)));
const wholePage = async () => `${await desk.page.evaluate(() => document.body.innerText.replace(/\s+/g, " "))} ${await said("[title], [aria-label]")}`;

const openChip = async () => {
  await desk.page.click(() => document.querySelector("[data-share-chip]"));
  await desk.page.waitFor(() => document.querySelector("[data-share-popover]") !== null, { what: "the chip's settings" });
};
const flipAgents = async (want) => {
  await openChip();
  await desk.page.click(() => document.querySelector('[data-share-popover] [role="switch"][aria-label="Show agent names in share mode"]'));
  // the page is drawn again when the setting changes (the popover goes with it): the setting is what is waited for
  await desk.page.waitFor((on) => localStorage.getItem("kerf.share.agents") === (on ? "on" : "off"), { args: [want], what: `the setting ${want ? "on" : "off"}` });
  await desk.key("Escape");
  await desk.settled();
};

/** A desk in share mode with a theme and a layout of the same agent, and a theme of an agent whose name holds an address, all waiting. Returns the layout's id. */
async function open() {
  await desk.open({ width: 1366, height: 768, labs: false, query: "&share=1" });
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "the SHARE MODE chip" });
  await proposeLook("theme", { theme: THEME("Dusk"), reason: "a calmer look for the evening" }, AGENT);
  const layout = await proposeLook("layout", { layout: LAYOUT, name: "Beside" }, AGENT);
  await proposeLook("theme", { theme: THEME("Odd") }, HOSTILE);
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelector("[data-look-card]") !== null && document.querySelectorAll("[data-look-line]").length >= 2, { what: "the notice with its two lines" });
  await desk.settled();
  return layout.id ?? layout.proposal_id;
}

const noAddress = (text, where) => {
  assert.ok(!text.includes(ME) && !/7a3f91c2|0x7a3f/i.test(text), `${where}: no hex of the address is on the page`);
};

test("1366x768, the setting off: an agent's name on a theme or a layout proposal is dots in the notice, the PROPOSALS tab, the Execution Log and the preview bar", { skip, timeout: 240_000 }, async () => {
  const layoutId = await open();
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-share-chip]") !== null), true, "share mode is on");
  // the notice: the first card and the two lines behind it
  assert.deepEqual(await noticeSources(), [MASK], "the card says who proposed it in dots (the card's whole label is a term: the longest goes first)");
  const notice = await said(NOTICE);
  assert.ok(notice.includes(MASK), notice);
  assert.ok(!notice.includes(AGENT) && !notice.includes("scout"), `the notice names no agent: ${notice}`);
  // the preview bar of a theme: whose theme it is, in dots
  await desk.page.click(() => document.querySelector("[data-look-card] [data-look-preview]"));
  await desk.page.waitFor(() => document.querySelector("[data-look-preview-bar]") !== null, { what: "the preview bar" });
  assert.equal(await desk.text("[data-look-preview-bar] span"), `Previewing ${MASK}'s theme`);
  assert.ok(!(await said("[data-look-preview-bar]")).includes(AGENT), "the bar's tooltip names no agent either");
  await desk.page.click(() => document.querySelector("[data-look-bar-discard]"));
  // a decided layout: the history row of the tab
  await desk.post(`/api/proposals/${layoutId}/reject`, {});
  await desk.run(2);
  await desk.bottomTab("proposals");
  await desk.page.waitFor(() => document.querySelector("[data-look-history]") !== null && document.querySelector("[data-looks-section] [data-look-card]") !== null, { what: "the tab's cards and its history row" });
  const tab = await tabSources();
  assert.ok(tab.length >= 3, `the tab names the agents of its cards and its row: ${JSON.stringify(tab)}`);
  for (const name of tab) assert.equal(name, MASK, `the tab's source is dots: ${name}`);
  const section = await said("[data-looks-section]");
  assert.ok(!section.includes(AGENT) && !section.includes("scout"), `the tab names no agent: ${section}`);
  // the Execution Log's lines of the same proposals
  await desk.bottomTab("^Execution log");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-log-row] [data-log-detail]")].some((el) => /proposal/.test(el.textContent)), { what: "the log lines of the proposals" });
  const lines = await logLines();
  assert.ok(lines.length >= 3, `the log has a line for each proposal: ${JSON.stringify(lines)}`);
  for (const line of lines) {
    assert.match(line, new RegExp(`\\(by ${MASK}\\)`), `the log line names its agent in dots: ${line}`);
    assert.ok(!line.includes(AGENT) && !line.includes("scout"), line);
  }
  const everything = await wholePage();
  assert.ok(!everything.includes(AGENT) && !everything.includes("scout-"), "no agent's name is anywhere on the page, in its words or its tooltips");
  noAddress(everything, "off");
  assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), [], "no console error");
});

test("1366x768, the setting on: the name stays, cleaned, in the same places; an address inside a name is dots; off again hides them", { skip, timeout: 240_000 }, async () => {
  const layoutId = await open();
  await flipAgents(true);
  assert.equal(await desk.stored("kerf.share.agents"), "on");
  const sources = await noticeSources();
  assert.deepEqual(sources, [`mcp:${AGENT}`], "the card says who proposed it");
  const notice = await said(NOTICE);
  assert.ok(notice.includes(`mcp:${AGENT}`), notice);
  // the agent whose name holds an address: what is left of the name is shown, the address is dots
  const lineOfHostile = await desk.page.evaluate(() => [...document.querySelectorAll("[data-look-line]")].map((el) => el.textContent.replace(/\s+/g, " ").trim()).find((text) => text.includes("scout")) ?? "");
  assert.ok(lineOfHostile.includes("scout-0x•••"), `the address in a name is dots, the rest of the name stays: ${lineOfHostile}`);
  noAddress(notice, "on, the notice");
  await desk.page.click(() => document.querySelector("[data-look-card] [data-look-preview]"));
  await desk.page.waitFor(() => document.querySelector("[data-look-preview-bar]") !== null, { what: "the preview bar" });
  assert.equal(await desk.text("[data-look-preview-bar] span"), `Previewing mcp:${AGENT}'s theme`);
  await desk.page.click(() => document.querySelector("[data-look-bar-discard]"));
  await desk.post(`/api/proposals/${layoutId}/reject`, {});
  await desk.run(2);
  await desk.bottomTab("proposals");
  await desk.page.waitFor(() => document.querySelector("[data-look-history]") !== null && document.querySelector("[data-looks-section] [data-look-card]") !== null, { what: "the tab's cards and its history row" });
  const tab = await tabSources();
  assert.ok(tab.includes(`mcp:${AGENT}`), JSON.stringify(tab));
  const hostile = tab.find((name) => name.includes("scout"));
  assert.ok(hostile && hostile.includes("0x•••") && !/0x[0-9a-fA-F]{4}/.test(hostile), `the tab's address is dots: ${hostile}`);
  assert.equal(tab.filter((name) => name === `mcp:${AGENT}`).length >= 2, true, "the theme's card and the layout's decided row both say it");
  await desk.bottomTab("^Execution log");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-log-row] [data-log-detail]")].some((el) => /proposal/.test(el.textContent)), { what: "the log lines of the proposals" });
  const lines = await logLines();
  assert.ok(lines.some((line) => line.includes(`(by mcp:${AGENT})`)), JSON.stringify(lines));
  assert.ok(lines.some((line) => line.includes("(by mcp:scout-0x•••")), JSON.stringify(lines));
  noAddress(await wholePage(), "on");
  // off again: the page is drawn again with the names hidden
  await flipAgents(false);
  await desk.page.waitFor(() => ![...document.querySelectorAll("[data-log-row] [data-log-detail]")].some((el) => el.textContent.includes("acme-agent")), { what: "the names hidden again" });
  const again = await wholePage();
  assert.ok(!again.includes(AGENT) && !again.includes("scout-"), "off again: no agent's name on the page");
  noAddress(again, "off again");
  assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), [], "no console error");
});

// the PROPOSALS tab lists up to 300 decided orders, read from the route, and the Execution Log keeps a line for each; the desk's push carries the newest 20: the names the page hides
// must come from what the page shows, not from the push alone
const FILLERS = 21;
const decideLook = async (client) => {
  const row = await proposeLook("theme", { theme: THEME(`Look of ${client}`) }, client);
  await desk.post(`/api/proposals/${row.id}/reject`, {});
};
const decideOrder = async (client, coin) => {
  const row = await desk.page.evaluate((c, k) => window.__KERF_SANDBOX__.propose({ coin: k, side: "buy", size_usd: 55, client: c }), client, coin);
  await desk.post(`/api/proposals/${row.id}/reject`, {});
};

test("1366x768, the setting off: an agent whose proposal is further back than the desk's push of twenty is dots in the PROPOSALS tab's history and in the Execution Log", { skip, timeout: 240_000 }, async () => {
  await desk.open({ width: 1366, height: 768, labs: false, query: "&share=1" });
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "the SHARE MODE chip" });
  await decideLook("ancient-look-agent");
  await decideOrder("ancient-order-agent", "BTC");
  for (let i = 1; i <= FILLERS; i += 1) {
    await decideLook(`later-look-agent-${i}`);
    await decideOrder(`later-order-agent-${i}`, "BTC");
  }
  await desk.run(2);
  await desk.bottomTab("proposals");
  await desk.page.waitFor(() => document.querySelector("[data-looks-section]") !== null, { what: "the looks' section" });
  await desk.settled();
  const rows = await desk.page.evaluate(() => ({ looks: document.querySelectorAll("[data-look-history]").length, orders: document.querySelectorAll("[data-proposal-history]").length }));
  // the orders' history is the route's (up to 300); the looks' section shows what the push carries (the newest 20)
  assert.ok(rows.looks > 0 && rows.orders > FILLERS, `the tab lists more decided orders than the push carries: ${JSON.stringify(rows)}`);
  const everything = `${await wholePage()} ${await said("[data-proposal-history], [data-look-history]")}`;
  assert.ok(!everything.includes("ancient-order-agent"), "an order's agent from further back than the push is not named in the tab");
  assert.ok(!/later-(look|order)-agent/.test(everything), "no agent of the newest rows is named either");
  // the Execution Log keeps a line for each, long after the desk stopped pushing the proposal
  await desk.bottomTab("^Execution log");
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-log-row] [data-log-detail]")].some((el) => /proposal/.test(el.textContent)), { what: "the log lines of the proposals" });
  await desk.settled();
  const log = `${await said("[data-log-row]")}`;
  assert.ok(/proposal/.test(log), "the log shows proposals");
  assert.ok(!/ancient-|later-(look|order)-agent/.test(log), `the log names no agent: ${log.slice(0, 300)}`);
});
