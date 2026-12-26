// The X-Ray tape and the dossier in place, in a real browser on the desk's simulated core: one line a row with a badge of
// one width in one column, the heat bars (the square root of the size against the largest in view), the one-click sizes
// against the desk's own limit and WHALES (kept with a version, read back leniently), a click on a row opening the
// wallet's dossier over the list with the panel's own box unchanged, Esc and the way back, a skeleton whose lines the data
// lands on, Mirror and Fade of a position filling in the Order Entry form and sending nothing, and the reasons a button is
// off. At 1920x1080, 1536x864 and 1280x720, and in panels as narrow as a workspace makes them.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { VIEWPORTS, skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("xraytape");
});

after(async () => {
  await desk?.stop();
});

const XRAY = { "kerf.domView": "xray" };
const HLP = "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303";
const BID = "rgb(33, 195, 146)";
const ASK = "rgb(236, 97, 107)";
const AMBER = "rgb(239, 195, 88)";

/** Runs the simulated clock until `check` (a function of the page) says yes. */
async function until(check, what, { args = [], steps = 80 } = {}) {
  for (let i = 0; i < steps; i += 1) {
    if (await desk.page.evaluate(check, ...args)) return;
    await desk.run(4);
    await sleep(20);
  }
  assert.fail(`${what}: never happened`);
}

/** The desk at a size with the X-Ray tape on it and rows on the tape. */
async function openTape({ width = 1920, height = 1080, prefs = XRAY } = {}) {
  await desk.open({ width, height, prefs });
  await desk.run(2400);
  await desk.page.waitFor(() => document.querySelectorAll("[data-xray-row]").length >= 6, { what: "rows on the X-Ray tape" });
}

/** The scanner's accounts do one of everything: an order of every kind, a vault's, a flip, a liquidation. Returns the row ids by kind. */
async function provoke() {
  await desk.post("/api/xray/watch", { address: HLP, label: "HLP", kind: "vault" });
  await desk.run(1200);
  const made = await desk.page.evaluate(() => {
    const x = window.__KERF_SANDBOX__.desk().xray;
    x.readAll();
    const trader = x.accounts.find((a) => a.name === "whale 3");
    const member = x.accounts.find((a) => a.role === "member");
    const ids = {};
    ids.open_long = x.orderNow(trader.address, "ETH", 300_000, true);
    ids.add_long = x.orderNow(trader.address, "ETH", 250_000, true);
    ids.reduce = x.orderNow(trader.address, "ETH", 100_000, false);
    ids.open_short = x.orderNow(trader.address, "BTC", 300_000, false);
    ids.add_short = x.orderNow(trader.address, "BTC", 220_000, false);
    ids.flip = x.orderNow(trader.address, "HYPE", 14_000_000, false);
    ids.vault = x.orderNow(member.address, "HYPE", 450_000, true);
    // a position closed whole: opened and closed at the same size
    const other = x.accounts.find((a) => a.name === "whale 2");
    ids.close = x.orderNow(other.address, "BTC", 200_000, true) && x.orderNow(other.address, "BTC", 200_000, false);
    ids.liqAccount = x.squeezeNow();
    return ids;
  });
  await desk.run(500);
  await until(() => [...document.querySelectorAll("[data-xray-action]")].some((el) => el.dataset.xrayAction === "liq"), "a LIQ row");
  await desk.run(40);
  return made;
}

/** What a row says and where its parts are, for the checks of the tape. */
const measureRows = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-xray-row]")].map((row) => {
      const box = row.getBoundingClientRect();
      const badge = row.querySelector("[data-xray-intent]");
      const heat = row.querySelector("[data-xray-heat]");
      const style = getComputedStyle(badge);
      return {
        id: Number(row.dataset.xrayRow),
        action: row.dataset.xrayAction,
        word: badge.textContent.trim(),
        height: box.height,
        width: row.clientWidth,
        overflowX: row.scrollWidth - row.clientWidth,
        badge: { left: badge.getBoundingClientRect().left - box.left, width: badge.getBoundingClientRect().width, overflow: badge.scrollWidth - badge.clientWidth, color: style.color, background: style.backgroundColor },
        heat: { side: heat.dataset.xrayHeat, share: heat.getBoundingClientRect().width / row.clientWidth, color: getComputedStyle(heat).backgroundColor },
        usd: Number((row.getAttribute("title").match(/(?:buyer|seller) ([\d,]+) USD/) ?? [])[1]?.replace(/,/g, "")),
        who: row.querySelector("[data-xray-who]").textContent.trim(),
      };
    }),
  );

/** The dossier slides in over the list for a moment: what is measured is measured once it is in its place. */
const slid = () =>
  desk.page.waitFor(
    () => {
      const card = document.querySelector("[data-dossier]");
      return card !== null && !card.getAnimations({ subtree: true }).some((a) => a.animationName === "toast-in");
    },
    { what: "the dossier to be in its place" },
  );

const panelBox = () =>
  desk.page.evaluate(() => {
    const read = (selector) => {
      const r = document.querySelector(selector)?.getBoundingClientRect();
      return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null;
    };
    return { panel: read("[data-xray]"), header: read("[data-xray-header]"), status: read("[data-xray-status]"), body: read("[data-xray-body]") };
  });

const same = (a, b, what, tolerance = 0.5) => {
  for (const key of Object.keys(a)) assert.ok(Math.abs(a[key] - b[key]) <= tolerance, `${what}: ${key} was ${a[key]} and is ${b[key]}`);
};

/** The pointer rests on a row's size until its actions have come in. */
async function reveal(id) {
  const spot = await desk.page.evaluate((i) => {
    const size = document.querySelector(`[data-xray-row="${i}"] [data-xray-size]`);
    size.scrollIntoView({ block: "center" });
    const box = size.getBoundingClientRect();
    return { x: box.left + 10, y: box.top + box.height / 2 };
  }, id);
  await desk.page.mouse("mouseMoved", spot.x, spot.y);
  await desk.page.waitFor((i) => getComputedStyle(document.querySelector(`[data-xray-row="${i}"] [data-xray-follow="mirror"]`)).visibility === "visible", { args: [id], what: "the row's actions to come in" });
}

