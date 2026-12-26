// v1.2.3, the Execution Log's default view: ORDERS AND FILLS. A fresh folder opens the log on the lines of an order's life, the fills and every line that failed or
// was refused; the engines' and guards' notes, the connection and market list reads, funding and the proposals' lines are one click away, and the log says how many
// lines the view leaves out ("12 more lines hidden - show all") so a quiet log is never taken for a silent desk. A folder that was used before keeps showing everything
// until its person chooses, and a saved choice is kept. A failed line and a line of the emergency kinds are never left out.
//   - the rules, on their own (no browser): which kind is an order's, what is critical, the split and its count, the words of the note, the section;
//   - in headless Chrome on the desk's simulated core, with lines of every sort put into the log: the default of a fresh folder, the note and its count, the click that
//     shows all, the choice that is kept and heard again after a reload, a used folder's default, a saved choice in either kind of folder, and a critical line in the view.
// Every browser test fails on any pageerror or console.error. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { workspacePrefs } from "./chart-lab.mjs";
import { presetWorkspace } from "../src/workspaceTree.ts";
import { folderWasUsed } from "../src/freshFolder.ts";
import { createPrefsStore } from "../src/prefsStore.ts";
import { CRITICAL_KINDS, ORDER_KINDS, defaultLogView, hiddenNote, isCriticalRow, isOrderRow, logViewNow, parseLogView, splitLog, startLogView } from "../src/logView.ts";

// ---------------------------------------------------------------------------------------------
// the rules

const row = (kind, ok = true) => ({ kind, ok });

