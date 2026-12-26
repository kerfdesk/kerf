// Nothing runs out of the window (v1.3.1, seven finds of random presses): the page is as wide as the window at every width, text size and page, with
// its panels in it; a menu stands inside the window whatever button it hangs from; the bar folds as its words grow, not only as the window shrinks,
// and never hides Cancel all and Flatten all.
//
// Run: node --test tests/v131-inside-window-visual.test.mjs. Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("inside-window");
});
after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1024, 768],
  [1280, 720],
  [1366, 768],
  [1440, 900],
  [1536, 864],
  [1920, 1080],
];
const PAGES = [
  ["Trading", "trading"],
  ["Review", "review"],
  ["Automation", "automation"],
  ["Bots", "bots"],
];
const UTC = { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { chart: { v: 1, hint_seen: true }, clock: { v: 1, zone: "utc" } } }) };
/** Three tasks that programs started: the chip "Bots 3" in the bar. */
const botTasks = async () => {
  await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().bots.demo());
  await desk.run(12);
  await desk.page.waitFor(() => document.querySelector("[data-bots-chip]") !== null, { what: "the chip of the bots' tasks" });
};
/** The text size as Setup saves it, on a desk that is open: no word of the page changes, only their size. */
const text = async (px) => {
  await desk.post("/api/prefs", { section: "text_size", value: { v: 1, size: px } });
  await desk.page.waitFor((step) => (parseFloat(document.documentElement.style.getPropertyValue("--k-fs-step")) || 0) === step, { args: [px - 12], what: `text ${px}` });
  await sleep(150);
};
const goPage = async (id) => {
  await desk.page.click((mode) => document.querySelector(`[data-desk-mode="${mode}"]`), id);
  await sleep(150);
};
const tweak = (state) =>
  desk.page.evaluate((patch) => {
    window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" ? { ...m, ...patch, session: { ...m.session, ...(patch.session ?? {}) } } : m);
  }, state);

/** What is out of the window: the page itself, what makes it wide, and what the bar has lost. */
const page = () =>
  desk.page.evaluate(() => {
    const out = [];
    const view = document.documentElement.clientWidth;
    const wide = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
    if (wide > view) {
      const past = [...document.querySelectorAll("body *")]
        .filter((el) => el.getBoundingClientRect().right > view + 0.5 && el.getBoundingClientRect().width > 0 && getComputedStyle(el).position !== "fixed")
        .filter((el) => {
          for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) if (getComputedStyle(up).overflowX !== "visible" && up.getBoundingClientRect().right <= view + 0.5) return false;
          return true;
        });
      const what = past.at(-1);
      out.push(`page ${wide} > ${view}: ${what ? `${what.tagName}.${String(what.className).slice(0, 60)} "${(what.getAttribute("aria-label") ?? what.innerText ?? "").slice(0, 30)}"` : "?"}`);
    }
    const bar = document.querySelector("[data-desk-bar]");
    if (!bar) return out; // the classic desk
    const inBar = [...bar.querySelectorAll("button")].filter((b) => b.getBoundingClientRect().width > 0 && !b.closest("[data-overlay]"));
    for (const b of inBar) {
      const r = b.getBoundingClientRect();
      if (r.left < 0 || r.right > view + 0.5) out.push(`bar: ${b.getAttribute("aria-label") ?? b.innerText.trim()} at ${Math.round(r.left)}-${Math.round(r.right)}`);
    }
    for (const words of [/^cancel all$/i, /^flatten all$/i]) if (!inBar.some((b) => words.test(b.innerText.trim()))) out.push(`bar: ${words} is not in it`);
    if (!inBar.some((b) => b.matches("[data-desk-more]"))) out.push("bar: no menu");
    return out;
  });

/** The open menus, popovers and lists: which of them are not whole in the window (one taller than it scrolls inside). */
const menus = () =>
  desk.page.evaluate(() =>
    [...document.querySelectorAll('[data-overlay], [role="menu"], [role="listbox"]')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !(r.width >= innerWidth - 2 && r.height >= innerHeight - 2);
      })
      .flatMap((el) => {
        const r = el.getBoundingClientRect();
        const name = el.getAttribute("aria-label") ?? el.dataset.deskMenu ?? el.className;
        const spot = `${Math.round(r.left)},${Math.round(r.top)} - ${Math.round(r.right)},${Math.round(r.bottom)}`;
        return r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight ? [`${name} at ${spot}`] : [];
      }),
  );

