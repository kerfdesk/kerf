// No raw colour in the desk's source. Every colour is a design token (src/theme/tokens.css) and code reads it through src/theme/theme.ts, so that
// a theme (a later brief) changes the whole look and nothing keeps a colour of its own. This test walks ui/src (ts, tsx, css) and tailwind.config.js
// outside ui/src/theme/ and fails with file:line on:
//   - a hex colour (#rgb, #rrggbb, #rrggbbaa) in code, a string or a stylesheet;
//   - rgb( / rgba( / hsl( / hsla( with numbers (rgb(var(--k-bid)) is how a token is written in CSS and is fine);
//   - a CSS colour name where a colour goes (color: red, fillStyle = "white", fill="black");
//   - a class of Tailwind's own palette (text-white, bg-slate-800): this desk's palette is the tokens', so such a class makes no style;
//   - a read of a token (theme.color / rgba / channels) that runs when the module loads: it would keep the first paint's colours through a
//     theme change. Read in a function, or use theme.palette / theme.memo (a getter, a function and an arrow are all "later").
// A literal that must stay is listed in ALLOW with the reason; an entry that no longer matches anything fails the test too, so the list cannot rot.
//
// To clear a failure caused by a merge: `node scripts/tokenize-colors.mjs --write` maps what it can.

import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { ALLOW } from "../scripts/kept-literals.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export { ALLOW };

const NAMES = new Set(
  "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen".split(" "),
);
const COLOR_PROPS = /^(?:color|fill|stroke|background|backgroundColor|borderColor|outlineColor|textColor|caretColor|accentColor|stopColor|floodColor|lightingColor|upColor|downColor|wickUpColor|wickDownColor|borderUpColor|borderDownColor|separatorColor|labelBackgroundColor|fillStyle|strokeStyle|shadowColor)$/;
const CSS_COLOR_PROPS = /(?:^|[;{\s])(?:color|background|background-color|border|border-(?:top|right|bottom|left)(?:-color)?|border-color|outline|outline-color|fill|stroke|caret-color|accent-color|text-decoration-color|box-shadow|text-shadow)\s*:\s*([^;}]*)/gi;
// Tailwind's own palette: a family with a shade, or white / black as a colour of a utility
const PALETTE_CLASS = /(?<![\w-])(?:bg|text|border(?:-[trblxy])?|ring|ring-offset|outline|fill|stroke|from|via|to|divide|placeholder|caret|accent|decoration)-(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|white|black)(?![\w-])/g;
// a three-digit hex after a space is a colour in a stylesheet and a number in prose ("error #185"): only the stylesheet counts it
const HEX = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6})(?![0-9a-zA-Z_])|(?:^|[_:(,[=])#(?:[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-zA-Z_-])/g;
const HEX_CSS = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6})(?![0-9a-zA-Z_])|(?:^|[\s_:(,[=])#(?:[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-zA-Z_-])/g;
const FUNCTION = /\b(?:rgba?|hsla?)\(\s*(?:\$\{|[\d.])/g;

function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else if (/\.(ts|tsx|css)$/.test(name)) out.push(full);
  }
  return out;
}

const rel = (file) => path.relative(UI, file).replace(/\\/g, "/");

/** Every literal text of a source file: [{ text, line }] of what is a string (or a template's text) and, for css, of the stylesheet with comments blanked. */
function textsOf(file, source) {
  const out = [];
  if (file.endsWith(".css")) {
    const blank = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
    blank.split("\n").forEach((line, i) => out.push({ text: line, line: i + 1, css: true }));
    return out;
  }
  const tsx = file.endsWith(".tsx");
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, tsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      // a template's head is text up to a ${}: an rgba( that ends there takes its numbers from the expression
      out.push({ text: ts.isTemplateHead(node) || ts.isTemplateMiddle(node) ? `${node.text}\${` : node.text, line: lineOf(node), node });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** The property or attribute a string literal is the value of, by name ("" when it is not one). */
function ownerName(node) {
  const p = node?.parent;
  if (!p) return "";
  if ((ts.isPropertyAssignment(p) || ts.isJsxAttribute(p)) && (p.initializer === node || p.initializer?.expression === node)) return (p.name.text ?? p.name.getText()) || "";
  if (ts.isJsxExpression(p) && ts.isJsxAttribute(p.parent)) return p.parent.name.getText();
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === node && ts.isPropertyAccessExpression(p.left)) return p.left.name.text;
  return "";
}

function rawColorHits(file, source) {
  const hits = [];
  const add = (line, text, why) => hits.push({ file: rel(file), line, text, why });
  for (const piece of textsOf(file, source)) {
    const text = piece.text;
    for (const m of text.matchAll(piece.css ? HEX_CSS : HEX)) add(piece.line, m[0].trim().replace(/^[_:(,[=]/, ""), "hex colour");
    for (const m of text.matchAll(FUNCTION)) add(piece.line, m[0], "rgb()/hsl() with numbers (a token is rgb(var(--k-name)))");
    for (const m of text.matchAll(PALETTE_CLASS)) add(piece.line, m[0], "a class of Tailwind's own palette (the desk's palette is the tokens')");
    if (piece.css) {
      for (const m of text.matchAll(CSS_COLOR_PROPS)) {
        for (const word of m[1].split(/[\s,()/]+/)) if (NAMES.has(word.toLowerCase())) add(piece.line, word, "CSS colour name");
      }
    } else {
      const owner = ownerName(piece.node);
      if (COLOR_PROPS.test(owner) && NAMES.has(piece.text.trim().toLowerCase())) add(piece.line, piece.text, `CSS colour name as ${owner}`);
      for (const m of piece.text.matchAll(CSS_COLOR_PROPS)) for (const word of m[1].split(/[\s,()/]+/)) if (NAMES.has(word.toLowerCase())) add(piece.line, word, "CSS colour name in an inline style");
    }
  }
  return hits;
}

const READS = new Set(["color", "rgba", "channels"]);
const LATER = (node) => ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node) || ts.isConstructorDeclaration(node);

/** Reads of a token that run when the module loads: [{ line, text }]. */
function moduleLevelReads(file, source) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out = [];
  const visit = (node, later) => {
    const now = later || LATER(node) || (ts.isPropertyDeclaration(node) && !node.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword));
    if (!later && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "theme" && READS.has(node.expression.name.text)) {
      // a class's instance field is made when the object is, not when the module loads
      let inInstance = false;
      for (let p = node.parent; p; p = p.parent) if (ts.isPropertyDeclaration(p) && !p.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)) inInstance = true;
      if (!inInstance) out.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, text: node.getText(sf).slice(0, 80) });
    }
    ts.forEachChild(node, (child) => visit(child, now));
  };
  visit(sf, false);
  return out;
}