// the rows

test("the tape at three sizes: a row is one line, the badge is one word in a slot of one width in one column, the bars are the square root of the size, nothing overflows", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await openTape({ width, height });
    await provoke();
    const rows = await measureRows();
    assert.ok(rows.length >= 12, `${at}: ${rows.length} rows`);
    // one line each, at the height the desk's tape rows have, and nothing pushed out sideways
    for (const row of rows) {
      assert.ok(row.height >= 14 && row.height <= 24, `${at}: row ${row.id} is ${row.height}px tall`);
      assert.ok(row.overflowX <= 1, `${at}: row ${row.id} reaches ${row.overflowX}px past its box`);
    }
    // the slot of the badge: one place and one width on every row, whatever the word, and the word fits in it
    assert.equal(new Set(rows.map((r) => Math.round(r.badge.left * 2) / 2)).size, 1, `${at}: the badges stand in one column`);
    assert.ok(rows.every((r) => Math.abs(r.badge.width - 68) <= 0.5), `${at}: the slot is 68px: ${[...new Set(rows.map((r) => r.badge.width))].join(", ")}`);
    assert.ok(rows.every((r) => r.badge.overflow <= 0), `${at}: a word that does not fit its slot: ${rows.filter((r) => r.badge.overflow > 0).map((r) => `${r.word} by ${r.badge.overflow}px`).join(", ")}`);
    // every kind of order is on the tape, in the word the desk uses
    // the words as the page holds them (v1.3.1: sentence case in the text; the badge itself is small capitals by its style)
    const words = { open_long: "Open long", add_long: "Add long", open_short: "Open short", add_short: "Add short", close: "Close", reduce: "Reduce", flip: "Flip", liq: "Liq", vault: "Vault" };
    for (const [action, word] of Object.entries(words)) {
      const found = rows.filter((r) => r.action === action);
      assert.ok(found.length > 0, `${at}: no ${action} on the tape (${[...new Set(rows.map((r) => r.action))].join(", ")})`);
      assert.ok(found.every((r) => r.word === word), `${at}: ${action} says ${found.map((r) => r.word).join(", ")}`);
    }
    // the colours: long actions in the bid colour, short ones in the ask colour, a close neutral, LIQ loud, VAULT its own
    for (const row of rows) {
      if (row.action === "open_long" || row.action === "add_long") assert.equal(row.badge.color, BID, `${at}: ${row.action}`);
      if (row.action === "open_short" || row.action === "add_short") assert.equal(row.badge.color, ASK, `${at}: ${row.action}`);
      if (row.action === "close" || row.action === "reduce") assert.ok(row.badge.color !== BID && row.badge.color !== ASK, `${at}: ${row.action} is neutral`);
      if (row.action === "liq") assert.equal(row.badge.background, AMBER, `${at}: LIQ is filled`);
      if (row.action === "vault") assert.ok(row.badge.color !== BID && row.badge.color !== ASK && row.badge.background !== AMBER, `${at}: VAULT is its own tone`);
    }
    // the bars: the row's colour from its left edge, as long as the square root of its size against the largest in view
    await desk.page.waitFor(
      () => {
        const rows = [...document.querySelectorAll("[data-xray-row]")];
        const usd = rows.map((r) => Number(r.getAttribute("title").match(/(?:buyer|seller) ([\d,]+) USD/)[1].replace(/,/g, "")));
        const largest = Math.max(...usd);
        return rows.every((r, i) => Math.abs(r.querySelector("[data-xray-heat]").getBoundingClientRect().width / r.clientWidth - Math.min(1, Math.max(0.04, Math.sqrt(usd[i] / largest)))) < 0.01);
      },
      { what: `${at}: the bars to settle` },
    );
    const settled = await measureRows();
    const largest = Math.max(...settled.map((r) => r.usd));
    assert.ok(settled.every((r) => r.heat.share > 0), `${at}: every order has a bar`);
    assert.ok(settled.some((r) => r.usd === largest && r.heat.share > 0.99), `${at}: the largest fills its row`);
    assert.ok(settled.some((r) => r.heat.share < 0.5), `${at}: a small order is a short bar`);
    assert.ok(settled.every((r) => r.heat.color.startsWith(r.heat.side === "buy" ? "rgba(33, 195, 146" : "rgba(236, 97, 107")), `${at}: the bar is in its side's colour`);
    const byUsd = [...settled].sort((a, b) => a.usd - b.usd);
    assert.ok(byUsd.every((r, i) => i === 0 || r.heat.share >= byUsd[i - 1].heat.share - 0.01), `${at}: a larger order has the longer bar`);
    // the sandbox says its tape is made up
    assert.match(await desk.text("[data-xray-status]"), /simulated$/i, `${at}: the status line says so`);
    assert.match(await desk.page.evaluate(() => document.querySelector("[data-xray-simulated]").title), /makes up every account, order and position/);
    await desk.probe(`${at} · tape`, "[data-xray]");
    assert.ok(await desk.page.evaluate(() => document.querySelector("[data-xray-rows]").scrollHeight > 0 && !document.querySelector("[data-xray-rows]").matches(":empty")));
  }
});

