// Ten things a trader does on the desk, walked in a real browser and counted: how many actions
// (clicks, key chords, fields typed into) each one takes, how long the desk takes to do it, or that
// there is no way to do it at all. The 1.3 baseline ("before") and the check of the new layout
// ("after") are the same walk. Not a test file: a measuring tool, run by hand.
//
//   node tests/v130-tasks.mjs --url http://127.0.0.1:8970 --secret <kerf-ui-8970.secret> --out <dir>
//        [--layout clean|classic|scalper|orderflow|standard] [--width 1600 --height 900] [--hip3 xyz:NVDA]
//
// On the new desk of 1.3 the layout is one of the menu of TRADING (standard by default, "trading" its old name; "classic" is the desk of 1.2.3).
//
// PAPER only: the walk refuses a desk whose journal says anything else. Needs playwright-core
// (see v130-desk.mjs) and Chrome.
//
// How it stays valid on a new interface: every step finds its control by role and by words (a
// button named "Cancel all", a switch named "... stop", the palette's key), never by position or
// class; a step whose control is not there ends the path, and the next path of the task is tried.
// A task is done when the desk itself was asked to do the thing (the request the page sent, and
// its answer), not when a label changed. A new interface adds paths; it does not edit old ones.
//
// What counts as one action: a click, a key chord, a field typed into (its length is kept apart).
// Looking is free. One-time preparation (switching the execution hotkeys on) is reported apart.
// The time is the machine's: from the first action to the desk's answer. It is not a person's time.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { firstVisible, openDesk, options, seen, Walk } from "./v130-desk.mjs";

const opts = options();
if (!opts.url || !opts.out) throw new Error("--url and --out are required (and --secret for a real desk)");
const OUT = opts.out;
mkdirSync(OUT, { recursive: true });
let LAYOUT = (opts.layout ?? "").toLowerCase();
const USD = "1000";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const desk = await openDesk({ url: opts.url, secret: opts.secret ?? null, width: Number(opts.width ?? 1600), height: Number(opts.height ?? 900) });
const { page, requests } = desk;
const info = await desk.get("/api/journal?range=session");
if (info?.mode !== "paper") throw new Error(`the desk says mode "${info?.mode}": this walk places paper orders only`);
// the layout a walk starts on unless one is asked for: TRADING on the new desk, CLEAN on the desk of 1.2.3 (its first start)
LAYOUT ||= desk.modes ? "standard" : "clean";
if (LAYOUT === "trading") LAYOUT = "standard";
const walk = new Walk(page);

// ---- finders: roles and words --------------------------------------------------------------------
const button = (name) => page.getByRole("button", { name });
const tab = (name) => page.getByRole("tab", { name });
const pressed = async (locator) => (await locator.getAttribute("aria-pressed").catch(() => null)) === "true" || (await locator.getAttribute("aria-selected").catch(() => null)) === "true" || (await locator.getAttribute("aria-checked").catch(() => null)) === "true";
/** the ticket's start button: "BUY 0.02132 BTC · $1,000 ..." (a side and a figure in its name) */
const startButton = (side) => button(new RegExp(`^(${side})\\b.*\\d`, "i"));
/** the ticket's size field: by its name, else (1.2.3 gives the field no name) by the ticket's size group */
const sizeField = () => firstVisible([page.getByRole("textbox", { name: /^(size|amount|notional)/i }), page.getByRole("spinbutton", { name: /^(size|amount|notional)/i }), page.getByLabel(/^(size|amount|notional)/i), page.locator('[data-ticket-group="size"] input')]);
const stopSwitch = () => firstVisible([page.getByRole("switch", { name: /stop/i }), page.getByRole("checkbox", { name: /stop/i })]);

/** The first of the matches that can take a click right now (on screen, enabled, not covered), or null. */
async function clickable(locator, timeout = 2_500) {
  const until = Date.now() + timeout;
  for (;;) {
    const count = await locator.count();
    for (let i = 0; i < count; i += 1) {
      const one = locator.nth(i);
      if (await one.click({ trial: true, timeout: 600 }).then(() => true, () => false)) return one;
    }
    if (Date.now() > until) return null;
    await sleep(150);
  }
}

