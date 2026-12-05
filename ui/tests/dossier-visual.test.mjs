// The Whale Dossier of X-Ray in a real browser, on the desk's simulated core: a click on a wallet in the tape (its taker, or its
// maker where the row has the room) or in WALLETS opens the dossier in place of the list, inside the X-Ray panel, which keeps its
// box and its header; it shows the positions with their exact liquidation price, its distance in percent and in price and the
// scale it stands on, the trades arriving after, what X-Ray saw and what the read cost; Esc or x closes it before the desk's
// hotkeys can take the key (the same Esc must not cancel orders); a link to another address replaces it; the watch and alert
// buttons send what they say; every state of the read has its words; at 1920x1080, 1536x864 and 1280x720, in CLASSIC and in a
// preset workspace. Mirror and Fade of a position (they fill in the Order Entry form) are in xray-tape-visual.test.mjs.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { VIEWPORTS, skip, sleep, startDesk } from "./desk-page.mjs";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("dossier");
});

after(async () => {
  await desk?.stop();
});

const XRAY = { "kerf.domView": "xray" };
const HLP = "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303";
const CARD = "[data-dossier]";
const seedWorkspace = (id, extra = {}) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { workspace: { v: 1, current: captureWorkspace(presetWorkspace(id)), name: null } } }), ...extra });

/** Runs the simulated clock until `check` (a function of the page) says yes: a dossier is read by the clock, not by a timer. */
async function until(check, what, { args = [], steps = 60 } = {}) {
  for (let i = 0; i < steps; i += 1) {
    if (await desk.page.evaluate(check, ...args)) return;
    await desk.run(4);
    await sleep(30);
  }
  assert.fail(`${what}: never happened`);
}

/** The X-Ray tape with rows on it, at a size. */
async function openTape({ width = 1920, height = 1080, prefs = XRAY, workspace = false } = {}) {
  await desk.open({ width, height, prefs, workspace });
  await desk.run(2400);
  // the clock is held, so a stalled page is nudged on by it between looks
  for (let i = 0; i < 20 && (await desk.page.evaluate(() => document.querySelectorAll("[data-xray-row]").length)) < 2; i += 1) {
    await desk.run(40);
    await sleep(250);
  }
  await desk.page.waitFor(() => document.querySelectorAll("[data-xray-row]").length >= 2, { what: "rows on the X-Ray tape" }).catch(async (error) => {
    const seen = await desk.page.evaluate(() => {
      const xray = window.__KERF_SANDBOX__.desk()?.xray;
      return { panel: document.querySelector("[data-xray]")?.innerText.slice(0, 240) ?? null, enabled: xray?.config?.enabled, stats: xray?.stats, errors: document.querySelectorAll("[role=alert]").length, view: localStorage.getItem("kerf.domView"), body: document.body.innerText.slice(0, 160) };
    });
    throw new Error(`${error.message}: ${JSON.stringify(seen)} ${JSON.stringify(desk.page.errors)}`);
  });
}

const cardWait = async (what = "the dossier card") => {
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-dossier]")), { what });
  // it slides in over the list for a moment: what is measured is measured in its place
  await desk.page.waitFor(() => !document.querySelector("[data-dossier]").getAnimations({ subtree: true }).some((a) => a.animationName === "toast-in"), { what: "the dossier to be in its place" });
};
const addressOfCard = () => desk.page.evaluate(() => document.querySelector("[data-dossier]")?.dataset.dossier ?? null);
const dossierAsks = () => desk.requests("/api/xray/dossier");
/** The words of an element as the page wrote them: innerText follows the stylesheet's uppercase. */
const textOf = (selector) => desk.page.evaluate((s) => (document.querySelector(s)?.textContent ?? "").split(/\s+/).filter(Boolean).join(" "), selector);

