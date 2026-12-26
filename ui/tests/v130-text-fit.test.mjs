// Nothing of the ticket is cut (owner 21.12, film v4: at Large and text 15 the cost estimate's last line, "Liq none: the margin covers it", was
// cut at its foot in every frame). At every density and every text size of Setup (12 to 15, the largest), no text of the ticket, its cost
// estimate included, is cut by a box that hides what overflows it (below its foot or past its side), and none ends in an ellipsis drawn by CSS.
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v130-text-fit");
});

after(async () => {
  await desk?.stop();
});

const prefs = (density, size) => ({
  "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true }, text_size: { v: 1, size }, density: { v: 1, density } } }),
});

// in the page: each text of the ticket (or of the blocks named) that a box with overflow hidden or clip cuts, and each element of it that
// CSS ends in an ellipsis
const CUT = (roots = "[data-ticket]") => {
  const out = [];
  const hides = (value) => value === "hidden" || value === "clip";
  for (const root of document.querySelectorAll(roots)) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = n.nodeValue.replace(/\s+/g, " ").trim();
      const el = n.parentElement;
      if (!text || !el) continue;
      // what the page does not draw (the body of a closed <details>) is not cut by anything
      if (el.checkVisibility && !el.checkVisibility()) continue;
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      for (let a = el; a; a = a.parentElement) {
        const s = getComputedStyle(a);
        if (s.display === "none" || s.visibility === "hidden") break;
        const box = a.getBoundingClientRect();
        const left = box.left + a.clientLeft;
        const top = box.top + a.clientTop;
        if (hides(s.overflowY) && (r.bottom > top + a.clientHeight + 1 || r.top < top - 1)) {
          out.push(`${text.slice(0, 48)} | cut at the foot by <${a.tagName.toLowerCase()} ${[...a.attributes].map((x) => x.name).filter((x) => x.startsWith("data-")).join(" ")}> (${Math.round(r.bottom - top - a.clientHeight)} px)`);
          break;
        }
        if (hides(s.overflowX) && (r.right > left + a.clientWidth + 1 || r.left < left - 1)) {
          out.push(`${text.slice(0, 48)} | cut at the side (${Math.round(r.right - left - a.clientWidth)} px)`);
          break;
        }
        if (a === root) break;
      }
    }
    for (const el of root.querySelectorAll("*")) {
      const s = getComputedStyle(el);
      // a line whose own box is shorter than its text (a fixed height under a taller line): the text spills over the box's foot and sits on
      // the border of the card under it, as the Liq line did at text 15
      const own = el.textContent.trim() !== "" && el.childElementCount <= 4;
      if (own && el.clientHeight > 0 && s.overflowY === "visible" && el.scrollHeight > el.clientHeight + 1 && !el.closest("svg, button, [role=radio], [role=tab]")) {
        out.push(`${el.textContent.replace(/\s+/g, " ").trim().slice(0, 48)} | spills ${el.scrollHeight - el.clientHeight} px below its box (${el.clientHeight} px)`);
      }
      // a table's head wider than its column runs into the next head ("CONFIRMEI" under "P&L AFTER FEES")
      if (el.tagName === "TH" && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) out.push(`${el.textContent.replace(/\s+/g, " ").trim().slice(0, 48)} | a head ${el.scrollWidth - el.clientWidth} px wider than its column`);
      if (s.textOverflow !== "ellipsis" || s.overflowX === "visible") continue;
      if (el.scrollWidth <= el.clientWidth + 1 || el.getBoundingClientRect().width === 0) continue;
      out.push(`${el.textContent.replace(/\s+/g, " ").trim().slice(0, 48)} | ends in an ellipsis`);
    }
  }
  return [...new Set(out)];
};