/** Presses every button of `scope` that opens something, one by one with the mouse, and says what stands out of the window. */
async function openEach(scope, where, first = async () => {}) {
  const out = [];
  await first();
  const count = await desk.page.evaluate((s) => document.querySelectorAll(`${s} button[aria-haspopup]:not(:disabled)`).length, scope);
  for (let i = 0; i < count; i += 1) {
    await first();
    const name = await desk.page.evaluate(
      (s, n) => {
        const b = document.querySelectorAll(`${s} button[aria-haspopup]:not(:disabled)`)[n];
        if (!b || b.getBoundingClientRect().width === 0 || b.matches("[data-desk-search]")) return null;
        b.scrollIntoView({ block: "nearest" });
        const r = b.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return top && (b.contains(top) || top.contains(b)) ? (b.getAttribute("aria-label") ?? b.innerText.trim()) : null;
      },
      scope,
      i,
    );
    if (name === null) continue;
    await desk.page.click((s, n) => document.querySelectorAll(`${s} button[aria-haspopup]:not(:disabled)`)[n], scope, i);
    await sleep(170); // the opening of a menu is 120 ms
    opened.add(name.replace(/\s+/g, " ").replace(/[\d.,$]+/g, "#"));
    for (const line of await menus()) out.push(`${where}, ${name}: ${line}`);
    for (const line of await page()) out.push(`${where}, ${name} open: ${line}`);
    await desk.key("Escape", { windowsVirtualKeyCode: 27 });
    await sleep(60);
  }
  return out;
}
/** The chart's tools stand open: Studies and the number of charts are in them. */
const tools = async () => {
  const shut = await desk.page.evaluate(() => document.querySelector("[data-chart-tools-toggle]")?.getAttribute("aria-expanded") === "false");
  if (shut) await desk.page.click(() => document.querySelector("[data-chart-tools-toggle]"));
  await sleep(shut ? 170 : 0);
};
/** The names of what openEach opened, so that a test knows that it did open the menus it is about. */
const opened = new Set();

/** The ways of the search to a panel: the words a person types, and the row. */
const PANELS = [
  ["X-Ray", "add panel: X-Ray"],
  ["Markets", "add panel: Markets"],
  ["Whale Dossier", "Show the Whale Dossier"],
];
async function openPanel([name, words]) {
  await desk.palette(words);
  assert.notEqual((await desk.paletteRows()).length, 0, `the search knows ${name}`);
  await desk.key("Enter", { windowsVirtualKeyCode: 13 });
  await sleep(300);
}

/** The foot of X-Ray: its words stand beside or under each other, not on each other (the letters' own boxes, not the lines'). */
const xrayFoot = () =>
  desk.page.evaluate(() => {
    const mark = document.querySelector("[data-xray-simulated]");
    if (!mark) return [];
    const box = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect();
    };
    const a = box(mark);
    const lies = (b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2;
    return [...mark.parentElement.children].filter((el) => el !== mark && lies(box(el))).map((el) => `Simulated on "${el.innerText.trim()}"`);
  });

