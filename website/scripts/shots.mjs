// Every picture of the desk that the README and the site show, taken in one run from a desk that runs on Paper with live market data and at least
// three bots connected (website/README.md, "How the screenshots were captured"):
//   docs/media/         hero.png 1600x930; bots.png, trade.png, review.png, ai.png 900x540: the README
//   public/media/       <name>-<TAG>.webp 1920x1080 with -960: the screens of the product page (src/components/Showcase.tsx)
//                       desk-<TAG>.webp 1536x864 with -768: link previews and /demo
//
//   node website/scripts/shots.mjs <port> <folder of the desk's kerf.toml> [folder for the README's] [folder for the site's]
//
// What it does to the desk, all of it on Paper: answers the first-start questions, closes the BTC it holds, opens one position of $2,000 and puts a stop on it,
// switches the MCP server on and lets an assistant propose, and sends one proposal, which nobody confirms. It prints no secret. A frame is refused
// when it shows an address, a token, a path of the machine, a dialog, a notice, the words of the sandbox or of the demo, or a bot that is not on
// line on paper; a file is refused over 400 KB or with anything in it but the picture (no EXIF, XMP, ICC, text or provenance chunk).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";

// A new release has new names: /media/ is kept by browsers for 30 days, so a picture under its old name would be the old one.
const TAG = "131";
const MAX_BYTES = 400 * 1024;
const here = import.meta.dirname;
const [port, folder, readmeOut = path.join(here, "../../docs/media"), siteOut = path.join(here, "../public/media")] = process.argv.slice(2);
if (!port || !folder) throw new Error("node website/scripts/shots.mjs <port> <folder of the desk's kerf.toml> [folder for the README's] [folder for the site's]");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
for (const dir of [readmeOut, siteOut]) mkdirSync(dir, { recursive: true });

// ---------------------------------------------------------------------------------------------
// the files

/** The chunks of a PNG or a WebP, by name. */
function chunks(bytes) {
  const names = [];
  if (bytes.subarray(1, 4).toString("latin1") === "PNG") for (let at = 8; at < bytes.length; at += 12 + bytes.readUInt32BE(at)) names.push(bytes.subarray(at + 4, at + 8).toString("latin1"));
  else if (bytes.subarray(8, 12).toString("latin1") === "WEBP") for (let at = 12; at + 8 <= bytes.length; at += 8 + bytes.readUInt32LE(at + 4) + (bytes.readUInt32LE(at + 4) % 2)) names.push(bytes.subarray(at, at + 4).toString("latin1"));
  else throw new Error("neither a PNG nor a WebP");
  return names;
}
const PICTURE = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND", "VP8 ", "VP8L", "VP8X", "ALPH"]);
/** The file with nothing in it but the picture: the browser's own colour chunks (sRGB, which is what a file without them is) are dropped. */
function clean(bytes) {
  const parts = [];
  if (bytes.subarray(1, 4).toString("latin1") === "PNG") {
    parts.push(bytes.subarray(0, 8));
    for (let at = 8, end; at < bytes.length; at = end) {
      end = at + 12 + bytes.readUInt32BE(at);
      if (PICTURE.has(bytes.subarray(at + 4, at + 8).toString("latin1"))) parts.push(bytes.subarray(at, end));
    }
    return Buffer.concat(parts);
  }
  for (let at = 12, end; at + 8 <= bytes.length; at = end) {
    const size = bytes.readUInt32LE(at + 4);
    end = at + 8 + size + (size % 2);
    const name = bytes.subarray(at, at + 4).toString("latin1");
    if (!PICTURE.has(name)) continue;
    const part = Buffer.from(bytes.subarray(at, end));
    // the header says which chunks follow: of them only the transparency is kept
    if (name === "VP8X") part[8] &= 0x10;
    parts.push(part);
  }
  const body = Buffer.concat(parts);
  const head = Buffer.from("RIFF\0\0\0\0WEBP", "latin1");
  head.writeUInt32LE(body.length + 4, 4);
  return Buffer.concat([head, body]);
}
function write(dir, name, data, size) {
  const bytes = clean(Buffer.from(data, "base64"));
  const strange = chunks(bytes).filter((chunk) => !PICTURE.has(chunk));
  if (strange.length > 0) throw new Error(`${name}: it carries more than the picture: ${strange.join(", ")}`);
  if (chunks(bytes).includes("VP8 ")) throw new Error(`${name}: a WebP with loss`);
  if (bytes.length > MAX_BYTES) throw new Error(`${name}: ${Math.round(bytes.length / 1024)} KB, over ${MAX_BYTES / 1024}`);
  writeFileSync(path.join(dir, name), bytes);
  console.log(`${name}: ${size}, ${Math.round(bytes.length / 1024)} KB`);
}

