// "Show agent names in share mode", in headless Chrome on the simulated core (the rules are tests/v123-share-agents.test.mjs): the chip's settings have the
// switch, it is off by default (an agent's name is dots like an account's, in the proposals' notice and tab, the Agent Scorecard and the MCP clients), on
// it shows the names the agents gave themselves, cleaned and cut, and nothing else of the person's: the account's address and name, the label of a wallet
// and an address inside an agent's name stay dots. It is a setting of the page (remembered, carried to a pop-out), the page is drawn again when it
// changes, and with it off the page is as it was before the setting existed.
// At 1366x768. KERF_SHOTS=<folder> saves a screenshot of each. Needs Chrome, Chromium or Edge; skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-share-agents");
});

after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

const ME = "0x7a3f91c2d84e5b60a1f93c7d2e48b5a06c1d9e37";
const ME2 = "0x5d20b8e1c4a7f3962e0d8b1c7a45f93e60b2d1a8";
const NAME = "Alice Private Desk";
const NAME2 = "Bob Hidden Scalps";
const MASK = "•••";
const AGENT = "desk-agent";
const SECOND = "second-agent";
/** a client that names itself with an address (and is longer than a card writes) */
const HOSTILE = `scout-${ME}`;
const SWITCH = '[data-share-popover] [role="switch"][aria-label="Show agent names in share mode"]';

async function open(query = "") {
  await desk.open({ width: 1366, height: 768, labs: false, query });
  await desk.page.evaluate(
    ({ me, name, me2, name2 }) => {
      const box = window.__KERF_SANDBOX__;
      const was = box.mangle;
      box.mangle = (message) => {
        const out = was ? was(message) : message;
        return out.t === "hello" ? { ...out, sandbox: false, account: me, account_role: { kind: "master" }, accounts: [{ name, address: me }, { name: name2, address: me2 }] } : out;
      };
      const core = box.desk();
      core.send(core.hello());
    },
    { me: ME, name: NAME, me2: ME2, name2: NAME2 },
  );
  await desk.page.waitFor(() => !document.querySelector("[data-mode-banner=sandbox]") && document.querySelector("[data-hdr-account]") !== null, { what: "the desk as a real one" });
  const propose = (spec) => desk.page.evaluate((s) => window.__KERF_SANDBOX__.propose(s), spec);
  await propose({ coin: "BTC", side: "buy", size_usd: 87, reason: "Funding turned negative and the book is thin on the offer.", client: AGENT });
  await desk.run(1);
  await propose({ coin: "HYPE", side: "sell", size_usd: 63, client: SECOND });
  await desk.run(1);
  await propose({ coin: "ETH", side: "buy", size_usd: 55, client: HOSTILE });
  await desk.run(2);
  await desk.page.waitFor(() => document.querySelector("[data-proposal-card]") !== null, { what: "a proposal notice" });
  // the PROPOSALS tab lists every one of them
  await desk.bottomTab("proposals");
  await desk.page.waitFor(() => document.querySelectorAll("[data-proposal-row]").length >= 3, { what: "the three proposals in the tab" });
}

// the agent of each proposal: in the notice (one card at a time) and in the rows of the PROPOSALS tab
const sources = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-proposal-source], [data-proposal-row] bdi")].map((el) => el.textContent.trim()));
const shows = (text) => desk.page.evaluate((t) => [...document.querySelectorAll("[data-proposal-source], [data-proposal-row] bdi")].some((el) => el.textContent.includes(t)), text);
const pageText = () => desk.page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
const attrs = () => desk.page.evaluate(() => [...document.querySelectorAll("[title], [aria-label]")].map((el) => `${el.getAttribute("title") ?? ""} ${el.getAttribute("aria-label") ?? ""}`).join(" | "));
const noErrors = () => assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), [], "no console error");
const openChip = async () => {
  await desk.page.click(() => document.querySelector("[data-share-chip]"));
  await desk.page.waitFor(() => document.querySelector("[data-share-popover]") !== null, { what: "the chip's settings" });
};

/** Nothing of the person's is on the page, in its text or in the words of its tooltips and labels. */
async function assertIdentityHidden(where) {
  const text = `${await pageText()} ${await attrs()}`;
  for (const secret of [ME, ME2, NAME, NAME2, "7a3f91c2", "5d20b8e1"]) assert.ok(!text.includes(secret), `${where}: ${secret} is not on the page`);
}

test("1366x768: the switch is in the chip's settings, off by default, and with it off an agent's name is dots", { skip, timeout: 240_000 }, async () => {
  await open("&share=1");
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "the SHARE MODE chip" });
  await openChip();
  const row = await desk.page.evaluate((selector) => {
    const control = document.querySelector(selector);
    return control ? { checked: control.getAttribute("aria-checked"), hint: document.querySelector("[data-share-agents-hint]")?.textContent.trim() ?? "" } : null;
  }, SWITCH);
  assert.ok(row, "the row is there");
  assert.equal(row.checked, "false", "off by default");
  assert.match(row.hint, /Off: an agent's name is hidden like an account name\. On: the names your agents gave themselves stay, cut to 32 characters, with any address or key in them hidden\./);
  assert.equal(await desk.stored("kerf.share.agents"), null, "nothing is stored until it is switched");
  await desk.key("Escape");
  await desk.settled();
  const names = await sources();
  assert.ok(names.length >= 3, `the notices have their sources: ${JSON.stringify(names)}`);
  for (const name of names) {
    assert.ok(!name.includes(AGENT) && !name.includes(SECOND) && !name.includes("scout"), `off: ${name}`);
    assert.match(name, /•••/, `off: the source is dots: ${name}`);
  }
  const text = `${await pageText()} ${await attrs()}`;
  for (const name of [AGENT, SECOND, "scout-"]) assert.ok(!text.includes(name), `off: ${name} is nowhere on the page`);
  await assertIdentityHidden("off");
  await shot("share-agents-1366x768-off");
  noErrors();
});

