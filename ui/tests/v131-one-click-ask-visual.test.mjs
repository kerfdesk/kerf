// 1-click trading asks before it is unlocked for the first time, with the size a click sends (v1.3.1, a newcomer's walk: it was on after one press, with
// $100 of its own beside a form that said $1,000). Once in Paper, once in Live, and again when the size has been changed; the switch at the book, the one
// in Setup and the key ask alike.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-one-click-ask");
});
after(async () => {
  await desk?.stop();
});

const chip = () => desk.page.click(() => document.querySelector("[data-one-click-chip]"));
const armed = () => desk.page.evaluate(() => document.querySelector("[data-one-click-strip]").dataset.oneClickStrip === "armed");
const question = () => desk.page.evaluate(() => document.querySelector("[data-one-click-question]")?.innerText ?? null);
const asked = (on) => desk.page.waitFor((want) => (document.querySelector("[data-one-click-question]") !== null) === want, { args: [on], what: on ? "the question" : "no question" });
const is = (on) => desk.page.waitFor((want) => (document.querySelector("[data-one-click-strip]").dataset.oneClickStrip === "armed") === want, { args: [on], what: on ? "1-click on" : "1-click off" });
const answer = (name) => desk.page.click((n) => [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.innerText.trim() === n), name);

for (const shell of ["modes", "classic"])
  test(`${shell}: the first press asks with the size, a no leaves it locked, a yes is asked once, and another size asks again`, { skip }, async () => {
    await desk.open({ width: 1440, height: 1000, desk: shell, labs: false });
    await desk.run(4);
    await desk.clearRequests();
    await chip();
    await asked(true);
    assert.equal(await question(), "One click on a price will send $100. Turn it on?");
    assert.equal(await armed(), false);
    await answer("Cancel");
    await asked(false);
    assert.equal(await armed(), false);
    assert.equal((await desk.requests("/api/oneclick/arm")).length, 0, "nothing is sent for a no");
    await chip();
    await asked(true);
    await answer("Turn on");
    await is(true);
    await asked(false);
    // off and on again: it was agreed to
    await chip();
    await is(false);
    await chip();
    await is(true);
    assert.equal(await question(), null);
    // another size is another order
    await desk.typeInto('[aria-label="1-click size in USD"]', "250");
    await chip();
    await is(false);
    await chip();
    await asked(true);
    assert.equal(await question(), "One click on a price will send $250. Turn it on?");
    await answer("Turn on");
    await is(true);
    assert.deepEqual(desk.page.errors, []);
  });