// ---------------------------------------------------------------------------------------------
// the desk

const key = readFileSync(path.join(folder, `kerf-ui-${port}.secret`), "utf8").trim();
const origin = `http://127.0.0.1:${port}`;
const page = await launch(findBrowser(), { width: 1440, height: 900, labs: false });
const VK = { F2: 113, F3: 114, F4: 115, F8: 119, Escape: 27, 3: 51 };
const press = async (name) => {
  for (const type of ["rawKeyDown", "keyUp"]) await page.cdp("Input.dispatchKeyEvent", { type, key: name, code: /^\d$/.test(name) ? `Digit${name}` : name, windowsVirtualKeyCode: VK[name] });
  await sleep(700);
};
/** Presses a button by its whole text, when the page has it. */
const pressText = (text) => page.evaluate((t) => { const button = [...document.querySelectorAll("button")].find((b) => b.offsetParent !== null && !b.disabled && b.textContent.trim() === t); button?.click(); return Boolean(button); }, text);
/** A request of the desk's own page. */
const post = (to, body) =>
  page.evaluate(async (url, data) => { const answer = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) }); return { status: answer.status, body: await answer.text() }; }, to, body);
/** Nothing passing on the page: the pointer off the chart, no notice, no desk that slowed its panels down after the last change of the window. */
const quiet = async () => {
  await page.mouse("mouseMoved", 4, 4);
  await page.waitFor(
    () => {
      const notices = [...document.querySelectorAll("[data-toast-lane] > div")];
      notices.forEach((notice) => notice.click());
      return notices.length === 0 && !/Heavy data/.test(document.body.innerText);
    },
    { timeout: 90_000, what: "a quiet page" },
  );
  await sleep(300);
};

