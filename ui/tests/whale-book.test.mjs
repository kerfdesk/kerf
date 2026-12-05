// The built-in names of public Hyperliquid addresses and the user's own tags (src/whaleBook.ts, src/whaleBookData.ts): the
// generated list is well-formed and small, a name is found whatever the case of the address, the user's tag wins over the
// built-in name and can be removed, tags are cleaned and capped, and they live in the settings section `whale-tags`
// (kept through a reload, heard when another window changes them). Run: npm test.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { PREFS_SCHEMA, prefsStore } from "../src/prefsStore.ts";
import { MAX_TAG_CHARS, MAX_TAGS, WHALE_TAGS_SECTION, builtinInfo, builtinName, cleanLabel, normalizeAddress, parseTags, setWhaleTag, shortAddress, subscribeWhaleTags, whaleLabel, whaleName, whaleTags } from "../src/whaleBook.ts";
import { WHALE_BOOK_DATA, WHALE_BOOK_FETCHED } from "../src/whaleBookData.ts";

const KINDS = ["vault", "fund", "trader", "protocol"];
const UNKNOWN = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";

test("the generated list: every entry is a lowercase 0x address with a label and a kind, nothing twice, about 200 names, a few KB gzipped", () => {
  assert.ok(WHALE_BOOK_DATA.length >= 50 && WHALE_BOOK_DATA.length <= 200, `${WHALE_BOOK_DATA.length} entries`);
  const seen = new Set();
  for (const [address, label, kind] of WHALE_BOOK_DATA) {
    assert.match(address, /^0x[0-9a-f]{40}$/, `${label}: ${address} is a whole lowercase address`);
    assert.ok(typeof label === "string" && label.trim() !== "", `${address} has a label`);
    assert.equal(label, label.trim(), `${label}: no space around it`);
    assert.ok(label.length <= 33, `${label} is short enough for a row`);
    assert.ok(KINDS.includes(kind), `${label}: kind ${kind}`);
    assert.equal(seen.has(address), false, `${address} is listed twice`);
    seen.add(address);
  }
  const labels = WHALE_BOOK_DATA.map((entry) => entry[1].toLowerCase());
  assert.equal(new Set(labels).size > labels.length * 0.9, true, "a label is not repeated all over the list");
  assert.match(WHALE_BOOK_FETCHED, /^\d{4}-\d{2}-\d{2}$/);
  const source = readFileSync(new URL("../src/whaleBookData.ts", import.meta.url), "utf8");
  assert.match(source, /^\/\/ Built-in names for public Hyperliquid addresses\. GENERATED/, "the generated file says what it is");
  assert.match(source, /stats-data\.hyperliquid\.xyz\/Mainnet\/vaults/, "the top comment names its sources");
  assert.match(source, /stats-data\.hyperliquid\.xyz\/Mainnet\/leaderboard/);
  assert.match(source, /Fetched \d{4}-\d{2}-\d{2}T/, "and the date it was fetched");
  const gzipped = gzipSync(source).length;
  assert.ok(gzipped < 12_000, `${gzipped} bytes gzipped`);
  assert.equal(builtinInfo().count, WHALE_BOOK_DATA.length, "the lookup holds every entry");
});

test("the list holds Hyperliquid's own vault family by the data's relationship field, and no e-mail address", () => {
  const labels = new Map(WHALE_BOOK_DATA.map((entry) => [entry[0], entry[1]]));
  // the parent is shortened to HLP; its children keep the names the data gives them
  assert.equal([...labels.values()].includes("HLP"), true);
  assert.equal([...labels.values()].some((label) => /^HLP (Strategy|Liquidator)/.test(label)), true);
  for (const label of labels.values()) assert.doesNotMatch(label, /@[\w-]+\.[a-z]{2,}/i, `${label} is no e-mail address`);
  const hlp = WHALE_BOOK_DATA.find((entry) => entry[1] === "HLP");
  assert.equal(hlp[2], "vault");
});

test("a name is found by its address in any case; an unknown or a malformed address has none and shows short", () => {
  const [address, label, kind] = WHALE_BOOK_DATA[0];
  assert.deepEqual(whaleName(address), { label, kind });
  assert.deepEqual(whaleName(address.toUpperCase().replace("0X", "0x")), { label, kind }, "case does not matter");
  assert.deepEqual(whaleName(` ${address} `), { label, kind }, "nor the space around it");
  assert.deepEqual(builtinName(address), { label, kind });
  assert.equal(whaleLabel(address), label);
  assert.equal(whaleName(UNKNOWN), null);
  assert.equal(whaleLabel(UNKNOWN), "0x1111...1111");
  assert.equal(whaleName("0x1234"), null);
  assert.equal(whaleName(""), null);
  assert.equal(whaleLabel("0x1234"), "0x1234");
  assert.equal(shortAddress(UNKNOWN), "0x1111...1111");
  assert.equal(normalizeAddress("0xABCDEFabcdef0123456789ABCDEFabcdef012345"), "0xabcdefabcdef0123456789abcdefabcdef012345");
  assert.equal(normalizeAddress("0xabc"), null);
  assert.equal(normalizeAddress("abcdefabcdef0123456789abcdefabcdef012345"), null);
});

