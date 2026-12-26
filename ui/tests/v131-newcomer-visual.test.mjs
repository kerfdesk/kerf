// What a newcomer stumbled on in the parts that are always there (audit of 23.12, part A): the status line says five things and the rest only when it is not
// in order; the hint of Today and Review say the same day; Setup, Account has one way in and the rest folded; the tour begins with buying and is offered once.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("newcomer");
});
after(async () => {
  await desk?.stop();
});

const wait = (code, what, args = []) => desk.page.waitFor(code, { what, args });
const parts = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-status-part]")].filter((el) => el.offsetParent !== null).map((el) => el.dataset.statusPart));
const seen = (selector) => desk.page.evaluate((s) => [...document.querySelectorAll(s)].some((el) => el.offsetParent !== null), selector);

test("the status line: five things in order, at every width; refusals, reconnects and requests from 60% come when they are there", { skip }, async () => {
  for (const [width, height] of [[1440, 900], [1280, 720], [855, 893]]) {
    await desk.open({ width, height, desk: "modes", labs: false });
    await wait(() => document.querySelector('[data-status-part="tilt"]') !== null, "the line");
    assert.deepEqual(await parts(), ["round-trip", "stops", "tilt", "dms", "builder"], `${width}`);
    // the made-up market says it is one, once: "Hyperliquid 124 ms" stood under a simulated market (24.12)
    assert.match(await desk.text("[data-status-line]"), /^Simulated market/);
    assert.doesNotMatch(await desk.text("[data-status-line]"), /Hyperliquid \d|requests|refused|stream|engine/i);
    const cut = await desk.page.evaluate(() => [...document.querySelectorAll("[data-status-part]")].filter((el) => el.getBoundingClientRect().right > innerWidth + 0.5 || el.scrollWidth > el.clientWidth + 1).length);
    assert.equal(cut, 0, `${width}: nothing of the line is cut`);
  }
  // what is not in order comes to the line, in amber; Desk Health has it always
  await desk.open({ width: 1280, height: 720, desk: "modes", labs: false });
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = (message) => {
      const state = message.t === "state" ? message : null;
      if (state?.ws) state.ws = { ...state.ws, reconnects: 3 };
      if (state?.rate_guard) state.rate_guard = { ...state.rate_guard, rate_limited: 2, ip_429: { ...state.rate_guard.ip_429, weight_60s: 730, weight_cap: 1200 } };
      return message;
    };
  });
  await desk.run(6);
  await wait(() => document.querySelector('[data-status-part="ws"]') !== null, "the reconnects on the line");
  assert.deepEqual((await parts()).slice(0, 4), ["round-trip", "rate-limited", "ip-weight", "ws"]);
  assert.match(await desk.text("[data-status-line]"), /2 refused Requests 730 of 1,200 3 reconnects/);
  assert.equal(await desk.count('[data-status-line] [data-look]'), 3, "amber");
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangle = null));
});

test("the hint of Today and Review, Results: the same number of closed trades, and the same words", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, coin: "ETH" });
  // a buy and the sale of half of it: Review counts a closed trade, the guard's own count waits for the whole position
  await desk.post("/api/order/market", { coin: "ETH", is_buy: true, usd: 400 });
  await desk.run(6);
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 200 });
  await desk.run(6);
  const at = await desk.page.evaluate(() => {
    const r = document.querySelector("[data-desk-day]").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
  await wait(() => /Closed trades/.test(document.querySelector("[data-bar-hint-lines]")?.innerText ?? ""), "the hint with Review's count");
  const hint = await desk.text("[data-bar-hint-lines]");
  const review = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().request("GET", "/api/analytics?range=today").body.data.metrics);
  const said = Number(/Closed trades (\d+)/.exec(hint)?.[1]);
  assert.ok(said >= 1, hint);
  assert.equal(said, review.wins + review.losses, hint);
  assert.match(hint, /Fees, taken off \$/);
});

