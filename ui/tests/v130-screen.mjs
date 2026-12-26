// The screen count and the pictures of every built-in layout: how many controls and words a
// trader has in front of them (the method is in v130-screen-lib.mjs), at 1600 x 900, and the
// screenshots a before / after pair is made of. Not a test file: a measuring tool, run by hand.
//
//   node tests/v130-screen.mjs --url http://127.0.0.1:8970 --secret <kerf-ui-8970.secret> --out <dir>
//        [--shots <dir>] [--state idle|trade] [--sizes 1600x900,1920x1080] [--sandbox]
//
// `--state trade` first opens a PAPER position with a stop and leaves one maker order working, so
// the count is taken with the rows a trader has while in a trade; `idle` (default) is a flat desk.
// `--sandbox`: the address is the simulated desk (/demo), no secret, nothing is placed.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { firstVisible, openDesk, options } from "./v130-desk.mjs";
import { countScreenSource } from "./v130-screen-lib.mjs";

const opts = options();
if (!opts.url || !opts.out) throw new Error("--url and --out are required (and --secret for a real desk)");
const OUT = opts.out;
const SHOTS = opts.shots ?? path.join(OUT, "shots");
mkdirSync(OUT, { recursive: true });
mkdirSync(SHOTS, { recursive: true });
const STATE = opts.state ?? "idle";
const SIZES = (opts.sizes ?? "1600x900,1920x1080").split(",").map((size) => size.split("x").map(Number));
// the desk of 1.2.3: the fixed page and its three workspaces; the new desk of 1.3: the four layouts of TRADING
let LAYOUTS = ["classic", "clean", "scalper", "orderflow"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const desk = await openDesk({ url: opts.url, secret: opts.sandbox ? null : (opts.secret ?? null), width: SIZES[0][0], height: SIZES[0][1] });
const { page } = desk;
const button = (name) => page.getByRole("button", { name });
const pressed = async (locator) => (await locator.getAttribute("aria-pressed").catch(() => null)) === "true";
if (desk.modes) LAYOUTS = ["standard", "clean", "scalper", "orderflow"];

if (!opts.sandbox) {
  const info = await desk.get("/api/journal?range=session");
  if (info?.mode !== "paper") throw new Error(`the desk says mode "${info?.mode}": this tool works on a paper desk only`);
  await desk.post("/api/select", { coin: "BTC" });
  if (STATE === "trade") {
    // a long with an exchange stop (the maker order fills on real prints: a market order opens it at once, the stop is set on the position),
    // and one more maker order left working a few ticks under the touch
    await desk.post("/api/order/market", { coin: "BTC", is_buy: true, usd: 1000 });
    await sleep(2_000);
    await desk.post("/api/positions/stop", { coin: "BTC", stop_pct: 2 }).catch(() => {});
    await desk.post("/api/chase/start", { coin: "BTC", is_buy: true, usd: 1000, size: null, offset_ticks: 20, max_chase_bps: 50, slice_usd: null, reduce_only: false, shield_enabled: true, exchange_stop: null, stealth: false, split: false, zero_overfill: false });
    await sleep(2_500);
  }
}

/** Puts the screen on a built-in layout through its own buttons; classic is "none of the three pressed". */
async function useLayout(name) {
  if (desk.modes) {
    await desk.deskLayout(name);
    // the pointer off the chart: what it shows under a pointer is not part of the idle screen
    await page.mouse.move(2, 2);
    await sleep(1_500);
    return;
  }
  for (const other of ["clean", "scalper", "orderflow"]) {
    const control = await firstVisible([button(new RegExp(`^${other}$`, "i"))], 800);
    if (!control) continue;
    if ((other === name) !== (await pressed(control))) await control.click();
    await sleep(500);
  }
  await sleep(2_500);
}

const counts = [];
for (const [width, height] of SIZES) {
  await page.setViewportSize({ width, height });
  for (const layout of LAYOUTS) {
    await useLayout(layout);
    const tag = `${layout}-${STATE}-${width}x${height}`;
    await page.screenshot({ path: path.join(SHOTS, `layout-${tag}.png`) });
    const count = await page.evaluate(`${countScreenSource}()`);
    counts.push({ layout, state: STATE, window: `${width}x${height}`, buttons: count.buttons, enabled: count.enabled, words: count.words, figures: count.figures, canvases: count.canvases, byKind: count.byKind });
    writeFileSync(path.join(OUT, `count-${tag}.json`), JSON.stringify(count, null, 1));
    console.log(tag, "buttons", count.buttons, "words", count.words, "figures", count.figures);
    // the parts a before / after pair is made of: the ticket, the bottom strip, the header
    for (const [part, selector] of [["ticket", "[data-ticket]"], ["bottom", "[data-bottom-panel]"], ["header", "header"]]) {
      const element = page.locator(selector).first();
      if (await element.isVisible().catch(() => false)) {
        await element.screenshot({ path: path.join(SHOTS, `${part}-${tag}.png`) }).catch(() => {});
        const part_count = await page.evaluate(`${countScreenSource}(${JSON.stringify(selector)})`);
        if (part_count) counts.push({ layout, state: STATE, window: `${width}x${height}`, part, buttons: part_count.buttons, words: part_count.words, figures: part_count.figures });
      }
    }
    // every tab of the bottom strip, where the layout has one
    if (width === SIZES[0][0]) {
      const tabs = page.locator('[data-bottom-panel] [role="tab"]');
      const total = await tabs.count();
      for (let i = 0; i < total; i += 1) {
        const one = tabs.nth(i);
        const name = ((await one.innerText().catch(() => "")) || `tab${i}`).replace(/\s+\d+$/, "").replace(/[^a-z0-9]+/gi, "-").toLowerCase();
        if (!(await one.isVisible().catch(() => false))) continue;
        await one.click().catch(() => {});
        await sleep(700);
        const strip = page.locator("[data-bottom-panel]").first();
        await strip.screenshot({ path: path.join(SHOTS, `bottom-${name}-${tag}.png`) }).catch(() => {});
      }
      if (total > 0) await tabs.first().click().catch(() => {});
    }
  }
}

if (!opts.sandbox) {
  await useLayout(desk.modes ? "standard" : "clean");
  if (STATE === "trade") {
    await desk.post("/api/cancel-all").catch(() => {});
    await desk.post("/api/flatten-all", {}).catch(() => {});
  }
}

const whole = counts.filter((c) => !c.part);
const table = `| layout | state | window | controls | of them enabled | words | figures |\n|---|---|---|--:|--:|--:|--:|\n${whole.map((c) => `| ${c.layout} | ${c.state} | ${c.window} | ${c.buttons} | ${c.enabled} | ${c.words} | ${c.figures} |`).join("\n")}\n`;
const parts = counts.filter((c) => c.part && c.window === `${SIZES[0][0]}x${SIZES[0][1]}`);
const partTable = `| layout | part | controls | words |\n|---|---|--:|--:|\n${parts.map((c) => `| ${c.layout} | ${c.part} | ${c.buttons} | ${c.words} |`).join("\n")}\n`;
writeFileSync(path.join(OUT, `screen-${STATE}.json`), JSON.stringify({ at: new Date().toISOString(), url: opts.sandbox ? opts.url : "desk", state: STATE, counts }, null, 2));
writeFileSync(path.join(OUT, `screen-${STATE}.md`), `${table}\n${partTable}`);
console.log(`\n${table}\n${partTable}`);
await desk.close();
