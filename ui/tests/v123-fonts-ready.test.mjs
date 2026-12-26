// The desk's first render waits for its shipped fonts (src/fontsReady.ts), and never longer than its ceiling: a page with no font API, a font that fails to load and
// a font that never answers all start the desk. Run against a stand-in `document.fonts`.
import assert from "node:assert/strict";
import test from "node:test";
import { FONTS_WAIT_MS, fontsReady } from "../src/fontsReady.ts";

const withFonts = async (fonts, run) => {
  globalThis.document = { fonts };
  try {
    return await run();
  } finally {
    delete globalThis.document;
  }
};
const within = async (promise, ms) => Promise.race([promise.then(() => "resolved"), new Promise((resolve) => setTimeout(() => resolve("still waiting"), ms))]);

test("no document, or no font API: nothing to wait for", async () => {
  assert.equal(await within(fontsReady(), 200), "resolved");
  await withFonts(undefined, async () => assert.equal(await within(fontsReady(), 200), "resolved"));
  await withFonts({}, async () => assert.equal(await within(fontsReady(), 200), "resolved"));
});

test("it asks for every family of the desk and resolves once all are loaded", async () => {
  const asked = [];
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  await withFonts({ load: (face) => (asked.push(face), gate) }, async () => {
    const waiting = fontsReady(5000);
    assert.equal(await within(waiting, 60), "still waiting", "not before the files are in");
    release([]);
    assert.equal(await within(waiting, 500), "resolved");
  });
  assert.deepEqual(asked.map((face) => /"([^"]+)"/.exec(face)?.[1]).sort(), ["Geologica", "Inter", "JetBrains Mono"]);
});

test("a font that fails to load starts the desk anyway, and so does one that never answers (after the ceiling)", async () => {
  await withFonts({ load: () => Promise.reject(new Error("no such file")) }, async () => assert.equal(await within(fontsReady(), 500), "resolved"));
  await withFonts({ load: () => new Promise(() => {}) }, async () => {
    const started = Date.now();
    assert.equal(await within(fontsReady(80), 1000), "resolved");
    assert.ok(Date.now() - started >= 70, "it waited for the ceiling, not less");
  });
  assert.equal(FONTS_WAIT_MS, 1500);
});
