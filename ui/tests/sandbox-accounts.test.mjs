// What the sandbox answers for the multi-account overview, the sub-account list, the signed
// webhook and the desk window (src/demo/sim.ts): the desk's own envelope, simulated figures that
// move with the simulated positions, and a plain refusal for what only the real desk can do.
// Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoDesk } from "../src/demo/sim.ts";

const NOW = 1_795_800_000_000;

function desk(seed = 7) {
  const sim = new DemoDesk({ seed, now: NOW, warmupTicks: 400 });
  const messages = [];
  sim.attach((message) => messages.push(message));
  const post = (path, body = {}) => sim.request("POST", path, body);
  const ok = (path, body = {}) => {
    const answer = post(path, body);
    assert.equal(answer.body.ok, true, `${path}: ${answer.body.error}`);
    return answer.body.data;
  };
  return { sim, messages, post, ok };
}

function assertFinite(value, path = "$") {
  if (typeof value === "number") assert.ok(Number.isFinite(value), `${path} is ${value}`);
  else if (Array.isArray(value)) value.forEach((item, i) => assertFinite(item, `${path}[${i}]`));
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) assertFinite(item, `${path}.${key}`);
}

test("hello says the sandbox is shown in a browser tab, with no native window and no notifications", () => {
  const hello = desk().messages.find((message) => message.t === "hello");
  // `notify_mode` is the choice the desk keeps (Critical Only by default); `notifications: false` is this tab, which never sends one
  assert.deepEqual(hello.window, { shown: "browser", native_built: false, note: null, notify_mode: "critical", notifications: false });
});

test("the overview is the sandbox's one paper account with simulated figures that follow its positions", () => {
  const d = desk();
  const quiet = d.ok("/api/accounts/overview");
  assert.equal(quiet.accounts.length, 1);
  assert.equal(quiet.skipped, 0);
  assert.match(quiet.scope, /simulated/i);
  assert.equal(quiet.read_ms, d.sim.now, "read at the simulated clock");
  const [flat] = quiet.accounts;
  assert.deepEqual(Object.keys(flat).sort(), ["account_value", "address", "error", "margin_used", "name", "positions", "selected", "spot_usdc", "unrealized_pnl", "withdrawable"]);
  assert.match(flat.address, /^0x0{40}$/, "an address that belongs to nobody");
  assert.equal(flat.selected, true);
  assert.equal(flat.error, null);
  assert.equal(flat.positions, 0);
  assert.equal(flat.account_value, 100_000, "the paper balance");
  assert.equal(flat.margin_used, 0);
  assert.equal(flat.withdrawable, 100_000);
  assert.equal(flat.unrealized_pnl, 0);
  assert.equal(flat.spot_usdc, 10_000, "the sandbox wallet's USDC");

  d.ok("/api/chase/start", { coin: "ETH", is_buy: true, usd: 2000, offset_ticks: 0, zero_overfill: true });
  for (let i = 0; i < 400; i += 1) d.sim.tick();
  const open = d.ok("/api/accounts/overview").accounts[0];
  assert.equal(open.positions, 1, "the position of the simulated chase");
  const [position] = d.sim.state().positions;
  assert.ok(Math.abs(open.margin_used - position.margin_used) < 1e-9, "the margin the position card shows");
  assert.ok(Math.abs(open.unrealized_pnl - position.upnl) < 1e-9, "the P&L the position card shows");
  assert.ok(Math.abs(open.account_value - (100_000 + position.realized + position.upnl)) < 1e-6, "value = paper balance + realized (the fees so far) + unrealized");
  assert.ok(open.withdrawable < open.account_value);
  assert.ok(Math.abs(open.withdrawable - (open.account_value - open.margin_used)) < 1e-9);
  assertFinite(open);
});

test("the overview and the sub-account list only ask: they push no new state", () => {
  const d = desk();
  const before = d.messages.length;
  d.ok("/api/accounts/overview");
  d.ok("/api/accounts/discover", { master: "0x8c967e73e7b15087c42a10d344cff4c96d877f1d" });
  assert.equal(d.messages.length, before);
});

