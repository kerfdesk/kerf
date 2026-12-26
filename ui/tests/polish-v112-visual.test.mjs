// v1.1.2 "UI/UX polish" in a real browser, on the desk's simulated core: Setup's cards (every setting a block of its own, the name over
// its words, the groups under their headings; at 1280x720 and 1920x1080, in Basic and in Advanced, on every tab), and the seven
// defects of the v1.1.1 screenshots: the second "Quick Start" of Feeds & MCP, the volume profile's VAH / POC / VAL tags that covered the
// footprint's numbers, the crosshair's time tag that covered the tick beside it, the X-Ray tape's footer that touched its last row, the
// L2 Replay Lab's cut-off metric titles, the SANDBOX line under the order button, and the chart that an R:R box squeezed.
// (The LIVE chip, the missing strip and the missing captions are in mode-visual.test.mjs; the Crash Mode word is in crash-mode-visual.)
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { CHART, drag, openChart, read } from "./chart-drive.mjs";
import { measureContrast, shortOfAA } from "./contrast-probe.mjs";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("polish112");
});

after(async () => {
  await desk?.stop();
});

const SETUP = "[data-setup]";
const SIZES = [
  [1280, 720],
  [1920, 1080],
];
const TABS = ["account", "risk", "hotkeys", "workspace", "feeds"];

const openSetup = async () => {
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-setup]")), { what: "Setup" });
};
const goTab = async (id) => {
  await desk.page.click((t) => document.querySelector(`[data-setup-tab-button="${t}"]`), id);
  await desk.page.waitFor((t) => document.querySelector(`[data-setup-tab-button="${t}"]`)?.getAttribute("aria-selected") === "true", { args: [id], what: `the ${id} tab` });
  await desk.run(3);
};
const goLevel = async (value) => {
  await desk.page.click((v) => document.querySelector(`[data-setup] [data-level="${v}"]`), value);
  await desk.page.waitFor((v) => document.querySelector("[data-setup-level]")?.dataset.setupLevel === v, { args: [value], what: `${value} level` });
  await desk.frame();
};

/**
 * What the cards of the open Setup tab look like, measured in the page: for every card its box, its border, its fill against the sheet's,
 * its name and its words (size, weight, color luminance), and the gap to the card above it.
 */
