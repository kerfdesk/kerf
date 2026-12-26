// The functions in sight (owner 21.12), the pure parts: the gallery's search by meaning, a "?" card for every panel and page with its three
// parts in at most sixty words and a section of the docs that exists, the small pictures of the layouts, and the layout's new name.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HELP_CARDS, helpOfKind, helpOfPage, helpWords } from "../src/helpCards.ts";
import { schemaBoxes } from "../src/layoutSchema.ts";
import { GALLERY_GROUPS, GALLERY_LINES, galleryGroups, gallerySearch } from "../src/panelGallery.ts";
import { AUTOMATION_PAGES, REVIEW_PAGES } from "../src/deskShell.ts";
import { DESK_LAYOUT_IDS, PANEL_KINDS, PANEL_TITLES, deskLayoutId, deskLayoutName, deskLayoutOfName, deskWorkspace } from "../src/workspaceTree.ts";

const title = (kind) => PANEL_TITLES[kind];
const line = (kind) => GALLERY_LINES[kind];
const all = GALLERY_GROUPS.flatMap((group) => group.kinds);

test("the gallery holds every panel once, in three groups; Radar and Pairs only with Labs on", () => {
  assert.deepEqual([...all].sort(), [...PANEL_KINDS].sort());
  assert.deepEqual(GALLERY_GROUPS.map((group) => group.title), ["Trade", "Read the flow", "Watch, automate, review"]);
  const off = galleryGroups(false).flatMap((group) => group.kinds);
  assert.equal(off.includes("radar") || off.includes("pairs"), false);
  assert.equal(off.length, 13);
  for (const kind of PANEL_KINDS) assert.ok(GALLERY_LINES[kind].length > 10, kind);
});

test("the gallery finds a panel by what it is for, not only by its name", () => {
  const first = (query) => gallerySearch(query, all, title, line)[0];
  assert.equal(first("funding"), "derivs");
  assert.equal(first("big orders"), "xray");
  assert.equal(first("ladder"), "dom");
  assert.equal(first("whales"), "xray");
  assert.equal(first("tpo"), "footprint");
  assert.equal(first("ticket"), "order");
  assert.equal(first("watchlist"), "markets");
  assert.equal(first("backtest"), "script");
  assert.equal(first("arbitrage"), "radar");
  assert.equal(first("Chart"), "chart");
  assert.deepEqual(gallerySearch("  ", all, title, line), all);
  assert.deepEqual(gallerySearch("zzzz", all, title, line), []);
});

test("every panel and every page has a \"?\" card: three parts that are not empty, at most sixty words, a section of the docs that exists", () => {
  const ids = new Set([...PANEL_KINDS.map((kind) => helpOfKind(kind, true)), ...PANEL_KINDS.map((kind) => helpOfKind(kind, false)), "cost", ...REVIEW_PAGES.map((p) => helpOfPage("review", p.id)), ...AUTOMATION_PAGES.map((p) => helpOfPage("automation", p.id)), helpOfPage("bots", "")]);
  assert.equal(helpOfKind("script", false), "replay");
  assert.equal(helpOfPage("review", "cost"), "review-cost");
  assert.equal(helpOfPage("review", "analytics"), "review-results");
  assert.equal(helpOfPage("review", "replay"), "review-replay");
  for (const id of ids) {
    const card = HELP_CARDS[id];
    assert.ok(card, `a card for ${id}`);
    for (const part of ["title", "shows", "read", "try"]) assert.ok(card[part].trim().length > 0, `${id}: ${part}`);
    assert.ok(helpWords(card) <= 60, `${id}: ${helpWords(card)} words`);
    const [file, anchor] = card.docs.split("#");
    const text = readFileSync(new URL(`../../docs/${file}`, import.meta.url), "utf8");
    if (anchor) {
      const anchors = [...text.matchAll(/^#{1,4} (.+)$/gm)].map((m) => m[1].toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-"));
      assert.ok(anchors.includes(anchor), `${id}: docs/${file} has #${anchor}`);
    }
  }
});

test("the small picture of a layout is its tree: the boxes inside the frame, one per stack, none over another", () => {
  for (const id of DESK_LAYOUT_IDS) {
    const boxes = schemaBoxes(deskWorkspace(id, "regular"), 52, 32, 2);
    // Clean is the chart and the order form alone (v1.3.1, the strip, part I): two boxes; every other layout has four stacks or more
    if (id === "clean") assert.deepEqual(boxes.map((box) => box.kind).sort(), ["chart", "order"], `clean: ${JSON.stringify(boxes)}`);
    else assert.ok(boxes.length >= 4, `${id}: ${boxes.length} boxes`);
    for (const box of boxes) assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.w <= 52 && box.y + box.h <= 32 && box.w >= 1 && box.h >= 1, `${id}: ${JSON.stringify(box)}`);
    for (const a of boxes) for (const b of boxes) if (a !== b) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${id}: ${JSON.stringify(a)} over ${JSON.stringify(b)}`);
  }
  const standard = schemaBoxes(deskWorkspace("standard", "regular"), 52, 32, 2).map((box) => box.kind).sort();
  assert.deepEqual(standard, ["chart", "dom", "order", "positions"]);
});

test("the default layout is Standard (Trading is the tab); a layout stored as \"Desk: Trading\" is read as Standard", () => {
  assert.equal(DESK_LAYOUT_IDS[0], "standard");
  assert.equal(deskLayoutName("Desk: Trading"), "Desk: Standard");
  assert.equal(deskLayoutName("My own"), "My own");
  assert.equal(deskLayoutName(null), null);
  assert.equal(deskLayoutOfName("Desk: Trading"), "standard");
  assert.equal(deskLayoutOfName("Desk: Standard"), "standard");
  assert.equal(deskLayoutOfName("Desk: Clean"), "clean");
  assert.equal(deskLayoutId("trading"), "standard");
  assert.equal(deskLayoutId("scalper"), "scalper");
  assert.equal(deskLayoutId("nope"), null);
});