test("sub-accounts: the examples under the master asked for (two not saved, the saved follower account), with balances and their place in the desk; an address that is not one is refused", () => {
  const d = desk();
  const master = "0x8C967E73E7B15087C42A10D344CFF4C96D877F1D";
  const found = d.ok("/api/accounts/discover", { master });
  assert.equal(found.master, master.toLowerCase());
  assert.equal(found.sub_accounts.length, 3);
  for (const sub of found.sub_accounts) {
    assert.deepEqual(Object.keys(sub).sort(), ["account_value", "address", "equity_usd", "in_group", "name", "saved", "spot_usdc", "withdrawable_usd"]);
    assert.match(sub.address, /^0x[0-9a-f]{40}$/);
    assert.equal(sub.saved, sub.name === "Example follower", "only the sandbox's own follower account is saved");
    assert.equal(sub.in_group, false);
    assert.match(sub.name, /^Example /);
    assertFinite(sub);
  }
  assert.equal(new Set(found.sub_accounts.map((sub) => sub.address)).size, 3);
  for (const bad of [undefined, "", "0x123", "not an address", `0x${"g".repeat(40)}`]) {
    const answer = d.post("/api/accounts/discover", { master: bad });
    assert.equal(answer.body.ok, false, String(bad));
    assert.match(answer.body.error, /is not an account address \(0x followed by 40 hex digits\)/);
  }
});

test("saving and switching accounts stay refused: the sandbox has no config to write (binding an account is simulated: see sandbox-parity)", () => {
  const d = desk();
  for (const path of ["/api/accounts/save", "/api/accounts/select", "/api/accounts/remove", "/api/onboarding/connect-link", "/api/onboarding/typed-data", "/api/onboarding/submit"]) {
    const answer = d.post(path, { address: SUB, name: "x" });
    assert.equal(answer.body.ok, false, path);
    assert.match(answer.body.error, /not available in the sandbox/, path);
  }
});

const SUB = "0x00000000000000000000000000000000000000a1";

test("the extensions status carries the webhook block, switched off, and the alert topic", () => {
  const status = desk().ok("/api/extensions/status");
  assert.deepEqual(status.webhook, {
    enabled: false,
    url: "http://127.0.0.1:8787/api/hook/v1/signals",
    secret: null,
    secret_file: "kerf-hook.secret",
    window_s: 30,
    window_range_s: [5, 300],
    per_s: 2,
    burst: 5,
    body_limit: 65536,
    accepted: 0,
    refused: 0,
  });
  assert.equal(status.enabled, false);
  assert.ok(status.events.includes("alert"));
});

test("the webhook cannot be switched on, timed or rotated in the sandbox, and says why in the desk's own words", () => {
  const d = desk();
  for (const [path, body] of [
    ["/api/extensions/config", { webhook: true }],
    ["/api/extensions/config", { webhook: false }],
    ["/api/extensions/config", { webhook_window_s: 60 }],
    ["/api/extensions/config", { webhook: true, webhook_window_s: 60 }],
    ["/api/extensions/rotate-hook-secret", {}],
  ]) {
    const answer = d.post(path, body);
    assert.equal(answer.body.ok, false, `${path} ${JSON.stringify(body)}`);
    assert.match(answer.body.error, /^the sandbox has no webhook: download KERF/, path);
  }
  // the other extension settings keep the sandbox's general refusal
  const other = d.post("/api/extensions/config", { enabled: true });
  assert.match(other.body.error, /not available in the sandbox/);
  assert.equal(d.ok("/api/extensions/status").webhook.enabled, false, "nothing changed");
});

test("opening the desk in a browser says that the sandbox is that browser tab", () => {
  const d = desk();
  const answer = d.post("/api/window/browser", { page: "setup" });
  assert.equal(answer.status, 400);
  assert.equal(answer.body.ok, false);
  assert.match(answer.body.error, /^the sandbox has no desk window to leave: it is this page\. Download KERF/);
});