function sources() {
  const files = listFiles(path.join(UI, "src")).filter((f) => !rel(f).startsWith("src/theme/"));
  files.push(path.join(UI, "tailwind.config.js"));
  return files;
}

test("no raw colour in the desk's source: every colour is a token (src/theme/tokens.css), read through src/theme/theme.ts", () => {
  const used = new Set();
  const failures = [];
  for (const file of sources()) {
    const source = readFileSync(file, "utf8");
    // tailwind.config.js is plain JS: read as TS (a string and a comment are the same there)
    const name = file.endsWith(".js") ? `${file}.ts` : file;
    for (const hit of rawColorHits(name, source)) {
      const entry = ALLOW.find((a) => a.file === hit.file && a.text === hit.text);
      if (entry) used.add(entry);
      else failures.push(`${hit.file.replace(/\.js\.ts$/, ".js")}:${hit.line}: ${hit.text}  (${hit.why})`);
    }
  }
  assert.deepEqual(failures, [], `raw colours (map them with: node scripts/tokenize-colors.mjs --write, or add a token to src/theme/tokens.css):\n  ${failures.slice(0, 60).join("\n  ")}`);
  const stale = ALLOW.filter((a) => !used.has(a)).map((a) => `${a.file} ${a.text}`);
  assert.deepEqual(stale, [], "an allow-list entry matches nothing any more: remove it from ALLOW");
});

test("no token is read when a module loads (a theme would not reach it): read in a function, or use theme.palette / theme.memo", () => {
  const failures = [];
  for (const file of sources().filter((f) => /\.tsx?$/.test(f))) {
    for (const hit of moduleLevelReads(file, readFileSync(file, "utf8"))) failures.push(`${rel(file)}:${hit.line}: ${hit.text}`);
  }
  assert.deepEqual(failures, [], `module-level reads of a token:\n  ${failures.join("\n  ")}`);
});

test("the linter itself: what it must catch, it catches", () => {
  const check = (name, source) => rawColorHits(name, source).map((h) => h.text).sort();
  assert.deepEqual(check("a.ts", 'const a = "#10b981"; const b = "rgba(1,2,3,0.5)"; const c = `rgba(${x},0.5)`;'), ["#10b981", "rgba(1", "rgba(${"].sort());
  assert.deepEqual(check("a.ts", 'const k = "bg-slate-800 text-white shadow-[inset_0_0_0_1px_#38bdf8]";'), ["#38bdf8", "bg-slate-800", "text-white"]);
  assert.deepEqual(check("a.ts", 'ctx.fillStyle = "white"; const o = { color: "red" };'), ["red", "white"]);
  assert.deepEqual(check("a.css", ".a { color: red; background: rgb(var(--k-bid) / 0.2); border: 1px solid #fff; }"), ["#fff", "red"]);
  // what it must leave alone: a token, prose with a number sign, a comment, a colour name that is a word
  assert.deepEqual(check("a.ts", 'const a = "rgb(var(--k-bid) / 0.2)"; // #10b981 in a comment\nconst b = "error #185"; const c = { color: "blue" === x };'), []);
  assert.deepEqual(check("a.css", "/* #10b981 */ .a { color: rgb(var(--k-fg)); }"), []);
  assert.equal(moduleLevelReads("a.ts", 'import { theme } from "./theme";\nconst A = theme.color("bid");\nconst B = () => theme.color("ask");\nconst C = { get d() { return theme.rgba("bid", 1); } };\nclass K { x = theme.color("bid"); static y = theme.color("ask"); }').map((h) => h.line).join(","), "2,5");
});
