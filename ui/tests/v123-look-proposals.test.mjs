// Themes and layouts an agent proposes (v1.2.3), the page's side without a browser: what the page reads of the core's push and trusts none of, the words of a card and
// of an outcome, what a preview may show, how a proposed layout is read by the page's own import (and that the desk's mirror of that import, crates/kerf/src/layouts.rs
// `check_import`, refuses the same layouts for the same words: both run crates/kerf/src/testdata/layout_proposal_cases.json), the name a layout is saved under, and that
// nothing on this surface can apply anything but by a click. Then the sandbox's simulated desk, which answers the same tools and routes.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FILE_FORMAT, readImport } from "../src/layoutFile.ts";
import {
  PREVIEW_MS,
  RESULT_MS,
  applyBlock,
  describe,
  emptyTrack,
  kindName,
  leftWords,
  liveLeaving,
  panelsLine,
  previewEnd,
  previewTheme,
  previewWords,
  readLook,
  readLooks,
  refusalCode,
  refusalWords,
  resultOf,
  reviewLayout,
  savedName,
  sourceOf,
  takenIn,
  themeNotes,
  trackLooks,
} from "../src/lookProposals.ts";
import { MASK, hideIdentity, setIdentityTerms, setShare } from "../src/shareMode.ts";
import { agentTermsOf, termsOf } from "../src/shareTerms.ts";
import { captureWorkspace, presetWorkspace } from "../src/workspaceTree.ts";
import { DemoDesk } from "../src/demo/sim.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = 1_795_800_000_000;

const row = (over = {}) => ({
  id: "th-1a2b3c4d",
  kind: "theme",
  source: "mcp",
  client: "claude",
  label: "mcp:claude",
  title: "Nord",
  reason: "a calmer look for the evening",
  ttl_s: 45,
  created_ms: NOW,
  expires_ms: NOW + 45_000,
  expires_in_ms: 45_000,
  status: "pending",
  status_reason: null,
  decided_ms: null,
  decided_by: null,
  mode: "paper",
  summary: { swatches: [{ token: "canvas", color: "#0e1117" }, { token: "accent", color: "#88c0d0" }], colors: 6, chart_colors: 1, fonts: true, background_image: false },
  applied: null,
  can_undo: false,
  ...over,
});

// ---- what the page reads of the push

test("a row of the push is read field by field: what is not one is dropped, what is text is cleaned and bounded", () => {
  const p = readLook(row());
  assert.deepEqual([p.id, p.kind, p.status, p.title, p.client], ["th-1a2b3c4d", "theme", "pending", "Nord", "claude"]);
  assert.equal(readLook({ ...row(), kind: "order" }), null, "a row of another kind is not a look");
  assert.equal(readLook({ ...row(), status: "executed" }), null);
  assert.equal(readLook({ ...row(), id: "" }), null);
  assert.equal(readLook({ ...row(), created_ms: "now" }), null);
  assert.equal(readLook(null), null);
  assert.equal(readLook([row()]), null);
  // a swatch is a colour the page checked, never text that could be a style
  const mixed = readLook(row({ summary: { swatches: [{ token: "canvas", color: "#0e1117" }, { token: "x", color: "red" }, { token: "y", color: "url(http://evil.example/x)" }, { token: "Z;", color: "#112233" }, { token: "bid", color: "#A5BF8E" }, { token: "ask", color: "#12" }], panels: ["chart", "<script>", "order", 5] } }));
  assert.deepEqual(mixed.summary.swatches, [{ token: "canvas", color: "#0e1117" }, { token: "bid", color: "#a5bf8e" }]);
  assert.deepEqual(mixed.summary.panels, ["chart", "order"]);
  // the agent's words: control and direction characters go, the length is held
  const loud = readLook(row({ title: "No‮rd\u0007​", reason: `see\n\n\n${"x".repeat(400)}`, client: `a\u0000${"n".repeat(80)}` }));
  assert.equal(loud.title, "Nord");
  assert.ok(Array.from(loud.reason).length <= 280 && loud.reason.endsWith("…"));
  assert.ok(Array.from(loud.client).length <= 40);
  assert.equal(readLook(row({ title: "" })).title, "Unnamed theme");
  assert.equal(readLook(row({ kind: "layout", title: "" })).title, "Layout");
});