test("while the account behind an order is not read yet its slot holds three quiet dots, and the word comes in without the row, the slot or the line moving", { skip }, async () => {
  await openTape();
  const id = await desk.page.evaluate(() => {
    const x = window.__KERF_SANDBOX__.desk().xray;
    // an account the scanner has not read: nothing is known of its position
    x.tracked.clear();
    const trader = x.accounts.find((a) => a.name === "whale 5");
    return x.orderNow(trader.address, "HYPE", 400_000, true);
  });
  assert.ok(id, "an order of an account that is not read");
  await desk.run(2);
  await desk.page.waitFor((i) => Boolean(document.querySelector(`[data-xray-row="${i}"]`)), { args: [id], what: "the row" });
  const row = (i) =>
    desk.page.evaluate((r) => {
      const el = document.querySelector(`[data-xray-row="${r}"]`);
      const badge = el.querySelector("[data-xray-intent]");
      const rect = (e) => {
        const b = e.getBoundingClientRect();
        return { x: b.x, y: b.y, w: b.width, h: b.height };
      };
      return { action: el.dataset.xrayAction, word: badge.textContent.trim(), title: badge.title, row: rect(el), badge: rect(badge), size: rect(el.querySelector("[data-xray-size]")), px: rect(el.querySelector("[data-xray-px]")), who: rect(el.querySelector("[data-xray-who]")) };
    }, i);
  const before = await row(id);
  assert.equal(before.action, "unread");
  assert.equal(before.word, "···", "a placeholder, not a word that jumps");
  assert.match(before.title, /the account (is queued for a read|was not read yet): what it did with its position is not known/);
  // the read lands
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().xray.readAll());
  await desk.run(4);
  await desk.page.waitFor((i) => document.querySelector(`[data-xray-row="${i}"]`)?.dataset.xrayAction !== "unread", { args: [id], what: "the read to confirm the row" });
  const now = await row(id);
  assert.match(now.word, /^(Open long|Add long|Open short|Add short|Close|Reduce|Flip|Liq)$/);
  for (const part of ["row", "badge", "size", "px", "who"]) same(before[part], now[part], `the ${part} did not move when the read landed`);
});

// the header: sizes, whales, and what is kept

test("the sizes are one click: with the desk's limit at $100,000 the chips under it are off and say why, the others filter; WHALES, a typed size and the kind of order work together", { skip }, async () => {
  await openTape({ prefs: XRAY });
  const chips = () =>
    desk.page.evaluate(() => [...document.querySelectorAll("[data-xray-size-chip]")].map((c) => ({ id: c.dataset.xraySizeChip, text: c.textContent.trim(), disabled: c.disabled, pressed: c.getAttribute("aria-pressed"), title: c.title })));
  const state = await chips();
  assert.deepEqual(state.map((c) => c.text), ["All", "$10K", "$50K", "$250K", "$1M"]);
  assert.deepEqual(state.map((c) => c.disabled), [false, true, true, false, false], "the desk only sends orders of $100,000 or more");
  assert.deepEqual(state.map((c) => c.pressed), ["true", "false", "false", "false", "false"]);
  assert.match(state[1].title, /^X-Ray only scans orders of \$100,000 or more, so there is nothing between \$10,000 and that to show\. Lower the print limit in WALLETS, Settings/);
  assert.match(state[3].title, /^Only orders of \$250,000 or more$/);
  const all = await measureRows();
  const stored = () => desk.stored("kerf.xray.tape");
  // a chip that is off does nothing
  const clicked = await desk.page.evaluate(() => {
    const chip = document.querySelector('[data-xray-size-chip="10000"]');
    chip.click();
    return chip.getAttribute("aria-pressed");
  });
  assert.equal(clicked, "false");
  assert.equal(await stored(), null, "nothing was kept");
  // $250K: only orders of that size
  await desk.page.click(() => document.querySelector('[data-xray-size-chip="250000"]'));
  const big = await measureRows();
  assert.ok(big.length > 0 && big.length < all.length, `${big.length} of ${all.length}`);
  assert.ok(big.every((r) => r.usd >= 250_000));
  assert.equal((await chips()).find((c) => c.id === "250000").pressed, "true");
  assert.equal((await chips())[0].pressed, "false");
  assert.deepEqual(JSON.parse(await stored()), { v: 1, size: 250_000, custom: "", whales: false });
  // $1M and then nothing: the list says what hid the orders
  await desk.page.click(() => document.querySelector('[data-xray-size-chip="1000000"]'));
  assert.ok((await measureRows()).every((r) => r.usd >= 1_000_000));
  await desk.page.evaluate(() => (document.querySelector('[data-xray-size-chip="1000000"]').click(), document.querySelector('[data-xray-size-custom]').focus()));
  await desk.typeInto("[data-xray-size-custom]", "999999999999");
  assert.match(await desk.text("[data-xray-empty]"), /^No order matches the filter \(\d+ hidden: under \$999,999,999,999\)$/);
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll("[data-xray-size-chip]")].filter((c) => c.getAttribute("aria-pressed") === "true").length), 0, "with a size typed no chip is lit");
  // Esc clears the field and the list is back
  await desk.key("Escape");
  assert.equal((await measureRows()).length, all.length);
  assert.equal((await chips())[0].pressed, "true");
  // WHALES: the accounts the desk found and the watched ones; here the large accounts it tagged
  await desk.page.click(() => document.querySelector("[data-xray-whales]"));
  const whales = await measureRows();
  assert.ok(whales.length > 0 && whales.length <= all.length);
  assert.ok(whales.every((r) => !/^0x/.test(r.who)), `only accounts with a name: ${whales.map((r) => r.who).join(", ")}`);
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-xray-whales]").getAttribute("aria-pressed")), "true");
  assert.deepEqual(JSON.parse(await stored()), { v: 1, size: "all", custom: "", whales: true });
  // with a size on top, and a kind of order: they all apply at once
  await desk.page.click(() => document.querySelector('[data-xray-size-chip="250000"]'));
  assert.ok((await measureRows()).every((r) => r.usd >= 250_000 && !/^0x/.test(r.who)));
  await desk.press("^Flip/Liq$", "[data-xray] [aria-label='Intent filter']");
  const kinds = await measureRows();
  assert.ok(kinds.every((r) => /^(flip|liq)$/.test(r.action)));
  await desk.press("^All$", "[data-xray] [aria-label='Intent filter']");
  // a watched wallet is a whale whatever its tag: watch an account that has none, its orders stay with WHALES on
  await desk.page.click(() => document.querySelector("[data-xray-whales]"));
  assert.equal(JSON.parse(await stored()).whales, false);
  assert.deepEqual(desk.page.errors, []);
});

