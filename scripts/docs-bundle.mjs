// The documentation as two files of a release: kerf-docs.pdf (every docs/*.md in one document, its links leading inside it) and kerf-docs.zip (the same
// files as they are). The names carry no version, so `releases/latest/download/kerf-docs.pdf` never changes; the version and the date are on the first page.
//
//   node scripts/docs-bundle.mjs [out]            writes both into `out` (dist/docs)
//   node scripts/docs-bundle.mjs --html <file>    the one HTML page alone, for a look at it
//
// The order of the chapters is the order docs/README.md lists them in. A link to a docs file or to a heading that is not there stops the build. A link to
// a file outside docs/ goes to the repository. No dependencies: the Markdown the docs use is read here, the PDF is printed by the system's Chrome
// (CHROME_PATH, else the usual places; ui/tests/browser.mjs).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCS = path.join(ROOT, "docs");
const REPO = "https://github.com/kerfdesk/kerf";

const escapeHtml = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const chapterOf = (file) => path.basename(file, ".md").toLowerCase();

/** The words of a heading or a cell without their marks. */
const plain = (text) => text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/`([^`]*)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/(^|[^*\w])\*([^*]+)\*/g, "$1$2").replace(/\\([^\w\s])/g, "$1");

/** The anchor GitHub gives a heading; `seen` counts the ones of the file, for the -1, -2 of a repeat. */
export function slugOf(heading, seen = new Map()) {
  const base = plain(heading).trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
  const n = seen.get(base) ?? 0;
  seen.set(base, n + 1);
  return n ? `${base}-${n}` : base;
}