for (const [width, height] of SIZES) {
  test(`${width}x${height}: at text 12 to 15, on the four pages, the page is as wide as the window and the menus are inside it`, { skip }, async () => {
    await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC", query: "&bots=1", prefs: UTC });
    const out = [];
    await botTasks();
    for (const px of [12, 13, 14, 15]) {
      await text(px);
      for (const [name, id] of PAGES) {
        await goPage(id);
        out.push(...(await page()).map((line) => `text ${px}, ${name}: ${line}`));
      }
      await goPage("trading");
      out.push(...(await openEach("[data-desk-bar]", `text ${px}`)));
      // every chip that can stand in the bar at once
      await tweak({ session: { rate_used: 9500, rate_cap: 10000 }, crash_mode: { on: true, since_ms: Date.now(), rate: 900, baseline: 60, enter_at: 300, override: "auto", slowdown: 4, starts: 1, events: 5000 } });
      await desk.run(4);
      await sleep(80);
      await goPage("trading");
      out.push(...(await page()).map((line) => `text ${px}, a full bar: ${line}`));
      if (px === 12 || px === 15) {
        out.push(...(await openEach("[data-desk-bar]", `text ${px}, a full bar`)));
        out.push(...(await openEach("[data-chart-strip]", `text ${px}`)));
        out.push(...(await openEach("[data-chart-tools]", `text ${px}, tools`, tools)));
        await desk.key("Escape", { windowsVirtualKeyCode: 27 });
        out.push(...(await openEach("[data-market-strip]", `text ${px}`)));
      }
      await tweak({});
      await desk.run(2);
      // the bots held: the chip says it, and is wider
      await desk.post("/api/bots/pause");
      await desk.run(2);
      for (const [name, id] of PAGES) {
        await goPage(id);
        out.push(...(await page()).map((line) => `text ${px}, ${name}, the bots paused: ${line}`));
      }
      await desk.post("/api/bots/resume");
      await desk.run(2);
    }
    assert.deepEqual(out, []);
    assert.deepEqual(desk.page.errors, []);
  });

  test(`${width}x${height}: panels opened from the search, one after another, leave the page as wide as the window, and the menus of every chart inside it`, { skip }, async () => {
    const out = [];
    for (const px of [12, 14, 15]) {
      await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC", query: "&bots=1", prefs: UTC });
      await text(px);
      await botTasks();
      for (const panel of PANELS) {
        await openPanel(panel);
        out.push(...[...(await page()), ...(await menus()), ...(await xrayFoot())].map((line) => `text ${px}, ${panel[0]}: ${line}`));
      }
      await desk.key("Escape", { windowsVirtualKeyCode: 27 });
      // Desk Health, and the Scorecard its row "Fee savings" opens in the same place
      if (await desk.page.evaluate(() => document.querySelector("[data-desk-health]").offsetParent !== null)) await desk.page.click(() => document.querySelector("[data-desk-health]"));
      else {
        // nothing needs an eye: it is in the menu at the end of the bar
        await desk.page.click(() => document.querySelector("[data-desk-more]"));
        await desk.page.waitFor(() => document.querySelector("[data-desk-health-open]") !== null, { what: "the menu" });
        await desk.page.click(() => document.querySelector("[data-desk-health-open]"));
      }
      await desk.page.waitFor(() => document.querySelector("[data-savings-value]") !== null, { what: "Desk Health" });
      await sleep(170);
      out.push(...[...(await page()), ...(await menus())].map((line) => `text ${px}, Desk Health: ${line}`));
      await desk.page.evaluate(() => document.querySelector("[data-savings-value]").scrollIntoView({ block: "center" }));
      await desk.page.click(() => document.querySelector("[data-savings-value]"));
      await sleep(170);
      assert.ok(await desk.page.evaluate(() => document.querySelector("[data-savings-value]") === null), "the Scorecard took its place");
      out.push(...[...(await page()), ...(await menus())].map((line) => `text ${px}, Scorecard: ${line}`));
      await desk.key("Escape", { windowsVirtualKeyCode: 27 });
      await openPanel(["Chart", "add panel: Chart"]);
      out.push(...(await page()).map((line) => `text ${px}, Chart 2: ${line}`));
      out.push(...(await openEach("[data-chart-strip]", `text ${px}, Chart 2`)));
    }
    assert.deepEqual(out, []);
    assert.deepEqual(desk.page.errors, []);
  });

  test(`${width}x${height}: the classic desk: its menus are inside the window`, { skip }, async () => {
    const out = [];
    for (const px of [12, 15]) {
      await desk.open({ width, height, coin: "BTC", prefs: UTC });
      await text(px);
      await botTasks();
      out.push(...(await openEach("header", `classic, text ${px}`)));
      out.push(...(await openEach("[data-chart-strip]", `classic, text ${px}`)));
      out.push(...(await openEach("[data-chart-tools]", `classic, text ${px}, tools`, tools)));
    }
    assert.ok([...opened].some((name) => /Studies/.test(name)), `Studies was opened: ${[...opened].join(", ")}`);
    assert.deepEqual(out.filter((line) => !/: bar: /.test(line)), []);
    assert.deepEqual(desk.page.errors, []);
  });
}

test("the box of Bots stays in the window when a word comes up in the bar beside its button", { skip }, async () => {
  await desk.open({ width: 1280, height: 720, desk: "modes", labs: false, coin: "BTC", query: "&bots=1", prefs: UTC });
  await botTasks();
  await desk.page.click(() => document.querySelector("[data-bots-chip]"));
  await sleep(200);
  const at = () => desk.page.evaluate(() => Math.round(document.querySelector("[data-bots-chip]").getBoundingClientRect().left));
  assert.deepEqual(await menus(), []);
  // three times over: the frame it watches is taken again after every move
  for (const px of [160, 90, 200]) {
    const before = await at();
    await desk.page.evaluate((width) => {
      const holder = document.querySelector("[data-bots]");
      document.querySelector("[data-test-word]")?.remove();
      const word = document.createElement("span");
      word.dataset.testWord = "";
      word.style.cssText = `flex: none; width: ${width}px`;
      holder.after(word);
      // the bar gives the room up at the left, whatever else would have folded
      holder.style.marginLeft = `${-width}px`;
    }, px);
    await sleep(200);
    assert.notEqual(await at(), before, "its button moved");
    assert.deepEqual(await menus(), [], `${px} px`);
  }
  assert.deepEqual(desk.page.errors, []);
});

