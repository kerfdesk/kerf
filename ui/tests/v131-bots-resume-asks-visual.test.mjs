// Resume after the day loss limit (the audit's money finding of 24.12), in a real browser on the desk's simulated core: ema-cross stands
// at its limit of $100 with $103.20 lost. Resume, on the card and in the list, counted the loss from zero again at one press and said
// nothing. It asks now, with both sums; Cancel sends nothing, the button sends once. A bot a person stopped goes on at the press.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("bots-resume-asks");
});

after(async () => {
  await desk?.stop();
});

const click = (selector) => desk.page.click((s) => document.querySelector(s), selector);
const there = (selector) => desk.page.evaluate((s) => document.querySelector(s) !== null, selector);
const textOf = (selector) => desk.page.evaluate((s) => document.querySelector(s)?.innerText.replace(/\s+/g, " ").trim() ?? null, selector);
const sent = async (id) => (await desk.requests(`/api/bots/${id}/resume`)).length;
const wait = (selector, on, what) => desk.page.waitFor((s, want) => (document.querySelector(s) !== null) === want, { what, args: [selector, on] });

async function openBots() {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, query: "&bots=1" });
  await desk.key("F8", { windowsVirtualKeyCode: 119 });
  await desk.page.waitFor(() => document.querySelector("[data-bots-page]") !== null && document.querySelector("[data-bots-loading]") === null, { what: "the BOTS mode" });
  await click("[data-bot-row='1']");
  await desk.frame();
}

for (const [where, button] of [
  ["the card", "[data-bot-card='1'] [data-resume]"],
  ["the list", "[data-row-resume='1']"],
]) {
  test(`Resume in ${where} of a bot at its day loss limit asks with its sums; Cancel sends nothing, the button sends once`, { skip }, async () => {
    await openBots();
    const before = await sent(1);
    await click(button);
    await wait("[data-resume-dialog]", true, "the question");
    assert.equal(await sent(1), before, "nothing is sent before the answer");
    assert.equal(await textOf("[data-resume-words]"), "ema-cross lost $103 today. Its day loss limit stopped it. Resume counts its loss from zero again: it can lose about $100 more today before KERF stops it again.");
    assert.equal(await textOf("[data-resume-yes]"), "Resume, about $100 more today");
    await click("[data-resume-dialog] [data-modal-cancel]");
    await wait("[data-resume-dialog]", false, "the question to close");
    assert.equal(await sent(1), before, "Cancel sends nothing");
    await click(button);
    await wait("[data-resume-yes]", true, "the question again");
    await click("[data-resume-yes]");
    await wait("[data-resume-dialog]", false, "the question to close after the answer");
    assert.equal((await sent(1)) - before, 1);
    // the sandbox counts as the desk does: the loss from zero, the day's result as it was
    await wait("[data-row-resume='1']", false, "the bot to go on");
    assert.match(await textOf("[data-limit-use='Day loss']"), /\$0 of \$100$/);
    assert.match(await textOf("[data-bot-row='1']"), /−\$103/);
  });
}

test("a bot a person stopped goes on at the press, without a question", { skip }, async () => {
  await openBots();
  await click("[data-bot-row='2']");
  await click("[data-bot-card='2'] [data-stop-menu] button");
  await wait("[data-stop='cancel']", true, "the Stop menu");
  await click("[data-stop='cancel']");
  await new Promise((done) => setTimeout(done, 700));
  await click("[data-stop='cancel']");
  await wait("[data-bot-card='2'] [data-resume]", true, "Resume on its card");
  const before = await sent(2);
  await click("[data-bot-card='2'] [data-resume]");
  await wait("[data-bot-card='2'] [data-resume]", false, "the bot to go on");
  assert.equal((await sent(2)) - before, 1);
  assert.equal(await there("[data-resume-dialog]"), false);
});

test("what a limit does when it is reached: both choices stand under its field, one is on, and the press saves it", { skip }, async () => {
  await openBots();
  await click("[data-limits-open]");
  const choices = (of) => desk.page.evaluate((o) => [...document.querySelectorAll(`[data-bot-card] [data-limit-then='${o}'] [role=radio]`)].map((b) => `${b.textContent.trim()}${b.getAttribute("aria-checked") === "true" ? " on" : ""}`), of);
  assert.deepEqual(await choices("day-loss"), ["Pause", "Close on"]);
  // silence takes the orders off and does not pause the bot: it is not called Pause there
  assert.deepEqual((await choices("silence")).map((w) => w.replace(" on", "")), ["Cancel", "Close"]);
  await desk.probe("the limits form with its choices", "[data-bots-page]");
  await click("[data-bot-card] [data-limit-then='day-loss'] [role=radio]:first-child");
  assert.deepEqual(await choices("day-loss"), ["Pause on", "Close"]);
  await click("[data-limits-save]");
  await desk.page.waitFor(() => /\$100 → pause/.test(document.querySelector("[data-bot-card] [data-limits]")?.innerText ?? ""), { what: "the saved choice on the card" });
});
