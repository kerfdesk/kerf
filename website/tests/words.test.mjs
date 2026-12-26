// The words of KERF: ONE_LINE is written once (src/words.ts) and the README and docs/overview.md open with it; the names and phrases the site
// does not use are not in the sources, in the built pages or in the texts for assistants.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DIST, SITE } from "./dist-host.mjs";
import { FAQ } from "../src/faq.ts";
import { PAGES } from "../src/pages.ts";
import { AUDIENCE, IS_NOT, ONE_LINE, SHORT } from "../src/words.ts";

const read = (file) => readFileSync(path.join(SITE, file), "utf8").replace(/\r\n/g, "\n");
const readme = read("../README.md");
/** docs/overview.md with its lines joined: who KERF is for and what it is not are there since the README is one page (23.12). */
const overview = read("../docs/overview.md").replace(/\n +/g, " ");

function sources(dir) {
  return readdirSync(path.join(SITE, dir), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(`${dir}/${entry.name}`) : /\.(tsx?|css)$/.test(entry.name) ? [`${dir}/${entry.name}`] : []));
}

// Minute.tsx and minute.ts stood side by side: Linux built the site, Windows and macOS took one for the other and did not
test("no two sources of the site differ by the case of their letters alone", () => {
  const names = sources("src").map((file) => file.replace(/\.\w+$/, ""));
  const seen = new Map();
  for (const name of new Set(names)) {
    const before = seen.get(name.toLowerCase());
    assert.equal(before, undefined, `${before} and ${name} are one file on Windows and macOS`);
    seen.set(name.toLowerCase(), name);
  }
});

test("ONE_LINE is typed in one source of the site; the README and docs/overview.md open with it", () => {
  const files = [...sources("src"), "site-build.ts", "vite.config.ts", ...PAGES.map((page) => page.file), "404.html"];
  assert.deepEqual(files.filter((file) => read(file).includes(ONE_LINE.slice(0, 60))), ["src/words.ts"].filter((file) => files.includes(file)));
  // the README says it under the name, as two lines: what it is, and who trades through it
  const [what, who] = ONE_LINE.replace(/^KERF is a /, "A ").split(": ");
  const head = readme.slice(0, readme.indexOf("\n## "));
  assert.ok(head.includes(`<b>${what}.</b><br>${who[0].toUpperCase()}${who.slice(1)}</p>`), "README.md: ONE_LINE under the name, above the first section");
  assert.ok(read("../docs/overview.md").split("\n\n")[1].replace(/\n/g, " ").startsWith(ONE_LINE), "docs/overview.md: its first paragraph");
  assert.match(head, /<h1 align="center">KERF<\/h1>/);
});

test("docs/overview.md says for whom KERF is and what it is not, in the words of the site; the README leads there and says the last three itself", () => {
  for (const { who, body } of AUDIENCE) {
    assert.ok(overview.includes(who), who);
    assert.ok(overview.includes(body), body);
  }
  // the licence is said there by its name and what it allows
  for (const line of IS_NOT) assert.ok(overview.includes(`- ${line.replace(/, not open source\.$/, "")}`), line);
  assert.match(readme, /\]\(docs\/overview\.md\)/);
  assert.match(readme, /not an exchange, not a signal service and has no token\. It is not related to KerfDesk, the laser software/);
  assert.ok(SHORT.split(/\s+/).length <= 60, "SHORT has 60 words at most");
  assert.equal(new Set(FAQ.map(({ q }) => q)).size, FAQ.length);
});

// two of the names are written backwards here: scripts/release-check.mjs looks for them in every file of the tree, this one too
const AI_NAMES = new RegExp(`\\b(${[...["edualc", "ciporhtna"].map((name) => [...name].reverse().join("")), "openai", "chatgpt", "gemini", "copilot", "mistral", "deepmind", "perplexity"].join("|")})\\b`, "i");

// programs that talk to an AI; the word for the pointer is written small
const AI_PROGRAMS = /\b(Cursor|Windsurf|Cline|Codex|LM Studio|Ollama)\b/;

const texts = () => [
  ["README.md", readme],
  ["docs/overview.md", overview],
  ...sources("src").map((file) => [file, read(file)]),
  ...(existsSync(path.join(DIST, "llms.txt")) ? ["index.html", "features.html", "bots.html", "docs.html", "check.html", "demo.html", "404.html", "llms.txt", "llms-full.txt", "robots.txt"].map((file) => [`dist/${file}`, readFileSync(path.join(DIST, file), "utf8")]) : []),
];

test("no Cyrillic, no name of an AI company, KerfDesk only as the other product, open source only to say that KERF is not", () => {
  for (const [name, text] of texts()) {
    assert.doesNotMatch(text, /[\u0400-\u04FF]/, `${name}: Cyrillic`);
    assert.doesNotMatch(text, AI_NAMES, `${name}: the name of an AI company or its product`);
    // (site-build.ts names the example it takes out of a document)
    assert.doesNotMatch(text, AI_PROGRAMS, `${name}: the name of an AI program`);
    assert.doesNotMatch(text.replaceAll("not open source", ""), /open[- ]source/i, `${name}: open source`);
    // the name of the other product, as the site writes of it: in a sentence that says it is another one
    for (const match of text.matchAll(/Kerf ?Desk\b/g)) {
      const around = text.slice(Math.max(0, match.index - 30), match.index + 80);
      assert.match(around, /Not KerfDesk|related to KerfDesk|KerfDesk is a different product|KerfDesk \(laser/, `${name}: ${around}`);
    }
    assert.doesNotMatch(text, /#1\b|\bsafest\b|\bguaranteed fill|the best (desk|terminal|bot)/i, `${name}: a superlative`);
  }
});