/** Opens the card of the first row's taker and runs the clock until the positions and the trades are in. */
async function openCard() {
  await desk.page.click(() => document.querySelector("[data-xray-who]"));
  await cardWait();
  await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready" && document.querySelectorAll("[data-dossier-fill]").length > 0, "the dossier and its trades");
}

test("a click on a wallet in the tape opens the dossier in place of the list: positions with the exact liquidation price, its distance and its scale, the trades after them, at three sizes", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await openTape({ width, height });
    assert.equal(await desk.exists(CARD), false, `${at}: no card before a click`);
    const who = await desk.page.evaluate(() => document.querySelector("[data-xray-who]").title.split("\n")[0]);
    const panelBefore = await desk.page.evaluate(() => {
      const r = document.querySelector("[data-xray]").getBoundingClientRect();
      return { l: r.left, t: r.top, w: r.width, h: r.height };
    });
    await desk.page.click(() => document.querySelector("[data-xray-who]"));
    await cardWait();
    assert.equal(await addressOfCard(), who, `${at}: the card is the address that was clicked`);
    // asked at once: the first answer is the read in progress, with its words
    await desk.page.waitFor(() => ["loading", "waiting", "ready", "asking"].includes(document.querySelector("[data-dossier]")?.dataset.dossierState), { what: "a state" });
    await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready", `${at}: the positions`);
    // the positions came first: while the trades are on their way the card says so
    await until(() => document.querySelectorAll("[data-dossier-fill]").length > 0, `${at}: the trades`);
    // it is in the place of the X-Ray list, inside the panel, edge to edge; the panel and its header did not move
    const box = await desk.page.evaluate(() => {
      const card = document.querySelector("[data-dossier]").getBoundingClientRect();
      const panel = document.querySelector("[data-xray]").getBoundingClientRect();
      const header = document.querySelector("[data-xray-header]").getBoundingClientRect();
      const body = document.querySelector("[data-xray-body]").getBoundingClientRect();
      const main = document.querySelector("main").getBoundingClientRect();
      return { card: { l: card.left, r: card.right, t: card.top, b: card.bottom, w: card.width }, panel: { l: panel.left, r: panel.right, t: panel.top, b: panel.bottom, w: panel.width, h: panel.height }, header: { b: header.bottom }, body: { l: body.left, r: body.right, t: body.top, b: body.bottom }, main: { l: main.left, r: main.right } };
    });
    assert.ok(box.card.l >= box.panel.l - 1 && box.card.r <= box.panel.r + 1 && box.card.t >= box.panel.t - 1 && box.card.b <= box.panel.b + 1, `${at}: the card is inside the X-Ray panel (${JSON.stringify(box)})`);
    assert.ok(Math.abs(box.card.l - box.body.l) <= 1 && Math.abs(box.card.r - box.body.r) <= 1 && Math.abs(box.card.t - box.body.t) <= 1 && Math.abs(box.card.b - box.body.b) <= 1, `${at}: in the place of the list: ${JSON.stringify(box)}`);
    assert.ok(box.card.t >= box.header.b - 1, `${at}: under the tape's header, which stays`);
    assert.ok(Math.abs(box.panel.w - panelBefore.w) <= 0.5 && Math.abs(box.panel.h - panelBefore.h) <= 0.5 && Math.abs(box.panel.l - panelBefore.l) <= 0.5 && Math.abs(box.panel.t - panelBefore.t) <= 0.5, `${at}: the panel kept its box`);
    // the header
    assert.equal(await textOf("[data-dossier-kind]"), "WALLET");
    assert.match(await desk.text("[data-dossier-value]"), /^\$[\d,]+$/);
    assert.match(await desk.text("[data-dossier-age]"), /^\d+ (s|min)$/);
    assert.equal(await textOf("[data-dossier-simulated]"), "simulated account", `${at}: the sandbox says the account is simulated`);
    assert.equal(await textOf("[data-dossier-name]"), await desk.page.evaluate((a) => `${a.slice(0, 6)}..${a.slice(-4)}`, who), `${at}: its short address`);
    assert.equal(await textOf("[data-dossier-back]"), "←Tape", `${at}: the way back is named`);
    // the totals and the positions: market, side, size, leverage, uPnL, the liquidation price with its scale, how far in percent and in price
    assert.match(await desk.text("[data-dossier-totals]"), /^Long \$[\d.]+[KM]? Short \$[\d.]+[KM]? Net [+-]?\$[\d.]+[KM]? uPnL [+-]?\$[\d.]+[KM]?$/);
    const positions = await desk.page.evaluate(() =>
      [...document.querySelectorAll("[data-dossier-position]")].map((row) => {
        const scale = row.querySelector("[data-liq-scale]");
        const track = scale?.getBoundingClientRect();
        const mark = row.querySelector("[data-liq-mark-tick]")?.getBoundingClientRect();
        return {
          coin: row.dataset.dossierPosition,
          text: row.innerText.replace(/\s+/g, " ").trim(),
          liq: row.querySelector("[data-dossier-liq]")?.dataset.dossierLiq,
          liqText: row.querySelector("[data-dossier-liq]")?.innerText.trim(),
          distance: row.querySelector("[data-dossier-distance]")?.innerText.replace(/\s+/g, " ").trim() ?? null,
          scale: scale ? { tone: scale.dataset.liqScale, mark: Number(scale.dataset.liqMark), entry: Number(scale.dataset.liqEntry), width: track.width, markAt: mark ? (mark.left + mark.width / 2 - track.left) / track.width : null } : null,
          title: row.querySelector("[data-dossier-liq]")?.title || row.querySelector("[data-dossier-liq]")?.parentElement.title || "",
          buttons: [...row.querySelectorAll("[data-dossier-follow]")].map((b) => b.textContent.trim()),
        };
      }),
    );
    assert.ok(positions.length >= 2 && positions.length <= 6, `${at}: ${positions.length} positions`);
    for (const row of positions) {
      assert.match(row.text, /^\S+ (LONG|SHORT) \$[\d,]+ \d+(\.\d)?x (cross|isolated) [+-]\$[\d.,KM]+ (liq [\d,.]+ entry [\d,.]+ [\d.]+% to liq( · [\d,.]+)?|no liq[^]*? entry [\d,.]+ mark [\d,.]+) mirror \(follow\) fade/i, `${at}: ${row.text}`);
      assert.deepEqual(row.buttons, ["Mirror (Follow)", "Fade"], `${at}: each position has its buttons`);
      if (row.liq === "none") {
        assert.equal(row.distance, null, "no distance without a price");
        assert.equal(row.scale, null, "no track without a price");
        assert.match(row.liqText, /^no liq (\(cross, well covered\)|price given)$/);
        assert.match(row.title, /gives no liquidation price/);
        continue;
      }
      // the track's colour is the distance's: red under 3 %, amber under 10 %
      const away = Number(/^([\d.]+)%/.exec(row.distance)[1]);
      assert.equal(row.liq, away < 3 ? "red" : away < 10 ? "amber" : "ok", `${at}: ${row.coin} at ${away}% is ${row.liq}`);
      assert.equal(row.scale.tone, row.liq);
      assert.ok(row.scale.width > 60, `${at}: a track you can read: ${row.scale.width}px`);
      // the marker stands where the geometry says: its share of the track
      assert.ok(row.scale.mark >= 0 && row.scale.mark <= 1 && row.scale.entry >= 0 && row.scale.entry <= 1, "marks on the track");
      assert.ok(Math.abs(row.scale.markAt - row.scale.mark) < 0.06, `${at}: the mark is drawn at ${row.scale.markAt} of the track, not ${row.scale.mark}`);
      assert.match(row.title, /^liquidated at [\d,.]+: \d+\.\d% (below|above) the mark( \([\d,.]+ in price\))?/);
    }
    assert.ok(positions.some((p) => p.liq === "red" || p.liq === "amber"), `${at}: some liquidation prices are close to the mark`);
    const sizes = positions.map((p) => Number(/\$([\d,]+)/.exec(p.text)[1].replace(/,/g, "")));
    assert.deepEqual(sizes, [...sizes].sort((a, b) => b - a), `${at}: the largest position first`);
    // the trades: time, market, direction, price, size, realized P&L; "more in the last 24 h"
    assert.equal(await desk.count("[data-dossier-fill]"), 60, `${at}: 60 trades`);
    assert.equal(await desk.text("[data-dossier-more]"), "more in the last 24 h");
    const trade = await desk.page.evaluate(() => document.querySelector("[data-dossier-fill]").innerText.replace(/\s+/g, " ").trim());
    assert.match(trade, /^\d\d:\d\d \S+ (Open|Close|Liquidated|Long|Short)[\w >]* [\d,.]+ \$[\d.,]+[KM]? ([+-]\$[\d.,KM]+|—)$/, `${at}: ${trade}`);
    // the footer: what the read cost of the budget
    assert.match(await desk.text("[data-dossier-footer]"), /^cost \d+ weight of the 240 a minute X-Ray may use/);
    await desk.probe(`${at} · dossier`, CARD);
    // it scrolls inside: the trades are longer than the card
    assert.ok(await desk.page.evaluate(() => { const body = document.querySelector("[data-dossier-body]"); return body.scrollHeight > body.clientHeight; }), `${at}: the body scrolls inside the card`);
  }
});

