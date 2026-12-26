// The net of share mode, in a real browser on the simulated desk (headless Chrome): every screen of the audit's tours, and the screens of 1.2.3 the
// audit does not reach (an agent's proposals, the Agent Scorecard, the copy desk), are walked with share mode on and searched for what must not be
// on screen: an address (full or shortened), a path of this computer, the names of the accounts, and, at the strict level, every figure the core
// sent as a balance, equity, margin, P&L or size (recorded as the messages go through, in the forms the page writes a number in) and every dollar
// amount that is not in one of the market's own regions. The text, the attributes a person can read, the value of every field, the title of the
// document and the text the charts draw are searched. Zero hits.
// The same walk with share mode OFF must find them (so the net is shown to catch what it is looking for), and the relaxed level (amounts shown)
// must hide the identity and leave the figures.
//
// The sandbox of the walk is made to hold recognisable values (tests/v123-share-lib.mjs); tests/v123-share-walk.mjs runs the same from the command line.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, before, test } from "node:test";
import { skip } from "./desk-page.mjs";
import { buildSandboxHere } from "./v123-visual-lib.mjs";
import { summarise, walk } from "./v123-share-walk.mjs";

let sandboxDir = null;

before(() => {
  if (skip) return;
  sandboxDir = buildSandboxHere("kerf-share-net-");
});

after(() => {
  if (sandboxDir) rmSync(sandboxDir, { recursive: true, force: true });
});

/** The screens that must have been walked, by the ids the tours give them. */
const MUST_REACH = [
  "ws-classic/positions",
  "ws-clean/positions",
  "ws-scalper/positions",
  "ws-orderflow/positions",
  "bottom-classic/positions-filled",
  "bottom-classic/orders-filled",
  "bottom-classic/log-filled",
  "bottom-classic/analytics-filled",
  "bottom-classic/desks-filled",
  "bottom-classic/proposals-filled",
  "setup/account-basic",
  "setup-real/account-advanced",
  "dialogs-header/desk-health",
  "dialogs-header/account-menu",
  "dialogs-header/accounts-window",
  "dialogs-header/scorecard",
  "pop-positions/filled",
  "pop-chart/filled",
  "pop-panel-xray/filled",
  "share-proposals/notices",
  "share-proposals/scorecard-agents",
  "share-copy/copy-followers",
  "left-panel/xray-dossier",
  // 1.2.3: the dialogs and cards that name a file of this computer, a token or an agent
  "share-connect/open",
  "share-connect/tested",
  "share-connect/copy-blocks-open",
  "share-connect-live/open",
  "share-connect-live/copy-blocks-open",
  "share-mcp/setup",
  "share-mcp/inspector-get_portfolio_risk",
  "share-mcp/inspector-analyze_trade_journal",
  "share-appearance/appearance",
  "share-strategies/strategies",
  "share-strategies/backtest",
  "share-proposals/notices",
  "share-proposals/armed-and-history",
];

const lines = (hits) => hits.map((h) => `${h.kind} ${h.where}: ${h.text}${h.term ? ` [${h.term}]` : ""}`);

test("share mode, strict: no address, path, name, balance, P&L, size or dollar amount of the person's is on any screen", { skip, timeout: 1_800_000 }, async (t) => {
  const { results } = await walk({ share: "1", sandboxDir, workers: 2 });
  const ids = new Set(results.map((r) => r.id));
  await t.test("the screens that carry the identity and the money were reached, and have text", () => {
    assert.deepEqual(MUST_REACH.filter((id) => !ids.has(id)), [], "screens of the net that were not walked");
    assert.ok(results.length >= 200, `${results.length} screens`);
    const thin = results.filter((r) => (r.stats?.texts ?? 0) < 5).map((r) => r.id);
    assert.deepEqual(thin, [], "screens with almost no text: the walk looked at nothing");
    assert.ok(results.reduce((sum, r) => sum + (r.stats?.masks ?? 0), 0) > 500, "the dots are on screen");
    // the own levels of the chart were looked at, and some of them carried a size (so "one shape" is a result and not an empty loop)
    assert.ok(results.reduce((sum, r) => sum + (r.stats?.ownLevels ?? 0), 0) > 20, "own-level labels were checked");
    assert.ok(results.reduce((sum, r) => sum + (r.stats?.maskedLevels ?? 0), 0) > 0, "some own-level labels carried a size, written NAME · •••");
  });
  await t.test("the SHARE MODE chip is on every screen (nobody trades blind by accident)", () => {
    assert.deepEqual(results.filter((r) => !r.stats?.chip).map((r) => r.id), []);
  });
  await t.test("zero hits", () => {
    const hits = summarise(results);
    assert.deepEqual(lines(hits), [], "what share mode left on screen");
  });
});

