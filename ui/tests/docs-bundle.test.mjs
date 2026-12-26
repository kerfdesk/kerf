// The docs as one PDF and one zip (scripts/docs-bundle.mjs): the Markdown it reads, the links of every chapter, the archive, the release that carries both.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import zlib from "node:zlib";
import { book, chapterFiles, nameCreator, page, pdfLinks, slugOf, toHtml, versionOf, zip } from "../../scripts/docs-bundle.mjs";

const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
const { chapters, bad } = book();
const html = page({ chapters, version: versionOf(), date: new Date("2026-12-23T00:00:00Z") });

test("every file of docs/ is a chapter, the README's order first; every link leads somewhere", () => {
  const files = readdirSync(new URL("../../docs/", import.meta.url)).filter((name) => name.endsWith(".md") && name !== "README.md");
  assert.deepEqual([...chapterFiles()].sort(), files.sort());
  assert.deepEqual(chapterFiles().slice(0, 2), ["overview.md", "getting-started.md"]);
  assert.deepEqual(bad, []);
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, "no name twice");
  const lost = [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]).filter((id) => !ids.includes(id));
  assert.deepEqual(lost, [], "a link inside has its place");
  assert.ok([...html.matchAll(/href="([^"#][^"]*)"/g)].every((m) => /^(https?|mailto):/.test(m[1])), "the rest go to the web");
});

test("a link that leads nowhere is found", () => {
  assert.equal(slugOf("What's new: `a_b` & *more*"), "whats-new-a_b--more");
  const seen = new Map();
  assert.deepEqual([slugOf("Same", seen), slugOf("Same", seen)], ["same", "same-1"]);
});

test("nothing of a chapter is lost: its tables, code blocks and list items are all on the page", () => {
  for (const { file, html: chapter } of chapters) {
    const source = read(`docs/${file}`).replace(/\r/g, "");
    const count = (re, text) => (text.match(re) ?? []).length;
    const bare = source.replace(/^(\s*)(```+)[^\n]*\n[\s\S]*?\n\s*\2[ \t]*$/gm, "");
    assert.equal(count(/<pre>/g, chapter), count(/^\s*```/gm, source) / 2, `${file}: code blocks`);
    assert.equal(count(/<li>/g, chapter), count(/^\s*([-*]|\d+[.)])\s+\S/gm, bare), `${file}: list items`);
    assert.equal(count(/<table>/g, chapter), count(/^\s*\|?\s*:?-{2,}:?\s*\|[\s|:-]*$/gm, bare), `${file}: tables`);
    const words = chapter.replace(/<(pre|code)>[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, "");
    assert.doesNotMatch(words, /\]\(|^#{1,6} |\*\*|```/m, `${file}: no Markdown left in the words`);
  }
});

test("the Markdown the docs use", () => {
  assert.equal(toHtml("a **b** `c|d *e*` <https://x.y> [f](g.md)", { link: (t) => `#${t}` }), '<p>a <strong>b</strong> <code>c|d *e*</code> <a href="https://x.y">https://x.y</a> <a href="#g.md">f</a></p>');
  assert.equal(toHtml("- a\n  b\n  - c\n- d"), "<ul><li>a\nb\n<ul><li>c</li></ul></li><li>d</li></ul>");
  assert.equal(toHtml("| a | b |\n| --- | --- |\n| `x|y` | 1 \\| 2 |"), "<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td><code>x|y</code></td><td>1 | 2</td></tr></tbody></table>");
  assert.equal(toHtml("```sh\na <b>\n\n  c\n```"), "<pre><code>a &lt;b&gt;\n\n  c</code></pre>");
});

test("the zip holds the files as they are, the same bytes each time", () => {
  const date = new Date("2026-12-23T10:20:30Z");
  const entries = [["kerf-docs/a.md", Buffer.from("alpha ".repeat(50))], ["kerf-docs/b.md", Buffer.from("beta")]];
  const bytes = zip(entries, date);
  assert.deepEqual(zip(entries, date), bytes);
  const size = bytes.readUInt32LE(18);
  const name = bytes.readUInt16LE(26);
  assert.equal(bytes.subarray(30, 30 + name).toString(), "kerf-docs/a.md");
  assert.deepEqual(zlib.inflateRawSync(bytes.subarray(30 + name, 30 + name + size)), entries[0][1]);
  assert.equal(bytes.readUInt16LE(bytes.length - 12), 2, "two files in its index");
});

test("the first page says the version and the day; the release carries both files, summed and attested", () => {
  assert.ok(html.includes(`Version ${versionOf()}`) && html.includes("23 December 2026"));
  const flow = read(".github/workflows/release.yml").replace(/\r/g, "");
  assert.match(flow, /node scripts\/docs-bundle\.mjs dist\/docs/);
  assert.match(flow, /needs: \[build, docs\]/);
  assert.match(flow, /subject-path: dist\/docs\/\*/);
  assert.deepEqual(pdfLinks(Buffer.from("/Subtype /Link /Dest /a /Subtype /Link /A <</S /URI /URI (https://x)>>")), { links: 2, out: 1, inside: 1, files: 0 });
});

test("the properties of the PDF name KERF, and the file keeps its length", () => {
  const was = Buffer.from("<</Title (KERF 1.3.0 documentation)\n/Creator (Mozilla/5.0 \\(X11; Linux\\) Chrome/159)\n/Producer (Skia/PDF)>>", "latin1");
  const now = nameCreator(was);
  assert.equal(now.length, was.length);
  assert.match(now.toString("latin1"), /^<<\/Title \(KERF 1\.3\.0 documentation\)\n\/Creator \(KERF\) +\n\/Producer \(Skia\/PDF\)>>$/);
});