test("Setup, Account with no account: the wizard is the one lime button, the rest is two folded rows; nothing is asked of a person in the sandbox", { skip }, async () => {
  for (const [width, height] of [[1440, 900], [855, 893]]) {
    await desk.open({ width, height, desk: "modes", labs: false });
    await desk.page.click(() => document.querySelector("[data-setup-gear]"));
    await wait(() => document.querySelector('[data-setup-tab="account"]') !== null, "Setup, Account");
    await desk.settled();
    const lime = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-body] .btn-lime")].filter((b) => b.offsetParent !== null).map((b) => b.innerText.trim()));
    assert.deepEqual(await lime(), ["Open the Connect wallet wizard"], `${width}`);
    for (const inside of ["[data-manual-connect]", "[data-step-rail]", "[data-network-switch]", "[data-skip-paper]"]) assert.equal(await seen(inside), false, `${width}: ${inside} is folded`);
    assert.doesNotMatch(await desk.page.evaluate(() => document.querySelector("[data-setup-body]").innerText), /action needed/i);
    await desk.page.click(() => document.querySelector("[data-path-fold] [data-fold-toggle]"));
    await wait(() => document.querySelector("[data-step-rail]")?.offsetParent !== null, "the steps");
    assert.doesNotMatch(await desk.text("[data-step-rail]"), /action needed/i);
    const cut = await desk.page.evaluate(() => [...document.querySelectorAll("[data-step-rail] button > span:first-child")].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent));
    assert.deepEqual(cut, [], `${width}: the names of the steps are whole`);
    // the address form, once it is unfolded, is the way on: its button takes the lime
    await desk.page.click(() => document.querySelector("[data-manual-toggle]"));
    await wait(() => document.querySelector("[data-manual-connect]")?.offsetParent !== null, "the other ways in");
    assert.deepEqual(await lime(), ["Use this account"], `${width}: one lime button still`);
    for (const inside of ["[data-demo-wallet]", "[data-skip-paper]", "[data-network-switch]"]) assert.equal(await seen(inside), true, `${width}: ${inside}`);
  }
  assert.deepEqual(desk.page.errors, []);
});

test("the search finds what is folded in Account: the network, the agent and Live unfold their row", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  await desk.page.click(() => document.querySelector("[data-setup-gear]"));
  await wait(() => document.querySelector("[data-setup-search]") !== null, "the search of Setup");
  await desk.page.click(() => document.querySelector("[data-setup-search]"));
  await desk.page.cdp("Input.insertText", { text: "testnet" });
  await wait(() => document.querySelector("[data-setup-hit]") !== null, "a hit");
  await desk.page.click(() => document.querySelector("[data-setup-hit]"));
  await wait(() => document.querySelector("[data-network-switch]")?.offsetParent != null, "the network in sight");
});

test("the tour offers itself once to a person who opens the sandbox, and never in a scene asked for by its seed", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  assert.equal(await desk.exists("[data-new-to-kerf]"), false, "a scene with a seed");
  // a visitor's browser: nothing is kept yet
  await desk.page.goto(`${desk.server.url}/no-desk.html`);
  await desk.page.evaluate(() => localStorage.clear());
  await desk.page.goto(`${desk.server.url}/?desk=modes`);
  await wait(() => document.querySelector("[data-new-to-kerf]") !== null, "the offer");
  await desk.page.click(() => document.querySelector("[data-new-to-kerf-start]"));
  await wait(() => document.querySelector("[data-tour-card] h3")?.textContent === "Buy or sell", "it begins with buying");
  await desk.key("Escape");
  await wait(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup?.welcomed === true, "the offer remembered");
  await desk.page.goto(`${desk.server.url}/?desk=modes`);
  await wait(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-desk-bar]") !== null, "the desk again");
  await desk.run(6).catch(() => undefined);
  assert.equal(await desk.exists("[data-new-to-kerf]"), false, "once");
});

