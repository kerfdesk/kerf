// Which tabs of the bottom panel the strip shows and which go to the More menu (src/bottomTabs.ts). No DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fitTabs, moreLabel, moreRowText, moreTitle } from "../src/bottomTabs.ts";

const slots = (widths) => widths.map((width, i) => ({ id: `t${i}`, width }));
const ids = (list) => list.map((slot) => slot.id);

test("all the tabs when they fit; otherwise the first ones that fit beside the More button, and always the tab that is chosen", () => {
  const all = slots([100, 100, 100, 100, 100]);
  assert.deepEqual(fitTabs(all, "t0", 500, 60), ids(all), "exactly the room there is is enough");
  assert.deepEqual(fitTabs(all, "t0", 600, 60), ids(all));
  assert.deepEqual(fitTabs(all, "t0", 459, 60), ["t0", "t1", "t2"], "the button takes 60 of the room: the fourth tab no longer fits");
  assert.deepEqual(fitTabs(all, "t0", 300, 60), ["t0", "t1"]);
  // the chosen tab is not at the front: it stays, and takes the room of a tab that came before it
  assert.deepEqual(fitTabs(all, "t4", 300, 60), ["t0", "t4"], "what is hidden is the tail and the chosen tab is in view");
  assert.deepEqual(fitTabs(all, "t2", 300, 60), ["t0", "t2"], "the chosen one first, then the first that fit in order");
  assert.deepEqual(fitTabs(all, "t2", 360, 60), ["t0", "t1", "t2"], "with room for one more tab it is the next in order");
  assert.deepEqual(fitTabs(all, "t3", 560, 60), ids(all));
});

test("the row ends at the first tab that does not fit: a narrow tab behind a wide one does not jump the queue", () => {
  const mixed = slots([100, 300, 40, 40]);
  assert.deepEqual(fitTabs(mixed, "t0", 260, 50), ["t0"], "the 40 px tabs wait behind the 300 px one");
  assert.deepEqual(fitTabs(mixed, "t3", 260, 50), ["t0", "t3"]);
});

test("a chosen tab wider than the room is shown anyway, and nothing in the strip is a tab that is not there", () => {
  assert.deepEqual(fitTabs(slots([200, 200]), "t1", 100, 50), ["t1"]);
  assert.deepEqual(fitTabs(slots([200, 200]), "nope", 250, 50), ["t0"], "a chosen tab that is not in the list changes nothing");
  assert.deepEqual(fitTabs([], "t0", 100, 50), []);
});

test("the More button counts the tabs in the menu and its tooltip names them with their counts; a row reads 'Rules 3'", () => {
  const rows = [
    { id: "scripts", label: "Scripts", count: null, hint: "a" },
    { id: "rules", label: "Rules", count: 3, hint: "b" },
    { id: "news", label: "News", count: 28, hint: "c" },
  ];
  assert.equal(moreLabel([]), "More");
  assert.equal(moreLabel(rows), "More 3");
  assert.equal(moreRowText(rows[0]), "Scripts");
  assert.equal(moreRowText(rows[1]), "Rules 3");
  assert.equal(moreTitle(rows), "More tabs: Scripts, Rules 3, News 28");
  assert.equal(moreTitle([]), "More tabs");
});
