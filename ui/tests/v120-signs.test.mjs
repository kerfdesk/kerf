// v1.2.0, brief B1 item 3: honest signs.
//
// The live defect: a uPnL of -$0.0015 was printed as a green "+$0.00". The rule (src/format.ts): a sign comes from the RAW value,
// never from the rounded text. Below a cent a figure goes to four decimals (-$0.0015) so its sign is true; dust under a hundredth of a
// cent (float noise: -1e-12) is an unsigned zero; an exact zero is neutral (the positions table writes it "$0.00"). The tone (green,
// red, neutral) comes from the sign of the raw value too. Pure first, then the positions row, the bulk dialog and the markout cells
// of the execution log in headless Chrome on the sandbox, at 1280x720 and 1920x1080.
//
// KERF_SHOTS=<folder> saves screenshots. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { fmtPct, fmtPnlUsd, fmtSavings, fmtSignedBps, fmtSignedUsd, pnlSign, pnlTone } from "../src/format.ts";
import { skip, startDesk } from "./desk-page.mjs";

// ---- pure ----

test("a loss under a cent is never written +$0.00: it goes to four decimals, red", () => {
  assert.equal(fmtSignedUsd(-0.0015), "-$0.0015");
  assert.equal(fmtPnlUsd(-0.0015), "-$0.0015");
  assert.equal(pnlTone(-0.0015), "text-ask");
  assert.equal(fmtSignedUsd(0.0015), "+$0.0015");
  assert.equal(pnlTone(0.0015), "text-bid");
  // the cent after rounding is a cent
  assert.equal(fmtSignedUsd(-0.004999), "-$0.0050");
  assert.equal(fmtSignedUsd(-0.005), "-$0.01");
  assert.equal(fmtSignedUsd(-12.5), "-$12.50");
  assert.equal(fmtSignedUsd(1234.5), "+$1,234.50");
});

test("zero is neutral, dust is zero, and nothing negative is written with a plus", () => {
  // the positions table: an exact zero and float noise are a bare $0.00 in the neutral tone
  assert.equal(fmtPnlUsd(0), "$0.00");
  assert.equal(fmtPnlUsd(-0), "$0.00");
  assert.equal(fmtPnlUsd(-1e-12), "$0.00");
  assert.equal(fmtPnlUsd(1e-12), "$0.00");
  for (const v of [0, -0, 1e-12, -1e-12]) {
    assert.equal(pnlSign(v), 0, String(v));
    assert.equal(pnlTone(v), "text-fg-dim", String(v));
    assert.equal(pnlTone(v, true), "text-fg-faint", String(v));
  }
  // the shared formatter: an exact zero keeps its plus (accounts, analytics and the journal write it so), a loss that is noise has no sign
  assert.equal(fmtSignedUsd(0), "+$0.00");
  assert.equal(fmtSignedUsd(-1e-12), "$0.00");
  // a null is a dash, never a zero
  for (const odd of [null, undefined, NaN, Infinity]) {
    assert.equal(fmtPnlUsd(odd), "—");
    assert.equal(pnlTone(odd), "text-fg-dim");
  }
});

test("the tone follows the raw value, not the rounded text: a sweep of awkward values", () => {
  const values = [-1e-12, -0.00004, -0.00005, -0.0001, -0.0015, -0.004999, -0.005, -0.0049999, -0.0099, -0.01, -0.5, -7.777, -1e6, 0.00005, 0.0001, 0.0015, 0.004999, 0.005, 0.5, 1e6];
  for (const v of values) {
    for (const [name, text] of [
      ["fmtSignedUsd", fmtSignedUsd(v)],
      ["fmtPnlUsd", fmtPnlUsd(v)],
      ["fmtSignedUsd 4", fmtSignedUsd(v, 4)],
      ["fmtSignedUsd 0", fmtSignedUsd(v, 0)],
      ["fmtPct", fmtPct(v)],
      ["fmtSignedBps", fmtSignedBps(v)],
      ["fmtSavings", fmtSavings(v)],
    ]) {
      if (v < 0) assert.ok(!text.startsWith("+"), `${name}(${v}) = ${text}: a negative number is never written with a plus`);
      if (v < 0) assert.ok(!/^\+/.test(text.replace(/^[^\d+-]*/, "")), `${name}(${v}) = ${text}`);
    }
    const tone = pnlTone(v);
    if (v < 0) assert.notEqual(tone, "text-bid", `${v} is never green`);
    if (v > 0) assert.notEqual(tone, "text-ask", `${v} is never red`);
    // the tone and the text agree: what is written with a minus is red, what is written with a plus is green
    const text = fmtPnlUsd(v);
    if (text.startsWith("-")) assert.equal(tone, "text-ask", `${v}: ${text}`);
    if (text.startsWith("+")) assert.equal(tone, "text-bid", `${v}: ${text}`);
    if (!/^[+-]/.test(text)) assert.equal(tone, "text-fg-dim", `${v}: ${text}`);
  }
});