const cardsOnPage = () =>
  desk.page.evaluate(() => {
    const body = document.querySelector("[data-setup-body]");
    const rgb = (css) => (css.match(/[\d.]+/g) ?? []).map(Number);
    const lum = (css) => {
      const [r, g, b] = rgb(css).map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const sheet = getComputedStyle(body).backgroundColor;
    const cards = [...body.querySelectorAll("[data-setting-card]")].filter((el) => el.offsetParent !== null);
    return {
      sheet,
      cards: cards.map((card, i) => {
        const style = getComputedStyle(card);
        const rect = card.getBoundingClientRect();
        const name = card.querySelector("[data-setting-name]");
        const hint = card.querySelector("[data-setting-hint]");
        const ns = name ? getComputedStyle(name) : null;
        const hs = hint ? getComputedStyle(hint) : null;
        const prev = cards[i - 1];
        const gap = prev && prev.parentElement === card.parentElement ? rect.top - prev.getBoundingClientRect().bottom : null;
        // v1.3.1: the settings of a group are rows of one frame; the frame, not each row, has the border, the fill and the round corners
        const frame = card.closest(".grp") ?? card;
        const fs = getComputedStyle(frame);
        return {
          framed: frame !== card,
          frame: { border: Number.parseFloat(fs.borderTopWidth), radius: Number.parseFloat(fs.borderTopLeftRadius), lighter: lum(fs.backgroundColor) > lum(sheet), bg: fs.backgroundColor },
          // two rows of a frame touch, so a line divides them: a border that is not the row's own colour
          divided: prev && prev.parentElement === card.parentElement ? Number.parseFloat(style.borderTopWidth) >= 1 && style.borderTopColor !== fs.backgroundColor && style.borderTopColor !== "rgba(0, 0, 0, 0)" : null,
          // a folded row keeps its room in the button that opens it
          room: ((s) => Number.parseFloat(s.paddingTop) + Number.parseFloat(s.paddingBottom))(card.matches("[data-setup-fold]") || !Number.parseFloat(style.paddingTop) ? getComputedStyle(card.firstElementChild) : style),
          id: card.dataset.setupControl ?? card.dataset.setupRow ?? card.dataset.hotkeyGroup ?? "?",
          border: Number.parseFloat(style.borderTopWidth),
          borderColor: style.borderTopColor,
          bg: style.backgroundColor,
          fillLighter: lum(style.backgroundColor) > lum(sheet),
          radius: Number.parseFloat(style.borderTopLeftRadius),
          height: rect.height,
          width: rect.width,
          nest: card.parentElement?.closest("[data-setting-card]") !== null,
          name: name ? { size: Number.parseFloat(ns.fontSize), weight: Number(ns.fontWeight), lum: lum(ns.color), text: name.textContent.trim().slice(0, 40) } : null,
          hint: hint ? { size: Number.parseFloat(hs.fontSize), weight: Number(hs.fontWeight), lum: lum(hs.color) } : null,
          gap,
        };
      }),
      groups: [...body.querySelectorAll("[data-setup-group]")].map((group) => {
        const title = group.querySelector("[data-setup-group-title]");
        const ts = getComputedStyle(title);
        const next = group.nextElementSibling;
        return {
          id: group.dataset.setupGroup,
          title: title.dataset.setupGroupTitle,
          tag: title.tagName,
          size: Number.parseFloat(ts.fontSize),
          weight: Number(ts.fontWeight),
          upper: ts.textTransform === "uppercase",
          lum: lum(ts.color),
          cards: group.querySelectorAll("[data-setting-card]").length,
          gapAfter: next ? next.getBoundingClientRect().top - group.getBoundingClientRect().bottom : null,
        };
      }),
    };
  });

/** The groups each tab holds in Advanced (Setup's Account tab holds its groups under Advanced settings only). */
const GROUPS = {
  account: ["Accounts & Keys", "Trading", "Tools"],
  risk: ["Execution", "Safety", "Sound"],
  workspace: ["Layout", "Sound & Notifications", "System"],
  feeds: ["Market Feeds", "Automation", "Support & Engine"],
};

for (const [width, height] of SIZES) {
  test(`Setup at ${width}x${height}: every setting is a row of its own in the frame of its group, its name over its words, the groups under headings, in Basic and in Advanced on every tab`, { skip }, async () => {
    await desk.open({ width, height });
    await openSetup();
    for (const level of ["basic", "advanced"]) {
      await goLevel(level);
      for (const tab of TABS) {
        const at = `${width}x${height} · ${tab} · ${level}`;
        await goTab(tab);
        await desk.page.evaluate(() => {
          document.querySelector("[data-setup-body]").scrollTop = 0;
        });
        await desk.probe(at, SETUP);
        const found = await cardsOnPage();
        assert.ok(found.cards.length >= 1, `${at}: cards on the tab`);
        for (const card of found.cards) {
          const where = `${at} · ${card.id}`;
          // the frame it lies in (its own for a card outside a group): a border, a fill a step lighter than the sheet, round corners
          assert.ok(card.frame.border >= 1, `${where}: a border`);
          assert.equal(card.frame.lighter, true, `${where}: the fill ${card.frame.bg} is lighter than the sheet ${found.sheet}`);
          assert.ok(card.frame.radius >= 4, `${where}: rounded`);
          assert.ok(card.height >= 44, `${where}: ${card.height}px tall, room for its name`);
          // a card does not hold another (the controls inside it are not cards)
          assert.equal(card.nest, false, `${where}: not inside another card`);
          // two settings never run together: a line and room between the rows of a frame, a clear gap between cards that stand alone
          if (card.gap !== null && card.framed) {
            assert.equal(card.divided, true, `${where}: a line under the row above it`);
            assert.ok(card.gap >= 0 && card.room >= 16, `${where}: ${card.room}px of room in the row, ${card.gap}px from the one above`);
          } else if (card.gap !== null) assert.ok(card.gap >= 8, `${where}: ${card.gap}px from the card above it`);
          // the name is the loudest thing of its card: bigger, bolder and brighter than the words under it
          if (card.name && card.hint) {
            assert.ok(card.name.size >= card.hint.size, `${where}: the name (${card.name.size}px) is not smaller than its words (${card.hint.size}px)`);
            assert.ok(card.name.weight >= 600 && card.name.weight > card.hint.weight, `${where}: the name is bolder (${card.name.weight} against ${card.hint.weight})`);
            assert.ok(card.name.lum > card.hint.lum, `${where}: the name is brighter than its words`);
          }
        }
        // the groups: semantic subheadings in sentence case, bold, with a wide gap to the next group
        for (const group of found.groups) {
          const where = `${at} · group ${group.title}`;
          assert.equal(group.tag, "H2", `${where}: a heading`);
          assert.ok(!group.upper && group.weight >= 600 && group.size >= 12, `${where}: bold, no capitals (${group.size}px, ${group.weight})`);
          assert.ok(group.cards >= 1, `${where}: a group with no card is not drawn`);
          if (group.gapAfter !== null) assert.ok(group.gapAfter >= 16, `${where}: ${group.gapAfter}px to the next group`);
        }
        if (level === "advanced" && GROUPS[tab]) {
          const titles = found.groups.map((group) => group.title);
          for (const title of GROUPS[tab]) assert.ok(titles.includes(title), `${at}: the group ${title} (found ${titles.join(" | ")})`);
        }
        if (GROUPS[tab] && tab !== "account") assert.ok(found.groups.length >= 1, `${at}: at least one group heading`);
        // the words are readable: AA contrast for names and their words on their cards
        const rows = await desk.page.evaluate(measureContrast, "[data-setup-body] [data-setting-name], [data-setup-body] [data-setting-hint], [data-setup-body] [data-setup-group-title]");
        // (the Account tab in Basic is the three steps and Hotkeys has rows of its own: no settings list to measure)
        if ((tab !== "account" || level === "advanced") && tab !== "hotkeys") assert.ok(rows.length >= 1, `${at}: something was measured`);
        assert.deepEqual(shortOfAA(rows), [], `${at}: AA contrast`);
      }
    }
    assert.deepEqual(desk.page.errors, []);
  });
}

test("Setup's Risk & Execution tab names the groups (Execution, Safety, Sound) and Basic keeps the group headings only for the cards it shows", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await openSetup();
  await goTab("risk");
  await goLevel("advanced");
  const advanced = (await cardsOnPage()).groups;
  assert.deepEqual(advanced.map((group) => group.title), ["Execution", "Safety", "Sound"]);
  await goLevel("basic");
  const basic = await cardsOnPage();
  // Basic hides the Advanced controls: a group with none of its cards on the page is gone with them
  for (const group of basic.groups) assert.ok(group.cards >= 1, group.title);
  assert.ok(basic.groups.length <= advanced.length);
  // every group is followed by its cards, in the order of the page: Execution before Safety
  const order = await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-body] [data-setup-group-title], [data-setup-body] [data-setup-control]")].map((el) => el.dataset.setupControl ?? `# ${el.dataset.setupGroupTitle}`));
  const heading = (title) => order.indexOf(`# ${title}`);
  if (heading("Safety") >= 0) assert.ok(heading("Execution") < heading("Safety"));
});

