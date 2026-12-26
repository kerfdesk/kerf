// v1.3.1, the foot of the desk: the panel of Positions, Orders and Execution, in a real browser on the simulated core. What a newcomer found
// on the build of 23.12 (the numbers are those of his report):
//   1. in a narrow window, after Review and back, the tabs Orders and Execution were gone: the row of tabs is drawn into the head of the
//      panel's frame a draw later than the panel, and it was never measured.
//   4. "how much did I pay, and to whom": a fill's line of Execution says its fee, and the tooltip says whose it is; the answer and the fee are on
//      the screen in a narrow panel too (the tight table);
//   9. "Trim 25%" and "Trim 50%" are "Close 25% of all" and "Close 50% of all", one space between the words;
//  10. the stop of a position is one line a person reads ("Stop 2 % below entry = 62.837"), the button says "Set stop" in the row and in the form,
//      the take-profit and its rungs are under "Add take profit";
//  15. the head of the log's times says the zone;
//  16. the demo page opens Execution on orders and fills: no line of funding every minute;
//  24. "session -$0.08" under a position's P&L is "realized -$0.08", and its tooltip says after fees and since when;
//   7. the second click of a double click on a panel's cross does not hide the neighbour whose cross came under the pointer;
//  28. the Clean layout is the chart and the order form alone;
//   2. a Paper desk says "simulated stop set", not "exchange stop sent to Hyperliquid".
//
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { press } from "./key-press.mjs";
import { flatPressables } from "./pressables.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v131-strip");
});

after(async () => {
  await desk?.stop();
});

const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};

// M.2 (the owner, 23.12): at a price of 100,363 the line "BUY 0.00996 @ 100363 Ioc cap 1…" was cut at 1280 and at 855. The line is a sentence now: it
// is whole on one line or takes a second one, and its prices read with their separator. The sandbox has no market at such a price, so the log's
// own lines are rewritten on their way to the page (the page draws what the core says).
test("Execution with long prices (100,363 and 1,234,567): every sentence is whole, on one line or two, and its prices have their separator", { skip, timeout: 240_000 }, async () => {
  for (const [width, height] of [...SIZES, [1920, 1080]]) {
    for (const [name, px, cap, usd] of [
      ["100k", "100363", "100865", "999.62"],
      ["1m", "1234567", "1240740", "12345.67"],
    ]) {
      const at = `${width}x${height}, a price of ${px}`;
      await openWithPositions(width, height, { logView: null });
      await desk.page.evaluate(
        (price, worst, sum) => {
          const long = (entry) => ({
            ...entry,
            detail: entry.detail
              .replace(/ @ [0-9.]+/, ` @ ${price}`)
              .replace(/ cap [0-9.]+/, ` cap ${worst}`)
              .replace(/[(][$][0-9.,]+[)]/, `($${sum})`),
          });
          const sandbox = window.__KERF_SANDBOX__;
          sandbox.mangle = (message) => (message.t === "state" && Array.isArray(message.exec_log) ? { ...message, exec_log: message.exec_log.map(long) } : message);
          sandbox.mangleAnswer = (path, data) => (path === "/api/exec-log" && data && Array.isArray(data.rows) ? { ...data, rows: data.rows.map(long) } : undefined);
        },
        px,
        cap,
        usd,
      );
      await desk.run(4);
      await bottomTab("log");
      await desk.page.waitFor(() => document.querySelector("[data-exec-log] [data-log-said]") !== null, { what: "the log" });
      await desk.run(2);
      await desk.frame();
      const lines = await desk.page.evaluate(() =>
        [...document.querySelectorAll("[data-exec-log] tbody tr")].map((row) => {
          const said = row.querySelector("[data-log-said]");
          const answer = row.querySelector("[data-log-result] [data-log-text]");
          const cut = (el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
          const lineHeight = parseFloat(getComputedStyle(said).lineHeight) || 16;
          return { kind: said.dataset.logSaid, said: said.innerText.replace(/\s+/g, " ").trim(), cut: cut(said), lines: Math.round(said.getBoundingClientRect().height / lineHeight), answer: answer.innerText.replace(/\s+/g, " ").trim(), answerCut: cut(answer) };
        }),
      );
      const grouped = Number(px).toLocaleString("en-US");
      const sent = lines.filter((line) => line.kind === "ioc");
      const fills = lines.filter((line) => line.kind === "fill");
      assert.equal(sent.length, 2, `${at}: the two orders (${lines.map((line) => line.said).join(" | ")})`);
      assert.equal(fills.length, 2, `${at}: the two fills`);
      for (const line of [...sent, ...fills]) {
        assert.ok(line.said.includes(` at ${grouped}`), `${at}: the price with its separator (${line.said})`);
        assert.equal(line.cut, false, `${at}: "${line.said}" is whole`);
        // one line where there is room; a narrow panel (545 px at 855) gives the longest sentence three
        assert.ok(line.lines <= (width >= 1280 ? 2 : 3), `${at}: "${line.said}" takes ${line.lines} lines`);
        assert.equal(line.answerCut, false, `${at}: "${line.answer}" is whole`);
      }
      for (const line of sent) assert.ok(line.said.includes(`, no worse than ${Number(cap).toLocaleString("en-US")}`), `${at}: the worst price with its separator (${line.said})`);
      for (const line of fills) assert.ok(line.said.includes(` · $${Number(usd).toLocaleString("en-US", { minimumFractionDigits: 2 })} · By hand`), `${at}: the sum (${line.said})`);
      assert.equal(await desk.page.evaluate(() => document.querySelector("[data-exec-log]").getBoundingClientRect().width > document.querySelector("[data-bottom-body]").clientWidth + 1), false, `${at}: the table does not scroll sideways`);
      await shot(`execution-long-${name}-${width}x${height}`);
      await desk.page.evaluate(() => {
        window.__KERF_SANDBOX__.mangle = null;
        window.__KERF_SANDBOX__.mangleAnswer = null;
      });
      assert.deepEqual(desk.page.errors, [], `${at}: no console error`);
    }
  }
});

/** The new desk with a long HYPE and a short ETH. */
async function openWithPositions(width, height, more = {}) {
  await desk.open({ width, height, desk: "modes", labs: false, ...more });
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 300 });
  await desk.run(4);
  await desk.page.waitFor(() => document.querySelector('[data-bottom-tabs] [data-tab="positions"] [data-tab-count]')?.textContent.trim() === "2", { what: "the two positions" });
  await desk.frame();
}