/** Refuses a page with something on it that a public picture must not show. */
async function check(what) {
  const seen = await page.evaluate(() => ({
    text: document.body.innerText,
    over: [...document.querySelectorAll('[role="dialog"], [data-tour-card], [data-first-questions], [data-chart-hint], [data-unknown-tokens], [data-proposal-card], [data-toast-lane] > div')].filter((el) => el.offsetParent !== null).map((el) => el.innerText.slice(0, 60)),
  }));
  if (/0x[0-9a-fA-F]{6,}/.test(seen.text) || /\/hl\/[0-9a-zA-Z]{8,}/.test(seen.text) || /[A-Za-z]:\\|\/home\/|\/Users\//.test(seen.text)) throw new Error(`${what}: the page shows an address, a token or a path`);
  if (/sandbox|demo data|simulated market/i.test(seen.text)) throw new Error(`${what}: the page is the sandbox's`);
  if (/View-only|other KERF window|is stale|reconnecting/i.test(seen.text)) throw new Error(`${what}: a warning is on the screen`);
  if (/New to KERF\?|Moving the chart/.test(seen.text) || seen.over.length > 0) throw new Error(`${what}: something is over the desk: ${seen.over.join(" | ")}`);
}

/** One picture of the window at the size it has, as base64. A WebP of quality 100 is one without loss: the small text stays as sharp as on the desk. */
const shoot = async (format, scale, clip, quality = 100) => (await page.cdp("Page.captureScreenshot", { format, ...(format === "webp" ? { quality } : {}), clip: { ...clip, scale } })).data;

const frames = {};
/** A part of the window, for a card of the README, twice as fine as it is shown. `ready` is the last wait before the picture. */
async function frame(name, width, height, ready = async () => {}) {
  await page.viewport(width, height, { scale: 2 });
  await sleep(2500);
  await quiet();
  await ready();
  await check(name);
  frames[name] = { data: await shoot("png", 1, { x: 0, y: 0, width, height }), width };
}
/** A bar on its way to a new length stands beside a figure that is there already: "$0 of $500" with a part filled. It is waited for. */
const barsStand = () => page.waitFor(() => document.getAnimations().every((one) => !(one instanceof CSSTransition) || one.transitionProperty !== "width"), { timeout: 5_000, what: "bars that stand" });
/** The whole window, for the site: `width` x `height` in the desk's own pixels, the file `across` pixels wide, and one of half the size. */
async function whole(name, width, height, across, ready = async () => {}) {
  const scale = across / width;
  await page.viewport(width, height, { scale });
  await sleep(2500);
  await quiet();
  await ready();
  await barsStand();
  await check(`${name}, whole`);
  const clip = { x: 0, y: 0, width, height };
  const [large, small] = [await shoot("webp", 1, clip), await shoot("webp", 0.5, clip)];
  write(siteOut, `${name}-${TAG}.webp`, large, `${across}x${height * scale}`);
  write(siteOut, `${name}-${TAG}-${across / 2}.webp`, small, `${across / 2}x${(height * scale) / 2}`);
}

/** The bots of the list: each on line, on paper. */
async function botsReady() {
  await page.waitFor(() => document.querySelectorAll("[data-bot-row]").length >= 3, { timeout: 30_000, what: "three bots in the list" });
  const away = () =>
    [...document.querySelectorAll("[data-bot-row]")].filter((row) => row.querySelector("[data-world]")?.dataset.world !== "paper" || row.querySelector("[data-bot-status]")?.dataset.botStatus !== "ON LINE").map((row) => row.title);
  // Freqtrade asks nothing for half a minute between two candles and is "silent" then: a moment later it is on line again
  for (let tries = 0; (await page.evaluate(away)).length > 0; tries += 1) {
    if (tries > 240) throw new Error(`a bot is not on line on paper: ${(await page.evaluate(away)).join(" | ")}`);
    await sleep(500);
  }
  // the bots send an order every few seconds: the picture waits for a moment when two of them are at it, and the open card has nothing to warn of
  const busy = (least, calm) => [...document.querySelectorAll("[data-lane-said]")].filter((lane) => lane.textContent.trim() !== "").length >= least && !(calm && /Move is off/.test(document.body.innerText));
  await page.waitFor(busy, { timeout: 100_000, args: [2, true], what: "two bots sending at once" }).catch(() => page.waitFor(busy, { timeout: 60_000, args: [1, true], what: "a bot sending" }));
}

/** Orders in flight: the bots of the list ready, the head on one line, and trades that closed a moment ago with what they made, the last one a gain. */
async function flightReady() {
  await botsReady();
  const tall = await page.evaluate(() => document.querySelector("[data-bots-toolbar]").getBoundingClientRect().height);
  if (tall > 44) throw new Error(`the head of the list takes two lines: ${tall} px`);
  await madeReady();
}
/** Trades that closed a moment ago with what they made, the last one a gain. */
async function madeReady() {
  const made = (least) => {
    const labels = [...document.querySelectorAll("[data-flight-made]")].map((label) => label.textContent.trim());
    return labels.length >= least && labels.at(-1).startsWith("+") && document.querySelector("[data-flight-made-total]").textContent.trim().startsWith("+");
  };
  // the ladder on ETH closes a trade every minute or so; the panel counts from zero each time its market is opened, so after a loss, or a market that
  // stood still, it is opened anew at once
  const market = (coin) => page.click((name) => [...document.querySelectorAll("[data-orders-in-flight] button")].find((button) => button.textContent.trim() === name), coin);
  const until = Date.now() + 540_000;
  for (let found = false; !found; ) {
    if (Date.now() > until) throw new Error("no trade of the ladder closed with a gain");
    await market("SOL");
    await sleep(300);
    await market("ETH");
    await quiet();
    const closed = () => /^[+\u2212]/.test(document.querySelector("[data-flight-made-total]").textContent.trim());
    await page.waitFor(closed, { timeout: 60_000, what: "a trade that closed" }).catch(() => {});
    found = await page.evaluate(made, 1);
    // what a trade made stays on the picture for ten seconds: a second one has a few of them to join it, and the first has to be there still
    if (found) await page.waitFor(made, { timeout: 4000, args: [2], what: "a second trade" }).catch(() => {});
    found &&= await page.evaluate(made, 1);
  }
  // the label has sprung out and the figure of the head has rolled
  await sleep(1200);
}

// ---------------------------------------------------------------------------------------------
// the frames of the README: a graphite field, the desk on ink with an edge of 1 px, and on the first picture the one cut of the mark: a lime line of 8 px, 14 degrees from the vertical,
// with ink on its far side

const GRAPHITE = "#131619";
const INK = "#0b0d0f";
const LIME = "#b8ff2c";
const EDGE = "box-shadow:0 0 0 1px #383d44"; // no shadow: it dims the line
const HERO = (shot) => `<div style="width:1600px;height:930px;border-radius:26px;overflow:hidden;position:relative;background:${GRAPHITE}">
<div style="position:absolute;inset:0;background:${INK};clip-path:polygon(1180px 0,1600px 0,1600px 930px,948px 930px)"></div>
<div style="position:absolute;inset:0;background:${LIME};clip-path:polygon(1180px 0,1188px 0,956px 930px,948px 930px)"></div>
<img src="data:image/png;base64,${shot.data}" style="position:absolute;left:80px;top:56px;width:1440px;display:block;border-radius:12px;${EDGE}"></div>`;
/** A card: a part of the window, larger than life. `x`, `y`: its corner in the desk's own pixels; `zoom`: how much larger. */
const CARD = (shot, { x, y, zoom }) => `<div style="width:900px;height:540px;border-radius:18px;overflow:hidden;position:relative;background:${GRAPHITE}">
<div style="position:absolute;left:24px;top:24px;width:850px;height:560px;border-radius:12px;overflow:hidden;background:${INK};${EDGE}"><img src="data:image/png;base64,${shot.data}" style="position:absolute;left:${-x * zoom}px;top:${-y * zoom}px;width:${shot.width * zoom}px"></div></div>`;

async function compose(name, html, width, height) {
  await page.evaluate(async (body) => {
    document.body.style.cssText = "margin:0;background:transparent";
    document.body.innerHTML = body;
    await Promise.all([...document.images].map((image) => image.decode()));
  }, html);
  await sleep(200);
  write(readmeOut, name, await shoot("png", 1, { x: 0, y: 0, width, height }), `${width}x${height}`);
}
try {
  await page.viewport(1440, 900);
  // the pictures say one time to every reader
  await page.cdp("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
  await page.goto(`${origin}/?k=${key}`);
  await page.waitFor(() => document.querySelector("[data-desk-bar]") !== null, { timeout: 30_000, what: "the desk" });
  await sleep(4000);
  for (const text of ["Skip", "Not now", "Got it", "Dismiss all"]) if (await pressText(text)) await sleep(700);
  // a proposal left from an earlier run is not for these pictures
  const dropped = await page.evaluate(async () => {
    const { data } = await (await fetch("/api/proposals")).json();
    for (const { id } of data.pending) await fetch(`/api/proposals/${encodeURIComponent(id)}/reject`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    return data.pending.length;
  });
  if (dropped > 0) await sleep(1500);
  if (!/^Paper/.test(await page.evaluate(() => document.querySelector("[data-mode-chip]")?.textContent.trim() ?? ""))) throw new Error("the desk is not on Paper");

  // Trading: BTC, 15 minutes, one position with its stop
  await post("/api/select", { coin: "BTC" });
  await press("F2");
  await press("3");
  // a click on the tab that is open folds the strip to its tabs: only a tab that is not open is clicked, and the table has to be on the picture
  const positions = () => [...document.querySelectorAll('[role="tab"]')].find((tab) => tab.offsetParent !== null && /^Positions/.test(tab.textContent.trim()));
  if (!(await page.evaluate(() => document.querySelector('[data-strip-fold="open"]')?.textContent.trim().startsWith("Positions") ?? false))) await page.click(positions);
  await sleep(800);
  if (await page.evaluate(() => document.querySelector("[data-strip-folded]") !== null)) await page.click(positions);
  await page.waitFor(() => document.querySelector("[data-strip-folded]") === null && document.querySelector("[data-bottom-body]")?.offsetParent != null, { what: "the strip of the positions, open" });
  // the trades by hand may leave a speck of BTC, either way, and a picture of a short of 0.00002 BTC says nothing: that goes, and one position is opened whole
  const row = () => document.querySelector('[data-position-row="BTC"], [data-position-card="BTC"]') !== null;
  if (await page.evaluate(row)) {
    await post("/api/positions/close", { coin: "BTC", fraction: 1 });
    await page.waitFor(() => document.querySelector('[data-position-row="BTC"], [data-position-card="BTC"]') === null, { timeout: 30_000, what: "no BTC left" });
  }
  const bought = await post("/api/order/market", { coin: "BTC", is_buy: true, usd: 2000 });
  if (bought.status !== 200) throw new Error(`the position was not opened: ${bought.body}`);
  await page.waitFor(row, { timeout: 30_000, what: "the position in the table" });
  await sleep(3000);
  await post("/api/positions/stop", { coin: "BTC", stop_pct: 1.5, tp_pct: 3 });
  await sleep(2500);
  await pressText("Dismiss all");
  await frame("trading", 1440, 900);
  await whole("trading", 1440, 810, 1920);
  // the card of the README: the book and the ticket side by side, down to the whole of its button
  await frame("trade", 1560, 900);
  const part = await page.evaluate(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    const [book, ticket, button] = [box('[data-panel-id="dom"]'), box('[data-panel-id="order"]'), box("[data-ticket-action] button")];
    return { x: Math.min(book.left, ticket.left) - 4, y: book.top - 4, across: Math.max(book.right, ticket.right) - Math.min(book.left, ticket.left) + 8, down: button.bottom - book.top + 12 };
  });
  // what the card has room for (CARD: 850 x 515)
  const trade = { x: part.x, y: part.y, zoom: Math.min(850 / part.across, 515 / part.down) };

  // Bots, with the card of the Freqtrade one open
  await page.viewport(1440, 900);
  await press("F8");
  await page.waitFor(() => document.querySelectorAll("[data-bot-row]").length >= 3, { timeout: 30_000, what: "the list of the bots" });
  await page.click(() => [...document.querySelectorAll("[data-bot-row]")].find((row) => /^ft-/.test(row.title) || /ft-/.test(row.textContent)) ?? document.querySelector("[data-bot-row]"));
  await sleep(3000);
  await whole("bots", 1440, 810, 1920, botsReady);
  await whole("desk", 1536, 864, 1536, botsReady);
  // the card of the README has the orders on their way, on the market of a bot whose trades close often; the window is as wide as the list's head
  // needs to be one line
  await page.click(() => document.querySelector('[data-bots-view="flight"]'));
  await sleep(1500);
  await frame("bots", 1440, 960, flightReady);
  const pane = await page.evaluate(() => document.querySelector('[data-bots-pane="list"]').getBoundingClientRect().toJSON());
  await page.viewport(1440, 900);
  await sleep(1500);
  // the site's pictures of the bots have the log of what they did
  await page.click(() => document.querySelector("[data-bots-view]")?.closest('[role="tablist"]')?.querySelector('[role="tab"]'));
  await sleep(1000);
  // Review: what trading cost
  await page.viewport(1440, 900);
  await press("F3");
  await pressText("Costs");
  await sleep(1500);
  await whole("review", 1440, 810, 1920);
  await frame("review", 800, 700);

  // Automation: an assistant's proposal waits for a person
  await page.viewport(1440, 900);
  await press("F4");
  await pressText("AI assistant");
  await sleep(1500);
  if (await page.evaluate(() => document.querySelector("[data-ai-turn-on]") !== null)) {
    await page.click(() => document.querySelector("[data-ai-turn-on]"));
    await sleep(1500);
  }
  const token = readFileSync(path.join(folder, "kerf-mcp.token"), "utf8").trim();
  let session = null;
  const call = async (id, method, params) => {
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}`, ...(session ? { "Mcp-Session-Id": session } : {}) };
    const answer = await fetch(`${origin}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    const text = await answer.text();
    if (!answer.ok || /"isError":\s*true|"error":/.test(text)) throw new Error(`the MCP server refused ${method}: ${answer.status} ${text.slice(0, 300)}`);
    session ??= answer.headers.get("mcp-session-id");
  };
  await call(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "My assistant", version: "1" } });
  await call(2, "tools/call", { name: "propose_order", arguments: { coin: "BTC", side: "sell", size_usd: 100, method: "smart_maker", urgency: "passive", reason: "You are long BTC. A resting sell of $100 makes the position a little smaller at the maker fee, with no spread to pay.", ttl_seconds: 300 } });
  await sleep(2500);
  await whole("ai", 1440, 810, 1920);
  await frame("ai", 800, 700);

  await page.goto("about:blank");
  await page.cdp("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  await page.viewport(1600, 930, { scale: 1 });
  await compose("hero.png", HERO(frames.trading), 1600, 930);
  await compose("bots.png", CARD(frames.bots, { x: pane.x - 4, y: pane.y - 4, zoom: 850 / (pane.width + 8) }), 900, 540);
  await compose("trade.png", CARD(frames.trade, trade), 900, 540);
  await compose("review.png", CARD(frames.review, { x: 0, y: 46, zoom: 1.0625 }), 900, 540);
  await compose("ai.png", CARD(frames.ai, { x: 0, y: 46, zoom: 1.0625 }), 900, 540);
} catch (error) {
  // what stood on the screen when it stopped
  if (process.env.KERF_SHOTS_DEBUG) await page.screenshot(process.env.KERF_SHOTS_DEBUG).catch(() => {});
  throw error;
} finally {
  await page.close();
}
