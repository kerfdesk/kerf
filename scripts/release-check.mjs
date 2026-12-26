// The release's text rules, checked on what is published: the source tree, the release archives and the binaries in them.
//   1. No letter of the Cyrillic block (U+0400-U+04FF) and no Latin transliteration of the Russian words that were once in the tree.
//   2. No name of an AI assistant's maker (case ignored): the MCP client is named neutrally.
//   3. The screens' names as the desk shows them: no name the desk no longer has (RETIRED) in the texts, the website and the
//      UI's own words (comments and tests aside; in CHANGELOG.md only the newest version, the older ones keep the names of their
//      day), and, on the source tree, every list of Review's and Automation's pages names each page by its label in
//      ui/src/deskShell.ts (PAGE_LISTS).
//   4. On the source tree, the left of the desk bar (the mark, the wordmark, the four modes) and the bar's padding are the window's
//      width's alone: no level of the bar's fitting (`fit-N`, ui/src/headerFit.ts) in that part of DeskBar.tsx, in its ModeTab, in
//      the bar's padding, or in a `.deskbar.fit-N` rule of ui/src/index.css (owner 21.12: a level the Trading screen reached and the
//      others did not moved the modes at every press on one).
//   5. On the source tree, the UI's words (ui/src, code, not comments or tests) have no "..." for an ellipsis, and no field's hint ends
//      in dots (owner 22.12: "density..." in a film's frame read as a cut line): a word that trails off takes "…", a hint ends with its
//      last word. Notation stays: `0x...`, `{...}`, `"..."`, `https://...`, a spread.
// Usage:
//   node scripts/release-check.mjs                 the files git publishes from this tree
//   node scripts/release-check.mjs <path>...       folders, files, .zip / .tar.gz archives (unpacked to a temp folder)
// A binary is read as its strings (runs of printable UTF-8 of at least 4 characters). Prints one line per finding and a summary;
// exits 1 when anything is found.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// the words are kept reversed, so this file does not find itself
const back = (s) => [...s].reverse().join("");
const NAMES = new RegExp(["edualc", "ciporhtna"].map(back).join("|"), "i");
const TRANSLIT = new RegExp(`\\b(?:${["coax", "soahk", "hkepsu", "hepsu", "akbihso", "iktroytsan", "ihcuylk", "ihculk", "teivirp", "obisaps", "hcon"].map(back).join("|")})\\b`, "i");
const CYRILLIC = /[\u0400-\u04FF]/g;

const TEXT_EXT = new Set(["md", "txt", "ts", "tsx", "js", "mjs", "cjs", "json", "rs", "toml", "yml", "yaml", "html", "css", "py", "sh", "ps1", "svg", "xml", "csv", "lock", "cfg", "ini", "service", "desktop", "plist", "nsi", "wxs", ""]);