/** Marks inside a line: code, links, bold, italic, bare <https://...>. `link(target)` gives the address a link gets. */
export function inline(text, link) {
  const kept = [];
  const keep = (html) => `\u0000${kept.push(html) - 1}\u0000`;
  let out = text.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, __, code) => keep(`<code>${escapeHtml(code.replace(/\s+/g, " ").replace(/^ (?=`)|(?<=`) $/g, ""))}</code>`));
  out = out.replace(/\\([!-/:-@[-`{-~])/g, (_, ch) => keep(escapeHtml(ch)));
  out = out.replace(/<(https?:\/\/[^>\s]+)>/g, (_, url) => keep(`<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`));
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt) => keep(escapeHtml(alt)));
  out = out.replace(/\[((?:[^\][]|\[[^\]]*\])*)\]\(([^)\s]+)\)/g, (_, words, target) => `${keep(`<a href="${escapeHtml(link(target))}">`)}${words}${keep("</a>")}`);
  out = escapeHtml(out);
  out = out.replace(/\*\*([\s\S]+?)\*\*/g, "<strong>$1</strong>").replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*(?![*\w])/g, "$1<em>$2</em>").replace(/(^|[\s(])_(?!\s)([^_]+?)_(?=[\s).,;:]|$)/g, "$1<em>$2</em>");
  // eslint-disable-next-line no-control-regex
  while (/\u0000\d+\u0000/.test(out)) out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
  return out;
}

const cellsOf = (line) => {
  const cells = [""];
  let code = false;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "\\" && line[i + 1] === "|") cells[cells.length - 1] += line[(i += 1)];
    else if (line[i] === "|" && !code) cells.push("");
    else {
      if (line[i] === "`") code = !code;
      cells[cells.length - 1] += line[i];
    }
  }
  if (cells[0].trim() === "") cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.map((cell) => cell.trim());
};
const RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const indentOf = (line) => line.match(/^\s*/)[0].length;

/** One Markdown text to HTML. `heading(level, words)` gives the id of a heading, `link(target)` the address of a link. */
export function toHtml(markdown, { heading = () => "", link = (target) => target } = {}) {
  const say = (text) => inline(text, link);
  const blocks = (lines) => {
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === "") {
        i += 1;
        continue;
      }
      const fence = line.match(/^(\s*)(```+|~~~+)/);
      if (fence) {
        const body = [];
        for (i += 1; i < lines.length && !lines[i].trim().startsWith(fence[2]); i += 1) body.push(lines[i].slice(Math.min(fence[1].length, indentOf(lines[i]))));
        i += 1;
        out.push(`<pre><code>${escapeHtml(body.join("\n"))}</code></pre>`);
        continue;
      }
      const head = line.match(/^(#{1,6})\s+(.*?)\s*#*$/);
      if (head) {
        const id = heading(head[1].length, head[2]);
        out.push(`<h${head[1].length}${id ? ` id="${id}"` : ""}>${say(head[2])}</h${head[1].length}>`);
        i += 1;
        continue;
      }
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        out.push("<hr>");
        i += 1;
        continue;
      }
      // the fold of a page has nothing to fold on paper: its summary is a line, its content follows
      if (/^\s*<\/?details>\s*$/.test(line)) {
        i += 1;
        continue;
      }
      const summary = line.match(/^\s*<summary>(.*)<\/summary>\s*$/);
      if (summary) {
        out.push(`<p class="fold">${say(summary[1])}</p>`);
        i += 1;
        continue;
      }
      if (line.includes("|") && lines[i + 1] !== undefined && lines[i + 1].includes("|") && RULE.test(lines[i + 1])) {
        const names = cellsOf(line);
        const rows = [];
        for (i += 2; i < lines.length && lines[i].includes("|") && lines[i].trim() !== ""; i += 1) rows.push(cellsOf(lines[i]));
        const row = (cells, tag) => `<tr>${names.map((_, n) => `<${tag}>${say(cells[n] ?? "")}</${tag}>`).join("")}</tr>`;
        out.push(`<table><thead>${row(names, "th")}</thead><tbody>${rows.map((cells) => row(cells, "td")).join("")}</tbody></table>`);
        continue;
      }
      if (/^\s*>/.test(line)) {
        const body = [];
        for (; i < lines.length && /^\s*>/.test(lines[i]); i += 1) body.push(lines[i].replace(/^\s*>\s?/, ""));
        out.push(`<blockquote>${blocks(body)}</blockquote>`);
        continue;
      }
      const item = line.match(ITEM);
      if (item) {
        const base = item[1].length;
        const ordered = /\d/.test(item[2]);
        const items = [];
        let loose = false;
        while (i < lines.length) {
          const next = lines[i].match(ITEM);
          if (!next || next[1].length !== base || /\d/.test(next[2]) !== ordered) break;
          const body = [next[3]];
          const inner = next[0].length - next[3].length;
          for (i += 1; i < lines.length; i += 1) {
            if (lines[i].trim() === "") {
              // a blank line inside the item: it goes on only if what follows is indented under it
              const after = lines.slice(i + 1).find((l) => l.trim() !== "");
              if (after === undefined || indentOf(after) <= base) break;
              body.push("");
              continue;
            }
            const deeper = indentOf(lines[i]) > base;
            const lazy = !deeper && body[body.length - 1] !== "" && !ITEM.test(lines[i]) && !/^(#|\s*```|\s*>|\s*\|)/.test(lines[i]);
            if (!deeper && !lazy) break;
            body.push(lines[i].slice(Math.min(inner, indentOf(lines[i]))));
          }
          items.push(body);
          const rest = lines.slice(i);
          const ahead = rest.findIndex((l) => l.trim() !== "");
          const again = ahead > 0 ? rest[ahead].match(ITEM) : null;
          if (again && again[1].length === base && /\d/.test(again[2]) === ordered) {
            loose = true;
            i += ahead;
          }
        }
        const tag = ordered ? "ol" : "ul";
        const start = ordered && parseInt(item[2], 10) !== 1 ? ` start="${parseInt(item[2], 10)}"` : "";
        out.push(`<${tag}${start}>${items.map((body) => `<li>${loose || body.includes("") ? blocks(body) : blocks(body).replace(/^<p>([\s\S]*?)<\/p>/, "$1")}</li>`).join("")}</${tag}>`);
        continue;
      }
      const words = [];
      for (; i < lines.length && lines[i].trim() !== "" && !/^(#{1,6}\s|\s*```|\s*>)/.test(lines[i]) && !(words.length > 0 && ITEM.test(lines[i])) && !/^\s*<\/?(details|summary)/.test(lines[i]); i += 1) {
        if (words.length > 0 && lines[i].includes("|") && RULE.test(lines[i + 1] ?? "") && (lines[i + 1] ?? "").includes("|")) break;
        words.push(lines[i].trim());
      }
      out.push(`<p>${say(words.join("\n"))}</p>`);
    }
    return out.join("\n");
  };
  return blocks(markdown.replace(/\r\n/g, "\n").replace(/<!--[\s\S]*?-->/g, "").split("\n"));
}

/** The files of docs/ in the order its README names them; what it does not name comes last. The README is the way in on GitHub, not a chapter. */
export function chapterFiles(dir = DOCS) {
  const all = fs.readdirSync(dir).filter((name) => name.endsWith(".md") && name !== "README.md").sort();
  const readme = fs.readFileSync(path.join(dir, "README.md"), "utf8");
  const named = [...readme.matchAll(/^- \[[^\]]*\]\(([\w-]+\.md)\)/gm)].map((m) => m[1]).filter((name) => all.includes(name));
  return [...new Set([...named, ...all])];
}

