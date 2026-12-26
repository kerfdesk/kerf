// The rule of the ticket's position card (L-17): whole or not at all. Its measurement is in a browser (v131-ticket-card-whole-visual); the
// arithmetic is here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { boxLeast, regionLeast, wholeCardFits } from "../src/components/ticket/wholeCard.ts";

test("the card is drawn when what is above it, the gap and the card fit in the box", () => {
  // the 900 px window of the report: a box of 73 px, the card 52
  assert.equal(wholeCardFits(0, 52, 73), true, "alone it fits");
  assert.equal(wholeCardFits(20, 52, 73), false, "under the line of a finished task (20 + 8 + 52 = 80) it does not: it is not drawn");
  assert.equal(wholeCardFits(72, 52, 73), false, "nor under the task's card");
  assert.equal(wholeCardFits(72, 52, 253), true, "a tall window has the room");
  assert.equal(wholeCardFits(13, 52, 73), true, "to the pixel: 13 + 8 + 52 = 73");
  assert.equal(wholeCardFits(13.4, 52, 73), true, "half a pixel of slack for a zoom that is not 100 %");
  assert.equal(wholeCardFits(14, 52, 73), false);
});

test("a card that could never fit is a list: it is drawn and the box scrolls; nothing to measure hides nothing", () => {
  assert.equal(wholeCardFits(0, 140, 73), true, "a market with many resting orders");
  assert.equal(wholeCardFits(72, 140, 73), true);
  assert.equal(wholeCardFits(72, 0, 73), true, "a card not measured yet");
  assert.equal(wholeCardFits(72, 52, 0), true, "a box not laid out yet");
});

test("a card taller than a box that is low for now is no list: it is not drawn until the box is as high as the card", () => {
  assert.equal(wholeCardFits(34, 58, 55), false, "1600x900, text 15: it was drawn, and cut");
  assert.equal(wholeCardFits(0, 58, 55), false);
  assert.equal(wholeCardFits(0, 58, 58), true);
});

test("the tasks take room from the form, a position alone takes none", () => {
  assert.equal(regionLeast(0), 0, "a position alone, or nothing");
  assert.equal(regionLeast(26), 32, "the line of the finished tasks");
  assert.equal(regionLeast(72), 78, "a task's card");
  assert.equal(regionLeast(400), 78, "a list scrolls");
});

test("the box keeps what it shows and no more, up to 72 px: the rest is the form's", () => {
  assert.equal(boxLeast(0, 0), 0, "nothing works and there is no position");
  assert.equal(boxLeast(30, 0), 30, "the line of the finished tasks (1280x720, 23.12)");
  assert.equal(boxLeast(72, 0), 72);
  assert.equal(boxLeast(400, 0), 72, "a list scrolls");
  assert.equal(boxLeast(0, 52), 52, "a position alone");
  assert.equal(boxLeast(30, 52), 30, "a card with no room for it is not waited for");
  assert.equal(boxLeast(0, 140), 72, "a market with many resting orders");
});