test("the feed: waiting ones oldest first, the decided as they came, nothing from a core that sends none", () => {
  assert.equal(readLooks(undefined), null);
  assert.equal(readLooks("x"), null);
  const feed = readLooks({ pending: [row({ id: "th-2", created_ms: NOW + 5 }), row({ id: "th-1" }), { junk: 1 }], finished: [row({ id: "ly-9", kind: "layout", status: "applied" })], finished_total: 12 });
  assert.deepEqual(feed.pending.map((p) => p.id), ["th-1", "th-2"]);
  assert.deepEqual(feed.finished.map((p) => p.id), ["ly-9"]);
  assert.equal(feed.finished_total, 12);
  assert.deepEqual(readLooks({}).pending, []);
});

// ---- the words of a card

test("who proposed it, what it is, how long is left, and when Apply may be pressed", () => {
  const p = readLook(row());
  assert.equal(kindName(p), "Theme");
  assert.equal(sourceOf(p), "mcp:claude");
  assert.equal(sourceOf({ source: "mcp", client: "claude", label: undefined }), "mcp:claude");
  assert.equal(describe(p), "6 colours, 1 chart colour, fonts");
  const layout = readLook(row({ kind: "layout", id: "ly-1", summary: { panels: ["chart", "order"] } }));
  assert.equal(describe(layout), "2 panels on a free workspace");
  assert.equal(describe(readLook(row({ kind: "layout", summary: { panels: [] } }))), "the classic page, with the settings of a saved layout");
  assert.deepEqual(leftWords(p, NOW + 3_000), { text: "0:42", ms: 42_000 });
  assert.equal(leftWords(p, NOW + 60_000).text, "expired");
  const ctx = { now: NOW + 1_000, viewOnly: false, busy: false };
  assert.equal(applyBlock(p, ctx), null);
  assert.equal(applyBlock(p, { ...ctx, now: NOW + 46_000 }), "Expired");
  assert.equal(applyBlock(p, { ...ctx, busy: true }), "Working");
  assert.match(applyBlock(p, { ...ctx, viewOnly: true }), /^View-only window/);
  assert.equal(applyBlock({ ...p, status: "applied" }, ctx), "Already decided");
});

test("what became of it, in plain words", () => {
  const p = (over) => readLook(row(over));
  assert.deepEqual(resultOf(p({ status: "applied", applied: { changed: true, backed_up: true } })), { text: 'Theme "Nord" applied', tone: "ok" });
  assert.equal(resultOf(p({ status: "applied", applied: { changed: false } })).text, 'Theme "Nord" is your theme already: nothing changed');
  assert.equal(resultOf(p({ status: "applied", applied: { changed: true, undone_ms: NOW } })).text, 'Theme "Nord" was applied and taken back');
  assert.equal(resultOf(p({ kind: "layout", title: "Beside", status: "applied", applied: { saved_as: "claude: Beside" } })).text, 'Layout "Beside" saved as the layout "claude: Beside"');
  assert.equal(resultOf(p({ status: "rejected" })).text, 'Theme "Nord" rejected');
  assert.deepEqual(resultOf(p({ status: "expired", status_reason: "not decided within 45 s" })), { text: 'Theme "Nord" expired: not decided within 45 s', tone: "warn" });
  assert.equal(resultOf(p({ status: "cancelled", status_reason: "cancelled by PAUSE BOTS" })).text, 'Theme "Nord" cancelled: by PAUSE BOTS');
  assert.deepEqual(resultOf(p({ status: "refused", status_reason: "background.image: there is no such file in the config folder" })), { text: 'Theme "Nord" not applied: background.image: there is no such file in the config folder', tone: "error" });
});

test("a refusal of the desk is told in the page's words, and its code is read from the error", () => {
  assert.equal(refusalCode({ code: "name_taken" }), "name_taken");
  assert.equal(refusalCode({ raw: "expired: proposal th-1 ran out of time (45 s): nothing was changed" }), "expired");
  assert.equal(refusalCode(new Error("Hyperliquid said: not_applied: the theme was not written")), "not_applied");
  assert.equal(refusalCode(new Error("no code here")), "");
  assert.match(refusalWords("expired", "").text, /^It expired before it was decided/);
  assert.match(refusalWords("view_only", "").text, /Another window holds the control/);
  assert.match(refusalWords("name_taken", "name_taken: a layout is already called \"x\"").text, /^A layout of that name exists already/);
  assert.equal(refusalWords("not_applied", "not_applied: the theme was not written: background.image: gone").text, "the theme was not written: background.image: gone");
});