describe("the log view's rules", () => {
  test("an order's life and a fill are in ORDERS AND FILLS; the desk's own notes are not", () => {
    for (const kind of ["place", "modify", "cancel", "cancels", "fill", "close", "move", "stop", "protect", "trigger", "batch", "ladder", "entry", "ioc", "reverse", "bulk", "basket", "flatten", "pair", "copy"]) {
      assert.equal(isOrderRow(row(kind)), true, kind);
    }
    for (const kind of ["meta", "start", "mode", "agent", "dms", "funding", "leverage", "tilt", "weekend", "rule", "proposal", "xray", "drill", "demo", "expiry", "resync", "shield", "verdict", "ext", "group", "dom", "guard", "note", "simulated", "sandbox", "something-new"]) {
      assert.equal(isOrderRow(row(kind)), false, kind);
    }
  });

  test("a line that failed or was refused is an order's line whatever its kind: an error is never left out", () => {
    for (const kind of ["meta", "tilt", "funding", "proposal", "dms", "something-new", "place"]) {
      assert.equal(isOrderRow(row(kind, false)), true, kind);
      assert.equal(isCriticalRow(row(kind, false)), true, kind);
    }
  });

  test("the emergency kinds are critical and are in the view whatever else", () => {
    for (const kind of CRITICAL_KINDS) {
      assert.equal(isCriticalRow(row(kind)), true, kind);
      assert.equal(isOrderRow(row(kind)), true, kind);
      assert.equal(ORDER_KINDS.has(kind), true, `${kind} is listed with the orders too`);
    }
    assert.equal(isCriticalRow(row("fill")), false);
    assert.equal(isCriticalRow(row("meta")), false);
  });

  test("the split keeps the order of the lines, says how many it leaves out, and EVERYTHING is the list as it was", () => {
    const rows = [row("meta"), row("place"), row("tilt"), row("fill"), row("funding"), row("meta", false), row("kill"), row("proposal")];
    const orders = splitLog(rows, "orders");
    assert.deepEqual(orders.shown, [rows[1], rows[3], rows[5], rows[6]]);
    assert.equal(orders.hidden, 4);
    const all = splitLog(rows, "all");
    assert.equal(all.shown, rows, "the same list");
    assert.equal(all.hidden, 0);
    assert.deepEqual(splitLog([], "orders"), { shown: [], hidden: 0 });
  });

  test("the note says the count and the way out", () => {
    assert.equal(hiddenNote(12), "12 more lines hidden - show all");
    assert.equal(hiddenNote(1), "1 more line hidden - show all");
  });

  test("a section is read leniently, and the default is orders in a fresh folder and everything in a used one", () => {
    assert.equal(parseLogView({ v: 1, view: "orders" }), "orders");
    assert.equal(parseLogView({ v: 1, view: "all" }), "all");
    for (const odd of [undefined, null, {}, { v: 1 }, { v: 1, view: "most" }, { v: 2, view: "all" }, "all", 3]) assert.equal(parseLogView(odd), null, JSON.stringify(odd));
    assert.equal(defaultLogView({ names: [], answered: true }), "orders");
    assert.equal(defaultLogView({ names: ["workspace"], answered: true }), "all");
    assert.equal(defaultLogView({ names: [], answered: false }), "all", "a core that did not answer tells nothing: nothing is taken away");
    assert.equal(folderWasUsed({ names: [], answered: true }, true), true, "the website's demo counts as a used folder for the other settings");
    // v1.3.1: the demo page opens the log on orders and fills whatever its settings hold (its market pays funding every minute)
    for (const first of [{ names: [], answered: true }, { names: ["workspace", "setup"], answered: true }, { names: [], answered: false }]) assert.equal(defaultLogView(first, true), "orders", JSON.stringify(first));
  });

  test("written down at the first read, once, and the first start's own sections do not change a fresh folder's view", async () => {
    const make = async (sections) => {
      const store = createPrefsStore();
      const sent = [];
      store.start({
        get: () => Promise.resolve({ schema_version: 1, sections }),
        post: (path, body) => {
          sent.push(body);
          return Promise.resolve({ schema_version: 1, sections: { ...sections, [body.section]: body.value } });
        },
        onPush: () => {},
        setTimer: (run) => setTimeout(run, 0),
        clearTimer: (handle) => clearTimeout(handle),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { store, sent };
    };
    const fresh = await make({});
    assert.equal(logViewNow(fresh.store), "orders");
    startLogView(fresh.store);
    fresh.store.save("setup", { v: 1, welcomed: true });
    await fresh.store.flush();
    assert.equal(logViewNow(fresh.store), "orders", "still orders once the folder holds the first start's sections");
    assert.deepEqual(fresh.sent.filter((body) => body.section === "logview"), [{ section: "logview", value: { v: 1, view: "orders" } }]);
    const used = await make({ density: { v: 1, density: "compact" } });
    startLogView(used.store);
    await used.store.flush();
    assert.equal(logViewNow(used.store), "all");
    assert.deepEqual(used.sent.filter((body) => body.section === "logview"), [], "nothing is written for a used folder");
    const chosen = await make({ logview: { v: 1, view: "orders" }, density: { v: 1, density: "compact" } });
    startLogView(chosen.store);
    await chosen.store.flush();
    assert.equal(logViewNow(chosen.store), "orders", "a saved choice is kept");
    assert.deepEqual(chosen.sent, [], "and never written over");
  });
});

// ---------------------------------------------------------------------------------------------
// the page

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v123-log-view");
});
after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const sections = () => desk.page.evaluate(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections ?? {});
const seed = (list) => ({ "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: list }) });
const savedView = async (view) => {
  await desk.page.waitFor((want) => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.logview?.view === want, { args: [view], what: `the view (${view}) kept in the settings` });
  return (await sections()).logview;
};

/** lines of every sort, with words of their own so the page can be asked which of them it shows */
const LINES = [
  ["place", true, "W2 order placed"],
  ["fill", true, "W2 fill line"],
  ["meta", true, "W2 market list read"],
  ["tilt", true, "W2 tilt note"],
  ["funding", true, "W2 funding note"],
  ["meta", false, "W2 read failed"],
  ["kill", true, "W2 emergency kill"],
  ["proposal", true, "W2 proposal waiting"],
  ["cancel", false, "W2 cancel refused"],
];
const rows = () =>
  LINES.map(([kind, ok, detail], i) => ({ seq: 9001 + i, t_ms: Date.now() - (LINES.length - i) * 1000, owner: kind === "meta" ? "feed" : "manual", kind, coin: "HYPE", detail, result: ok ? "ok" : "refused", ok, paper: true, ...(kind === "fill" ? { fill: true } : {}) }));

async function injectLines() {
  await desk.page.evaluate((extra) => {
    const box = window.__KERF_SANDBOX__;
    const was = box.mangle;
    box.mangle = (m) => {
      const out = was ? was(m) : m;
      return out.t === "state" ? { ...out, exec_log: [...extra, ...(out.exec_log ?? [])], exec_log_total: (out.exec_log_total ?? 0) + extra.length } : out;
    };
  }, rows());
  await desk.run(4);
}
async function openLog() {
  await desk.bottomTab("^Execution log");
  await desk.page.waitFor(() => document.querySelector("[data-exec-log]") !== null && /W2 order placed/.test(document.querySelector("[data-bottom-body]")?.innerText ?? ""), { what: "the log with the injected lines" });
}
const logFacts = () =>
  desk.page.evaluate((all) => {
    const text = document.querySelector("[data-bottom-body]")?.innerText ?? "";
    return {
      seen: all.filter(([, , detail]) => text.includes(detail)).map(([, , detail]) => detail),
      lines: Number(document.querySelector("[data-exec-log]")?.dataset.execLog ?? 0),
      bar: document.querySelector("[data-log-view-bar]")?.dataset.logView ?? null,
      note: document.querySelector("[data-log-hidden]")?.textContent.replace(/\s+/g, " ").trim() ?? null,
      hiddenCount: Number(document.querySelector("[data-log-hidden]")?.dataset.logHidden ?? 0),
      pressed: [...document.querySelectorAll("[data-log-view-bar] button[aria-pressed='true']")].map((b) => b.textContent.trim()),
    };
  }, LINES);

const ORDER_LINES = ["W2 order placed", "W2 fill line", "W2 read failed", "W2 emergency kill", "W2 cancel refused"];
const NOTE_LINES = ["W2 market list read", "W2 tilt note", "W2 funding note", "W2 proposal waiting"];

test("a fresh folder opens the log on orders and fills: a failed line and an emergency line are in it, the desk's notes are not, and the note says how many are left out", { skip, timeout: 180_000 }, async () => {
  await desk.open({ width: 1600, height: 900, firstRun: true, labs: false });
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup?.welcomed === true, { what: "the first start remembered" });
  assert.deepEqual(await savedView("orders"), { v: 1, view: "orders" }, "the default is written down with the first start");
  // the first start is the CLEAN workspace: its log is a panel of the workspace; the classic page has the bottom panel
  await desk.press("^Clean$", "[data-cockpit-switch]");
  await desk.page.waitFor(() => document.querySelector("[data-bottom-panel]") !== null, { what: "the classic page" });
  await injectLines();
  await openLog();
  const facts = await logFacts();
  assert.equal(facts.bar, "orders");
  assert.deepEqual(facts.pressed, ["Orders and fills"]);
  for (const detail of ORDER_LINES) assert.ok(facts.seen.includes(detail), `${detail} is shown`);
  for (const detail of NOTE_LINES) assert.ok(!facts.seen.includes(detail), `${detail} is not`);
  // the note: how many, and the way out
  assert.ok(facts.hiddenCount >= NOTE_LINES.length, `at least the ${NOTE_LINES.length} notes are counted (${facts.hiddenCount})`);
  assert.equal(facts.note, `${facts.hiddenCount} more lines hidden - show all`);
  // the count is the whole log's: what EVERYTHING would add
  await desk.page.click(() => document.querySelector("[data-log-hidden]"));
  await desk.frame();
  const all = await logFacts();
  assert.equal(all.bar, "all");
  assert.deepEqual(all.pressed, ["Everything"]);
  for (const detail of [...ORDER_LINES, ...NOTE_LINES]) assert.ok(all.seen.includes(detail), `${detail} is shown under Everything`);
  assert.equal(all.lines - facts.lines, facts.hiddenCount, "the note counted exactly what the click added");
  assert.equal(all.note, null, "nothing is hidden: no note");
  assert.deepEqual(await savedView("all"), { v: 1, view: "all" });
  // and back, with the segment
  await desk.press("^Orders and fills$", "[data-log-view-bar]");
  await desk.frame();
  assert.equal((await logFacts()).bar, "orders");
  assert.deepEqual(await savedView("orders"), { v: 1, view: "orders" });
  // the next start of the same folder: the choice stands, and the first start's own sections did not turn a fresh folder's view into everything
  const file = await desk.page.evaluate(() => localStorage.getItem("kerf.sandbox.prefs"));
  await desk.open({ width: 1600, height: 900, labs: false, prefs: { "kerf.sandbox.prefs": file } });
  await desk.page.waitFor(() => document.querySelector("[data-bottom-panel]") !== null, { what: "the classic page the person left it on" });
  await injectLines();
  await openLog();
  assert.equal((await logFacts()).bar, "orders");
  assert.deepEqual(errors(), []);
});

test("a critical line is never filtered out: an emergency kind and a line that failed show in the orders view whatever its kind", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false, prefs: seed({ setup: { v: 1, tab: "account", level: "basic", welcomed: true }, logview: { v: 1, view: "orders" } }) });
  await injectLines();
  await openLog();
  const facts = await logFacts();
  assert.equal(facts.bar, "orders");
  assert.ok(facts.seen.includes("W2 emergency kill"), "the emergency kind (a kill) is in the view");
  assert.ok(facts.seen.includes("W2 read failed"), "a failed market list read is in the view");
  assert.ok(facts.seen.includes("W2 cancel refused"), "a refused cancel is in the view");
  assert.ok(!facts.seen.includes("W2 tilt note"), "an ordinary note of a guard is not");
  assert.deepEqual(errors(), []);
});