test("1366x768: on, the agents' names are shown, cleaned and cut, and the person's account, wallet and addresses stay hidden; off again hides them", { skip, timeout: 240_000 }, async () => {
  await open("&share=1");
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null, { what: "the SHARE MODE chip" });
  await openChip();
  await desk.page.click(() => document.querySelector('[data-share-popover] [role="switch"][aria-label="Show agent names in share mode"]'));
  await desk.page.waitFor(() => document.querySelector("[data-share-chip]") !== null && [...document.querySelectorAll("[data-proposal-source], [data-proposal-row] bdi")].some((el) => el.textContent.includes("desk-agent")), { what: "the names shown" });
  assert.equal(await desk.stored("kerf.share.agents"), "on", "a setting of the page, like the corner label");
  await desk.settled();
  const names = await sources();
  assert.ok(names.includes(`mcp:${AGENT}`), JSON.stringify(names));
  assert.ok(names.includes(`mcp:${SECOND}`), JSON.stringify(names));
  // the name that holds an address: the card cuts it at 40 characters, and what is left of the address is dots
  const hostile = names.find((name) => name.includes("scout"));
  assert.ok(hostile, JSON.stringify(names));
  assert.ok(hostile.includes("0x•••"), `the address in an agent's name is dots: ${hostile}`);
  assert.ok(!/0x[0-9a-fA-F]{4}/.test(hostile), `no hex of it is left: ${hostile}`);
  assert.ok(Array.from(hostile).length <= "mcp:".length + 32, `cut to 32 characters: ${hostile}`);
  await assertIdentityHidden("on");
  await shot("share-agents-1366x768-on");
  // the Agent Scorecard names them too: the same rule on its rows
  await desk.bottomTab("proposals");
  await desk.page.evaluate(() => document.querySelector("[data-proposals-scorecard]")?.click());
  await desk.page.waitFor(() => document.querySelector('[aria-label="Execution scorecard"]') !== null, { what: "the Execution Scorecard", timeout: 8000 }).catch(() => {});
  await assertIdentityHidden("on, in the scorecard");
  await desk.key("Escape");
  // off again: every name is dots again, with the page drawn again
  await openChip().catch(() => {});
  await desk.page.click(() => document.querySelector('[data-share-popover] [role="switch"][aria-label="Show agent names in share mode"]'));
  await desk.page.waitFor(() => ![...document.querySelectorAll("[data-proposal-source], [data-proposal-row] bdi")].some((el) => el.textContent.includes("desk-agent")), { what: "the names hidden again" });
  const again = await sources();
  for (const name of again) assert.ok(!name.includes(AGENT) && !name.includes("scout"), `off again: ${name}`);
  assert.equal(await desk.stored("kerf.share.agents"), "off");
  await assertIdentityHidden("off again");
  noErrors();
});

test("1366x768: the setting is remembered by the page and carried to a pop-out, and share mode itself still starts off", { skip, timeout: 240_000 }, async () => {
  await open("&share=1");
  await openChip();
  await desk.page.click(() => document.querySelector('[data-share-popover] [role="switch"][aria-label="Show agent names in share mode"]'));
  await desk.page.waitFor(() => [...document.querySelectorAll("[data-proposal-source], [data-proposal-row] bdi")].some((el) => el.textContent.includes("desk-agent")), { what: "the names shown" });
  // a page that starts later with share mode on has the names shown (the setting was kept), and one that starts without it is not in share mode at all
  const kept = await desk.stored("kerf.share.agents");
  assert.equal(kept, "on");
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&share=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()), { what: "the desk" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-share-chip]") !== null), true);
  await openChip();
  assert.equal(await desk.page.evaluate((selector) => document.querySelector(selector).getAttribute("aria-checked"), SWITCH), "true", "the switch reads on after a restart of the page");
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()), { what: "the desk" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-share-chip]") !== null), false, "share mode is not remembered: the desk starts with it off");
  // a pop-out opened from a page that shows them is told by its address (the page stores nothing for it): the names are shown there too
  await desk.page.evaluate(() => localStorage.removeItem("kerf.share.agents"));
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&share=1&agents=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-share-chip]") !== null, { what: "the desk in share mode" });
  await openChip();
  assert.equal(await desk.page.evaluate((selector) => document.querySelector(selector).getAttribute("aria-checked"), SWITCH), "true", "agents=1 in the address");
  assert.equal(await desk.stored("kerf.share.agents"), null, "and the address stores nothing");
  await desk.page.evaluate(() => localStorage.removeItem("kerf.share.agents"));
});