test("a panel that slides over the grid does not make the page wider while it comes in", { skip }, async () => {
  const out = [];
  for (const [width, height] of [[1366, 768], [1440, 900], [1920, 1080]])
    for (const words of ["Show X-Ray", "Show markets", "Show the Whale Dossier", "Show Top traders", "Show Perp Pulse"]) {
      await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC", query: "&bots=1", prefs: UTC });
      // the widest the page is in the first 300 ms, frame by frame
      await desk.page.evaluate(() => {
        const until = performance.now() + 4000;
        window.__widest = 0;
        const look = () => {
          if (document.querySelector("[data-desk-drawer]")) window.__widest = Math.max(window.__widest, document.documentElement.scrollWidth);
          if (performance.now() < until) requestAnimationFrame(look);
        };
        look();
      });
      await openPanel([words, words]);
      const widest = await desk.page.evaluate(() => window.__widest);
      if (widest !== width) out.push(`${width}, ${words}: ${widest}`);
    }
  assert.deepEqual(out, []);
});

test("half a screen, 800 to 900 px wide: the bar is inside the window on the four pages at text 12 to 15, with the bots at work and held", { skip }, async () => {
  const out = [];
  for (const width of [800, 855, 868, 900])
    for (const px of [12, 13, 14, 15]) {
      await desk.open({ width, height: 900, desk: "modes", labs: false, coin: "BTC", query: "&bots=1", prefs: UTC });
      await text(px);
      await botTasks();
      for (const held of [false, true]) {
        if (held) await desk.post("/api/bots/pause");
        await desk.run(2);
        for (const [name, id] of PAGES) {
          await goPage(id);
          out.push(...(await page()).map((line) => `${width}, text ${px}, ${name}${held ? ", held" : ""}: ${line}`));
        }
      }
      await desk.post("/api/bots/resume");
    }
  assert.deepEqual(out, []);
});

test("Bots: the head of the log is one line in every tab, whole screen too; the stop menu of a bot goes when a window opens over it", { skip }, async () => {
  for (const [width, height] of SIZES)
    for (const px of [12, 15]) {
      await desk.open({ width, height, desk: "modes", labs: false, query: "&bots=1", prefs: UTC });
      await text(px);
      await goPage("bots");
      for (const whole of [false, true]) {
        if (whole) await desk.page.evaluate(() => document.querySelector('[data-bots-pane="log"] [data-ws-btn="maximise"]')?.click());
        for (const tab of ["Refused", "Activity"]) {
          await desk.page.evaluate((word) => [...document.querySelectorAll('[role="tab"]')].find((t) => t.innerText.trim().startsWith(word))?.click(), tab);
          await sleep(100);
          const head = await desk.page.evaluate(() => {
            const table = document.querySelector("[data-bots-activity]");
            const row = table?.firstElementChild;
            if (!row) return null;
            const line = parseFloat(getComputedStyle(row).lineHeight);
            const cells = [...row.children].map((c) => ({ words: c.innerText.trim(), r: c.getBoundingClientRect() }));
            const next = table.querySelector("[data-activity-row]")?.getBoundingClientRect();
            const out = cells.filter((c) => c.r.height > line * 1.6).map((c) => `two lines: ${c.words}`);
            for (let i = 1; i < cells.length; i += 1) if (cells[i - 1].r.right > cells[i].r.left + 0.5) out.push(`${cells[i - 1].words} on ${cells[i].words}`);
            if (next && cells.some((c) => c.r.bottom > next.top + 0.5)) out.push("the head lies on the first row");
            const time = row.children[0];
            if (time.scrollWidth > time.clientWidth + 1) out.push(`${time.innerText.trim()} is wider than its column`);
            return out;
          });
          assert.deepEqual(head, [], `${width}x${height}, text ${px}, ${tab}${whole ? ", whole screen" : ""}`);
        }
        if (whole) await desk.key("Escape", { windowsVirtualKeyCode: 27 });
      }
      await desk.page.evaluate(() => document.querySelector("[data-row-stop] button").click());
      await sleep(80);
      assert.deepEqual(await menus(), [], `${width}x${height}, text ${px}: the stop menu`);
      assert.equal(await desk.count("[data-stop]"), 3, "the three ways");
      await desk.page.click(() => document.querySelector("[data-setup-gear]"));
      await sleep(150);
      assert.equal(await desk.count("[data-stop]"), 0, `${width}x${height}, text ${px}: a window opened, the menu is gone`);
    }
  assert.deepEqual(desk.page.errors, []);
});