test("Setup's search still scrolls to a setting inside its group and lights its card", { skip }, async () => {
  await desk.open({ width: 1280, height: 720 });
  await openSetup();
  await goLevel("basic");
  await desk.typeInto("[data-setup-search]", "toxicity");
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-results] [data-setup-hit="toxicity"]')), { what: "the hit" });
  await desk.key("Enter");
  await desk.page.waitFor(() => document.querySelector('[data-setup-control="toxicity"]')?.classList.contains("setup-hit"), { what: "the card lit" });
  const where = await desk.page.evaluate(() => {
    const card = document.querySelector('[data-setup-control="toxicity"]');
    const body = document.querySelector("[data-setup-body]").getBoundingClientRect();
    const box = card.getBoundingClientRect();
    return { group: card.closest("[data-setup-group]")?.dataset.setupGroup, inside: box.top >= body.top - 1 && box.bottom <= body.bottom + 1, level: document.querySelector("[data-setup-level]").dataset.setupLevel };
  });
  assert.deepEqual(where, { group: "safety", inside: true, level: "advanced" });
});

test("Feeds & MCP has one Quick start (the snippets) and a Python starter client: no two blocks that differ in a capital letter only", { skip }, async () => {
  await desk.open({ width: 1536, height: 864 });
  await openSetup();
  await goLevel("advanced");
  await goTab("feeds");
  const titles = await desk.page.evaluate(() => [...document.querySelectorAll("[data-setup-tab=feeds] [data-setting-name]")].map((el) => el.textContent.trim()));
  const lower = titles.map((title) => title.toLowerCase());
  assert.deepEqual(lower.filter((title, i) => lower.indexOf(title) !== i), [], `no title twice, in any case: ${titles.join(" | ")}`);
  assert.equal(lower.filter((title) => title === "quick start").length, 1, "one Quick start");
  assert.ok(titles.includes("Quick start") && titles.includes("Python starter client"), titles.join(" | "));
  // the search finds the client by its new name and by the old words
  for (const query of ["python starter", "quick start"]) {
    await desk.typeInto("[data-setup-search]", query);
    await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-results] [data-setup-hit="quick-start"]')), { what: `the client found by "${query}"` });
    assert.match(await desk.text('[data-setup-results] [data-setup-hit="quick-start"]'), /^Python starter client/);
  }
});

