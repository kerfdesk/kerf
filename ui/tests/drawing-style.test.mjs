import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDrawings, parseDrawings } from "../src/drawings.ts";
import { BASE_STYLE, EMPTY_BOOK, MAX_TEMPLATES, cleanStyle, dashArray, findTemplate, formatBook, fullStyle, parseBook, parseStyle, removeTemplate, resolveStyle, saveTemplate, setDefault, templateNameProblem, toolStyle } from "../src/drawingStyle.ts";

const red = { color: "#aabbcc", width: 3, dash: "dashed", label: false };

test("a style keeps only what is a style: a color as six hex digits, a width of the four, a dash of the three, a label that is true or false", () => {
  assert.deepEqual(parseStyle({ color: "#AABBCC", width: 3, dash: "dotted", label: false, other: 1 }), { color: "#aabbcc", width: 3, dash: "dotted", label: false });
  assert.deepEqual(parseStyle({ color: "red", width: 9, dash: "zigzag", label: "yes" }), null, "nothing in it is a style");
  assert.deepEqual(parseStyle({ color: "#123456", width: 9 }), { color: "#123456" });
  assert.equal(parseStyle(null), null);
  assert.equal(parseStyle([1]), null);
  assert.deepEqual(cleanStyle({ label: false, color: "#abcdef" }), { color: "#abcdef", label: false });
  assert.equal(cleanStyle({}), undefined);
  assert.equal(cleanStyle(undefined), undefined);
});

test("a drawing looks like its own choices over what its tool starts from", () => {
  assert.deepEqual(resolveStyle("trend", undefined), BASE_STYLE);
  assert.equal(resolveStyle("fib", undefined).color, "#c9aa7c", "a retracement starts sand");
  assert.deepEqual(resolveStyle("trend", { width: 2 }), { ...BASE_STYLE, width: 2 });
  // the user's default for a tool is what its drawings start from; a drawing's own choice still wins
  const book = setDefault(EMPTY_BOOK, "trend", red);
  assert.deepEqual(toolStyle("trend", book), red);
  assert.deepEqual(resolveStyle("trend", undefined, book), red);
  assert.deepEqual(resolveStyle("trend", { width: 1 }, book), { ...red, width: 1 });
  assert.deepEqual(toolStyle("rect", book), fullStyle(undefined, BASE_STYLE), "another tool is as it was");
  assert.deepEqual(setDefault(book, "trend", null).defaults, {}, "back to the tool's own look");
});

test("templates are named, replaced by the same name whatever its letter case, removed and at most twelve", () => {
  let book = saveTemplate(EMPTY_BOOK, "Thin dotted", { ...red, dash: "dotted" });
  book = saveTemplate(book, "Heavy", { color: "#e2e8f0", width: 4, dash: "solid", label: true });
  assert.deepEqual(
    book.templates.map((template) => template.name),
    ["Thin dotted", "Heavy"],
  );
  assert.equal(findTemplate(book, "heavy").style.width, 4);
  book = saveTemplate(book, "  THIN DOTTED ", red);
  assert.equal(book.templates.length, 2);
  assert.equal(findTemplate(book, "thin dotted").style.dash, "dashed");
  assert.equal(removeTemplate(book, "HEAVY").templates.length, 1);
  assert.equal(removeTemplate(book, "nothing").templates.length, 2);
  let many = EMPTY_BOOK;
  for (let i = 0; i < MAX_TEMPLATES + 3; i += 1) many = saveTemplate(many, `t${i}`, red);
  assert.equal(many.templates.length, MAX_TEMPLATES);
  assert.equal(many.templates[0].name, "t3", "the oldest go first");
  assert.equal(templateNameProblem(""), "give the template a name");
  assert.match(templateNameProblem("x".repeat(30)), /at most 24/);
  assert.equal(templateNameProblem("Wide channel"), null);
});

test("the templates and the defaults are kept as text and read back; what is not either is left out", () => {
  let book = saveTemplate(EMPTY_BOOK, "Mine", red);
  book = setDefault(book, "fib", { ...red, label: true });
  const text = formatBook(book);
  assert.deepEqual(parseBook(text), book);
  assert.equal(formatBook(EMPTY_BOOK), "");
  assert.equal(parseBook(""), EMPTY_BOOK);
  assert.equal(parseBook("{no"), EMPTY_BOOK);
  assert.equal(parseBook("[1]"), EMPTY_BOOK);
  const odd = parseBook(JSON.stringify({ templates: [{ name: "", style: red }, { name: "ok", style: red }, { name: "ok", style: {} }, { name: "Ok", style: red }, 7], defaults: { fib: red, circle: red, trend: { color: "nope" } } }));
  assert.deepEqual(
    odd.templates.map((template) => template.name),
    ["ok"],
  );
  assert.deepEqual(Object.keys(odd.defaults), ["fib"]);
});

test("a dash is a pattern of the canvas: none for a solid line, longer with the width", () => {
  assert.deepEqual(dashArray("solid", 2), []);
  assert.deepEqual(dashArray("dashed", 1), [7, 4]);
  assert.deepEqual(dashArray("dotted", 2), [1, 4]);
});

test("a drawing's own style is stored with it and comes back; one that says nothing real is stored without", () => {
  const stored = [
    { id: "a", kind: "trend", a: { t: 1, px: 1 }, b: { t: 2, px: 2 }, style: { color: "#112233", width: 2 }, extend: "right" },
    { id: "b", kind: "trend", a: { t: 1, px: 1 }, b: { t: 2, px: 2 }, style: { color: "blue" } },
  ];
  const back = parseDrawings(formatDrawings(stored));
  assert.deepEqual(back[0].style, { color: "#112233", width: 2 });
  assert.equal(back[0].extend, "right");
  assert.equal("style" in back[1], false);
  assert.equal("extend" in back[1], false);
});
