// Moves colour literals (hex, rgb() / rgba()) out of the desk's source and into the design tokens (src/theme/tokens.css). Re-runnable and idempotent:
// a file with no literal is not touched, so the lead runs it again after merging streams that wrote new ones, and what it cannot map it reports.
//
//   node scripts/tokenize-colors.mjs            report what would change (exit 1 if anything would, or if a literal cannot be mapped)
//   node scripts/tokenize-colors.mjs --write    rewrite the files
//   node scripts/tokenize-colors.mjs --files src/chartFlow.ts,src/index.css   only these
//
// How a literal is found: ts / tsx / css under src/ (not src/theme/), comments skipped. Which token it becomes: the one whose default value in tokens.css
// equals it, or a fold from FOLDS below (a near-duplicate that is invisible: listed with its difference, and printed when it is used). What it becomes
// depends on where it stands:
//
//   a whole string  "#10b981"                       theme.color("bid")            (a JSX attribute fill="#10b981" becomes fill={theme.color("bid")})
//   a whole string  "rgba(16,185,129,0.2)"          theme.rgba("bid", 0.2)        ("rgba(0,0,0,0)" becomes theme.clear)
//   a template      `rgba(16,185,129,${x})`         theme.rgba("bid", x)
//   a Tailwind class  bg-[#2a1f0a] / text-[#ffd98a] bg-warn-bg / text-warn-ink    (a colour class of the same name, opacity modifier kept)
//   inside an arbitrary value  shadow-[inset_3px_0_0_#10b981]   shadow-[inset_3px_0_0_rgb(var(--k-bid))]   (rgba(0,0,0,.6) in a shadow: rgba(var(--k-shadow),.6))
//   in a stylesheet  #38bdf8 / rgba(56,189,248,0.22)   rgb(var(--k-accent)) / rgba(var(--k-accent), 0.22)
//
// (A shade is written rgba(var(--k-x), a) with commas, not rgb(var(--k-x) / a): the browser reads the first with the 8-bit alpha the literals had, the
// second with a float alpha, and a translucent surface moves by one level.)
//
// Everything else (a colour inside a longer string, a template that builds the numbers, a bare token that only a person can place) is listed as
// "manual" with file:line. A call that was written into a place that runs when the module loads (a constant, the field of a top-level object) is
// listed as "module-level": it would keep the colours of the first paint through a theme change; make it a getter (theme.palette) or read it in a function.
// A file that gains `theme.` gets the import. A component that gains it should call useThemeVersion() (src/theme/useTheme.ts): listed as "react".

import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALLOW } from "./kept-literals.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Near-duplicates that are folded into a token: "r,g,b" of the old value -> { token, note }. Each is invisible (a difference of 2 per channel at most). */
export const FOLDS = {
  "30,40,53": { token: "line", note: "#1e2835 -> #1e2836 (0,0,1): the scrollbar thumb" },
  "43,56,74": { token: "line-strong", note: "#2b384a -> #2c394c (1,1,2): the scrollbar thumb on hover" },
  "7,10,14": { token: "input", note: "rgb(7,10,14) -> #070a0f (0,0,1): the stale veil, under 55 % alpha" },
};

const hexRe = /#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?![0-9a-zA-Z_])/g;
const fnRe = /\brgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*(?:[,/]\s*([0-9.]+%?)\s*)?\)/g;
const COLOR_UTILITY = "bg|text|border|ring|outline|fill|stroke|from|via|to|divide|placeholder|caret|accent|decoration|border-[trblxy]|ring-offset|shadow";

export function tokenMap(tokensCss) {
  const css = tokensCss.replace(/\/\*[\s\S]*?\*\//g, "");
  const map = new Map();
  for (const m of css.matchAll(/--k-([a-z0-9-]+)\s*:\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})\s*;/g)) map.set(`${m[2]},${m[3]},${m[4]}`, m[1]);
  return map;
}

const hexKey = (hex) => {
  let h = hex.replace("#", "");
  if (h.length === 3) h = [...h].map((c) => c + c).join("");
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).join(",");
};