// ---- the chart ----

/** The chart's data-chart-* attributes: what it says of itself. */
const chartData = (key, selector = "[data-axis-rows]", index = 0) => desk.page.evaluate((s, n, k) => document.querySelectorAll(s)[n]?.dataset[k] ?? null, selector, index, key);

/** The desk in the Orderflow workspace: footprint and the volume profile on the chart, the X-Ray tape beside it. */
async function openOrderflow(width = 1920, height = 1080) {
  await desk.open({ width, height, frozen: false });
  await sleep(1200);
  await desk.press("^Orderflow$", "[data-cockpit-switch]");
  await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null, { what: "the workspace" });
  await desk.run(60);
  for (let i = 0; i < 3 && (await desk.has("^Got it$", "body")); i++) await desk.press("^Got it$", "body");
  await desk.run(300);
  await sleep(600);
}

test("Orderflow: the volume profile's VAH, POC and VAL are tags on the price axis, rows apart, so none can cover a footprint number", { skip }, async () => {
  await openOrderflow();
  await desk.page.waitFor(() => /VAH/.test(document.querySelector("[data-axis-rows]")?.dataset.chartAxisTags ?? ""), { what: "the profile's tags", timeout: 20_000 });
  const tags = (await chartData("chartAxisTags")).split("|").map((item) => {
    const [row, ...words] = item.split(" ");
    return { row: Number(row), text: words.join(" ") };
  });
  for (const name of ["VAH", "POC", "VAL"]) assert.ok(tags.some((tag) => tag.text.startsWith(`${name} `) || tag.text === name), `${name} is on the axis: ${JSON.stringify(tags)}`);
  // the whole words (name and price) while the axis has the room for them
  assert.ok(tags.filter((tag) => /^(VAH|POC|VAL) [\d.,]+$/.test(tag.text)).length === 3, `with their prices: ${JSON.stringify(tags)}`);
  // no two tags of the axis lie on each other: each has its own 14 px row
  const rows = tags.map((tag) => tag.row).sort((a, b) => a - b);
  for (let i = 1; i < rows.length; i += 1) assert.ok(rows[i] - rows[i - 1] >= 13.5, `rows ${rows[i - 1]} and ${rows[i]} are too close: ${JSON.stringify(tags)}`);
  // the profile the tags belong to is drawn on the chart (its rows have a height)
  const profile = JSON.parse(await chartData("chartProfileDeltas"));
  assert.ok(profile.rowPx > 0, `the volume profile is drawn: ${JSON.stringify(profile).slice(0, 80)}`);
  assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), []);
});

