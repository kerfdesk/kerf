// The net of share mode (src/shareMode.ts), library part: what the simulated desk is made to say so that every value of the person's is
// recognisable, what is looked for on a screen, and the walk of the audit's screens with share mode on and off. Not a test file itself
// (tests/v123-share-net.test.mjs is the gate, tests/v123-share-walk.mjs the command line).
//
// What a screen is searched for, in its DOM text, its attributes (title, aria-label, placeholder, alt), the value of its fields, the document's
// title and the text its canvases drew (`fillText` / `strokeText` are hooked before the page's own scripts run):
//   address     `0x` and four or more hex digits, an address shortened the way the page prints one (`0x12ab...34cd`), a run of 40 or more hex digits
//   path        a drive letter, a UNC share, a home folder, or the folder the sandbox's config path was made to name
//   name        the names the sandbox's accounts were made to have
//   amount      every number the simulated core sent as a balance, equity, margin, P&L or size (recorded as the core's messages go through the
//               hook of the page), in the forms the page writes a number in: raw, with decimals cut, with thousands separators, as 12.3K / 1.2M
//   secret      the sign-in link (`?k=`), a bearer token, the contents of a token file (looked for in every mode: they are never on a screen)
//   coinsize    (strict only) a number in front of a market's symbol ("15.59 HYPE"), outside the market's own regions
//   dollars     (strict only) a `$` amount that is not in one of the regions of the market's own figures (PUBLIC)
// A hit is { kind, where, text }.

import { readFileSync } from "node:fs";

/** What the sandbox is made to hold, in place of its own placeholders. Every one of these is a thing that must never be on screen in share mode. */
export const ME = {
  address: "0x7a3f91c2d84e5b60a1f93c7d2e48b5a06c1d9e37",
  second: "0x5d20b8e1c4a7f3962e0d8b1c7a45f93e60b2d1a8",
  agent: "0xc41e07b93d5a82f6014be9d7a3c8f21e5d60b9a4",
  builder: "0x9e6b2a4d1f8c3075ae21d94b60c7f38e15a2d0b7",
  names: ["Alice Private Desk", "Bob Hidden Scalps"],
  configPath: "C:\\Users\\jdoe-private\\AppData\\Roaming\\kerf\\kerf.toml",
  recordingDir: "C:\\Users\\jdoe-private\\Documents\\kerf-recordings",
  exePath: "C:\\Users\\jdoe-private\\AppData\\Local\\Programs\\KERF\\kerf.exe",
  themePath: "C:\\Users\\jdoe-private\\AppData\\Roaming\\kerf\\kerf-theme.toml",
  imagePath: "/home/jdoe-private/Pictures/wall.png",
  /** the first characters of the MCP token, as the core sends them: a part of a secret */
  tokenHint: "kt9f\u2026",
  agentName: "Desk Agent Alpha",
};

/**
 * The function the page runs on every message of the simulated core (the audit's hook, tests/v123-audit-run.mjs `HOOK_BODY`): the desk
 * becomes a real one with two saved accounts, and the account's money becomes numbers that are easy to find. Also hooks the canvases. The
 * numbers it writes are recorded in `window.__PRIVATE__` (a list), so the test searches for exactly what the core said.
 */
