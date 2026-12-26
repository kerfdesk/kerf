// Connect to my server (src/connectServer.ts, src/components/ConnectServer.tsx): what the page makes of the desk's
// answers - the words of each state, how soon it asks again, the row of the command palette - and what the page never
// does: it holds no sign-in link and opens no address itself (the desk sends the browser there).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildCommands } from "../src/commands.ts";
import {
  CONNECT_SERVER,
  addressOf,
  askAgainMs,
  closeConnectServer,
  connectServerOpen,
  fingerprintCommand,
  inSeconds,
  openConnectServer,
  readRemote,
  remoteBusy,
  remoteHeld,
  remoteWords,
} from "../src/connectServer.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const here = { server: false, port: 8787 };
const view = (state, extra = {}) => ({ state, here, ...extra });

test("only the desk's view is a view", () => {
  assert.deepEqual(readRemote({ state: "idle", here }), { state: "idle", here });
  // an older desk, the sandbox, an error page: nothing to connect with
  for (const not of [null, undefined, "", 7, {}, { state: "weird", here }, { ok: false }, []]) assert.equal(readRemote(not), null, JSON.stringify(not));
  // a view without `here` is this computer's desk, not the server's
  assert.deepEqual(readRemote({ state: "idle" }).here, { server: false, port: 0 });
  assert.equal(readRemote({ state: "idle", here: { server: "yes", port: "8790" } }).here.server, false);
  assert.equal(readRemote({ state: "idle", here: { server: true, port: 8790 } }).here.server, true);
});

test("each state has its words", () => {
  const server = "me@server.example";
  const said = (state, extra) => remoteWords(view(state, { server, ...extra }));
  assert.match(said("idle").text, /asks for no password and keeps no key/);
  assert.equal(said("idle").tone, "quiet");
  assert.deepEqual(said("asking"), { tone: "busy", text: "Asking me@server.example for its KERF…" });
  assert.equal(said("starting").tone, "busy");
  const unknown = said("unknown_server", { fingerprint: "SHA256:abc", key_kind: "ssh-ed25519" });
  assert.equal(unknown.tone, "warn");
  assert.match(unknown.text, /has not connected to me@server\.example before/);
  const connected = said("connected", { port: 8790, address: "http://localhost:8790" });
  assert.equal(connected.tone, "good");
  assert.match(connected.text, /at http:\/\/localhost:8790 in your browser/);
  assert.equal(said("lost", { retry_in_ms: 4200, tries: 1 }).text, "The connection to me@server.example is lost. KERF tries again in 5 s.");
  assert.equal(said("lost", { retry_in_ms: 0, tries: 3 }).text, "The connection to me@server.example is lost. KERF tries again now (try 3).");
  const trouble = { code: "no_kerf", text: "The server answers, but KERF is not installed on it.", action: { kind: "copy", label: "Copy the install", copy: "curl ..." } };
  assert.deepEqual(said("failed", { error: trouble }), { tone: "bad", text: trouble.text });
  assert.match(said("failed").text, /could not connect to me@server\.example/);
});

test("the page asks again only while something can change by itself", () => {
  assert.equal(askAgainMs(null), 0);
  for (const state of ["idle", "failed", "unknown_server"]) assert.equal(askAgainMs(view(state)), 0, state);
  for (const state of ["asking", "starting"]) assert.ok(askAgainMs(view(state)) > 0 && askAgainMs(view(state)) <= 500, state);
  assert.equal(askAgainMs(view("lost")), 1000);
  assert.ok(askAgainMs(view("connected")) >= 2000, "a link that stands is looked at now and then: it may drop");
  assert.deepEqual(["asking", "starting", "connected", "idle"].map((s) => remoteBusy(view(s))), [true, true, false, false]);
  // Disconnect (or Cancel) is there whenever the desk holds something
  assert.deepEqual(
    ["idle", "failed", "asking", "unknown_server", "starting", "connected", "lost"].map((s) => remoteHeld(view(s))),
    [false, false, true, true, true, true, true],
  );
  assert.deepEqual([inSeconds(undefined), inSeconds(-5), inSeconds(1), inSeconds(1000), inSeconds(1001)], ["now", "now", "in 1 s", "in 1 s", "in 2 s"]);
});

