// "How KERF earns" on the desk: the ways in (the menu, the status line, Setup, the palette), what it says, and that it fits.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";
import { scanPage } from "./v123-share-lib.mjs";
import { PRICE_TEXTS } from "./v123-share-prices.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("earns");
});
after(async () => {
  await desk?.stop();
});

const there = () => document.querySelector("[data-how-kerf-earns]") !== null;
const gone = () => document.querySelector("[data-how-kerf-earns]") === null;
/** Setup reads the section's two answers as it opens; on a slow machine a press waits until they are in, and then the button stands where it stays. */
const filled = () =>
  desk.page.waitFor(() => document.querySelector("[data-setup-earns]") !== null && document.querySelector('[data-empty-state="api-loading"], [data-empty-state="mcp-loading"]') === null, { what: "the section with its rows" });
const click = (selector) => desk.page.click(new Function(`return document.querySelector(${JSON.stringify(selector)})`));

const read = () =>
  desk.page.evaluate(() => {
    const box = document.querySelector("[data-how-kerf-earns]");
    const r = box.getBoundingClientRect();
    const body = box.querySelector(".modal-body");
    const x = r.left + r.width / 2;
    return {
      inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight,
      onTop: box.contains(document.elementFromPoint(x, r.top + 20)),
      cut: [...box.querySelectorAll("*")].filter((el) => el.clientWidth > 0 && getComputedStyle(el).display !== "inline" && el.scrollWidth > el.clientWidth + 1 && !el.classList.contains("sr-only")).map((el) => el.className),
      scrolls: body.scrollHeight > body.clientHeight + 1,
      today: box.querySelector("[data-earns-today]").textContent,
      free: [...box.querySelectorAll("[data-earns-free]")].map((el) => el.querySelector("b").textContent),
      paid: [...box.querySelectorAll("[data-earns]")].map((el) => [el.dataset.earns, el.querySelector("[data-earns-sum]").textContent]),
      docs: box.querySelector("[data-external-link]").dataset.externalLink,
    };
  });

test("the rows of Feeds & Automation are there as the section opens: nothing in it moves afterwards", { skip }, async () => {
  for (const [width, height] of [[1440, 900], [1024, 768]]) {
    await desk.open({ width, height, desk: "modes", coin: "BTC", level: "basic" });
    await click("[data-setup-gear]");
    await desk.page.waitFor(() => document.querySelector("[data-setup-tab-button=feeds]") !== null, { what: "Setup's sections" });
    // a person reads the names of the sections before pressing one: the answers have come by then
    await desk.run(4);
    await new Promise((next) => setTimeout(next, 500));
    const heights = await desk.page.evaluate(async () => {
      document.querySelector("[data-setup-tab-button=feeds]").click();
      const seen = new Set();
      for (let frame = 0; frame < 45; frame += 1) {
        await new Promise((next) => requestAnimationFrame(next));
        const button = document.querySelector("[data-setup-earns]");
        if (button) seen.add(Math.round(button.getBoundingClientRect().top - document.querySelector("[data-setup-tab=feeds]").getBoundingClientRect().top));
      }
      return [...seen];
    });
    assert.equal(heights.length, 1, `${width}x${height}: the button stood at ${heights.join(", ")} px`);
  }
});

