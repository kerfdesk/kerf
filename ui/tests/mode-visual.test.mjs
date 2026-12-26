// The mode of the desk on screen, in headless Chrome on the sandbox: the chip in the top bar (PAPER, LIVE
// (MAINNET), LIVE (TESTNET)) whole and bold at 1280, 1536 and 1920; and what the page says once an account is
// bound: step 3 of Setup says the mode once, the unlock dialog is the confirmation (no restart), what stands in
// the way is said in the step it belongs to, with what to do.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk, VIEWPORTS } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("mode");
});

after(async () => {
  await desk?.stop();
});

/** The desk as a core of a real session describes itself, as the page reads it (the hello goes out once per connection). */
async function session(mode, network, extra = {}) {
  const { page } = desk;
  await page.evaluate(
    (fields) => {
      window.__KERF_SANDBOX__.mangle = (m) => (m.t === "hello" ? { ...m, ...fields, sandbox: false } : m);
    },
    { exec_mode: mode, mode, network, ...extra },
  );
  await desk.restartCore();
  await page.waitFor((m, n) => Boolean(window.__KERF_SANDBOX__.desk()) && document.querySelector("[data-mode-chip]")?.dataset.modeChip === m && document.querySelector("[data-network]")?.dataset.network === n, { args: [mode, network], what: `the ${mode} desk on ${network}`, timeout: 10_000 });
  await desk.run(8);
}

const chip = () =>
  desk.page.evaluate(() => {
    const el = document.querySelector("header [data-mode-chip]");
    const header = document.querySelector("header");
    const style = getComputedStyle(el);
    return { text: el.textContent.trim(), whole: el.scrollWidth <= el.clientWidth + 0.5, weight: Number(style.fontWeight), color: style.color, overflow: header.scrollWidth > header.clientWidth + 0.5, fit: Number(header.dataset.fit), shown: el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().right <= window.innerWidth };
  });

for (const [width, height] of VIEWPORTS) {
  test(`the mode chip says PAPER, LIVE (MAINNET) or LIVE (TESTNET) whole and bold at ${width}x${height}, and LIVE is amber`, { skip }, async () => {
    await desk.open({ width, height });
    await session("paper", "mainnet");
    const paper = await chip();
    assert.equal(paper.text, "Paper");
    assert.deepEqual([paper.whole, paper.shown, paper.overflow], [true, true, false]);
    await desk.probe(`PAPER at ${width}x${height}`);
    await session("live", "mainnet");
    const live = await chip();
    assert.equal(live.text, "Live · mainnet");
    assert.deepEqual([live.whole, live.shown, live.overflow], [true, true, false], `the whole chip, and the bar does not overflow (level ${live.fit})`);
    assert.ok(live.weight >= 700 && live.weight >= paper.weight, "bold");
    await desk.page.waitFor(() => getComputedStyle(document.querySelector("header [data-mode-chip]")).color === "rgb(239, 195, 88)", { what: "the chip's color to settle on amber" });
    await desk.probe(`LIVE (MAINNET) at ${width}x${height}`);
    await session("live", "testnet");
    assert.equal((await chip()).text, "Live · testnet");
    await desk.probe(`LIVE (TESTNET) at ${width}x${height}`);
    // an older core says only `exec_mode`: the chip reads that
    await session("paper", "mainnet", { mode: undefined, mode_reason: undefined, live_ready: undefined });
    assert.equal((await chip()).text, "Paper");
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangle = null;
    });
  });
}

test("the PAPER|LIVE switch is still the control: the lit segment is the chip, the other one is the way to the other mode", { skip }, async () => {
  await desk.open();
  const facts = await desk.page.evaluate(() => [...document.querySelectorAll('header [aria-label="Execution mode"] button')].map((b) => [b.textContent.trim(), b.getAttribute("aria-pressed"), b.hasAttribute("data-mode-chip")]));
  assert.deepEqual(facts, [["Paper", "true", true], ["Live", "false", false]]);
  // the sandbox has no way out to the network: LIVE says so, and a click opens the one modal (tests/demo-lock-visual.test.mjs walks it)
  const title = await desk.page.evaluate(() => document.querySelectorAll('header [aria-label="Execution mode"] button')[1].title);
  assert.match(title, /^Live is not available in this simulation: it has no way out to the network\. Download KERF to trade on Hyperliquid$/);
  assert.deepEqual(desk.page.errors, []);
});

async function setupOpen() {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup-tab=account]")), { what: "Setup" });
}