test("Esc and x close the card; a field keeps its own keys; a click on another address replaces it; the card says the address on a click of the maker too", { skip }, async () => {
  await openTape();
  await openCard();
  const first = await addressOfCard();
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-dossier]"), { what: "Esc to close the card" });
  // x closes it too
  await openCard();
  await desk.key("x");
  await desk.page.waitFor(() => !document.querySelector("[data-dossier]"), { what: "x to close the card" });
  // the close button, and Shift+X is not x
  await openCard();
  await desk.key("x", { modifiers: 8 });
  assert.equal(await desk.exists(CARD), true, "Shift+X is not x");
  await desk.page.click(() => document.querySelector("[data-dossier-close]"));
  await desk.page.waitFor(() => !document.querySelector("[data-dossier]"), { what: "the close button" });
  // in the name field: x is typed, Esc leaves the field, a second Esc closes the card
  await openCard();
  await desk.page.click(() => document.querySelector("[data-dossier-label]"));
  await desk.page.cdp("Input.insertText", { text: "x" });
  await desk.frame();
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-dossier-label]").value), "x");
  assert.equal(await desk.exists(CARD), true, "typing an x in a field closes nothing");
  await desk.key("Escape");
  assert.equal(await desk.exists(CARD), true, "the first Esc leaves the field");
  assert.equal(await desk.page.evaluate(() => document.activeElement?.tagName), "BODY");
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-dossier]"), { what: "the second Esc" });
  assert.ok(first, "an address was clicked first");
  assert.deepEqual(desk.page.errors, []);
});