for (const [width, height] of [[1440, 900], [1280, 720], [1024, 768]]) {
  test(`${width}x${height}: every way in opens the one window, whole and on top`, { skip }, async () => {
    await desk.open({ width, height, desk: "modes", coin: "BTC", level: "basic" });
    const ways = {
      menu: async () => (await click("[data-desk-more]"), await click("[data-desk-earns]")),
      setup: async () => (await click("[data-setup-gear]"), await desk.page.waitFor(() => document.querySelector("[data-setup-tab-button=feeds]") !== null, { what: "Setup's sections" }), await click("[data-setup-tab-button=feeds]"), await filled(), await click("[data-setup-earns]")),
    };
    if (width >= 1200) ways.status = () => click('[data-status-part="builder"]');
    for (const [name, open] of Object.entries(ways)) {
      await open();
      await desk.page.waitFor(there, { what: `the window from ${name}` });
      await desk.page.waitFor(() => document.querySelector("[data-earns-today]").textContent !== "—", { what: "the figure of today" });
      const seen = await read();
      assert.deepEqual([seen.inside, seen.onTop, seen.cut, seen.scrolls], [true, true, [], false], `${name}: ${JSON.stringify(seen)}`);
      assert.match(seen.today, /^\$[\d,]+\.\d\d$/);
      assert.deepEqual(seen.free, Array(6).fill("$0"));
      assert.deepEqual(seen.paid, [["twap", "$0.05"], ["bot-algo", "$0.05"], ["referral", "$0"]]);
      assert.match(seen.docs, /docs\/fees\.md$/);
      await desk.key("Escape");
      await desk.page.waitFor(gone, { what: "the window closed" });
      if (name === "setup") {
        assert.equal(await desk.page.evaluate(() => document.querySelector("[data-setup]") !== null), true, "Setup is still open under it");
        await desk.key("Escape");
      }
    }
    assert.deepEqual(desk.page.errors, []);
  });
}

test("Share mode hides what the person has paid and leaves the price list, and the market's own price and volume in the header", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", coin: "BTC", query: "&share=1" });
  await desk.run(20);
  const head = await desk.page.evaluate(() => document.querySelector("[data-market-strip]").textContent);
  assert.doesNotMatch(head, /•/, "a market's price is nobody's own");
  assert.match(head, /\$[\d,]+/);
  // the size of the order is the person's; KERF's $0 is a price
  assert.match(await desk.page.evaluate(() => document.querySelector("[data-ticket-action]").textContent), /Buy ••• BTC/);
  assert.match(await desk.page.evaluate(() => document.querySelector('[data-fee="kerf"]').textContent), /\$0$/);
  await desk.page.click(() => document.querySelector("[data-ticket-earns]"));
  await desk.page.waitFor(there, { what: "the window" });
  await desk.frame();
  const box = await read();
  const text = await desk.page.evaluate(() => document.querySelector("[data-how-kerf-earns]").textContent);
  assert.match(box.today, /^(•••|—)$/, "what was paid");
  assert.ok(box.free.every((sum) => /^\$0/.test(sum)) && box.paid.every(([, sum]) => /^\$/.test(sum)), JSON.stringify(box));
  assert.match(text, /per \$[\d,]+ filled/);
  assert.match(text, /on your first \$25M/);
  // the strict net knows the list by its letters: it lets the list through, and a sum of the person's in the same place it does not
  const scan = async () => (await desk.page.evaluate(scanPage, { strict: true, numbers: [7351.62], publicSelectors: ["[data-public]"], priceTexts: PRICE_TEXTS })).hits.map((hit) => `${hit.kind}: ${hit.text}`);
  assert.deepEqual(await scan(), []);
  const put = (selector, words) =>
    desk.page.evaluate((s, w) => {
      const line = document.createElement("span");
      line.id = "somebodys";
      line.textContent = w;
      document.getElementById("somebodys")?.remove();
      document.querySelector(s).append(line);
    }, selector, words);
  await put('[data-how-kerf-earns] [data-public="prices"]', "You paid $512.20");
  assert.deepEqual(await scan(), ["dollars: You paid $512.20"]);
  await put('[data-how-kerf-earns] [data-public="prices"]', "per $1,000 filled, $12 of it yours");
  assert.deepEqual(await scan(), ["dollars: per $1,000 filled, $12 of it yours"]);
  // and the account's own figure is found in any public place, the market's header too
  await put("[data-market-strip]", "$7,351.62");
  assert.deepEqual(await scan(), ["amount: $7,351.62"]);
});
