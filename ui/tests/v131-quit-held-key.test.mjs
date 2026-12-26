// v1.3.1, a suspicion of the screen audit (look-131, part L): "QUIT: Enter with its auto-repeat is taken by the confirm button".
//
// QUIT ENGINE asks before it stops every engine: a dialog with the focus on its confirm button, where Enter confirms. The dialog listened for every
// keydown of Enter, the repeats of a held key among them. So an Enter held a little too long on the way INTO the dialog (on the palette's row
// "Quit engine", or on the button of Setup) answered the question the dialog had only just asked: the engines were stopped with no confirmation.
// A key held down is one press. The dialog takes Enter only as a press of its own: not a repeat, and not while the key that opened it is still down.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, sleep, startDesk } from "./desk-page.mjs";
import { holdKey } from "./press-sweep.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v131-quit-held");
});

after(async () => {
  await desk?.stop();
});

const DIALOG = "[data-quit-dialog]";
const quits = async () => (await desk.requests("/api/quit")).length;
const dialog = () =>
  desk.page.evaluate((d) => {
    const box = document.querySelector(d);
    const button = box?.querySelector("[data-quit-confirm]");
    return box ? { label: button?.textContent.trim() ?? null, disabled: button?.disabled ?? null, focused: document.activeElement === button } : null;
  }, DIALOG);
const stopped = () => desk.exists("[data-stopped-screen]");

/** The palette open on its row "Quit engine", the focus in its field. */
async function paletteOnQuit() {
  await desk.palette("quit engine");
  await desk.page.waitFor(() => document.querySelector('[data-overlay] [data-command]')?.dataset.command === "quit", { what: "Quit engine as the first row" });
  await desk.frame();
}

for (const [width, height, shell] of [
  [1440, 900, "modes"],
  [1280, 720, "classic"],
]) {
  const at = `${width}x${height}, the ${shell === "modes" ? "new" : "classic"} desk`;

  test(`${at}: Enter held on the palette's "Quit engine" opens the question and does not answer it; a press of its own does, once`, { skip, timeout: 120_000 }, async () => {
    await desk.open({ width, height, desk: shell, labs: false });
    await desk.clearRequests();
    await paletteOnQuit();
    // 1.2 s: the first keydown runs the row, the repeats of the same held key arrive at the dialog it opened
    await holdKey(desk.page, "enter", 1200);
    await sleep(300);
    assert.equal(await quits(), 0, "a held Enter stopped the engines with no confirmation");
    assert.equal(await stopped(), false, "the desk is not stopped");
    assert.deepEqual(await dialog(), { label: "Quit engine", disabled: false, focused: true }, "the question stands, its button with the focus");
    // the person lets go and presses Enter: that is the answer
    await desk.key("Enter");
    await desk.page.waitFor(() => document.querySelector("[data-stopped-screen]") !== null, { what: "the stopped screen", timeout: 8000 });
    assert.equal(await quits(), 1, "exactly one request");
    assert.deepEqual(desk.page.errors, [], "no console error");
  });

  test(`${at}: Enter held inside the question is one answer, not one for every repeat; Esc held closes it and nothing is sent`, { skip, timeout: 120_000 }, async () => {
    await desk.open({ width, height, desk: shell, labs: false });
    await paletteOnQuit();
    await desk.key("Enter");
    await desk.page.waitFor((d) => document.querySelector(d) !== null, { args: [DIALOG], what: "the question" });
    await desk.clearRequests();
    // Esc, held: the question closes, the repeats do nothing
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    for (let i = 0; i < 6; i += 1) await desk.page.cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, autoRepeat: true });
    await desk.page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await desk.page.waitFor((d) => document.querySelector(d) === null, { args: [DIALOG], what: "the question closed" });
    assert.equal(await quits(), 0);
    // again, and Enter held on the question itself: one request
    await paletteOnQuit();
    await desk.key("Enter");
    await desk.page.waitFor((d) => document.querySelector(d) !== null, { args: [DIALOG], what: "the question again" });
    await desk.frame();
    await holdKey(desk.page, "enter", 900);
    await desk.page.waitFor(() => document.querySelector("[data-stopped-screen]") !== null, { what: "the stopped screen", timeout: 8000 });
    assert.equal(await quits(), 1, "exactly one request for a held Enter");
    assert.deepEqual(desk.page.errors, [], "no console error");
  });
}
