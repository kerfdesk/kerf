// v1.2.0, brief B1 item 6: the stuck-exit banner (`state.stuck_exits`, contract C7).
//
// An exit a network stall cut short (a Chase Exit, a Chase + IOC, a reduce-only close) while the position is still open: a critical
// banner stands at the top of the positions tab, in the panel's own flow (it pushes the table down and covers no button), with the
// core's sentence for each exit and two ways out: "Close HYPE" (POST /api/positions/close with the very body the row's own 100%
// button sends) and the header's own "Flatten all" with its second click (POST /api/flatten-all {}). An exit the desk finishes by itself says so. The buttons disable while their
// request is in flight, and a refusal shows in the banner. Pure first, then headless Chrome on the sandbox (its simulated core has the
// test hook `setStuckExit`), at 1280x720 and 1920x1080.
//
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { closeBody } from "../src/closing.ts";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { plainWords } from "../src/plainWords.ts";

// ---- pure ----

// the words of the banner are a pure function of the core's entry; the component module needs React, so the same rule is asserted here
// through the page below. What can be said without a browser: the body the row's own 100% button sends.
test("the row's 100% button sends a reduce-only IOC at market for the whole position: the body the banner's Escalate sends too", () => {
  assert.deepEqual(closeBody("HYPE", 1), { coin: "HYPE", fraction: 1, maker: false });
});

// ---- in the browser ----

const SIZES = [
  [1920, 1080],
  [1280, 720],
];
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v120-stuck-exit");
});

after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const sim = (code, ...args) => desk.page.evaluate(code, ...args);
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

async function openPosition(coin, isBuy, usd = 1500) {
  await desk.post("/api/order/market", { coin, is_buy: isBuy, usd });
  await desk.run(30);
  assert.ok((await desk.state()).positions.some((p) => p.coin === coin && Number(p.szi) !== 0), `a position on ${coin}`);
}

const stick = (spec) => sim((s) => window.__KERF_SANDBOX__.desk().setStuckExit(s), spec);

const banner = () =>
  sim(() => {
    const el = document.querySelector("[data-stuck-exit-banner]");
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return {
      count: el.dataset.stuckExitBanner,
      role: el.getAttribute("role"),
      position: getComputedStyle(el).position,
      text: el.innerText.replace(/\s+/g, " ").trim(),
      lines: [...el.querySelectorAll("[data-stuck-exit]")].map((line) => ({ coin: line.dataset.stuckExit, text: line.querySelector("span").textContent.trim() })),
      // `held`: on its way (aria-disabled and aria-busy, never `disabled`: a disabled button gives the keyboard up); `focused`: it has the keyboard
      buttons: [...el.querySelectorAll("button")].map((b) => ({ text: b.textContent.trim(), disabled: b.disabled, held: b.getAttribute("aria-disabled") === "true" && b.getAttribute("aria-busy") === "true", idle: !b.hasAttribute("aria-disabled") && !b.hasAttribute("aria-busy") && !b.hasAttribute("data-busy"), focused: document.activeElement === b })),
      rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
      inPanel: el.closest("[data-bottom-panel]") !== null,
      error: el.querySelector("[data-error-line]")?.textContent.trim() ?? null,
      overflowX: el.scrollWidth > el.clientWidth + 1,
    };
  });

/** every control of the bottom panel is the element on top at its own centre: nothing lies over a button */
const covered = () =>
  sim(() => {
    const out = [];
    for (const b of document.querySelectorAll("[data-bottom-panel] button, [data-bottom-panel] [role='tab']")) {
      const r = b.getBoundingClientRect();
      if (r.width < 1 || r.height < 1 || b.offsetParent === null) continue;
      // a control inside a box that scrolls may sit outside the box: it is not "covered", it is scrolled away
      const box = b.closest(".overflow-auto")?.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (box && (y < box.top || y > box.bottom)) continue;
      const top = document.elementFromPoint(x, y);
      if (top && top !== b && !b.contains(top)) out.push(`${b.textContent.trim().slice(0, 20)} is under ${top.tagName.toLowerCase()} "${top.textContent.trim().slice(0, 30)}"`);
    }
    return out;
  });