test("share mode hides the names agents gave themselves on a theme or a layout card as it does on an order's: the agents' terms read the looks, the person's terms never carry an agent", () => {
  const snapshot = { hello: null, desks: null, state: { proposals: { pending: [], finished: [], looks: { pending: [{ label: "mcp:acme-agent", client: "acme-agent" }], finished: [{ label: "mcp:old-agent", client: "old-agent" }] } } } };
  // an agent's name is a term of its own (src/shareTerms.ts `agentTermsOf`, the "proposals" source of the page): `termsOf` is the person's accounts and paths and carries none
  assert.deepEqual([...new Set(agentTermsOf(snapshot))].sort(), ["acme-agent", "mcp:acme-agent", "mcp:old-agent", "old-agent"]);
  assert.deepEqual(termsOf(snapshot), [], "the person's terms carry no agent's name");
  // what the page does with them (src/shareScrub.ts): the look's agent is dots in a card, the preview bar, a log line and a tooltip, and the setting shows it
  try {
    setIdentityTerms(agentTermsOf(snapshot), "proposals");
    setShare({ on: true, amounts: true, corner: false, agents: false });
    // the card's own label ("mcp:acme-agent") is a term too, and the longest term goes first: the whole label is dots
    assert.equal(hideIdentity("Previewing mcp:acme-agent's theme"), `Previewing ${MASK}'s theme`);
    assert.equal(hideIdentity('theme proposal th-1 "Dusk" (by mcp:old-agent): waiting for a person'), `theme proposal th-1 "Dusk" (by ${MASK}): waiting for a person`);
    setShare({ agents: true });
    assert.equal(hideIdentity("Previewing mcp:acme-agent's theme"), "Previewing mcp:acme-agent's theme");
  } finally {
    setIdentityTerms([], "proposals");
    setShare({ on: false, amounts: true, corner: false, agents: false });
  }
});

// ---- the preview of a theme: this page only

test("a preview shows what the page's own reading of a theme file takes, never a picture, and ends by itself", () => {
  const theme = previewTheme({ name: "N", colors: { bid: "#A5BF8E", "Bad;": "#fff", ask: "url(x)" }, background: { image: "wall.png", dim: 0.4 }, evil: "<script>", shape: { gap_px: 4 } });
  assert.deepEqual(theme, { name: "N", colors: { bid: "#a5bf8e" }, shape: { gap_px: 4 }, background: { dim: 0.4 } });
  assert.deepEqual(previewTheme("nothing"), {});
  assert.equal(previewEnd(1_000, 1_000 + 20_000), 21_000, "never past the proposal's time");
  assert.equal(previewEnd(0, 10 ** 9), PREVIEW_MS);
  assert.equal(previewWords({ agent: "mcp:claude" }), "Previewing mcp:claude's theme");
  // what the page will not use is said before Apply
  assert.deepEqual(themeNotes({ colors: { bid: "#a5bf8e" } }), []);
  assert.match(themeNotes({ colors: { hotpink: "#ff69b4" } })[0], /has no colour of that name/);
});

// ---- a layout, read by the page's own import

test("a proposed layout is read as a layouts file is: what the import refuses is refused, what it leaves out stays out", () => {
  const workspace = captureWorkspace(presetWorkspace("clean", "large"));
  const good = reviewLayout({ v: 2, tab: "smart", workspace }, "Beside");
  assert.equal(good.ok, true);
  assert.deepEqual([...good.panels].sort(), ["chart", "dom", "markets", "order", "positions"]);
  assert.equal(panelsLine(["chart", "order"]), "chart, order");
  assert.equal(panelsLine(Array.from({ length: 10 }, (_, i) => `p${i}`)), "p0, p1, p2, p3, p4, p5, p6, p7 and 2 more");
  assert.equal(panelsLine([]), "no panels: the classic page");
  // a panel of a kind this desk does not have is left out, with its reason
  const odd = reviewLayout({ v: 2, workspace: { root: null, panels: { x: { kind: "hologram" } } } }, "Odd");
  assert.equal(odd.ok, true);
  assert.ok(odd.notes.some((note) => /hologram/.test(note) && /left out/.test(note)), odd.notes.join("|"));
  // script code is never taken
  const scripted = reviewLayout({ v: 1, charts: { layout: "2", scripts: [[{ name: "x", source: "buy()" }]] } }, "S");
  assert.equal(scripted.ok, true);
  assert.equal(scripted.layout.charts.scripts, undefined);
  // the import's own refusals, in its own words
  assert.deepEqual(reviewLayout({ tab: "smart" }, "x"), { ok: false, error: 'no layout in this file can be used: "x": this layout has no version' });
  assert.match(reviewLayout({ v: 9 }, "x").error, /newer KERF \(format 9\)/);
  assert.match(reviewLayout([1, 2], "x").error, /it holds no layout object/);
});