/** Rule 2 in the sandbox: a made-up assistant of the demo is not named after a program of somebody else (its name stands on the screen and in the pictures of the site). */
const PROGRAMS = new RegExp(`(?:^|[^a-z])(?:${["rosruc", "tpg", "tpgtahc", "tolipoc", "xedoc", "inimeg", "frusdniw", "kesspeed"].map(back).join("|")})(?![a-z])`, "i");
export function checkDemoNames(text, where, out) {
  text.split(/\r?\n/).forEach((line, i) => {
    // what is in quotes only: a word in the code around it is no name
    for (const [, words] of line.matchAll(/["'`]([^"'`]{1,200})["'`]/g)) if (PROGRAMS.test(words)) out.push({ rule: "a program of somebody else in the demo", where: `${where}:${i + 1}`, count: 1, text: words });
  });
}

/** The lines of a text with what breaks a rule. */
function checkText(text, where, out) {
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    const cyr = line.match(CYRILLIC);
    if (cyr) out.push({ rule: "cyrillic", where: `${where}:${i + 1}`, count: cyr.length, text: line.trim().slice(0, 120) });
    const tr = TRANSLIT.exec(line);
    if (tr) out.push({ rule: "transliteration", where: `${where}:${i + 1}`, count: 1, text: tr[0] });
    const nm = NAMES.exec(line);
    if (nm) out.push({ rule: "assistant name", where: `${where}:${i + 1}`, count: 1, text: line.trim().slice(0, 120) });
  });
}

/**
 * Names the desk no longer shows, with what stands there now. "Execution Leak Audit (TCA)" is still on screen (the section of the
 * Analytics tab, ui/src/tca.ts), so only a Leak Audit without "Execution " before it is the retired page (now Review, Cost).
 * `prose`: a word that is also a name in code (the `Leaks` type), so it counts in the texts and the website only.
 */
export const RETIRED = [
  { re: /(?<!Execution )Leak Audit/, now: "Cost, the page of Review" },
  { re: /Execution Scorecard\b/, now: "the Scorecard (the Fee savings row of Desk Health)" },
  { re: /MCP \/ API/, now: "MCP & API" },
  { re: /\bLeaks\b/, now: "Cost, the page of Review", prose: true },
  { re: /SESSION FEE SAVINGS/, now: "the Fee savings row of Desk Health" },
  { re: /Skip & Try PAPER/, now: "Explore in PAPER Mode" },
  { re: /Token lives|leverage ≤ 3/, now: "the words of docs/bots.md: a bot's limits are the user's choice" },
];

/** Where rule 3 reads a file: "prose" (every line), "code" (lines that are not comments) or null (not at all). */
export function namesScope(file) {
  const f = file.replace(/\\/g, "/");
  if (/(^|\/)(tests?|testdata|vendor|node_modules)\//.test(f) || /\.test\.[cm]?[jt]sx?$/.test(f)) return null;
  if (/\.md$/i.test(f) || /(^|\/)docs\/openapi\.yaml$/.test(f) || /(^|\/)website\/src\//.test(f)) return "prose";
  if (/(^|\/)(ui\/src|crates|examples)\//.test(f) && /\.(ts|tsx|js|mjs|rs|py)$/.test(f)) return "code";
  return null;
}

/** Rule 3 on one text: the retired names in it. */
export function checkNames(text, where, scope, out) {
  let lines = text.split(/\r?\n/);
  // the older versions of the changelog keep the names of their day
  if (/(^|[\\/])CHANGELOG\.md$/.test(where)) {
    const heads = lines.flatMap((line, i) => (line.startsWith("## ") ? [i] : []));
    if (heads.length > 1) lines = lines.slice(0, heads[1]);
  }
  lines.forEach((line, i) => {
    if (scope === "code" && /^\s*(\/\/|\/?\*|#)/.test(line)) return;
    for (const r of RETIRED) {
      if (r.prose && scope !== "prose") continue;
      const m = r.re.exec(line);
      if (m) out.push({ rule: "retired name", where: `${where}:${i + 1}`, count: 1, text: `${m[0]} (now: ${r.now})` });
    }
  });
}

/** The places that list the pages of Review and of Automation: each must name every page by its label. */
export const PAGE_LISTS = [
  ["docs/hotkeys.md", /Review \(([^)]*)\)/, /Automation \(([^)]*)\)/],
  ["docs/workspaces.md", /- `Review` \(`F3`\): ([\s\S]*?)\n- /, /- `Automation` \(`F4`\): ([\s\S]*?)\n- /],
  ["ui/src/deskShell.ts", /id: "review"[^\n]*?what: "([^"]*)"/, /id: "automation"[^\n]*?what: "([^"]*)"/],
  ["ui/src/hotkeyCatalog.ts", /id: "mode_review"[^\n]*?what: "([^"]*)"/, /id: "mode_automation"[^\n]*?what: "([^"]*)"/],
  ["ui/src/commands.ts", /id: "mode:review"[^\n]*?hint: "([^"]*)"/, /id: "mode:automation"[^\n]*?hint: "([^"]*)"/],
  ["website/src/docs/data/hotkeys.ts", /\["mode_review"\][^\n]*?what: "([^"]*)"/, /\["mode_automation"\][^\n]*?what: "([^"]*)"/],
];

/** The labels of the pages of Review and of Automation, from ui/src/deskShell.ts. */
export function pageLabels(root = ROOT) {
  const shell = fs.readFileSync(path.join(root, "ui/src/deskShell.ts"), "utf8");
  const labels = (name) => {
    const at = shell.indexOf(`export const ${name}`);
    const block = at < 0 ? "" : shell.slice(at, shell.indexOf("];", at));
    return [...block.matchAll(/label: "([^"]+)"/g)].map((m) => m[1]);
  };
  return { review: labels("REVIEW_PAGES"), automation: labels("AUTOMATION_PAGES") };
}

/** Rule 3 on the source tree: every list of the pages names each of them as the desk does. */
export function checkPageLists(root, out) {
  const pages = pageLabels(root);
  if (pages.review.length < 2 || pages.automation.length < 2) out.push({ rule: "page list", where: "ui/src/deskShell.ts", count: 1, text: "the pages of Review and Automation were not found" });
  for (const [file, ...res] of PAGE_LISTS) {
    const text = fs.readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n");
    ["review", "automation"].forEach((mode, k) => {
      const m = res[k].exec(text);
      if (!m) return out.push({ rule: "page list", where: file, count: 1, text: `the list of ${mode}'s pages was not found` });
      const missing = pages[mode].filter((label) => !m[1].includes(label));
      if (missing.length) out.push({ rule: "page list", where: file, count: missing.length, text: `${mode}: ${missing.join(", ")} not named as on screen in "${m[1].replace(/\s+/g, " ").slice(0, 100)}"` });
    });
  }
}

const DESK_BAR = "ui/src/components/desk/DeskBar.tsx";
const DESK_CSS = "ui/src/index.css";
const uncommented = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** Rule 4 on the texts of DeskBar.tsx and index.css: what of the bar's left part a level of its fitting touches. */
export function checkDeskBarLeft(bar, css, out) {
  const found = (where, text) => out.push({ rule: "desk bar", where, count: 1, text });
  bar = uncommented(bar.replace(/\r\n/g, "\n"));
  const from = bar.indexOf("data-desk-left");
  const left = from < 0 ? "" : bar.slice(from, bar.indexOf("</nav>", from));
  if (!left) found(DESK_BAR, "the bar's left part (data-desk-left ... </nav>) was not found");
  else if (/fit-\d/.test(left)) found(DESK_BAR, `a level of the fitting in the bar's left part: ${left.match(/\S*fit-\d\S*/)[0]}`);
  const tab = bar.indexOf("function ModeTab(");
  const mode = tab < 0 ? "" : bar.slice(tab, bar.indexOf("\n}\n", tab));
  if (!mode) found(DESK_BAR, "ModeTab was not found");
  else if (/fit-\d/.test(mode)) found(DESK_BAR, `a level of the fitting in a mode tab: ${mode.match(/\S*fit-\d\S*/)[0]}`);
  const header = /className="(deskbar [^"]*)"/.exec(bar);
  if (!header) found(DESK_BAR, "the bar's own classes were not found");
  else if (/fit-\d\]:p[xlr]?-/.test(header[1])) found(DESK_BAR, `the bar's padding follows a level: ${header[1].match(/\S*fit-\d\]:p\S*/)[0]}`);
  for (const m of uncommented(css.replace(/\r\n/g, "\n")).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = m[1].trim().replace(/\s+/g, " ");
    if (!/\.deskbar\.fit-\d/.test(selector)) continue;
    if (/desk-mode|deskbar-mode|desk-left|deskbar-left|wordmark|desk-brand/.test(selector)) found(DESK_CSS, `a level's rule on the bar's left part: ${selector}`);
    else if (/^(?:header)?\.deskbar\.fit-\d$/.test(selector) && /padding/.test(m[2])) found(DESK_CSS, `a level's rule on the bar's padding: ${selector}`);
  }
}