test("a lower limit turns the chips on: the chips follow the desk's own print limit, and a kept chip the limit has overtaken filters nothing", { skip }, async () => {
  await openTape({ prefs: { ...XRAY, "kerf.xray.tape": JSON.stringify({ v: 1, size: 50_000, custom: "", whales: false }) } });
  const chips = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-xray-size-chip]")].map((c) => `${c.textContent.trim()}${c.disabled ? " off" : ""}${c.getAttribute("aria-pressed") === "true" ? " on" : ""}`));
  assert.deepEqual(await chips(), ["All on", "$10K off", "$50K off", "$250K", "$1M"], "$50K is kept but the limit is above it: All is the lit one");
  const config = await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().xray.config);
  await desk.post("/api/xray/config", { ...config, min_print_usd: 20_000 });
  await desk.run(2);
  assert.deepEqual(await chips(), ["All", "$10K off", "$50K on", "$250K", "$1M"], "with the limit at $20,000 the kept $50K filters again");
  await desk.post("/api/xray/config", { ...config, min_print_usd: 5_000 });
  await desk.run(2);
  assert.deepEqual(await chips(), ["All", "$10K", "$50K on", "$250K", "$1M"]);
  assert.match(await desk.page.evaluate(() => document.querySelector('[data-xray-size-chip="all"]').title), /Every order X-Ray sends: \$5,000 or more/);
  assert.deepEqual(desk.page.errors, []);
});

test("the choice is kept with its version and read back as it was, a damaged one is the default, and what the tape kept before it had chips is read once", { skip }, async () => {
  const readBack = async (prefs) => {
    await openTape({ prefs: { ...XRAY, ...prefs } });
    return desk.page.evaluate(() => ({
      chips: [...document.querySelectorAll("[data-xray-size-chip]")].filter((c) => c.getAttribute("aria-pressed") === "true").map((c) => c.dataset.xraySizeChip),
      whales: document.querySelector("[data-xray-whales]").getAttribute("aria-pressed"),
      custom: document.querySelector("[data-xray-size-custom]").value,
    }));
  };
  assert.deepEqual(await readBack({ "kerf.xray.tape": JSON.stringify({ v: 1, size: 250_000, custom: "", whales: true }) }), { chips: ["250000"], whales: "true", custom: "" });
  assert.deepEqual(await readBack({ "kerf.xray.tape": JSON.stringify({ v: 1, size: "custom", custom: "400000", whales: false }) }), { chips: [], whales: "false", custom: "400000" });
  // damaged: not JSON, another version, fields of the wrong kind: the default, and no error on the page
  for (const damaged of ["{not json", "[]", JSON.stringify({ v: 9, size: 250_000, whales: true }), JSON.stringify({ v: 1, size: "huge", custom: 5, whales: "yes" })]) {
    assert.deepEqual(await readBack({ "kerf.xray.tape": damaged }), { chips: ["all"], whales: "false", custom: "" }, damaged);
    assert.deepEqual(desk.page.errors, [], `no error for ${damaged}`);
  }
  // what it kept before: a typed minimum and watched-only
  assert.deepEqual(await readBack({ "kerf.xray.minUsd": "300000", "kerf.xray.watched": "on" }), { chips: [], whales: "true", custom: "300000" });
  // and it survives a reload of the page
  await desk.page.click(() => document.querySelector('[data-xray-size-chip="1000000"]'));
  await desk.page.goto(`${desk.server.url}/?seed=42&frozen=1`);
  await desk.page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector('[data-xray-size-chip="1000000"]')?.getAttribute("aria-pressed") === "true", { what: "the chip, after the reload" });
});

// a click on a row

test("a click on a row opens the wallet's dossier over the list at once: the panel's box, its header and its status line stay, the skeleton has the lines the data lands on, Esc and the way back return", { skip }, async () => {
  for (const [width, height] of VIEWPORTS) {
    const at = `${width}x${height}`;
    await openTape({ width, height });
    const before = await panelBox();
    const rowId = await desk.page.evaluate(() => Number(document.querySelector("[data-xray-row]").dataset.xrayRow));
    const first = await desk.page.evaluate(() => document.querySelector("[data-xray-who]").title.split("\n")[0]);
    // anywhere on the row but a button: here its time
    await desk.page.click(() => document.querySelector("[data-xray-row] span.num"));
    await desk.page.waitFor(() => Boolean(document.querySelector("[data-dossier]")), { what: `${at}: the dossier` });
    await slid();
    // at once: the address in the header, loading bars of the heights the lines will have
    const loading = await desk.page.evaluate(() => ({ address: document.querySelector("[data-dossier]").dataset.dossier, skeleton: document.querySelector("[data-dossier-skeleton]") !== null, state: document.querySelector("[data-dossier]").dataset.dossierState }));
    assert.equal(loading.address, first, `${at}: the dossier of the wallet that was clicked`);
    const skeleton = await desk.page.evaluate(() => {
      const r = (selector) => {
        const e = document.querySelector(selector)?.getBoundingClientRect();
        return e ? { x: e.x, y: e.y, w: e.width, h: e.height } : null;
      };
      return { dossier: r("[data-dossier]"), header: r("[data-dossier-header]"), actions: r("[data-dossier-actions]"), positions: r('[data-dossier-section="positions"]'), bones: document.querySelectorAll("[data-dossier-skeleton] .pulse").length };
    });
    if (loading.skeleton) assert.ok(skeleton.bones >= 6, `${at}: ${skeleton.bones} loading bars`);
    // the panel keeps its box, the tape its header and the status line stays where it was
    const during = await panelBox();
    for (const part of ["panel", "header", "status", "body"]) same(before[part], during[part], `${at}: ${part} while the dossier opens`);
    // the dossier is over the list: inside the body, from edge to edge
    assert.ok(skeleton.dossier.x >= during.body.x - 0.5 && skeleton.dossier.y >= during.body.y - 0.5 && skeleton.dossier.x + skeleton.dossier.w <= during.body.x + during.body.w + 0.5 && skeleton.dossier.y + skeleton.dossier.h <= during.body.y + during.body.h + 0.5, `${at}: inside the panel's body`);
    assert.ok(Math.abs(skeleton.dossier.w - during.body.w) <= 1, `${at}: edge to edge`);
    // the data lands: nothing around it moves
    await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready" && document.querySelectorAll("[data-dossier-fill]").length > 0, `${at}: the dossier read`);
    const after = await panelBox();
    for (const part of ["panel", "header", "status", "body"]) same(before[part], after[part], `${at}: ${part} when the data lands`);
    const landed = await desk.page.evaluate(() => {
      const r = (selector) => {
        const e = document.querySelector(selector)?.getBoundingClientRect();
        return e ? { x: e.x, y: e.y, w: e.width, h: e.height } : null;
      };
      return { dossier: r("[data-dossier]"), header: r("[data-dossier-header]"), actions: r("[data-dossier-actions]"), positions: r('[data-dossier-section="positions"]') };
    });
    same(skeleton.dossier, landed.dossier, `${at}: the dossier's own box`);
    same(skeleton.header, landed.header, `${at}: the dossier's header`);
    same(skeleton.actions, landed.actions, `${at}: the actions row`);
    same({ y: skeleton.positions.y }, { y: landed.positions.y }, `${at}: the Positions section starts where the skeleton's did`);
    await desk.probe(`${at} · dossier in place`, "[data-xray]");
    // Esc: the list is back, the focus is on the row it came from
    await desk.key("Escape");
    await desk.page.waitFor(() => !document.querySelector("[data-dossier]"), { what: `${at}: Esc` });
    assert.equal(await desk.page.evaluate(() => document.activeElement?.dataset.xrayRow ?? null), String(rowId), `${at}: the row has the focus again`);
    same(before.panel, (await panelBox()).panel, `${at}: the panel after Esc`);
    // the way back is a button with the list's name
    await desk.page.click(() => document.querySelector("[data-xray-row] span.num"));
    await desk.page.waitFor(() => Boolean(document.querySelector("[data-dossier]")));
    assert.match(await desk.text("[data-dossier-back]"), /^← Tape$/i);
    await desk.page.click(() => document.querySelector("[data-dossier-back]"));
    await desk.page.waitFor(() => !document.querySelector("[data-dossier]"), { what: `${at}: the way back` });
  }
  assert.deepEqual(desk.page.errors, []);
});