const CASES = path.join(UI, "../crates/kerf/src/testdata/layout_proposal_cases.json");

function tree(levels) {
  let node = { type: "panel", id: "leaf" };
  for (let i = 0; i < levels; i += 1) node = { type: "split", children: [node] };
  return node;
}

/** The layout a case names by how it is made (the core's test builds the same ones). */
function generated(spec) {
  switch (spec.kind) {
    case "blob":
      return { v: 1, blob: "x".repeat(spec.n) };
    case "nest": {
      let deep = [];
      for (let i = 1; i < spec.levels; i += 1) deep = [deep];
      return { v: 1, deep };
    }
    case "panels":
      return { v: 2, workspace: { root: { type: "split", children: Array.from({ length: spec.n }, (_, i) => ({ type: "panel", id: `p${i}` })) } } };
    case "tree":
      return { v: 2, workspace: { root: tree(spec.levels) } };
    case "tree-v1":
      return { v: 1, workspace: { root: tree(spec.levels) } };
    case "wide-and-deep":
      return { v: 2, workspace: { root: { type: "split", children: [tree(11), ...Array.from({ length: 120 }, (_, i) => ({ type: "panel", id: `p${i}` }))] } } };
    default:
      throw new Error(`no such generator ${spec.kind}`);
  }
}

/** The page's words after the layout's name (`no layout in this file can be used: "Name": <reason>`), or the whole error of a file that is refused whole. */
const reasonOf = (error) => /^no layout in this file can be used: (?:layout \d+: |"(?:[^"\\]|\\.)*": )?(.*)$/s.exec(error)?.[1] ?? error;

test("the desk's mirror of the import and the import itself agree on every case of the shared file", { skip: !existsSync(CASES) && "the core's test data is not here" }, () => {
  const { cases } = JSON.parse(readFileSync(CASES, "utf8"));
  assert.ok(cases.length >= 25);
  for (const c of cases) {
    const layout = c.layout_gen ? generated(c.layout_gen) : c.layout;
    const read = readImport(JSON.stringify({ kerf_layouts: FILE_FORMAT, layouts: [{ name: c.name ?? "Case", layout }] }));
    if (c.expect === "ok") {
      assert.equal(read.ok, true, `${c.id}: ${read.ok ? "" : read.error}`);
      assert.equal(read.items.length, 1, c.id);
    } else {
      assert.equal(read.ok, false, `${c.id}: the import takes it`);
      assert.equal(reasonOf(read.error), c.reason, c.id);
    }
  }
});

// ---- the name a layout is saved under

test("a layout is saved under the agent's name and its title, in at most 40 characters, and never over a layout that is there", () => {
  const none = () => false;
  assert.equal(savedName("mcp:claude", "Beside", none), "claude: Beside");
  assert.equal(savedName("mcp:a-very-long-agent-name-indeed", "Beside the chart for scalping on the open", none).length <= 40, true);
  assert.equal(Array.from(savedName("mcp:a-very-long-agent-name-indeed", "x".repeat(80), none)).length <= 40, true);
  const taken = takenIn([{ name: "Claude: Beside" }, { name: "claude: Beside 2" }]);
  assert.equal(savedName("mcp:claude", "Beside", taken), "claude: Beside 3", "letter case aside, a number ends the name");
  const full = takenIn([{ name: "mcp".repeat(0) + "x".repeat(0) }]);
  assert.equal(savedName("mcp:claude", "T", full), "claude: T");
  // a name made of control characters and white space has a reason to exist anyway
  assert.equal(savedName("mcp:", "  \u0007 ", none), "agent:");
});