test("a folder that was used before keeps showing everything until its person chooses, and a saved choice is kept in either kind of folder", { skip, timeout: 180_000 }, async () => {
  // a desk that was welcomed before: its file holds a section. Not the demo page (`firstRun` says so in the address): that one opens on orders and fills
  await desk.open({
    width: 1600,
    height: 900,
    labs: false,
    firstRun: true,
    logView: null,
    prefs: seed({ setup: { v: 1, tab: "account", level: "advanced", welcomed: true } }),
    // (a welcomed desk is on its classic page, not on the workspace of a first start)
    ready: () => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-bottom-panel]") !== null,
  });
  await desk.run(8);
  assert.equal((await sections()).logview, undefined, "a used folder shows everything and nothing is written");
  await injectLines();
  await openLog();
  const facts = await logFacts();
  assert.equal(facts.bar, "all");
  assert.equal(facts.note, null);
  for (const detail of [...ORDER_LINES, ...NOTE_LINES]) assert.ok(facts.seen.includes(detail), detail);
  // the person chooses orders and fills; the choice is kept
  await desk.press("^Orders and fills$", "[data-log-view-bar]");
  assert.deepEqual(await savedView("orders"), { v: 1, view: "orders" });
  assert.ok(!(await logFacts()).seen.includes("W2 tilt note"));

  // a saved choice of orders in a used folder; a saved choice of everything in a fresh one
  await desk.open({ width: 1600, height: 900, labs: false, prefs: seed({ setup: { v: 1, tab: "account", level: "basic", welcomed: true }, logview: { v: 1, view: "orders" } }) });
  await injectLines();
  await openLog();
  assert.equal((await logFacts()).bar, "orders", "a used folder's saved choice");
  await desk.open({ width: 1600, height: 900, labs: false, firstRun: true, prefs: seed({ logview: { v: 1, view: "all" } }) });
  await desk.page.waitFor(() => JSON.parse(localStorage.getItem("kerf.sandbox.prefs") || "{}").sections?.setup?.welcomed === true, { what: "the first start remembered" });
  await desk.press("^Clean$", "[data-cockpit-switch]");
  await desk.page.waitFor(() => document.querySelector("[data-bottom-panel]") !== null, { what: "the classic page" });
  await injectLines();
  await openLog();
  assert.equal((await logFacts()).bar, "all", "a fresh folder's saved choice");
  assert.deepEqual(errors(), []);
});