export const versionOf = (root = ROOT) => fs.readFileSync(path.join(root, "Cargo.toml"), "utf8").match(/^version = "([^"]+)"/m)[1];

/** The day of the commit the docs are built from, or of SOURCE_DATE_EPOCH: a second build of the same commit says the same day. */
function dateOf() {
  const epoch = process.env.SOURCE_DATE_EPOCH;
  let ms = epoch ? Number(epoch) * 1000 : NaN;
  if (!Number.isFinite(ms)) {
    try {
      ms = Number(execFileSync("git", ["log", "-1", "--format=%ct"], { cwd: ROOT, encoding: "utf8" })) * 1000;
    } catch {
      ms = Date.now();
    }
  }
  return new Date(ms);
}

/** Every chapter as HTML with its table of contents, and every link that leads nowhere. */
export function book({ dir = DOCS, version = versionOf() } = {}) {
  const files = chapterFiles(dir);
  const anchors = new Map();
  const headings = new Map();
  for (const file of files) {
    const seen = new Map();
    const list = [];
    toHtml(fs.readFileSync(path.join(dir, file), "utf8"), { heading: (level, words) => (list.push({ level, words: plain(words), slug: slugOf(words, seen) }), "") });
    headings.set(file, list);
    anchors.set(file, new Set(list.map((h) => h.slug)));
  }
  const bad = [];
  const linkFrom = (file) => (target) => {
    if (/^[a-z][a-z+.-]*:/i.test(target)) return target;
    const [name, anchor = ""] = target.split("#");
    const inside = name === "" ? file : path.posix.normalize(name);
    if (inside === "README.md") return "#contents";
    if (files.includes(inside)) {
      if (anchor && !anchors.get(inside).has(anchor)) bad.push(`${file}: ${target}`);
      return `#${chapterOf(inside)}${anchor ? `--${anchor}` : ""}`;
    }
    const where = path.posix.normalize(path.posix.join("docs", name));
    if (!fs.existsSync(path.resolve(dir, name))) bad.push(`${file}: ${target}`);
    return `${REPO}/blob/v${version}/${where}${anchor ? `#${anchor}` : ""}`;
  };
  const chapters = files.map((file) => {
    const id = chapterOf(file);
    const seen = new Map();
    let first = true;
    const html = toHtml(fs.readFileSync(path.join(dir, file), "utf8"), {
      link: linkFrom(file),
      heading: (_, words) => {
        const slug = slugOf(words, seen);
        // the title of the file is the start of its chapter
        const own = first ? id : `${id}--${slug}`;
        first = false;
        return own;
      },
    });
    const list = headings.get(file);
    // the title's own anchor is a second name of the chapter's start
    return { file, id, title: list[0]?.words ?? id, sections: list.slice(1).filter((h) => h.level === 2), html: `<a id="${id}--${list[0]?.slug ?? ""}"></a>${html}` };
  });
  return { chapters, bad };
}

// in the page itself: a page opened from a file may not read a font beside it
const fontUrl = (name) => `data:font/woff2;base64,${fs.readFileSync(path.join(ROOT, "ui/src/assets/fonts", name)).toString("base64")}`;