test("the other side of an order is an address like any other: on a row with the room (a wide panel) its button comes in on hover and opens that account's dossier", { skip }, async () => {
  await openTape({ prefs: seedWorkspace("orderflow", { "kerf.domView": "xray" }), workspace: true });
  await desk.page.waitFor(() => document.querySelectorAll("[data-xray-who]").length >= 4, { what: "rows" });
  const wide = await desk.page.evaluate(() => document.querySelector("[data-xray]").getBoundingClientRect().width);
  assert.ok(wide >= 450, `the ORDERFLOW panel is wide enough for the other side: ${wide}px`);
  const target = await desk.page.evaluate(() => {
    const row = [...document.querySelectorAll("[data-xray-row]")].find((r) => r.querySelector("[data-xray-maker]"));
    return { id: Number(row.dataset.xrayRow), taker: row.querySelector("[data-xray-who]").title.split("\n")[0], maker: row.querySelector("[data-xray-maker]").title.split("\n")[0].split(": ").pop() };
  });
  assert.ok(target.maker && target.maker !== target.taker, "a row names its largest account on the other side");
  const spot = await desk.page.evaluate((id) => {
    const r = document.querySelector(`[data-xray-row="${id}"] [data-xray-size]`).getBoundingClientRect();
    return { x: r.left + 10, y: r.top + r.height / 2 };
  }, target.id);
  await desk.page.mouse("mouseMoved", spot.x, spot.y);
  await desk.page.waitFor((id) => getComputedStyle(document.querySelector(`[data-xray-row="${id}"] [data-xray-maker]`)).visibility === "visible", { args: [target.id], what: "the other side's button to come in" });
  await desk.page.click((id) => document.querySelector(`[data-xray-row="${id}"] [data-xray-maker]`), target.id);
  await cardWait("the card of the maker");
  assert.equal(await addressOfCard(), target.maker);
  await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready", "the maker's dossier");
  assert.ok((await desk.count("[data-dossier-position]")) >= 2, "the maker holds positions");
  assert.deepEqual(desk.page.errors, []);
});

