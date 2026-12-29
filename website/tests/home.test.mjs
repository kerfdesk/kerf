// The first page: every sum on it is counted from the fees of config.ts and otherFees.ts and agrees with docs/fees.md, the drawn minute agrees with what
// is said beside it, one press puts the running demo in the place of its picture, an old anchor goes on to /features, a phone gets its own way in,
// nothing moves while the page loads, and it stays light. Run after `npm run build`.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { gzipSync } from "node:zlib";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
import { ORDER_TYPES, dollars, orderCost } from "../src/calc.ts";
import { ASSETS, FEES, GITHUB_REPO_URL, RELEASES_URL, VERSION, VIP } from "../src/config.ts";
import { VIRUSTOTAL_URL } from "../src/virustotal.ts";
import { ASK, BID, DONE, FILLS, MARKET, ORDER_USD, SECONDS, at, maker, says } from "../src/home/minuteData.ts";
import { OTHER_FEES, OTHER_FEES_CHECKED, checkedOn } from "../src/otherFees.ts";
import { HOME_SHOTS, TICKET_SAYS } from "../src/pages.ts";
import { colour, hex } from "../src/tokens.ts";
import { DIST, SITE, serveDist } from "./dist-host.mjs";

const read = (file) => readFileSync(path.join(SITE, file), "utf8").replace(/\r\n/g, "\n");
const built = existsSync(path.join(DIST, "index.html")) && existsSync(path.join(DIST, "features.html"));
const browser = findBrowser();
const skip = !built ? "no dist/ yet: run `npm run build` first" : browser ? false : "no Chromium-based browser";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let host;
let page;
before(async () => {
  if (skip) return;
  host = await serveDist();
  page = await launch(browser, { width: 1440, height: 900 });
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__shift = 0; new PerformanceObserver((list) => { for (const entry of list.getEntries()) window.__shift += entry.value; }).observe({ type: "layout-shift", buffered: true });`,
  });
});
after(async () => {
  await page?.close();
  await host?.close();
});
async function open(address, { width = 1440, height = 900, mobile = false, calm = false } = {}) {
  await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: calm ? "reduce" : "no-preference" }] });
  await page.viewport(width, height, { mobile });
  // another page first: a change of the anchor alone would not load it again
  await page.goto("about:blank");
  page.requests.length = 0;
  page.errors.length = 0;
  await page.goto(`${host.origin}${address}`);
  await page.waitFor(() => document.readyState === "complete", { what: "the page" });
  await sleep(300);
}

test("the fees of the page are the fees of docs/fees.md, and the rates of other apps have one date on the site, in the README and there", () => {
  const doc = read("../docs/fees.md");
  const { takerBps, makerBps, kerfBuilderBps } = FEES.markets.standard;
  // the first table of the document: what is $0 and what is not
  const rows = [...doc.slice(doc.indexOf("| What you do"), doc.indexOf("The last two rows")).matchAll(/^\| (.+?) \| (\$0|[\d.]+ bps, (\$[\d.]+) on \$10,000) \|$/gm)];
  const paid = rows.filter((row) => row[3]);
  assert.deepEqual(paid.map((row) => row[3]), [dollars((10_000 * kerfBuilderBps) / 10_000), dollars((10_000 * kerfBuilderBps) / 10_000)]);
  assert.match(paid[0][1], /Passive TWAP/);
  assert.match(paid[1][1], /bot asks KERF/i);
  assert.deepEqual(ORDER_TYPES.filter((row) => row.kerfBps > 0).map((row) => row.name), ["Passive TWAP", "Your bot asks KERF to fill its order"]);
  assert.deepEqual([takerBps, makerBps], [4.5, 1.5]);
  // every app of the page with its sum, and none the document does not have
  for (const app of OTHER_FEES) assert.ok(doc.includes(`| ${app.name} | ${dollars(app.bps)} `), `${app.name}: $${app.bps} on $10,000`);
  assert.ok(doc.includes(`${VIP.referralOffPct}% less on your first ${VIP.referralUntil}`) && doc.includes(VIP.referralUrl));
  assert.ok(doc.includes(`checked on ${OTHER_FEES_CHECKED}`));
  assert.ok(read("../README.md").includes(`Published rates on ${OTHER_FEES_CHECKED}`));
  assert.equal(checkedOn("2026-12-03"), "3 December 2026");
});

test("what an order costs: the fee, less what the code takes off it, and what the app adds", () => {
  const sum = (exchangeBps, addedBps = 0, offPct = 0) => dollars(orderCost({ usd: 10_000, exchangeBps, addedBps, offPct }).totalUsd);
  assert.deepEqual([sum(4.5), sum(4.5, 0, 4), sum(1.5), sum(1.5, 0, 4), sum(1.5, 0.5), sum(1.5, 0.5, 4), sum(4.5, 5), sum(0)], ["$4.50", "$4.32", "$1.50", "$1.44", "$2.00", "$1.94", "$9.50", "$0"]);
});

test("the drawn minute: the bid stays under the ask, the fills are at the best bid of their second, the sums follow", () => {
  assert.equal(at(ASK, 0) - at(BID, 0), 1);
  for (let second = 0; second <= SECONDS; second += 0.05) {
    assert.ok(at(BID, second) < at(ASK, second), `at ${second.toFixed(2)} s`);
  }
  for (const [second, level] of FILLS) assert.equal(at(BID, second - 0.01), level, `the fill at ${second} s`);
  assert.equal(ORDER_USD, 10_000);
  // a market order: 4.5 bps and half of the spread, which is what the ticket in the picture of the desk says for this size
  assert.equal(says(MARKET).total, TICKET_SAYS.market);
  assert.equal(dollars(FEES.markets.standard.makerBps - (MARKET.totalUsd - MARKET.feeUsd)), TICKET_SAYS.maker, "and a resting order gets that half");
  assert.deepEqual(says(MARKET), { fee: "$4.50", filling: "", total: "$4.58", filled: `filled in ${DONE} s` });
  assert.deepEqual(says(maker(SECONDS)), { fee: "$1.50", filling: "", total: "$1.86", filled: "filled in 41 s" });
  // until the whole order is filled the large figure is no price: a third of it beside a whole order at market read as "eight times cheaper"
  assert.deepEqual([says(maker(0)).fee, says(maker(0)).filling], ["", "filling 0%"]);
  for (let second = 0; second < DONE; second += 0.5) assert.match(`${says(maker(second)).fee}${says(maker(second)).filling}`, /^filling \d+%$/, `at ${second} s`);
});

test("the two tables: every sum on the page is the counted one, and one sum in two places is the same", { skip, timeout: 60_000 }, async () => {
  await open("/", { calm: true });
  const table = (name) => page.evaluate((which) => [...document.querySelectorAll(`[data-fees="${which}"] tbody tr`)].map((row) => [...row.children].map((cell) => (cell.querySelector("small") ? cell.firstChild.textContent : cell.textContent).trim())), name);
  const cost = (exchangeBps, addedBps, offPct) => dollars(orderCost({ usd: 10_000, exchangeBps, addedBps, offPct }).totalUsd);
  assert.deepEqual(await table("kerf"), ORDER_TYPES.map((row) => [row.name, dollars(row.kerfBps), (row.atLeast ? "from " : "") + cost(row.exchangeBps, row.kerfBps, 0), (row.atLeast ? "from " : "") + cost(row.exchangeBps, row.kerfBps, 4)]));
  const apps = await table("apps");
  assert.deepEqual(apps.slice(3), OTHER_FEES.map((app) => [app.name, dollars(app.bps), cost(4.5, app.bps, 0)]));
  assert.deepEqual(apps.slice(0, 3).map((row) => row.slice(1)), [["$0", "$4.32"], ["$0", "$4.50"], ["$0", "$4.50"]]);
  // the minute above them says the same two fees
  const fee = (which) => page.evaluate((w) => document.querySelector(`[data-minute-order="${w}"] [data-minute-fee]`).textContent, which);
  assert.deepEqual([await fee("market"), await fee("maker")], ["$4.50", "$1.50"]);
  const said = (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ");
  assert.ok(said.includes(`checked on ${checkedOn()}`));
  // what the spread and a price that moves add is said once, beside the fees, and not under the minute
  const beside = await page.evaluate(() => document.querySelector('[data-fees="spread"]').textContent);
  for (const sum of [TICKET_SAYS.market, TICKET_SAYS.maker, says(maker(SECONDS)).total]) assert.ok(beside.includes(sum), sum);
  assert.equal(await page.evaluate(() => document.querySelector("#smart-maker .note").textContent), "A simulated $10,000 order at Hyperliquid\u2019s base fees. Some orders don\u2019t fill in time.");
  assert.doesNotMatch(said, /cheapest|the only free|open source|[→←]/i);
});

test("the two bars: one scale, they grow as the orders fill, nothing beside them moves; with less motion they stand finished", { skip, timeout: 60_000 }, async () => {
  const scene = () =>
    page.evaluate(() => {
      const of = (which) => {
        const el = document.querySelector(`[data-minute-order="${which}"]`);
        const [bar, fee] = [el.querySelector(".bar"), el.querySelector(".bar-figure")];
        return { part: Number(getComputedStyle(bar).getPropertyValue("--part")), wide: bar.getBoundingClientRect().width, left: fee.getBoundingClientRect().left, top: fee.getBoundingClientRect().top + scrollY, says: fee.textContent };
      };
      return { market: of("market"), maker: of("maker"), tall: document.documentElement.scrollHeight };
    });
  const look = () => page.evaluate(() => document.querySelector("[data-minute]").scrollIntoView({ block: "center", behavior: "instant" }));
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await open("/", { calm: true, width, height });
    await look();
    await sleep(500);
    const still = await scene();
    assert.deepEqual([still.market.says, still.maker.says, still.market.part, still.maker.part], ["$4.50", "$1.50", 1, 1]);
    // the bars are the fees, in one scale
    assert.ok(Math.abs(still.market.wide / still.maker.wide - 3) < 0.02, `${still.market.wide} : ${still.maker.wide}`);
  }
  await open("/");
  const done = await scene();
  await look();
  await page.waitFor(() => document.querySelector("[data-minute-filling]").textContent === "filling 0%", { what: "the start of the minute" });
  const start = await scene();
  assert.equal(start.maker.part, 0);
  await page.waitFor(() => /^filling [1-9]/.test(document.querySelector("[data-minute-filling]").textContent), { what: "the first part" });
  await sleep(700);
  const part = await scene();
  assert.equal(part.market.part, 1);
  assert.ok(Math.abs(part.maker.part - maker(20).filled) < 0.01, `the bar is at ${part.maker.part}`);
  for (const now of [start, part]) assert.deepEqual([now.tall, now.maker.left, now.maker.top, now.market.left], [done.tall, done.maker.left, done.maker.top, done.market.left]);
  assert.deepEqual(page.errors, []);
});

test("Try it right here: the desk itself in the place of its picture, loaded only then, at the picture's size", { skip, timeout: 90_000 }, async () => {
  // calm: the press aims at the button after bringing it to the middle, which must not be still on its way
  await open("/", { calm: true });
  assert.equal(page.requests.filter(({ url }) => /\/demo|\/assets\/(charts|script-engine)-/.test(url)).length, 0, "nothing of the demo before the press");
  assert.ok(await page.evaluate(() => document.querySelector("iframe") === null));
  await page.click(() => document.querySelector("[data-try]"));
  await page.waitFor(() => document.querySelector("[data-desk]").dataset.desk === "on", { timeout: 40_000, what: "the desk in the page" });
  const seen = await page.evaluate(() => {
    const [box, frame] = [document.querySelector(".hero-desk").getBoundingClientRect(), document.querySelector("iframe").getBoundingClientRect()];
    return { right: box.right, bottom: box.bottom + scrollY - document.querySelector("#top").getBoundingClientRect().bottom - scrollY, wide: Math.abs(box.width - frame.width), tall: Math.abs(box.height - frame.height), inside: Boolean(document.querySelector("iframe").contentDocument.querySelector("[data-desk-bar]")), says: document.querySelector("#top").innerText };
  });
  // the picture goes over the edge of the page; the desk one can press stands whole
  assert.ok(seen.right <= 1440 && seen.bottom <= 0 && seen.wide < 1 && seen.tall < 1 && seen.inside, JSON.stringify(seen));
  assert.match(seen.says, /A simulated market\. Nothing is sent to an exchange\./);
  // the press was made on a page scrolled a little: the line over the desk, with Close on it, is on the screen all the same
  await page.waitFor(() => { const box = document.querySelector("[data-desk-says]").getBoundingClientRect(); return box.top >= 0 && box.bottom <= document.querySelector(".hero-desk").getBoundingClientRect().top + 1; }, { what: "the line with Close on the screen" });
  // and it goes away again
  await page.click(() => [...document.querySelectorAll("[data-desk-says] button")][0]);
  await page.waitFor(() => !document.querySelector("iframe") && document.activeElement?.matches("[data-try]"), { what: "the picture again, and the focus on the button" });
  assert.deepEqual(page.errors, []);
});

test("an anchor the first page had before 1.3.0 goes on to the same part of /features; its own anchors stay", { skip, timeout: 120_000 }, async () => {
  for (const id of ["calculator", "security", "capabilities", "extensions", "costs", "in-short", "quick-start", "feature-smart-maker"]) {
    await open(`/#${id}`);
    await page.waitFor(() => location.pathname === "/features", { what: `/features#${id}` });
    await page.waitFor((name) => location.hash === `#${name}` && Boolean(document.getElementById(name)), { args: [id], what: id });
  }
  for (const id of ["smart-maker", "fees", "bots", "get"]) {
    await open(`/#${id}`);
    assert.equal(await page.evaluate(() => location.pathname), "/", id);
  }
});