async function shot(name) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`) }).catch(() => {});
}

/** Puts the screen on a built-in layout the way its buttons do (not counted: the walk starts on it). */
async function useLayout(name) {
  // 1.3: the new desk keeps its layouts in the menu of TRADING
  if (desk.modes) {
    if (!(await desk.deskLayout(name))) throw new Error(`the new desk has no layout "${name}"`);
    return;
  }
  const builtIn = ["clean", "scalper", "orderflow"];
  for (const other of builtIn) {
    const control = await firstVisible([button(new RegExp(`^${other}$`, "i"))], 800);
    if (!control) continue;
    const on = await pressed(control);
    if ((other === name) !== on) await control.click();
    await sleep(600);
  }
}

/** The ticket ready for a plain Smart Maker order of `usd` on `side`, the stop as asked. Counted through `count` when given. */
async function ticket({ side = "buy", usd = USD, stop = false }, count = null) {
  const act = count ?? new Walk(page);
  const maker = await firstVisible([button(/^(smart )?maker$/i)]);
  if (!maker) throw new Error("no Maker order type on screen");
  if (!(await pressed(maker))) await act.click(maker, "Maker");
  const sideButton = await firstVisible([button(side === "buy" ? /^buy( \/ long)?$/i : /^sell( \/ short)?$/i)]);
  if (sideButton && !(await pressed(sideButton))) await act.click(sideButton, side === "buy" ? "Buy" : "Sell");
  const field = await sizeField();
  if (!field) throw new Error("no size field in the ticket");
  if ((await field.inputValue()).replace(/[, ]/g, "") !== usd) {
    // 1.3: a quick size of that many dollars is one press; the field is a press and the typing
    const quick = await firstVisible([page.locator(`[data-size-usd="${Number(usd)}"]`)], 500);
    if (quick) await act.click(quick, `the quick size $${usd}`);
    else await act.fill(field, usd, "the size field");
  }
  const toggle = await stopSwitch();
  if (!toggle && stop) throw new Error("no stop switch in the ticket");
  if (toggle && (await pressed(toggle)) !== stop) await act.click(toggle, "the stop switch");
  return act;
}

async function selectMarket(coin, count = null) {
  const act = count ?? new Walk(page);
  const from = requests.length;
  await act.press("Control+K");
  await act.type(coin);
  await sleep(400);
  await act.press("Enter");
  const asked = await seen(requests, from, /\/api\/select$/, (body) => body.coin === coin);
  if (!asked?.ok) throw new Error(`the palette did not open ${coin}`);
  await sleep(1_200);
}

/** Starts a plain maker order outside the count and answers its task id. */
async function restingMaker(side = "buy") {
  await ticket({ side, stop: false });
  const from = requests.length;
  const start = await firstVisible([startButton(side)]);
  await start.click();
  const asked = await seen(requests, from, /\/api\/chase\/start$/);
  if (!asked?.ok) throw new Error("the maker order did not start");
}

// ---- the tasks -----------------------------------------------------------------------------------
// Each path: `ui` (where it applies), `run(walk)` answers a note or throws; "no path" when every one throws.
const tasks = [
  {
    id: 1,
    name: "Open a market by its ticker",
    paths: [
      {
        ui: "palette",
        async run(act) {
          await selectMarket("ETH", act);
          if (!(await page.title()).startsWith("ETH")) throw new Error("the title does not name ETH");
          return "Ctrl+K, the ticker, Enter";
        },
      },
    ],
  },
  {
    id: 2,
    name: "Maker limit order of $1,000 with a stop",
    async before(state) {
      state.trades = (await desk.get("/api/journal?range=session"))?.total?.trades ?? 0;
      // a ticket somebody used before: another size, no stop
      const field = await sizeField();
      await field.click();
      await field.fill("250");
      const toggle = await stopSwitch();
      if (toggle && (await pressed(toggle))) await toggle.click();
    },
    paths: [
      {
        ui: "ticket",
        async run(act) {
          await ticket({ side: "buy", usd: USD, stop: true }, act);
          const from = requests.length;
          const start = await firstVisible([startButton("buy|long")]);
          if (!start) throw new Error("no start button with a side and a size");
          await act.click(start, "the start button");
          const asked = await seen(requests, from, /\/api\/(chase|order|entry)\/start$|\/api\/order$/, (body) => Number(body.usd) === Number(USD) && body.exchange_stop != null);
          if (!asked?.ok) throw new Error("no post-only order of $1,000 with an exchange stop was sent");
          return "size (the quick size where the ticket has one, else the field), stop switch, BUY (Maker and Buy are the ticket's defaults; the stop comes at its default distance of 2 %)";
        },
      },
    ],
    async after() {
      // let it fill (task 5 needs a position); give up after a minute and a half, the walk goes on
      const had = state.trades;
      for (let i = 0; i < 45; i += 1) {
        const journal = await desk.get("/api/journal?range=session");
        if ((journal?.total?.trades ?? 0) > had) break;
        await sleep(2_000);
      }
    },
  },
  {
    id: 3,
    name: "Compare the ways to execute before sending",
    paths: [
      {
        ui: "comparison",
        async run(act) {
          // a comparison is two or more ways side by side, each with what it costs in money
          const open = await firstVisible([button(/compare|ways to execute|cost of each/i), page.getByRole("region", { name: /compare|execution cost/i })], 800);
          if (!open) throw new Error("nothing on screen compares the ways to execute");
          if ((await open.getAttribute("role")) !== "region") await act.click(open, "the comparison");
          const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
          const ways = ["taker", "maker", "twap|ladder"].filter((way) => new RegExp(`(${way})[^.]{0,80}\\$\\s?\\d`, "i").test(text)).length;
          if (ways < 3) throw new Error(`only ${ways} of 3 ways shown with a cost in money`);
          return "three ways with their cost";
        },
      },
      {
        ui: "the estimate line of the ticket",
        async run(act) {
          const size = page.locator("[data-ticket-size] input");
          if ((await size.inputValue()).replace(/[^\d]/g, "") === "") await act.fill(size, "1000", "the size");
          const line = page.locator("[data-ticket-estimate-line]");
          await line.waitFor({ state: "visible", timeout: 10_000 });
          await act.click(line, "the estimate line");
          const ways = page.locator("[data-ticket-way]");
          await ways.first().waitFor({ state: "visible", timeout: 5_000 });
          const priced = (await ways.allInnerTexts()).filter((text) => /\$\s?\d/.test(text)).length;
          if (priced < 3) throw new Error(`only ${priced} of 3 ways shown with a cost in money`);
          return "the ways side by side, each with its cost, time and chance";
        },
      },
    ],
    async partial() {
      const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
      const fees = text.match(/fees[^$]{0,80}maker[^$]{0,60}taker[^$]{0,40}(save \$[\d.,]+)?/i);
      return fees ? `only a fee line in the ticket: "${fees[0].trim().slice(0, 110)}" - no time, no fill chance, no slippage, no third way` : null;
    },
  },
  {
    id: 4,
    name: "Turn an unfilled maker order into a taker order",
    async before() {
      await restingMaker("buy");
    },
    paths: [
      {
        ui: "one control on the working order",
        async run(act) {
          const cross = await firstVisible([button(/^take$|take now|cross now|market now|to taker|go taker|fill now/i)], 800);
          if (!cross) throw new Error("the working order has no control that takes the rest at market");
          const from = requests.length;
          await act.click(cross, "take now");
          const asked = await seen(requests, from, /\/api\/(chase\/take$|.*(market|cross|taker))/);
          if (!asked?.ok) throw new Error("no taker order was sent");
          return "one control on the working order";
        },
      },
      {
        // 1.3: the ticket sends a market order itself (Maker · Taker · More), so no hotkey has to be switched on first
        ui: "cancel, then Taker in the ticket",
        async run(act) {
          const taker = await firstVisible([button(/^taker$/i)], 800);
          if (!taker) throw new Error("the ticket has no Taker way to send");
          const cancel = await firstVisible([button(/^cancel$/i)]);
          if (!cancel) throw new Error("no Cancel on the working order (it may have filled)");
          let from = requests.length;
          await act.click(cancel, "Cancel on the working order");
          if (!(await seen(requests, from, /\/api\/chase\/cancel$/))?.ok) throw new Error("the maker order was not canceled");
          await act.click(taker, "Taker");
          const start = await firstVisible([startButton("buy|long")]);
          if (!start) throw new Error("no start button with a side and a size");
          from = requests.length;
          await act.click(start, "the start button");
          const asked = await seen(requests, from, /\/api\/order\/market$/);
          // the ticket is left on Maker, as the walk found it
          const maker = await firstVisible([button(/^(smart )?maker$/i)], 800);
          if (maker) await maker.click().catch(() => {});
          if (!asked?.ok) throw new Error("the ticket sent no market order");
          return "Cancel on the order, Taker, BUY (an IOC of the ticket's size; a stop the maker order carried is not carried over)";
        },
      },
      {
        ui: "cancel, then the market hotkey",
        async run(act, state) {
          const cancel = await firstVisible([button(/^cancel$/i)]);
          if (!cancel) throw new Error("no Cancel on the working order (it may have filled)");
          let from = requests.length;
          await act.click(cancel, "Cancel on the working order");
          if (!(await seen(requests, from, /\/api\/chase\/cancel$/))?.ok) throw new Error("the maker order was not canceled");
          from = requests.length;
          await act.press("Control+Shift+B");
          let asked = await seen(requests, from, /\/api\/order\/market$/, () => true, 2_500);
          if (!asked) {
            // the key did nothing: the execution hotkeys are off on a new desk. Switched on once in Setup, then the key again.
            const once = new Walk(page);
            await once.press("Control+,");
            const risk = await firstVisible([tab(/risk/i), button(/^risk/i)], 3_000);
            if (!risk) throw new Error("Setup has no Risk tab to switch the execution hotkeys on");
            await once.click(risk, "Setup: Risk & Execution");
            const hotkeys = await firstVisible([page.getByRole("switch", { name: /execution hotkeys/i }), page.getByRole("checkbox", { name: /execution hotkeys/i })], 3_000);
            if (!hotkeys) throw new Error("no Execution hotkeys switch in Setup");
            if (!(await pressed(hotkeys))) await once.click(hotkeys, "Execution hotkeys");
            await once.press("Escape");
            state.once = once.tally();
            await sleep(500);
            from = requests.length;
            await page.keyboard.press("Control+Shift+B");
            asked = await seen(requests, from, /\/api\/order\/market$/);
          }
          if (!asked?.ok) throw new Error("the market hotkey sent no order");
          return "Cancel on the order, then Ctrl+Shift+B (an IOC of the form's size; a stop the maker order carried is not carried over)";
        },
      },
    ],
  },
  {
    id: 5,
    name: "Close half of the position",
    async before() {
      const journal = await desk.get("/api/journal?range=session");
      if ((journal?.total?.trades ?? 0) === 0) throw new Error("no position to close: the orders before did not fill");
      // the bottom strip on another tab, as it is after looking at the log
      const log = await firstVisible([tab(/^execution/i)], 800);
      if (log) await log.click();
    },
    paths: [
      {
        ui: "position row",
        async run(act) {
          let half = await clickable(button(/close 50\s?%/i), 600);
          if (!half) {
            const positions = await firstVisible([tab(/^positions\b(?!\s*&)/i)]);
            if (!positions) throw new Error("no Positions tab");
            await act.click(positions, "Positions");
            half = await clickable(button(/close 50\s?%/i));
          }
          if (!half) throw new Error("the position has no control that closes half");
          const from = requests.length;
          await act.click(half, "50% on the position");
          let asked = await seen(requests, from, /\/api\/positions\/(close|chase-exit|chase-close)$/, () => true, 2_000);
          if (!asked) {
            // it asks first: the button of the dialog that says yes
            const dialog = page.getByRole("dialog").or(page.getByRole("alertdialog"));
            // ("Close" alone is the dialog's own X: the yes names what it does, "Close 50%")
            const confirm = await firstVisible([dialog.getByRole("button", { name: /^(confirm|yes|ok)\b|^close\s+\d/i })], 1_500);
            if (confirm) await act.click(confirm, "the confirmation");
            asked = await seen(requests, from, /\/api\/positions\/(close|chase-exit|chase-close)$/);
          }
          if (!asked?.ok) throw new Error("no close of half the position was sent");
          return `Positions, 50%${act.clicks > 2 ? ", confirm" : ""} (${asked.path.split("/").pop() === "close" ? "a reduce-only IOC" : "a passive exit"})`;
        },
      },
    ],
  },
  {
    id: 6,
    name: "Cancel every order",
    async before() {
      await restingMaker("buy");
    },
    paths: [
      {
        ui: "header button",
        async run(act) {
          const all = await firstVisible([button(/^cancel all/i)]);
          if (!all) throw new Error("no Cancel all on screen");
          const from = requests.length;
          await act.click(all, "CANCEL ALL");
          let asked = await seen(requests, from, /\/api\/cancel-all$/, () => true, 2_000);
          if (!asked) {
            const dialog = page.getByRole("dialog").or(page.getByRole("alertdialog"));
            const confirm = await firstVisible([dialog.getByRole("button", { name: /^(confirm|cancel all|yes|ok)\b/i })], 1_500);
            if (confirm) await act.click(confirm, "the confirmation");
            asked = await seen(requests, from, /\/api\/cancel-all$/);
          }
          if (!asked?.ok) throw new Error("CANCEL ALL was not sent");
          return "CANCEL ALL in the header (Ctrl+Shift+X does the same in one key)";
        },
      },
    ],
  },
  {
    id: 7,
    name: "See what was paid in fees today",
    paths: [
      {
        ui: "session counter in the header",
        async run() {
          const text = (await page.locator("header, [role=banner]").first().innerText().catch(() => "")).replace(/\s+/g, " ");
          const found = text.match(/(today|fees)[^$]{0,24}\$\s?[\d.,]+/i);
          if (!found) throw new Error("the header shows no fees figure");
          return `in the header: "${found[0]}"`;
        },
      },
      {
        ui: "Analytics",
        async run(act) {
          await act.press("Alt+A");
          await sleep(1_500);
          // the fees are in the folded line More numbers of Results
          const more = await firstVisible([page.locator('[data-fold-open="0"] [data-fold-toggle="review-more-numbers"]')], 600);
          if (more) await act.click(more, "More numbers");
          const figure = await page.evaluate(() => {
            const labels = [...document.querySelectorAll("body *")].filter((el) => el.children.length === 0 && /^fees$/i.test(el.textContent.trim()) && el.getBoundingClientRect().width > 0);
            for (const label of labels) {
              const row = label.parentElement?.textContent.replace(/\s+/g, " ") ?? "";
              const money = row.match(/fees\s*[-+]?\$\s?([\d.,]+)/i);
              if (money) return money[1];
            }
            return null;
          });
          if (figure === null) throw new Error("Analytics shows no Fees figure");
          const journal = await desk.get("/api/journal?range=session");
          const paid = journal?.total?.fees_usd ?? null;
          if (paid === null || Math.abs(Number(figure.replace(/,/g, "")) - paid) > 0.011) throw new Error(`the Fees figure on screen ($${figure}) is not the journal's ($${paid})`);
          const today = await firstVisible([button(/^today$/i), tab(/^today$/i)], 500);
          return `Alt+A, the Fees row: $${figure}${today ? "" : " - for the session (the ranges are Session, 7D, 30D, All: there is no Today)"}`;
        },
      },
    ],
    async after() {
      // Analytics opened as a panel of its own in some layouts: the layout is put back as it was
      await page.keyboard.press("Escape").catch(() => {});
    },
  },
  {
    id: 8,
    name: "Find the day's worst trade by slippage",
    paths: [
      {
        ui: "a per-trade slippage column",
        async run(act) {
          let header = await firstVisible([page.getByRole("columnheader", { name: /slippage|slip\b/i }), button(/worst (trade|fill)/i)], 600);
          if (!header) {
            // look where a trader would: the execution log, then the audit in Analytics
            for (const where of [tab(/^execution/i), button(/leak audit|tca/i)]) {
              const control = await firstVisible([where], 600);
              if (control) await act.click(control, "a place to look");
              header = await firstVisible([page.getByRole("columnheader", { name: /slippage|slip\b/i }), button(/worst (trade|fill)/i), page.getByText(/^slippage( bps)?$/i)], 800);
              if (header) break;
            }
          }
          if (!header) throw new Error("no slippage per trade anywhere: the execution log lists each fill with its price and markouts, the Leak Audit gives slippage as one total");
          const rows = await page.getByRole("row").count();
          if (rows < 2) throw new Error("a slippage heading but no rows of trades under it");
          await act.click(header, "the slippage column");
          return "sorted by slippage";
        },
      },
    ],
  },
  {
    id: 9,
    name: "Switch Tilt Guard on or off",
    paths: [
      {
        ui: "header chip",
        async run(act) {
          const chip = await firstVisible([page.getByRole("switch", { name: /tilt/i }), button(/^tilt guard\b/i)], 600);
          if (!chip) throw new Error("no Tilt Guard control on screen");
          const from = requests.length;
          await act.click(chip, "Tilt Guard");
          if (!(await seen(requests, from, /\/api\/tilt\/config$/, () => true, 2_500))?.ok) throw new Error("the control did not switch Tilt Guard");
          return "one control on screen";
        },
      },
      {
        ui: "palette",
        async run(act) {
          const before = (await desk.get("/api/tilt"))?.mode;
          const from = requests.length;
          await act.press("Control+K");
          await act.type("tilt");
          await sleep(500);
          const rows = (await page.getByRole("option").allInnerTexts()).map((row) => row.replace(/\s+/g, " "));
          const at = rows.findIndex((row) => /toggle tilt guard|tilt guard (on|off)\b/i.test(row));
          if (at < 0) throw new Error("the palette has no row that switches Tilt Guard");
          for (let i = 0; i < at; i += 1) await act.press("ArrowDown");
          await act.press("Enter");
          const asked = await seen(requests, from, /\/api\/tilt\/config$/);
          const now = (await desk.get("/api/tilt"))?.mode;
          if (!asked?.ok || now === before) throw new Error("the palette did not switch Tilt Guard");
          const limits = (await desk.get("/api/tilt"))?.config ?? {};
          const any = ["daily_max_loss_pct", "daily_max_loss_usd", "max_consecutive_losses", "revenge_multiplier"].some((key) => limits[key] != null);
          return `Ctrl+K, "tilt", Enter: ${before} -> ${now}${now !== "off" && !any ? " (on with no limit set: it checks nothing until Setup gives it one)" : ""}`;
        },
      },
    ],
    async after() {
      // left as it was found
      if ((await desk.get("/api/tilt"))?.mode !== "off") {
        const config = (await desk.get("/api/tilt"))?.config;
        await desk.post("/api/tilt/config", { ...config, mode: "off" }).catch(() => {});
      }
    },
  },
  {
    id: 10,
    name: "Compare the HIP-3 venues of a market",
    paths: [
      {
        ui: "venue table",
        async run(act, state) {
          await selectMarket(state.hip3, act);
          const table = await firstVisible([page.getByRole("table", { name: /venue|deployer/i }), button(/compare venues|venues/i), page.getByRole("region", { name: /venue|deployer/i })], 1_200);
          if (!table) throw new Error("no list of the market's venues");
          if ((await table.getAttribute("role")) == null) await act.click(table, "the venues");
          return "the market's venues side by side";
        },
      },
      {
        ui: "the HIP-3 line of the ticket",
        async run(act, state) {
          await selectMarket(state.hip3, act); // counted again: the path before this one may have opened it already
          const line = page.locator("[data-hip3-line]");
          await line.waitFor({ state: "visible", timeout: 10_000 });
          const rows = page.locator("[data-hip3-venue]");
          if (!(await rows.first().isVisible().catch(() => false))) await act.click(line.getByRole("button").first(), "the HIP-3 line");
          await rows.first().waitFor({ state: "visible", timeout: 10_000 });
          const count = await rows.count();
          if (count < 2) throw new Error(`${count} venue listed`);
          return `${count} venues side by side`;
        },
      },
    ],
    async partial(state) {
      // 1.2.3: the Market Pulse card of the classic workspace lists the same asset on other deployers
      const row = () => page.getByText(/same asset elsewhere|better venue/i).first();
      let extra = 0;
      if (!(await row().isVisible().catch(() => false))) {
        for (const name of ["clean", "scalper", "orderflow"]) {
          const control = await firstVisible([button(new RegExp(`^${name}$`, "i"))], 400);
          if (control && (await pressed(control))) {
            await control.click();
            extra += 1;
            state.leftLayout = name;
          }
        }
        await sleep(800);
        // a workspace opens on the market it showed last: the market is opened in it (counted as the walk's own three actions, not twice)
        if (!(await page.title()).startsWith(state.hip3)) await selectMarket(state.hip3);
      }
      // the card asks the core for the other deployers when it is drawn: a few seconds
      for (let i = 0; i < 40 && !(await row().isVisible().catch(() => false)); i += 1) await sleep(250);
      if (!(await row().isVisible().catch(() => false))) return null;
      const words = await row().evaluate((el) => (el.closest("div")?.innerText ?? el.innerText).replace(/\s+/g, " ").trim());
      return `${3 + extra} actions (open ${state.hip3}${extra ? ", leave the layout for the classic workspace" : ""}): the Market Pulse card says "${words.slice(0, 150)}" - spread and funding of up to 4 other deployers; no fees, no depth, no cost for the order's size, and only in the classic workspace`;
    },
    async after(state) {
      if (state.leftLayout) await useLayout(state.leftLayout);
    },
  },
];