// ---- what the page remembers between two pushes

test("an outcome line follows a proposal that leaves the queue, and not one that was decided before the page was open", () => {
  const waiting = readLooks({ pending: [row()], finished: [row({ id: "th-old", status: "applied" })] });
  let track = trackLooks(emptyTrack(), waiting, NOW);
  assert.deepEqual(track.leaving, [], "the first push is the baseline");
  const decided = readLooks({ pending: [], finished: [row({ status: "applied", applied: { changed: true }, can_undo: true }), row({ id: "th-old", status: "applied" })] });
  track = trackLooks(track, decided, NOW + 1_000);
  assert.deepEqual(track.leaving.map((l) => [l.id, l.look.status]), [["th-1a2b3c4d", "applied"]]);
  // an applied theme that can be taken back stays a little longer
  assert.equal(liveLeaving(track, decided, NOW + RESULT_MS + 1_000).length, 1);
  assert.equal(liveLeaving(track, decided, NOW + 60_000).length, 0);
  // gone with no final row: said as what it most likely was
  const gone = trackLooks(trackLooks(emptyTrack(), waiting, NOW), readLooks({ pending: [], finished: [] }), NOW + 50_000);
  assert.equal(gone.leaving[0].look.status, "expired");
  const early = trackLooks(trackLooks(emptyTrack(), waiting, NOW), readLooks({ pending: [], finished: [] }), NOW + 2_000);
  assert.equal(early.leaving[0].look.status, "cancelled");
});

// ---- nothing here applies anything by itself

const SRC = path.join(UI, "src");
const source = (name) => readFileSync(path.join(SRC, name), "utf8");