test("Download leads to the release, with every file of it; the three buttons at the end take the file itself, as the release names it", { skip, timeout: 30_000 }, async () => {
  const workflow = read("../.github/workflows/release.yml");
  assert.ok(workflow.includes('out="kerf-${GITHUB_REF_NAME}-${{ matrix.name }}"'));
  for (const url of Object.values(ASSETS)) {
    const [, name] = /\/releases\/download\/v[\d.]+\/kerf-v[\d.]+-([a-z]+-[a-z0-9]+)\./.exec(url);
    assert.ok(url.includes(`/${VERSION}/kerf-${VERSION}-`) && new RegExp(`name: ${name}\\b`).test(workflow), url);
  }
  await open("/");
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("#get a.btn")].map((a) => a.href)), Object.values(ASSETS));
  assert.deepEqual(await page.evaluate((url) => [...document.querySelectorAll(`header a[href="${url}"], #top .hero-words a[href="${url}"]`)].map((a) => a.textContent), RELEASES_URL), ["Download", "Download"]);
  // the line about VirusTotal is there with its address and not before
  assert.equal(await page.evaluate(() => document.querySelector("#get").textContent.includes("VirusTotal")), VIRUSTOTAL_URL !== "");
  // on a phone too: in the header, whole, with the address of the bot's line whole under it
  for (const width of [390, 360]) {
    await open("/", { width, height: 844, mobile: true });
    const phone = await page.evaluate(() => {
      const button = document.querySelector('header a[href$="/releases/latest"]').getBoundingClientRect();
      const [code, address] = [document.querySelector(".diff pre"), document.querySelector(".diff ins .diff-whole")];
      const [frame, words] = [code.getBoundingClientRect(), address.getBoundingClientRect()];
      return { button: button.width > 60 && button.right <= innerWidth, beside: button.left - document.querySelector("header nav").getBoundingClientRect().right, scrolls: code.scrollWidth - code.clientWidth, whole: words.right <= frame.right && address.getClientRects().length === 1 && words.height < 30, says: address.textContent };
    });
    assert.ok(phone.button && phone.beside >= 6 && phone.scrolls <= 0 && phone.whole, `${width}: ${JSON.stringify(phone)}`);
    assert.equal(phone.says, '"http://127.0.0.1:8787/hl/<token>")');
  }
});