/** The row of tabs as it stands: every tab with whether it is whole, the More button, where the bulk buttons are. */
const stripNow = () =>
  desk.page.evaluate(() => {
    const strip = document.querySelector("[data-bottom-tabs]");
    const row = strip.parentElement;
    const edge = strip.getBoundingClientRect();
    const tabs = [...strip.querySelectorAll("[data-tab]")].map((tab) => {
      const box = tab.getBoundingClientRect();
      return { id: tab.dataset.tab, whole: tab.style.display !== "none" && box.width > 0 && box.left >= edge.left - 0.5 && box.right <= edge.right + 0.5 };
    });
    // the things of the row, left to right: none stands on another
    const kids = [...row.children].map((el) => el.getBoundingClientRect()).filter((box) => box.width > 0);
    return {
      tabs: tabs.map((tab) => `${tab.id}${tab.whole ? "" : " cut"}`),
      more: strip.querySelector("[data-bottom-more]").style.display !== "none",
      bulkInRow: [...row.querySelectorAll("button")].some((button) => /Close losers/.test(button.textContent)),
      bulkLine: document.querySelector("[data-bulk-line]") !== null,
      overlaps: kids.filter((box, index) => index > 0 && box.left < kids[index - 1].right - 0.5).length,
      spills: row.scrollWidth > row.clientWidth + 1,
    };
  });

const toReviewAndBack = async () => {
  await press(desk, "F3");
  await desk.page.waitFor(() => document.querySelector("[data-desk-review]") !== null, { what: "REVIEW" });
  await press(desk, "F2");
  await desk.page.waitFor(() => document.querySelector("[data-bottom-tabs]") !== null, { what: "TRADING again" });
  await desk.frame();
  await sleep(150);
};

test("the tabs Positions, Orders and Execution are whole at every width, before and after Review and back; the bulk buttons never take their room", { skip }, async () => {
  for (const [width, height, bulk] of [
    [855, 893, "line"],
    [1024, 720, "line"],
    [1280, 720, "row"],
    [1440, 900, "row"],
  ]) {
    await openWithPositions(width, height);
    const want = { tabs: ["positions", "orders", "log"], more: false, bulkInRow: bulk === "row", bulkLine: bulk === "line", overlaps: 0, spills: false };
    assert.deepEqual(await stripNow(), want, `${width}x${height}, as opened`);
    for (const round of [1, 2]) {
      await toReviewAndBack();
      assert.deepEqual(await stripNow(), want, `${width}x${height}, after Review and back, round ${round}`);
    }
    if (width === 855) await shot("strip-855-after-review");
    // the strip is the same on every tab: the bulk buttons are of Positions alone, and leave with it
    for (const tab of ["orders", "log"]) {
      await desk.page.click((id) => document.querySelector(`[data-bottom-tabs] [data-tab="${id}"]`), tab);
      await desk.frame();
      assert.deepEqual(await stripNow(), { ...want, bulkInRow: false, bulkLine: false }, `${width}x${height}, the tab ${tab}`);
      await toReviewAndBack();
      assert.deepEqual(await stripNow(), { ...want, bulkInRow: false, bulkLine: false }, `${width}x${height}, the tab ${tab}, after Review and back`);
    }
    await desk.page.click(() => document.querySelector('[data-bottom-tabs] [data-tab="positions"]'));
    await desk.frame();
    assert.deepEqual(await stripNow(), want, `${width}x${height}, Positions again`);
    assert.deepEqual(desk.page.errors, [], `${width}x${height}: no console error`);
  }
});

