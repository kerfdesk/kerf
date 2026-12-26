// The three pictures of the first page (HOME_SHOTS in src/pages.ts), taken from the built site's own demo in headless Chrome: the desk with a position that is
// up, its ticket for a phone, and the Bots page with five simulated bots. Lossless WebP with nothing in the files but the picture.
// Run after `npm run build`, look at them, then build again: node scripts/home-shots.mjs [desk] [ticket] [bots]
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
import { HOME_SHOTS, TICKET_SAYS } from "../src/pages.ts";
import { serveDist } from "../tests/dist-host.mjs";

const want = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(HOME_SHOTS);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const host = await serveDist();
const page = await launch(await findBrowser(), { width: 1280, height: 800, labs: false });

/** The RIFF file with the picture's own chunks alone. */
function clean(bytes) {
  const parts = [];
  for (let at = 12, end; at + 8 <= bytes.length; at = end) {
    end = at + 8 + bytes.readUInt32LE(at + 4) + (bytes.readUInt32LE(at + 4) % 2);
    if (["VP8 ", "VP8L"].includes(bytes.toString("latin1", at, at + 4))) parts.push(bytes.subarray(at, end));
  }
  const body = Buffer.concat(parts);
  const head = Buffer.from("RIFF\0\0\0\0WEBP", "latin1");
  head.writeUInt32LE(body.length + 4, 4);
  return Buffer.concat([head, body]);
}
/** The desk of the demo without the site's strip over it, as in the first page's frame, at `fine` times its size. Its clock stands until `run` moves it, so
 *  every figure of a picture is of one moment, and the same seed gives the same picture. */
async function desk(query, fine) {
  await page.viewport(1280, 800, { scale: fine });
  // the pictures say one time to every reader
  await page.cdp("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
  await page.goto(`${host.origin}/docs`);
  await page.evaluate((address) => {
    // a first visit, whatever the last one left behind
    localStorage.clear();
    sessionStorage.clear();
    const frame = document.createElement("iframe");
    Object.assign(frame, { id: "desk", width: "1280", height: "800", src: address });
    Object.assign(frame.style, { border: "0", display: "block" });
    document.body.replaceChildren(frame);
    document.documentElement.style.overflow = "hidden";
  }, `/demo?embed=1&frozen=1&coin=BTC&book=live${query}`);
  await page.waitFor(() => Boolean(document.querySelector("#desk").contentDocument?.querySelector("[data-desk-bar]")), { timeout: 40_000, what: "the desk" });
  await sleep(1500);
  await run(4);
}
/** Moves the clock of the made-up market, in ticks of an eighth of a second, and lets the desk draw. */
const run = async (ticks) => {
  await page.evaluate((n) => document.querySelector("#desk").contentWindow.__KERF_SANDBOX__.run(n), ticks);
  await sleep(120);
};
/** Runs until the ticket says this for a market order and the rest agrees: the spread of the made-up book goes between $1 and a few dollars. */
async function priced(market, also = async () => true, most = 400) {
  for (let tries = 0; tries < most; tries += 1) {
    const agree = async () => (await inside((doc) => doc.querySelector('[data-panel-kind="order"]').innerText.replace(/\s+/g, " "))).includes(`right now costs ${market}`) && (await also());
    if (await agree()) {
      await sleep(1200);
      if (await agree()) return true;
    }
    await run(2);
  }
  return false;
}
const inside = (work, ...args) => page.evaluate(`(${work})(document.querySelector("#desk").contentDocument, ...${JSON.stringify(args)})`);
const pressIn = (...words) =>
  inside((doc, list) => {
    const button = [...doc.querySelectorAll("button")].find((el) => list.includes(el.textContent.trim()) && el.getBoundingClientRect().width > 0 && !el.disabled);
    button?.click();
    return Boolean(button);
  }, words);
const settle = async () => {
  for (const words of ["Skip", "Got it", "Not now", "Not now"]) if (await pressIn(words)) await sleep(500);
};
const mouse = (type, x, y, buttons) => page.cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons, clickCount: 1 });
async function drag([x, y], [toX, toY]) {
  await mouse("mouseMoved", x, y, 0);
  await mouse("mousePressed", x, y, 1);
  for (let step = 1; step <= 12; step += 1) {
    await mouse("mouseMoved", x + ((toX - x) * step) / 12, y + ((toY - y) * step) / 12, 1);
    await sleep(30);
  }
  await sleep(200);
  await mouse("mouseReleased", toX, toY, 0);
  await sleep(700);
}
const place = (kind) => inside((doc, name) => (({ x, y, width, height }) => ({ x, y, width, height }))(doc.querySelector(`[data-panel-kind="${name}"]`).getBoundingClientRect()), kind);
/** The ticket next to the chart, moved with the mouse as a person moves it. The first page cuts the picture on the right: of its 1280 points a window of 1280 shows
 *  the first 815, one of 1440 the first 906. Closing the Book is not enough: the chart takes its room and the ticket stays at the right edge. */