for (const [width, height, mobile] of [[1440, 900, false], [1024, 768, false], [855, 900, false], [390, 844, true]]) {
  test(`/ at ${width}: nothing moves while it loads, no sideways scroll, the way in for this width, one height for the buttons`, { skip, timeout: 60_000 }, async () => {
    await open("/", { width, height, mobile });
    const seen = await page.evaluate(() => {
      const shown = (selector) => [...document.querySelectorAll(selector)].filter((el) => el.getBoundingClientRect().width > 0);
      return {
        shift: window.__shift,
        side: document.documentElement.scrollWidth - innerWidth,
        ways: shown("#top .btn").map((el) => el.textContent.trim()),
        fees: shown("header nav a").some((el) => el.textContent.trim() === "Fees"),
        systems: shown("#top p").some((el) => el.textContent === "Windows, macOS, Linux. Opens on simulated money."),
        lime: shown("#top .btn").filter((el) => getComputedStyle(el).backgroundColor === "rgb(184, 255, 44)" && getComputedStyle(el).color === "rgb(11, 13, 15)").length,
        heights: [...new Set(shown("main .btn").map((el) => el.getBoundingClientRect().height))],
        picture: document.querySelector("#top picture img").currentSrc.split("/").pop(),
      };
    });
    assert.ok(seen.shift < 0.001, `the page moved by ${seen.shift}`);
    assert.ok(seen.side <= 0, `sideways by ${seen.side}`);
    // nothing to download on a phone: the demo comes first there; the desk itself stands in the page only where it can be used
    // (a narrow screen is sent to what runs on it, the minute: the demo's page could only say "on a computer")
    assert.deepEqual(seen.ways, mobile ? ["Watch an order fill"] : ["Download", width >= 1024 ? "Try it right here" : width >= 900 ? "Try the demo" : "Watch an order fill"]);
    assert.equal(seen.fees, true, "Fees is in the menu of every width");
    assert.ok(seen.systems, "what it runs on is said under the buttons");
    assert.equal(seen.lime, 1, "one first button, lime with ink on it");
    assert.deepEqual(seen.heights, [50]);
    assert.equal(seen.picture, path.basename((mobile ? HOME_SHOTS.ticket : HOME_SHOTS.desk).src));
  });
}