// ---- the walk ------------------------------------------------------------------------------------
await useLayout(LAYOUT);
const state = { hip3: opts.hip3 ?? null, once: null };
if (!state.hip3) {
  // a HIP-3 market another deployer lists too, as the desk's own venue advisor sees it
  for (const coin of ["xyz:NVDA", "xyz:TSLA", "xyz:SP500", "xyz:GOLD", "xyz:AAPL"]) {
    const view = await desk.post("/api/venues", { coin, is_buy: true, usd: 1000 }).catch(() => null);
    if ((view?.valid_venues ?? 0) >= 2) {
      state.hip3 = coin;
      break;
    }
  }
  state.hip3 ??= "xyz:NVDA";
}

const results = [];
for (const task of tasks) {
  const result = { id: task.id, task: task.name, status: "no path", path: null, note: null, tried: [] };
  try {
    await task.before?.(state);
    for (const candidate of task.paths) {
      walk.reset();
      try {
        result.note = await candidate.run(walk, state);
        Object.assign(result, { status: "done", path: candidate.ui, ms: Date.now() - (walk.started ?? Date.now()), ...walk.tally() });
        break;
      } catch (error) {
        result.tried.push(`${candidate.ui}: ${String(error.message).split("\n")[0]}`);
        await page.keyboard.press("Escape").catch(() => {});
      }
    }
    if (result.status !== "done" && task.partial) {
      const partial = await task.partial(state);
      if (partial) Object.assign(result, { status: "partial", note: partial });
    }
  } catch (error) {
    result.tried.push(`preparation: ${String(error.message).split("\n")[0]}`);
  }
  if (task.id === 4 && state.once) result.once = state.once;
  await shot(`task-${String(task.id).padStart(2, "0")}`);
  await task.after?.(state).catch(() => {});
  results.push(result);
  console.log(`${task.id}. ${task.name}: ${result.status}${result.status === "done" ? ` - ${result.actions} actions, ${result.ms} ms` : ""}${result.note ? ` - ${result.note}` : ""}${result.status !== "done" && result.tried.length ? ` [${result.tried.join(" | ")}]` : ""}`);
}