function buildMangle({ sandbox }) {
  return `(() => {
  const ME = ${JSON.stringify(ME)};
  window.__PRIVATE__ = [];
  window.__CANVAS_TEXT__ = new Set();
  const own = (v) => { const n = typeof v === "string" && v !== "" ? Number(v) : v; if (typeof n === "number" && Number.isFinite(n) && n !== 0) window.__PRIVATE__.push(n); return v; };
  for (const name of ["fillText", "strokeText"]) {
    const real = CanvasRenderingContext2D.prototype[name];
    CanvasRenderingContext2D.prototype[name] = function (text, ...rest) { if (window.__CANVAS_TEXT__.size < 5000) window.__CANVAS_TEXT__.add(String(text)); return real.call(this, text, ...rest); };
  }
  return (m) => {
    if (m.t === "hello") {
      // the answers of the routes that name the person's files and the agent's token: set once, when the sandbox exists (its first message is this one)
      const box = window.__KERF_SANDBOX__;
      if (box && !box.__answers) {
        box.__answers = true;
        box.mangleAnswer = (path, data) => {
          if (path === "/api/mcp" && data) {
            const stdio = { command: ME.exePath, args: ["--mcp", "--config", ME.configPath] };
            return { ...data, ...${sandbox ? "{}" : "{ enabled: true }"}, token_hint: ME.tokenHint, stdio, client_config: { mcpServers: { kerf: stdio } },
              clients: [{ name: ME.agentName, version: "1.4.2", transport: "stdio", last_ms: Date.now() }],
              audit: [{ t_ms: Date.now(), client: ME.agentName, transport: "stdio", method: "tools/call", tool: "get_portfolio_risk", args: JSON.stringify({ account: ME.address, size_usd: 4321.5 }), ok: true, error: null, ms: 12, bytes: 900 }] };
          }
          return undefined;
        };
      }
      return { ...m, sandbox: ${sandbox ? "m.sandbox" : "false"}, config_path: ME.configPath, account: ME.address, account_role: { kind: "master" }, agent: ME.agent, agent_approved: true,
        accounts: [{ name: ME.names[0], address: ME.address }, { name: ME.names[1], address: ME.second }], builder: { ...m.builder, address: ME.builder } };
    }
    if (m.t === "state") {
      const positions = m.positions.map((p, i) => {
        const sign = Number(p.szi) < 0 ? -1 : 1;
        return { ...p, szi: String(sign * own(31.4159 + 2.718 * i)), notional: own(7351.62 + 1111.11 * i), upnl: own((i % 2 === 0 ? 1 : -1) * (137.41 + 19.07 * i)), realized: own((i % 2 === 0 ? -1 : 1) * (59.83 + 3.31 * i)), margin_used: own(1470.32 + 11.11 * i) };
      });
      const orders = m.orders.map((o, i) => ({ ...o, sz: String(own(3.7139 + 0.1111 * i)), orig_sz: String(own(3.7139 + 0.1111 * i)) }));
      const exposure = { ...m.exposure, long_usd: own(98765.43), short_usd: own(12345.67), net_usd: own(86419.76), gross_usd: own(111111.1) };
      const session = { ...m.session, account_value: own(48213.77), withdrawable: own(39127.65), fees_usd: own(23.47), volume_usd: own(91523.38), savings_usd: own(17.29) };
      const recording = m.recording ? { ...m.recording, dir: ME.recordingDir } : m.recording;
      return { ...m, positions, orders, exposure, session, ...(recording ? { recording } : {}) };
    }
    return m;
  };
})()`;
}

export const MANGLE = buildMangle({ sandbox: false });
/** The same, with the hello's own \`sandbox\` flag: the desk the sandbox is, whose MCP simulator answers the Inspector and the connection test. */
export const MANGLE_SANDBOX = buildMangle({ sandbox: true });

/**
 * Runs in the page. `opts`: { strict: amounts must be hidden, terms: strings that must not appear }. Returns the hits.
 * Self-contained: it is sent to the page as source.
 */