test("nothing on this surface draws markup or reaches a route that applies, but through the proposal's own routes and a click", () => {
  const component = source("components/LookProposals.tsx");
  const store = source("lookProposalsStore.ts");
  const logic = source("lookProposals.ts");
  for (const [name, text] of [["LookProposals.tsx", component], ["lookProposalsStore.ts", store], ["lookProposals.ts", logic]]) {
    assert.ok(!/dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(/.test(text), `${name} draws or runs text`);
    assert.ok(!/href=|<a\s|window\.open|location\./.test(text), `${name} has a link: an agent's words are never a link`);
  }
  // the requests: the proposal's own routes and the queue's reject, and the layouts' list the page reads before it names a layout
  const calls = [...store.matchAll(/\b(?:post|get)(?:<[^>]*>)?\(\s*`([^`]*)`/g)].map((m) => m[1].replace(/\$\{[^}]*\}/g, "{id}"));
  assert.deepEqual([...new Set(calls)].sort(), ["/api/look-proposals/{id}", "/api/look-proposals/{id}/apply", "/api/look-proposals/{id}/undo", "/api/proposals/{id}/reject"]);
  assert.ok(!/saveTheme|resetTheme|\/api\/theme|\/api\/layouts\/save|\/api\/orders|\/api\/chase|confirm/i.test(store), "the store reaches no route that saves a look or trades, and never confirms");
  // Apply is a button's click: every call of applyLook in the component is an onClick
  const applies = component.split("\n").filter((line) => /\bapplyLook\(/.test(line));
  assert.ok(applies.length >= 2);
  for (const line of applies) assert.match(line, /onClick=\{\(\) => void applyLook\(/, line);
  // and nothing reads a key: a look has no hotkey
  assert.ok(!/useBindings|aria-keyshortcuts|onKeyDown|hotkey/i.test(component));
});

// ---- the sandbox's simulated desk answers the same tools and routes

function rig() {
  const sim = new DemoDesk({ seed: 42, now: NOW, warmupTicks: 50 });
  sim.attach(() => {});
  let id = 0;
  let session = null;
  const rpc = (method, params) => {
    const answer = sim.mcpRpc({ jsonrpc: "2.0", id: (id += 1), method, ...(params === undefined ? {} : { params }) }, session);
    if (method === "initialize" && answer.session) session = answer.session;
    return answer;
  };
  rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "claude-desktop", version: "1" } });
  const call = (name, args = {}) => rpc("tools/call", { name, arguments: args });
  const data = (name, args = {}) => {
    const { body } = call(name, args);
    assert.equal(body.result.isError, false, `${name}: ${body.result.content?.[0]?.text}`);
    return body.result.structuredContent;
  };
  const failure = (name, args = {}) => {
    const { body } = call(name, args);
    assert.equal(body.result?.isError, true, `${name} ${JSON.stringify(args)} should have failed`);
    return body.result.content[0].text;
  };
  const names = () => rpc("tools/list").body.result.tools.map((tool) => tool.name);
  return { sim, rpc, call, data, failure, names };
}

const nord = () => ({ name: "Nord", colors: { canvas: "#0e1117", accent: "#88c0d0", bid: "#a5bf8e", ask: "#d48d92" }, shape: { gap_px: 4 } });

test("the sandbox offers the two look tools with read-only off and the switch on, and refuses with the core's words otherwise", () => {
  const { sim, call, data, names } = rig();
  assert.ok(!names().includes("propose_theme"));
  const off = "switch read-only off in Setup -> MCP to let an agent propose a theme or a layout (a person still applies each one at the desk)";
  assert.equal(call("propose_theme", { theme: nord() }).body.error.message, off);
  sim.request("POST", "/api/mcp/config", { read_only: false });
  assert.deepEqual(names().slice(-2), ["propose_theme", "propose_layout"]);
  const tool = sim.mcpRpc({ jsonrpc: "2.0", id: 99, method: "tools/list" }, null).body.result.tools.find((t) => t.name === "propose_theme");
  assert.equal(tool.annotations.readOnlyHint, false, "a tool that asks for something is not a read");
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.equal(tool.inputSchema.properties.theme.additionalProperties, false);
  assert.equal(sim.request("GET", "/api/mcp").body.data.propose_look, true);
  sim.request("POST", "/api/mcp/config", { propose_look: false });
  assert.ok(!names().includes("propose_theme") && names().includes("propose_order"), "orders stay");
  assert.match(call("propose_layout", { layout: { v: 1 } }).body.error.message, /^switch "May propose themes and layouts" on in Setup -> MCP/);
  sim.request("POST", "/api/mcp/config", { propose_look: true });
  assert.equal(data("propose_theme", { theme: nord() }).status, "pending");
});

test("a theme proposed in the sandbox: refused at the call for what a file refuses, waits, is applied by the page's route, and can be taken back", () => {
  const { sim, data, failure } = rig();
  sim.request("POST", "/api/mcp/config", { read_only: false });
  for (const [args, word] of [
    [{ theme: nord(), order: { coin: "BTC" } }, "unknown argument 'order'"],
    [{ theme: [1] }, "theme is an object"],
    [{ theme: { colors: { bid: "nope" } } }, "theme_invalid: colors.bid"],
    [{ theme: { mood: 1 } }, "theme_invalid: mood: unknown section or key"],
    [{ theme: { background: { image: "https://evil.example/w.png" } } }, "theme_invalid: background.image"],
    [{ theme: { name: "<script>alert(1)</script>" } }, "bad_look: name is plain words"],
    [{ theme: nord(), reason: "<b>now</b>" }, "bad_look: reason is plain words"],
  ]) assert.ok(failure("propose_theme", args).includes(word), word);
  assert.deepEqual(sim.proposals.view().looks.pending, []);
  const made = data("propose_theme", { theme: nord(), reason: "calmer", ttl_seconds: 120 });
  assert.match(made.proposal_id, /^th-[0-9a-f]{8}$/);
  assert.deepEqual([made.kind, made.status, made.expires_in_s], ["theme", "pending", 120]);
  const view = sim.request("GET", "/api/proposals").body.data;
  assert.equal(view.looks.pending.length, 1);
  assert.equal(view.looks.pending[0].summary.swatches[0].token, "canvas");
  assert.equal(view.looks.pending[0].payload, undefined, "the push is a description");
  assert.deepEqual([view.pending.length, view.used.look_pending], [0, 1], "not an order");
  assert.ok(failure("propose_theme", { theme: nord() }).startsWith("limit_one_per_kind: "));
  // the page reads the payload, then applies it
  const read = sim.request("GET", `/api/look-proposals/${made.proposal_id}`).body.data;
  assert.equal(read.payload.colors.accent, "#88c0d0");
  assert.equal(sim.request("GET", "/api/theme").body.data.source, "default");
  const done = sim.request("POST", `/api/look-proposals/${made.proposal_id}/apply`, {}).body.data;
  assert.deepEqual([done.proposal.status, done.changed, done.can_undo], ["applied", true, true]);
  assert.equal(sim.request("GET", "/api/theme").body.data.theme.colors.accent, "#88c0d0");
  assert.deepEqual(data("get_proposals", { id: made.proposal_id }).proposals.map((p) => [p.kind, p.status, p.decided_by]), [["theme", "applied", "desk"]]);
  // one click back
  assert.equal(sim.request("POST", `/api/look-proposals/${made.proposal_id}/undo`, {}).body.ok, true);
  assert.equal(sim.request("GET", "/api/theme").body.data.source, "default");
  assert.equal(sim.request("POST", `/api/look-proposals/${made.proposal_id}/undo`, {}).body.ok, false, "not twice");
  assert.ok(sim.request("GET", "/api/mcp").body.data.audit.some((r) => r.method === "proposal/applied" && r.tool === "propose_theme" && r.transport === "desk"));
});

test("a layout proposed in the sandbox is saved as a new layout, never over one, and the kill switches clear what waits", () => {
  const { sim, data, failure } = rig();
  sim.request("POST", "/api/mcp/config", { read_only: false });
  const workspace = captureWorkspace(presetWorkspace("clean", "large"));
  assert.ok(failure("propose_layout", { layout: { tab: "smart" } }).startsWith("bad_look: this layout has no version"));
  assert.ok(failure("propose_layout", { layout: { v: 2 }, name: "<b>" }).includes("name is plain words"));
  sim.request("POST", "/api/layouts/save", { name: "Mine", layout: { v: 1, tab: "radar" } });
  const made = data("propose_layout", { layout: { v: 2, tab: "smart", workspace, charts: { scripts: [[{ name: "x" }]] } }, name: "Beside", reason: "the order panel next to the chart" });
  assert.match(made.proposal_id, /^ly-/);
  const waiting = sim.request("GET", "/api/proposals").body.data.looks.pending[0];
  assert.equal(waiting.title, "Beside");
  assert.deepEqual([...waiting.summary.panels].sort(), ["chart", "dom", "markets", "order", "positions"]);
  const taken = sim.request("POST", `/api/look-proposals/${made.proposal_id}/apply`, { name: "mine", layout: { v: 1 } });
  assert.equal(taken.body.ok, false);
  assert.match(taken.body.error, /^name_taken: /);
  const done = sim.request("POST", `/api/look-proposals/${made.proposal_id}/apply`, { name: "claude-desktop: Beside", layout: { v: 1, tab: "smart" } }).body.data;
  assert.equal(done.saved_as, "claude-desktop: Beside");
  const names = sim.request("GET", "/api/layouts").body.data.layouts.map((l) => l.name);
  assert.deepEqual(names, ["Mine", "claude-desktop: Beside"]);
  assert.equal(data("get_proposals", { id: made.proposal_id }).proposals[0].saved_as, "claude-desktop: Beside");
  // a second one, cleared by a kill switch like the orders are
  const again = data("propose_layout", { layout: { v: 1 } });
  assert.equal(sim.request("GET", "/api/proposals").body.data.looks.pending.length, 1);
  sim.proposals.clear("CANCEL ALL");
  assert.equal(sim.request("GET", "/api/proposals").body.data.looks.pending.length, 0);
  assert.deepEqual(data("get_proposals", { id: again.proposal_id }).proposals.map((p) => [p.status, p.status_reason]), [["cancelled", "cancelled by CANCEL ALL"]]);
});

test("the queue's length is shared with the orders, and an order row says it is an order", () => {
  const { sim, data, failure } = rig();
  sim.request("POST", "/api/mcp/config", { read_only: false });
  sim.request("POST", "/api/proposals/settings", { max_pending: 2 });
  data("propose_theme", { theme: nord() });
  data("propose_order", { coin: "BTC", side: "buy", size_usd: 20 });
  assert.match(failure("propose_layout", { layout: { v: 1 } }), /^limit_pending: 2 proposals are waiting, the limit is 2/);
  const rows = data("get_proposals", {}).proposals;
  assert.deepEqual(rows.map((r) => r.kind).sort(), ["order", "theme"]);
  assert.equal(previewWords({ agent: "x" }), "Previewing x's theme");
});
