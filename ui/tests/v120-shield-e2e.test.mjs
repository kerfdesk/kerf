// v1.2.0 in headless Chrome on the sandbox, at 1280x720 and 1920x1080: the Anti-Snipe Shield as the core judges it, printed and never
// computed by the page.
//   A. A preset on and armed: the chip in the ticket says Shield ON. CANCEL ALL pauses the rules and the chip says Shield PAUSED at once (no reload,
//      the tooltip names who paused it); ONE click on the chip (it does not open Setup) sends POST /api/rules/pause {"paused": false} and nothing else, and
//      the chip is Shield ON again. The same after FLATTEN ALL, resumed from the keyboard.
//   B. A Binance leader on the fallback stream: Shield DEGRADED (fallback), with `stream.binance.com · local time` in the tooltip and on the Setup,
//      Feeds & MCP card (amber), while Coinbase's local time is not a degradation (not amber); a leader that is down: Shield DEGRADED (feed down).
//   C. A preset on but not armed: the chip says Shield DRY (alerts only) AND the preset row in Setup reads DRY AND the RULES tab row reads DRY (amber);
//      a paused book reads PAUSED in both; armed, they read ARMED and the chip Shield ON. No screen says ARMED while the chip says DRY or PAUSED.
//
// The core's object comes from the sandbox's simulated core (src/demo/shield.ts: `state.shield`, `rules.shield`, `rules.leaders.feeds[]`, the leader hook).
//
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { SNIPE_PRESETS, snipeRule } from "../src/snipePresets.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-shield");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1280, 720],
  [1920, 1080],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const GOT_IT = () => desk.page.evaluate(() => document.querySelectorAll("button").forEach((b) => /^got it$/i.test(b.textContent.trim()) && b.click()));
const preset = (id) => SNIPE_PRESETS.find((p) => p.id === id);
const CHIP = "[data-ticket-header] [data-shield-chip]";

// ---- the core's object: the sandbox's own (src/demo/shield.ts): state.shield, rules.shield, rules.leaders.feeds[], and its leader hook ----

/** How a simulated leader feed is connected: the sandbox's own hook (`window.__KERF_SANDBOX__.leader`). */
const leader = async (venue, mode) => {
  await desk.page.evaluate((v, m) => window.__KERF_SANDBOX__.leader({ venue: v, mode: m }), venue, mode);
  await desk.run(4);
};


async function openDesk(size) {
  const [width, height] = size;
  await desk.open({ width, height });
  await GOT_IT();
  await desk.mainTab("Smart Maker", "ORDER ENTRY");
  assert.equal(await desk.page.evaluate(() => typeof window.__KERF_SANDBOX__.desk().state().shield), "object", "the simulated core sends the Shield");
  await desk.post("/api/reference-feeds", { enabled: true, consent: true });
  await desk.run(6);
}

/** Saves a preset's rule on the core: `live` arms it for a live desk. */
const savePreset = async (id, live, enabled = true) => {
  const p = preset(id);
  // the page saves over the rule it has (its id), never a second one
  const saved = await desk.page.evaluate((name) => window.__KERF_SANDBOX__.desk().request("GET", "/api/rules").body.data.rules.find((r) => r.name === name)?.id, p.name);
  await desk.post("/api/rules/save", { rule: snipeRule(p, p.bps, p.windowS, { id: saved, enabled, live }) });
  await desk.run(4);
};

const chipNow = () =>
  desk.page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    // the Execution group sits below the fold of the ticket at 1280x720: bring it into view (it also puts it in the screenshots)
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    const row = el.parentElement.getBoundingClientRect();
    return { state: el.dataset.shieldChip, text: el.textContent.replace(/\s+/g, " ").trim(), title: el.title, color: getComputedStyle(el).color, border: getComputedStyle(el).borderTopColor, tag: el.tagName, whole: el.scrollWidth <= el.clientWidth + 1, inRow: r.left >= row.left - 0.5 && r.right <= row.right + 0.5, onScreen: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && r.width > 0 && r.height > 0 };
  }, CHIP);

/** Runs the simulated clock until the chip says `state` (a push comes with the clock: the frozen sandbox sends nothing by itself). */
async function until(state, what) {
  for (let i = 0; i < 30; i += 1) {
    if ((await chipNow())?.state === state) return chipNow();
    await desk.run(2);
  }
  assert.fail(`${what ?? state}: the chip is ${JSON.stringify(await chipNow())}`);
}