test("binding an account in the sandbox says PAPER and why in step 3 (once on the tab), offers LIVE through the unlock dialog and its confirmation, and the sandbox's refusal of the plain switch comes in plain words", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  const address = "0x00000000000000000000000000000000000000c9";
  await setupOpen();
  // before: step 3 is Locked and says what unlocks it; the mode is not said twice (the tab has no mode line of its own yet)
  assert.equal(await desk.page.evaluate(() => document.querySelectorAll("[data-mode-notice]").length), 0);
  assert.match(await desk.page.evaluate(() => document.querySelector('[data-rail-step="live"]').title), /Available once the wallet and the agent are ready/);
  // the wizard's form binds the account and the simulated agent key (the sandbox signs nothing)
  await desk.unfoldAccount();
  await desk.typeInto("[data-address-field]", address);
  await desk.page.waitFor(() => document.querySelector("[data-address-line]")?.dataset.addressLine === "preview", { what: "the preview of the address" });
  await desk.press("^Use this account$", "[data-setup-tab=account]");
  await desk.page.waitFor(() => document.querySelectorAll("[data-mode-notice]").length === 1, { what: "the mode line after the account was bound", timeout: 15_000 });
  const line = await desk.page.evaluate(() => {
    const notice = document.querySelector("[data-mode-notice]");
    return { text: notice.querySelector("[data-mode-line]").textContent, kind: notice.dataset.liveKind, mode: notice.dataset.modeNotice, badge: notice.querySelector("[data-mode-badge]").textContent.trim(), buttons: [...document.querySelectorAll("[data-setup-tab=account] .btn-lime")].map((b) => b.textContent.trim()) };
  });
  assert.equal(line.text, "Real market data, simulated fills. Mainnet Live is locked on this desk: unlocking takes one confirmation here, with no file to edit and no restart.");
  assert.deepEqual([line.mode, line.kind, line.badge, line.buttons], ["paper", "locked", "Paper", ["Unlock & go live on mainnet"]]);
  await desk.probe("the mode line in Setup at 1536x864", "[data-overlay]");
  // the plain switch of the sandbox says in words why it does not go: the mainnet lock is closed, and Setup, step 3 is the way
  const refused = await desk.page.evaluate(() => {
    try {
      return Promise.resolve(window.__KERF_SANDBOX__.post("/api/session", { exec_mode: "live", expect_network: "mainnet" })).then(() => null, (e) => String(e.message ?? e));
    } catch (e) {
      return String(e.message ?? e);
    }
  });
  assert.match(refused, /^LIVE: mainnet live trading is locked \(allow_mainnet_live = false\)\. Unlock it in Setup, step 3 - the sandbox walks the same steps on its simulated desk and sends nothing to an exchange/);
  assert.equal((await chip()).text, "Paper", "still Paper");
  // in the sandbox the button opens the lockdown modal and nothing else: no unlock dialog, no request, still PAPER
  await desk.press("^Unlock & go live on mainnet$", "[data-setup-tab=account]");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-demo-lock]")), { what: "the lockdown modal" });
  assert.equal(await desk.exists("[data-unlock-dialog]"), false, "the sandbox never opens the unlock dialog");
  assert.equal((await desk.requests("/api/live/unlock")).length, 0, "and sends nothing");
  await desk.key("Escape");
  assert.equal((await chip()).text, "Paper");
  // a desk that is not the sandbox: the button asks first, in a dialog of its own: two boxes and the word; Cancel changes nothing
  await desk.asRealDesk();
  await desk.press("^Unlock & go live on mainnet$", "[data-setup-tab=account]");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-unlock-dialog]")), { what: "the confirmation" });
  assert.equal(await desk.page.evaluate(() => document.querySelector("[data-unlock-confirm]").disabled), true);
  await desk.press("^Cancel$", "[data-unlock-dialog]");
  assert.equal((await chip()).text, "Paper");
  // the palette offers it too, in the words of that state: Unlock Live Mode opens Setup (with the lock open it reads Go LIVE (MAINNET): tests/palette-keys-visual.test.mjs)
  await desk.key("Escape");
  await desk.palette("go live");
  const rows = await desk.paletteRows();
  assert.ok(rows.some((row) => row.id === "go-live" && /Unlock Live Mode|Go live \(mainnet\)/.test(row.text) && !row.off), JSON.stringify(rows.slice(0, 5)));
  assert.deepEqual(desk.page.errors.filter((e) => !/api\/session|not available in the sandbox|the sandbox sends nothing|mainnet live trading is locked/.test(e)), []);
});