test("the fingerprint is compared with the key the server itself has", () => {
  assert.equal(fingerprintCommand("ssh-ed25519"), "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub");
  assert.equal(fingerprintCommand("ssh-rsa"), "ssh-keygen -lf /etc/ssh/ssh_host_rsa_key.pub");
  assert.equal(fingerprintCommand("ecdsa-sha2-nistp256"), "ssh-keygen -lf /etc/ssh/ssh_host_ecdsa_key.pub");
  assert.equal(fingerprintCommand(undefined), "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub");
  // the field shows the server the desk is connected to until the person types another
  assert.equal(addressOf(view("connected", { server: "me@a" }), ""), "me@a");
  assert.equal(addressOf(view("connected", { server: "me@a" }), "me@b"), "me@b");
  assert.equal(addressOf(null, ""), "");
});

const palette = (extra = {}) => ({
  popout: null,
  sandbox: false,
  coin: "BTC",
  name: "BTC",
  spot: false,
  hasPosition: false,
  openPositions: 0,
  oneClick: false,
  execHotkeys: true,
  sound: true,
  chartLayout: "1",
  chartMode: "pulse",
  interval: "1m",
  domView: "book",
  bottomTab: "log",
  bottomHeight: "standard",
  accounts: [],
  account: null,
  workspaces: [],
  panels: [],
  flow: { absorption: false, oiProfile: false, whaleVwap: false, toxicity: false, adaptive: false },
  rulesPaused: false,
  awake: { on: false, display: false, active: false, method: null, error: null },
  ...extra,
});

test("the command palette has the same action", () => {
  const calls = [];
  const act = new Proxy({}, { get: (_, name) => (...args) => (calls.push([name, ...args]), Promise.resolve()) });
  const row = buildCommands(palette(), act).find((e) => e.id === "connect-server");
  assert.deepEqual([row.label, row.group], ["Connect to my server", "Desk"]);
  for (const word of ["ssh", "server", "vps", "remote"]) assert.ok(row.keywords.includes(word), word);
  row.run();
  assert.deepEqual(calls.at(-1), ["connectServer"]);
  // a pop-out window is a part of the desk, not the desk: the command is not there
  const popped = buildCommands(palette({ popout: { kind: "chart" } }), act);
  assert.equal(popped.find((e) => e.id === "connect-server"), undefined);
  // the dialog's switch
  assert.equal(connectServerOpen.get(), false);
  openConnectServer();
  assert.equal(connectServerOpen.get(), true);
  closeConnectServer();
  assert.equal(connectServerOpen.get(), false);
});

test("the page holds no sign-in link and opens no address itself", () => {
  const sources = ["src/connectServer.ts", "src/connectServerApi.ts", "src/components/ConnectServer.tsx"].map((file) => [file, readFileSync(path.join(UI, file), "utf8")]);
  for (const [file, text] of sources) {
    // the link is the desk's: it sends the browser there. Nothing here reads, builds or follows one
    for (const never of ["?k=", "window.open", "location.href", "location.assign", "localStorage", "sessionStorage", "document.cookie", "<a ", "href="]) {
      assert.ok(!text.includes(never), `${file} has ${never}`);
    }
    // no password and no key is ever asked for on the page
    assert.ok(!/type=["']password["']/.test(text), file);
  }
  const api = sources[1][1];
  const routes = [...api.matchAll(/"(\/api\/[^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(routes, ["/api/remote", "/api/remote/connect", "/api/remote/disconnect", "/api/remote/open", "/api/remote/trust"]);
  // the desk's own page routes only: not the automation API, not the bots' door
  assert.ok(!api.includes("/api/ext/") && !api.includes("/hl/"));
  const component = sources[2][1];
  // Trust sends the fingerprint that is on the screen, and nothing but the clipboard takes the commands
  assert.match(component, /remoteApi\.trust\(view\.fingerprint/);
  // (through the page's one way to it, src/copyOut.ts: a window that keeps the clipboard closed shows them to copy by hand)
  assert.equal([...component.matchAll(/copyOut\(action\.copy/g)].length, 1);
  assert.ok(!/navigator\.clipboard/.test(component));
});

// Until the core half has been checked the form is off, by one constant that all three of its places read.
test("the form is behind one switch, off for now", () => {
  assert.equal(CONNECT_SERVER, false);
  for (const file of ["App.tsx", "components/CommandPalette.tsx", "components/bots/ConnectParts.tsx", "components/desk/DeskBar.tsx"]) assert.match(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"), /CONNECT_SERVER (\?|&&)/, file);
});
