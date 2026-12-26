// v1.2.3, visible defects of the review of the RC on Windows and of the UI audit, one test each:
//   (a) the first label of a chart's time axis is not cut (":40" for "01:40"): a tick nearer the chart's left edge than half a label gets none (src/chartAxis.ts);
//   (b) the library's credit ("Charts: TradingView Lightweight Charts") stays, is readable (4.5:1 against what is behind it) and is not drawn over a volume bar: the bars stop short of the
//       foot of the price pane and the credit stands in that strip;
//   (c) four cuts of text with no tooltip, and a strip of main tabs that was 2 px wider than its box: the palette's description in Setup > Workspace > Appearance, the share mode line in
//       Desk Health, the market's name in the X-Ray dossier's trades, the "Funding accrued" tile of the pair journal, the main tabs with Labs on at 1280x720;
// (d) the recording size says MiB and GiB (the ring is 1024-based): in the words of src/recording.ts (tests/v123-record-size.test.mjs) and in the docs.
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one) for the browser tests; skipped without one.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { openChart } from "./chart-drive.mjs";
import { skip, startDesk } from "./desk-page.mjs";
import { labelWouldBeCut, timeLabelHalfPx } from "../src/chartAxis.ts";
import { TIGHT_MAX, tightenStrip } from "../src/fitStrip.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(UI, file), "utf8");