test("the first page weighs little: 700 kB with everything that is fetched before a scroll, as it travels", { skip, timeout: 60_000 }, async () => {
  await open("/");
  const files = [...new Set(page.requests.filter(({ url }) => url.startsWith(host.origin)).map(({ url }) => new URL(url).pathname))];
  const bytes = files.map((file) => {
    const body = readFileSync(path.join(DIST, file === "/" ? "index.html" : file));
    return /\.(woff2|webp|jpg)$/.test(file) ? body.length : gzipSync(body).length;
  });
  const total = bytes.reduce((a, b) => a + b, 0);
  assert.ok(total <= 700_000, `${total} bytes: ${files.map((file, i) => `${file} ${bytes[i]}`).join(", ")}`);
});

test("the pictures of the first page: as fine as they are said to be, and nothing in the files but the picture", () => {
  for (const [shot, fine] of [[HOME_SHOTS.desk, 2], [HOME_SHOTS.bots, 2], [HOME_SHOTS.ticket, 3]]) {
    const file = readFileSync(path.join(SITE, "public", shot.src));
    const names = [];
    for (let at = 12; at + 8 <= file.length; at += 8 + file.readUInt32LE(at + 4) + (file.readUInt32LE(at + 4) % 2)) names.push(file.toString("latin1", at, at + 4));
    assert.ok(names.every((name) => ["VP8 ", "VP8L", "VP8X", "ALPH"].includes(name)), `${shot.src}: ${names}`);
    const at = names[0] === "VP8L" ? (() => { const bits = file.readUInt32LE(21); return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1]; })() : [file.readUInt16LE(26) & 0x3fff, file.readUInt16LE(28) & 0x3fff];
    assert.deepEqual(at, [shot.width * fine, shot.height * fine], shot.src);
  }
});