test("an older core's blockers are said once, in the step each belongs to, with what to do; a desk that is LIVE says LIVE and offers a way back, not a button to go", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080 });
  const account = "0x00000000000000000000000000000000000000c9";
  // an older core says only `exec_mode` and `live_blockers`: the page works with that
  const unreadable = "the agent key kerf.toml names (mainnet) is not in the credential store any more. Make a new key (kerf agent-new --network mainnet --force) and approve it again.";
  await session("paper", "mainnet", { mode: undefined, mode_reason: undefined, live_ready: undefined, account, account_role: { kind: "master" }, agent: null, agent_approved: null, live_blockers: [unreadable, "mainnet live trading is locked (allow_mainnet_live = false)"] });
  await setupOpen();
  const shown = await desk.page.evaluate(() => ({
    steps: [...document.querySelectorAll("[data-rail-step]")].map((s) => [s.dataset.railStep, s.dataset.status]),
    items: [...document.querySelectorAll("[data-step-blocker]")].map((li) => [li.closest("section[data-step]").dataset.step, li.innerText.replace(/\s+/g, " ")]),
    strong: [...document.querySelectorAll("[data-setup-tab=account] .btn-lime")].map((b) => b.textContent.trim()),
  }));
  assert.deepEqual(shown.steps, [["wallet", "ready"], ["agent", "action"], ["live", "locked"]]);
  assert.deepEqual(shown.items, [["agent", unreadable]], "the core's words, once, inside step 2; the lock is not listed");
  assert.deepEqual(shown.strong, ["Open Setup in Your Browser"], "one main button: the step's own");
  await desk.press("^Close$", "[data-overlay]");
  await session("live", "mainnet", { account, account_role: { kind: "master" }, agent: "0x00000000000000000000000000000000000a9e17", agent_approved: true, builder: { approved_tenths: 5 }, allow_mainnet_live: true, live_blockers: [] });
  await setupOpen();
  const live = await desk.page.evaluate(() => {
    const notice = document.querySelector("[data-mode-notice]");
    return { badge: notice.querySelector("[data-mode-badge]").textContent.trim(), text: notice.querySelector("[data-mode-line]").textContent, buttons: [...document.querySelectorAll("[data-setup-tab=account] .btn-lime")].map((b) => b.textContent.trim()), kind: notice.dataset.liveKind };
  });
  assert.equal(live.badge, "Live · mainnet");
  assert.equal(live.text, "Every order is real: signed by your agent wallet and sent to Hyperliquid.");
  assert.deepEqual([live.kind, live.buttons], ["live", ["Lock to Paper"]]);
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
  assert.deepEqual(desk.page.errors, []);
});

// v1.1.2: LIVE is a calm, permanent chip in the header; the red strip under the header and the red captions in the work area are gone.

const READY = { account: "0x00000000000000000000000000000000000000c9", account_role: { kind: "master" }, agent: "0x00000000000000000000000000000000000a9e17", agent_approved: true, builder: { approved_tenths: 5 }, allow_mainnet_live: true, live_blockers: [], live_ready: true };

/** What the header and the work area say of LIVE: the chip's look, any strip under the header, any red word that says LIVE or "real orders". */
const liveLook = () =>
  desk.page.evaluate(() => {
    const parse = (css) => (css.match(/[\d.]+/g) ?? []).map(Number);
    const isRed = (css) => {
      const [r, g, b, a = 1] = parse(css);
      return a > 0.05 && r > 170 && g < 110 && b < 110;
    };
    const chip = document.querySelector("header [data-mode-chip]");
    const style = getComputedStyle(chip);
    const strips = [...document.querySelectorAll("#root > div > *")].filter((el) => el.tagName !== "HEADER" && el.getBoundingClientRect().width >= window.innerWidth * 0.9 && el.getBoundingClientRect().height < 40 && el.innerText.trim() !== "").map((el) => el.innerText.trim().slice(0, 60));
    const redWords = [...document.querySelectorAll("header *, main *")]
      .filter((el) => [...el.childNodes].some((n) => n.nodeType === 3 && /\bLIVE\b|real orders/i.test(n.nodeValue)) && isRed(getComputedStyle(el).color))
      .map((el) => el.textContent.trim().slice(0, 50));
    const redFrames = [...document.querySelectorAll("header [data-mode-chip], header [data-mode-chip] *")].filter((el) => isRed(getComputedStyle(el).backgroundColor) || isRed(getComputedStyle(el).borderTopColor)).length;
    return {
      text: chip.textContent.trim(),
      dot: Boolean(chip.querySelector("[data-live-dot]")),
      color: style.color,
      background: style.backgroundColor,
      red: isRed(style.color) || isRed(style.backgroundColor) || redFrames > 0,
      framed: /239, 195, 88/.test(style.borderTopColor) && parseFloat(style.borderTopWidth) >= 1,
      strips,
      redWords,
      note: document.querySelectorAll("main [data-exec-note]").length,
    };
  });

