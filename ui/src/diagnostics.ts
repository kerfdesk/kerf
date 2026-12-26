// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The page's side of a bug report: nothing is sent anywhere, the desk copies a text and opens a link when it is pressed.
//
// - `sanitizeDiagnostics`: the page-side twin of `sanitize` in crates/kerf/src/core.rs. The two follow the same five passes and are
//   pinned by the same vectors (crates/kerf/src/testdata/sanitize_vectors.json), so a report that passes through both says the same.
// - the ring: the last client errors and warnings (the window's `error`, `unhandledrejection`, `console.error`, `console.warn` and what a
//   panel's error boundary catches). A toast is never recorded: its text can hold an order's size.
// - `clientSnapshot`: the page's own facts for the `client:` section of the report. It takes exactly those facts and nothing of the
//   account (no address, balance, position, order or setting), so there is nothing of the account to leak.
// - `bugReportUrl`: the link that opens GitHub's bug form with the version, the mode and the OS / browser filled in, and nothing else.
//
// No DOM at the top level of this module (tests/diagnostics.test.mjs loads it with plain Node): `window` is reached only inside the
// functions that need it, and only through the `env` they are given.

import type { Hello } from "./types";

// ---------------------------------------------------------------------------------------------
// the sanitizer

const isAscii = (code: number, from: number, to: number) => code >= from && code <= to;
const isAlnum = (ch: string | undefined): boolean => {
  if (ch === undefined) return false;
  const c = ch.charCodeAt(0);
  return isAscii(c, 48, 57) || isAscii(c, 65, 90) || isAscii(c, 97, 122);
};
/** ASCII letters, digits and `._~+/=_-`: what a token or a base64 secret is made of */
const isTokenChar = (ch: string | undefined): boolean => isAlnum(ch) || (ch !== undefined && "._~+/=-".includes(ch));
/** whitespace here is the four characters of a log line: space, tab, CR and LF */
const isWs = (ch: string | undefined): boolean => ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
const isQuote = (ch: string | undefined): boolean => ch === '"' || ch === "'" || ch === "`";

