// v1.3.1 (look-131, L-19): the task's card speaks a person's words. On the owner's film a working Smart Maker said "retreat at 1,494.9"
// and a finished one "against a taker +$0.22": the engine's names for what a person calls waiting and a saving. In a real browser, on the
// ticket of the new desk:
//   - each phase KERF may send is one plain word before the price ("waiting at 60,123"), with why in its tooltip;
//   - a finished task says "saved $0.22 against a market order", or "cost $0.05 more than a market order"; where the line has no room
//     for that beside its buttons it says "saved $0.22 vs market", and the buttons stay on the line;
//   - the card never says "taker" or "retreat".
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("task-words");
});

after(async () => {
  await desk?.stop();
});

// the sandbox sends its state once in eight ticks: fewer, and the changed one may not have gone out
const STATE_TICKS = 8;

const textSize = (px) => desk.page.evaluate((step) => document.documentElement.style.setProperty("--k-fs-step", `${step}px`), px - 12);

/** What KERF sends, changed on its way to the page: the tasks get the phase, or the saving, the test asks for. */
const mangle = (change) =>
  desk.page.evaluate((c) => {
    window.__KERF_SANDBOX__.mangle = (m) =>
      m.t === "state"
        ? { ...m, chases: (m.chases ?? []).map((chase) => ({ ...chase, ...(c.phase ? { phase: c.phase } : {}), ...(c.saved !== undefined ? { savings: { ...chase.savings, saved_usd: c.saved, filled_sz: chase.savings.filled_sz || 1 } } : {}) })) }
        : m;
  }, change);

/** A wait that says what the page showed when it gave up. */
async function seen(wait) {
  try {
    return await wait;
  } catch (error) {
    const page = await desk.page.evaluate(() => ({
      cards: [...document.querySelectorAll("[data-chase-card]")].map((el) => el.innerText.replace(/\s+/g, " ").trim()),
      line: document.querySelector("[data-task-line]")?.innerText.replace(/\s+/g, " ").trim() ?? null,
    }));
    const chases = (await desk.state()).chases.map((chase) => ({ phase: chase.phase, outcome: chase.outcome ?? null, filled: chase.savings?.filled_sz, saved: chase.savings?.saved_usd }));
    throw new Error(`${error.message}; the page: ${JSON.stringify(page)}; the sandbox: ${JSON.stringify(chases)}`);
  }
}

const card = () =>
  desk.page.evaluate(() => {
    const el = document.querySelector("[data-chase-card]");
    if (!el) return null;
    const row = el.querySelector("[data-savings-row]");
    const said = row.firstElementChild;
    const buttons = row.querySelector("[data-savings-buttons]");
    const visible = (node) => {
      const copy = node.cloneNode(true);
      copy.querySelectorAll("[data-saved-probe]").forEach((probe) => probe.remove());
      return copy.textContent.replace(/\s+/g, " ").trim();
    };
    // the unseen copy of the long words, by which the card measures its room, is not part of the line
    const probes = [...said.querySelectorAll("[data-saved-probe]")];
    const cut = () => {
      for (const probe of probes) probe.style.display = "none";
      const over = said.scrollWidth > said.clientWidth + 1;
      for (const probe of probes) probe.style.display = "";
      return over;
    };
    return {
      line: visible(said),
      title: said.title,
      phase: said.dataset.chasePhase ?? null,
      form: said.querySelector("[data-saved-words]")?.dataset.savedWords ?? null,
      ink: said.querySelector("[data-saved-words] span")?.className ?? "",
      // the words and the buttons on one line, nothing cut
      oneLine: Math.abs(said.getBoundingClientRect().top - buttons.getBoundingClientRect().top) < said.getBoundingClientRect().height,
      whole: (said.getBoundingClientRect().right <= buttons.getBoundingClientRect().left + 0.5 || said.getBoundingClientRect().bottom <= buttons.getBoundingClientRect().top + 0.5) && !cut(),
      all: visible(el),
    };
  });

