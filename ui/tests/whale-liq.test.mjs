// Whale liquidations on the price scale: which accounts get a tag, what it says, the order (nearest first), the cap, and
// a layout that leaves no two tags on one row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RAIL_PRIO, liqReason, liqText, liqUsd, pickRail, placeLiqTags, whaleLiqTags } from "../src/whaleLiq.ts";

const addr = (n) => `0x${"ab".repeat(18)}${String(n).padStart(4, "0")}`;
const whale = (n, over = {}) => ({
  address: addr(n),
  label: null,
  kind: "whale",
  vault: null,
  account_value: 1e6,
  read_ms: 1,
  positions: 1,
  largest_usd: 1e6,
  position: { coin: "ETH", szi: 500, entry_px: 3500, position_value: 1_800_000, liquidation_px: 3200, leverage: 10, cross: true, unrealized_pnl: 0 },
  ...over,
});
const view = (whales, over = {}) => ({ coin: "ETH", mid: 3500, whales, ...over });
const namer = (address) => (address.endsWith("0007") ? { label: "HLP", named: true } : { label: `${address.slice(0, 4)}..${address.slice(-2)}`, named: false });
const options = { minUsd: 250_000, count: 6 };

test("a size is written as $1.8M, $640K, $850", () => {
  assert.equal(liqUsd(1_800_000), "$1.8M");
  assert.equal(liqUsd(18_400_000), "$18M");
  assert.equal(liqUsd(640_000), "$640K");
  assert.equal(liqUsd(1_250_000_000), "$1.3B");
  assert.equal(liqUsd(850), "$850");
});

test("a tag says Whale and the address, or the name alone where the account has one", () => {
  assert.equal(liqText("0x12..ab", false, 1_800_000), "Whale 0x12..ab Liq $1.8M");
  assert.equal(liqText("HLP", true, 1_800_000), "HLP Liq $1.8M");
});

test("an account gets a tag with the exchange's liquidation price, its side and its distance from the price", () => {
  const tags = whaleLiqTags(view([whale(1)]), "ETH", 3500, options, namer);
  assert.equal(tags.length, 1);
  assert.equal(tags[0].px, 3200);
  assert.equal(tags[0].side, "long");
  assert.ok(Math.abs(tags[0].distanceBps - ((3200 / 3500 - 1) * 10_000)) < 1e-9);
  assert.match(tags[0].text, /^Whale 0xab..01 Liq \$1\.8M$/);
  const short = whaleLiqTags(view([whale(1, { position: { ...whale(1).position, szi: -3, liquidation_px: 3900 } })]), "ETH", 3500, options, namer);
  assert.equal(short[0].side, "short");
  assert.ok(short[0].distanceBps > 0);
});

test("a named account is shown by its name, the user's tag included", () => {
  const [tag] = whaleLiqTags(view([whale(7)]), "ETH", 3500, options, namer);
  assert.equal(tag.text, "HLP Liq $1.8M");
  assert.equal(tag.named, true);
});

test("tags are nearest to the price first, and no more than the count", () => {
  const whales = [3000, 3400, 3900, 3300, 3620, 2500, 4200, 3450].map((liq, i) => whale(i + 10, { position: { ...whale(1).position, liquidation_px: liq } }));
  const all = whaleLiqTags(view(whales), "ETH", 3500, { minUsd: 1, count: 12 }, namer);
  assert.deepEqual(all.map((t) => t.px), [3450, 3400, 3620, 3300, 3900, 3000, 4200, 2500]);
  assert.equal(whaleLiqTags(view(whales), "ETH", 3500, { minUsd: 1, count: 3 }, namer).length, 3);
  assert.deepEqual(whaleLiqTags(view(whales), "ETH", 3500, { minUsd: 1, count: 0 }, namer), []);
});

test("an account below the size, without a liquidation price or on another market gets none", () => {
  const small = whale(2, { position: { ...whale(1).position, position_value: 100_000 } });
  const noPrice = whale(3, { position: { ...whale(1).position, liquidation_px: null } });
  const other = whale(4, { position: { ...whale(1).position, coin: "BTC" } });
  const noPosition = whale(5, { position: null });
  const zero = whale(6, { position: { ...whale(1).position, liquidation_px: 0 } });
  assert.deepEqual(whaleLiqTags(view([small, noPrice, other, noPosition, zero]), "ETH", 3500, options, namer), []);
  // the size is a floor: at exactly the figure the tag stays
  assert.equal(whaleLiqTags(view([small]), "ETH", 3500, { minUsd: 100_000, count: 6 }, namer).length, 1);
});

test("a view of another market, or without a price, gives nothing; one account is one tag", () => {
  assert.deepEqual(whaleLiqTags(view([whale(1)], { coin: "BTC" }), "ETH", 3500, options, namer), []);
  assert.deepEqual(whaleLiqTags(view([whale(1)], { mid: null }), "ETH", null, options, namer), []);
  assert.equal(whaleLiqTags(view([whale(1)], { mid: null }), "ETH", 3500, options, namer).length, 1, "the chart's price is enough");
  assert.equal(whaleLiqTags(view([whale(1), whale(1)]), "ETH", 3500, options, namer).length, 1);
  assert.deepEqual(whaleLiqTags(null, "ETH", 3500, options, namer), []);
});

const tag = (px) => ({ address: "a", label: "x", named: false, px, usd: 1e6, side: "long", distanceBps: 0, text: "t" });