const SIZES = [
  [1440, 900],
  [1280, 720],
  [855, 893],
];
const BULK_WORDS = ["Close losers", "Close winners", "Close 25% of all", "Close 50% of all"];
const bottomTab = async (id) => {
  await desk.page.click((name) => document.querySelector(`[data-bottom-tabs] [data-tab="${name}"]`), id);
  await desk.frame();
};
const pageText = () => desk.page.evaluate(() => document.body.innerText);

test("the bulk buttons say what they close, one space between the words; the question and the answer use the same words", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await openWithPositions(width, height);
    const bar = await desk.page.evaluate(() => {
      const box = document.querySelector("[data-bulk-bar]");
      const edge = (box.closest("[data-bulk-line]") ?? box.parentElement).getBoundingClientRect();
      return {
        // the words as they are drawn: a name in two pieces had the button's gap between them and read "Close  losers"
        words: [...box.querySelectorAll("button")].map((button) => button.innerText),
        pieces: [...box.querySelectorAll("button")].map((button) => button.childElementCount),
        heights: [...new Set([...box.querySelectorAll("button")].map((button) => Math.round(button.getBoundingClientRect().height)))],
        inside: box.getBoundingClientRect().right <= edge.right + 0.5 && box.getBoundingClientRect().left >= edge.left - 0.5,
        old: /Trim/.test(document.body.innerText),
      };
    });
    assert.deepEqual(bar.words, BULK_WORDS, `${at}: the four names`);
    assert.deepEqual(bar.pieces, [0, 0, 0, 0], `${at}: each name is one piece of text`);
    assert.equal(bar.heights.length, 1, `${at}: one height (${bar.heights})`);
    assert.ok(bar.inside, `${at}: the buttons are inside their row`);
    assert.equal(bar.old, false, `${at}: no "Trim" on the screen`);
    assert.deepEqual(await desk.page.evaluate(flatPressables, "[data-bulk-bar]"), [], `${at}: every button is seen as one`);
    // the question, and the answer
    await desk.clearRequests();
    await desk.page.click(() => [...document.querySelectorAll("[data-bulk-bar] button")].find((button) => button.innerText === "Close 50% of all"));
    await desk.page.waitFor(() => /^Close 50% of all\s/.test(document.querySelector('[role="dialog"]')?.innerText ?? ""), { what: "the question of Close 50% of all" });
    assert.equal((await desk.requests("/api/positions/bulk")).length, 0, `${at}: nothing is sent before the answer`);
    await shot(`bulk-question-${at}`);
    await desk.page.click(() => [...document.querySelectorAll('[role="dialog"] button')].find((button) => button.innerText.trim() === "Close 50% of all"));
    await desk.page.waitFor(() => document.querySelector("[data-bulk-result]") !== null, { what: "the answer" });
    // the window of the result has the words of the button, not the core's "trim 50%"
    assert.match(await desk.page.evaluate(() => document.querySelector("[data-bulk-result]").closest('[role="dialog"]').innerText), /^Close 50% of all/);
    await desk.run(2);
    const sent = await desk.requests("/api/positions/bulk");
    assert.equal(sent.length, 1, `${at}: one request`);
    assert.deepEqual([sent[0].body.action, sent[0].body.fraction], ["trim", 0.5], `${at}: the core's own action`);
    assert.match(await pageText(), /Close 50% of all: 2 positions closing, 0 left alone/, `${at}: the toast says the button's words`);
    assert.deepEqual(desk.page.errors, [], `${at}: no console error`);
  }
});

test("under a position's P&L: what the closed trades of the market came to, in words; whole at every width", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await openWithPositions(width, height);
    // a part of the long is closed: the figure is a sum, not a dash
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: false, usd: 500, reduce_only: true });
    await desk.run(4);
    await desk.frame();
    const lines = await desk.page.evaluate(() =>
      [...document.querySelectorAll("[data-realized]")].map((el) => ({ text: el.innerText.replace(/\s+/g, " ").trim(), cut: el.scrollWidth > el.clientWidth + 1, title: el.title || el.closest("[title]")?.title || "" })),
    );
    assert.ok(lines.length >= 2, `${at}: a line for each position (${lines.length})`);
    for (const line of lines) {
      assert.match(line.text, /^realized [-+−]?\$[\d,.]+$/, `${at}: ${line.text}`);
      assert.equal(line.cut, false, `${at}: "${line.text}" is whole`);
      assert.match(line.title, /since the desk started/, `${at}: the tooltip says since when`);
    }
    assert.doesNotMatch(await desk.text("[data-bottom-body]"), /\bsession\b/, `${at}: no "session" in the strip`);
    await shot(`positions-${at}`);
    assert.deepEqual(desk.page.errors, [], `${at}: no console error`);
  }
});