async function ticketByTheChart() {
  const [chart, order] = [await place("chart"), await place("order")];
  await drag([order.x + 130, order.y + 20], [chart.x + chart.width - 25, chart.y + chart.height / 2]);
  let now = await place("order");
  await drag([now.x - 1, now.y + 200], [474, now.y + 200]);
  const next = await place("dom");
  await drag([next.x - 1, next.y + 200], [808, next.y + 200]);
  // the strip of the positions a little lower: the part of the ticket that scrolls then ends between two of its rows and not through one
  const strip = await place("positions");
  await drag([strip.x + 300, strip.y - 1], [strip.x + 300, strip.y + 8]);
  // a border under the mouse is lit: away from it
  await mouse("mouseMoved", 300, 788, 0);
  await settle();
  now = await place("order");
  if (now.x < 440 || now.x + now.width > 814) throw new Error(`the ticket is at ${now.x}, ${now.width} wide`);
}
/** Types a size of the order, in dollars, over the $1,000 the ticket opens with. */
async function size(dollars) {
  await inside((doc, value) => {
    const field = [...doc.querySelectorAll('[data-panel-kind="order"] input')].find((el) => el.value === "1000");
    Object.getOwnPropertyDescriptor(doc.defaultView.HTMLInputElement.prototype, "value").set.call(field, value);
    field.dispatchEvent(new doc.defaultView.Event("input", { bubbles: true }));
  }, dollars);
  await sleep(400);
}
async function save(shot, clip) {
  // encoded without loss: the browser's own encoder at full quality, from the lossless capture
  const { data } = await page.cdp("Page.captureScreenshot", { format: "png", clip: { ...clip, scale: 1 } });
  const webp = await page.evaluate(async (png) => {
    const picture = new Image();
    picture.src = `data:image/png;base64,${png}`;
    await picture.decode();
    const canvas = document.createElement("canvas");
    Object.assign(canvas, { width: picture.naturalWidth, height: picture.naturalHeight });
    canvas.getContext("2d").drawImage(picture, 0, 0);
    return canvas.toDataURL("image/webp", 1).split(",")[1];
  }, data);
  const file = path.join(import.meta.dirname, "../public", shot.src);
  writeFileSync(file, clean(Buffer.from(webp, "base64")));
  // the same pixels in less than half of the bytes, where Python has its imaging library
  spawnSync("python3", ["-c", "import sys\nfrom PIL import Image\ni = Image.open(sys.argv[1]).convert('RGB')\ni.save(sys.argv[1], lossless=True, quality=100, method=6)", file]);
  const bytes = clean(readFileSync(file));
  writeFileSync(file, bytes);
  console.log(shot.src, `${clip.width}x${clip.height}`, `${Math.round(bytes.length / 1024)} KB`);
}