test("one light: every colour is in src/tokens.css, and each page tells the browser the same one", { skip }, () => {
  const css = read("src/tokens.css");
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(rules, /#[0-9a-f]{3}|rgb\(/i, "numbers only");
  // outside it: the ground of a picture while it loads and the lime of the mark, which are the same in any light
  const written = /#[0-9a-f]{6}\b|rgba?\(\s*\d+/gi;
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(SITE, dir), { withFileTypes: true })) {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(file);
      else if (/\.(tsx?|css)$/.test(file) && !/^src\/(tokens\.css|demo\/(?!page\.css|Sandbox))/.test(file)) for (const [colour] of read(file).matchAll(written)) found.push(`${file} ${colour}`);
    }
  };
  walk("src");
  assert.deepEqual(found, ["src/index.css rgb(11"], "the ground behind the full-size picture");
  assert.doesNotMatch(read("src/demo/demo.css").split("The strip is the site's")[1], written, "the strip over the demo too");
  const page = hex(colour(css, "page"));
  for (const file of ["index.html", "404.html", "docs/index.html", "check/index.html", "bots/index.html", "features/index.html", "demo/index.html"]) {
    const html = readFileSync(path.join(DIST, file), "utf8");
    assert.ok(html.includes(`<meta name="theme-color" content="${page}" />`), file);
    if (!file.startsWith("demo")) assert.ok(html.includes('<meta name="color-scheme" content="dark" />'), file);
  }
});