const requestsTo = (route) => desk.requests(route);

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: a stuck exit is a critical banner at the top of the positions tab, in the panel's flow, with the core's sentence and two buttons`, { skip }, async () => {
    await desk.open({ width, height });
    await openPosition("HYPE", true);
    await desk.bottomTab("^Positions");
    assert.equal(await desk.count("[data-stuck-exit-banner]"), 0, "no banner while the core lists no stuck exit");
    const before = await sim(() => document.querySelector("[data-positions-table], [data-positions-cards]")?.getBoundingClientRect().top);

    await stick({ coin: "HYPE", auto: true });
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-stuck-exit-banner]") !== null, { what: "the banner" });
    const core = (await desk.state()).stuck_exits;
    assert.equal(core.length, 1);
    const shown = await banner();
    assert.equal(shown.role, "alert");
    assert.equal(shown.inPanel, true, "inside the bottom panel");
    assert.ok(shown.lines.length === 1 && shown.lines[0].coin === "HYPE");
    // the core's own sentence in a person's words (src/plainWords.ts), once: a desk that finishes the exit by itself says so (the simulated core's sentence says it in its own words)
    assert.ok(shown.lines[0].text.startsWith(plainWords(core[0].text).replace(/[.\s]+$/, "")), `the core's text: "${shown.lines[0].text}"`);
    assert.equal((shown.lines[0].text.match(/feed is back/g) ?? []).length, 1, "the note is not said twice");
    assert.match(shown.lines[0].text, /finish(es)? it\b.*feed is back/i);
    assert.deepEqual(shown.buttons.map((b) => b.text), ["Close HYPE", "Flatten all"]);
    assert.ok(shown.buttons.every((b) => !b.disabled));
    // in the flow: not fixed or absolute, and the table starts below it
    assert.ok(!["fixed", "absolute", "sticky"].includes(shown.position), `the banner is in the flow: ${shown.position}`);
    const after = await sim(() => document.querySelector("[data-positions-table], [data-positions-cards]").getBoundingClientRect().top);
    assert.ok(after >= shown.rect.bottom - 1, `the table starts under the banner (${after} vs ${shown.rect.bottom})`);
    assert.ok(after > before + 10, "the banner pushed the table down");
    assert.equal(shown.overflowX, false, "nothing sticks out sideways");
    // nothing lies over any control of the panel
    await desk.dismissToasts();
    assert.deepEqual(await covered(), [], "no control is covered");
    await shot(`stuck-${at}-banner`);
    await desk.probe(`${at} · the banner`, "[data-bottom-panel]");

    // an exit that is not automatic: no promise that the desk finishes it
    await stick({ coin: "HYPE", auto: false, what: "reduce-only close", why: "no answer from the exchange" });
    await desk.run(2);
    await desk.page.waitFor(() => /reduce-only close/.test(document.querySelector("[data-stuck-exit-banner]")?.innerText ?? ""), { what: "the other sentence" });
    const manual = await banner();
    assert.doesNotMatch(manual.lines[0].text, /finish(es)? it\b.*feed is back/i, "not an exit the desk finishes");
    assert.match(manual.lines[0].text, /no answer from the exchange/);

    // the exit is gone from the core: the banner goes
    await stick(null);
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-stuck-exit-banner]") === null, { what: "the banner gone" });
    assert.deepEqual(errors(), []);
    await desk.post("/api/positions/close", { coin: "HYPE", fraction: 1 });
    await desk.run(20);
  });

  test(`${at}: the banner and its two buttons stand on every tab of the bottom panel, once`, { skip }, async () => {
    await desk.open({ width, height });
    await openPosition("HYPE", true);
    await desk.bottomTab("^Execution log");
    assert.equal(await desk.count("[data-stuck-exit-banner]"), 0, "no banner while the core lists no stuck exit");
    await stick({ coin: "HYPE", auto: false, what: "Chase Exit" });
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-stuck-exit-banner]") !== null, { what: "the banner over the execution log" });
    for (const tab of ["^Execution log", "^Open orders", "^Positions", "^Alerts", "^Execution log"]) {
      await desk.bottomTab(tab);
      await desk.settled();
      const shown = await banner();
      assert.ok(shown, `the banner on the tab ${tab}`);
      assert.equal(await desk.count("[data-stuck-exit-banner]"), 1, `one banner on the tab ${tab}`);
      assert.equal(shown.inPanel, true);
      assert.deepEqual(shown.buttons.map((b) => b.text), ["Close HYPE", "Flatten all"]);
      assert.ok(!["fixed", "absolute", "sticky"].includes(shown.position), `in the flow on the tab ${tab}: ${shown.position}`);
      assert.equal(shown.overflowX, false);
      // it is on screen, inside the panel's box, and the tab's body starts under it
      const box = await sim(() => {
        const r = document.querySelector("[data-bottom-panel]").getBoundingClientRect();
        return { top: r.top, bottom: r.bottom };
      });
      assert.ok(shown.rect.top >= box.top - 1 && shown.rect.bottom <= box.bottom + 1, `inside the panel on the tab ${tab}`);
      await desk.dismissToasts();
      assert.deepEqual(await covered(), [], `no control is covered on the tab ${tab}`);
    }
    await shot(`stuck-${at}-over-the-log`);
    // Escalate from the execution log: the row's own 100% body
    const sent = (await requestsTo("/api/positions/close")).length;
    await desk.page.click(() => [...document.querySelectorAll("[data-stuck-exit-banner] button")].find((b) => /^Close HYPE$/.test(b.textContent)));
    await desk.page.waitFor((n) => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/positions/close").length > n, { what: "the escalation sent from the log tab", args: [sent] });
    assert.deepEqual((await requestsTo("/api/positions/close")).at(-1).body, closeBody("HYPE", 1));
    await desk.run(20);
    await desk.page.waitFor(() => document.querySelector("[data-stuck-exit-banner]") === null, { what: "the banner gone with the position" });
    assert.deepEqual(errors(), []);
  });

  test(`${at}: two stuck exits: one Escalate each and one Flatten; Escalate sends the row's own 100% body, Flatten an empty one; a closed position takes its line away`, { skip }, async () => {
    await desk.open({ width, height });
    await openPosition("HYPE", true);
    await openPosition("ETH", false, 800);
    await desk.bottomTab("^Positions");
    // the row's own 100% button: its body (it asks first while 1-click is locked)
    await desk.clearRequests();
    await desk.page.click(() => [...document.querySelectorAll('[data-bottom-panel] [data-close-share="1"]')][0]);
    await desk.page.waitFor(() => document.querySelector("[data-close-ask]") !== null, { what: "the close's question" });
    await desk.press("^Close 100%$", '[role="dialog"]');
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close" && r.ok), { what: "the row's own close" });
    const own = (await requestsTo("/api/positions/close")).at(-1).body;
    assert.deepEqual(own, closeBody(own.coin, 1));
    await desk.run(20);
    // the ETH short is left (the row's own 100% closed the first row: whichever it was): put both back
    const open = (await desk.state()).positions.filter((p) => Number(p.szi) !== 0).map((p) => p.coin);
    for (const coin of ["HYPE", "ETH"]) if (!open.includes(coin)) await openPosition(coin, coin === "HYPE", coin === "HYPE" ? 1500 : 800);

    await stick({ coin: "HYPE", auto: true });
    await stick({ coin: "ETH", what: "Chase Exit", auto: false });
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelectorAll("[data-stuck-exit]").length === 2, { what: "two lines" });
    let shown = await banner();
    assert.equal(shown.count, "2");
    assert.deepEqual(shown.buttons.map((b) => b.text), ["Close HYPE", "Close ETH", "Flatten all"]);
    await desk.dismissToasts();
    assert.deepEqual(await covered(), [], "no control is covered");
    await shot(`stuck-${at}-two`);

    // Escalate on the ETH line: the row's own 100% body, for ETH
    await desk.clearRequests();
    await desk.page.click(() => [...document.querySelectorAll('[data-stuck-exit="ETH"] button')].find((b) => /^Close ETH$/.test(b.textContent)));
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/positions/close" && r.ok), { what: "the escalation sent" });
    assert.deepEqual((await requestsTo("/api/positions/close")).at(-1).body, closeBody("ETH", 1), "the same body as the row's own 100% button");
    await desk.run(20);
    // the ETH position is closed: its line is gone from the core and from the page, HYPE's stays
    await desk.page.waitFor(() => document.querySelectorAll("[data-stuck-exit]").length === 1, { what: "ETH's line gone" });
    shown = await banner();
    assert.equal(shown.lines[0].coin, "HYPE");
    assert.deepEqual(shown.buttons.map((b) => b.text), ["Close HYPE", "Flatten all"]);

    // Flatten: FLATTEN ALL, the empty body
    await desk.dismissToasts();
    await desk.clearRequests();
    // (the screen audit of 1.3.0, U-10) it closes every market, not the one the sentence names: it says ALL and asks, as the header's button does
    await desk.page.click(() => [...document.querySelectorAll("[data-stuck-exit-banner] button")].find((b) => /^Flatten all$/.test(b.textContent.trim())));
    await desk.run(2);
    assert.deepEqual(await requestsTo("/api/flatten-all"), [], "the first click sends nothing");
    await desk.page.click(() => [...document.querySelectorAll("[data-stuck-exit-banner] button")].find((b) => /^Confirm flatten\?$/.test(b.textContent.trim())));
    await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/flatten-all" && r.ok), { what: "flatten sent" });
    assert.deepEqual((await requestsTo("/api/flatten-all")).at(-1).body, {});
    await desk.run(30);
    await desk.page.waitFor(() => document.querySelector("[data-stuck-exit-banner]") === null, { what: "the banner gone with the positions" });
    assert.deepEqual(errors(), []);
  });

  test(`${at}: a button is held while its request is on its way and takes no second press, and a refusal is shown in the banner`, { skip }, async () => {
    await desk.open({ width, height });
    await openPosition("HYPE", true);
    await desk.bottomTab("^Positions");
    await stick({ coin: "HYPE", auto: false });
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-stuck-exit-banner]") !== null, { what: "the banner" });
    // the close route answers after a while, then refuses
    await sim(() => {
      const box = window.__KERF_SANDBOX__;
      const was = box.transport.fetch;
      window.__slow = { ms: 700, refuse: true, calls: 0 };
      box.transport.fetch = (route, init) => {
        if (route === "/api/positions/close" && window.__slow) {
          const { ms, refuse } = window.__slow;
          window.__slow.calls += 1;
          return new Promise((resolve) => setTimeout(() => resolve(refuse ? { status: 400, json: async () => ({ ok: false, error: "no position on this market" }) } : was(route, init)), ms));
        }
        return was(route, init);
      };
    });
    await desk.page.click(() => [...document.querySelectorAll("[data-stuck-exit-banner] button")].find((b) => /^Close HYPE$/.test(b.textContent)));
    const during = await banner();
    const escalate = during.buttons.find((b) => /^Close HYPE/.test(b.text));
    assert.deepEqual({ held: escalate.held, disabled: escalate.disabled, focused: escalate.focused }, { held: true, disabled: false, focused: true }, "held while the request is on its way, and the keyboard stays on it");
    // a real second click, a real Enter and a real Space on it send nothing: the page started one request
    await desk.page.click(() => [...document.querySelectorAll("[data-stuck-exit-banner] button")].find((b) => /^Close HYPE$/.test(b.textContent)));
    await desk.key("Enter");
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " });
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    assert.equal(await sim(() => window.__slow.calls), 1, "one request, however often it was pressed");
    await desk.page.waitFor(() => document.querySelector("[data-stuck-exit-banner] [data-error-line]") !== null, { what: "the refusal in the banner", timeout: 10_000 });
    const refused = await banner();
    assert.match(refused.error, /no position on this market/i);
    assert.equal(refused.buttons.find((b) => /^Close HYPE/.test(b.text)).idle, true, "itself again after the answer");
    assert.equal(await sim(() => window.__slow.calls), 1, "and nothing was sent while it waited");
    assert.equal(refused.inPanel, true);
    await shot(`stuck-${at}-refused`);
    // the sentence and the way out are still there: the exit is not finished
    assert.equal(refused.lines.length, 1);
    await desk.dismissToasts();
    assert.deepEqual(await covered(), [], "no control is covered");

    // Flatten is held the same way
    await sim(() => { window.__slow = { ms: 700, refuse: false, calls: 0 }; });
    await sim(() => {
      const box = window.__KERF_SANDBOX__;
      const was = box.transport.fetch;
      window.__flat = { calls: 0 };
      box.transport.fetch = (route, init) => {
        if (route !== "/api/flatten-all") return was(route, init);
        window.__flat.calls += 1;
        return new Promise((resolve) => setTimeout(() => resolve(was(route, init)), 700));
      };
    });
    const flatten = () => [...document.querySelectorAll("[data-stuck-exit-banner] button")].find((b) => /^(Flatten all|Confirm flatten\?|Flattening…)$/.test(b.textContent.trim()));
    await desk.page.click(flatten);
    await desk.page.click(flatten);
    await desk.page.waitFor(() => /Flattening…/.test(document.querySelector("[data-stuck-exit-banner]")?.textContent ?? ""), { what: "the button on its way" });
    const flattening = (await banner()).buttons.find((b) => /^Flattening…$/.test(b.text));
    assert.deepEqual({ held: flattening.held, disabled: flattening.disabled, focused: flattening.focused }, { held: true, disabled: false, focused: true }, "Flatten is held while its request is on its way, and keeps the keyboard");
    await desk.page.click(flatten);
    await desk.key("Enter");
    assert.equal(await sim(() => window.__flat.calls), 1, "one FLATTEN, however often it was pressed");
    await desk.page.waitFor(() => document.querySelector("[data-stuck-exit-banner]") === null, { what: "flattened", timeout: 10_000 });
    await sleep(100);
    assert.deepEqual(errors(), []);
  });
}