test("Execution on the demo page: orders and fills, no line of funding; a line is a sentence, a fill says its fee and whose it is; the times say their zone", { skip, timeout: 240_000 }, async () => {
  for (const [width, height, table] of [
    [1440, 900, "wide"],
    [1280, 720, "wide"],
    [1024, 720, "wide"],
    [855, 893, "tight"],
  ]) {
    const at = `${width}x${height}`;
    // no saved view: the page's own default
    await openWithPositions(width, height, { logView: null });
    // more than a minute of the simulated clock: the two positions are paid funding
    await desk.run(500);
    await bottomTab("log");
    await desk.page.waitFor(() => document.querySelector("[data-exec-log]") !== null, { what: "the log" });
    await desk.frame();
    const log = () =>
      desk.page.evaluate(() => {
        const off = -new Date().getTimezoneOffset();
        const zone = off === 0 ? "UTC" : `UTC${off > 0 ? "+" : "−"}${Math.floor(Math.abs(off) / 60)}${Math.abs(off) % 60 ? `:${String(Math.abs(off) % 60).padStart(2, "0")}` : ""}`;
        const rows = [...document.querySelectorAll("[data-exec-log] tbody tr")];
        const whole = (el) => {
          const cell = el.closest("td").getBoundingClientRect();
          const box = el.getBoundingClientRect();
          const text = el.closest("[data-log-text]");
          // (a text of the new desk takes a second line before it is cut: whole is neither cut at the side nor below)
          return box.width > 0 && box.right <= cell.right + 0.5 && text.scrollWidth <= text.clientWidth + 1 && text.scrollHeight <= text.clientHeight + 1;
        };
        const kindOf = (row) => row.querySelector("[data-log-said]")?.dataset.logSaid ?? "";
        return {
          zone,
          head: document.querySelector("[data-log-time-head]").innerText.trim(),
          headCut: document.querySelector("[data-log-time-head]").scrollWidth > document.querySelector("[data-log-time-head]").clientWidth + 1,
          headTitle: document.querySelector("[data-log-time-head]").title,
          heads: [...document.querySelectorAll("[data-exec-log] th")].map((th) => th.innerText.trim()),
          tight: document.querySelector("[data-exec-log]").dataset.logTight === "true",
          pressed: [...document.querySelectorAll("[data-log-view-bar] [aria-pressed=true]")].map((button) => button.innerText.trim()),
          kinds: rows.map(kindOf),
          // K.9: a line in words, the log's own line in its tooltip
          lines: rows.map((row) => {
            const said = row.querySelector("[data-log-said]");
            return { kind: kindOf(row), said: said?.innerText.replace(/\s+/g, " ").trim() ?? null, whole: said ? whole(said) : false, title: said?.title ?? "", answer: row.querySelector("[data-log-result] [data-log-text]").innerText.replace(/\s+/g, " ").trim(), cells: row.children.length };
          }),
          times: rows.slice(0, 3).map((row) => row.children[0].innerText.trim()),
          fills: rows.filter((row) => kindOf(row) === "fill").map((row) => {
            const fee = row.querySelector("[data-log-fee]");
            const usd = Number((row.querySelector("[data-log-detail]").title.match(/\(\$([\d.]+)\)/) ?? [])[1]);
            return { fee: fee?.innerText.trim() ?? null, whole: fee ? whole(fee) : false, title: fee?.title ?? "", usd, answer: row.querySelector("[data-log-result] [data-log-text]").innerText.trim() };
          }),
          spills: document.querySelector("[data-exec-log]").getBoundingClientRect().width > document.querySelector("[data-bottom-body]").clientWidth + 1,
        };
      });
    const orders = await log();
    assert.deepEqual(orders.pressed, ["Orders and fills"], `${at}: the view the demo page opens on`);
    assert.ok(!orders.kinds.includes("funding"), `${at}: no line of funding (${orders.kinds.join(" ")})`);
    assert.equal(orders.fills.length, 2, `${at}: the two fills`);
    for (const fill of orders.fills) {
      assert.match(fill.fee ?? "", /^· fee \$\d+\.\d\d$/, `${at}: the fee of a fill (${fill.answer})`);
      assert.ok(fill.whole, `${at}: "${fill.answer}" is whole in its cell`);
      assert.match(fill.title, /^Fee \$\d+\.\d\d: all of it Hyperliquid's taker fee\. KERF takes nothing on an order that fills at market\./, `${at}: whose it is`);
      // the sandbox's taker rate, 4.5 bps of the fill
      const paid = Number(fill.fee.match(/[\d.]+$/)[0]);
      assert.ok(Math.abs(paid - fill.usd * 0.00045) <= 0.006, `${at}: $${paid} is the taker fee of $${fill.usd}`);
    }
    // the zone of the times: in the head; the tight table holds a time to the second and says the zone alone
    assert.equal(orders.tight, table === "tight", `${at}: the tight table`);
    assert.equal(orders.head, table === "tight" ? orders.zone : `Time, ${orders.zone}`, `${at}: the head of the times`);
    assert.equal(orders.headCut, false, `${at}: the head is whole`);
    assert.ok(orders.headTitle.includes(orders.zone) && /Setup, Workspace, Time/.test(orders.headTitle), `${at}: the tooltip of the head`);
    for (const time of orders.times) assert.match(time, table === "tight" ? /^\d\d:\d\d:\d\d$/ : /^\d\d:\d\d:\d\d\.\d{3}$/, `${at}: a time (${time})`);
    assert.equal(orders.heads.includes("Result"), true, `${at}: the answer has its column`);
    // K.9: the line in words, as the Journal says it. No column of the log's own terms; they are one hover away
    assert.deepEqual(orders.heads.slice(1, 4), ["Market", "What happened", "Result"], `${at}: the columns`);
    for (const gone of ["Engine", "Action", "Ack"]) assert.ok(!orders.heads.includes(gone), `${at}: no ${gone} column (${orders.heads.join(" | ")})`);
    assert.ok(orders.lines.length >= 4, `${at}: the two orders and their fills`);
    for (const line of orders.lines) {
      assert.ok(line.said, `${at}: a line says what happened`);
      assert.ok(line.whole, `${at}: "${line.said}" is whole in its cell`);
      assert.equal(line.cells, orders.heads.length, `${at}: a cell under every head`);
      assert.doesNotMatch(`${line.said} ${line.answer}`, /\b(ioc|gtc|alo|oid|ack)\b| @ /i, `${at}: none of the log's own terms in the line`);
      assert.match(line.said, / · By hand$/, `${at}: who did it (${line.said})`);
      assert.ok(line.title.startsWith(`${line.kind} · manual\n`), `${at}: the tooltip is the line as the log has it (${JSON.stringify(line.title)})`);
    }
    const saidFills = orders.lines.filter((line) => line.kind === "fill");
    for (const line of saidFills) {
      assert.match(line.said, /^(Bought|Sold) [\d.,]+ at [\d.,]+ · \$[\d.,]+ · By hand$/, `${at}: a fill in words`);
      assert.match(line.answer, /^filled at market · fee \$\d+\.\d\d$/, `${at}: its answer in words`);
      assert.match(line.title, /\n(BUY|SELL) [\d.]+ @ [\d.]+/, `${at}: the fill as the log wrote it, in the tooltip`);
    }
    const sent = orders.lines.filter((line) => line.kind === "ioc");
    assert.equal(sent.length, 2, `${at}: the two market orders (${orders.lines.map((line) => line.kind).join(" ")})`);
    for (const line of sent) {
      assert.match(line.said, /^Sent at market: (buy|sell) [\d.,]+(?: at |, no worse than )[\d.,]+/, `${at}: an order in words`);
      assert.match(line.title, /\bIoc\b/, `${at}: the kind of request is in the tooltip`);
      assert.match(line.title, /\n(ack \d|paper: nothing was sent, so no ack)/, `${at}: the ack is in the tooltip`);
    }
    assert.equal(orders.spills, false, `${at}: the table does not scroll sideways`);
    await shot(`execution-${at}`);
    // a click on a line shows the log's own line under the sentence (a hover is not for a touch screen), a second one folds it
    const firstFill = () => [...document.querySelectorAll("[data-exec-log] tbody tr")].find((row) => row.querySelector('[data-log-said="fill"]'));
    await desk.page.click(firstFill);
    await desk.frame();
    const raw = await desk.page.evaluate(() => document.querySelector("[data-log-raw]")?.innerText.replace(/\s+/g, " ").trim() ?? null);
    assert.match(raw ?? "", /^fill · manual · (BUY|SELL) [\d.]+ @ [\d.]+ .* · taker$/, `${at}: the opened line`);
    await desk.page.click(firstFill);
    await desk.frame();
    assert.equal(await desk.count("[data-log-raw]"), 0, `${at}: folded again`);
    // Everything: the funding is there, one press away, and the fees stay
    await desk.page.click(() => [...document.querySelectorAll("[data-log-view-bar] button")].find((button) => button.innerText.trim() === "Everything"));
    await desk.frame();
    const all = await log();
    assert.ok(all.kinds.includes("funding"), `${at}: Everything has the funding (${all.kinds.join(" ")})`);
    assert.equal(all.fills.filter((fill) => fill.fee).length, 2, `${at}: the fees under Everything`);
    assert.deepEqual(desk.page.errors, [], `${at}: no console error`);
  }
});

test("the stop of a position: one line a person reads, the same word in the row and in the form, the take-profit under Add take profit; a Paper desk says the stop is simulated", { skip, timeout: 240_000 }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await openWithPositions(width, height);
    const entry = Object.fromEntries((await desk.state()).positions.map((p) => [p.coin, p.entry_px]));
    const openers = () => desk.page.evaluate(() => [...document.querySelectorAll('[data-act="move-sl"]')].map((button) => button.innerText.trim()));
    const open = async (index) => {
      await desk.page.click((i) => document.querySelectorAll('[data-act="move-sl"]')[i], index);
      await desk.page.waitFor(() => document.querySelector("[data-stop-form] [data-stop-lean]") !== null, { what: "the stop form" });
      await desk.frame();
    };
    const form = () =>
      desk.page.evaluate(() => {
        const box = document.querySelector("[data-stop-form]");
        if (!box) return null;
        const scroller = document.querySelector("[data-bottom-body]").getBoundingClientRect();
        const seen = (el) => {
          const r = el.getBoundingClientRect();
          return r.height > 0 && r.top >= scroller.top - 0.5 && r.bottom <= scroller.bottom + 0.5;
        };
        const tp = box.querySelector("[data-stop-tp]");
        return {
          line: box.querySelector("[data-stop-line]").innerText.replace(/\s+/g, " ").trim(),
          value: box.querySelector("[data-stop-line] input").value,
          says: box.querySelector("[data-stop-says]").innerText.replace(/\s+/g, " ").trim(),
          lineSeen: seen(box.querySelector("[data-stop-line]")),
          tp: tp ? tp.innerText.replace(/\s+/g, " ").trim() : null,
          tpSeen: tp ? seen(tp) : null,
          tpSays: box.querySelector("[data-tp-says]")?.innerText.replace(/\s+/g, " ").trim() ?? null,
          add: box.querySelector("[data-stop-add-tp]")?.innerText.trim() ?? null,
          heights: [...new Set([...box.querySelectorAll("button")].map((button) => Math.round(button.getBoundingClientRect().height)))],
          spills: box.scrollWidth > box.clientWidth + 1,
        };
      });
    const priceIn = (text) => Number(text.match(/= \$([\d,.]+)/)[1].replace(/,/g, ""));
    const confirm = () => desk.page.click(() => [...document.querySelectorAll("[data-stop-form] [data-stop-line] button")].find((button) => /^(Set|Move) stop$/.test(button.innerText.trim())));
    const closed = () => desk.page.waitFor(() => document.querySelector("[data-stop-form]") === null, { what: "the form closed" });

    // the long: the row's button and the form's button say the same
    assert.deepEqual(await openers(), ["Set stop", "Set stop"], `${at}: the rows' buttons`);
    await open(0);
    let now = await form();
    assert.match(now.line, /^Stop % price below entry = \$[\d,.]+ \+ Add take profit Set stop Cancel$/, `${at}: the line (${now.line})`);
    assert.equal(now.value, "2", `${at}: 2% to start with`);
    assert.ok(Math.abs(priceIn(now.says) - entry.HYPE * 0.98) < 0.01, `${at}: 2% below ${entry.HYPE} is ${now.says}`);
    assert.equal(now.tp, null, `${at}: the take-profit is not open`);
    assert.ok(now.lineSeen, `${at}: the line is in view`);
    assert.deepEqual(now.heights, [24], `${at}: the buttons are 24 px`);
    assert.equal(now.spills, false, `${at}: the form is inside the panel`);
    assert.deepEqual(await desk.page.evaluate(flatPressables, "[data-stop-form]"), [], `${at}: every button of the form is seen as one`);
    await shot(`stop-${at}`);
    // another distance, and the stop as a price
    await desk.typeInto("[data-stop-form] [data-stop-line] input", "3");
    now = await form();
    assert.ok(Math.abs(priceIn(now.says) - entry.HYPE * 0.97) < 0.01, `${at}: 3% below is ${now.says}`);
    await desk.page.click(() => [...document.querySelectorAll("[data-stop-form] [data-stop-line] .seg")].find((button) => button.innerText.trim() === "price"));
    await desk.frame();
    assert.equal((await form()).says, "the price the stop fires at", `${at}: an empty price`);
    await desk.typeInto("[data-stop-form] [data-stop-line] input", String(Math.round(entry.HYPE * 0.95 * 1000) / 1000));
    assert.match((await form()).says, /^= 5\.00% below entry$/, `${at}: a price says how far it is`);
    await desk.page.click(() => [...document.querySelectorAll("[data-stop-form] [data-stop-line] .seg")].find((button) => button.innerText.trim() === "%"));
    await desk.frame();
    assert.equal((await form()).value, "2", `${at}: back to a distance`);
    // set: one request, and the words of a desk that sends nothing to an exchange
    await desk.clearRequests();
    await confirm();
    await closed();
    await desk.run(2);
    let sent = await desk.requests("/api/positions/stop");
    assert.equal(sent.length, 1, `${at}: one request`);
    // (cover: the stop of the row is the position's. One that closed a part of it, placed for one order, closes all of it once it is set from here: L-10)
    assert.deepEqual(sent[0].body, { coin: "HYPE", cover: true, stop_pct: 2 }, `${at}: the stop alone`);
    let words = await pageText();
    assert.match(words, /HYPE: simulated stop set/, `${at}: the toast of a Paper desk`);
    assert.doesNotMatch(words, /sent to Hyperliquid/, `${at}: nothing says it went to the exchange`);
    assert.deepEqual(await openers(), ["Move stop", "Set stop"], `${at}: the row's button moves the stop now`);
    await desk.dismissToasts();
    // Enter in the field is the form's button (it did nothing, and the person took the stop for set); a distance that is refused sends nothing and says why
    await open(0);
    await desk.typeInto("[data-stop-form] [data-stop-line] input", "60");
    await desk.clearRequests();
    await press(desk, "Enter");
    await desk.frame();
    assert.equal((await desk.requests("/api/positions/stop")).length, 0, `${at}: 60% is not sent`);
    assert.match((await form()).line, /less than 50% away/, `${at}: Enter says why`);
    await desk.typeInto("[data-stop-form] [data-stop-line] input", "3");
    await press(desk, "Enter");
    await closed();
    await desk.run(2);
    sent = await desk.requests("/api/positions/stop");
    assert.deepEqual(sent.map((request) => request.body), [{ coin: "HYPE", cover: true, stop_pct: 3 }], `${at}: Enter sends it once`);
    await desk.dismissToasts();
    // Paper liquidates nothing: the column says the ticket's estimate, not a bare "none" (a narrow panel says it under the mark)
    const cells = await desk.page.evaluate(() => [...document.querySelectorAll("[data-liquidation]")].map((cell) => [cell.innerText.trim(), cell.title]));
    assert.equal(cells.length, width < 1000 ? 0 : 2, `${at}: the column Liquidation`);
    for (const [text, title] of cells) {
      assert.match(text, /^(~[\d,.]+|none in reach|none)$/, `${at}: ${text}`);
      assert.match(title, /^Paper does not liquidate you\. On Hyperliquid /, `${at}: ${title}`);
    }
    // move it, with a take-profit: the form's button is the row's word again
    await open(0);
    now = await form();
    assert.match(now.line, /Move stop Cancel$/, `${at}: the form's button (${now.line})`);
    assert.equal(now.add, "+ Add take profit");
    await desk.page.click(() => document.querySelector("[data-stop-add-tp]"));
    await desk.frame();
    await sleep(150);
    now = await form();
    assert.match(now.tp ?? "", /^Take profit One Several % above entry No take profit$/, `${at}: the take-profit's line (${now.tp})`);
    assert.equal(now.add, null, `${at}: the button that opened it is gone`);
    assert.ok(now.tpSeen, `${at}: the take-profit's line is in view`);
    await desk.typeInto("[data-stop-form] [data-stop-tp] input", "4");
    now = await form();
    assert.ok(Math.abs(priceIn(now.tpSays) - entry.HYPE * 1.04) < 0.01, `${at}: 4% above is ${now.tpSays}`);
    assert.deepEqual(await desk.page.evaluate(flatPressables, "[data-stop-form]"), [], `${at}: with the take-profit open, every button is seen as one`);
    await shot(`stop-take-profit-${at}`);
    // several: the rungs
    await desk.page.click(() => [...document.querySelectorAll("[data-stop-form] [data-stop-tp] .seg")].find((button) => button.innerText.trim() === "Several"));
    await desk.frame();
    assert.ok(await desk.exists("[data-stop-form] [data-stop-lean] input[aria-label], [data-stop-form] [data-stop-lean] [data-ladder-rows], [data-stop-form] [data-stop-lean] .w-\\[320px\\]"), `${at}: the rungs are under the line`);
    await shot(`stop-rungs-${at}`);
    await desk.page.click(() => [...document.querySelectorAll("[data-stop-form] [data-stop-tp] .seg")].find((button) => button.innerText.trim() === "One"));
    await desk.frame();
    await desk.clearRequests();
    await confirm();
    await closed();
    await desk.run(2);
    sent = await desk.requests("/api/positions/stop");
    assert.equal(sent.length, 1, `${at}: one request`);
    assert.deepEqual(sent[0].body, { coin: "HYPE", cover: true, stop_pct: 2, tp_pct: 4 }, `${at}: the stop and the take-profit`);
    assert.match(await pageText(), /HYPE: simulated stop moved/, `${at}: the toast`);
    await desk.dismissToasts();
    // the short: the stop is above the entry; Cancel sends nothing
    await desk.clearRequests();
    await open(1);
    now = await form();
    assert.match(now.line, /^Stop % price above entry = \$[\d,.]+ \+ Add take profit Set stop Cancel$/, `${at}: a short's line (${now.line})`);
    assert.ok(Math.abs(priceIn(now.says) - entry.ETH * 1.02) < 0.2, `${at}: 2% above ${entry.ETH} is ${now.says}`);
    await desk.page.click(() => [...document.querySelectorAll("[data-stop-form] [data-stop-line] button")].find((button) => button.innerText.trim() === "Cancel"));
    await closed();
    assert.equal((await desk.requests("/api/positions/stop")).length, 0, `${at}: Cancel sends nothing`);
    assert.deepEqual(desk.page.errors, [], `${at}: no console error`);
  }
});