const CSS = () => `
@font-face { font-family: "Inter"; src: url("${fontUrl("inter-latin-wght-normal.woff2")}") format("woff2"); font-weight: 100 900; }
@font-face { font-family: "Inter"; src: url("${fontUrl("inter-latin-ext-wght-normal.woff2")}") format("woff2"); font-weight: 100 900; unicode-range: U+0100-02FF, U+1E00-1EFF; }
@font-face { font-family: "JetBrains Mono"; src: url("${fontUrl("jetbrains-mono-latin-wght-normal.woff2")}") format("woff2"); font-weight: 100 800; }
@font-face { font-family: "Geologica"; src: url("${fontUrl("geologica-700-sharp.woff2")}") format("woff2"); font-weight: 700; }
@page { size: A4; margin: 18mm 17mm 17mm; }
@page cover { margin: 0; }
* { box-sizing: border-box; }
html { font: 400 9.6pt/1.5 Inter, system-ui, sans-serif; color: #0b0d0f; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; }
a { color: inherit; text-decoration: underline; text-decoration-color: #9aa1a9; text-decoration-thickness: 0.6pt; text-underline-offset: 1.6pt; }
p, ul, ol, table, pre, blockquote { margin: 0 0 8pt; }
h1, h2, h3, h4, h5, h6 { margin: 15pt 0 5pt; line-height: 1.25; font-weight: 650; break-after: avoid; }
h1, h2 { font-family: Geologica, Inter, sans-serif; font-weight: 700; letter-spacing: -0.02em; }
h1 { margin: 0 0 10pt; font-size: 24pt; line-height: 1.04; letter-spacing: -0.04em; }
h2 { font-size: 14pt; } h3 { font-size: 11.4pt; } h4, h5, h6 { font-size: 10pt; }
ul, ol { padding-left: 16pt; } li { margin: 2pt 0; } li > ul, li > ol { margin: 2pt 0; }
code { font: 0.9em/1.45 "JetBrains Mono", monospace; padding: 0.5pt 2.5pt; border-radius: 2.5pt; background: #f1f3f4; overflow-wrap: anywhere; }
pre { padding: 7pt 9pt; border: 0.6pt solid #e2e5e8; border-radius: 4pt; background: #f7f8f9; white-space: pre-wrap; overflow-wrap: anywhere; }
pre code { display: block; padding: 0; background: none; font-size: 8pt; }
table { width: calc(100% - 1pt); border-collapse: collapse; font-size: 8.6pt; line-height: 1.42; }
th, td { padding: 3.5pt 6pt; border: 0.6pt solid #e2e5e8; text-align: left; vertical-align: top; overflow-wrap: break-word; }
th { background: #f7f8f9; font-weight: 600; } thead { display: table-header-group; } tr { break-inside: avoid; }
blockquote { padding: 1pt 0 1pt 9pt; border-left: 2pt solid #0b0d0f; color: #454d55; }
hr { height: 0; margin: 13pt 0; border: 0; border-top: 0.6pt solid #e2e5e8; }
.fold { font-weight: 600; }
.chapter { break-before: page; }
.cover { page: cover; position: relative; display: flex; flex-direction: column; height: 296.9mm; padding: 24mm 20mm 20mm; overflow: hidden; }
/* one cut, 14 degrees from the vertical, as in the mark: a quarter of the height */
.cover::before { content: ""; position: absolute; inset: 0; background: #b8ff2c; clip-path: polygon(196mm 0, 210mm 0, 210mm 100%, 121.8mm 100%); }
.cover > * { position: relative; }
.cover .name { display: flex; align-items: center; gap: 3.4mm; margin: 0; color: inherit; font: 700 19pt Geologica, Inter, sans-serif; letter-spacing: -0.02em; }
.cover svg { width: 13mm; height: 13mm; }
.cover h1 { margin: auto 0 7mm; font-size: 40pt; line-height: 1; letter-spacing: -0.045em; }
.cover p { margin: 0 0 1.6mm; color: #454d55; font-size: 12pt; }
.contents { columns: 2; column-gap: 11mm; padding: 0; list-style: none; }
.contents > li { margin: 0 0 4.5pt; break-inside: avoid; }
.contents a { text-decoration: none; } .contents > li > a { font-weight: 600; }
.contents ul { padding: 0; list-style: none; font-size: 8pt; line-height: 1.34; } .contents ul li { margin: 0.6pt 0; } .contents ul a { color: #454d55; }
`;