test("Orderflow: the X-Ray tape's technical line has a margin and a divider above it, and does not touch the last trade row", { skip }, async () => {
  let measured = 0;
  for (const [width, height] of [...SIZES, [1536, 864]]) {
    await openOrderflow(width, height);
    // the tape is a panel of the workspace: a window too small for it leaves it out
    if (!(await desk.page.evaluate(() => document.querySelector("[data-xray-status]") !== null))) continue;
    measured += 1;
    const at = `${width}x${height}`;
    const foot = await desk.page.evaluate(() => {
      const status = document.querySelector("[data-xray-status]");
      const style = getComputedStyle(status);
      const above = status.previousElementSibling;
      const sr = status.getBoundingClientRect();
      const ar = above?.getBoundingClientRect();
      return {
        marginTop: Number.parseFloat(style.marginTop),
        border: Number.parseFloat(style.borderTopWidth),
        paddingTop: Number.parseFloat(style.paddingTop),
        gap: ar ? sr.top - ar.bottom : null,
        text: status.innerText.replace(/\s+/g, " "),
        cut: status.scrollWidth > status.clientWidth + 1,
      };
    });
    assert.ok(foot.marginTop >= 4, `${at}: a top margin of ${foot.marginTop}px`);
    assert.ok(foot.border >= 1, `${at}: a divider`);
    assert.ok(foot.paddingTop >= 4, `${at}: room under the divider`);
    assert.ok(foot.gap === null || foot.gap >= 4, `${at}: ${foot.gap}px between the last row's box and the footer`);
    assert.match(foot.text, /Using \d+ of \d+ a minute \d+ waiting \d+ read \d+ rate-limited/);
    assert.equal(foot.cut, false, `${at}: the line is whole`);
    await desk.probe(`the tape footer at ${at}`);
  }
  assert.ok(measured >= 1, "the tape's footer was on screen at some size");
});

test("the crosshair's time is a tag at the foot of the pane, above the axis: it never lies on a tick label of the time axis", { skip }, async () => {
  await desk.open({ width: 1920, height: 1080 });
  await desk.press("^Clean$", "[data-cockpit-switch]");
  await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null, { what: "the Clean workspace" });
  await desk.run(60);
  for (let i = 0; i < 3 && (await desk.has("^Got it$", "body")); i++) await desk.press("^Got it$", "body");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-axis-rows]")?.dataset.chartPaneSize), { what: "the chart" });
  const box = await desk.page.evaluate(() => {
    const wrap = document.querySelector("[data-axis-rows]");
    wrap.scrollIntoView({ block: "center" });
    const r = wrap.getBoundingClientRect();
    const [paneW, paneH] = wrap.dataset.chartPaneSize.split("x").map(Number);
    return { left: r.left, top: r.top, paneW, paneH };
  });
  // the pointer is where the last click left it (maybe over the chart): park it outside the chart first
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 }).catch(() => {});
  await desk.page.waitFor(() => document.querySelector("[data-axis-rows]")?.dataset.chartTimeTag === undefined, { what: "no tag while the pointer is elsewhere", timeout: 5000 });
  // along the pane: the tag follows the pointer, in the pane, above the bottom edge where the axis starts
  for (const share of [0.08, 0.2, 0.35, 0.5, 0.65, 0.8, 0.92]) {
    const x = box.left + box.paneW * share;
    await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: box.top + box.paneH * 0.4 }).catch(() => {});
    await desk.page.waitFor(() => document.querySelector("[data-axis-rows]")?.dataset.chartTimeTag !== undefined, { what: "the time tag", timeout: 5000 });
    const tag = JSON.parse(await chartData("chartTimeTag"));
    const at = `at ${Math.round(share * 100)}% of the pane`;
    assert.match(tag.text, /^\d\d\.\d\d \d\d:\d\d$/, `${at}: day and time`);
    assert.ok(tag.y + tag.h <= tag.paneH, `${at}: the tag (bottom ${tag.y + tag.h}) ends inside the pane (${tag.paneH} px), so it never reaches the tick labels below`);
    assert.ok(tag.x >= 0 && tag.x + tag.w <= box.paneW, `${at}: inside the pane sideways: ${JSON.stringify(tag)}`);
    // centered on the line of the crosshair, to the width of a candle or two
    assert.ok(Math.abs(tag.x + tag.w / 2 - share * box.paneW) <= 30 || tag.x <= 2 || tag.x + tag.w >= box.paneW - 2, `${at}: on its candle: ${JSON.stringify(tag)}`);
  }
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 }).catch(() => {});
  await desk.page.waitFor(() => document.querySelector("[data-axis-rows]")?.dataset.chartTimeTag === undefined, { what: "the tag gone with the pointer", timeout: 5000 });
  assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), []);
});