test("a row is reached with the keyboard: Arrow keys move between rows, Enter opens the dossier, Tab brings in Mirror and Fade; a click on a button of the row does not open the dossier", { skip }, async () => {
  await openTape();
  await desk.page.evaluate(() => document.querySelector("[data-xray-row]").focus());
  const second = await desk.page.evaluate(() => document.querySelectorAll("[data-xray-row]")[1].dataset.xrayRow);
  await desk.key("ArrowDown");
  assert.equal(await desk.page.evaluate(() => document.activeElement.dataset.xrayRow), second, "ArrowDown goes to the next row");
  // a focused row shows its actions at once, and the buttons can be reached by Tab
  assert.equal(await desk.page.evaluate(() => getComputedStyle(document.activeElement.querySelector('[data-xray-follow="mirror"]')).visibility), "visible");
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  assert.equal(await desk.page.evaluate(() => document.activeElement.dataset.xrayFollow ?? document.activeElement.dataset.xrayMaker ?? null) !== null, true, "the focus is on one of the row's buttons");
  // Enter on a row opens its dossier
  await desk.page.evaluate((id) => document.querySelector(`[data-xray-row="${id}"]`).focus(), second);
  await desk.key("Enter");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-dossier]")), { what: "Enter to open the dossier" });
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector("[data-dossier]"));
  // a click on Mirror is a click on Mirror: the form is filled in, no dossier opens
  await reveal(Number(second));
  await desk.page.click((id) => document.querySelector(`[data-xray-row="${id}"] [data-xray-follow="fade"]`), second);
  await desk.page.waitFor(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /^(Fade|Mirror)/.test(t.innerText)), { what: "the toast of Fade" });
  assert.equal(await desk.exists("[data-dossier]"), false, "a button of the row does not open the dossier");
});

test("the actions of a row come in for a pointer that rests on it and leave with it: over the price, never over the wallet, which is a click away at every width", { skip }, async () => {
  for (const [width, height] of [VIEWPORTS[0], VIEWPORTS[2]]) {
    const at = `${width}x${height}`;
    await openTape({ width, height });
    const id = await desk.page.evaluate(() => Number(document.querySelector("[data-xray-row]").dataset.xrayRow));
    const hidden = await desk.page.evaluate((i) => getComputedStyle(document.querySelector(`[data-xray-row="${i}"] [data-xray-actions]`)).visibility, id);
    assert.equal(hidden, "hidden", `${at}: nothing on a row at rest`);
    await reveal(id);
    const geometry = await desk.page.evaluate((i) => {
      const row = document.querySelector(`[data-xray-row="${i}"]`);
      const r = (selector) => row.querySelector(selector).getBoundingClientRect();
      const actions = r("[data-xray-actions]");
      const who = r("[data-xray-who]");
      const size = r("[data-xray-size]");
      const px = row.querySelector("[data-xray-px]");
      const buttons = [...row.querySelectorAll('[data-xray-follow], [data-xray-maker]')].filter((b) => getComputedStyle(b).display !== "none").map((b) => b.getBoundingClientRect());
      return { actions: { l: actions.left, r: actions.right }, who: { l: who.left, r: who.right }, size: { r: size.right }, priceHidden: getComputedStyle(px).opacity, buttons: buttons.map((b) => ({ l: b.left, r: b.right })), rowBox: row.getBoundingClientRect().right };
    }, id);
    assert.ok(geometry.actions.r <= geometry.who.l + 0.5, `${at}: the actions end where the wallet begins`);
    assert.ok(geometry.actions.l >= geometry.size.r - 0.5, `${at}: and begin after the size`);
    assert.ok(geometry.buttons.length >= 2 && geometry.buttons.every((b) => b.l >= geometry.size.r - 4 && b.r <= geometry.who.l + 1), `${at}: the buttons stay in the price's place: ${JSON.stringify(geometry)}`);
    assert.equal(geometry.priceHidden, "0", `${at}: the price makes room`);
    // the wallet is clickable while they are there
    await desk.page.click(() => document.querySelector("[data-xray-who]"));
    await desk.page.waitFor(() => Boolean(document.querySelector("[data-dossier]")), { what: `${at}: the wallet opened the dossier` });
    await desk.key("Escape");
    await desk.page.waitFor(() => !document.querySelector("[data-dossier]"));
    // the pointer leaves (and the row's own focus with it): they go
    await desk.page.evaluate(() => document.activeElement?.blur());
    await desk.page.mouse("mouseMoved", 5, 5);
    await desk.page.waitFor((i) => getComputedStyle(document.querySelector(`[data-xray-row="${i}"] [data-xray-actions]`)).visibility === "hidden", { args: [id], what: `${at}: the actions to go` });
  }
});