/** Splits TS / TSX source into pieces: { kind: "code" | "comment" | "string", quote, start, end } (end exclusive); template expressions are code inside a string piece. */
export function pieces(text) {
  const out = [];
  let i = 0;
  const n = text.length;
  const scanCode = (stopAtBrace) => {
    let depth = 0;
    let codeStart = i;
    const flush = () => {
      if (i > codeStart) out.push({ kind: "code", start: codeStart, end: i });
    };
    while (i < n) {
      const c = text[i];
      const next = text[i + 1];
      if (c === "/" && next === "/") {
        flush();
        const start = i;
        while (i < n && text[i] !== "\n") i += 1;
        out.push({ kind: "comment", start, end: i });
        codeStart = i;
      } else if (c === "/" && next === "*") {
        flush();
        const start = i;
        i = text.indexOf("*/", i + 2);
        i = i < 0 ? n : i + 2;
        out.push({ kind: "comment", start, end: i });
        codeStart = i;
      } else if (c === '"' || c === "'" || c === "`") {
        flush();
        scanString(c);
        codeStart = i;
      } else if (c === "{" && stopAtBrace) {
        depth += 1;
        i += 1;
      } else if (c === "}" && stopAtBrace) {
        if (depth === 0) {
          flush();
          return;
        }
        depth -= 1;
        i += 1;
      } else i += 1;
    }
    flush();
  };
  const scanString = (quote) => {
    const start = i;
    i += 1;
    const parts = [];
    let partStart = i;
    while (i < n) {
      const c = text[i];
      if (c === "\\") i += 2;
      else if (c === quote) break;
      else if (quote === "`" && c === "$" && text[i + 1] === "{") {
        parts.push({ start: partStart, end: i });
        i += 2;
        const mark = out.length;
        scanCode(true);
        const inner = out.splice(mark);
        parts.push({ expr: inner });
        i += 1; // the closing brace
        partStart = i;
      } else i += 1;
    }
    parts.push({ start: partStart, end: i });
    out.push({ kind: "string", quote, start, end: i + 1, parts });
    i += 1;
  };
  scanCode(false);
  return out;
}

const lineOf = (text, at) => text.slice(0, at).split("\n").length;

/** The text of an arbitrary-value class or a string, with every literal inside it mapped by `sub`. */
function mapLiterals(raw, sub) {
  return raw.replace(fnRe, (m, r, g, b, a) => sub({ key: `${r},${g},${b}`, alpha: a, whole: m })).replace(hexRe, (m, digits) => {
    if (digits.length === 8) return m;
    return sub({ key: hexKey(m), alpha: undefined, whole: m });
  });
}