test("the markouts of the fills (+5s / +30s) are laid out clear of the price scale on every workspace chart, at both sizes", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await desk.open({ width, height, frozen: false });
    await sleep(800);
    await desk.press("^Scalper$", "[data-cockpit-switch]");
    await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null, { what: "the Scalper workspace" });
    await desk.run(60);
    for (let i = 0; i < 3 && (await desk.has("^Got it$", "body")); i++) await desk.press("^Got it$", "body");
    // a buy and a close: two fills, the newest at the right edge of the chart
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 2000 });
    await desk.run(80);
    await desk.post("/api/positions/close", { coin: "HYPE", fraction: 0.5, maker: false });
    await desk.run(140);
    if (await desk.exists('[data-chart-tools-toggle][aria-pressed="false"]')) await desk.press("^Tools$", "[data-chart-strip]");
    if ((await desk.page.evaluate(() => [...document.querySelectorAll("[data-chart-tools] button")].find((b) => b.textContent.trim() === "Fills")?.getAttribute("aria-pressed"))) === "false") await desk.press("^Fills$", "[data-chart-tools]");
    await desk.run(40);
    await sleep(800);
    const sum = JSON.parse(await chartData("chartOverlays"));
    const paneW = Number((await chartData("chartPaneSize")).split("x")[0]);
    assert.ok(sum.markouts.length >= 1, `${width}x${height}: markout labels are laid out (${sum.fills.length} fills)`);
    for (const box of sum.markouts) assert.ok(box.x >= 1.9 && box.x + box.w <= paneW - 9.9, `${width}x${height}: ${JSON.stringify(box)} keeps 10 px from the scale (pane ${paneW} px)`);
  }
});

// ---- the order entry's line, the Replay Lab, the R:R box ----

test("the PAPER line under the order button is whole and inside its panel in every workspace and size (the sandbox has none: its chip in the bar says it once)", { skip }, async () => {
  for (const [width, height] of [...SIZES, [1536, 864]]) {
    await desk.open({ width, height });
    await desk.asRealDesk();
    // before the session's first order the Smart Maker's line says what pressing the button does (v123-first-run.test.mjs); with one in the log it is the PAPER note
    await desk.post("/api/order/market", { coin: "HYPE", is_buy: true, usd: 100 });
    await desk.run(4);
    for (const name of ["Clean", "Scalper", "Orderflow"]) {
      await desk.press(`^${name}$`, "[data-cockpit-switch]");
      await desk.page.waitFor(() => document.querySelector("[data-workspace]") !== null, { what: name });
      await desk.run(30);
      for (let i = 0; i < 3 && (await desk.has("^Got it$", "body")); i++) await desk.press("^Got it$", "body");
      const note = await desk.page.evaluate(() => {
        const el = document.querySelector("[data-exec-note]");
        if (!el) return null;
        const r = el.getBoundingClientRect();
        // the nearest box that scrolls or hides: the line must be inside what it shows
        let clip = null;
        for (let n = el.parentElement; n; n = n.parentElement) {
          const s = getComputedStyle(n);
          if (s.overflowX !== "visible" || s.overflowY !== "visible") {
            clip = n.getBoundingClientRect();
            break;
          }
        }
        const top = document.elementFromPoint(r.left + Math.min(r.width / 2, 80), r.top + r.height / 2);
        return { text: el.textContent, whole: el.scrollWidth <= el.clientWidth + 1, inside: !clip || (r.top >= clip.top - 1 && r.bottom <= clip.bottom + 1 && r.left >= clip.left - 1 && r.right <= clip.right + 1), uncovered: Boolean(top && (el.contains(top) || top.contains(el))), oneLine: r.height <= 16 };
      });
      const at = `${width}x${height} · ${name}`;
      assert.ok(note, `${at}: the line`);
      assert.equal(note.text, "Paper: fills on real market data", at);
      assert.deepEqual([note.whole, note.inside, note.uncovered], [true, true, true], `${at}: whole, inside its panel, not covered`);
    }
  }
});