export function scanPage(opts) {
  const hits = [];
  const stats = { texts: 0, attributes: 0, fields: 0, canvas: 0, masks: 0 };
  const ADDRESS = /0[xX][0-9a-fA-F]{4,}|0[xX][0-9a-fA-F]{2,}\s?(?:\.{2,3}|…)\s?[0-9a-fA-F]{2,}|\b[0-9a-fA-F]{40,}\b/;
  const PATH = /(?:^|[^A-Za-z0-9:])(?:[A-Za-z]:[\\/]|\\\\[^\s\\/]+[\\/]|~[\\/]|\/(?:Users|home|root|var|opt|etc|tmp|mnt|private|Volumes)\/)/;
  // the session link and a key: never on a screen, in either mode (`/?k=` of the sign-in link, a bearer token, the long hex of a token file)
  const SECRET = /[?&]k=[A-Za-z0-9_-]{6,}|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|\.(?:token|secret)\W{0,3}[A-Za-z0-9._~+/=-]{16,}/i;
  const terms = (opts.terms || []).map((t) => t.toLowerCase());
  const clip = (text) => (text.length > 120 ? text.slice(0, 120) + "..." : text);
  const where = (el) => {
    const parts = [];
    for (let n = el; n && n !== document.body && parts.length < 3; n = n.parentElement) {
      const hook = [...n.attributes].find((a) => a.name.startsWith("data-") && !/^data-(state|radix|index|placement|side|align|orientation|testid)/.test(a.name));
      parts.push(hook ? hook.name.slice(5) : n.tagName.toLowerCase());
    }
    return parts.join("<");
  };
  const forms = new Map();
  const formsOf = (v) => {
    if (forms.has(v)) return forms.get(v);
    const out = new Set();
    const a = Math.abs(v);
    const grouped = (x, d) => x.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
    for (let d = 0; d <= 4; d += 1) {
      const raw = a.toFixed(d);
      // a form is a figure with at least four digits, or one with a distinctive fraction: fewer would be a number the market has as well
      const digits = raw.replace(/\D/g, "").length;
      if (digits >= 4) {
        out.add(raw);
        out.add(grouped(a, d));
      }
    }
    // a compact form needs three digits to be a figure of its own (8.5K is a number the market has as well; 98.8K is not)
    if (a >= 1000) for (let d = 0; d <= 2; d += 1) if (`${(a / 1e3).toFixed(d)}`.replace(/\D/g, "").length >= 3) out.add(`${(a / 1e3).toFixed(d)}K`);
    if (a >= 1e6) for (let d = 1; d <= 3; d += 1) if (`${(a / 1e6).toFixed(d)}`.replace(/\D/g, "").length >= 3) out.add(`${(a / 1e6).toFixed(d)}M`);
    forms.set(v, [...out]);
    return forms.get(v);
  };
  const privateForms = [...new Set((opts.numbers || []).map((n) => Math.abs(n)))].flatMap((n) => formsOf(n).map((form) => ({ form, n })));
  // the longest forms first, so "7,351.62" is reported once and not as its prefixes
  privateForms.sort((x, y) => y.form.length - x.form.length);
  const numberRe = (form) => new RegExp(`(?<![0-9.,])${form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9])`);
  const compiled = privateForms.map((p) => ({ ...p, re: numberRe(p.form) }));
  const PUBLIC = opts.publicSelectors || [];
  const OWN = (opts.ownSelectors || []).join(",");
  // a region of the market's own figures, except the marker of the person's own order in it
  const inPublic = (el) => PUBLIC.length > 0 && el.closest && el.closest(PUBLIC.join(",")) && !(OWN && el.closest(OWN));
  // a price list (`data-public="prices"`) is not taken at its word: a text with dollars in it is one of the list's own, letter for letter, or it is a hit
  const prices = new Set(opts.priceTexts || []);
  const foreign = (text, el) => Boolean(el && el.closest && el.closest('[data-public="prices"]')) && !prices.has(text.trim());
  // a number in front of a market's symbol is a size of the person's ("BUY 15.59 HYPE")
  const symbols = opts.symbols || [];
  const sizeRe = symbols.length > 0 ? new RegExp(`(^|[^A-Za-z0-9_.])[-+−]?\\d[\\d,]*(?:\\.\\d+)?[KMB]?\\s?(?:${symbols.join("|")})(?![A-Za-z0-9])`) : null;
  const check = (text, site, el) => {
    if (!text) return;
    if (text.includes("•••")) stats.masks += 1;
    if (SECRET.test(text)) hits.push({ kind: "secret", where: site, text: clip(text) });
    if (ADDRESS.test(text)) hits.push({ kind: "address", where: site, text: clip(text) });
    if (PATH.test(text)) hits.push({ kind: "path", where: site, text: clip(text) });
    const low = text.toLowerCase();
    for (const t of terms) if (low.includes(t)) hits.push({ kind: "name", where: site, text: clip(text), term: t });
    if (opts.strict) {
      for (const p of compiled) if (p.re.test(text)) { hits.push({ kind: "amount", where: site, text: clip(text), term: p.form }); break; }
      if (/[-+−]?\$\s?\d/.test(text) && (!(el && inPublic(el)) || foreign(text, el))) hits.push({ kind: "dollars", where: site, text: clip(text) });
      if (sizeRe && sizeRe.test(text) && !(el && inPublic(el))) hits.push({ kind: "coinsize", where: site, text: clip(text) });
    }
  };
  // the DOM text: the own text of each element, its text nodes joined (a page writes `$${value}` as two nodes)
  for (const el of document.body.querySelectorAll("*")) {
    if (el.closest("script, style, template, noscript")) continue;
    let own = "";
    for (const child of el.childNodes) if (child.nodeType === Node.TEXT_NODE) own += child.nodeValue;
    if (own.trim()) {
      stats.texts += 1;
      check(own, `text ${where(el)}`, el);
    }
  }
  // an answer of the MCP Inspector is a tree of fields: a field whose name says money or a size (`notional_usd`, `unrealized_pnl`, `size`) must not show its number
  if (opts.strict) {
    const KEY = /(usd|size|\bsz|equity|balance|pnl|notional|margin|amount|qty|quantity|fee|volume|collateral|value|withdrawable)/i;
    for (const leaf of document.body.querySelectorAll("[data-json-leaf]")) {
      const spans = leaf.querySelectorAll(":scope > span");
      if (spans.length < 2) continue;
      const name = spans[0].textContent.replace(/:\s*$/, "");
      const value = spans[1].textContent;
      if (KEY.test(name) && /\d/.test(value)) hits.push({ kind: "amount", where: `answer ${where(leaf)}`, text: clip(`${name}: ${value}`), term: name });
    }
  }
  // the attributes a person can read, and the value of a field
  for (const el of document.body.querySelectorAll("*")) {
    for (const name of ["title", "aria-label", "placeholder", "alt", "aria-description", "aria-valuetext"]) {
      const value = el.getAttribute(name);
      if (value) {
        stats.attributes += 1;
        check(value, `${name} ${where(el)}`, el);
      }
    }
    if ((el.tagName === "INPUT" && !["checkbox", "radio", "range", "file", "button", "submit"].includes(el.type)) || el.tagName === "TEXTAREA") {
      stats.fields += 1;
      check(el.value, `value ${where(el)}`, el);
    }
  }
  check(document.title, "document title", null);
  // the labels of the account's own levels on the chart (the layers of the position and of the orders): one shape, `NAME` or `NAME · •••`; never dots alone, never a figure
  stats.ownLevels = 0;
  stats.maskedLevels = 0;
  if (opts.strict && typeof window.__KERF_CHART_LABELS__ === "function") {
    for (const label of window.__KERF_CHART_LABELS__() || []) {
      if (label.layer !== "position" && label.layer !== "order") continue;
      const text = String(label.text || "").replace(/\s(?:EX|LOC)$/, "").trim();
      if (!text) continue;
      stats.ownLevels += 1;
      if (text.includes("•••")) stats.maskedLevels += 1;
      const masked = /^[A-Z][A-Za-z0-9#.% ]*[A-Za-z0-9%] · •••$/.test(text);
      // (the price tag of a level on the axis is its price alone: every own level has one, and it stays)
      const plain = (/^[A-Z]/.test(text) && !text.includes("•••") && !text.includes("$")) || /^[0-9][0-9,]*(?:\.[0-9]+)?$/.test(text);
      if (!masked && !plain) hits.push({ kind: "shape", where: `chart label (${label.layer})`, text: clip(text) });
    }
  }
  // what the canvases drew
  // the chart's overlays of the market's own figures (a wall of the book, a whale's liquidation) carry dollars that are not the person's
  const canvasPublic = (opts.canvasPublic || []).map((p) => new RegExp(p));
  for (const text of window.__CANVAS_TEXT__ || []) {
    const before = hits.length;
    stats.canvas += 1;
    check(text, "canvas", null);
    if (canvasPublic.some((re) => re.test(text))) for (let i = hits.length - 1; i >= before; i -= 1) if (hits[i].kind === "dollars") hits.splice(i, 1);
  }
  if (window.__CANVAS_TEXT__) window.__CANVAS_TEXT__.clear();
  return { hits, stats };
}

export const readSource = (file) => readFileSync(file, "utf8");