/** Runs the simulated clock until `check` (run in the page) holds: the frozen sandbox pushes nothing by itself. */
async function until2(check, what, ...args) {
  for (let i = 0; i < 30; i += 1) {
    if (await desk.page.evaluate(check, ...args)) return;
    await desk.run(2);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const pauseBodies = async () => (await desk.requests("/api/rules/pause")).filter((r) => r.method === "POST").map((r) => r.body);
const setupOpen = () => desk.exists("[data-setup]");

const closeSetup = async () => {
  await desk.press("^Close$", "[data-setup]");
  await desk.page.waitFor(() => !document.querySelector("[data-setup]"), { what: "Setup closed" });
};
async function openSetupTab(tab, control) {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
  await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), tab);
  // the Anti-Snipe block is an Advanced one
  await desk.page.click(() => document.querySelector('[data-setup] [data-level="advanced"]'));
  await desk.page.waitFor((c) => document.querySelector(`[data-setup-control="${c}"]`) !== null, { args: [control], what: `the ${control} card` });
  await desk.run(2);
}
const rowText = (id) => desk.text(`[data-snipe-preset="${id}"] [data-snipe-state]`);
const ruleRow = (id) =>
  desk.page.evaluate((name) => {
    const row = [...document.querySelectorAll("[data-rule-row]")].find((r) => r.querySelector("td")?.textContent.includes(name));
    const chip = row?.querySelector("[data-rule-status-chip]");
    return row ? { status: row.dataset.ruleStatus, chip: chip?.textContent.trim(), cls: chip?.className ?? "", color: getComputedStyle(chip).color, text: row.innerText.replace(/\s+/g, " ") } : null;
  }, preset(id).name);

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: ON -> CANCEL ALL -> PAUSED at once -> one click resumes (Setup stays closed) -> ON; the same after FLATTEN ALL, resumed from the keyboard`, { skip }, async () => {
    await openDesk(size);
    await savePreset("btc-shock", true);
    const on = await until("on", "armed preset: Shield ON");
    assert.equal(on.text, "Shield ON");
    assert.ok(on.whole && on.inRow && on.onScreen, JSON.stringify(on));
    await shot(`v120-${at}-a1-on`);

    // CANCEL ALL: the core pauses the rules and the chip follows, with no reload
    const origin = await desk.page.evaluate(() => performance.timeOrigin);
    await desk.press("^Cancel all$", "header");
    const paused = await until("paused", "CANCEL ALL: Shield PAUSED");
    assert.ok(paused.text.startsWith("Shield PAUSED"), paused.text);
    assert.match(paused.text, /Resume/, "a visible Resume affordance in the chip");
    assert.equal(paused.tag, "BUTTON", "the paused chip is a button");
    assert.match(paused.title, /Anti-Snipe Shield: PAUSED by CANCEL ALL - the rules do not fire\. Click to resume\./);
    assert.ok(paused.whole && paused.inRow && paused.onScreen, `the paused chip is whole: ${JSON.stringify(paused)}`);
    assert.notEqual(paused.border, on.border, "its red edge is not the green one of ON");
    assert.equal(await desk.page.evaluate(() => performance.timeOrigin), origin, "no reload");
    assert.ok(await desk.page.evaluate(() => document.querySelector("[data-shield-resume]") !== null && document.querySelector("[data-shield-chip='paused'] [data-shield-resume]") !== null));
    await shot(`v120-${at}-a2-paused`);

    // one click on the chip resumes the rules: one request, no Setup
    await desk.clearRequests();
    await desk.page.click(() => document.querySelector("[data-ticket-header] [data-shield-chip]"));
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/rules/pause" && r.ok), { what: "the resume request" });
    assert.deepEqual(await pauseBodies(), [{ paused: false }], "POST /api/rules/pause {paused: false}, nothing else");
    assert.equal(await setupOpen(), false, "the click did not open Setup");
    const after = await until("on", "resumed: Shield ON again");
    assert.equal(after.text, "Shield ON");
    assert.deepEqual((await desk.requests("/api/rules/pause")).length, 1, "one request for one click");

    // FLATTEN ALL (no position: the plain two-click button): PAUSED again; resumed from the keyboard
    await desk.press("^Flatten all$", "header");
    await desk.page.waitFor(() => [...document.querySelectorAll("header button")].some((b) => /confirm flatten\?/i.test(b.textContent)), { what: "the button's own question" });
    await desk.press("^Confirm flatten\\?$", "header");
    const flat = await until("paused", "FLATTEN ALL: Shield PAUSED");
    assert.match(flat.title, /PAUSED by FLATTEN ALL - the rules do not fire\. Click to resume\./);
    await desk.dismissToasts();
    await desk.clearRequests();
    await desk.page.evaluate((sel) => document.querySelector(sel).focus(), CHIP);
    await desk.key("Enter");
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/rules/pause" && r.ok), { what: "the resume request from Enter" });
    assert.deepEqual(await pauseBodies(), [{ paused: false }]);
    assert.equal(await setupOpen(), false, "Enter did not open Setup");
    assert.equal((await until("on", "Shield ON after Enter")).text, "Shield ON");
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: a failed resume says so (a toast) and leaves the chip PAUSED`, { skip }, async () => {
    await openDesk(size);
    await savePreset("btc-shock", true);
    await until("on");
    await desk.press("^Cancel all$", "header");
    await until("paused");
    // the core refuses the resume
    await desk.page.evaluate(() => {
      const box = window.__KERF_SANDBOX__;
      const was = box.desk().request.bind(box.desk());
      window.__resumeWas = was;
      box.desk().request = (method, route, body, raw) => (route === "/api/rules/pause" && body?.paused === false ? { status: 500, body: { ok: false, error: "the core is busy" } } : was(method, route, body, raw));
    });
    await desk.dismissToasts();
    await desk.page.click(() => document.querySelector("[data-ticket-header] [data-shield-chip]"));
    await desk.page.waitFor(() => /Rules not resumed/.test(document.querySelector('[role="status"]')?.innerText ?? ""), { what: "the error toast" });
    assert.match(await desk.page.evaluate(() => document.querySelector('[role="status"]').innerText), /Rules not resumed/);
    assert.equal((await chipNow()).state, "paused", "the chip stays as it was");
    assert.equal(await setupOpen(), false);
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: a Binance leader on the fallback stream: Shield DEGRADED (fallback), the host and time in the tooltip and on the Feeds card; Coinbase local time is not amber; a leader down: DEGRADED (feed down)`, { skip }, async () => {
    await openDesk(size);
    await savePreset("btc-shock", true);
    await savePreset("coinbase-lead", true);
    assert.equal((await until("on")).text, "Shield ON");
    const direct = await chipNow();
    assert.match(direct.title, /fstream\.binance\.com · event time E/);
    assert.match(direct.title, /ws-feed\.exchange\.coinbase\.com · local time/);

    await leader("binance", "fallback");
    const degraded = await until("degraded", "fallback leader: Shield DEGRADED (fallback)");
    assert.equal(degraded.text, "Shield DEGRADED (fallback)");
    assert.match(degraded.title, /stream\.binance\.com · local time/);
    assert.ok(degraded.whole && degraded.inRow && degraded.onScreen, `the longest chip is whole: ${JSON.stringify(degraded)}`);
    assert.notEqual(degraded.color, direct.color, "amber, not the green of ON");
    await shot(`v120-${at}-b1-degraded`);

    // the Feeds & MCP card: one line per leader feed, the fallback amber, Coinbase's local time not
    await openSetupTab("feeds", "reference-feeds");
    await desk.page.waitFor(() => document.querySelectorAll("[data-leader-line]").length >= 2, { what: "the leader lines" });
    const lines = await desk.page.evaluate(() => [...document.querySelectorAll("[data-leader-line]")].map((el) => ({ text: el.textContent.trim(), weak: el.dataset.leaderWeak, color: getComputedStyle(el).color, inCard: el.closest('[data-setup-control="reference-feeds"]') !== null })));
    const amber = await desk.page.evaluate(() => getComputedStyle(document.querySelector("[data-leader-weak='1']")).color);
    const fallbackLine = lines.find((l) => /stream\.binance\.com · local time/.test(l.text) && !/fstream/.test(l.text));
    const coinbaseLine = lines.find((l) => /ws-feed\.exchange\.coinbase\.com · local time/.test(l.text));
    assert.ok(fallbackLine && coinbaseLine && lines.every((l) => l.inCard), JSON.stringify(lines));
    assert.match(fallbackLine.text, /fallback/);
    assert.equal(fallbackLine.weak, "1");
    assert.equal(fallbackLine.color, amber);
    assert.equal(coinbaseLine.weak, "0", "Coinbase's local time is its normal mode");
    assert.notEqual(coinbaseLine.color, amber, "not amber");
    await desk.page.evaluate(() => document.querySelector("[data-leader-lines]").scrollIntoView({ block: "center" }));
    await desk.frame();
    const whole = await desk.page.evaluate(() => {
      const body = document.querySelector("[data-setup-body]").getBoundingClientRect();
      return [...document.querySelectorAll("[data-leader-line]")].every((el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= body.right + 1 && el.getBoundingClientRect().left >= body.left - 1);
    });
    assert.equal(whole, true, "the lines are whole inside the card");
    await shot(`v120-${at}-b2-feeds-card`);
    await closeSetup();

    // a leader that is down
    await leader("binance", "down");
    const down = await until("degraded", "down leader");
    assert.equal(down.text, "Shield DEGRADED (feed down)");
    assert.match(down.title, /Leader BTC: Binance · down/);
    // and back to normal
    await leader("binance", "direct");
    assert.equal((await until("on", "the leader is direct again")).text, "Shield ON");
    assert.deepEqual(errors(), [], "no console error");
  });

  test(`${at}: a preset on but not armed: the chip, the Setup row and the RULES row all say DRY, none says ARMED; paused says PAUSED in all three; armed says ARMED and Shield ON`, { skip }, async () => {
    await openDesk(size);
    await savePreset("btc-shock", false);
    const dry = await until("dry", "not armed: Shield DRY (alerts only)");
    assert.equal(dry.text, "Shield DRY (alerts only)");
    assert.ok(dry.whole && dry.inRow && dry.onScreen, JSON.stringify(dry));
    await shot(`v120-${at}-c1-dry`);

    // Setup: the preset row
    await openSetupTab("risk", "anti-snipe");
    await until2(() => /^Dry/.test(document.querySelector('[data-snipe-preset="btc-shock"] [data-snipe-state]')?.textContent ?? ""), "the preset row reads DRY");
    const row = await rowText("btc-shock");
    assert.match(row, /^Dry · /);
    assert.doesNotMatch(row, /\bArmed\b/);
    assert.equal(await desk.page.evaluate(() => document.querySelector('[data-snipe-preset="btc-shock"] [data-snipe-state]').dataset.snipeState), "dry");
    // amber, not the grey of an ordinary status line
    const rowColor = await desk.page.evaluate(() => getComputedStyle(document.querySelector('[data-snipe-preset="btc-shock"] [data-snipe-state]')).color);
    assert.equal(rowColor, dry.color, "the DRY line has the amber of the DRY chip");
    await desk.page.evaluate(() => document.querySelector('[data-setup-control="anti-snipe"]').scrollIntoView({ block: "center" }));
    await desk.frame();
    await shot(`v120-${at}-c2-setup-dry`);

    // the book paused: PAUSED in the row, the chip PAUSED
    await closeSetup();
    await desk.press("^Cancel all$", "header");
    await until("paused");
    await openSetupTab("risk", "anti-snipe");
    await until2(() => /^Paused/.test(document.querySelector('[data-snipe-preset="btc-shock"] [data-snipe-state]')?.textContent ?? ""), "the preset row reads PAUSED");
    assert.doesNotMatch(await rowText("btc-shock"), /\b(Armed|Dry)\b/);
    await closeSetup();
    await desk.page.click(() => document.querySelector("[data-ticket-header] [data-shield-chip]"));
    await until("dry", "resumed: back to DRY");
    // the pause banner leaves a frame after the chip and gives its 37 px back to the page: a click sent in that frame lands where the tab was
    await until2(() => document.querySelector("[data-shield-banner]") === null, "the pause banner gone");
    await desk.settled();

    // the RULES tab: the matrix row
    await desk.bottomTab("^Rules");
    await desk.page.waitFor(() => document.querySelector("[data-rules-matrix] [data-rule-row]") !== null, { what: "the rules matrix" });
    const rules = await ruleRow("btc-shock");
    assert.equal(rules.chip, "Dry");
    assert.equal(rules.status, "dry");
    assert.doesNotMatch(rules.text, /\bArmed/);
    assert.match(rules.cls, /text-amber/, "DRY is amber");
    assert.doesNotMatch(rules.cls, /text-bid/, "not the lit green of ARMED");
    await shot(`v120-${at}-c3-rules-dry`);

    // paused: the matrix says PAUSED
    await desk.press("^Cancel all$", "header");
    await until("paused");
    await until2(() => document.querySelector("[data-rules-matrix] [data-rule-status-chip]")?.textContent.trim() === "Paused", "the RULES row reads PAUSED");
    assert.doesNotMatch((await ruleRow("btc-shock")).text, /\b(Armed|Dry)/);
    await desk.page.click(() => document.querySelector("[data-ticket-header] [data-shield-chip]"));
    await until("dry");

    // armed for a live desk (the rule's LIVE switch, the block's "Armed for a live desk"): ARMED and Shield ON
    await savePreset("btc-shock", true);
    assert.equal((await until("on")).text, "Shield ON");
    await until2(() => document.querySelector("[data-rules-matrix] [data-rule-status-chip]")?.textContent.trim() === "Armed", "the RULES row reads ARMED");
    // v1.2.1: a status chip is lit in the information accent; green is the market's side and the Shield chip's own ON
    assert.match((await ruleRow("btc-shock")).cls, /text-accent/, "armed is the lit chip");
    assert.deepEqual(errors(), [], "no console error");
  });
}

// ---- the High RTT badge (src/components/RttBadge.tsx), placed by the order entry next to the Shield chip ----

const badge = () =>
  desk.page.evaluate(() => {
    const els = [...document.querySelectorAll("[data-rtt-badge]")].filter((el) => el.getBoundingClientRect().width > 0);
    return els.map((el) => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent.replace(/\s+/g, " ").trim(), title: el.title, color: getComputedStyle(el).color, whole: el.scrollWidth <= el.clientWidth + 1, onScreen: r.left >= 0 && r.right <= innerWidth };
    });
  });

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: High RTT ~980 ms (amber, the core's sentence as its tooltip) only while state.rtt.high; nothing with a fast link or with no rtt in the state`, { skip }, async () => {
    await openDesk(size);
    await desk.run(4);
    assert.deepEqual(await badge(), [], "a fast link: no badge");
    // the simulated link slows down (its own hook): ack p50 980 ms
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.rtt({ ack_ms: 980 }));
    await desk.run(4);
    const slow = await badge();
    assert.ok(slow.length >= 1, "the order entry shows the badge while the link is slow");
    for (const b of slow) {
      assert.equal(b.text, "High RTT ~980 ms");
      assert.equal(b.title, "High RTT (~980 ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses");
      assert.ok(b.whole && b.onScreen, JSON.stringify(b));
    }
    // amber: the colour of the app's amber text
    const amber = await desk.page.evaluate(() => {
      const probe = document.createElement("span");
      probe.className = "text-amber";
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    assert.equal(slow[0].color, amber, "amber");
    // the sandbox's chip is whole next to it
    const chip = await chipNow();
    if (chip) assert.ok(chip.whole && chip.inRow, JSON.stringify(chip));
    await shot(`v120-${at}-r1-high-rtt`);
    await desk.page.evaluate(() => window.__KERF_SANDBOX__.rtt(null));
    await desk.run(4);
    assert.deepEqual(await badge(), [], "the link is fast again: the badge goes");

    // a mangled state: another figure and another sentence of the core, then no `rtt` at all (an older core)
    await desk.page.evaluate(() => {
      const box = window.__KERF_SANDBOX__;
      box.mangle = (message) => (message.t === "state" ? { ...message, rtt: { ack_p50_ms: 1500, ack_samples: 20, ws_p50_ms: 250, ws_samples: 10, high: true, shown_ms: 1500, text: "High RTT (~1500 ms): the core's own sentence" } } : message);
    });
    await desk.run(4);
    const mangled = await badge();
    assert.ok(mangled.length >= 1);
    assert.equal(mangled[0].text, "Slow ~1500 ms", "from 1000 ms the badge says Slow (v1.2.3)");
    assert.equal(mangled[0].title, "High RTT (~1500 ms): the core's own sentence");
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangle = (message) => {
        if (message.t !== "state") return message;
        const { rtt, ...older } = message;
        return older;
      };
    });
    await desk.run(4);
    assert.deepEqual(await badge(), [], "an older core sends no rtt: no badge, no error");
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangle = (message) => (message.t === "state" ? { ...message, rtt: { ack_p50_ms: null, ack_samples: 1, ws_p50_ms: null, ws_samples: 0, high: true, shown_ms: null, text: null } } : message);
    });
    await desk.run(4);
    const bare = await badge();
    assert.ok(bare.length >= 1 && bare[0].text === "High RTT" && /low-latency VPS/.test(bare[0].title), "high with no figure and no sentence still says what it is");
    assert.deepEqual(errors(), [], "no console error");
  });
}

