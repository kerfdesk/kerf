// The Markets field of a bot (owner 21.12, src/marketPick.ts): search over the desk's list of markets, quick chips by volume, a pasted
// list read name by name in the exchange's spelling (HIP-3 keeps its case, a spot pair is kept as its coin), a name that is no market
// said in the server's words and never kept, the markets of the other bots of the same world, and names typed before the list came.
// Pure: no DOM, no browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { addNames, labelOf, noListWords, parseNames, pickables, quickPicks, recheck, refusalText, resolve, search, takenBy, takenIn } from "../src/marketPick.ts";

const perp = (coin, volume) => ({ coin, dex: "", hip3: false, volume, kind: "perp", name: coin });
const MARKETS = [
  perp("BTC", 3_000e6),
  perp("ETH", 980e6),
  perp("HYPE", 565e6),
  perp("SOL", 204e6),
  perp("SUI", 80e6),
  perp("kPEPE", 30e6),
  { coin: "xyz:NVDA", dex: "xyz", hip3: true, volume: 269e6, kind: "perp", name: "xyz:NVDA" },
  { coin: "xyz:XYZ100", dex: "xyz", hip3: true, volume: 90e6, kind: "perp", name: "xyz:XYZ100" },
  { coin: "@107", dex: "spot", hip3: false, volume: 58e6, kind: "spot", name: "HYPE/USDC" },
  { coin: "PURR/USDC", dex: "spot", hip3: false, volume: 1e6, kind: "spot", name: "PURR/USDC" },
];
const ALL = pickables(MARKETS);
const labels = (list) => list.map((p) => p.label);

test("the list: perps, HIP-3 with its dex, spot pairs by their pair and kept by their coin", () => {
  assert.deepEqual(ALL.find((p) => p.coin === "xyz:NVDA"), { coin: "xyz:NVDA", label: "xyz:NVDA", venue: "xyz", volume: 269e6 });
  assert.deepEqual(ALL.find((p) => p.coin === "@107"), { coin: "@107", label: "HYPE/USDC", venue: "spot", volume: 58e6 });
  assert.equal(ALL.find((p) => p.coin === "SOL").venue, "");
  assert.equal(labelOf(ALL, "@107"), "HYPE/USDC");
  assert.equal(labelOf(ALL, "BTCC"), "BTCC", "a coin the list does not have is shown as it is");
});

test("search: “so” finds SOL first; the ticker of a HIP-3 market counts; the main dex first, then by volume; chosen ones left out", () => {
  assert.equal(search(ALL, "so", [])[0].coin, "SOL");
  assert.equal(search(ALL, "SOL", [])[0].coin, "SOL", "case does not matter");
  assert.deepEqual(labels(search(ALL, "nv", [])), ["xyz:NVDA"]);
  assert.deepEqual(labels(search(ALL, "hype", [])), ["HYPE", "HYPE/USDC"], "the perp before the spot pair");
  assert.deepEqual(labels(search(ALL, "s", [])).slice(0, 2), ["SOL", "SUI"]);
  assert.deepEqual(labels(search(ALL, "", [], 3)), ["BTC", "ETH", "HYPE"], "nothing typed: the most traded");
  assert.ok(!search(ALL, "so", ["SOL"]).some((p) => p.coin === "SOL"));
  assert.deepEqual(search(ALL, "zzz", []), []);
});

test("quick chips: the four most traded perps of the main dex by the list's own volume, not a fixed four", () => {
  assert.deepEqual(labels(quickPicks(ALL)), ["BTC", "ETH", "HYPE", "SOL"]);
  const moved = pickables(MARKETS.map((m) => (m.coin === "SUI" ? { ...m, volume: 4_000e6 } : m)));
  assert.deepEqual(labels(quickPicks(moved)), ["SUI", "BTC", "ETH", "HYPE"]);
});

