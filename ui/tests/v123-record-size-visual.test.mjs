// v1.2.3, Setup, Workspace, Market data recording, in headless Chrome on the sandbox: the size of the ring (64 MiB, 1, 2, 5, 10, 20 GiB), what
// it holds in days, the disk left on the drive, a size the disk cannot hold refused in words, and a smaller ring that says what it drops
// before it drops it (a confirm). At 1366x768 and 1920x1080. KERF_SHOTS=<folder> saves a screenshot of each.
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-record-size");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1920, 1080],
];
const GIB = 1024 ** 3;
const SHOTS = process.env.KERF_SHOTS ? path.resolve(process.env.KERF_SHOTS) : null;
const shot = async (name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await desk.dismissToasts();
  await desk.settled();
  await desk.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 3 });
  await desk.page.screenshot(path.join(SHOTS, `${name}.png`));
};
const errors = () => desk.page.errors.filter((e) => !/favicon/i.test(e));
const SETUP = "[data-overlay] .modal";
const BLOCK = '[data-setup-control="recording"]';

async function openRecording(width, height) {
  await desk.open({ width, height, labs: false });
  await desk.press("^Setup$", "header");
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-overlay] .modal")), { what: "Setup" });
  await desk.press("^Workspace", SETUP);
  await desk.page.waitFor(() => Boolean(document.querySelector('[data-setup-control="recording"] [data-recording-size]')), { what: "the recording block" });
  // the block sits at the foot of the tab: bring it into view, and let the read of the disk come in
  await desk.page.evaluate(() => document.querySelector('[data-setup-control="recording"]').scrollIntoView({ block: "center" }));
  await desk.page.waitFor(() => Boolean(document.querySelector("[data-recording-disk]")?.textContent.includes("Free on this drive")), { what: "the free disk space" });
  await desk.settled();
}
const pretend = (spec) => desk.page.evaluate((s) => window.__KERF_SANDBOX__.desk().recording.pretend(s), spec);
/** what the block says */
const block = () =>
  desk.page.evaluate((selector) => {
    const root = document.querySelector(selector);
    const options = [...root.querySelectorAll("[data-recording-size] button")].map((b) => ({ label: b.textContent.trim(), on: b.getAttribute("aria-pressed") === "true", disabled: b.getAttribute("aria-disabled") === "true", title: b.title }));
    return {
      used: root.querySelector("[data-recording-used]")?.textContent.trim() ?? "",
      hint: root.querySelector("[data-recording-hint]")?.textContent.trim() ?? "",
      refused: root.querySelector("[data-recording-refused]")?.textContent.trim() ?? null,
      disk: root.querySelector("[data-recording-disk]")?.textContent.replace(/\s+/g, " ").trim() ?? "",
      ring: Number(root.dataset.recordingRing),
      options,
      state: root.querySelector("[data-recording-status] [data-state]")?.textContent.trim() ?? "",
    };
  }, BLOCK);
const choose = (label) =>
  desk.page.click((l) => [...document.querySelectorAll('[data-setup-control="recording"] [data-recording-size] button')].find((b) => b.textContent.trim() === l), label);
const sizeRequests = async () => (await desk.requests("/api/record/size")).map((r) => r.body);
const waitRing = (bytes, what) => desk.page.waitFor((n) => Number(document.querySelector('[data-setup-control="recording"]')?.dataset.recordingRing) === n, { args: [bytes], what, timeout: 10_000 });
const confirmText = () => desk.page.evaluate(() => document.querySelector("[data-recording-confirm]")?.textContent.replace(/\s+/g, " ").trim() ?? null);
const dialogButton = (pattern) => desk.page.click((p) => [...document.querySelectorAll(".modal button")].find((b) => new RegExp(p, "i").test(b.textContent.trim())), pattern);