test("a log that holds only notes says so in plain words and keeps the way out, and an empty log says what it always said", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, labs: false, prefs: seed({ setup: { v: 1, tab: "account", level: "basic", welcomed: true }, logview: { v: 1, view: "orders" } }) });
  // only notes in the log: the sandbox's own lines are taken out of the pushes
  await desk.page.evaluate((extra) => {
    const box = window.__KERF_SANDBOX__;
    box.mangle = (m) => (m.t === "state" ? { ...m, exec_log: extra, exec_log_total: extra.length } : m);
  }, rows().filter((r) => ["meta", "tilt", "funding", "proposal"].includes(r.kind) && r.ok));
  await desk.run(4);
  await desk.bottomTab("^Execution log");
  await desk.page.waitFor(() => document.querySelector('[data-empty-state="log-orders"]') !== null, { what: "the orders-only empty state" });
  const facts = await desk.page.evaluate(() => ({ title: document.querySelector('[data-empty-state="log-orders"] .empty-title')?.textContent, note: document.querySelector("[data-log-hidden]")?.textContent.replace(/\s+/g, " ").trim() }));
  assert.equal(facts.title, "No orders or fills yet");
  assert.match(facts.note, /^([4-9]|\d\d+) more lines hidden - show all$/, "the four notes at least are counted (the desk's own start-up lines too)");
  assert.deepEqual(errors(), []);
});