test("a link to another address replaces the card: one dossier at a time, and the way back goes to the list, not to the first dossier", { skip }, async () => {
  await openTape({ prefs: seedWorkspace("orderflow", { "kerf.domView": "xray" }), workspace: true });
  await desk.page.waitFor(() => document.querySelectorAll("[data-xray-who]").length >= 4, { what: "rows" });
  await desk.post("/api/xray/watch", { address: HLP, label: "HLP", kind: "vault" });
  await desk.run(1200);
  const row = await desk.page.evaluate(() => {
    const x = window.__KERF_SANDBOX__.desk().xray;
    return x.orderNow(x.accounts.find((a) => a.role === "member").address, "HYPE", 450_000, true);
  });
  await desk.run(4);
  await desk.page.click((id) => document.querySelector(`[data-xray-row="${id}"] [data-xray-who]`), row);
  await cardWait();
  const member = await addressOfCard();
  await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready", "the member's dossier");
  assert.equal(await textOf("[data-dossier-kind]"), "VAULT MEMBER");
  await desk.page.click(() => [...document.querySelectorAll("[data-dossier] button")].find((b) => /^member of the vault/i.test(b.textContent.trim())));
  await desk.page.waitFor((a) => document.querySelector("[data-dossier]")?.dataset.dossier === a, { args: [HLP], what: "the card to change address" });
  assert.equal(await desk.count(CARD), 1, "one card at a time");
  assert.notEqual(await addressOfCard(), member);
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-dossier]"), { what: "Esc closes the card that replaced it" });
  assert.equal(await desk.exists("[data-xray-row]"), true, "the list is back");
  assert.deepEqual(desk.page.errors, []);
});

test("Esc with the execution hotkeys on closes the card and cancels no order: the key is the card's while it is open", { skip }, async () => {
  await openTape({ prefs: { ...XRAY, "kerf.hotkeys": "on" } });
  await desk.clearRequests();
  await openCard();
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-dossier]"), { what: "Esc to close the card" });
  assert.deepEqual(await desk.requests("/api/cancel-market"), [], "no cancel was sent");
  // v1.1.3: with no card open Esc cancels nothing either (it is no order key any more)
  await desk.key("Escape");
  await desk.frame();
  assert.deepEqual(await desk.requests("/api/cancel-market"), [], "Esc with nothing open cancels no order");
  // a dialog on top has the key: the card stays
  await openCard();
  await desk.page.evaluate(() => {
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    dialog.id = "probe-dialog";
    document.body.append(dialog);
  });
  await desk.key("Escape");
  assert.equal(await desk.exists(CARD), true, "a dialog is open: Esc is its");
  await desk.page.evaluate(() => document.getElementById("probe-dialog").remove());
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-dossier]"), { what: "Esc once the dialog is gone" });
});