const panelKinds = () => desk.page.evaluate(() => [...document.querySelectorAll("[data-panel-kind]")].map((panel) => panel.dataset.panelKind).sort());

test("a panel's cross: the second click of a double click does not hide the neighbour whose cross came under the pointer; half a second later a click is a click", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await desk.open({ width, height, desk: "modes", labs: false });
    assert.deepEqual(await panelKinds(), ["chart", "dom", "order", "positions"], `${at}: Standard`);
    // the book's cross: when the book leaves, the chart takes its room and the chart's cross stands where the book's was
    const box = await desk.page.click(() => document.querySelector('[data-panel-kind="dom"] [data-ws-btn="close"]'));
    await sleep(100);
    const under = await desk.page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-ws-btn]")?.dataset.wsBtn ?? null, box);
    // (a narrow head folds its buttons another way: there the second click meets no cross, and must still hide nothing)
    if (width >= 1280) assert.equal(under, "close", `${at}: a cross is under the pointer again`);
    await desk.page.mouse("mousePressed", box.x, box.y);
    await desk.page.mouse("mouseReleased", box.x, box.y);
    await desk.frame();
    assert.deepEqual(await panelKinds(), ["chart", "order", "positions"], `${at}: one panel went, not two (under the pointer: ${under})`);
    assert.match(await pageText(), /Order book panel hidden/, `${at}: the note names the one that went`);
    await shot(`cross-${at}`);
    // a press that was not taken changed nothing; from 400 ms after the hide a cross is a cross
    await sleep(450);
    await desk.page.click(() => document.querySelector('[data-panel-kind="chart"] [data-ws-btn="close"]'));
    await desk.frame();
    assert.deepEqual(await panelKinds(), ["order", "positions"], `${at}: the later click hides the chart`);
    assert.deepEqual(desk.page.errors, [], `${at}: no console error`);
  }
});