// The Action column holds the kind of a line in capitals (11 px, a mono face): the longest kinds the desk writes are nine letters ("emergency", "simulated"), and the
// emergency kinds are the lines a person must be able to read whole. A column of 66 px cut "proposal" to "PROPOS...".
const ALL_KINDS = [...new Set([...ORDER_KINDS, ...CRITICAL_KINDS, "meta", "start", "mode", "agent", "dms", "funding", "leverage", "tilt", "weekend", "rule", "proposal", "xray", "drill", "demo", "expiry", "resync", "shield", "verdict", "ext", "group", "dom", "guard", "note", "simulated"])];

test("every kind of line the log can hold reads whole in its Action column: in the wide table of the classic page and in the narrow one of a workspace panel, at 1366x768 and 1280x720", { skip, timeout: 240_000 }, async () => {
  const extra = ALL_KINDS.map((kind, i) => ({ seq: 9501 + i, t_ms: Date.now() - (ALL_KINDS.length - i) * 1000, owner: "manual", kind, coin: "HYPE", detail: `K${i} ${kind}`, result: "ok", ok: true, paper: true }));
  const inject = async () => {
    await desk.page.evaluate((lines) => {
      const box = window.__KERF_SANDBOX__;
      const was = box.mangle;
      box.mangle = (m) => {
        const out = was ? was(m) : m;
        return out.t === "state" ? { ...out, exec_log: [...lines, ...(out.exec_log ?? [])], exec_log_total: (out.exec_log_total ?? 0) + lines.length } : out;
      };
    }, extra);
    await desk.run(4);
  };
  const cut = () =>
    desk.page.evaluate(() => {
      const table = document.querySelector("[data-exec-log]");
      return { rows: table?.querySelectorAll("tbody tr").length ?? 0, width: Math.round(table?.getBoundingClientRect().width ?? 0), cut: [...(table?.querySelectorAll("tbody tr") ?? [])].map((tr) => tr.children[2]).filter((td) => td && td.scrollWidth > td.clientWidth + 0.5).map((td) => td.textContent.trim()) };
    });
  for (const [width, height] of [[1366, 768], [1280, 720]]) {
    for (const where of ["classic", "workspace"]) {
      const own = where === "workspace" ? JSON.parse(workspacePrefs(presetWorkspace("clean"), "Clean")["kerf.sandbox.prefs"]).sections : {};
      const prefs = seed({ ...own, setup: { v: 1, tab: "account", level: "basic", welcomed: true }, logview: { v: 1, view: "all" } });
      await desk.open({ width, height, labs: false, workspace: where === "workspace", prefs });
      await inject();
      await desk.bottomTab("^Execution log");
      await desk.page.waitFor(() => document.querySelector("[data-exec-log]") !== null && /K0 /.test(document.querySelector("[data-bottom-body]")?.innerText ?? ""), { what: "the log with every kind" });
      const found = await cut();
      assert.ok(found.rows >= ALL_KINDS.length, `${where} ${width}x${height}: the lines are there (${found.rows})`);
      assert.deepEqual(found.cut, [], `${where} ${width}x${height} (table ${found.width} px): kinds cut in the Action column`);
    }
  }
  assert.deepEqual(errors(), []);
});