test("share mode, relaxed (amounts shown): the identity is hidden and the figures stay", { skip, timeout: 900_000 }, async () => {
  const tours = /^(ws-|bottom-classic|setup$|dialogs-header|share-)/;
  const { results } = await walk({ share: "identity", scan: "strict", tours, sandboxDir, workers: 2 });
  const hits = summarise(results);
  assert.deepEqual(lines(hits.filter((h) => ["address", "path", "name"].includes(h.kind))), [], "the identity is hidden at the relaxed level too");
  assert.ok(hits.some((h) => h.kind === "amount"), "the figures of the account are on screen at the relaxed level");
  assert.ok(hits.some((h) => h.kind === "dollars"), "so are its dollars");
});

test("share mode off: the net finds every kind of thing it looks for (so a zero is a result)", { skip, timeout: 900_000 }, async () => {
  const tours = /^(ws-|bottom-classic|setup$|setup-real|dialogs-header|share-|pop-positions|pop-chart)/;
  const { results } = await walk({ share: "off", tours, sandboxDir, workers: 2 });
  const hits = summarise(results);
  const kinds = new Set(hits.map((h) => h.kind));
  for (const kind of ["address", "path", "name", "amount", "dollars"]) assert.ok(kinds.has(kind), `nothing of kind ${kind} was found with share mode off`);
  const where = (kind) => new Set(hits.filter((h) => h.kind === kind).map((h) => h.where.split(" ")[0]));
  assert.ok(where("address").has("text") && where("address").has("title"), "an address in the text and in a tooltip");
  assert.ok(hits.some((h) => h.kind === "address" && /0x[0-9a-f]{4}\.\.\./.test(h.text)), "a shortened address");
  assert.ok(hits.some((h) => h.kind === "address" && /0x[0-9a-f]{40}/.test(h.text)), "an address in full");
  assert.ok(hits.some((h) => h.kind === "path" && /Users/.test(h.text)), "the path of the config");
  assert.ok(hits.some((h) => h.kind === "amount" && h.where.startsWith("text")), "a figure in a table");
  assert.ok(results.every((r) => !r.stats?.chip), "no chip while share mode is off");
  // the surfaces of 1.2.3 hold what they should (so their zero is a result too): the token's first characters, the folder of the user, the theme file, an image path, the recording folder, an answer's money
  assert.ok(hits.some((h) => /kt9f/.test(h.text)), "the first characters of the token");
  // a copy block shows the files' names only and folds the rest (owner 22.12): the program's path is on no screen, share mode off too; Copy still takes it
  assert.ok(!hits.some((h) => h.kind === "path" && /AppData\\Local\\Programs\\KERF\\kerf\.exe/.test(h.text)), "the program's path in a copy block");
  assert.ok(hits.some((h) => h.kind === "path" && /kerf-theme\.toml/.test(h.text)), "the theme file's path");
  assert.ok(hits.some((h) => h.kind === "path" && /wall\.png/.test(h.text)), "the path of a background image");
  assert.ok(hits.some((h) => h.kind === "path" && /kerf-recordings/.test(h.text)), "the recording folder");
  assert.ok(hits.some((h) => h.kind === "amount" && h.where.startsWith("answer")), "a figure of the account in an answer of the Inspector");
});