test("a name in any case is kept as the exchange spells it: btc, XYZ:XYZ100, hype/usdc, kpepe", () => {
  assert.equal(resolve(ALL, "btc").coin, "BTC");
  assert.equal(resolve(ALL, "XYZ:XYZ100").coin, "xyz:XYZ100");
  assert.equal(resolve(ALL, "hype/usdc").coin, "@107");
  assert.equal(resolve(ALL, "KPEPE").coin, "kPEPE");
  assert.equal(resolve(ALL, "ETH-PERP"), null);
  assert.equal(resolve(ALL, "BTCC"), null);
});

test("a pasted list: each name to its market, once; a name that is no market is not kept and is said in the server's words", () => {
  assert.deepEqual(parseNames("BTC, ETH sol;  hype/usdc\n"), ["BTC", "ETH", "sol", "hype/usdc"]);
  const added = addNames(ALL, ["BTC"], parseNames("btc, ETH sol XYZ:XYZ100 hype/usdc BTCC ETH-PERP"));
  assert.deepEqual(added.coins, ["BTC", "ETH", "SOL", "xyz:XYZ100", "@107"]);
  assert.deepEqual(added.unknown, ["BTCC", "ETH-PERP"]);
  assert.equal(refusalText(["BTCC"], []), "“BTCC” is not a Hyperliquid market");
  assert.equal(refusalText(added.unknown, []), "“BTCC” and “ETH-PERP” are not Hyperliquid markets");
  assert.equal(refusalText(["A", "B", "C"], []), "“A”, “B” and “C” are not Hyperliquid markets");
});

test("a market another bot of the same world has is shown with its name and never added; other worlds and the bot itself do not count", () => {
  const rows = [
    { id: 1, name: "ema-cross", mode: "live", coins: ["ETH"] },
    { id: 2, name: "grid-eth", mode: "paper", coins: ["ETH"] },
    { id: 3, name: "mm-sol", mode: "replay", coins: ["SOL"] },
    { id: 4, name: "arb-btc", mode: "paper", coins: ["BTC"] },
  ];
  const paper = takenIn(rows, "paper");
  assert.equal(takenBy(paper, "eth"), "grid-eth");
  assert.equal(takenBy(paper, "BTC"), "arb-btc");
  assert.equal(takenBy(paper, "SOL"), null, "a REPLAY bot is another world");
  assert.equal(takenBy(takenIn(rows, "paper", 4), "BTC"), null, "in its own settings a bot's markets are its own");
  assert.equal(takenBy(takenIn(rows, "live"), "ETH"), "ema-cross");
  const added = addNames(ALL, [], ["eth", "sol"], paper);
  assert.deepEqual(added.coins, ["SOL"]);
  assert.deepEqual(added.taken, [{ name: "ETH", by: "grid-eth" }]);
  assert.equal(refusalText([], added.taken), "“ETH” already belongs to grid-eth");
  // a bot of the world with no list takes no market from another bot's list (owner 23.12: two bots are made with one press each): it has
  // what nobody names, and the card says so
  const all = takenIn([{ id: 9, name: "any", mode: "paper", coins: [] }], "paper");
  assert.equal(takenBy(all, "SUI"), null);
  assert.equal(noListWords(all), "all others");
  assert.equal(noListWords(takenIn(rows, "paper", 4)), "all others", "beside bots with lists");
  assert.equal(noListWords(takenIn([], "paper")), "all", "the only bot of its world has them all");
});

test("before the list is read the names stay as typed; when it comes each goes to its exact name and one that is no market comes out", () => {
  assert.deepEqual(addNames([], [], ["btc", "XYZ:XYZ100", "btcc"]).coins, ["btc", "XYZ:XYZ100", "btcc"]);
  assert.deepEqual(recheck([], ["btc"]), { coins: ["btc"], unknown: [] });
  assert.deepEqual(recheck(ALL, ["btc", "XYZ:XYZ100", "btcc", "BTC"]), { coins: ["BTC", "xyz:XYZ100"], unknown: ["btcc"] });
});
