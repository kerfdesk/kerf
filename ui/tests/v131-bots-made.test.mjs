// What the bots' closed trades made while a person watches Orders in flight (owner 23.12), the parts that are not drawing
// (src/botsMade.ts): whose results count on a market (real money is never added to practice money), what a label and the head's figure
// say (and what they say with the sums hidden), how many levels of the book a stage has room for, and the figure itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FLIGHT_ACROSS, FLIGHT_TAG_ROOM, MADE_BEFORE, MADE_FEES, madeCaption, flightAcross, FLIGHT_LABEL_STEP, FLIGHT_LEVELS, FLIGHT_STAGE_MIN, FLIGHT_TOP, MADE, MadeTally, flightBoxTop, flightLabelTop, flightLevels, madeBy, madeScope, madeText, madeTotalText, madeUp } from "../src/botsMade.ts";

const bots = (...modes) => modes.map((mode, i) => ({ id: i + 1, mode }));

test("with a bot in LIVE on the market the figure is the LIVE bots' alone; with none it is every bot's and is said to be simulated", () => {
  const mixed = madeScope(bots("paper", "live", "replay", "live"));
  assert.equal(mixed.real, true);
  assert.deepEqual([...mixed.bots], [2, 4]);
  const practice = madeScope(bots("paper", "replay"));
  assert.equal(practice.real, false);
  assert.deepEqual([...practice.bots], [1, 2]);
  const nobody = madeScope([]);
  assert.equal(nobody.real, false);
  assert.equal(nobody.bots.size, 0);
});

test("a fill says what it made only when the desk says it closed something and its bot counts", () => {
  const scope = madeScope(bots("paper", "live"));
  assert.equal(madeBy({ kind: "fill", pnl: 3.27 }, 2, scope), 3.27);
  assert.equal(madeBy({ kind: "fill", pnl: -0.42 }, 2, scope), -0.42);
  // a PAPER bot beside a LIVE one: its gain is not real money, and is not shown as if it were
  assert.equal(madeBy({ kind: "fill", pnl: 3.27 }, 1, scope), null);
  // a fill that only opened, an order, and a figure that is no number
  assert.equal(madeBy({ kind: "fill" }, 2, scope), null);
  assert.equal(madeBy({ kind: "order", pnl: 1 }, 2, scope), null);
  assert.equal(madeBy({ kind: "fill", pnl: Number.NaN }, 2, scope), null);
  assert.equal(madeBy({ kind: "fill", pnl: "3.27" }, 2, scope), null);
  // a fill that closed at the entry price lost its fee: zero is a result too
  assert.equal(madeBy({ kind: "fill", pnl: 0 }, 2, scope), 0);
});

test("a label and the head's figure: dollars and cents with a sign, thousands apart, a loss with a minus; with the sums hidden no dollar and no digit", () => {
  assert.equal(madeText(3.27, false), "+$3.27");
  assert.equal(madeText(10.4, false), "+$10.40");
  assert.equal(madeText(-0.42, false), "−$0.42");
  assert.equal(madeText(1234.5, false), "+$1,234.50");
  // less than half a cent is nothing: never "−$0.00"
  assert.equal(madeText(-0.004, false), "+$0.00");
  assert.equal(madeTotalText(0, false), "$0.00");
  assert.equal(madeTotalText(-0.004, false), "$0.00");
  assert.equal(madeTotalText(12.3, false), "+$12.30");
  assert.equal(madeTotalText(-1.18, false), "−$1.18");
  for (const hidden of [madeText(3.27, true), madeText(-0.42, true), madeTotalText(0, true), madeTotalText(12.3, true), madeTotalText(-1.18, true)])
    assert.doesNotMatch(hidden, /[$\d•]/, hidden);
  assert.deepEqual([madeText(3.27, true), madeText(-0.42, true)], ["+gain", "−loss"]);
  assert.deepEqual([madeTotalText(0, true), madeTotalText(12.3, true), madeTotalText(-1.18, true)], ["even", "gain", "loss"]);
  assert.deepEqual([madeUp(0), madeUp(2), madeUp(-0.004), madeUp(-0.01)], [true, true, true, false]);
});

