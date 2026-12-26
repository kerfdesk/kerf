// A button that asks "sure?" is not answered by the second click of the double that asked (v1.3.1). An unsaved script was replaced by a double click on
// another one in the list, before its warning could be read, and a saved script was deleted, a token replaced, a strategy flattened by a double click on
// the button that asks. The kill switches keep theirs: their own title says "click twice".
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("v131-confirm-double");
});
after(async () => {
  await desk?.stop();
});

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const wait = (condition, what, args = []) => desk.page.waitFor(condition, { what, args });
async function click(find, count) {
  const { x, y } = await desk.page.evaluate(find);
  for (const type of ["mousePressed", "mouseReleased"]) await desk.page.cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: count });
}
/** Two clicks 150 ms apart, as a hand makes them. */
async function doubleClick(find) {
  await click(find, 1);
  await sleep(150);
  await click(find, 2);
  await sleep(200);
}
const source = () => desk.page.evaluate(() => document.querySelector("[data-script-editor] textarea").value);
const type = (value) =>
  desk.page.evaluate((text) => {
    const area = document.querySelector("[data-script-editor] textarea");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
const otherScript = () => {
  const el = document.querySelector('[data-library-item="rsi"]');
  el.scrollIntoView({ block: "center" });
  const r = el.getBoundingClientRect();
  return { x: r.x + 30, y: r.y + r.height / 2 };
};
const buttonOf = (words) => `(() => {
  const el = [...document.querySelectorAll("button")].find((b) => ${words}.test(b.innerText.trim()));
  if (!el) return { x: 0, y: 0 };
  el.scrollIntoView({ block: "center" });
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`;

const MINE = 'plot_line("mine", close)\n';

test("an unsaved script is not replaced by a double click, on the new desk and in the classic tab", { skip }, async () => {
  for (const shell of ["the new desk", "the classic desk"]) {
    if (shell === "the new desk") {
      await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, prefs: { "kerf.sandbox.prefs": JSON.stringify({ schema_version: 1, sections: { desk: { v: 1, shell: "modes", mode: "automation", automation: "script" } } }) } });
    } else {
      await desk.open({ width: 1440, height: 900 });
      await desk.bottomTab("^Scripts$");
    }
    await wait(() => document.querySelector('[data-library-item="rsi"]') !== null && document.querySelector("[data-script-editor] textarea") !== null, `${shell}: the library`);
    await type(MINE);
    await sleep(100);
    await doubleClick(otherScript);
    assert.equal(await source(), MINE, `${shell}: the script that was not saved is still there`);
    assert.equal(await desk.page.evaluate(() => document.querySelector("[data-library-warning]") !== null), true, `${shell}: the question is on the screen`);
    await sleep(500);
    await click(otherScript, 1);
    await sleep(200);
    assert.notEqual(await source(), MINE, `${shell}: a press of its own answers it`);
  }
  assert.deepEqual(desk.page.errors, []);
});

test("Delete of a saved script asks after a double click; Flatten all takes its two clicks", { skip }, async () => {
  await desk.open({ width: 1440, height: 900 });
  await desk.bottomTab("^Scripts$");
  await wait(() => document.querySelector('[data-library-item="rsi"]') !== null, "the library");
  await click(otherScript, 1);
  await sleep(200);
  await desk.press("^Save$");
  await desk.typeInto('input[aria-label="Name of the script"]', "Mine");
  await desk.press("^Save as");
  await wait(() => document.querySelector('[data-saved-item="Mine"]') !== null, "the saved script");
  await doubleClick(buttonOf("/^Delete/"));
  assert.equal((await desk.requests("/api/scripts/remove")).length, 0, "nothing is deleted by a double click");
  await sleep(500);
  await click(buttonOf("/^Delete it/"), 1);
  await wait(() => document.querySelector('[data-saved-item="Mine"]') === null, "the script to go with a press of its own");
  // the kill switch says "click twice" in its title and keeps it
  await desk.clearRequests();
  await doubleClick(() => {
    const el = [...document.querySelectorAll("header button")].find((b) => /^flatten all$/i.test(b.innerText.trim()) || /^confirm flatten/i.test(b.innerText.trim()));
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  assert.equal((await desk.requests("/api/flatten-all")).length, 1, "Flatten all: two quick clicks close");
  assert.deepEqual(desk.page.errors, []);
});
