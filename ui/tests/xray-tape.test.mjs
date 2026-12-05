// The X-Ray tape as it is read at a glance, its pure parts: the one word that says what an order did to the
// account's position (and the quiet slot while that is not known), the heat bar of each order against the largest
// in view, the one-click size filters against the limit the desk scans from, the WHALES switch, the choice kept in
// this browser (versioned, read leniently), and what the empty list says when the filters hide every order.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACTION_WORDS,
  DEFAULT_CHOICE,
  HEAT_MIN_SHARE,
  SIZE_CHIPS,
  TAPE_CHOICE_KEY,
  TAPE_CHOICE_VERSION,
  chipLabel,
  filterTape,
  heatShare,
  hiddenLine,
  isWhaleRow,
  largestUsd,
  parseChoice,
  serializeChoice,
  sizeChips,
  sizeFloor,
  tapeAction,
  vaultAddresses,
  walletWord,
} from "../src/xrayTape.ts";

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const C = "0x00000000000000000000000000000000000000c3";
const HLP = "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303";

const row = (extra = {}) => ({
  id: 1,
  source: "print",
  coin: "ETH",
  t_ms: 1000,
  seen_ms: 1000,
  buy: true,
  px: 1668.7,
  sz: 120,
  usd: 200_000,
  prints: 2,
  taker: A,
  taker_short: "0x0000..00a1",
  tag: null,
  maker: B,
  maker_usd: 150_000,
  intent: "open_long",
  confirmed: true,
  before_szi: 0,
  after_szi: 120,
  ...extra,
});

// what an order did

test("the badge says what an order did to the position: open, add, close, reduce, flip, liquidation", () => {
  const word = (intent, after, vault = false) => tapeAction({ intent, after_szi: after }, vault)?.text ?? null;
  assert.equal(word("open_long", 5), "OPEN LONG");
  assert.equal(word("add_long", 9), "ADD LONG");
  assert.equal(word("open_short", -5), "OPEN SHORT");
  assert.equal(word("add_short", -9), "ADD SHORT");
  assert.equal(word("flip", -3), "FLIP");
  assert.equal(word("liquidation", 0), "LIQ");
  // a position that is left open after a close is a REDUCE, one that is gone is a CLOSE, one that is not known is a CLOSE as the desk says it
  assert.equal(word("close_long", 0), "CLOSE");
  assert.equal(word("close_short", 0), "CLOSE");
  assert.equal(word("close_long", 4.2), "REDUCE");
  assert.equal(word("close_short", -0.5), "REDUCE");
  assert.equal(word("close_long", null), "CLOSE");
  assert.equal(word("close_long", 1e-12), "CLOSE", "dust is flat");
});

test("long actions are in the bid colour, short ones in the ask colour, a close is neutral, a liquidation is the loud one", () => {
  const tone = (intent, after = 0) => tapeAction({ intent, after_szi: after }, false).tone;
  assert.equal(tone("open_long"), "bid");
  assert.equal(tone("add_long"), "bid");
  assert.equal(tone("open_short"), "ask");
  assert.equal(tone("add_short"), "ask");
  assert.equal(tone("close_long"), "quiet");
  assert.equal(tone("close_short", -3), "quiet");
  assert.equal(tone("flip"), "flip");
  assert.equal(tone("liquidation"), "liq");
});

test("a vault's orders say VAULT, a liquidation says LIQ whoever it hit, and an account not read yet has no word at all", () => {
  assert.equal(tapeAction({ intent: "open_long", after_szi: 5 }, true).text, "VAULT");
  assert.equal(tapeAction({ intent: "close_short", after_szi: 0 }, true).tone, "vault");
  assert.equal(tapeAction({ intent: "liquidation", after_szi: 0 }, true).text, "LIQ", "a liquidated vault member is the news");
  // not read: a quiet placeholder (null), except a vault, which is known without a read
  assert.equal(tapeAction({ intent: null, after_szi: null }, false), null);
  assert.equal(tapeAction({ intent: null, after_szi: null }, true).text, "VAULT");
});

