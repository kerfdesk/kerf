// v1.3.1 (look-131, M-8): one way to the clipboard for every Copy of the page (src/copyOut.ts). A window that keeps the clipboard
// closed: no error left uncaught, and the text waits in the desk's dialog to be copied by hand. Here the function alone, with the
// browser's parts given by the test; the dialog in a real browser is v131-copy-by-hand-visual.test.mjs. The last test reads the
// sources: no file of the page but copyOut.ts writes to the clipboard.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { byHand, byHandKeys, byHandWords, copyOut, copyOutLater } from "../src/copyOut.ts";
import { withoutComments } from "./v131-words-core.test.mjs";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

/** A page for the function: `clipboard` and `exec` say what its two ways answer. */
function page({ clipboard, exec, policy }) {
  const wrote = [];
  const selected = [];
  const browser = clipboard === undefined ? {} : { clipboard: { writeText: async (text) => (clipboard ? void wrote.push(text) : Promise.reject(new Error("NotAllowedError: Write permission denied."))) } };
  Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: browser });
  globalThis.document = {
    activeElement: null,
    permissionsPolicy: policy === undefined ? undefined : { allowsFeature: () => policy },
    body: { appendChild: () => {} },
    createElement: () => ({ style: {}, setAttribute: () => {}, select() { selected.push(this.value); }, remove: () => {} }),
    execCommand: (name) => (assert.equal(name, "copy"), exec === "throws" ? (() => { throw new Error("no"); })() : exec === true),
  };
  return { wrote, selected };
}

afterEach(() => {
  byHand.set(null);
  delete globalThis.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: undefined });
});

test("the clipboard takes the text: true, and no dialog", async () => {
  const at = page({ clipboard: true, exec: false });
  assert.equal(await copyOut("0xabc", "the address"), true);
  assert.deepEqual(at.wrote, ["0xabc"]);
  assert.equal(byHand.get(), null);
});

test("the clipboard refuses and the selection copy works: true, and no dialog", async () => {
  const at = page({ clipboard: false, exec: true });
  assert.equal(await copyOut("line", "the line"), true);
  assert.deepEqual(at.selected, ["line"]);
  assert.equal(byHand.get(), null);
});

test("a page whose policy switches the clipboard off does not call it: the selection copy goes first", async () => {
  const at = page({ clipboard: true, exec: true, policy: false });
  assert.equal(await copyOut("line", "the line"), true);
  assert.deepEqual(at.wrote, [], "the call the browser would log as an error is not made");
  assert.deepEqual(at.selected, ["line"]);
});

test("neither way works: false, nothing is thrown, and the text waits to be copied by hand with what it is", async () => {
  for (const exec of [false, "throws"]) {
    for (const clipboard of [false, undefined]) {
      page({ clipboard, exec });
      byHand.set(null);
      assert.equal(await copyOut("0xabc", "the address"), false);
      const ask = byHand.get();
      assert.deepEqual({ text: ask.text, what: ask.what, secret: ask.secret }, { text: "0xabc", what: "the address", secret: false });
    }
  }
});

test("a token is marked: the dialog draws it as dots; a second ask is a new one", async () => {
  page({ clipboard: false, exec: false });
  let heard = 0;
  const stop = byHand.subscribe(() => (heard += 1));
  await copyOut("http://127.0.0.1:8787/hl/secret", "the bot's address", { secret: true });
  const first = byHand.get();
  assert.equal(first.secret, true);
  await copyOut("http://127.0.0.1:8787/hl/secret", "the bot's address", { secret: true });
  assert.notEqual(byHand.get().id, first.id);
  assert.equal(heard, 2);
  stop();
});

test("a quiet copy (one the person did not ask for by a press of Copy) opens no dialog", async () => {
  page({ clipboard: false, exec: false });
  assert.equal(await copyOut("59,890", "the price", { quiet: true }), false);
  assert.equal(byHand.get(), null);
});

test("a text still to come: copied when it is there; what the text itself fails with is the caller's, a closed clipboard is false", async () => {
  const at = page({ clipboard: true, exec: false });
  assert.equal(await copyOutLater(Promise.resolve("made"), "the text"), true);
  assert.deepEqual(at.wrote, ["made"]);
  await assert.rejects(copyOutLater(Promise.reject(new Error("the desk did not answer")), "the text"), /the desk did not answer/);
  page({ clipboard: false, exec: false });
  assert.equal(await copyOutLater(Promise.resolve("made"), "the text", { quiet: true }), false);
  assert.equal(byHand.get(), null);
});

test("the dialog's words: what was not copied and why, then the keys", () => {
  assert.equal(byHandWords("the address"), "The address was not copied: this window does not let KERF write to the clipboard.");
  assert.equal(byHandWords(""), "The text was not copied: this window does not let KERF write to the clipboard.");
  assert.equal(byHandKeys(false), "The text is selected below. Press Ctrl+C, or right-click it and choose Copy.");
  assert.match(byHandKeys(true), /Press ⌘C,/);
});

const files = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });

test("every Copy of the page goes through copyOut: no other file writes to the clipboard", () => {
  // a write: the asynchronous clipboard's two methods, and the selection copy. Reading what a paste or a copy event carries is not one.
  const WRITE = /clipboard\s*\??\.\s*(writeText|write)\b|execCommand\(\s*["']copy["']/;
  const found = [];
  for (const file of files(SRC)) {
    const name = path.relative(SRC, file).replace(/\\/g, "/");
    if (name === "copyOut.ts") continue;
    withoutComments(readFileSync(file, "utf8"))
      .split("\n")
      .forEach((line, index) => {
        if (WRITE.test(line)) found.push(`${name}:${index + 1}: ${line.trim().slice(0, 130)}`);
      });
  }
  // the stats card is a picture: its PNG goes by ClipboardItem, and its text, when the picture is refused, by copyOut
  const allowed = found.filter((line) => !(line.startsWith("statsCard.ts:") && /ClipboardItem/.test(line)));
  assert.deepEqual(allowed, [], `src/copyOut.ts is the one way:\n${allowed.join("\n")}`);
});