test("L2 Replay Lab: the metric titles are whole at both sizes (no ellipsis), and the finished result comes into view", { skip }, async () => {
  for (const [width, height] of SIZES) {
    await desk.open({ width, height });
    await desk.bottomTab("^Scripts");
    for (let i = 0; i < 3; i += 1) await desk.press("^Taller$", "[data-bottom-panel]").catch(() => {});
    await desk.page.waitFor(() => document.querySelectorAll("[data-library-item]").length > 0, { what: "the library" });
    await desk.press("^Backtest$", "[data-script-side]");
    await desk.page.waitFor(() => document.querySelector("[data-replay-lab]") !== null, { what: "the lab" });
    await desk.page.click(() => document.querySelector("[data-replay-lab-toggle]"));
    await desk.frame();
    await desk.page.waitFor(() => document.querySelector("[data-l2-recordings] [data-l2-recording]") !== null, { what: "the recordings" });
    await desk.typeInto('[data-l2-field="size"]', "150");
    await desk.press("^Both$", "[data-l2-form]");
    await desk.press("^Compare 0 / 50 / 200 ms$", "[data-l2-form]");
    await desk.press("^Run replay$", "[data-l2-form]");
    await desk.page.waitFor(() => document.querySelector("[data-replay-result]") !== null, { what: "the result", timeout: 30_000 });
    await desk.dismissToasts();
    await desk.run(4);
    await sleep(400);
    const at = `${width}x${height}`;
    const view = await desk.page.evaluate(() => {
      const titles = [...document.querySelectorAll("[data-l2-metric] [data-l2-metric-title]")].map((el) => ({ text: el.textContent.trim(), whole: el.scrollWidth <= el.clientWidth + 0.5, ellipsis: getComputedStyle(el).textOverflow === "ellipsis" }));
      const card = document.querySelector("[data-replay-result]");
      let scroller = card.parentElement;
      while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
      const sr = scroller?.getBoundingClientRect();
      const cr = card.getBoundingClientRect();
      const side = document.querySelector("[data-script-side]").getBoundingClientRect();
      return { titles, cardTop: cr.top, scrollerTop: sr?.top ?? 0, scrollerBottom: sr?.bottom ?? innerHeight, sideWidth: side.width };
    });
    assert.equal(view.titles.length, 9, `${at}: nine metrics`);
    for (const title of view.titles) assert.deepEqual([title.whole, title.ellipsis], [true, false], `${at}: "${title.text}" is whole`);
    for (const word of ["MAX DRAWDOWN", "POST-ONLY REJECTS", "LOST CANCEL RACES"]) assert.ok(view.titles.some((title) => title.text.toUpperCase() === word), `${at}: ${word} is there in full`);
    // the column is wider while the backtest is on it, and the result is on screen (no scrolling down to find what the button made)
    assert.ok(view.sideWidth >= 400, `${at}: the side column is ${view.sideWidth}px`);
    assert.ok(view.cardTop >= view.scrollerTop - 2 && view.cardTop < view.scrollerBottom - 40, `${at}: the result card starts at ${view.cardTop}, inside the column (${view.scrollerTop} to ${view.scrollerBottom})`);
    await desk.probe(`the Replay Lab at ${at}`);
  }
});