test("the book has the levels its stage has room for: the whole ladder with its margins fits any height, seven a side at most, two at least", () => {
  assert.deepEqual(flightLevels(0), { row: 36, levels: 4 });
  assert.deepEqual(flightLevels(520), { row: 36, levels: 7 });
  assert.deepEqual(flightLevels(2000), { row: 36, levels: FLIGHT_LEVELS });
  assert.deepEqual(flightLevels(190), { row: 30, levels: 2 });
  assert.equal(FLIGHT_STAGE_MIN, 142);
  assert.deepEqual(flightLevels(FLIGHT_STAGE_MIN), { row: 30, levels: 2 });
  for (let h = FLIGHT_STAGE_MIN; h <= 1600; h += 1) {
    const { row, levels } = flightLevels(h);
    const ladder = 2 * FLIGHT_TOP + (2 * levels - 1) * row;
    assert.ok(ladder <= h, `a stage of ${h} px: the ladder is ${ladder} px`);
    assert.ok(levels >= 2 && levels <= FLIGHT_LEVELS);
    // and it takes the room it has: one level more a side would not fit (or it has seven)
    if (levels < FLIGHT_LEVELS) assert.ok(2 * FLIGHT_TOP + (2 * levels + 1) * row > h, `a stage of ${h} px has room for more than ${levels} levels`);
  }
});

test("the bots' boxes of a side stand one under the other inside the stage: 130 px apart where there is room, closer where there is not", () => {
  assert.deepEqual([0, 1, 2, 3].map((i) => flightBoxTop(i, 4, 900)), [50, 180, 310, 440]);
  assert.equal(flightBoxTop(0, 1, 190), 50);
  for (let h = 220; h <= 1200; h += 20)
    for (const count of [1, 2, 3, 4]) {
      const tops = Array.from({ length: count }, (_, i) => flightBoxTop(i, count, h));
      assert.ok(tops.at(-1) + 36 <= h, `${count} boxes in ${h} px: ${tops}`);
      for (let i = 1; i < count; i += 1) assert.ok(tops[i] - tops[i - 1] >= 40, `${count} boxes in ${h} px overlap: ${tops}`);
    }
});

test("the figure counts what was added, from zero after it starts over; a result decided for the figure before is not counted on the new one", () => {
  const tally = new MadeTally();
  assert.deepEqual(tally.add(2.14), [0, 2.14]);
  const before = tally.epoch;
  assert.deepEqual(tally.add(-0.42, before).map((v) => Number(v.toFixed(2))), [2.14, 1.72]);
  tally.reset();
  assert.equal(tally.shown, 0);
  // a label that was still flying when the market changed
  assert.equal(tally.add(3.27, before), null);
  assert.equal(tally.shown, 0);
  assert.equal(tally.add(Number.NaN), null);
  assert.deepEqual(tally.add(1.05), [0, 1.05]);
});

test("the stack shows four labels, each for ten seconds, and every rank has its size and its paleness", () => {
  assert.equal(MADE.seen, 4);
  assert.equal(MADE.liveMs, 10_000);
  assert.equal(MADE.scale.length, MADE.seen);
  assert.equal(MADE.opacity.length, MADE.seen);
  for (let k = 1; k < MADE.seen; k += 1) assert.ok(MADE.scale[k] < MADE.scale[k - 1] && MADE.opacity[k] < MADE.opacity[k - 1]);
});