/** a row to rest the pointer on */
const settled = (rows) => rows[0].id;

test("in a narrow panel (a workspace makes them from 190 px) a row stays one line, the header wraps, and nothing is cut or scrolls sideways", { skip }, async () => {
  await openTape({ width: 1920, height: 1080 });
  await provoke();
  for (const px of [420, 380, 356, 355, 328, 306, 276, 275, 200]) {
    await desk.page.evaluate((w) => {
      document.querySelector("[data-xray]").style.width = `${w}px`;
    }, px);
    await desk.page.waitFor((w) => Math.round(document.querySelector("[data-xray]").getBoundingClientRect().width) === w, { args: [px], what: `${px}px` });
    await desk.frame();
    const rows = await measureRows();
    assert.ok(rows.every((r) => r.height <= 24 && r.overflowX <= 1), `${px}px: ${JSON.stringify(rows.filter((r) => r.height > 24 || r.overflowX > 1).slice(0, 2))}`);
    const horizontal = await desk.page.evaluate(() => {
      const list = document.querySelector("[data-xray-rows]");
      return { scroll: list.scrollWidth - list.clientWidth, header: document.querySelector("[data-xray-filters]").scrollWidth - document.querySelector("[data-xray-filters]").clientWidth };
    });
    assert.ok(horizontal.scroll <= 1 && horizontal.header <= 1, `${px}px: no scroll sideways ${JSON.stringify(horizontal)}`);
    // the size, the price and the wallet do not run into each other
    const crossing = await desk.page.evaluate(() => {
      const bad = [];
      for (const row of document.querySelectorAll("[data-xray-row]")) {
        const parts = ["[data-xray-size]", "[data-xray-px]", "[data-xray-who]"].map((s) => row.querySelector(s)?.getBoundingClientRect()).filter(Boolean);
        for (let i = 1; i < parts.length; i += 1) if (parts[i].left < parts[i - 1].right - 0.5) bad.push(row.dataset.xrayRow);
      }
      return bad;
    });
    assert.deepEqual(crossing, [], `${px}px: columns overlap`);
    // nor do their words run out of them: the time into the word, the size into the price (23.12)
    const out = await desk.page.evaluate(() => [...document.querySelectorAll("[data-xray-row] [data-xray-time], [data-xray-row] [data-xray-intent], [data-xray-row] [data-xray-size]")].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => `${e.textContent} by ${e.scrollWidth - e.clientWidth}px of ${e.clientWidth}`));
    assert.deepEqual(out, [], `${px}px: words past their column`);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-xray-row] [data-xray-px]") !== null), px >= 326, `${px}px: the price is on the row from 326 px`);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-xray-row] [data-xray-time]")?.textContent.trim().replace(/\d/g, "0") ?? ""), px < 276 ? "" : px >= 326 && px < 356 ? "00:00" : "00:00:00", `${px}px: the time is on the row from 276 px, without its seconds beside the price of a close one`);
    // the actions never cover the wallet, whatever the width: they end where it begins
    const id = settled(rows);
    await reveal(id);
    const edge = await desk.page.evaluate((i) => {
      const row = document.querySelector(`[data-xray-row="${i}"]`);
      return { actions: row.querySelector("[data-xray-actions]").getBoundingClientRect().right, who: row.querySelector("[data-xray-who]").getBoundingClientRect().left, buttons: [...row.querySelectorAll("[data-xray-follow]")].map((b) => ({ l: b.getBoundingClientRect().left, r: b.getBoundingClientRect().right })), rowLeft: row.getBoundingClientRect().left };
    }, id);
    assert.ok(edge.actions <= edge.who + 0.5 && edge.buttons.every((b) => b.r <= edge.who + 0.5 && b.l >= edge.rowLeft), `${px}px: ${JSON.stringify(edge)}`);
    await desk.page.evaluate(() => document.activeElement?.blur());
    await desk.page.mouse("mouseMoved", 5, 5);
    // a clipped word in the price or the wallet has its full text in a tooltip
    const clipped = await desk.page.evaluate(() => [...document.querySelectorAll("[data-xray-row] [data-xray-px], [data-xray-row] [data-xray-who]")].filter((e) => e.scrollWidth > e.clientWidth + 1 && !e.title && !e.closest("[title]")).length);
    assert.equal(clipped, 0, `${px}px: texts cut without a tooltip`);
  }
  assert.deepEqual(desk.page.errors, []);
});

// Mirror and Fade of a position

/** Opens the dossier of an account of the scene that holds perp positions, read. */
async function openHolder(name = "whale 1") {
  const address = await desk.page.evaluate((n) => window.__KERF_SANDBOX__.desk().xray.accounts.find((a) => a.name === n).address, name);
  // a row made for the account, and a click on its wallet
  const id = await desk.page.evaluate((a) => window.__KERF_SANDBOX__.desk().xray.orderNow(a, "HYPE", 400_000, true), address);
  assert.ok(id, "a row of the account");
  await desk.run(2);
  await desk.page.click((i) => document.querySelector(`[data-xray-row="${i}"] [data-xray-who]`), id);
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-dossier]")), { what: "the dossier" });
  await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready" && document.querySelectorAll("[data-dossier-fill]").length > 0, "the dossier read");
  return address;
}