/** Pass 3: what follows `.token` or `.secret` (the name of a token file, then the contents of it): 16 or more token characters. */
function redactFileContents(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    // the name of the file in any case (`KERF-EXT.TOKEN`), as the core's pass takes it
    const word = text[i] !== "." ? 0 : text.slice(i, i + 6).toLowerCase() === ".token" ? 6 : text.slice(i, i + 7).toLowerCase() === ".secret" ? 7 : 0;
    if (word > 0 && !isAlnum(text[i + word])) {
      let at = i + word;
      if (isQuote(text[at])) at += 1;
      while (isWs(text[at])) at += 1;
      if (text[at] === ":" || text[at] === "=") at += 1;
      while (isWs(text[at])) at += 1;
      if (isQuote(text[at])) at += 1;
      let end = at;
      while (isTokenChar(text[end])) end += 1;
      if (end - at >= 16) {
        out += `${text.slice(i, at)}[redacted]`;
        i = end;
        continue;
      }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

/**
 * Takes out of a text what must not be pasted into a public issue, in five passes, in this order:
 *  1. `Bearer <token>` (any case, a whole word) -> `Bearer [redacted]`
 *  2. `?k=<secret>` and `&k=<secret>` (the sign-in link) -> `?k=[redacted]`
 *  3. the contents of a `*.token` / `*.secret` file (16 or more token characters after the name) -> `[redacted]`
 *  4. `0x` + 8 or more hex digits (an address, a key, a hash) -> `0x...`
 *  5. any run of 64 or more hex digits (a key without its `0x`) -> `[redacted]`
 * Running it on its own output changes nothing.
 */
export function sanitizeDiagnostics(text: string): string {
  let out = text.replace(/(^|[^A-Za-z0-9])(bearer)[ \t\r\n]+[A-Za-z0-9._~+/=-]+/gi, (_all, before: string, word: string) => `${before}${word} [redacted]`);
  out = out.replace(/([?&]k=)[^&# \t\r\n"'<>)]+/g, "$1[redacted]");
  out = redactFileContents(out);
  out = out.replace(/0[xX][0-9a-fA-F]{8,}/g, "0x...");
  return out.replace(/[0-9a-fA-F]{64,}/g, "[redacted]");
}

const isDigit = (ch: string | undefined): boolean => ch !== undefined && ch >= "0" && ch <= "9";
/** a character of the name of a file or of a host: a letter, a digit, `_`, `-` or `.` */
const isNameChar = (ch: string | undefined): boolean => isAlnum(ch) || ch === "_" || ch === "-" || ch === ".";
/** the source files a stack frame names: a place in one of them is kept by `maskAmounts` */
const SOURCE_EXTENSIONS = [".js", ".mjs", ".ts", ".tsx", ".rs"];

const runEnd = (text: string, from: number, of: (ch: string | undefined) => boolean): number => {
  let end = from;
  while (end < text.length && of(text[end])) end += 1;
  return end;
};

/** The end of `:N` at `at`, where N is a whole number of at most `maxDigits` digits and not the head of an amount (`:98.5`, `:1,234` are amounts); -1 otherwise. */
function placeNumberEnd(text: string, at: number, maxDigits: number): number {
  if (text[at] !== ":") return -1;
  const end = runEnd(text, at + 1, isDigit);
  const digits = end - (at + 1);
  const amount = (text[end] === "." || text[end] === ",") && isDigit(text[end + 1]);
  return digits >= 1 && digits <= maxDigits && !amount ? end : -1;
}

/**
 * A name starts at `at`. When it is a source file (`index-4821abcd.js`, `core.rs`) the end of the file's name with its `:line` and
 * `:column`; when it is the local desk's own host (`127.0.0.1`, `localhost`) the end of the host with its `:port`; -1 for any other name.
 */
function keptPlaceEnd(text: string, at: number): number {
  const run = runEnd(text, at, isNameChar);
  // a dot that ends a sentence is not a part of the name
  let end = run;
  while (end > at && text[end - 1] === ".") end -= 1;
  const name = text.slice(at, end);
  const local = name === "127.0.0.1" || name.toLowerCase() === "localhost";
  const source = SOURCE_EXTENSIONS.some((ext) => name.length > ext.length && name.endsWith(ext));
  if (!local && !source) return -1;
  if (local) {
    const port = placeNumberEnd(text, end, 5);
    return port < 0 ? end : port;
  }
  const line = placeNumberEnd(text, end, 9);
  if (line < 0) return end;
  const column = placeNumberEnd(text, line, 9);
  return column < 0 ? line : column;
}

/**
 * The end of a version at `start`: exactly three whole numbers through dots (`1.2.2`), with no fourth number and no comma group after
 * them; -1 otherwise. `1.234.567` is thousands written with dots, an amount, and is not one.
 */
function versionEnd(text: string, start: number): number {
  const first = runEnd(text, start, isDigit);
  if (text[first] !== ".") return -1;
  const second = runEnd(text, first + 1, isDigit);
  if (second === first + 1 || text[second] !== ".") return -1;
  const third = runEnd(text, second + 1, isDigit);
  if (third === second + 1) return -1;
  const more = (text[third] === "." || text[third] === ",") && isDigit(text[third + 1]);
  const thousands = second - (first + 1) === 3 && third - (second + 1) === 3;
  return !more && !thousands ? third : -1;
}

/**
 * The numbers of an error's text that read as an amount become `#`: a number after `$`, a number with a decimal part (a price, a size, a
 * balance) and a whole number of four or more digits (a balance in whole dollars, an order id). Short whole numbers stay (an HTTP status,
 * a count), and so does a number that is part of a word (`SOAK0`, `x64`) unless a `$` stands before it. An error can quote a balance, a position or an order ("need
 * $512.40, have $498.17"): the report carries its words and never those numbers.
 *
 * Three things a trace needs are not amounts and stay as they are: the place in a source file (the name of a `.js`, `.mjs`, `.ts`, `.tsx`
 * or `.rs` file, digits of its name included, and the `:line:column` right after it: `index-4821abcd.js:41:12873`), the local desk's own
 * host with its port (`127.0.0.1:8787`, `localhost:5173`), and a version of exactly three numbers through dots (`1.2.2`). The same number
 * anywhere else is masked as before.
 *
 * The twin of `mask_amounts` in crates/kerf/src/core.rs, written as the same scan (no regular expression) so the two cannot differ, and
 * pinned by the same vectors (crates/kerf/src/testdata/amount_vectors.json).
 *
 * `token` is what a masked number becomes (`#` in a report); share mode (src/shareMode.ts) writes its own dots there.
 */
export function maskAmounts(text: string, token = "#"): string {
  let out = "";
  let from = 0;
  let at = 0;
  while (at < text.length) {
    if (isNameChar(text[at]) && (at === 0 || !isNameChar(text[at - 1]))) {
      const kept = keptPlaceEnd(text, at);
      if (kept >= 0) {
        at = kept;
        continue;
      }
    }
    const dollar = text[at] === "$" && isDigit(text[at + 1]);
    const start = dollar ? at + 1 : at;
    if (!isDigit(text[start])) {
      at += 1;
      continue;
    }
    if (!dollar && (at === 0 || text[at - 1] !== ".")) {
      const version = versionEnd(text, start);
      if (version >= 0) {
        at = version;
        continue;
      }
    }
    // digits, groups after commas, then a decimal part
    let end = start;
    let whole = 0;
    for (;;) {
      const group = runEnd(text, end, isDigit);
      whole += group - end;
      end = group;
      if (text[end] === "," && isDigit(text[end + 1])) end += 1;
      else break;
    }
    const decimal = text[end] === "." && isDigit(text[end + 1]);
    if (decimal) end = runEnd(text, end + 1, isDigit);
    const inWord = at > 0 && (isAlnum(text[at - 1]) || text[at - 1] === "_");
    if (dollar || (!inWord && (decimal || whole >= 4))) {
      out += `${text.slice(from, start)}${token}`;
      from = end;
    }
    at = end;
  }
  return out + text.slice(from);
}

/** The text of an error as a report may carry it: no secret and no address (`sanitizeDiagnostics`), then no amount (`maskAmounts`). */
export function sanitizeError(text: string): string {
  return maskAmounts(sanitizeDiagnostics(text));
}

// ---------------------------------------------------------------------------------------------
// the ring of client errors and warnings

export type IssueKind = "error" | "warning";

export interface ClientIssue {
  /** ISO time */
  at: string;
  kind: IssueKind;
  /** one line, at most `ISSUE_MESSAGE_MAX` characters */
  message: string;
}

/** how many issues the ring keeps (the oldest goes first) */
export const ISSUE_RING_SIZE = 10;
export const ISSUE_MESSAGE_MAX = 300;

let ring: ClientIssue[] = [];
/** while it is above zero the console wrappers record nothing (a report that is made on purpose is written once, by its own caller) */
let muted = 0;

/** One line of at most `max` characters: line breaks and runs of blanks become one space, a cut ends in an ellipsis. */
export function oneLine(text: string, max = ISSUE_MESSAGE_MAX): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  let cut = flat.slice(0, max - 1);
  // never leave half of a surrogate pair at the cut
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * Adds one issue to the ring. Its text is sanitized here, before it is cut to one short line: a key the cut went through would be half a
 * key that no pass knows, so the ring never holds a secret or an amount, whole or in part.
 */
export function recordClientIssue(kind: IssueKind, message: string, at: Date = new Date()): void {
  ring.push({ at: at.toISOString(), kind, message: oneLine(sanitizeError(message)) });
  if (ring.length > ISSUE_RING_SIZE) ring = ring.slice(-ISSUE_RING_SIZE);
}

/** The ring, oldest first. */
export function clientIssues(): readonly ClientIssue[] {
  return ring.slice();
}

export function clearClientIssues(): void {
  ring = [];
}

/** Runs `run` with the console wrappers off: for a caller that records its own, better worded issue and then writes the console line. */
export function withoutRecording<T>(run: () => T): T {
  muted += 1;
  try {
    return run();
  } finally {
    muted -= 1;
  }
}

/** What an argument of `console.error` says, as one short text: an error by its name and message, anything else by its kind (an object is never dumped). */
export function describeArgument(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (value === null || typeof value === "number" || typeof value === "boolean" || typeof value === "bigint" || value === undefined) return String(value);
  if (typeof value === "function") return "[function]";
  if (typeof value === "object") {
    const { name, message } = value as { name?: unknown; message?: unknown };
    if (typeof name === "string" && typeof message === "string") return `${name}: ${message}`;
  }
  return Object.prototype.toString.call(value);
}

/** The last path segment of a script's address, with no query or fragment: `index-4f2a.js:12:3`. */
function placeOf(file: unknown, line: unknown, column: unknown): string {
  const name = typeof file === "string" ? (file.split(/[?#]/)[0].split("/").pop() ?? "") : "";
  if (!name) return "";
  return ` (${name}${typeof line === "number" ? `:${line}${typeof column === "number" ? `:${column}` : ""}` : ""})`;
}

/** The two things the ring hooks into: the window's events and its console. `globalThis` is one; a test gives its own. */
export interface RingEnv {
  addEventListener(type: string, listener: (event: any) => void): void;
  console: { error: (...args: any[]) => void; warn: (...args: any[]) => void };
}

const installed = new WeakSet<object>();

/**
 * Starts recording: the window's `error` and `unhandledrejection` events, and every `console.error` / `console.warn`, which still print
 * exactly what they printed (the wrappers pass their arguments on unchanged). Once per environment; a second call does nothing.
 */
export function installClientErrorRing(env: RingEnv = globalThis as unknown as RingEnv): void {
  if (installed.has(env)) return;
  installed.add(env);
  env.addEventListener("error", (event: { message?: unknown; error?: unknown; filename?: unknown; lineno?: unknown; colno?: unknown }) => {
    if (muted > 0) return;
    const said = typeof event.message === "string" && event.message !== "" ? event.message : describeArgument(event.error);
    recordClientIssue("error", `${said}${placeOf(event.filename, event.lineno, event.colno)}`);
  });
  env.addEventListener("unhandledrejection", (event: { reason?: unknown }) => {
    if (muted > 0) return;
    recordClientIssue("error", `unhandled rejection: ${describeArgument(event.reason)}`);
  });
  const wrap = (method: "error" | "warn", kind: IssueKind) => {
    const original = env.console[method];
    env.console[method] = (...args: unknown[]) => {
      if (muted === 0) {
        try {
          recordClientIssue(kind, args.map(describeArgument).join(" "));
        } catch {
          // recording must never get in the way of what the console prints
        }
      }
      return original.apply(env.console, args);
    };
  };
  wrap("error", "error");
  wrap("warn", "warning");
}

// ---------------------------------------------------------------------------------------------
// the client section of the report

export type ClientMode = "demo" | "paper" | "live" | "unknown";
export type DeskLink = "connecting" | "open" | "closed";

/** exactly the facts of the `client:` section; anything else an object carries is never read */
export interface ClientFacts {
  version: string;
  mode: ClientMode;
  width: number;
  height: number;
  pixelRatio: number;
  userAgent: string;
  /** the state of the desk's WebSocket (the store's `link`) */
  link: DeskLink;
  issues: readonly ClientIssue[];
}

/** What the desk is, as far as a report goes: the demo, a paper desk or a LIVE one; `unknown` before the core has said hello. */
export function clientModeOf(hello: Pick<Hello, "exec_mode" | "sandbox"> | null | undefined): ClientMode {
  if (!hello) return "unknown";
  if (hello.sandbox === true) return "demo";
  return hello.exec_mode === "live" ? "live" : hello.exec_mode === "paper" ? "paper" : "unknown";
}

const figure = (n: number): string => (Number.isFinite(n) ? String(Math.round(n * 100) / 100) : "?");

/** The `client:` section, one line each. */
export function clientSnapshot(facts: ClientFacts): string[] {
  const issues = facts.issues.slice(-ISSUE_RING_SIZE);
  return [
    "client:",
    `  KERF ${oneLine(String(facts.version), 40)} · mode: ${facts.mode}`,
    `  window: ${figure(Math.round(facts.width))}x${figure(Math.round(facts.height))} @ ${figure(facts.pixelRatio)}x`,
    `  user agent: ${oneLine(String(facts.userAgent))}`,
    `  desk connection (websocket): ${facts.link}`,
    issues.length === 0 ? "  recent errors and warnings: none" : `  recent errors and warnings (oldest first, at most ${ISSUE_RING_SIZE}):`,
    // sanitized again here: the facts may come from a caller that did not record them through the ring
    ...issues.map((issue) => `    ${oneLine(issue.at, 40)} ${issue.kind}: ${oneLine(sanitizeError(issue.message))}`),
  ];
}

/** The line the report has where the desk's own part could not be read. */
export const DESK_PART_MISSING = "desk report: could not be read (the desk did not answer /api/diagnostics)";

/**
 * The whole report: the desk's text (null when it could not be read), then the client section, the whole of it passed through the
 * sanitizer. This is what reaches the clipboard.
 */
export function diagnosticsText(desk: string | null, facts: ClientFacts): string {
  return sanitizeDiagnostics([desk === null ? DESK_PART_MISSING : desk.trimEnd(), "", ...clientSnapshot(facts)].join("\n"));
}

// ---------------------------------------------------------------------------------------------
// the link of "Report bug"

/** The options of the `mode` dropdown of .github/ISSUE_TEMPLATE/bug_report.yml, word for word (a test reads the file and compares). */
export const REPORT_MODES = ["Browser demo", "Paper", "Testnet", "Mainnet"] as const;
export type ReportMode = (typeof REPORT_MODES)[number];

export const REPORT_REPO = "https://github.com/kerfdesk/kerf";

export interface ReportPlatform {
  /** Windows, macOS, Linux, ... */
  os: string;
  /** `Chrome 143`, or `KERF window (WebView2)` in the desk's own window */
  browser: string;
}

/** The dropdown's option for a desk: the demo, a paper desk on either network, a LIVE desk on its network. Null while the desk has not said. */
export function reportModeOf(desk: Partial<Pick<Hello, "sandbox" | "exec_mode" | "network">> | null | undefined): ReportMode | null {
  if (!desk) return null;
  if (desk.sandbox === true) return "Browser demo";
  if (desk.exec_mode === "paper") return "Paper";
  if (desk.exec_mode !== "live") return null;
  return desk.network === "testnet" ? "Testnet" : desk.network === "mainnet" ? "Mainnet" : null;
}

/** The operating system and the browser a user agent names; `native`: the page is the desk's own window (WebView2 on Windows, WebKit elsewhere). */
export function platformOf(userAgent: string, native = false): ReportPlatform {
  const ua = userAgent || "";
  let os = "unknown OS";
  if (/Windows/i.test(ua)) os = "Windows";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/iPhone|iPad|iPod/i.test(ua)) os = "iOS";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
  else if (/CrOS/i.test(ua)) os = "ChromeOS";
  else if (/Linux|X11/i.test(ua)) os = "Linux";
  if (native) return { os, browser: `KERF window (${os === "Windows" ? "WebView2" : "WebKit"})` };
  const major = (pattern: RegExp, name: string): string | null => {
    const found = ua.match(pattern);
    return found ? `${name} ${found[1]}` : null;
  };
  const browser =
    major(/\b(?:Edg|EdgA|EdgiOS)\/(\d+)/, "Edge") ??
    major(/\bOPR\/(\d+)/, "Opera") ??
    major(/\b(?:Firefox|FxiOS)\/(\d+)/, "Firefox") ??
    // `HeadlessChrome/143` (a test browser) and `CriOS/143` (Chrome on iOS) are Chrome too
    major(/(?:Chrome|CriOS)\/(\d+)/, "Chrome") ??
    major(/\bVersion\/(\d+)[^ ]* (?:Mobile\/\S+ )?Safari\//, "Safari") ??
    "browser";
  return { os, browser };
}

/** A word of the link's `version` field: only plain characters, cut short (what a report needs, never a secret). */
function plain(text: string, fallback: string): string {
  const kept = sanitizeDiagnostics(String(text))
    .replace(/[^A-Za-z0-9 ._+()-]/g, "")
    .replace(/ +/g, " ")
    .trim()
    .slice(0, 40)
    .trim();
  return kept === "" ? fallback : kept;
}

/** The repository the link goes to: the desk's own address when it is a plain https one, else this project's. */
function repoOf(repo: string | null | undefined): string {
  const bare = (repo ?? "").replace(/\/+$/, "");
  return /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~-]+)*$/.test(bare) ? bare : REPORT_REPO;
}

/**
 * The address that opens the bug form of the repository with `mode` and `version` filled in. GitHub fills an input from its id and a dropdown
 * not, so the mode stands inside `version` as well (`KERF 1.2.2 · Paper · Windows · Chrome 143`). The link carries these and nothing else:
 * no account, no error text, no diagnostics.
 */
export function bugReportUrl(input: { version: string; mode: ReportMode | null; platform: ReportPlatform; repo?: string | null }): string {
  const mode = REPORT_MODES.find((option) => option === input.mode) ?? null;
  const said = [`KERF ${plain(input.version, "unknown")}`, mode ?? "mode unknown", plain(input.platform.os, "unknown OS"), plain(input.platform.browser, "browser")].join(" · ");
  const query = [`template=${encodeURIComponent("bug_report.yml")}`, ...(mode ? [`mode=${encodeURIComponent(mode)}`] : []), `version=${encodeURIComponent(said)}`];
  return `${repoOf(input.repo)}/issues/new?${query.join("&")}`;
}

/** What the link needs of the core's hello: its version, its mode and network, whether this is the desk's own window, and its repository. */
export type ReportHello = Partial<Pick<Hello, "version" | "sandbox" | "exec_mode" | "network">> & {
  window?: { shown?: string } | null;
  zero_trust?: { repo_url?: string } | null;
};

/** The input of `bugReportUrl` for the desk the page talks to (null: no hello yet) and the browser it runs in. */
export function reportInputOf(hello: ReportHello | null | undefined, userAgent: string): { version: string; mode: ReportMode | null; platform: ReportPlatform; repo: string | undefined } {
  return {
    version: hello?.version ?? "",
    mode: reportModeOf(hello),
    platform: platformOf(userAgent, hello?.window?.shown === "native"),
    repo: hello?.zero_trust?.repo_url,
  };
}