// film v4, 23.12: in a 1366 window the cost line over the button was cut by the margin beside it at every text size ("Cost ~$0.075 · 1.5
// bps" had 118 px of 185); with a size chosen, nothing of the ticket is cut there either
test("1366x768: at every density and text 12 and 15, with a size chosen, nothing of the ticket is cut, the cost line whole", { skip }, async () => {
  for (const density of ["compact", "comfortable", "large"]) {
    for (const size of [12, 15]) {
      await desk.open({ width: 1366, height: 768, desk: "modes", labs: false, prefs: prefs(density, size) });
      await desk.page.waitFor(() => !!document.querySelector("[data-ticket-size] [data-size-usd]"), { what: "the size presets" });
      await desk.page.click(() => [...document.querySelectorAll("[data-ticket-size] [data-size-usd]")].find((b) => b.textContent.trim() === "$500"));
      await desk.page.waitFor(() => /\$\d/.test(document.querySelector("[data-ticket-cost] [data-estimate-row][data-chosen]")?.textContent ?? "") && !!document.querySelector("[data-ticket-margin]"), { what: "the cost line and the margin" });
      assert.deepEqual(await desk.page.evaluate(CUT), [], `1366, ${density}, text ${size}: what is cut`);
    }
  }
});

for (const density of ["compact", "comfortable", "large"]) {
  test(`${density}: at text 12, 13, 14 and 15 nothing of the ticket and its cost estimate is cut, the Liq line whole at the foot`, { skip }, async () => {
    for (const size of [12, 13, 14, 15]) {
      await desk.open({ width: 1920, height: 1080, desk: "modes", labs: false, prefs: prefs(density, size) });
      await desk.page.waitFor(() => document.querySelectorAll("[data-ticket-estimate] [data-estimate-row]").length >= 2 && !!document.querySelector("[data-ticket-liq]"), {
        what: "the cost estimate and its Liq line",
      });
      const state = await desk.page.evaluate(() => ({ density: document.documentElement.dataset.density, step: getComputedStyle(document.documentElement).getPropertyValue("--k-fs-step").trim() || "0px" }));
      assert.equal(state.step, `${size - 12}px`, `text ${size}`);
      assert.deepEqual(await desk.page.evaluate(CUT), [], `${density}, text ${size}: what is cut`);
    }
  });
}