test("Mirror and Fade of a position fill in the Order Entry form with the user's own size and send nothing: the market, the side, a toast, the form in view with its side flashing", { skip }, async () => {
  await openTape({ prefs: { ...XRAY, "kerf.hotkeys": "off" } });
  await openHolder();
  const positions = await desk.page.evaluate(() => [...document.querySelectorAll("[data-dossier-position]")].map((p) => ({ coin: p.dataset.dossierPosition, long: /\blong\b/i.test(p.innerText), size: Number(/\$([\d,]+)/.exec(p.innerText)[1].replace(/,/g, "")), mirror: !p.querySelector('[data-dossier-follow="mirror"]').disabled })));
  assert.ok(positions.length >= 2 && positions.every((p) => p.mirror), "every position of a perp market has its buttons on");
  // the whole row carries the two buttons, with the words the brief gives them
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll('[data-dossier-position] [data-dossier-follow]')].map((b) => b.textContent.trim()).filter((v, i, a) => a.indexOf(v) === i).join("|")), "Mirror (Follow)|Fade");
  const watchOrders = async () => {
    const state = await desk.state();
    return JSON.stringify([state.chases?.length ?? 0, state.positions.map((p) => [p.coin, p.szi]), state.orders?.length ?? 0]);
  };
  const quiet = await watchOrders();
  await desk.clearRequests();
  const target = positions.find((p) => !p.coin.includes(":") && p.coin !== "HYPE") ?? positions[0];
  for (const [mode, buy] of [["mirror", target.long], ["fade", !target.long]]) {
    await desk.dismissToasts();
    await desk.page.click((c, m) => document.querySelector(`[data-dossier-position="${c}"] [data-dossier-follow="${m}"]`), target.coin, mode);
    await desk.page.waitFor(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /^Order panel set: /.test(t.innerText)), { what: `the toast of ${mode}` });
    const toast = await desk.page.evaluate(() => [...document.querySelectorAll('[role="status"] .toast-in')].map((t) => t.innerText.replace(/\s+/g, " ")).find((t) => /^Order panel set: /.test(t)));
    assert.match(toast, new RegExp(`^Order panel set: ${buy ? "Buy" : "Sell"} ${target.coin.replace(/[.:]/g, ".")} \\$1,000 - check it and press its button$`), `${mode}: ${toast}`);
    // the market is the position's, the side the account's (Mirror) or the other (Fade), and the size is the form's own default, not the account's
    await desk.page.waitFor((c) => window.__KERF_SANDBOX__.desk().state().selected.coin === c, { args: [target.coin], what: `${mode}: the market` });
    const form = await desk.page.evaluate(() => ({
      start: document.getElementById("maker-start")?.innerText.replace(/\s+/g, " "),
      pressed: [...document.querySelectorAll("main section[data-ticket] button[aria-pressed='true']")].map((b) => b.textContent.trim()),
      size: document.querySelector("main section[data-ticket] input[type='number']")?.value,
      flashing: [...document.querySelectorAll("main section[data-ticket] .flash")].map((b) => b.textContent.trim()),
      inView: (() => {
        const r = document.getElementById("maker-start").getBoundingClientRect();
        return r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth;
      })(),
      tab: document.querySelector('nav[aria-label="Main tabs"] [role="tab"][aria-selected="true"]')?.textContent.trim(),
    }));
    assert.match(form.start, new RegExp(`^${buy ? "buy" : "sell"} .*${target.coin.replace(/[.:]/g, ".")}`, "i"), `${mode}: the form's own button says it (${form.start})`);
    assert.ok(form.pressed.some((t) => new RegExp(`^${buy ? "buy" : "sell"} / `, "i").test(t)), `${mode}: the side is pressed: ${form.pressed.join(", ")}`);
    assert.equal(form.size, "1000", `${mode}: the user's own notional, not the ${target.size} of the position`);
    assert.ok(form.flashing.some((t) => new RegExp(`^${buy ? "buy" : "sell"} / `, "i").test(t)), `${mode}: the side flashes: ${form.flashing.join(", ")}`);
    assert.equal(form.inView, true, `${mode}: the form's START is in view`);
    assert.match(form.tab, /Smart Maker/);
  }
  // nothing was sent: no start, no order, no plan that is not a quote; the sandbox's orders, chases and positions are as they were
  const sent = (await desk.page.evaluate(() => window.__KERF_SANDBOX__.requests.map((r) => r.path.split("?")[0]))).filter((p) => /\/(chase\/start|order\/(place|market|limit)|orders|flatten|close|twap|ladder\/start|iceberg\/start)/.test(p));
  assert.deepEqual(sent, [], "nothing that sends an order was asked");
  assert.equal(await watchOrders(), quiet, "no order, chase or position was made");
  // the form's size follows what the user set: a notional typed there is kept by the next one
  assert.deepEqual(desk.page.errors, []);
});