test("a tag is cleaned (one line, single spaces, 32 characters) and a damaged section yields none", () => {
  assert.equal(cleanLabel("  my   whale\n\t one "), "my whale one");
  assert.equal(cleanLabel("x".repeat(80)).length, MAX_TAG_CHARS);
  assert.equal(cleanLabel("   "), "");
  assert.deepEqual(parseTags(undefined), {});
  assert.deepEqual(parseTags(null), {});
  assert.deepEqual(parseTags("text"), {});
  assert.deepEqual(parseTags({ v: 2, tags: { [UNKNOWN]: "a" } }), {}, "a version this page does not know says nothing it can use");
  assert.deepEqual(parseTags({ v: 1, tags: [] }), {});
  assert.deepEqual(parseTags({ v: 1, tags: { [UNKNOWN.toUpperCase().replace("0X", "0x")]: " Mine ", "0x12": "short", [OTHER]: 5, "0x3333333333333333333333333333333333333333": "  " } }), { [UNKNOWN]: "Mine" }, "lowercased, trimmed; a bad address, a non-text and an empty label are left out");
});

// the singleton settings store, started once on a fake core that keeps the sections
const core = { sections: {}, posts: [] };
const pushes = new Map();
const settle = () => new Promise((resolve) => setImmediate(resolve));
core.sections[WHALE_TAGS_SECTION] = { v: 1, tags: { [OTHER]: "from the last session" } };
prefsStore.start({
  get: async () => ({ schema_version: PREFS_SCHEMA, sections: core.sections }),
  post: async (path, body) => {
    assert.equal(path, "/api/prefs");
    core.posts.push(body);
    core.sections[body.section] = body.value;
    return { schema_version: PREFS_SCHEMA, sections: core.sections };
  },
  onPush: (tag, handler) => pushes.set(tag, handler),
});

test("tags kept in the last session are there after the settings were read", async () => {
  await settle();
  assert.equal(prefsStore.ready(), true);
  assert.deepEqual(whaleName(OTHER), { label: "from the last session", kind: "mine" });
  assert.deepEqual(whaleTags(), { [OTHER]: "from the last session" });
});

test("the user's tag wins over the built-in name, shows as mine, is saved in the whale-tags section and goes when removed", async () => {
  const [address, label, kind] = WHALE_BOOK_DATA[1];
  let heard = 0;
  const stop = subscribeWhaleTags(() => (heard += 1));
  setWhaleTag(address, "  my   own name ");
  assert.deepEqual(whaleName(address), { label: "my own name", kind: "mine" });
  assert.equal(whaleLabel(address.toUpperCase().replace("0X", "0x")), "my own name");
  assert.deepEqual(builtinName(address), { label, kind }, "the built-in name is still there under it");
  assert.equal(heard, 1, "a listener hears the change once");
  setWhaleTag(UNKNOWN, "unknown wallet");
  assert.equal(whaleLabel(UNKNOWN), "unknown wallet", "an address the list does not know can be tagged");
  assert.equal(heard, 2);
  // nothing else changes the tags: another section saving is not a tag change
  prefsStore.save("chart", { v: 1, lock: true });
  assert.equal(heard, 2, "a change of another section is not heard as a tag change");
  await prefsStore.flush();
  const saved = core.posts.filter((post) => post.section === WHALE_TAGS_SECTION).at(-1);
  assert.deepEqual(saved.value, { v: 1, tags: { [OTHER]: "from the last session", [address]: "my own name", [UNKNOWN]: "unknown wallet" } });
  // an empty label removes the tag and the built-in name is back
  setWhaleTag(address, "   ");
  assert.deepEqual(whaleName(address), { label, kind });
  setWhaleTag(UNKNOWN, "");
  assert.equal(whaleName(UNKNOWN), null);
  assert.equal(heard, 4);
  // a tag of something that is not an address is refused quietly; tagging the same label again is no change
  setWhaleTag("0x1234", "bad");
  setWhaleTag(OTHER, "from the last session");
  assert.equal(heard, 4);
  stop();
  setWhaleTag(UNKNOWN, "heard by nobody");
  assert.equal(heard, 4, "after the unsubscribe nothing is heard");
  setWhaleTag(UNKNOWN, "");
  await prefsStore.flush();
});

test("another window's change arrives as the core's push and is heard", async () => {
  let heard = 0;
  const stop = subscribeWhaleTags(() => (heard += 1));
  pushes.get("prefs")({ t: "prefs", schema_version: PREFS_SCHEMA, sections: { [WHALE_TAGS_SECTION]: { v: 1, tags: { [UNKNOWN]: "set elsewhere" } } } });
  assert.equal(whaleLabel(UNKNOWN), "set elsewhere");
  assert.equal(heard, 1);
  // the same push again is no change
  pushes.get("prefs")({ t: "prefs", schema_version: PREFS_SCHEMA, sections: { [WHALE_TAGS_SECTION]: { v: 1, tags: { [UNKNOWN]: "set elsewhere" } } } });
  assert.equal(heard, 1);
  stop();
});

test("the tags are capped, and an existing one can still be changed at the cap", async () => {
  const many = {};
  for (let i = 0; i < MAX_TAGS; i += 1) many[`0x${i.toString(16).padStart(40, "0")}`] = `t${i}`;
  pushes.get("prefs")({ t: "prefs", schema_version: PREFS_SCHEMA, sections: { [WHALE_TAGS_SECTION]: { v: 1, tags: many } } });
  assert.equal(Object.keys(whaleTags()).length, MAX_TAGS);
  setWhaleTag(UNKNOWN, "one too many");
  assert.equal(whaleName(UNKNOWN), null, "the 501st tag is refused");
  const first = Object.keys(many)[0];
  setWhaleTag(first, "renamed");
  assert.equal(whaleLabel(first), "renamed", "a tag that exists can be renamed at the cap");
  await prefsStore.flush();
  pushes.get("prefs")({ t: "prefs", schema_version: PREFS_SCHEMA, sections: {} });
  assert.deepEqual(whaleTags(), {});
});