/** The one page: the cover, the contents, the chapters. */
export function page({ chapters, version, date }) {
  const day = date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const words = (text) => escapeHtml(text);
  const mark = fs.readFileSync(path.join(DOCS, "kerf-mark.svg"), "utf8");
  const contents = chapters.map((c) => `<li><a href="#${c.id}">${words(c.title)}</a>${c.sections.length > 0 && c.sections.length <= 16 ? `<ul>${c.sections.map((s) => `<li><a href="#${c.id}--${s.slug}">${words(s.words)}</a></li>`).join("")}</ul>` : ""}</li>`);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>KERF ${words(version)} documentation</title><style>${CSS()}</style></head><body>
<section class="cover"><p class="name">${mark}KERF</p><h1>The docs</h1><p>Version ${words(version)}</p><p>${day}</p><p><a href="${REPO}">${REPO.replace("https://", "")}</a></p></section>
<section class="chapter"><h1 id="contents">Contents</h1><ul class="contents">${contents.join("")}</ul></section>
${chapters.map((c) => `<section class="chapter" data-file="${c.file}">${c.html}</section>`).join("\n")}
</body></html>
`;
}

// ---- the archive ----

/** A .zip of `entries` ([name, bytes]), every file with the same date, so the same docs give the same archive. */
export function zip(entries, date) {
  const time = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  const day = ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const parts = [];
  const index = [];
  let at = 0;
  for (const [name, bytes] of entries) {
    const file = Buffer.from(name, "utf8");
    const packed = zlib.deflateRawSync(bytes, { level: 9 });
    const common = Buffer.alloc(26);
    // version 2.0, names in UTF-8, deflate
    [20, 0x0800, 8, time, day].forEach((value, i) => common.writeUInt16LE(value, i * 2));
    common.writeUInt32LE(zlib.crc32(bytes), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(bytes.length, 18);
    common.writeUInt16LE(file.length, 22);
    parts.push(Buffer.from("504b0304", "hex"), common, file, packed);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE((0o100644 << 16) >>> 0, 6);
    tail.writeUInt32LE(at, 10);
    index.push(Buffer.from("504b01021403", "hex"), common, tail, file);
    at += 30 + file.length + packed.length;
  }
  const directory = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, directory, end]);
}

// ---- the PDF ----

async function pdf(htmlFile, version) {
  const { findBrowser, launch } = await import(pathToFileURL(path.join(ROOT, "ui/tests/browser.mjs")).href);
  const executable = findBrowser();
  if (!executable) throw new Error("no Chrome or Edge on this machine (CHROME_PATH names one)");
  const tab = await launch(executable);
  try {
    await tab.goto(pathToFileURL(htmlFile).href);
    await tab.evaluate(() => document.fonts.ready.then(() => true));
    const small = "font: 7pt Inter, system-ui, sans-serif; color: #6a727b; width: 100%; padding: 0 17mm; display: flex; justify-content: space-between";
    const { data } = await tab.cdp("Page.printToPDF", {
      preferCSSPageSize: true,
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate: `<div style="${small}"><span>KERF ${version} documentation</span><span class="pageNumber"></span></div>`,
      generateDocumentOutline: true,
      generateTaggedPDF: true,
    });
    return Buffer.from(data, "base64");
  } finally {
    await tab.close();
  }
}

/** The file's properties name KERF, not the browser that drew it. The entry keeps its length (spaces are nothing between two entries), so the PDF's table of offsets still holds. */
export function nameCreator(bytes) {
  const found = /\/Creator\s*\((?:\\.|[^\\)])*\)/.exec(bytes.toString("latin1"));
  const entry = "/Creator (KERF)";
  if (!found || found[0].length < entry.length) return bytes;
  const named = Buffer.from(bytes);
  named.write(entry.padEnd(found[0].length, " "), found.index, "latin1");
  return named;
}

/** The names of the places the links of a PDF of Chrome lead to, and the places it has. */
export function pdfLinks(bytes) {
  const text = bytes.toString("latin1");
  const links = (text.match(/\/Subtype\s*\/Link\b/g) ?? []).length;
  const out = (text.match(/\/URI\s*\(/g) ?? []).length;
  return { links, out, inside: links - out, files: (text.match(/\/URI\s*\(file:/g) ?? []).length };
}

async function main(args) {
  const version = versionOf();
  const date = dateOf();
  const { chapters, bad } = book({ version });
  if (bad.length > 0) throw new Error(`links of the docs that lead nowhere:\n  ${bad.join("\n  ")}`);
  const html = page({ chapters, version, date });
  if (args[0] === "--html") return fs.writeFileSync(args[1], html);

  const out = path.resolve(args[0] ?? path.join(ROOT, "dist/docs"));
  fs.mkdirSync(out, { recursive: true });
  const names = fs.readdirSync(DOCS).filter((name) => fs.statSync(path.join(DOCS, name)).isFile()).sort();
  fs.writeFileSync(path.join(out, "kerf-docs.zip"), zip(names.map((name) => [`kerf-docs/${name}`, fs.readFileSync(path.join(DOCS, name))]), date));

  const source = path.join(out, "kerf-docs.html");
  fs.writeFileSync(source, html);
  const bytes = nameCreator(await pdf(source, version));
  fs.rmSync(source);
  const seen = pdfLinks(bytes);
  if (seen.files > 0 || seen.inside < chapters.length) throw new Error(`the links of the PDF do not lead inside it: ${JSON.stringify(seen)}`);
  fs.writeFileSync(path.join(out, "kerf-docs.pdf"), bytes);
  for (const name of ["kerf-docs.pdf", "kerf-docs.zip"]) console.log(`${name}  ${(fs.statSync(path.join(out, name)).size / 1e6).toFixed(2)} MB`);
  console.log(`${chapters.length} chapters, ${seen.inside} links inside, ${seen.out} out`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
