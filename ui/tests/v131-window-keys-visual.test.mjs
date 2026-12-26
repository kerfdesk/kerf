// The keys of a window over a window belong to the top one (v1.3.1): Esc in "How KERF earns", opened from Connect a bot, closed Connect a bot under it.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (!skip) desk = await startDesk("window-keys");
});
after(async () => {
  await desk?.stop();
});
const escape = async () => {
  await desk.key("Escape", { windowsVirtualKeyCode: 27 });
  await sleep(120);
};
const windows = () => desk.page.evaluate(() => [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].map((el) => (el.matches("[data-how-kerf-earns]") || el.closest("[data-how-kerf-earns]") ? "earns" : (el.getAttribute("aria-label") ?? "?"))));

test("How KERF earns over Connect a bot: Tab stays in the top window, Esc closes it alone, the next Esc closes the one under it", { skip }, async () => {
  await desk.open({ width: 1440, height: 900, desk: "modes", labs: false, query: "&bots=1" });
  await desk.palette("connect a bot");
  await desk.key("Enter", { windowsVirtualKeyCode: 13 });
  await desk.page.waitFor(() => document.querySelector("[data-connect-earns]") !== null, { what: "Connect a bot" });
  const under = await windows();
  assert.equal(under.length, 1);
  await desk.page.click(() => document.querySelector("[data-connect-earns]"));
  await desk.page.waitFor(() => document.querySelector("[data-how-kerf-earns]") !== null, { what: "How KERF earns" });
  for (let i = 0; i < 6; i += 1) {
    await desk.key("Tab", { windowsVirtualKeyCode: 9 });
    const at = await desk.page.evaluate(() => {
      const el = document.activeElement;
      return el.closest("[data-how-kerf-earns]") ? "top" : el.closest("[data-kill-switches]") ? "kill" : "under";
    });
    assert.notEqual(at, "under", `Tab ${i + 1}`);
  }
  await escape();
  assert.deepEqual(await windows(), under, "Esc closed the top window and nothing else");
  await escape();
  assert.deepEqual(await windows(), []);
  assert.deepEqual(desk.page.errors, []);
});