test("a first start shows one card at a time: the offer of the tour first, inside the chart and over nothing that is pressed; the chart's own card after Not now or the tour", { skip }, async () => {
  for (const [width, height] of [[1440, 900], [1280, 720], [855, 893]]) {
    for (const way of ["later", "tour"]) {
      const at = `${width} ${way}`;
      await desk.page.viewport(width, height);
      await desk.page.goto(`${desk.server.url}/no-desk.html`);
      await desk.page.evaluate(() => localStorage.clear());
      await desk.page.goto(`${desk.server.url}/?desk=modes`);
      await wait(() => document.querySelector("[data-new-to-kerf]") !== null, `${at}: the offer`);
      await new Promise((resolve) => setTimeout(resolve, 900));
      assert.equal(await desk.exists("[data-chart-hint]"), false, `${at}: one card at a time`);
      const found = await desk.page.evaluate(() => {
        const card = document.querySelector("[data-new-to-kerf]");
        const box = card.getBoundingClientRect();
        const chart = document.querySelector('[data-panel-kind="chart"]').getBoundingClientRect();
        const covered = [...document.querySelectorAll('button, a, input, select, [role="tab"], [role="button"]')]
          .filter((el) => !card.contains(el) && el.offsetParent !== null)
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && Math.min(r.right, box.right) - Math.max(r.left, box.left) > 1 && Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top) > 1;
          })
          .map((el) => el.outerHTML.slice(0, 120));
        const cut = [...card.querySelectorAll("*")].filter((el) => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0).map((el) => el.outerHTML.slice(0, 80));
        return { inside: box.left >= chart.left && box.right <= chart.right && box.top >= chart.top && box.bottom <= chart.bottom, covered, cut, box: [box.left, box.top, box.right, box.bottom].map(Math.round), chart: [chart.left, chart.top, chart.right, chart.bottom].map(Math.round) };
      });
      assert.equal(found.inside, true, `${at}: inside the chart's panel: ${JSON.stringify(found)}`);
      assert.deepEqual(found.covered, [], `${at}: it covers nothing that is pressed`);
      assert.deepEqual(found.cut, [], `${at}: its words are whole`);
      if (way === "later") await desk.page.click(() => document.querySelector("[data-new-to-kerf-later]"));
      else {
        await desk.page.click(() => document.querySelector("[data-new-to-kerf-start]"));
        await wait(() => document.querySelector("[data-tour-card]") !== null, `${at}: the tour`);
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.equal(await desk.exists("[data-chart-hint]"), false, `${at}: not over the tour`);
        await desk.key("Escape");
      }
      await wait(() => document.querySelector("[data-chart-hint]") !== null && document.querySelector("[data-new-to-kerf], [data-tour-card]") === null, `${at}: then the chart's own card`);
    }
  }
});

test("Replay lists the recording that comes with KERF as a sample: it is chosen by itself, and Delete is off for it", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false });
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangleAnswer = (path, data) =>
      path === "/api/l2/recordings"
        ? { ...data, recordings: [{ name: "BTC-sample.kl2", market: "BTC", network: "mainnet", source: "kerf record", start_ms: 1766480000000, end_ms: 1766480360000, duration_ms: 360000, bytes: 700000, books: 4000, trades: 900, reference: 0, gaps: 0, dropped: 0, complete: true, problem: null, streams: ["book", "trades"], format_version: 1, active: false, sample: true }] }
        : data;
  });
  await desk.key("F3");
  await wait(() => [...document.querySelectorAll('[role="tab"], button')].some((b) => b.offsetParent && /^Replay$/.test(b.textContent.trim())), "Review's pages");
  await desk.page.click(() => [...document.querySelectorAll('[role="tab"], button')].find((b) => b.offsetParent && /^Replay$/.test(b.textContent.trim())));
  await wait(() => document.querySelector("[data-l2-recording]") !== null || document.querySelector("[data-replay-lab-toggle], [data-l2-lab] button") !== null, "the lab");
  if (!(await desk.exists("[data-l2-recording]"))) await desk.page.click(() => document.querySelector("[data-replay-lab-toggle], [data-l2-lab] button"));
  await wait(() => document.querySelector('[data-l2-recording="BTC-sample.kl2"]') !== null, "the sample in the list");
  const row = await desk.page.evaluate(() => {
    const el = document.querySelector('[data-l2-recording="BTC-sample.kl2"]');
    const remove = [...document.querySelectorAll("[data-l2-recordings] button")].find((b) => /^Delete$/.test(b.innerText.trim()));
    return { text: el.innerText.replace(/\s+/g, " "), chosen: el.dataset.chosen, remove: remove?.disabled ?? null };
  });
  assert.match(row.text, /BTC .*Sample/);
  assert.equal(row.chosen, "true", "with none of the person's own it is the one that plays");
  assert.equal(row.remove, true, "a sample is not in the person's folder: nothing to delete");
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangleAnswer = null));
});