test("+ Watchlist sends the card's name and becomes Watching; again it takes the account off; the wallets list follows", { skip }, async () => {
  await openTape();
  await openCard();
  const address = await addressOfCard();
  assert.equal(await textOf("[data-dossier-watch]"), "+ Watchlist");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-dossier-watch]").getAttribute("aria-pressed")), "false");
  await desk.typeInto("[data-dossier-label]", "Big HYPE whale");
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-dossier-watch]"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/xray/watch"), { what: "the watch request" });
  const [sent] = await desk.requests("/api/xray/watch");
  assert.deepEqual(sent.body, { address, label: "Big HYPE whale", kind: "whale" });
  assert.equal(sent.ok, true, sent.error);
  await until(() => document.querySelector("[data-dossier-watch]").textContent === "Watching", "the button to say Watching");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-dossier-watch]").getAttribute("aria-pressed")), "true");
  // the name is the account's on the watch list and on its card
  assert.equal(await textOf("[data-dossier-name]"), "Big HYPE whale");
  assert.equal(await desk.page.evaluate((a) => window.__KERF_SANDBOX__.desk().xray.config.watch.find((w) => w.address === a.toLowerCase())?.label, address), "Big HYPE whale", "the watch list has it");
  // again: it comes off the list
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-dossier-watch]"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/xray/watch"), { what: "the unwatch request" });
  assert.deepEqual((await desk.requests("/api/xray/watch"))[0].body, { address, label: "Big HYPE whale", kind: "whale", remove: true });
  await until(() => document.querySelector("[data-dossier-watch]").textContent === "+ Watchlist", "the button to say + Watchlist again");
  assert.deepEqual(desk.page.errors, []);
});

test("Alert next trade arms the alert (an unwatched account joins the watch list), and it fires once, with the signal sound, on the account's next print; the button follows", { skip }, async () => {
  await openTape();
  await openCard();
  const address = await addressOfCard();
  assert.equal(await textOf("[data-dossier-alert]"), "Alert next trade");
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-dossier-alert]").title), /on the markets X-Ray follows/);
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-dossier-alert]"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/xray/alert-next"), { what: "the alert request" });
  const [sent] = await desk.requests("/api/xray/alert-next");
  assert.deepEqual(sent.body, { address, on: true, label: "" });
  assert.equal(sent.ok, true, sent.error);
  await until(() => document.querySelector("[data-dossier-alert]").textContent === "Alert armed" && document.querySelector("[data-dossier-watch]").textContent === "Watching", "Alert armed, and Watching");
  // the account's next print on a market X-Ray follows: one alert, with the signal sound
  const before = (await desk.state()).alerts.length;
  await until(() => /just traded/.test(document.body.innerText), "the alert to fire", { steps: 400 });
  const alerts = (await desk.state()).alerts.filter((a) => / just traded: /.test(a.message));
  assert.equal(alerts.length, 1, "announced once");
  assert.equal(alerts[0].sound, "signal");
  assert.match(alerts[0].message, /^0x[0-9a-f]{4}\.\.[0-9a-f]{4} just traded: (BUY|SELL) [\d.]+ \S+ @ [\d.]+ \(\$\d+\) as (taker|maker)$/);
  assert.equal((await desk.state()).alerts.length, before + 1);
  const toast = await desk.page.evaluate(() => [...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText.replace(/\s+/g, " ")).find((t) => /just traded/.test(t)));
  assert.match(toast, /^X-RAY · (\w+ · )?\d\d:\d\d:\d\d 0x[0-9a-f]{4}\.\.[0-9a-f]{4} just traded:/i, "the caption says X-Ray, not an extension rule");
  // the flag cleared itself: the button is the question again, and it stays that way
  await until(() => document.querySelector("[data-dossier-alert]").textContent === "Alert next trade", "the button to follow the flag");
  await desk.run(2000);
  assert.equal((await desk.state()).alerts.filter((a) => / just traded: /.test(a.message)).length, 1, "it does not fire again");
  assert.deepEqual(desk.page.errors, []);
});

