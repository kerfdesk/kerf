// v1.2.3, the recorder chip of the bar: a ring that is full is how a recording of a fixed size works (the oldest segment goes as new ones are
// written), so it is no warning. "REC AT CAP" in amber was on every healthy desk after a day or two. Now a full ring is a neutral chip that says how
// much history the ring keeps ("REC 3.2 d"); amber and red stay for dropped records, an error and a recorder that stopped (the disk is short, the folder
// cannot be written). The words are src/recording.ts (`keptWords`, `fullRingChip`); the bar is read in a real browser on the simulated core.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fullRingChip, keptWords, recordingChip } from "../src/recording.ts";
import { skip, startDesk } from "./desk-page.mjs";

const MIB = 1024 * 1024;
const HOUR = 3_600_000;
const rec = (extra = {}) => ({ on: true, dir: "C:\\Users\\me\\.kerf\\recording\\mainnet", written: 48_211, dropped: 0, bytes: 12.3 * MIB, ring_bytes: 64 * MIB, segments: 4, first_ms: Date.now() - 3 * HOUR, error: null, ...extra });

test("keptWords: minutes under an hour, hours under a day, days with one decimal under ten", () => {
  assert.equal(keptWords(20_000), "1 min");
  assert.equal(keptWords(45 * 60_000), "45 min");
  assert.equal(keptWords(3 * HOUR), "3 h");
  assert.equal(keptWords(23.6 * HOUR), "24 h");
  assert.equal(keptWords(36 * HOUR), "1.5 d");
  assert.equal(keptWords(3.2 * 24 * HOUR), "3.2 d");
  assert.equal(keptWords(12 * 24 * HOUR), "12 d");
  assert.equal(keptWords(-5), "1 min");
});

test("fullRingChip: neutral, says the history the ring keeps and why it is full; keeps the usual lines below", () => {
  const now = Date.now();
  const full = rec({ bytes: 63.5 * MIB, first_ms: now - 2.5 * 24 * HOUR });
  const chip = fullRingChip(full, recordingChip(full), now);
  assert.equal(chip.label, "REC 2.5 d");
  assert.equal(chip.short, "REC");
  assert.equal(chip.tone, "ok");
  assert.match(chip.title, /^The recording is full, as designed: the oldest segment goes as new ones are written\. It keeps the last 2\.5 d of the followed markets, since \d{4}-\d{2}-\d{2} \d{2}:\d{2}\.\n/);
  assert.match(chip.title, /records written/);
  assert.doesNotMatch(chip.title + chip.label, /cap/i, "no word of a limit that is hit");
  // nothing written yet: the words do not invent a span
  const none = rec({ bytes: 63.5 * MIB, first_ms: null });
  assert.equal(fullRingChip(none, recordingChip(none), now).label, "REC full");
});

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v123-rec-chip");
});

after(async () => {
  await desk?.stop();
});

const inject = async (recording) => {
  await desk.page.evaluate((r) => {
    const box = window.__KERF_SANDBOX__;
    box.mangle = (message) => (message.t === "state" ? { ...message, recording: r } : message);
  }, recording);
  await desk.run(4);
  await desk.settled();
};
const chip = () =>
  desk.page.evaluate(() => {
    const el = document.querySelector("header [data-recording]");
    const dot = document.querySelector("header [data-health-dot]");
    return el
      ? { text: el.querySelector(".fit-long-1").textContent.replace(/\s+/g, " ").trim(), tone: el.dataset.tone, full: el.hasAttribute("data-recording-full"), title: el.title, amber: el.className.includes("text-amber"), red: el.className.includes("text-ask"), dotCounts: dot ? Number(dot.dataset.healthCount) : 0 }
      : { none: true, dotCounts: dot ? Number(dot.dataset.healthCount) : 0 };
  });

for (const size of [
  [1366, 768],
  [1920, 1080],
]) {
  test(`${size.join("x")}: a full ring is a neutral chip with the history it keeps; amber and red only for dropped records and errors`, { skip }, async () => {
    await desk.open({ width: size[0], height: size[1], labs: false });
    await desk.asRealDesk();
    await desk.dismissToasts();
    // the ring is fine: no chip
    await inject(rec());
    assert.equal((await chip()).none, true, "a recorder that works and has room is no chip");
    // 94 %: still room, no chip
    await inject(rec({ bytes: 60.2 * MIB }));
    assert.equal((await chip()).none, true);
    // full: neutral, the span of history, and no count on the Desk Health button
    await inject(rec({ bytes: 63.5 * MIB, first_ms: Date.now() - 3.2 * 24 * HOUR }));
    let c = await chip();
    assert.equal(c.text, "REC 3.2 d");
    assert.equal(c.tone, "ok");
    assert.equal(c.full, true);
    assert.equal(c.amber, false, "a full ring is not amber");
    assert.equal(c.red, false);
    assert.equal(c.dotCounts, 0, "a full ring does not ask for the person's eye");
    assert.match(c.title, /^The recording is full, as designed/);
    // full and dropping records: the gaps are real, so it is amber with the usual words
    await inject(rec({ bytes: 63.5 * MIB, dropped: 9 }));
    c = await chip();
    assert.deepEqual([c.text, c.tone, c.amber, c.full], ["REC 63.5/64 MiB", "warn", true, false]);
    assert.equal(c.dotCounts, 1);
    // the recorder failed (the disk is short, the folder cannot be written): red; stopped because of it: red
    await inject(rec({ bytes: 63.5 * MIB, error: "disk full" }));
    c = await chip();
    assert.deepEqual([c.tone, c.red, c.full], ["error", true, false]);
    await inject(rec({ on: false, error: "the market data recording is off: access denied" }));
    c = await chip();
    assert.deepEqual([c.text, c.tone], ["REC off", "error"]);
    assert.deepEqual(desk.page.errors.filter((e) => !/favicon/i.test(e)), []);
  });
}