// film v4, 22.12: at Large and text 15 the Cost page cut "how it is measured" ("half the spread at the s…"), the hour the day starts
// ("00:00 U…"), the scorecard's "this session" and its tiles' notes; the Journal cut "vs mid at send" in the cost of a fill; the Agent page
// cut "optional · empty = no limit". A line that has no room wraps now, a column takes the room its words need.
test("Large, text 15: nothing of the Cost page and the cards of the Agent page is cut, and the labels of a fill's cost fit their column", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080, desk: "modes", labs: false, prefs: prefs("large", 15) });
  const wait = (code, what) => desk.page.waitFor(code, { what });
  // fills for the pages to count: a buy and a sell at the market
  await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
  await desk.post("/api/order/market", { coin: "ETH", is_buy: false, usd: 400 });
  await desk.key("F3", { windowsVirtualKeyCode: 114 });
  // Review opens on Results: Costs is one press away, and its folded lines (the hours, the scorecard) are opened to be read
  await wait(() => document.querySelector('[data-desk-page="cost"]') !== null, "the pages of Review");
  await desk.page.click(() => document.querySelector('[data-desk-page="cost"]'));
  await wait(() => document.querySelectorAll("[data-desk-review] [data-fold]").length === 3, "the folded lines of Costs");
  await desk.page.evaluate(() => document.querySelectorAll('[data-desk-review] [data-fold-open="0"] [data-fold-toggle]').forEach((el) => el.click()));
  await wait(() => document.querySelector("[data-desk-review]")?.dataset.deskReview === "cost" && document.querySelectorAll("[data-leak-line]").length > 3 && !!document.querySelector("[data-scorecard-tiles]"), "Cost with its parts and the scorecard");
  assert.deepEqual(await desk.page.evaluate(CUT, "[data-desk-review]"), [], "Cost: what is cut");
  // the cost of a fill in the Journal (the sandbox's fills carry no slippage, so its rows are drawn here as the Journal draws them, with
  // the page's own CSS): each label of fillCost on one line in its column
  const src = fs.readFileSync(new URL("../src/journalView.ts", import.meta.url), "utf8");
  const from = src.indexOf("export function fillCost");
  const labels = [...src.slice(from, src.indexOf("\nexport function", from + 10)).matchAll(/label: "([^"]+)"/g)].map((m) => m[1]);
  assert.ok(labels.includes("vs mid at send") && labels.length >= 3, `the labels of a fill's cost: ${labels}`);
  const tight = await desk.page.evaluate((all) => {
    const box = document.createElement("div");
    box.style.cssText = "position:fixed;left:0;top:0;width:420px";
    document.body.appendChild(box);
    const out = [];
    for (const text of all) {
      const row = document.createElement("div");
      row.className = "mb-1.5 flex items-center gap-2.5 text-value";
      row.innerHTML = '<span class="w-[9em] shrink-0 leading-tight text-fg-faint"></span><span class="bv-bar"></span><span class="mono w-[72px] text-right">-0.4 bps</span>';
      row.firstChild.textContent = text;
      box.appendChild(row);
      const span = row.firstChild;
      const lines = Math.round(span.getBoundingClientRect().height / parseFloat(getComputedStyle(span).lineHeight));
      if (span.scrollWidth > span.clientWidth + 1 || lines > 1) out.push(`${text} | ${span.scrollWidth} px in ${span.clientWidth}, ${lines} lines`);
    }
    box.remove();
    return out;
  }, labels);
  assert.deepEqual(tight, [], "the cost of a fill: a label that does not fit its column");
  await desk.key("F4", { windowsVirtualKeyCode: 115 });
  await wait(() => !!document.querySelector("[data-desk-automation]"), "AUTOMATION");
  await desk.page.click(() => document.querySelector('[data-desk-page="agent"]'));
  await wait(() => document.querySelector("[data-desk-automation]")?.dataset.deskAutomation === "agent" && !!document.querySelector('[data-card="proposal-limits"], [data-proposals-settings]'), "the Agent page");
  // one proposal confirmed: the earlier proposals with their filters and the agents' scorecard with its heads
  const made = await desk.page.evaluate(() => window.__KERF_SANDBOX__.propose({ coin: "BTC", side: "buy", size_usd: 50, reason: "a small add as maker", client: "cursor" }));
  await desk.page.evaluate((id) => window.__KERF_SANDBOX__.post(`/api/proposals/${id}/confirm`, {}), made.id);
  // the earlier proposals and the limits' other settings are folded: both are opened (the developers' log keeps an answer to one line on purpose, its row opens it)
  await wait(() => document.querySelectorAll("[data-agent-scorecard-page] tbody tr").length > 0, "the scorecard");
  await desk.page.evaluate(() => document.querySelectorAll('[data-desk-automation] [data-fold-open="0"]:not([data-fold="ai-dev"]) [data-fold-toggle]').forEach((el) => el.click()));
  await wait(() => !!document.querySelector('[data-proposals-filter="status"]') && document.querySelectorAll("[data-agent-scorecard-page] tbody tr").length > 0, "the earlier proposals and the scorecard's row");
  assert.deepEqual(await desk.page.evaluate(CUT, "[data-desk-automation]"), [], "Agent: what is cut");
});