export function transformSource(file, text, ctx) {
  const { map } = ctx;
  const isCss = file.endsWith(".css");
  const manual = [];
  const folds = [];
  const modulelevel = [];
  let uses = 0;
  const tokenOf = (key, where, shadow = false) => {
    const fold = FOLDS[key];
    if (fold) {
      folds.push(`${where}: ${fold.note}`);
      return fold.token;
    }
    const name = map.get(key);
    if (!name) return null;
    if (key === "0,0,0") return shadow ? "shadow" : "scrim";
    return name;
  };
  const edits = [];
  const edit = (start, end, replacement) => edits.push({ start, end, replacement });

  if (isCss) {
    // comments are skipped; a declaration's literal becomes the variable, a literal in a utility of @apply becomes the class
    const re = /\/\*[\s\S]*?\*\//g;
    const comments = [];
    for (let m = re.exec(text); m; m = re.exec(text)) comments.push([m.index, m.index + m[0].length]);
    const inComment = (at) => comments.some(([a, b]) => at >= a && at < b);
    const lineStart = (at) => text.lastIndexOf("\n", at) + 1;
    const apply = new RegExp(`(?<![\\w-])((?:[a-z0-9-]+:)*)(${COLOR_UTILITY})-\\[(#[0-9a-fA-F]{3,6})\\](\\/\\d+)?`, "g");
    for (let m = apply.exec(text); m; m = apply.exec(text)) {
      if (inComment(m.index)) continue;
      const token = tokenOf(hexKey(m[3]), `${file}:${lineOf(text, m.index)}`);
      if (!token) {
        manual.push(`${file}:${lineOf(text, m.index)}: ${m[0]} (no token has this value)`);
        continue;
      }
      edit(m.index, m.index + m[0].length, `${m[1]}${m[2]}-${token}${m[4] ?? ""}`);
      uses += 1;
    }
    const arb = /\bshadow-\[([^\]]*)\]/g;
    for (let m = arb.exec(text); m; m = arb.exec(text)) {
      // in an arbitrary value an underscore is a space (and a word character, which would hide a function name from \b)
      const spaced = m[1].replace(/_/g, " ");
      const hasLiteral = new RegExp(fnRe.source).test(spaced) || new RegExp(hexRe.source).test(spaced);
      if (inComment(m.index) || !hasLiteral) continue;
      let bad = null;
      const next = mapLiterals(spaced, ({ key, alpha, whole }) => {
        const token = tokenOf(key, `${file}:${lineOf(text, m.index)}`, true);
        if (!token) {
          bad = whole;
          return whole;
        }
        return alpha === undefined ? `rgb(var(--k-${token}))` : `rgba(var(--k-${token}),${alpha})`;
      }).replace(/ /g, "_");
      if (bad) manual.push(`${file}:${lineOf(text, m.index)}: ${bad} (no token has this value)`);
      else {
        edit(m.index, m.index + m[0].length, `shadow-[${next}]`);
        uses += 1;
      }
    }
    // plain declarations: every other literal outside a comment and outside what the two passes above took
    const taken = (at) => edits.some((e) => at >= e.start && at < e.end);
    const all = [];
    for (let m = fnRe.exec(text); m; m = fnRe.exec(text)) all.push({ index: m.index, length: m[0].length, key: `${m[1]},${m[2]},${m[3]}`, alpha: m[4], whole: m[0] });
    for (let m = hexRe.exec(text); m; m = hexRe.exec(text)) if (m[1].length !== 8) all.push({ index: m.index, length: m[0].length, key: hexKey(m[0]), alpha: undefined, whole: m[0] });
    for (const lit of all) {
      if (inComment(lit.index) || taken(lit.index)) continue;
      const line = text.slice(lineStart(lit.index), text.indexOf("\n", lit.index));
      const shadowish = /shadow/.test(line);
      const token = tokenOf(lit.key, `${file}:${lineOf(text, lit.index)}`, shadowish);
      if (!token) {
        manual.push(`${file}:${lineOf(text, lit.index)}: ${lit.whole} (no token has this value)`);
        continue;
      }
      const name = /mask-image/.test(line) && token === "scrim" ? "mask" : token; // a mask only has an alpha: its colour is the mask token
      edit(lit.index, lit.index + lit.length, lit.alpha === undefined || lit.alpha === "1" ? `rgb(var(--k-${name}))` : `rgba(var(--k-${name}), ${lit.alpha})`);
      uses += 1;
    }
  } else {
    const parts = pieces(text);
    const stringEdit = (piece) => {
      const { quote, parts: segs } = piece;
      const textParts = segs.filter((s) => s.expr === undefined);
      const raw = textParts.map((s) => text.slice(s.start, s.end)).join("");
      const whole = segs.length === 1 ? raw : null;
      const where = `${file}:${lineOf(text, piece.start)}`;
      // 1. the whole string is one colour
      if (whole !== null) {
        const hex = whole.match(/^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/);
        const fn = whole.match(new RegExp(`^${fnRe.source}$`));
        if (hex || fn) {
          const key = hex ? hexKey(whole) : `${fn[1]},${fn[2]},${fn[3]}`;
          const alpha = hex ? undefined : fn[4];
          if (alpha === "0" && key === "0,0,0") return "theme.clear";
          const token = tokenOf(key, where);
          if (!token) {
            manual.push(`${where}: ${whole} (no token has this value)`);
            return null;
          }
          uses += 1;
          return alpha === undefined || alpha === "1" ? `theme.color("${token}")` : `theme.rgba("${token}", ${alpha})`;
        }
      }
      // 2. a template that is one rgba whose alpha is an expression: `rgba(16,185,129,${x})`
      if (quote === "`" && segs.length === 3 && segs[0].expr === undefined && segs[2].expr === undefined) {
        const head = text.slice(segs[0].start, segs[0].end);
        const tail = text.slice(segs[2].start, segs[2].end);
        const m = head.match(/^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*$/);
        if (m && tail === ")") {
          const token = tokenOf(`${m[1]},${m[2]},${m[3]}`, where);
          if (token) {
            const expr = text.slice(segs[1].expr[0]?.start ?? segs[0].end + 2, segs[2].start - 1);
            uses += 1;
            return `theme.rgba("${token}", ${expr})`;
          }
        }
      }
      // 3. literals inside a longer string: a Tailwind class or the value of an arbitrary one, in the text parts
      let changed = false;
      let rebuilt = "";
      for (const seg of segs) {
        if (seg.expr !== undefined) {
          rebuilt += "${" + text.slice(seg.expr[0]?.start ?? 0, seg.expr[seg.expr.length - 1]?.end ?? 0) + "}";
          continue;
        }
        const part = text.slice(seg.start, seg.end);
        let next = part.replace(new RegExp(`(?<![\\w-])((?:[a-z0-9-]+:)*)(${COLOR_UTILITY})-\\[(#[0-9a-fA-F]{3,6}|rgba?\\([^\\]]*\\))\\](\\/\\d+)?`, "g"), (m, variants, util, value, op) => {
          if (util === "shadow") return m;
          const lit = value.startsWith("#") ? { key: hexKey(value) } : (() => { const f = value.match(new RegExp(`^${fnRe.source}$`)); return f ? { key: `${f[1]},${f[2]},${f[3]}`, alpha: f[4] } : null; })();
          if (!lit) return m;
          const token = tokenOf(lit.key, where);
          if (!token) {
            manual.push(`${where}: ${m} (no token has this value)`);
            return m;
          }
          changed = true;
          uses += 1;
          return lit.alpha === undefined ? `${variants}${util}-${token}${op ?? ""}` : `${variants}${util}-${token}/${Math.round(Number(lit.alpha) * 100)}`;
        });
        next = next.replace(/\bshadow-\[([^\]]*)\]/g, (m, inner) => {
          const spaced = inner.replace(/_/g, " ");
          if (!(new RegExp(fnRe.source).test(spaced) || new RegExp(hexRe.source).test(spaced))) return m;
          let bad = null;
          const mapped = mapLiterals(spaced, ({ key, alpha, whole: w }) => {
            const token = tokenOf(key, where, true);
            if (!token) {
              bad = w;
              return w;
            }
            return alpha === undefined ? `rgb(var(--k-${token}))` : `rgba(var(--k-${token}),${alpha})`;
          }).replace(/ /g, "_");
          if (bad) {
            manual.push(`${where}: ${bad} (no token has this value)`);
            return m;
          }
          changed = true;
          uses += 1;
          return `shadow-[${mapped}]`;
        });
        rebuilt += next;
      }
      if (changed) {
        // what is left of literals after this pass is reported below
        return quote + rebuilt + quote;
      }
      return undefined;
    };

    for (const piece of parts) {
      if (piece.kind !== "string") continue;
      const replacement = stringEdit(piece);
      if (replacement === null) continue;
      if (replacement !== undefined) {
        if (replacement.startsWith("theme.")) {
          // a JSX attribute takes braces: fill="#fff" -> fill={theme.color("fff")}
          const before = text.slice(Math.max(0, piece.start - 1), piece.start);
          const jsx = before === "=" && /\.tsx$/.test(file);
          edit(piece.start, piece.end, jsx ? `{${replacement}}` : replacement);
          const lineStart = text.lastIndexOf("\n", piece.start) + 1;
          const head = text.slice(lineStart, piece.start);
          if (/^(export )?(const|let|var)\s/.test(head) || /^\s{0,2}[A-Za-z_"']+[A-Za-z0-9_"']*:\s*$/.test(head) || /^\s{2,4}[A-Za-z_"'][\w"']*:\s*(\{[^}]*)?$/.test(head)) modulelevel.push(`${file}:${lineOf(text, piece.start)}: ${text.slice(lineStart, piece.end).trim().slice(0, 110)}`);
        } else edit(piece.start, piece.end, replacement);
      }
    }
    // what is still a literal after the edits, in a string piece the passes did not map: reported
    const covered = (at) => edits.some((e) => at >= e.start && at < e.end);
    for (const piece of parts) {
      if (piece.kind !== "string") continue;
      const raw = piece.parts.filter((s) => s.expr === undefined).map((s) => text.slice(s.start, s.end)).join("\u0001");
      const found = [...raw.matchAll(fnRe), ...[...raw.matchAll(hexRe)].filter((m) => m[1].length !== 8 && (m[1].length === 6 || /^[\s\S]*$/.test(m[0])))];
      if (found.length === 0 || covered(piece.start)) continue;
      // already said above (a whole string whose colour no token has)
      if (manual.some((m) => m.startsWith(`${file}:${lineOf(text, piece.start)}: `) && m.includes("no token has this value") && !m.includes("inside a longer"))) continue;
      // a three-digit "hex" in prose ("error #185") is no colour: a hex needs a six-digit form or a colour context
      const real = found.filter((m) => m[0].length === 7 || m[0].startsWith("rgb") || /[:\s(\[_,-]#[0-9a-fA-F]{3}\b/.test(` ${raw}`));
      if (real.length === 0) continue;
      manual.push(`${file}:${lineOf(text, piece.start)}: ${real.map((m) => m[0]).join(" ")} inside a longer string: ${text.slice(piece.start, piece.end).slice(0, 100)}`);
    }
  }

  // apply the edits from the end
  let out = text;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  const react = !isCss && /\.tsx$/.test(file) && /theme\.(color|rgba|channels)\(/.test(out) && !/useThemeVersion/.test(out) && edits.some((e) => e.replacement.startsWith("theme.") || e.replacement.startsWith("{theme."));
  // the import goes to a file whose edits made a `theme.` call: not to one that merely says "kerf-theme.toml" in a comment
  const gained = edits.some((e) => /\btheme\./.test(e.replacement));
  if (!isCss && gained && !/import\s*\{[^}]*\btheme\b[^}]*\}\s*from/.test(out)) out = addImport(file, out);
  return { text: out, changed: out !== text, manual, folds: [...new Set(folds)], modulelevel, react, uses };
}

/** `import { theme } from "<relative>/theme/theme.ts"` after the last import of the file (with `.ts` when the file's own relative imports carry an extension). */
function addImport(file, text) {
  const rel = path.relative(path.dirname(path.join(UI, file)), path.join(UI, "src/theme/theme")).replace(/\\/g, "/");
  const spec = rel.startsWith(".") ? rel : `./${rel}`;
  const extensionless = /from\s+["']\.{1,2}\/[^"']*[^s"']["']/.test(text) && !/from\s+["']\.{1,2}\/[^"']*\.tsx?["']/.test(text);
  const line = `import { theme } from "${spec}${extensionless ? "" : ".ts"}";\n`;
  const imports = [...text.matchAll(/^import[\s\S]*?from\s+["'][^"']+["'];?\n/gm)];
  if (imports.length === 0) return line + text;
  const last = imports[imports.length - 1];
  const at = last.index + last[0].length;
  return text.slice(0, at) + line + text.slice(at);
}

function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else if (/\.(ts|tsx|css)$/.test(name)) out.push(full);
  }
  return out;
}

function main() {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const only = args.includes("--files") ? args[args.indexOf("--files") + 1].split(",") : null;
  const map = tokenMap(readFileSync(path.join(UI, "src/theme/tokens.css"), "utf8"));
  const files = (only ? only.map((f) => path.join(UI, f)) : listFiles(path.join(UI, "src"))).filter((f) => !f.replace(/\\/g, "/").includes("/src/theme/"));
  let would = 0;
  const manual = [];
  const folds = new Set();
  const modulelevel = [];
  const react = [];
  let uses = 0;
  for (const full of files) {
    const rel = path.relative(UI, full).replace(/\\/g, "/");
    const text = readFileSync(full, "utf8");
    const result = transformSource(rel, text, { map });
    // a literal the desk keeps on purpose (kept-literals.mjs) is no work for a person
    manual.push(...result.manual.filter((line) => !ALLOW.some((kept) => line.startsWith(`${kept.file}:`) && line.includes(kept.text))));
    result.folds.forEach((f) => folds.add(f));
    modulelevel.push(...result.modulelevel);
    if (result.react) react.push(rel);
    uses += result.uses;
    if (result.changed) {
      would += 1;
      if (write) writeFileSync(full, result.text);
    }
  }
  const say = (title, list) => list.length > 0 && console.log(`\n${title} (${list.length}):\n  ${list.join("\n  ")}`);
  say("folded (an invisible difference)", [...folds]);
  say("manual: a person places these", manual);
  say("module-level: runs at import, keeps the first paint's colours (make a getter or read in a function)", modulelevel);
  say("react: calls theme.* in render, add useThemeVersion()", react);
  console.log(`\n${write ? "rewrote" : "would rewrite"} ${would} file(s), ${uses} literal(s) mapped, ${manual.length} manual`);
  if (!write && (would > 0 || manual.length > 0)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