describe("the rules, on their own", () => {
  test("a tick nearer the left edge than half a label has no label; a tick that is not on the chart, or far enough in, has one", () => {
    assert.equal(timeLabelHalfPx(10), 16);
    assert.equal(labelWouldBeCut(3, 10), true);
    assert.equal(labelWouldBeCut(15.9, 10), true);
    assert.equal(labelWouldBeCut(16, 10), false);
    assert.equal(labelWouldBeCut(250, 10), false);
    assert.equal(labelWouldBeCut(null, 10), false, "a tick the chart does not know");
    assert.equal(labelWouldBeCut(undefined, 10), false);
  });

  test("the main tabs tighten to a third level before they scroll sideways", () => {
    assert.equal(TIGHT_MAX, 3);
    const strip = (widthAt) => {
      const el = { dataset: {}, clientWidth: 493, removeAttribute() { delete el.dataset.tight; }, get scrollWidth() { return widthAt(Number(el.dataset.tight ?? 0)); } };
      return el;
    };
    // 495 px of content in 493 at level 2 (the audit's case): level 3 takes it
    const short = strip((level) => [520, 508, 495, 490][level]);
    assert.equal(tightenStrip(short), 3);
    assert.equal(short.dataset.tight, "3");
    // a strip that fits at level 1 stays there
    assert.equal(tightenStrip(strip((level) => [520, 480, 470, 460][level])), 1);
    // one that fits as it is gets no attribute
    const whole = strip(() => 400);
    assert.equal(tightenStrip(whole), 0);
    assert.equal(whole.dataset.tight, undefined);
    // nothing is enough: the tightest, and no more
    assert.equal(tightenStrip(strip(() => 900)), TIGHT_MAX);
  });

  test("index.css has the third level", () => {
    assert.match(read("src/index.css"), /\.main-tabs\[data-tight="3"\] \.main-tab \{/);
  });

  test("the text that was cut with no tooltip has one now, and room: the market's name in the dossier's trades, the pair journal's tiles", () => {
    const dossier = read("src/components/WalletDossier.tsx");
    assert.equal((dossier.match(/w-\[44px\] shrink-0 truncate text-fg-dim" title=\{row\.name\}/g) ?? []).length, 2, "the trades and the seen rows");
    assert.ok(!dossier.includes("w-[34px] shrink-0 truncate"));
    const ledger = read("src/components/PairLedger.tsx");
    assert.match(ledger, /text-fg-faint" title=\{props\.label\}/);
    assert.match(ledger, /minmax\(108px,1fr\)/);
  });

  test("the recording size is said in MiB and GiB in the code and the docs: the ring is 1024-based", () => {
    const recording = read("src/recording.ts");
    assert.doesNotMatch(recording.replace(/million bytes[^\n]*/g, ""), /\b\d* ?(MB|GB)\b/, "src/recording.ts has no MB or GB");
    for (const file of ["../docs/features.md", "../docs/api-spec.md"]) {
      const text = read(file);
      assert.doesNotMatch(text.split("\n").filter((line) => /recording|ring/i.test(line) && /20 G/.test(line)).join("\n"), /20 GB/, `${file}: the ring's sizes are GiB`);
    }
    assert.match(read("../docs/features.md"), /about 101 MiB a day: at that pace 2 GiB holds about 20 days/);
    assert.doesNotMatch(read("src/setupSearch.ts"), /64 MB to 20 GB/);
    // the core says its own sizes the same way (its refusal for lack of disk is shown as it is worded): the words of `words()` and of the folder cap
    const core = read("../crates/kerf/src/recorder_size.rs");
    assert.match(core, /format!\("\{\} GiB"/);
    assert.match(core, /format!\("\{\} MiB"/);
    assert.doesNotMatch(core.replace(/\/\/[^\n]*/g, ""), /\b(MB|GB)\b/, "recorder_size.rs words are MiB and GiB");
    assert.doesNotMatch(read("../crates/kerf/src/l2rec.rs").replace(/\/\/[^\n]*/g, ""), /holds \{\} MB/, "the folder cap sentence counts 1024-based MiB");
  });
});

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v123-clean-up");
});
after(async () => {
  await desk?.stop();
});

const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const CHART = "main [data-axis-rows]";

for (const [width, height] of [
  [1366, 768],
  [1920, 1080],
]) {
  test(`${width}x${height}: the credit stays, reads at 4.5:1 and is not drawn over a volume bar`, { skip, timeout: 120_000 }, async () => {
    await openChart(desk, { width, height, layout: "1" });
    await desk.page.waitFor((s) => Number(document.querySelector(s)?.dataset.chartBars) >= 100, { args: [CHART], what: "the candles" });
    await desk.run(4);
    await desk.settled();
    const found = await desk.page.evaluate((selector) => {
      const wrap = document.querySelector(selector);
      const credit = wrap.querySelector("[data-chart-credit]");
      if (!credit) return null;
      const box = credit.getBoundingClientRect();
      // what is drawn behind it: every canvas of the chart, the pixels under the credit's box (a bar is drawn at an opacity, so any pixel that is not clear is a mark of the chart)
      let marked = 0;
      let barsAbove = 0;
      for (const canvas of wrap.querySelectorAll("canvas")) {
        const rect = canvas.getBoundingClientRect();
        const ratio = canvas.width / Math.max(1, rect.width);
        const context = canvas.getContext("2d");
        if (!context) continue;
        const read = (x0, y0, x1, y1) => {
          const x = Math.max(0, Math.floor((x0 - rect.left) * ratio));
          const y = Math.max(0, Math.floor((y0 - rect.top) * ratio));
          const w = Math.min(canvas.width - x, Math.ceil((x1 - x0) * ratio));
          const h = Math.min(canvas.height - y, Math.ceil((y1 - y0) * ratio));
          if (w <= 0 || h <= 0) return 0;
          const data = context.getImageData(x, y, w, h).data;
          let count = 0;
          for (let i = 3; i < data.length; i += 4) if (data[i] > 8) count += 1;
          return count;
        };
        if (box.right > rect.left && box.left < rect.right && box.bottom > rect.top && box.top < rect.bottom) {
          marked += read(box.left - 1, box.top - 1, box.right + 1, box.bottom + 1);
          // the bars are there: the rows just above the credit have marks
          barsAbove += read(rect.left, box.top - 60, rect.left + 400, box.top - 2);
        }
      }
      // the colour of the credit against the first opaque background behind it
      const parse = (value) => (value.match(/[\d.]+/g) ?? []).map(Number);
      const lum = ([r, g, b]) => [r, g, b].map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
      const ink = parse(getComputedStyle(credit).color).slice(0, 3);
      let back = [9, 10, 12];
      for (let el = credit; el; el = el.parentElement) {
        const color = parse(getComputedStyle(el).backgroundColor);
        if (color.length >= 3 && (color.length === 3 || color[3] > 0.99)) {
          back = color.slice(0, 3);
          break;
        }
      }
      const [a, b] = [lum(ink), lum(back)].sort((x, y) => y - x);
      return { text: credit.textContent, marked, barsAbove, contrast: (a + 0.05) / (b + 0.05), left: box.left, right: box.right, wrapLeft: wrap.getBoundingClientRect().left, wrapRight: wrap.getBoundingClientRect().right };
    }, CHART);
    assert.ok(found, "the credit is on the chart");
    assert.equal(found.text, "Charts: TradingView Lightweight Charts");
    assert.ok(found.barsAbove > 0, "the volume bars are drawn (just above the credit)");
    assert.equal(found.marked, 0, "nothing of the chart (a bar, a line) is drawn behind the credit");
    assert.ok(found.contrast >= 4.5, `readable: ${found.contrast.toFixed(2)}:1`);
    assert.ok(found.left >= found.wrapLeft && found.right <= found.wrapRight, "inside the chart");
    assert.deepEqual(errors(), []);
  });
}

test("the cut text of the audit has a tooltip: a palette's description, the share mode line of Desk Health; and the main tabs with Labs on do not scroll at 1280x720", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1280, height: 720, labs: true });
  const strip = await desk.page.evaluate(() => {
    const nav = document.querySelector("nav.main-tabs");
    return { scroll: nav.scrollWidth, client: nav.clientWidth, tight: nav.dataset.tight ?? "0" };
  });
  assert.ok(strip.scroll <= strip.client + 1, `the main tabs fit their box: ${strip.scroll} px in ${strip.client} (level ${strip.tight})`);
  // Setup > Workspace > Appearance: the name of a look is never cut
  await desk.page.click(() => document.querySelector("header [data-setup-button]"));
  await desk.page.waitFor(() => document.querySelector("[data-setup]") !== null, { what: "Setup" });
  await desk.page.click(() => document.querySelector('[data-setup-tab-button="workspace"]'));
  await desk.page.waitFor(() => document.querySelector("[data-appearance-list]") !== null, { what: "the looks" });
  const looks = await desk.page.evaluate(() =>
    [...document.querySelectorAll("[data-appearance-list] [data-look] span.text-title")].map((el) => ({ text: el.textContent.trim(), whole: el.scrollWidth <= el.clientWidth + 1 && getComputedStyle(el).textOverflow !== "ellipsis" })),
  );
  assert.ok(looks.length >= 9, `the nine tiles have their name (${looks.length})`);
  for (const { text, whole } of looks) assert.ok(text !== "" && whole, `"${text}" is shown whole`);
  await desk.key("Escape");
  // Desk Health: the hint of a row is its own tooltip
  await desk.page.click(() => document.querySelector("[data-desk-health]"));
  await desk.page.waitFor(() => document.querySelector('[data-health-row="share"]') !== null, { what: "Desk Health" });
  const hint = await desk.page.evaluate(() => {
    const el = document.querySelector('[data-health-row="share"] .truncate');
    return { text: el.textContent, title: el.getAttribute("title") };
  });
  assert.equal(hint.title, hint.text);
  assert.deepEqual(errors(), []);
});