test("Classic, Smart Maker tab: a chart with an R:R box on it gets a comfortable height; without one it takes the room of its column", { skip }, async () => {
  await openChart(desk, { layout: "1" });
  await desk.run(40);
  const plain = await read(desk);
  const tools = async (open) => {
    if (!(await desk.exists("[data-chart-tools-toggle]"))) return;
    const has = await desk.exists('[data-chart-tools-toggle][aria-pressed="true"]');
    if (open !== has) await desk.press("^Tools$", "[data-chart-strip]");
  };
  await tools(true);
  await desk.press("^R:R$", "[data-chart-tools]");
  const s = await read(desk);
  const x = s.left + s.paneW * 0.55;
  await drag(desk, { x, y: s.top + s.paneH * 0.38 }, { x: x + 90, y: s.top + s.paneH * 0.5 }, 8);
  await desk.run(4);
  await sleep(500);
  const boxed = await read(desk);
  assert.ok(plain.paneH >= 300, `a plain chart takes the room its column leaves: ${plain.paneH}px (it was a fixed 214px under a column that scrolled)`);
  assert.ok(boxed.paneH >= 300, `with an R:R box the candles have ${boxed.paneH}px (from ${plain.paneH}px): room for ENTRY, STOP and EXECUTE`);
  // the box's panel is under the chart, whole
  assert.equal(await desk.exists("[data-rr-panel]"), true, "the R:R panel");
  await desk.probe("the Smart Maker tab with an R:R box", "main");
  assert.ok(CHART.length > 0);
});

test("a pop-out has no header chip: in LIVE it carries one small calm amber LIVE chip of its own (no strip), in PAPER the useful strip", { skip }, async () => {
  const { page } = desk;
  page.errors.length = 0;
  await page.viewport(1280, 720);
  await page.goto(`${desk.server.url}/no-desk.html`);
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${desk.server.url}/?seed=42&frozen=1&pop=chart&coin=ETH&interval=5m`);
  await page.waitFor(() => Boolean(window.__KERF_SANDBOX__?.desk()) && Boolean(document.querySelector("[data-chart-market='ETH']")), { what: "the pop-out chart" });
  await desk.run(4);
  const session = async (mode) => {
    await page.evaluate((m) => {
      window.__KERF_SANDBOX__.mangle = (msg) => (msg.t === "hello" ? { ...msg, exec_mode: m, mode: m, network: "mainnet", sandbox: false } : msg);
    }, mode);
    await desk.restartCore();
    await page.waitFor((m) => Boolean(window.__KERF_SANDBOX__.desk()) && (m === "live" ? document.querySelector("[data-live-chip]") !== null : document.querySelector("[data-mode-banner]")?.dataset.modeBanner === "paper"), { args: [mode], what: `the ${mode} pop-out`, timeout: 10_000 });
    await desk.run(8);
    await sleep(300);
  };
  await session("live");
  const live = await page.evaluate(() => {
    const chip = document.querySelector("[data-live-chip]");
    const style = getComputedStyle(chip);
    const [r, g, b] = (style.color.match(/[\d.]+/g) ?? []).map(Number);
    return { text: chip.textContent.trim(), inHeader: chip.closest("[data-pop-header]") !== null, amber: r > 200 && g > 150 && b < 120, strip: document.querySelector("[data-mode-banner]") !== null, whole: chip.scrollWidth <= chip.clientWidth + 0.5 };
  });
  assert.deepEqual(live, { text: "Live · mainnet", inHeader: true, amber: true, strip: false, whole: true });
  await desk.probe("the LIVE pop-out", "[data-popout]");
  await session("paper");
  assert.equal(await desk.exists("[data-live-chip]"), false, "no LIVE chip in PAPER");
  assert.match(await desk.text("[data-mode-banner]"), /^PAPER ON MAINNET MARKET DATA/i);
  await page.evaluate(() => {
    window.__KERF_SANDBOX__.mangle = null;
  });
});