// ---- a pop-out window has no Setup and no say: the chip only reads, in every state, and says where to change it ----

test("a pop-out window: the Shield chip only reads, even PAUSED (no Resume button, no request), and its tooltip says where to resume", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1&pop=panel&kind=order`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-shield-chip]") !== null, { what: "the order entry in a pop-out window" });
  await desk.post("/api/reference-feeds", { enabled: true, consent: true });
  const p = preset("btc-shock");
  await desk.post("/api/rules/save", { rule: snipeRule(p, p.bps, p.windowS, { enabled: true, live: true }) });
  await desk.post("/api/cancel-all", {});
  await desk.run(6);
  await desk.page.waitFor(() => document.querySelector("[data-shield-chip]")?.dataset.shieldChip === "paused", { what: "the paused chip" });
  const chip = await desk.page.evaluate(() => {
    const el = document.querySelector("[data-shield-chip]");
    return { tag: el.tagName, text: el.textContent.trim(), title: el.title, resume: el.querySelector("[data-shield-resume]") !== null };
  });
  assert.equal(chip.tag, "SPAN", "not a button");
  assert.equal(chip.text, "Shield PAUSED");
  assert.equal(chip.resume, false, "no Resume affordance");
  assert.match(chip.title, /PAUSED by CANCEL ALL - the rules do not fire\. Resume the rules in the desk's main window\./);
  assert.doesNotMatch(chip.title, /Click to resume/);
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-shield-chip]"));
  await desk.run(2);
  assert.deepEqual(await desk.requests("/api/rules/pause"), [], "a click sends nothing");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-shield-chip]").dataset.shieldChip), "paused");
  assert.deepEqual(errors(), [], "no console error");
});

// ---- an older core (no shield, no leader lines, no `dry`): the page renders, with the v1.1.4 computation ----

test("a core older than v1.2.0 sends no shield, no leader line and no dry: the chip is the page's own computation, the Feeds card prints `venue coin · state`, nothing throws", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  await GOT_IT();
  await desk.mainTab("Smart Maker", "ORDER ENTRY");
  await desk.page.evaluate(() => {
    const box = window.__KERF_SANDBOX__;
    const older = (view) => {
      const { shield, ...rest } = view;
      return { ...rest, rules: view.rules.map((r) => (r.state.status === "dry" ? { ...r, state: { ...r.state, status: "armed" } } : r)), leaders: view.leaders ? { ...view.leaders, feeds: view.leaders.feeds.map(({ host, time, fallback, line, ...feed }) => feed) } : view.leaders };
    };
    box.mangle = (message) => {
      if (message.t === "rules") return older(message);
      if (message.t === "state") {
        const { shield, ...rest } = message;
        return rest;
      }
      return message;
    };
    box.mangleAnswer = (route, data) => (data && ["/api/rules", "/api/rules/save", "/api/rules/enable", "/api/rules/pause"].includes(route) ? older(data) : undefined);
  });
  await desk.post("/api/reference-feeds", { enabled: true, consent: true });
  await desk.run(6);
  // the page reads the feeds' switch when a form mounts: leave the Smart Maker form and come back
  await desk.mainTab("Pairs / Spread", "PAIR ENTRY");
  await desk.mainTab("Smart Maker", "ORDER ENTRY");
  await desk.run(4);
  // feeds on, nothing enabled: OFF (the page's own word)
  assert.equal((await until("off")).text, "Shield OFF");
  await savePreset("btc-shock", false);
  const dry = await until("dry", "the old computation: a preset on, not armed");
  assert.equal(dry.text, "Shield DRY (alerts only)");
  assert.match(dry.title, /until "Armed for a live desk" is on/, "the v1.1.4 tooltip");
  await savePreset("btc-shock", true);
  assert.equal((await until("on")).text, "Shield ON");
  // CANCEL ALL: an older core pauses the rules, but it cannot say so in the chip (the page has only the old reading); the rest still works
  await desk.press("^Cancel all$", "header");
  await desk.run(4);
  assert.notEqual((await chipNow()).tag, "BUTTON", "no resume button without the core's say-so");
  // the Feeds card: the old words
  await openSetupTab("feeds", "reference-feeds");
  await until2(() => document.querySelectorAll("[data-leader-line]").length >= 1, "the leader line");
  const lines = await desk.page.evaluate(() => [...document.querySelectorAll("[data-leader-line]")].map((el) => ({ text: el.textContent.trim(), weak: el.dataset.leaderWeak })));
  assert.deepEqual(lines, [{ text: "Binance BTC · live", weak: "0" }]);
  assert.deepEqual(errors(), [], "no console error");
});
