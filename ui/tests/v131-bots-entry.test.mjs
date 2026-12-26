// An entry among the bots' routes leaves as every entry of the page does (part O.1): under a key, so that the same entry sent again after a
// lost answer is done once, and with what its window shows, so that the core starts nothing for a window that still says PAPER on a desk
// that is LIVE. src/botsEntry.ts on its own, and the bots' door (src/botsDeskApi.ts) held to it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { entryLeaves } from "../src/botsEntry.ts";
import { ENTRY_ROUTES } from "../src/pressGuard.ts";
import { REQUEST_KEY_HEADER, WINDOW_SHOWS_HEADER } from "../src/requestKey.ts";

const SAMPLE = "/api/bots/sample";
const paper = { exec_mode: "paper", network: "mainnet", account: null };

test("an entry of the bots leaves with a key and with what its window shows", () => {
  let n = 0;
  const make = () => `key-${(n += 1)}`;
  const first = entryLeaves(SAMPLE, {}, paper, 1_000, make);
  assert.deepEqual(first.headers, { [REQUEST_KEY_HEADER]: "key-1", [WINDOW_SHOWS_HEADER]: "paper mainnet -" });
  // the core answered it: the next press is another entry
  first.key.answered();
  const second = entryLeaves(SAMPLE, {}, paper, 2_000, make);
  assert.equal(second.headers[REQUEST_KEY_HEADER], "key-2");
  // no answer came: the same entry sent again goes under the same key, so the core starts one sample and not two
  second.key.lost();
  const again = entryLeaves(SAMPLE, {}, paper, 3_000, make);
  assert.equal(again.headers[REQUEST_KEY_HEADER], "key-2");
  again.key.answered();
  assert.equal(entryLeaves(SAMPLE, {}, paper, 4_000, make).headers[REQUEST_KEY_HEADER], "key-3");
});

test("the window says what it shows as the entry leaves it, and nothing before it has heard the desk", () => {
  const live = { exec_mode: "live", network: "mainnet", account: "0x00000000000000000000000000000000000000aa" };
  assert.equal(entryLeaves(SAMPLE, {}, live, 1, () => "a").headers[WINDOW_SHOWS_HEADER], "live mainnet 0x00000000000000000000000000000000000000aa");
  const unheard = entryLeaves(SAMPLE, { n: 1 }, null, 1, () => "b").headers;
  assert.deepEqual(Object.keys(unheard), [REQUEST_KEY_HEADER]);
});

test("the bots' door sends every entry of its routes that way, after the press guard let it out", () => {
  assert.ok(ENTRY_ROUTES.includes(SAMPLE), "the sample is an entry: its bot sends orders at once");
  const door = readFileSync(new URL("../src/botsDeskApi.ts", import.meta.url), "utf8");
  const send = door.slice(door.indexOf("async function send<"), door.indexOf("export const botsApi"));
  assert.match(send, /const leaves = entry \? entryLeaves\(path, body, getSnapshot\(\)\.hello\) : undefined;/);
  assert.match(send, /const headers: Record<string, string> = \{ \.\.\.leaves\?\.headers \};/);
  assert.ok(send.indexOf("admitEntry(") < send.indexOf("entryLeaves("), "an entry that was not sent takes no key");
  assert.ok(send.indexOf("entryLeaves(") < send.indexOf("rawRequest(path, init)"), "the headers are there when it is sent");
  // what became of it is told to the key: lost when no answer came, answered when the core said anything
  assert.match(send, /rawRequest\(path, init\)\.catch\(\(error: unknown\) => \{[^}]*leaves\?\.key\.lost\(\);[^}]*throw error;/s);
  assert.ok(send.indexOf("leaves?.key.answered();") > send.indexOf("rawRequest(path, init)"));
  // the core holds the sample to both headers (crates/kerf/src/request_key.rs)
  const core = readFileSync(new URL("../../crates/kerf/src/request_key.rs", import.meta.url), "utf8");
  const list = core.slice(core.indexOf("pub const ENTRY_ROUTES"), core.indexOf("];", core.indexOf("pub const ENTRY_ROUTES")));
  assert.ok(list.includes(`"${SAMPLE}"`));
});