test("every word the badge can say is known, and the longest comes first: the slot of a row is as wide as the longest", () => {
  assert.deepEqual([...ACTION_WORDS].sort(), ["ADD LONG", "ADD SHORT", "CLOSE", "FLIP", "LIQ", "OPEN LONG", "OPEN SHORT", "REDUCE", "VAULT"]);
  assert.equal(ACTION_WORDS[0], "OPEN SHORT");
  const lengths = ACTION_WORDS.map((word) => word.length);
  assert.deepEqual(lengths, [...lengths].sort((a, b) => b - a));
});

test("the vault accounts are the watched vaults and the members the desk named, in lower case", () => {
  const xray = {
    config: { watch: [{ address: HLP.toUpperCase().replace("0X", "0x"), label: "HLP", kind: "vault", added_ms: 1 }, { address: A, label: "", kind: "whale", added_ms: 1 }] },
    whales: [
      { address: B, label: "HLP · 1", kind: null, vault: HLP },
      { address: C, label: null, kind: null, vault: null },
      { address: A, label: null, kind: "whale", vault: null },
    ],
  };
  const vaults = vaultAddresses(xray);
  assert.deepEqual([...vaults].sort(), [B, HLP].sort());
  assert.equal(vaults.has(A), false, "a watched wallet is no vault");
  assert.equal(vaultAddresses({ config: { watch: [] }, whales: [] }).size, 0);
});

// the heat bar

test("the bar of an order is the square root of its size against the largest in view: a mid print still shows next to a giant", () => {
  assert.equal(heatShare(4_000_000, 4_000_000), 1);
  assert.equal(heatShare(1_000_000, 4_000_000), 0.5, "a quarter of the largest fills half the row");
  assert.ok(Math.abs(heatShare(250_000, 4_000_000) - 0.25) < 1e-12);
  // the more, the longer; never beyond the row
  const sizes = [100_000, 150_000, 400_000, 900_000, 2_000_000, 4_000_000];
  const shares = sizes.map((usd) => heatShare(usd, 4_000_000));
  assert.deepEqual(shares, [...shares].sort((a, b) => a - b));
  assert.equal(heatShare(9_000_000, 4_000_000), 1, "an order above the largest (it came in meanwhile) fills the row");
  // a sliver of one's own for the very small
  assert.equal(heatShare(1_000, 4_000_000), HEAT_MIN_SHARE);
  assert.ok(HEAT_MIN_SHARE > 0 && HEAT_MIN_SHARE < 0.1);
  // no size, no view, no number: no bar
  for (const [usd, largest] of [[0, 100], [-5, 100], [100, 0], [100, -1], [Number.NaN, 100], [100, Number.NaN], [Infinity, 100], [100, Infinity]]) assert.equal(heatShare(usd, largest), 0, `${usd} of ${largest}`);
});

test("the largest order in view: the rows' own sizes, not the ones that are hidden, 0 for none", () => {
  assert.equal(largestUsd([]), 0);
  assert.equal(largestUsd([row({ usd: 120_000 }), row({ usd: 3_400_000 }), row({ usd: 900_000 })]), 3_400_000);
  assert.equal(largestUsd([row({ usd: Number.NaN }), row({ usd: 5 })]), 5);
});

// the size filters against the desk's own limit

test("a chip says its size; the chips are $10K, $50K, $250K and $1M", () => {
  assert.deepEqual([...SIZE_CHIPS], [10_000, 50_000, 250_000, 1_000_000]);
  assert.deepEqual(SIZE_CHIPS.map(chipLabel), ["$10K", "$50K", "$250K", "$1M"]);
  assert.equal(chipLabel(2_500_000), "$2.5M");
});