test("GitHub stands beside Download, 10 px from it; what is written on lime is ink, on every page", { skip, timeout: 120_000 }, async () => {
  for (const address of ["/", "/bots", "/features", "/docs", "/check"]) {
    await open(address);
    const seen = await page.evaluate(() => {
      const [github, download] = [...document.querySelectorAll("header .btn")].map((el) => ({ box: el.getBoundingClientRect(), says: el.textContent, icon: Boolean(el.querySelector("svg")), href: el.href }));
      const pale = [...document.querySelectorAll("body *")].filter((el) => getComputedStyle(el).backgroundColor === "rgb(184, 255, 44)" && el.textContent.trim() && getComputedStyle(el).color !== "rgb(11, 13, 15)");
      return { says: [github.says, download.says], icon: github.icon, href: github.href, gap: download.box.left - github.box.right, pale: pale.map((el) => el.textContent) };
    });
    assert.deepEqual(seen, { says: ["GitHub", "Download"], icon: true, href: GITHUB_REPO_URL, gap: 10, pale: [] }, address);
  }
});

test("the line of the cut: behind the program and never through words, on every width", { skip, timeout: 120_000 }, async () => {
  for (const address of ["/", "/bots"]) {
    for (const width of [1920, 1440, 1280, 1024, 1023, 768, 640, 390, 360]) {
      await open(address, { width, height: 900, mobile: width < 640 });
      const crossed = await page.evaluate(() => {
        // the lime line as two points, top and bottom, in the page's own pixels
        const lines = [];
        const wide = innerWidth >= 1024;
        const cut = document.querySelector(".hero-cut");
        if (wide) {
          const hero = document.querySelector(".hero-plane").getBoundingClientRect();
          lines.push({ top: hero.top, bottom: hero.bottom, from: hero.width / 2 + 144, to: hero.width / 2 - 71 });
          const end = document.querySelector(".end-plane")?.getBoundingClientRect();
          if (end) lines.push({ top: end.top, bottom: end.bottom, from: end.width / 2 + 282, to: end.width / 2 + 174 });
        } else {
          const box = cut.getBoundingClientRect();
          const style = getComputedStyle(cut, "::before");
          const [top, bottom] = [box.top + parseFloat(style.top), box.bottom - parseFloat(style.bottom)];
          if (Math.abs(bottom - document.querySelector(".hero-desk").getBoundingClientRect().bottom) > 1) return ["the line does not end with the picture"];
          lines.push({ top, bottom, from: parseFloat(style.left), to: parseFloat(style.left) - (bottom - top) / 4 });
        }
        const out = [];
        const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (words.nextNode()) {
          if (!words.currentNode.data.trim() || words.currentNode.parentElement.closest(".hero-desk")) continue;
          const range = document.createRange();
          range.selectNodeContents(words.currentNode);
          for (const box of range.getClientRects()) for (const line of lines) {
            const [from, to] = [Math.max(box.top, line.top), Math.min(box.bottom, line.bottom)];
            if (from >= to || !box.width) continue;
            const at = (y) => line.from + ((line.to - line.from) * (y - line.top)) / (line.bottom - line.top);
            if (at(from) + 8 > box.left && at(to) < box.right) out.push(words.currentNode.data);
          }
        }
        return out;
      });
      assert.deepEqual(crossed, [], `${address} at ${width}`);
    }
  }
});