test("Clean is the chart and the order form alone; its card says so; the Panels menu brings the rest back", { skip }, async () => {
  for (const [width, height] of SIZES) {
    const at = `${width}x${height}`;
    await openWithPositions(width, height);
    await desk.page.click(() => document.querySelector("[data-desk-layout-menu]"));
    await desk.page.waitFor(() => document.querySelector('[data-desk-layout-item="clean"]') !== null, { what: "the Layout menu" });
    const card = await desk.page.evaluate(() => {
      const el = document.querySelector('[data-desk-layout-item="clean"]');
      return { text: el.innerText.replace(/\s+/g, " ").trim(), cut: [...el.querySelectorAll("*")].filter((part) => part.childElementCount === 0 && part.scrollWidth > part.clientWidth + 1).length };
    });
    assert.match(card.text, /^Clean Only the chart and Order; the rest is in Panels/, `${at}: the card (${card.text})`);
    assert.equal(card.cut, 0, `${at}: the card's words are whole`);
    await shot(`clean-card-${at}`);
    await desk.page.click(() => document.querySelector('[data-desk-layout-item="clean"]'));
    await desk.page.waitFor(() => document.querySelector("[data-desk-layout-menu]")?.dataset.deskLayout === "clean", { what: "the Clean layout" });
    await desk.frame();
    assert.deepEqual(await panelKinds(), ["chart", "order"], `${at}: two panels`);
    const boxes = await desk.page.evaluate(() => Object.fromEntries([...document.querySelectorAll("[data-panel-kind]")].map((panel) => [panel.dataset.panelKind, Math.round(panel.getBoundingClientRect().width)])));
    assert.ok(boxes.chart > boxes.order, `${at}: the chart is the wide one (${boxes.chart} and ${boxes.order})`);
    // the positions are still the person's: the ticket shows the one of its market, and the bar its day
    assert.match(await desk.text('[data-panel-kind="order"]'), /Long/, `${at}: the ticket still shows the position of its market`);
    await shot(`clean-${at}`);
    // the rest is in Panels: the strip comes back from there
    await desk.page.click(() => document.querySelector("[data-desk-panels-menu]"));
    await desk.page.waitFor(() => document.querySelector('[data-desk-menu="panels"]') !== null, { what: "the Panels menu" });
    const add = await desk.page.evaluate(() => [...document.querySelectorAll('[data-desk-menu="panels"] [data-panels-add]')].map((tile) => tile.dataset.panelsAdd));
    for (const kind of ["positions", "dom"]) assert.ok(add.includes(kind), `${at}: ${kind} is among the panels to add (${add.join(" ")})`);
    await shot(`clean-panels-${at}`);
    await desk.page.click(() => document.querySelector('[data-desk-menu="panels"] [data-panels-add="positions"]'));
    await desk.page.waitFor(() => document.querySelector('[data-panel-kind="positions"]') !== null, { what: "the strip again" });
    assert.deepEqual(await panelKinds(), ["chart", "order", "positions"], `${at}: the strip is back`);
    assert.deepEqual(desk.page.errors, [], `${at}: no console error`);
  }
});