// the desk is left flat and quiet
await desk.post("/api/cancel-all").catch(() => {});
await desk.post("/api/flatten-all", { sell_spot: false }).catch(() => {});

const version = (await desk.get("/api/health"))?.version ?? "?";
const rows = results.map((r) => `| ${r.id} | ${r.task} | ${r.status === "done" ? r.actions : r.status === "partial" ? "partial" : "no path"} | ${r.status === "done" ? `${r.clicks} / ${r.keys} / ${r.fields} (${r.typed_chars})` : "-"} | ${r.status === "done" ? (r.ms / 1000).toFixed(1) : "-"} | ${(r.note ?? r.tried.join("; ")).replace(/\|/g, "/")}${r.once ? ` First time: +${r.once.actions} actions once, to switch the execution hotkeys on in Setup.` : ""} |`);
const table = `Desk ${version}, layout ${LAYOUT}, window ${opts.width ?? 1600} x ${opts.height ?? 900}.\n\n| # | task | actions | clicks / keys / fields (chars) | s | how |\n|--:|---|--:|---|--:|---|\n${rows.join("\n")}\n`;
writeFileSync(path.join(OUT, "tasks.json"), JSON.stringify({ at: new Date().toISOString(), version, layout: LAYOUT, window: [Number(opts.width ?? 1600), Number(opts.height ?? 900)], hip3: state.hip3, results }, null, 2));
writeFileSync(path.join(OUT, "tasks.md"), table);
console.log(`\n${table}`);
await desk.close();