for (const [width, height] of VIEWPORTS) {
  test(`LIVE at ${width}x${height}: a calm amber chip with a status dot in the header, no strip under it, nothing red about LIVE, and the bar still holds`, { skip }, async () => {
    await desk.open({ width, height });
    await session("live", "mainnet");
    await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
    await desk.page.waitFor(() => getComputedStyle(document.querySelector("header [data-mode-chip]")).color === "rgb(239, 195, 88)", { what: "the chip's color to settle on amber" });
    const live = await liveLook();
    assert.equal(live.text, "Live · mainnet");
    assert.equal(live.dot, true, "the status dot");
    assert.equal(live.red, false, "no red in the chip");
    assert.equal(live.framed, true, "a thin frame: LIVE differs from PAPER in more than color");
    // a soft tint, not a block of color: the chip's own background is far from opaque
    assert.ok(Number(live.background.match(/[\d.]+/g)[3] ?? 1) <= 0.2, `a soft tint: ${live.background}`);
    assert.deepEqual(live.strips, [], "no strip under the header");
    assert.deepEqual(live.redWords, [], "no red word that says LIVE or real orders");
    assert.equal(live.note, 0, "no caption under the order buttons");
    // the bar still holds with the dot in it: nothing cut, the fee savings still there at every size
    await desk.probe(`LIVE at ${width}x${height}`, "header");
    assert.equal(await desk.page.evaluate(() => document.querySelector("header [data-desk-health]") !== null), true, "Desk Health, where the fee savings are, is still in the bar");
    // the same tab on PAPER keeps its quiet notes
    await session("paper", "mainnet");
    // a fresh PAPER session: the line under the Smart Maker's button says what pressing it does; with an order in the log it is the PAPER note
    assert.equal(await desk.exists("main [data-ticket-first-hint]"), true, "PAPER says what the first order does");
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 100 });
    await desk.run(4);
    assert.equal((await liveLook()).note, 1, "PAPER keeps its line under the button");
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangle = null;
    });
  });
}

test("LIVE on every form of the order entry says nothing under the button; PAPER still does, and the line stays on screen with its button; the sandbox says it once, in the bar", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  const forms = ["Smart Maker", "Scaled Ladder", "Passive TWAP", "Breakout Entry", "Iceberg"];
  const seen = async () =>
    desk.page.evaluate(() => {
      const note = document.querySelector("main [data-exec-note]");
      if (!note) return null;
      const r = note.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + Math.min(r.width / 2, 80), r.top + r.height / 2);
      // the line is in the sticky block of the button, so it is on screen and uncovered from the first scroll position
      return { text: note.textContent, inButtonBlock: Boolean(note.closest(".ticket-action, [data-ticket-foot]")), visible: r.top >= 0 && r.bottom <= window.innerHeight, covered: !(top && (note.contains(top) || top.contains(note))) };
    });
  // the sandbox (v1.2.3): no line under any button, the chip in the bar says it once
  for (const form of forms) {
    await desk.press(`^${form}$`, "main");
    await desk.run(4);
    assert.equal(await seen(), null, `${form}: no caption in the sandbox`);
  }
  assert.equal(await desk.exists("header [data-sandbox-status]"), true, "the bar's chip is the sandbox's one mark");
  // PAPER: every form says PAPER, whole and uncovered
  await session("paper", "mainnet");
  // before the session's first order the Smart Maker's line says what pressing the button does (v123-first-run.test.mjs); with one in the log it is the PAPER note
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 100 });
  await desk.run(4);
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  for (const form of forms) {
    await desk.press(`^${form}$`, "main");
    await desk.run(4);
    const note = await seen();
    assert.ok(note, `${form}: the line under the button`);
    assert.equal(note.text, "Paper: fills on real market data", form);
    assert.deepEqual([note.inButtonBlock, note.visible, note.covered], [true, true, false], `${form}: in the sticky block of its button, on screen, not covered`);
  }
  // LIVE: none of them says anything
  await session("live", "mainnet");
  await desk.mainTab("Smart Maker & Ladder", "ORDER ENTRY");
  for (const form of forms) {
    await desk.press(`^${form}$`, "main");
    await desk.run(4);
    assert.equal(await seen(), null, `${form}: no caption in LIVE`);
    assert.doesNotMatch(await desk.text("main"), /real orders, signed by your agent wallet|LIVE: the Start button sends/i, `${form}: none of the old words`);
  }
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
});