test("Mirror and Fade are on every position row, and each says in its tooltip whose position it follows and that nothing is sent", { skip }, async () => {
  await openTape();
  await openCard();
  const rows = await desk.page.evaluate(() => [...document.querySelectorAll("[data-dossier-position]")].map((p) => ({ coin: p.dataset.dossierPosition, long: /\bLONG\b/.test(p.innerText), titles: [...p.querySelectorAll("[data-dossier-follow]")].map((b) => b.title), off: [...p.querySelectorAll("[data-dossier-follow]")].map((b) => b.disabled) })));
  assert.ok(rows.length >= 2);
  for (const row of rows) {
    assert.deepEqual(row.off, [false, false], `${row.coin}: on`);
    assert.match(row.titles[0], new RegExp(`^Mirror \\(Follow\\): the account is ${row.long ? "long" : "short"} .*, so this sets the Order Entry form to ${row.long ? "BUY" : "SELL"} `));
    assert.match(row.titles[1], new RegExp(`^Fade: the account is ${row.long ? "long" : "short"} .*, so this sets the Order Entry form to ${row.long ? "SELL" : "BUY"} `));
    assert.ok(row.titles.every((t) => /Nothing is sent: review the form and press START\.$/.test(t)));
  }
  assert.deepEqual(desk.page.errors, []);
});

test("every state of the read has its words: waiting with the seconds (and asked again), failed with the reasons, none, Refresh asks again, a refusal that says in a moment is retried", { skip }, async () => {
  await openTape();
  await desk.page.click(() => document.querySelector("[data-xray-who]"));
  await cardWait();
  await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready", "the dossier");
  const address = await addressOfCard();
  const rewrite = (source) => desk.page.evaluate((code) => { window.__KERF_SANDBOX__.mangleAnswer = new Function("path", "data", `return path === "/api/xray/dossier" ? (${code}) : undefined;`); }, source);
  // waiting for room in the budget: the seconds, and the card asks again by itself
  // the answer is rewritten before Refresh asks: the real one cannot win the race and end the card's polling
  await rewrite(`({ address: data.address, state: "waiting", retry_ms: 3200, errors: [], budget: data.budget, dossier: null })`);
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-dossier-refresh]"));
  await desk.page.waitFor(() => /Waiting for room in X-Ray's request budget, about 4 s\./.test(document.querySelector("[data-dossier-status]")?.innerText ?? ""), { what: "the waiting words", timeout: 8000 });
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.filter((r) => r.path === "/api/xray/dossier").length >= 3, { what: "the card to ask again while it waits", timeout: 12_000 });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-dossier-status]").dataset.dossierStatus), "busy");
  // failed: the reasons, and no more asks
  await rewrite(`({ address: data.address, state: "failed", retry_ms: null, errors: ["main: Hyperliquid answered 429", "xyz: no answer within 10 s"], budget: data.budget, dossier: null })`);
  await desk.page.waitFor(() => /The positions could not be read: main: Hyperliquid answered 429; xyz: no answer within 10 s/.test(document.querySelector("[data-dossier-status]")?.innerText ?? ""), { what: "the failure", timeout: 8000 });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-dossier-status]").dataset.dossierStatus), "error");
  const asked = (await dossierAsks()).length;
  await sleep(1_800);
  assert.equal((await dossierAsks()).length, asked, "a failed read is not asked again: Refresh does that");
  // none: the desk keeps no dossier
  await rewrite(`({ address: data.address, state: "none", retry_ms: null, errors: [], budget: data.budget, dossier: null })`);
  await desk.page.click(() => document.querySelector("[data-dossier-refresh]"));
  await desk.page.waitFor(() => /The desk keeps no dossier of this account: press Refresh to read it\./.test(document.querySelector("[data-dossier-status]")?.innerText ?? ""), { what: "the none words" });
  // Refresh sends refresh: true
  await desk.page.evaluate(() => { window.__KERF_SANDBOX__.mangleAnswer = null; });
  await desk.clearRequests();
  await desk.page.click(() => document.querySelector("[data-dossier-refresh]"));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/xray/dossier"), { what: "the refresh" });
  assert.deepEqual((await dossierAsks())[0].body, { address, refresh: true });
  // the positions and the trades are both in: a dossier whose trades are on their way is still one of the four being read
  await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready" && document.querySelector("[data-dossier-trades-state]") === null, "the dossier read again, with its trades");
  // four dossiers are being read: the fifth is refused and the card asks again until there is room
  await desk.key("Escape");
  const strangers = Array.from({ length: 4 }, (_, i) => `0x${"0".repeat(36)}b0${String(i).padStart(2, "0")}`.slice(0, 42));
  for (const stranger of strangers) await desk.post("/api/xray/dossier", { address: stranger });
  // an account whose dossier is not the one just read (that one is kept for a minute and is not read again)
  await desk.page.click((a) => [...document.querySelectorAll("[data-xray-who]")].find((el) => el.title.split(String.fromCharCode(10))[0] !== a), address);
  await cardWait();
  await desk.page.waitFor(() => /4 dossiers are being read already: this one in a moment/.test(document.querySelector("[data-dossier-status]")?.innerText ?? ""), { what: "the refusal in the card" });
  await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready" && document.querySelector("[data-dossier-status]") === null, "the dossier once there was room", { steps: 200 });
  assert.deepEqual(desk.page.errors, []);
});