test("a working Smart Maker says its phase in one plain word before the price, with why in the tooltip; never the engine's name", { skip, timeout: 120_000 }, async () => {
  await desk.open({ width: 1600, height: 900, desk: "modes", labs: false, coin: "BTC" });
  // twenty ticks behind the best price: it rests and does not fill
  await desk.post("/api/chase/start", { coin: "BTC", is_buy: true, usd: 500, offset_ticks: 20 });
  await desk.run(4);
  await desk.page.waitFor(() => document.querySelector("[data-chase-card] [data-chase-phase]") !== null, { what: "the task's card under the ticket" });
  const PHASES = { resting: "resting", retreat: "waiting", parked: "waiting", requoting: "moving", canceling: "canceling", checking: "checking", taking: "taking", settling: "finishing", paused: "paused" };
  for (const [phase, word] of Object.entries(PHASES)) {
    await mangle({ phase });
    await desk.run(STATE_TICKS);
    await seen(desk.page.waitFor((p) => document.querySelector("[data-chase-card] [data-chase-phase]")?.dataset.chasePhase === p, { args: [phase], what: `the phase ${phase} on the card` }));
    const at = await card();
    assert.match(at.line, new RegExp(`^${word} at [\\d,]+(\\.\\d+)?$`), `${phase}: "${at.line}"`);
    assert.ok(at.title.length > 10, `${phase}: the tooltip says why`);
    assert.doesNotMatch(at.all, /retreat|requot|settling|parked|\btaker\b/i, `${phase}: the card says "${at.all}"`);
    assert.equal(at.oneLine, true, `${phase}: the words and the buttons are on one line`);
  }
  await mangle({ phase: "retreat" });
  await desk.run(STATE_TICKS);
  await desk.page.waitFor(() => document.querySelector("[data-chase-card] [data-chase-phase]")?.dataset.chasePhase === "retreat", { what: "the phase the film showed" });
  assert.match((await card()).title, /^The order stepped back from the best price: the flow turned against this side of the book \(Anti-Snipe Shield\)\. It moves up again when the flow calms\.$/);
  await desk.probe("a Smart Maker that stepped back: waiting at its price", "[data-chase-card]");
  assert.deepEqual(desk.page.errors, []);
});

for (const [width, height, sizes] of [
  [1600, 900, [12, 15]],
  [1280, 720, [12, 15]],
  [1920, 1080, [12, 15]],
]) {
  for (const px of sizes) {
    test(`${width}x${height}, text ${px}: a finished Smart Maker says what it saved against a market order, or what it cost more, whole on its line`, { skip, timeout: 180_000 }, async () => {
      const where = `${width}x${height} text ${px}`;
      await desk.open({ width, height, desk: "modes", labs: false, coin: "BTC" });
      await textSize(px);
      await desk.post("/api/chase/start", { coin: "BTC", is_buy: true, usd: 1000 });
      for (let i = 0; i < 60 && !(await desk.state()).chases.every((chase) => chase.outcome); i += 1) await desk.run(8);
      assert.ok((await desk.state()).chases.every((chase) => chase.outcome === "done"), "the Smart Maker filled");
      const said = [];
      for (const [saved, long, short] of [
        [0.22, "saved $0.22 against a market order", "saved $0.22 vs market"],
        [-0.25, "cost $0.25 more than a market order", "cost $0.25 vs market"],
        [1234.5, "saved $1,234.50 against a market order", "saved $1,234.50 vs market"],
      ]) {
        await mangle({ saved });
        await desk.run(STATE_TICKS);
        await textSize(px);
        await seen(desk.page.waitFor((s) => (document.querySelector("[data-chase-card] [data-saved-words]")?.textContent ?? "").includes(s), { args: [long.split(" ")[1]], what: `${where}: the saving ${saved} on the card` }));
        await desk.frame();
        await desk.frame();
        const at = await card();
        assert.ok(at.form === "long" || at.form === "short", `${where}: ${at.line}`);
        assert.equal(at.line, at.form === "long" ? long : short, where);
        assert.match(at.ink, saved < 0 ? /text-ask/ : /text-bid/, `${where}: the money is red when it cost more, green when it saved`);
        // (thousands of dollars in the narrowest card at the largest text: the buttons go under the words, and the words stay whole)
        if (saved < 1000) assert.equal(at.oneLine, true, `${where}: "${at.line}" and the buttons are on one line`);
        assert.equal(at.whole, true, `${where}: "${at.line}" is whole`);
        assert.doesNotMatch(at.all, /\btaker\b|against a taker/i, `${where}: the card says "${at.all}"`);
        said.push(`${at.form}`);
      }
      // a card too narrow for the long words takes the short ones, and the long ones again with the room back
      await desk.page.evaluate(() => {
        document.querySelector("[data-chase-card]").style.width = "200px";
      });
      await desk.page.waitFor(() => document.querySelector("[data-chase-card] [data-saved-words]")?.dataset.savedWords === "short", { what: `${where}: the short words in a narrow card` });
      assert.equal((await card()).line, "saved $1,234.50 vs market");
      await desk.page.evaluate(() => {
        document.querySelector("[data-chase-card]").style.width = "";
      });
      await desk.page.waitFor((form) => document.querySelector("[data-chase-card] [data-saved-words]")?.dataset.savedWords === form, { args: [said[2]], what: `${where}: the words it had before` });
      if (width === 1600 && px === 12) await desk.probe("a finished Smart Maker: what it saved against a market order", "[data-chase-card]");
      console.log(`# ${where}: ${said.join(", ")}`);
      assert.deepEqual(desk.page.errors, []);
    });
  }
}