for (const [width, height] of SIZES) {
  const at = `${width}x${height}`;

  test(`${at}: the block says what is recorded, offers the six sizes with the 64 MiB ring chosen, and says what the size holds in days`, { skip }, async () => {
    await openRecording(width, height);
    const found = await block();
    assert.deepEqual(found.options.map((o) => o.label), ["64 MiB", "1 GiB", "2 GiB", "5 GiB", "10 GiB", "20 GiB"]);
    assert.deepEqual(found.options.filter((o) => o.on).map((o) => o.label), ["64 MiB"], "the ring of every desk to now");
    assert.equal(found.options.every((o) => !o.disabled), true, "a drive with room refuses nothing");
    assert.equal(found.state, "On");
    assert.match(found.used, /^\d+ MiB of 64 MiB used$/);
    assert.equal(found.ring, 64 * 1024 * 1024);
    assert.match(found.hint, /^64 MiB holds about 15 hours of one busy market such as BTC \(about 101 MiB a day\), or 3 hours of five\./);
    assert.match(found.disk, /Free on this drive: 120 GiB · KERF keeps 2 GiB free/);
    assert.equal(found.refused, null);
    // each size says what it holds, on hover
    assert.match(found.options[2].title, /^2 GiB holds about 20 days of one busy market/);
    await desk.probe(`${at} · the recording block`, SETUP);
    await shot(`record-size-${at}`);
    assert.deepEqual(errors(), []);
  });

  test(`${at}: a bigger size is taken at once, with no question, and is what the desk says from then on`, { skip }, async () => {
    await openRecording(width, height);
    await desk.clearRequests();
    await choose("2 GiB");
    await waitRing(2 * GIB, "the ring to be 2 GiB");
    const found = await block();
    assert.deepEqual(found.options.filter((o) => o.on).map((o) => o.label), ["2 GiB"]);
    assert.match(found.used, /of 2 GiB used$/);
    assert.match(found.hint, /^2 GiB holds about 20 days of one busy market/);
    assert.deepEqual(await sizeRequests(), [{ bytes: 2 * GIB, check: true }, { bytes: 2 * GIB }], "asked what it takes, then taken");
    assert.equal(await confirmText(), null, "nothing was to be dropped: no question");
    // the state frames carry it: the same number in the sandbox's own recorder
    assert.equal(await desk.page.evaluate(() => window.__KERF_SANDBOX__.desk().state().recording.ring_bytes), 2 * GIB);
    await shot(`record-size-2gb-${at}`);
    assert.deepEqual(errors(), []);
  });

  test(`${at}: a smaller ring says what it drops before it drops it; Cancel keeps everything, the confirm deletes the oldest`, { skip }, async () => {
    await openRecording(width, height);
    // a desk that has run for ten days on a 2 GiB ring that is 1.5 GiB full
    await choose("2 GiB");
    await waitRing(2 * GIB, "the ring to be 2 GiB");
    await pretend({ usedBytes: 1.5 * GIB, sinceMs: Date.now() - 10 * 86_400_000 });
    await desk.run(4);
    await desk.clearRequests();
    await choose("1 GiB");
    await desk.page.waitFor(() => document.querySelector("[data-recording-confirm]") !== null, { what: "the question", timeout: 10_000 });
    const asked = await confirmText();
    assert.match(asked, /^The oldest 512 MiB of the recording go: the history from \d{4}-\d\d-\d\d \d\d:\d\d to \d{4}-\d\d-\d\d \d\d:\d\d \(about 3\.\d days\)\. The newest 1 GiB stay\. This cannot be undone\.$/, asked);
    assert.equal(await desk.page.evaluate(() => [...document.querySelectorAll(".modal-title")].at(-1)?.textContent.trim()), "Lower the recording to 1 GiB?", "the question is the front dialog");
    assert.deepEqual(await sizeRequests(), [{ bytes: GIB, check: true }], "only the check was sent: nothing has been deleted");
    // the dialog in front of Setup: probed on its own (Setup's own controls lie behind it)
    await desk.page.evaluate(() => [...document.querySelectorAll(".modal")].at(-1)?.setAttribute("data-front-dialog", ""));
    await desk.probe(`${at} · the question`, "[data-front-dialog]");
    await shot(`record-size-confirm-${at}`);
    // Cancel: nothing changed
    await dialogButton("^Cancel$");
    await desk.page.waitFor(() => document.querySelector("[data-recording-confirm]") === null, { what: "the question to close" });
    assert.equal((await block()).ring, 2 * GIB);
    assert.deepEqual(await sizeRequests(), [{ bytes: GIB, check: true }], "no change was sent");
    // again, and confirm
    await choose("1 GiB");
    await desk.page.waitFor(() => document.querySelector("[data-recording-confirm]") !== null, { what: "the question again" });
    await dialogButton("^Delete the oldest and keep 1 GiB$");
    await waitRing(GIB, "the ring to be 1 GiB");
    const after = await block();
    assert.deepEqual(after.options.filter((o) => o.on).map((o) => o.label), ["1 GiB"]);
    assert.match(after.used, /^(\d+ MiB|1 GiB) of 1 GiB used$/, "what was over the new size is gone");
    assert.deepEqual((await sizeRequests()).at(-1), { bytes: GIB });
    assert.deepEqual(errors(), []);
  });

  test(`${at}: a size the disk cannot hold is refused in words, and cannot be chosen`, { skip }, async () => {
    await openRecording(width, height);
    await pretend({ freeBytes: 8 * GIB });
    // the page reads the disk again every few seconds
    await desk.page.waitFor(() => [...document.querySelectorAll('[data-setup-control="recording"] [data-recording-size] button')].some((b) => b.getAttribute("aria-disabled") === "true"), { what: "the sizes the disk cannot hold to be refused", timeout: 15_000 });
    const found = await block();
    assert.deepEqual(found.options.map((o) => [o.label, o.disabled]), [["64 MiB", false], ["1 GiB", false], ["2 GiB", false], ["5 GiB", false], ["10 GiB", true], ["20 GiB", true]]);
    assert.equal(found.refused, "10 GiB needs up to 10 GiB more disk space and this drive has 8 GiB free; KERF keeps 2 GiB free. Larger sizes need more still.");
    assert.equal(found.options[4].title, "10 GiB needs up to 10 GiB more disk space and this drive has 8 GiB free; KERF keeps 2 GiB free.");
    assert.match(found.disk, /Free on this drive: 8 GiB/);
    await desk.clearRequests();
    await choose("10 GiB");
    await desk.frame();
    assert.deepEqual(await sizeRequests(), [], "a refused size is not even asked for");
    assert.equal((await block()).ring, 64 * 1024 * 1024);
    await shot(`record-size-refused-${at}`);
    assert.deepEqual(errors(), []);
  });
}