try {
  if (want.includes("desk")) {
    const made = () =>
      inside((doc) => {
        const found = /([+\u2010-\u2212-])\$([\d.,]+)/.exec(doc.querySelector("[data-upnl]")?.textContent ?? "");
        return found ? (found[1] === "+" ? 1 : -1) * Number(found[2].replace(/,/g, "")) : null;
      });
    // what the picture says twice is one number: the price in the strip (renewed once a second), the book and the row; the day's result in the bar
    // (it leaves the funding out) and in the row (it counts it in, so the picture is taken before the first funding is paid)
    const oneNumber = () =>
      inside((doc) => {
        const text = doc.body.innerText;
        const strip = doc.querySelector("[data-desk-market-price]").textContent.replace(/[^\d.,]/g, "");
        const row = doc.querySelector('[data-position-row="BTC"]')?.innerText.split(/\s+/) ?? [];
        return strip === /bps\s*Mark\s*([\d.,]+)/.exec(text)?.[1] && row.includes(strip) && /Today\s*(\S+)/.exec(text)?.[1] === /realized\s*(\S+)/.exec(doc.querySelector('[data-position-row="BTC"]')?.innerText ?? "")?.[1];
      });
    // the made-up market goes where it goes: the next one is tried until the position is up and the numbers agree
    let taken = false;
    for (let market = 1; market <= 40 && !taken; market += 1) {
      await desk(`&seed=${market}`, 2);
      await settle();
      await ticketByTheChart();
      // $10,000, as in the tables of the page, bought with Smart Maker
      await size("10000");
      await inside((doc) => doc.querySelector("[data-ticket-action] button").click());
      let up = null;
      for (let tries = 0; tries < 60 && !(up > 6); tries += 1) {
        await run(16);
        await pressIn("Not now");
        up = await made();
      }
      if (up > 6) {
        // with its stop: the picture sells the protection, it does not stand there without one
        await page.evaluate(() => document.querySelector("#desk").contentWindow.__KERF_SANDBOX__.post("/api/positions/stop", { coin: "BTC", stop_pct: 2 }));
        await run(8);
        if (!(await inside((doc) => Boolean(doc.querySelector('[data-position-row="BTC"]')) && !/no stop/.test(doc.body.innerText)))) throw new Error("the stop is not in the row");
        // the card of the finished order says a third price of it, against a market order of that second
        await pressIn("Dismiss all", "Dismiss");
        taken = await priced(TICKET_SAYS.market, async () => (await made()) > 5 && (await oneNumber()), 100);
      }
      console.log(`market ${market}: the position was at ${up}, ${taken ? "taken" : "not taken"}`);
    }
    if (!taken) throw new Error("no market gave the picture");
    // the notice of the order goes by the real clock, while the market stands
    await sleep(12_000);
    if (await inside((doc) => /Smart Maker #1 started/.test(doc.body.innerText))) throw new Error("the notice of the order still covers the chart");
    await save(HOME_SHOTS.desk, { x: 0, y: 0, width: HOME_SHOTS.desk.width, height: HOME_SHOTS.desk.height });
  }
  if (want.includes("ticket")) {
    await desk("&seed=1", 3);
    await settle();
    // $10,000, as in the words under it
    await size("10000");
    const box = () => inside((doc) => (({ x, y, width }) => ({ x, y, width }))(doc.querySelector('[data-panel-kind="order"]').getBoundingClientRect()));
    const { width, height } = HOME_SHOTS.ticket;
    // the panel takes a share of the window: the window is made wider until the panel has the width of the picture, so nothing is scaled
    for (let across = 1280, off = 1; off !== 0 && across < 1900; across += off) {
      await page.viewport(across, 800, { scale: 3 });
      await page.evaluate((wide) => (document.querySelector("#desk").width = String(wide)), across);
      await sleep(400);
      off = Math.ceil(width - (await box()).width);
    }
    if (!(await priced(TICKET_SAYS.market))) throw new Error(`the ticket never said ${TICKET_SAYS.market}`);
    const { x, y } = await box();
    await save(HOME_SHOTS.ticket, { x: Math.round(x), y: Math.round(y), width, height });
  }
  if (want.includes("bots")) {
    await desk("&seed=1&bots=1&flow=2.6", 2);
    await settle();
    await inside((doc) => [...doc.querySelectorAll("[data-desk-modes] *")].find((el) => el.children.length === 0 && el.textContent.trim() === "Bots").click());
    for (let second = 0; second < 14; second += 1) {
      await run(8);
      await sleep(600);
    }
    // whole dollars: the sum of the rows can be a dollar away from the sum above them, and a reader who adds them up would see it
    const sums = () =>
      inside((doc) => {
        const dollars = (text) => Number(text.trim().split(/\s/)[0].replace(/[\u2010-\u2212-]/, "-").replace(/[+$,]/g, ""));
        const heads = [...doc.querySelector("[data-bots-columns]").children].map((el) => el.textContent.trim());
        const rows = [...doc.querySelectorAll("[data-bot-row]")].map((row) => dollars(row.children[heads.indexOf("Today")].textContent));
        const all = doc.querySelector('[data-gate-tile="day"]').innerText.match(/[+\u2010-\u2212-]?\$[\d,]+/)[0];
        return { all: dollars(all), rows: rows.reduce((sum, value) => sum + value, 0) };
      });
    let said = await sums();
    for (let tries = 0; tries < 60 && said.all !== said.rows; tries += 1) {
      await run(8);
      await sleep(600);
      said = await sums();
    }
    if (said.all !== said.rows || Number.isNaN(said.all)) throw new Error(`Today says ${said.all} for all bots, their rows ${said.rows}`);
    // from the frame of the list's panel: the head of the panel holds its first tab
    const top = await inside((doc) => {
      let panel = doc.querySelector("[data-bot-row]");
      while (panel && !(parseFloat(doc.defaultView.getComputedStyle(panel).borderTopWidth) > 0 && panel.getBoundingClientRect().height > 200)) panel = panel.parentElement;
      return Math.round(panel.getBoundingClientRect().top) - 5;
    });
    await save(HOME_SHOTS.bots, { x: 0, y: top, width: HOME_SHOTS.bots.width, height: HOME_SHOTS.bots.height });
  }
} finally {
  await page.close();
  await host.close();
}