test("tags that would sit on one row are spread apart, in the order of their prices, inside the pane", () => {
  const yOf = (px) => 500 - (px - 3000) * 1; // 1 px a dollar
  const { placed } = placeLiqTags([tag(3300), tag(3302), tag(3304), tag(3200)], yOf, 600, 14);
  const rows = placed.map((p) => p.labelY);
  assert.deepEqual(rows, [...rows].sort((a, b) => a - b));
  for (let i = 1; i < rows.length; i += 1) assert.ok(rows[i] - rows[i - 1] >= 14 - 1e-9, `row ${i} is clear of the one above`);
  assert.ok(rows[0] >= 8 && rows[rows.length - 1] <= 592);
  // a tag with room stays on its price
  assert.equal(placed.find((p) => p.tag.px === 3200).labelY, placed.find((p) => p.tag.px === 3200).y);
});

test("tags crowded against the bottom are pulled back up, tags off the pane are counted, not drawn", () => {
  const yOf = (px) => 580 - (px - 3000);
  const { placed, above, below } = placeLiqTags([tag(3000), tag(3001), tag(3002), tag(2000), tag(9000)], yOf, 600, 14);
  assert.equal(placed.length, 3);
  assert.equal(above, 1);
  assert.equal(below, 1);
  assert.ok(placed.every((p) => p.labelY <= 592 && p.labelY >= 8));
  const rows = placed.map((p) => p.labelY).sort((a, b) => a - b);
  for (let i = 1; i < rows.length; i += 1) assert.ok(rows[i] - rows[i - 1] >= 14 - 1e-9);
  assert.deepEqual(placeLiqTags([tag(1)], () => null, 600).placed, []);
});

test("the overlay says in one line why it shows nothing", () => {
  assert.match(liqReason({ xrayCoin: "BTC", coin: "ETH", whales: 3, shown: 0, minUsd: 1 }), /selected market only \(BTC\)/);
  assert.match(liqReason({ xrayCoin: "ETH", coin: "ETH", whales: 0, shown: 0, minUsd: 1 }), /no large account/);
  assert.match(liqReason({ xrayCoin: "ETH", coin: "ETH", whales: 3, shown: 0, minUsd: 1 }), /at that size/);
  assert.equal(liqReason({ xrayCoin: "ETH", coin: "ETH", whales: 3, shown: 2, minUsd: 1 }), null);
});

// the tags the chart's rail has to choose from when the previous day's low is inside the price range: the ghost line's, two
// liquidation prices off the scale, five key levels (PDH is off the scale) and two live walls, for a pane with six rows
const rail = (kind, text, y, prio) => ({ kind, text, y, prio });
const crowded = () => [
  rail("liq", "▲ Whale Liq", 40, RAIL_PRIO.liqOffScale),
  rail("level", "VAH", 67, RAIL_PRIO.valueArea),
  rail("wall", "wall $2.1M", 80, RAIL_PRIO.leadWall),
  rail("level", "PDL", 96.2, RAIL_PRIO.previousDay),
  rail("level", "POC", 101.6, RAIL_PRIO.poc),
  rail("ghost", "Binance", 109, RAIL_PRIO.ghost),
  rail("wall", "wall $900K", 112, RAIL_PRIO.wall),
  rail("level", "VAL", 120.9, RAIL_PRIO.valueArea),
  rail("liq", "▼ Whale Liq", 127.2, RAIL_PRIO.liqOffScale),
];

test("the rail keeps the biggest live wall's tag when nine tags compete for six rows: the lesser tags are left out and counted", () => {
  const items = crowded();
  const { kept, dropped } = pickRail(items, 6);
  assert.equal(kept.length, 6);
  assert.equal(dropped, 3);
  assert.ok(kept.some((item) => item.text === "wall $2.1M"), "the biggest wall has its row");
  assert.ok(kept.some((item) => item.kind === "ghost"), "so has the ghost line");
  assert.equal(kept.filter((item) => item.kind === "liq").length, 2, "and the liquidations");
  assert.deepEqual(kept.filter((item) => item.kind === "level").map((item) => item.text).sort(), ["PDL", "POC"], "of the key levels the previous day's and the POC");
  // what goes is the value area (it stood above the wall on the pane, which used to be enough to take the wall's row) and the lesser wall
  assert.deepEqual(items.filter((item) => !kept.includes(item)).map((item) => item.text).sort(), ["VAH", "VAL", "wall $900K"]);
});

test("a pane with room for the ghost line and one more tag keeps the ghost's and the wall's", () => {
  assert.deepEqual(pickRail(crowded(), 2).kept.map((item) => item.kind).sort(), ["ghost", "wall"]);
  assert.equal(pickRail(crowded(), 2).dropped, 7);
});

test("tags of equal worth are kept from the top of the pane down, a rail never has fewer than one row, and what it is given is left as it was", () => {
  const items = [rail("level", "B", 90, 3), rail("level", "A", 30, 3), rail("level", "C", 60, 3)];
  const before = JSON.stringify(items);
  assert.deepEqual(pickRail(items, 2).kept.map((item) => item.text), ["A", "C"]);
  assert.deepEqual(pickRail(items, 0).kept.map((item) => item.text), ["A"]);
  assert.equal(pickRail(items, 0).dropped, 2);
  assert.deepEqual(pickRail(items, 9), { kept: [items[1], items[2], items[0]], dropped: 0 });
  assert.equal(JSON.stringify(items), before);
  assert.deepEqual(pickRail([], 6), { kept: [], dropped: 0 });
});

test("the order of worth: the ghost's tag and the lead wall first, then the whales' liquidations, the previous day, the POC, the value area and the other walls", () => {
  const p = RAIL_PRIO;
  assert.ok(p.leadWall <= p.ghost && p.ghost < p.liq && p.liq < p.liqOffScale && p.liqOffScale <= p.previousDay && p.previousDay < p.poc && p.poc < p.valueArea && p.valueArea <= p.wall);
});