// RC10 by eye, 23.12, 855 px wide and text 15: the small button of every way lay over the cents of Market's cost ("$0.4"), More stood past the
// edge of the ticket, "Close 50% of all" past the edge of its panel, the latency read "Hyperliqu", the DOM's three heads stood as one word
// ("BidPrice, $Ask"), and a day of the calendar lost its minus at the border.
test("text 15 at 855, 1024 and 1280 px: the cost of a market order, More, the bulk buttons, the latency, the DOM's heads and a day's result are whole", { skip }, async () => {
  for (const width of [855, 1024, 1280]) {
    await desk.open({ width, height: 900, desk: "modes", labs: false, prefs: prefs("comfortable", 15) });
    const wait = (code, what) => desk.page.waitFor(code, { what });
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
    await wait(() => /\$\d/.test(document.querySelector('[data-estimate-row="taker"] [data-ticket-made]')?.textContent ?? "") && !!document.querySelector("[data-ticket-estimate-line]"), "the cost of a market order");
    await desk.page.click(() => [...document.querySelectorAll("button, [role=tab]")].find((b) => b.offsetParent && /^Positions/.test(b.textContent.trim())));
    await desk.page.click(() => [...document.querySelectorAll("button, [role=tab]")].find((b) => b.offsetParent && b.textContent.trim() === "DOM"));
    await wait(() => [...document.querySelectorAll(".label")].some((e) => e.offsetParent && e.textContent === "Mine") && [...document.querySelectorAll("button")].some((b) => b.offsetParent && b.textContent.trim() === "Close 50% of all"), "the DOM and the bulk buttons");
    const seen = await desk.page.evaluate(() => {
      const text = (el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getBoundingClientRect();
      };
      const inside = (el, box, r = text(el)) => r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
      const cost = text(document.querySelector('[data-estimate-row="taker"] [data-ticket-made]'));
      const arrow = document.querySelector("[data-ticket-estimate-line]").getBoundingClientRect();
      const more = document.querySelector('[data-ticket-method-option="more"]');
      const last = [...document.querySelectorAll("button")].find((b) => b.offsetParent && b.textContent.trim() === "Close 50% of all");
      const row = [...document.querySelectorAll(".label")].find((e) => e.offsetParent && e.textContent === "Mine").parentElement.parentElement;
      // (innerText: the words that are drawn; textContent has the hidden currency too)
      const [bid, price, ask] = [...row.children].slice(1, 4).map(text);
      const line = document.querySelector("[data-status-line]");
      const trip = line.querySelector("[data-status-part=\"round-trip\"]");
      const fits = (part, words) => {
        const said = [...part.childNodes].find((node) => node.nodeType === Node.TEXT_NODE);
        const before = said.textContent;
        said.textContent = words;
        const whole = inside(part, line.firstElementChild.getBoundingClientRect());
        said.textContent = before;
        return whole;
      };
      return {
        costClear: !(cost.right > arrow.left && cost.bottom > arrow.top + 1 && cost.top < arrow.bottom - 1),
        moreInside: inside(more, more.closest("[data-ws-frame]").getBoundingClientRect(), more.getBoundingClientRect()),
        bulkInside: inside(last, last.closest("[data-ws-frame]").getBoundingClientRect(), last.getBoundingClientRect()),
        // the demo says Simulated market there; a real desk's words are longer, and they are what has to fit
        latency: /^Simulated market$/.test(trip.innerText.trim()) && inside(trip, line.firstElementChild.getBoundingClientRect()) && fits(trip, "Hyperliquid 124 ms"),
        headsApart: price.left - bid.right >= 4 && ask.left - price.right >= 4,
      };
    });
    assert.deepEqual(seen, { costClear: true, moreInside: true, bulkInside: true, latency: true, headsApart: true }, `${width} px`);
    await desk.key("F3", { windowsVirtualKeyCode: 114 });
    await wait(() => document.querySelector("[data-day][data-net]") !== null, "the day of the calendar");
    const days = await desk.page.evaluate(() =>
      [...document.querySelectorAll("[data-day][data-net]")].map((cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell.lastElementChild);
        const r = range.getBoundingClientRect();
        const box = cell.getBoundingClientRect();
        return r.left >= box.left + 1 && r.right <= box.right - 1 ? "whole" : `${cell.lastElementChild.textContent} is cut`;
      }),
    );
    assert.deepEqual([...new Set(days)], ["whole"], `${width} px: the days`);
  }
});
