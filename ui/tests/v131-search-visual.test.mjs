// The search of the desk's bar (owner 23.12): on all four screens, left of the day's result, the way to the same palette Ctrl+K opens. A field of 216 px with its
// key on a wide window, a sign with a tooltip at 1280 px and under; nothing of the bar is cut or moved by it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("search");
});
after(async () => {
  await desk?.stop();
});

const look = () =>
  desk.page.evaluate(() => {
    const rect = (el) => el?.getBoundingClientRect();
    const el = document.querySelector("[data-desk-search]");
    const bar = document.querySelector("[data-desk-bar]");
    const r = rect(el);
    const day = rect(document.querySelector("[data-desk-day]"));
    const key = el.querySelector("kbd");
    return {
      width: Math.round(r.width),
      height: Math.round(r.height),
      words: el.innerText.replace(/\s+/g, " ").trim(),
      key: key !== null && key.offsetParent !== null,
      title: el.title,
      name: el.getAttribute("aria-label"),
      leftOfDay: r.right <= day.left,
      inside: rect(bar).right <= innerWidth && bar.scrollWidth <= bar.clientWidth + 1,
      onTop: el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
    };
  });
const palette = () => desk.page.evaluate(() => document.querySelectorAll('[data-overlay] input[placeholder^="Search"]').length);

for (const [width, height, wide] of [[1440, 900, true], [1920, 1080, true], [1280, 720, false], [1024, 768, false]]) {
  test(`${width}x${height}: the search is on the four screens, ${wide ? "a field with its key" : "a sign with a tooltip"}, and a press opens the palette`, { skip }, async () => {
    await desk.open({ width, height, desk: "modes", coin: "BTC" });
    for (const mode of ["trading", "review", "automation", "bots"]) {
      await desk.page.click(new Function(`return document.querySelector('[data-desk-mode="${mode}"]')`));
      await desk.settled();
      const at = `${width} ${mode}`;
      const seen = await look();
      assert.deepEqual([seen.leftOfDay, seen.inside, seen.onTop, seen.name], [true, true, true, "Search"], `${at}: ${JSON.stringify(seen)}`);
      assert.match(seen.title, /^Search a market, a setting or a command \(Ctrl\+K\)$/, at);
      if (wide) assert.deepEqual([seen.width, seen.words, seen.key], [216, "Search Ctrl+K", true], at);
      else assert.deepEqual([seen.width, seen.words], [seen.height, ""], at);
      await desk.page.click(() => document.querySelector("[data-desk-search]"));
      await desk.page.waitFor(() => document.querySelector('[data-overlay] input[placeholder^="Search"]') !== null, { what: `${at}: the palette` });
      assert.equal(await palette(), 1);
      await desk.key("Escape");
      await desk.page.waitFor(() => document.querySelector('[data-overlay] input[placeholder^="Search"]') === null, { what: `${at}: the palette closed` });
    }
    assert.deepEqual(desk.page.errors, []);
  });
}