// The live desk, ZEC, 23.12: one order filled in two parts one after the other, and "+0.2 filled" and "+3.41 filled" stood in one
// place at the row of 693.08, neither readable until the first went out.
test("two parts of one order that land at one price have their labels on two lines, and a line is free again when its label has gone", () => {
  const live = [];
  const lasts = 4_200;
  const first = flightLabelTop(live, true, 300, 1_000, lasts);
  const second = flightLabelTop(live, true, 300, 1_400, lasts);
  const third = flightLabelTop(live, true, 300, 1_800, lasts);
  assert.equal(first, 300, "the first stands at its price");
  assert.equal(second - first, FLIGHT_LABEL_STEP, "the second a line lower");
  assert.equal(third - second, FLIGHT_LABEL_STEP, "the third one more");
  assert.ok(FLIGHT_LABEL_STEP >= 20, "a line is no lower than the label's own height (text-title, 16 px, with air)");
  // the other side of the book is another place, and so is a price some rows away; the next row is not (a row is under 30 px high)
  assert.equal(flightLabelTop(live, false, 300, 1_900, lasts), 300, "a sale at that price stands on its own side");
  assert.equal(flightLabelTop(live, true, 420, 1_900, lasts), 420, "a fill four rows away keeps its place");
  assert.equal(flightLabelTop([{ buy: true, top: 300, until: 9_000 }], true, 310, 2_000, lasts), 310 + FLIGHT_LABEL_STEP, "the next row's label does not stand over this one");
  // the first has gone: its line is taken again, and the list does not grow for ever
  const later = flightLabelTop(live, true, 300, 1_000 + lasts, lasts);
  assert.equal(later, 300);
  assert.ok(live.every((l) => l.until > 1_000 + lasts), "what has gone is not kept");
});

// LEDGER 35 (the site's audit, 23.12): on a stage 358 to 420 px wide the bots' cards, 150 px each, reached under the prices of the
// book, and the tags of the resting orders lay over the cards.
test("a stage too narrow for a bot's card beside the tags of its orders has no cards, and a tag is never wider than its room", () => {
  const a = FLIGHT_ACROSS;
  const card = a.cardInset + a.cardWidth;
  for (let width = 200; width <= 2600; width += 1) {
    const { cards, tagMax, from } = flightAcross(width);
    const book = width * a.bookLeft;
    // a tag hangs from `book - tagGap` to the left, `tagMax` at the most
    const tagLeft = book - a.tagGap - tagMax;
    assert.ok(tagMax >= 0 && tagLeft >= a.edge - 1, `${width}: a tag stays on the stage: ${tagLeft}`);
    if (cards) {
      assert.ok(card < book, `${width}: the card ends before the book`);
      assert.ok(tagLeft >= card + a.tagGap - 1, `${width}: a tag clear of the card: ${tagLeft} against ${card}`);
      assert.ok(tagMax >= FLIGHT_TAG_ROOM, `${width}: a tag beside a card has its least room: ${tagMax}`);
      assert.equal(from, card + 1, `${width}: a fill starts from its bot's card`);
    } else {
      assert.equal(from, a.cardInset, `${width}: with no card a fill starts from the edge`);
      // the cards go only where they would leave a tag less than its least room
      assert.ok(Math.floor(book - a.tagGap - card - a.tagGap) < FLIGHT_TAG_ROOM, `${width}: the cards were left out for a reason`);
    }
  }
  // the widths of the finding, and the first width with cards
  for (const width of [358, 390, 420, 600, 746]) assert.equal(flightAcross(width).cards, false, `${width}`);
  for (const width of [747, 855, 1034, 1440]) assert.equal(flightAcross(width).cards, true, `${width}`);
  assert.equal(flightAcross(358).tagMax, 132);
  // not measured yet: as a wide stage, with no limit set on a tag
  assert.deepEqual(flightAcross(0), { cards: true, tagMax: null, from: card + 1 });
});

// LEDGER 150 (the lead's decision, 23.12): the labels count each closing fill after its own fee and no entry fee, so their sum is
// larger than the bot's day by the entry fees. The figure they add up to says what it leaves out.
test("the head's figure says it is before entry fees, beside it and in its hint", () => {
  assert.equal(MADE_BEFORE, "before entry fees");
  assert.equal(madeCaption(true), "made while you watch");
  assert.equal(madeCaption(false), "made while you watch · simulated");
  assert.match(MADE_FEES, /fees of the fills that only opened are not in it/);
  assert.doesNotMatch(MADE_FEES, /after fees\b/);
});