test("every formatter that writes a sign: a negative is never written with a plus (percent and bps keep their width: a loss that rounds to zero is an unsigned zero)", () => {
  assert.equal(fmtPct(-0.001), "0.00%");
  assert.equal(fmtPct(0.001), "+0.00%");
  assert.equal(fmtPct(-0.4), "-0.40%");
  assert.equal(fmtPct(0), "+0.00%");
  assert.equal(fmtSignedBps(-0.004), "0.00 bps");
  assert.equal(fmtSignedBps(-0.008, 1), "0.0 bps", "the Radar's oracle gap column keeps its one decimal");
  assert.equal(fmtSignedBps(0.004), "+0.00 bps");
  assert.equal(fmtSignedBps(-1.234, 1), "-1.2 bps");
  assert.equal(fmtSignedBps(-1e-9), "0.00 bps", "noise carries no sign at all");
  assert.equal(fmtSavings(-0.0024), "-$0.0024");
  assert.equal(fmtSavings(-0.00001), "$0.0000");
  assert.equal(fmtSavings(0.0035748), "+$0.0036");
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
  desk = await startDesk("v120-signs");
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

/** The page gets these figures on its HYPE position, and (when given) this execution log, until `null`. */
const give = (spec) =>
  sim((s) => {
    window.__spec = s;
    window.__KERF_SANDBOX__.mangle = (message) => {
      if (message.t !== "state" || !window.__spec) return message;
      const { pos, log } = window.__spec;
      const out = { ...message };
      if (pos) out.positions = message.positions.map((p) => ({ ...p, ...pos }));
      if (log) {
        out.exec_log = log.slice(0, 120);
        out.exec_log_total = log.length;
      }
      return out;
    };
    window.__KERF_SANDBOX__.mangleAnswer = (route) => (route === "/api/exec-log" && window.__spec?.log ? { rows: window.__spec.log, total: window.__spec.log.length } : undefined);
  }, spec);

/** what the positions row shows for the unrealized and the realized figure: the text and the colour class */
const cells = () =>
  sim(() => {
    const read = (selector) => {
      const el = document.querySelector(`[data-bottom-panel] ${selector}`);
      return el ? { text: el.textContent.replace(/^realized\s*/, "").trim(), cls: el.className } : null;
    };
    return { upnl: read("[data-upnl]"), realized: read("[data-realized]") };
  });

const CASES = [
  { name: "a loss under a cent", pos: { upnl: -0.0015, realized: -0.0004 }, upnl: "-$0.0015", realized: "-$0.0004", tone: "text-ask" },
  { name: "a gain under a cent", pos: { upnl: 0.0015, realized: 0.0004 }, upnl: "+$0.0015", realized: "+$0.0004", tone: "text-bid" },
  { name: "an exact zero", pos: { upnl: 0, realized: 0 }, upnl: "$0.00", realized: "$0.00", tone: "text-fg-dim" },
  { name: "float noise below a hundredth of a cent", pos: { upnl: -1e-12, realized: 1e-12 }, upnl: "$0.00", realized: "$0.00", tone: "text-fg-dim" },
  { name: "a loss that rounds to half a cent", pos: { upnl: -0.004999, realized: -0.004999 }, upnl: "-$0.0050", realized: "-$0.0050", tone: "text-ask" },
  { name: "a loss of dollars", pos: { upnl: -12.5, realized: -3.25 }, upnl: "-$12.50", realized: "-$3.25", tone: "text-ask" },
  { name: "a gain of dollars", pos: { upnl: 1234.5, realized: 0.01 }, upnl: "+$1,234.50", realized: "+$0.01", tone: "text-bid" },
];

for (const size of SIZES) {
  const [width, height] = size;
  const at = `${width}x${height}`;

  test(`${at}: the positions row writes the sign of the raw value and takes its tone from it`, { skip }, async () => {
    await desk.open({ width, height });
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 1500 });
    await desk.run(30);
    await desk.bottomTab("^Positions");
    for (const c of CASES) {
      await give({ pos: c.pos });
      await desk.run(2);
      await desk.page.waitFor((want) => document.querySelector("[data-bottom-panel] [data-upnl]")?.textContent.trim() === want, { args: [c.upnl], what: `${c.name}: ${c.upnl}` });
      const got = await cells();
      assert.equal(got.upnl.text, c.upnl, `${c.name}: unrealized`);
      assert.equal(got.realized.text, c.realized, `${c.name}: realized`);
      assert.ok(got.upnl.cls.split(/\s+/).includes(c.tone), `${c.name}: unrealized is ${c.tone}, class "${got.upnl.cls}"`);
      const soft = { "text-ask": "text-ask-soft/85", "text-bid": "text-bid/85", "text-fg-dim": "text-fg-faint" }[c.tone];
      assert.ok(got.realized.cls.split(/\s+/).includes(soft), `${c.name}: realized is ${soft}, class "${got.realized.cls}"`);
      if (c.upnl.startsWith("-")) assert.ok(!got.upnl.cls.includes("text-bid"), `${c.name}: a loss is never green`);
    }
    // the live defect: -$0.0015 is red and says so
    await give({ pos: { upnl: -0.0015, realized: -0.0004 } });
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-bottom-panel] [data-upnl]")?.textContent.trim() === "-$0.0015", { what: "the loss" });
    await shot(`signs-${at}-positions`);
    assert.deepEqual(errors(), []);
  });

  test(`${at}: the bulk dialog writes the same honest figures for what it would close`, { skip }, async () => {
    await desk.open({ width, height });
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 1500 });
    await desk.run(30);
    await desk.bottomTab("^Positions");
    await give({ pos: { upnl: -0.0015, realized: 0 } });
    await desk.run(2);
    await desk.page.waitFor(() => document.querySelector("[data-bottom-panel] [data-upnl]")?.textContent.trim() === "-$0.0015", { what: "the loss" });
    await desk.press("Losers", "[data-bulk-bar]");
    await desk.page.waitFor(() => document.querySelector("[data-bulk-list]") !== null, { what: "the bulk dialog" });
    const dialog = await sim(() => {
      const list = document.querySelector("[data-bulk-list]");
      const figure = [...list.querySelectorAll("span")].find((s) => /\$/.test(s.textContent));
      return { row: figure?.textContent.trim(), cls: figure?.className, total: list.parentElement.innerText.replace(/\s+/g, " ") };
    });
    assert.equal(dialog.row, "-$0.0015");
    assert.ok(dialog.cls.includes("text-ask") && !dialog.cls.includes("text-bid"), `red: ${dialog.cls}`);
    assert.match(dialog.total, /1 position to close · unrealized -\$0\.0015/);
    await shot(`signs-${at}-bulk`);
    await desk.key("Escape");
    assert.deepEqual(errors(), []);
  });

  test(`${at}: a markout that rounds to zero is a bare 0.0, its tooltip has the exact figure with its true sign, and a loss is never a +0.0`, { skip }, async () => {
    const row = (seq, extra) => ({ seq, t_ms: 1_795_800_000_000 + seq * 1000, owner: "manual", kind: "fill", coin: "HYPE", detail: "BUY 1 @ 64.119", result: "taker", ok: true, paper: true, fill: true, ack_ms: null, decide_us: null, sign_us: null, ...extra });
    const log = [
      row(4, { m5_bps: -0.03, m5_usd: -0.0015, m30_bps: 0.04, m30_usd: 0.0021 }),
      row(3, { m5_bps: -1.234, m5_usd: -0.0123, m30_bps: 1.234, m30_usd: 0.0123 }),
      row(2, { m5_bps: 0, m5_usd: 0, m30_bps: -0.004, m30_usd: -0.00004 }),
      row(1, {}),
    ];
    await desk.open({ width, height });
    await give({ log });
    await desk.run(2);
    await desk.bottomTab("^Execution log");
    await desk.page.waitFor(() => document.querySelectorAll("[data-log-row]").length === 4, { what: "the four rows" });
    // v1.2.3: a log table narrower than 1240 px leaves the four timing columns out (+5 s, +30 s, Decide, Sign) so that it fits; the sign of a markout is read in the wide table
    const drawn = await sim(() => [...document.querySelectorAll("[data-exec-log] thead th")].some((th) => th.textContent.trim() === "+5s"));
    assert.equal(drawn, width >= 1920, `the +5 s column is in the table of ${at} only if it is wide`);
    if (!drawn) return;
    const read = await sim(() =>
      [...document.querySelectorAll("[data-log-row]")].map((tr) => {
        const cells = [...tr.querySelectorAll("td")];
        return [cells[6], cells[7]].map((td) => ({ text: td.textContent.trim(), title: td.title, cls: td.className }));
      }),
    );
    // newest first: seq 4, 3, 2, 1
    assert.equal(read[0][0].text, "0.0", "-0.03 bps shows as a bare 0.0");
    assert.equal(read[0][0].title, "+5 s markout -0.03 bps · −$0.0015", "and its tooltip has the true sign");
    assert.ok(!read[0][0].cls.includes("text-bid") && !read[0][0].cls.includes("text-ask"), "neutral");
    assert.equal(read[0][1].text, "0.0");
    assert.equal(read[0][1].title, "+30 s markout +0.04 bps · +$0.0021");
    assert.equal(read[1][0].text, "−1.2");
    assert.equal(read[1][0].title, "+5 s markout -1.23 bps · −$0.01");
    assert.ok(read[1][0].cls.includes("text-ask"));
    assert.equal(read[1][1].text, "+1.2");
    assert.ok(read[1][1].cls.includes("text-bid"));
    assert.equal(read[2][0].text, "0.0");
    assert.equal(read[2][0].title, "+5 s markout +0.00 bps · +$0.00", "an exact zero keeps its plus");
    assert.equal(read[2][1].text, "0.0");
    assert.equal(read[2][1].title, "+30 s markout 0.00 bps · $0.00", "a loss of 0.004 bps and of 0.00004 dollars is an unsigned zero, never a plus");
    assert.ok(read.every((cells) => cells.every((c) => !/^\+0\.0$/.test(c.text))), "no +0.0 cell");
    await shot(`signs-${at}-markouts`);
    assert.deepEqual(errors(), []);
  });
}