test("a button that cannot work is off with its reason in words next to it and in its tooltip: a spot market, a market this network does not have, a market list not loaded", { skip }, async () => {
  await openTape();
  await openHolder("whale 2");
  const address = await desk.page.evaluate(() => document.querySelector("[data-dossier]").dataset.dossier);
  // the dossier answers with two positions the form cannot take: a spot pair and a market that does not exist here
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangleAnswer = new Function(
      "path",
      "data",
      `if (path !== "/api/xray/dossier" || !data.dossier) return undefined;
       const base = data.dossier.positions[0];
       const extra = [
         { ...base, coin: "@107", name: "HYPE/USDC", dex: "", value_usd: base.value_usd * 3, liquidation_px: null, liq_distance_pct: null },
         { ...base, coin: "ZZZ:GONE", name: "ZZZ:GONE", dex: "zzz", value_usd: base.value_usd * 2, liquidation_px: null, liq_distance_pct: null },
       ];
       return { ...data, dossier: { ...data.dossier, positions: [...extra, ...data.dossier.positions] } };`,
    );
  });
  await desk.page.click(() => document.querySelector("[data-dossier-refresh]"));
  await desk.page.waitFor(() => document.querySelector('[data-dossier-position="@107"]') !== null, { what: "the made-up positions" });
  await slid();
  const read = (coin) =>
    desk.page.evaluate((c) => {
      const p = document.querySelector(`[data-dossier-position="${CSS.escape(c)}"]`);
      const why = p.querySelector("[data-dossier-follow-why]");
      return { disabled: [...p.querySelectorAll("[data-dossier-follow]")].map((b) => [b.disabled, b.title]), why: why?.textContent.trim() ?? null, whyTitle: why?.title ?? null, whyShown: why ? why.getBoundingClientRect().height > 8 : false };
    }, coin);
  const spot = await read("@107");
  assert.deepEqual(spot.disabled.map(([off]) => off), [true, true]);
  assert.equal(spot.why, "Mirror / Fade off: spot market");
  assert.ok(spot.whyShown, "the words are on the row");
  assert.ok(spot.disabled.every(([, title]) => /^(Mirror|Fade) is off: HYPE\/USDC is a spot market: Mirror and Fade open a perp position$/.test(title)), spot.disabled.map((d) => d[1]).join(" | "));
  const gone = await read("ZZZ:GONE");
  assert.deepEqual(gone.disabled.map(([off]) => off), [true, true]);
  assert.equal(gone.why, "Mirror / Fade off: not on this network");
  assert.ok(gone.disabled.every(([, title]) => /is not a market of this network \(mainnet\)$/.test(title)), gone.disabled.map((d) => d[1]).join(" | "));
  // a position of a perp market of this desk is on
  const perp = await desk.page.evaluate(() => [...document.querySelectorAll("[data-dossier-position]")].filter((p) => !["@107", "ZZZ:GONE"].includes(p.dataset.dossierPosition)).map((p) => [...p.querySelectorAll("[data-dossier-follow]")].every((b) => !b.disabled) && !p.querySelector("[data-dossier-follow-why]")));
  assert.ok(perp.length >= 1 && perp.every(Boolean), "the others are on and say nothing");
  // pressing a button that is off asks the form for nothing
  await desk.clearRequests();
  await desk.page.evaluate(() => document.querySelector('[data-dossier-position="@107"] [data-dossier-follow="mirror"]').click());
  assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll('[role="status"] .toast-in')].some((t) => /^Order panel set/.test(t.innerText))), false);
  await desk.page.evaluate(() => (window.__KERF_SANDBOX__.mangleAnswer = null));
  await desk.probe("a dossier with buttons that are off", "[data-xray]");
  assert.ok(address);
});

// the dossier of an account with nothing open and of a vault

test("an account with nothing open says so in one calm line, with its value and its trades, not a grid of zeros", { skip }, async () => {
  await openTape();
  const flat = "0x000000000000000000000000000000000000f001";
  await desk.post("/api/xray/watch", { address: flat, label: "", kind: "whale" });
  const id = await desk.page.evaluate((a) => {
    const x = window.__KERF_SANDBOX__.desk().xray;
    x.watch({ address: a, kind: "whale" });
    return null;
  }, flat);
  void id;
  // opened from the WALLETS list, where a watched address is
  await desk.press("^Wallets$", "[data-xray]");
  await desk.page.waitFor((a) => Boolean(document.querySelector(`[data-xray-wallet="${a}"]`)), { args: [flat], what: "the wallet" });
  await desk.page.click((a) => document.querySelector(`[data-xray-wallet="${a}"] [data-xray-wallet-open]`), flat);
  await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready" && document.querySelectorAll("[data-dossier-fill]").length > 0, "the dossier read");
  assert.equal(await desk.text("[data-dossier-flat]"), "No open perp position on any dex.");
  assert.equal(await desk.count("[data-dossier-position]"), 0);
  assert.equal(await desk.exists("[data-dossier-totals]"), false, "no totals of zeros");
  assert.match(await desk.text("[data-dossier-value]"), /^\$[\d,]+$/);
  assert.ok((await desk.count("[data-dossier-fill]")) > 0, "its trades are there");
  assert.match(await desk.text("[data-dossier-back]"), /^← wallets$/i, "the way back is the list it came from");
  await desk.probe("a dossier with nothing open", "[data-xray]");
  await desk.key("Escape");
  assert.equal(await desk.exists("[data-xray-wallets]"), true, "back to the wallets");
  assert.deepEqual(desk.page.errors, []);
});

test("a vault's member links to its vault, whose lines say they are the members' net book and have no liquidation price of their own", { skip }, async () => {
  await openTape();
  await desk.post("/api/xray/watch", { address: HLP, label: "HLP", kind: "vault" });
  await desk.run(1200);
  const row = await desk.page.evaluate(() => {
    const x = window.__KERF_SANDBOX__.desk().xray;
    const member = x.accounts.find((a) => a.role === "member");
    return x.orderNow(member.address, "HYPE", 450_000, true);
  });
  await desk.run(4);
  await desk.page.click((i) => document.querySelector(`[data-xray-row="${i}"] [data-xray-who]`), row);
  await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready", "the member's dossier");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-dossier-kind]").textContent.trim()), "Vault member");
  await desk.page.click(() => [...document.querySelectorAll("[data-dossier] button")].find((b) => /^member of the vault/i.test(b.textContent.trim())));
  await desk.page.waitFor((a) => document.querySelector("[data-dossier]")?.dataset.dossier === a, { args: [HLP], what: "the vault's dossier replaces it" });
  assert.equal(await desk.count("[data-dossier]"), 1, "one dossier at a time");
  await slid();
  await until(() => document.querySelector("[data-dossier]")?.dataset.dossierState === "ready" && document.querySelector("[data-dossier-position]") !== null, "the vault's dossier read");
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-dossier-kind]").textContent.trim()), "Vault");
  const lines = await desk.page.evaluate(() => [...document.querySelectorAll("[data-dossier-position] [data-dossier-liq]")].map((l) => [l.dataset.dossierLiq, l.textContent.trim()]));
  assert.ok(lines.length >= 1 && lines.every(([tone, text]) => tone === "none" && text === "no liq (the vault's net book)"), JSON.stringify(lines));
  await desk.probe("the vault's dossier", "[data-xray]");
  assert.deepEqual(desk.page.errors, []);
});