test("the desk sends orders from its own limit: a chip under it is off and says why, never a silent filter", () => {
  const chips = sizeChips({ size: "all", custom: "" }, 100_000);
  assert.deepEqual(chips.map((chip) => chip.label), ["All", "$10K", "$50K", "$250K", "$1M"]);
  assert.deepEqual(chips.map((chip) => chip.disabled), [false, true, true, false, false]);
  assert.deepEqual(chips.map((chip) => chip.on), [true, false, false, false, false], "All is lit while no chip is chosen");
  const off = chips.find((chip) => chip.id === "10000");
  assert.match(off.title, /^X-Ray only scans orders of \$100,000 or more, so there is nothing between \$10,000 and that to show\. Lower the print limit in WALLETS, Settings/);
  assert.match(chips[0].title, /Every order X-Ray sends: \$100,000 or more/);
  assert.match(chips[0].title, /a watched wallet from \$1,000/);
  assert.equal(chips.find((chip) => chip.id === "250000").title, "Only orders of $250,000 or more");
  // a chip at the limit works
  assert.equal(sizeChips({ size: "all", custom: "" }, 50_000).find((chip) => chip.id === "50000").disabled, false);
  // a lower limit turns them on; none at all (the limit is not known yet) says any size
  assert.deepEqual(sizeChips({ size: "all", custom: "" }, 5_000).map((chip) => chip.disabled), [false, false, false, false, false]);
  assert.match(sizeChips({ size: "all", custom: "" }, 0)[0].title, /: any size \(/);
});

test("a chip that was chosen and then overtaken by a higher limit is not lit: All is, and nothing is hidden by it", () => {
  const stale = { size: 50_000, custom: "" };
  assert.equal(sizeFloor(stale, 100_000), 0, "it filters nothing");
  const chips = sizeChips(stale, 100_000);
  assert.deepEqual(chips.map((chip) => chip.on), [true, false, false, false, false]);
  // with the limit lowered again it is the chosen one
  const back = sizeChips(stale, 20_000);
  assert.deepEqual(back.map((chip) => chip.on), [false, false, true, false, false]);
  assert.equal(sizeFloor(stale, 20_000), 50_000);
  assert.equal(sizeFloor({ size: 250_000, custom: "" }, 100_000), 250_000);
  assert.equal(sizeFloor({ size: "all", custom: "999" }, 100_000), 0);
});

test("a typed size is a filter only above the desk's limit; with it typed no chip and not All is lit", () => {
  assert.equal(sizeFloor({ size: "custom", custom: "300000" }, 100_000), 300_000);
  assert.equal(sizeFloor({ size: "custom", custom: "50000" }, 100_000), 0, "under the limit changes nothing");
  assert.equal(sizeFloor({ size: "custom", custom: "" }, 100_000), 0);
  assert.equal(sizeFloor({ size: "custom", custom: "abc" }, 100_000), 0);
  const chips = sizeChips({ size: "custom", custom: "300000" }, 100_000);
  assert.deepEqual(chips.map((chip) => chip.on), [false, false, false, false, false]);
  assert.equal(sizeChips({ size: "custom", custom: "" }, 100_000)[0].on, false, "the field is the choice, not All");
});

// whales only and the list the tape shows

test("a whale's order: a row of a read, a print the desk tagged, or a watched taker", () => {
  const watched = new Set([B]);
  assert.equal(isWhaleRow(row({ taker: A, tag: null }), watched), false);
  assert.equal(isWhaleRow(row({ taker: A, tag: "whale" }), watched), true, "a large account the desk found");
  assert.equal(isWhaleRow(row({ taker: A, tag: "HLP · 2" }), watched), true, "a member of a watched vault");
  assert.equal(isWhaleRow(row({ taker: B }), watched), true, "a watched address");
  assert.equal(isWhaleRow(row({ taker: A, source: "read" }), watched), true, "an account that is read");
});

test("the tape shows the orders from the size chosen, of the kind chosen, and whales only when asked: the same list when nothing filters", () => {
  const rows = [
    row({ id: 1, usd: 120_000, taker: A, intent: "open_long" }),
    row({ id: 2, usd: 400_000, taker: A, tag: "whale", intent: "close_long", after_szi: 3 }),
    row({ id: 3, usd: 8_000, taker: B, intent: "add_short" }),
    row({ id: 4, usd: 2_600_000, taker: C, tag: "HLP · 1", intent: "flip" }),
    row({ id: 5, usd: 130_000, taker: C, intent: null, before_szi: null, after_szi: null }),
  ];
  const watched = new Set([B]);
  const ids = (choice, intent = "all", min = 100_000) => filterTape(rows, choice, intent, min, watched).map((r) => r.id);
  const all = { size: "all", custom: "", whales: false };
  assert.equal(filterTape(rows, all, "all", 100_000, watched), rows, "nothing filters: the same list");
  // a small order of a watched wallet is not hidden by the limit; a chip raises the floor
  assert.deepEqual(ids(all), [1, 2, 3, 4, 5]);
  assert.deepEqual(ids({ ...all, size: 250_000 }), [2, 4]);
  assert.deepEqual(ids({ ...all, size: 1_000_000 }), [4]);
  assert.deepEqual(ids({ ...all, size: 50_000 }), [1, 2, 3, 4, 5], "a chip under the limit hides nothing");
  assert.deepEqual(ids({ ...all, size: "custom", custom: "300000" }), [2, 4]);
  // whales only
  assert.deepEqual(ids({ ...all, whales: true }), [2, 3, 4]);
  assert.deepEqual(ids({ ...all, whales: true, size: 250_000 }), [2, 4]);
  // the kind of order
  assert.deepEqual(ids(all, "opens"), [1, 3]);
  assert.deepEqual(ids(all, "closes"), [2]);
  assert.deepEqual(ids(all, "flips"), [4]);
  assert.deepEqual(ids({ ...all, whales: true, size: 1_000_000 }, "opens"), []);
});

test("what the empty list says when the filters hide every order: how many, and what hid them", () => {
  const all = { size: "all", custom: "", whales: false };
  assert.equal(hiddenLine(12, all, "all", 100_000), "No order matches the filter (12 hidden)");
  assert.equal(hiddenLine(12, { ...all, size: 250_000 }, "all", 100_000), "No order matches the filter (12 hidden: under $250,000)");
  assert.equal(hiddenLine(3, { ...all, whales: true }, "opens", 100_000), "No order matches the filter (3 hidden: not a whale or a watched wallet, another kind of order)");
  assert.equal(hiddenLine(3, { size: "custom", custom: "1500000", whales: true }, "flips", 100_000), "No order matches the filter (3 hidden: under $1,500,000, not a whale or a watched wallet, another kind of order)");
  assert.equal(hiddenLine(3, { ...all, size: 50_000 }, "all", 100_000), "No order matches the filter (3 hidden)", "a chip under the limit hid nothing");
});

test("the wallet on a row: its tag, else the start of its address; a wide row has the desk's short address", () => {
  assert.equal(walletWord(row({ tag: "whale" }), false), "whale");
  assert.equal(walletWord(row({ tag: "HLP · 2" }), true), "HLP · 2");
  assert.equal(walletWord(row(), false), "0x0000");
  assert.equal(walletWord(row(), true), "0x0000..00a1");
  assert.equal(walletWord(row({ taker_short: undefined }), true), "0x0000..00a1", "a core without the short address: made here");
});

test("the wallet on a row with a name from the page: the user's tag first, a label of the watch list next, then a built-in name, the desk's plain whale marker last", () => {
  const mine = { label: "my fund", kind: "mine" };
  const builtin = { label: "HLP", kind: "vault" };
  assert.equal(walletWord(row({ tag: "watched one" }), false, mine), "my fund", "the user's own tag wins over everything");
  assert.equal(walletWord(row({ tag: "whale" }), false, mine), "my fund");
  assert.equal(walletWord(row({ tag: "watched one" }), false, builtin), "watched one", "a label the user gave on the watch list beats a built-in name");
  assert.equal(walletWord(row({ tag: "whale" }), true, builtin), "HLP", "the desk's generic whale marker gives way to a built-in name");
  assert.equal(walletWord(row(), true, builtin), "HLP", "no tag at all: the built-in name instead of the address");
  assert.equal(walletWord(row(), false, null), "0x0000", "nothing known: the start of the address, as before");
  assert.equal(walletWord(row({ tag: "whale" }), false, null), "whale");
});

// what is kept

test("the choice is kept as JSON with its version and read back as it was", () => {
  assert.equal(TAPE_CHOICE_KEY, "kerf.xray.tape");
  assert.equal(TAPE_CHOICE_VERSION, 1);
  const choice = { v: 1, size: 250_000, custom: "300000", whales: true };
  const text = serializeChoice(choice);
  assert.deepEqual(JSON.parse(text), choice);
  assert.deepEqual(parseChoice(text), choice);
  for (const size of ["all", "custom", ...SIZE_CHIPS]) assert.deepEqual(parseChoice(serializeChoice({ v: 1, size, custom: "", whales: false })).size, size);
});

test("a damaged or foreign choice is the default, field by field or whole, and never an error", () => {
  assert.deepEqual(DEFAULT_CHOICE, { v: 1, size: "all", custom: "", whales: false });
  for (const text of ["not json", "{", "null", "[]", "42", '"x"', "true", '{"v":2,"size":250000,"whales":true}', '{"size":250000}', '{"v":"1","whales":true}']) assert.deepEqual(parseChoice(text), DEFAULT_CHOICE, text);
  // one field of the wrong kind falls back alone
  assert.deepEqual(parseChoice('{"v":1,"size":123,"custom":"5","whales":true}'), { v: 1, size: "all", custom: "5", whales: true }, "a size that is no chip");
  assert.deepEqual(parseChoice('{"v":1,"size":"huge","custom":7,"whales":"yes"}'), { v: 1, size: "all", custom: "", whales: false });
  assert.deepEqual(parseChoice(`{"v":1,"size":"custom","custom":"${"9".repeat(40)}","whales":true}`), { v: 1, size: "custom", custom: "", whales: true }, "a typed value that is too long");
  assert.deepEqual(parseChoice('{"v":1,"size":50000,"whales":false,"extra":{"a":1}}'), { v: 1, size: 50_000, custom: "", whales: false }, "what is not known is dropped");
  // what the page asks for when nothing is stored
  assert.deepEqual(parseChoice(null), DEFAULT_CHOICE);
  assert.deepEqual(parseChoice(undefined), DEFAULT_CHOICE);
  assert.deepEqual(parseChoice(""), DEFAULT_CHOICE);
});

test("what the tape kept before it had chips (a typed minimum, watched only) is read once, when nothing newer was kept", () => {
  assert.deepEqual(parseChoice("", { minUsd: "300000", watched: "on" }), { v: 1, size: "custom", custom: "300000", whales: true });
  assert.deepEqual(parseChoice(null, { minUsd: "", watched: "off" }), DEFAULT_CHOICE);
  assert.deepEqual(parseChoice(null, { minUsd: "abc", watched: null }), DEFAULT_CHOICE, "a typed value that is no number");
  assert.deepEqual(parseChoice(null, { minUsd: "-5", watched: "on" }), { v: 1, size: "all", custom: "", whales: true });
  assert.deepEqual(parseChoice(null, { minUsd: "0", watched: undefined }), DEFAULT_CHOICE);
  // a newer choice wins over what was kept before
  assert.deepEqual(parseChoice(serializeChoice({ v: 1, size: "all", custom: "", whales: false }), { minUsd: "300000", watched: "on" }), DEFAULT_CHOICE);
  // a damaged newer choice is the default, not the old one
  assert.deepEqual(parseChoice("{", { minUsd: "300000", watched: "on" }), DEFAULT_CHOICE);
});