/** Rule 4 on the source tree. */
export function checkDeskBar(root, out) {
  checkDeskBarLeft(fs.readFileSync(path.join(root, DESK_BAR), "utf8"), fs.readFileSync(path.join(root, DESK_CSS), "utf8"), out);
}

/** Where rule 5 reads: the UI's own code, not its tests. */
export const dotsScope = (file) => {
  const f = file.replace(/\\/g, "/");
  return /(^|\/)ui\/src\//.test(f) && /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f);
};
// three dots after a word, a digit, a closing quote or bracket, before the end of the words: an ellipsis (`0x...` is an address shortened)
const PROSE_DOTS = /(?<!0x)(?<=[\p{L}\p{N}\u201d)])\.\.\.(?=$|["'`<\s,;:)])/u;
const HINT_DOTS = /placeholder(?:=\{?|: )["`][^"`]*?(?<!0x)(?:\u2026|\.\.\.)["`]/;
const LITERALS = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*?`|>[^<>{}\n]*</g;

/** Rule 5 on one text of ui/src: the lines whose words end in "..." or whose field hint ends in dots. */
export function checkDots(text, where, out) {
  const lines = text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).split(/\r?\n/);
  lines.forEach((line, i) => {
    if (/^\s*\/\//.test(line)) return;
    const code = line.replace(/(^|[^:"'`\\])\/\/(?![^"'`]*["'`]).*$/, "$1");
    const found = (text) => out.push({ rule: "dots", where: `${where}:${i + 1}`, count: 1, text: text.trim().slice(0, 120) });
    if (HINT_DOTS.test(code)) return found(code.match(HINT_DOTS)[0]);
    for (const m of code.matchAll(LITERALS)) {
      const words = m[0].startsWith("`") ? m[0].replace(/\$\{[^}]*\}/g, "") : m[0];
      if (PROSE_DOTS.test(words) || /^>\s*\.\.\.\s*<$/.test(words)) return found(m[0]);
    }
    // a line of JSX text on its own: words and nothing of code (no quote, brace, bracket or semicolon)
    if (/^\s*[^\s/*{}()[\];="'`<>][^"'`;{}=<>]*[\p{L}\p{N}]\.\.\.\s*$|^\s*\.\.\.\s*$/u.test(code)) found(code);
  });
}

/** The printable UTF-8 runs of a binary, as `strings` gives them (and Cyrillic, which `strings` leaves out). */
function stringsOf(buf) {
  const text = buf.toString("utf8");
  return text.match(/[\p{L}\p{N}\p{P}\p{S} ]{4,}/gu) ?? [];
}

function checkFile(file, shown, out) {
  const buf = fs.readFileSync(file);
  const ext = path.extname(file).slice(1).toLowerCase();
  const name = path.basename(file);
  if (CYRILLIC.test(name) || NAMES.test(name)) out.push({ rule: "file name", where: shown, count: 1, text: name });
  CYRILLIC.lastIndex = 0;
  const binary = buf.subarray(0, 8000).includes(0) || !TEXT_EXT.has(ext);
  if (!binary) {
    const text = buf.toString("utf8");
    checkText(text, shown, out);
    if (/(^|\/)ui\/src\/demo\//.test(shown.replace(/\\/g, "/")) && ext === "ts" && text.length < 2_000_000 && !/scriptWasm/.test(name)) checkDemoNames(text, shown, out);
    const scope = namesScope(shown);
    if (scope) checkNames(text, shown, scope, out);
    if (dotsScope(shown)) checkDots(text, shown, out);
    return;
  }
  // pictures and fonts carry no words of ours; a binary or a wasm is read as its strings
  if (/^(png|jpe?g|webp|gif|ico|icns|woff2?|ttf|otf|mp4|webm|mp3|wav|gz|zip)$/.test(ext)) return;
  const runs = stringsOf(buf);
  for (const run of runs) {
    // three letters of the Russian alphabet in a row: a word, not the noise of machine code or of the packed UI read as text
    // (in 1.3.0 RC8.1 the bytes D2 9F D2 BF D3 A5 of the packed UI read as three letters of the extended block between broken bytes)
    if (/[\u0410-\u044F\u0401\u0451]{3}/.test(run)) out.push({ rule: "cyrillic", where: `${shown} (strings)`, count: (run.match(CYRILLIC) ?? []).length, text: run.slice(0, 120) });
    if (NAMES.test(run)) out.push({ rule: "assistant name", where: `${shown} (strings)`, count: 1, text: run.slice(0, 120) });
    if (TRANSLIT.test(run)) out.push({ rule: "transliteration", where: `${shown} (strings)`, count: 1, text: run.slice(0, 120) });
  }
}

function walk(dir, base, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const shown = path.join(base, entry.name);
    if (entry.isDirectory()) walk(full, shown, out);
    else if (entry.isFile()) checkTarget(full, shown, out);
  }
}

function checkTarget(target, shown, out) {
  if (/\.(zip|tar\.gz|tgz)$/i.test(target)) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kerf-release-check-"));
    try {
      execFileSync("tar", ["-xf", target, "-C", temp], { stdio: "ignore" });
      walk(temp, shown, out);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
    return;
  }
  checkFile(target, shown, out);
}

/** The files git publishes from the tree (tracked and new, without what is ignored). */
export function treeFiles(root = ROOT) {
  return execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .filter((f) => fs.existsSync(path.join(root, f)));
}

export function check(targets) {
  const out = [];
  if (!targets.length) {
    for (const f of treeFiles()) checkFile(path.join(ROOT, f), f, out);
    checkPageLists(ROOT, out);
    checkDeskBar(ROOT, out);
  } else
    for (const t of targets) {
      if (fs.statSync(t).isDirectory()) walk(t, path.basename(t), out);
      else checkTarget(t, path.basename(t), out);
    }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const found = check(process.argv.slice(2));
  for (const f of found) console.log(`${f.rule}\t${f.where}\t${f.text}`);
  const by = (rule) => found.filter((f) => f.rule === rule).reduce((s, f) => s + f.count, 0);
  console.log(`cyrillic ${by("cyrillic")} · transliteration ${by("transliteration")} · assistant name ${by("assistant name")} · file name ${by("file name")} · retired name ${by("retired name")} · page list ${by("page list")} · desk bar ${by("desk bar")} · dots ${by("dots")}`);
  process.exit(found.length ? 1 : 0);
}