test("the card in a preset workspace: ORDERFLOW's X-Ray panel under the DOM, and SCALPER's, at three sizes: inside its panel, nothing overflows", { skip }, async () => {
  for (const preset of ["orderflow", "scalper"]) {
    for (const [width, height] of VIEWPORTS) {
      const at = `${preset} ${width}x${height}`;
      await desk.open({ width, height, workspace: true, prefs: seedWorkspace(preset) });
      await desk.run(2400);
      // SCALPER's X-Ray panel starts on its tape: the panel's own switch shows X-Ray
      if (preset === "scalper") await desk.page.click(() => document.querySelector('[data-xray-panel] button[aria-pressed="false"]') ?? document.querySelector("[data-xray-panel] button"));
      await desk.page.waitFor(() => document.querySelectorAll("[data-xray-row]").length >= 2, { what: `${at}: rows on the X-Ray tape` });
      const frame = await desk.page.evaluate(() => {
        const r = document.querySelector("[data-xray]").closest("[data-ws-frame]").getBoundingClientRect();
        return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width };
      });
      await desk.page.click(() => document.querySelector("[data-xray-who]"));
      await cardWait(`${at}: the card`);
      await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready", `${at}: the dossier`);
      const card = await desk.page.evaluate(() => {
        const r = document.querySelector("[data-dossier]").getBoundingClientRect();
        return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width };
      });
      assert.ok(card.l >= frame.l - 1 && card.r <= frame.r + 1 && card.t >= frame.t - 1 && card.b <= frame.b + 1, `${at}: the card is inside its panel: ${JSON.stringify({ card, frame })}`);
      assert.ok(card.w <= frame.w + 1, `${at}: ${card.w}px wide in a panel of ${frame.w}px`);
      await desk.probe(`${at} · card`, CARD);
      await desk.key("Escape");
      await desk.page.waitFor(() => !document.querySelector("[data-dossier]"), { what: `${at}: Esc` });
    }
  }
});