test("PAPER to LIVE from the header still asks first, in its own dialog: Cancel and Esc change nothing, Go LIVE sends the switch with the network", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await session("paper", "mainnet", READY);
  const lit = () => desk.page.evaluate(() => document.querySelector("header [data-mode-chip]").dataset.modeChip);
  assert.equal(await lit(), "paper");
  await desk.page.waitFor(() => /asks first/.test(document.querySelectorAll('header [aria-label="Execution mode"] button')[1].title), { what: "the LIVE switch ready, saying it asks first" });
  await desk.clearRequests();
  await desk.page.click(() => document.querySelectorAll('header [aria-label="Execution mode"] button')[1]);
  await desk.page.waitFor(() => Boolean(document.querySelector('[role="dialog"][aria-label="Go live"]')), { what: "the confirmation" });
  const dialog = await desk.page.evaluate(() => {
    const d = document.querySelector('[role="dialog"][aria-label="Go live"]');
    return { text: d.innerText.replace(/\s+/g, " "), modal: d.getAttribute("aria-modal"), buttons: [...d.querySelectorAll("button:not([data-modal-close])")].map((b) => b.textContent.trim()) };
  });
  assert.match(dialog.text, /Switch to Live execution on mainnet\?/);
  assert.match(dialog.text, /every order is real: signed by your agent wallet and sent to the exchange, with this account's money/);
  // the question names the account that will trade real money: its short address, the whole of it in the tooltip, and the network
  const named = await desk.page.evaluate(() => {
    const line = document.querySelector('[role="dialog"] [data-go-live-account]');
    return { account: line.dataset.goLiveAccount, title: line.querySelector("[title]").title, text: line.innerText.replace(/\s+/g, " "), hello: window.__helloAccount ?? null };
  });
  assert.match(named.account, /^0x[0-9a-f]{40}$/i);
  assert.equal(named.title, named.account);
  assert.ok(named.text.toLowerCase().includes(named.account.slice(0, 6).toLowerCase()) && named.text.toLowerCase().includes(named.account.slice(-4).toLowerCase()), named.text);
  assert.match(named.text, /mainnet/i);
  assert.equal(dialog.modal, "true");
  assert.equal(dialog.buttons.length, 2, JSON.stringify(dialog.buttons));
  assert.equal(dialog.buttons[0], "Cancel");
  assert.match(dialog.buttons[1], /Go live$/);
  assert.equal((await desk.requests("/api/session")).length, 0, "nothing is sent while the dialog is open");
  // Cancel: PAPER stays, nothing was sent
  await desk.press("^Cancel$", '[role="dialog"]');
  await desk.page.waitFor(() => !document.querySelector('[role="dialog"][aria-label="Go live"]'), { what: "the dialog closed" });
  assert.equal(await lit(), "paper");
  assert.equal((await desk.requests("/api/session")).length, 0, "Cancel sent nothing");
  // Esc closes it too
  await desk.page.click(() => document.querySelectorAll('header [aria-label="Execution mode"] button')[1]);
  await desk.page.waitFor(() => Boolean(document.querySelector('[role="dialog"][aria-label="Go live"]')), { what: "the confirmation again" });
  await desk.key("Escape");
  await desk.page.waitFor(() => !document.querySelector('[role="dialog"][aria-label="Go live"]'), { what: "the dialog closed by Esc" });
  assert.equal((await desk.requests("/api/session")).length, 0);
  // the one confirmation sends the switch, with the network it was asked on
  await desk.page.click(() => document.querySelectorAll('header [aria-label="Execution mode"] button')[1]);
  await desk.page.waitFor(() => Boolean(document.querySelector('[role="dialog"][aria-label="Go live"]')), { what: "the confirmation a third time" });
  await desk.page.click(() => [...document.querySelectorAll('[role="dialog"][aria-label="Go live"] button')].find((b) => /Go live$/.test(b.textContent.trim())));
  await desk.page.waitFor(() => window.__KERF_SANDBOX__.requests.some((r) => r.path === "/api/session"), { what: "the switch sent" });
  const sent = (await desk.requests("/api/session")).at(-1).body;
  assert.deepEqual([sent.exec_mode, sent.expect_network, sent.expect_account], ["live", "mainnet", named.account]);
  await desk.page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
});
