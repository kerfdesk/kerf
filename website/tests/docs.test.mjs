// The Docs page (/docs): what it prints is true (read from the code of the release), and the built page behaves.
//
// Two kinds of test. The first kind reads sources and compares: the hotkey list with ui/src/hotkeyCatalog.ts, every flag and default of the
// CLI tables with crates/kerf/src/app.rs and l2cli.rs, the labels of the interface with the files of ui/src, the release file names with
// .github/workflows/release.yml, the build-info example and the hosts with config.rs and endpoints.rs. They need no build.
// The second kind loads the built page in headless Chrome as a visitor's browser gets it: dist/ served with dist/_headers (the
// Content-Security-Policy included) and /docs and /docs/ mapped the way the host does. Run it after `npm run build`
// (KERF_SITE_DIST names another built folder). Without a build, or without Chrome, Chromium or Edge, the second kind is skipped, with the reason.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
import { headersFor, parseHeaders, resolveLikeTheHost } from "./dist-host.mjs";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(SITE, "..");
const DIST = process.env.KERF_SITE_DIST ? path.resolve(process.env.KERF_SITE_DIST) : path.join(SITE, "dist");
// a checkout under autocrlf has CRLF: the tests read LF
const read = (file) => readFileSync(path.join(ROOT, file), "utf8").split("\r\n").join("\n");
const module = (file) => import(pathToFileURL(path.join(ROOT, file)).href);

const browser = findBrowser();
const built = existsSync(path.join(DIST, "docs", "index.html")) && existsSync(path.join(DIST, "index.html"));
const skip = !built ? "no dist/ with the docs page yet: run `npm run build` first" : browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const { VERSION, FEES } = await module("website/src/config.ts");

// ---------------------------------------------------------------------------------------------
// what the page says is what the code says

test("hotkeys: the list holds every action of ui/src/hotkeyCatalog.ts once, with its default key, its label, its group and its gate", async () => {
  const catalog = await module("ui/src/hotkeyCatalog.ts");
  const { HOTKEY_GROUPS } = await module("website/src/docs/data/hotkeys.ts");
  const byId = new Map(catalog.ACTIONS.map((action) => [action.id, action]));
  assert.equal(catalog.ACTIONS.length, 82, "the catalogue has 82 actions: the page and docs/hotkeys.md say so");
  assert.ok(read("docs/hotkeys.md").includes(`lists all ${catalog.ACTIONS.length} actions and rebinds any of them`), "docs/hotkeys.md counts the actions of the catalogue");
  assert.deepEqual(HOTKEY_GROUPS.map((group) => group.title), catalog.ACTION_GROUPS, "the groups of the catalogue, in its order");
  const seen = new Set();
  for (const group of HOTKEY_GROUPS) {
    for (const row of group.rows) {
      assert.ok(row.ids.length > 0, `${row.action}: no ids`);
      const actions = row.ids.map((id) => {
        assert.ok(byId.has(id), `${id} is not an action of the catalogue`);
        assert.ok(!seen.has(id), `${id} is listed twice`);
        seen.add(id);
        return byId.get(id);
      });
      for (const action of actions) {
        assert.equal(action.group, group.title, `${action.id}: its group`);
        assert.equal(action.gate, row.gate, `${action.id}: when it works`);
      }
      const first = actions[0];
      if (actions.length === 1) {
        assert.equal(row.keys, first.default, `${first.id}: the default key`);
        assert.equal(row.action, first.label, `${first.id}: the label`);
      } else {
        const last = actions[actions.length - 1];
        assert.equal(row.keys, `${first.default} to ${last.default}`, `${row.action}: the range`);
        const numbers = row.ids.map((id) => Number(id.split("_").pop()));
        assert.deepEqual(numbers, numbers.map((_, index) => numbers[0] + index), `${row.action}: consecutive ids`);
      }
    }
  }
  assert.deepEqual([...seen].sort(), [...byId.keys()].sort(), "every action of the catalogue is on the page");
  // the text of the page: the count the page prints is the catalogue's
  const hotkeys = read("website/src/docs/sections/Hotkeys.tsx");
  assert.match(hotkeys, /HOTKEY_COUNT/);
  for (const phrase of ["Execution hotkeys", "Setup -> Risk & Execution", "KeyboardEvent.code", "Ctrl+K", "Ctrl+Shift+X"]) assert.ok(hotkeys.includes(phrase), phrase);
  assert.ok(read("ui/src/setupSearch.ts").includes('"Execution hotkeys"'), "the switch is called that in Setup");
});

test("cli: every command, flag and default of the tables is in crates/kerf/src/app.rs, l2cli.rs or server_cli.rs", async () => {
  const { CLI_GROUPS, BINARIES } = await module("website/src/docs/data/cli.ts");
  const app = read("crates/kerf/src/app.rs");
  const l2 = read("crates/kerf/src/l2cli.rs");
  // `kerf bots` and `kerf server` take their flags from server_cli.rs
  const rust = `${app}\n${l2}\n${read("crates/kerf/src/server_cli.rs")}`;
  // the attributes above each field: `#[arg(long, default_value = "mainnet")] network: Network` and the like
  const fields = new Map();
  for (const match of rust.matchAll(/((?:[ \t]*\/\/\/[^\n]*\n|[ \t]*#\[[^\n]*\n)+)[ \t]*(?:pub\s+)?([a-z_0-9]+):\s*[^,\n]+,/g)) {
    const list = fields.get(match[2]) ?? [];
    list.push(match[1]);
    fields.set(match[2], list);
  }
  // a default that is a constant of another file (`l2rec::DEFAULT_MINUTES`): its value
  const sources = ["crates/kerf/src/l2rec.rs", "crates/kerf/src/l2cli.rs", "crates/kerf/src/app.rs"].map(read).join("\n");
  const resolveConstant = (value) => {
    if (!value.includes("::")) return value;
    const name = value.split("::").pop();
    return new RegExp(`const ${name}: [a-z0-9]+ = ([\\w.]+)`).exec(sources)?.[1] ?? value;
  };
  const variants = [...app.matchAll(/\n    ([A-Z][A-Za-z]+)(?:\(|\s*\{|,)/g)].map((match) => match[1]);
  assert.ok(variants.includes("AgentNew") && variants.includes("VerifyBuilder"), "the Command enum was read");
  const pascal = (name) => name.split("-").map((part) => part[0].toUpperCase() + part.slice(1)).join("");
  const flagsIn = (text) => [...text.matchAll(/(?:^|[\s("`])(--[a-z][a-z-]*)/g)].map((match) => match[1]);
  let checked = 0;
  for (const group of CLI_GROUPS) {
    for (const command of group.commands) {
      for (const name of command.name.split(", ")) {
        const word = name.split(" ")[0];
        if (word === "--mcp") assert.match(app, /pub mcp: bool/, "kerf --mcp");
        else assert.ok(variants.includes(pascal(word)), `kerf ${word}: no such command in app.rs`);
      }
      const flagTexts = [...command.flags.map((flag) => flag.flag), command.example, command.what, ...command.flags.map((flag) => flag.what), ...command.flags.map((flag) => flag.default ?? "")];
      for (const flag of new Set(flagTexts.flatMap(flagsIn))) {
        const field = flag.slice(2).replace(/-/g, "_");
        assert.ok(fields.has(field), `${command.id}: ${flag} is no flag of app.rs, l2cli.rs or server_cli.rs`);
        checked += 1;
      }
      for (const flag of command.flags) {
        const field = /^--([a-z-]+)/.exec(flag.flag)?.[1].replace(/-/g, "_");
        if (!field) continue;
        const defaultText = flag.default;
        // only a plain value (a word or a number) is compared with the attribute; the rest is prose
        if (defaultText && /^[\w.]+$/.test(defaultText)) {
          const attributes = (fields.get(field) ?? []).join("\n");
          const literal = [...attributes.matchAll(/default_value(?:_t)?\s*=\s*"?([\w.:]+)"?/g)].map((match) => resolveConstant(match[1]));
          assert.ok(literal.some((value) => value === defaultText || Number(value) === Number(defaultText) || value.endsWith(`::${defaultText}`)), `${command.id}: the default of ${flag.flag} is ${defaultText}, the source says ${literal.join(", ")}`);
        }
      }
    }
  }
  assert.ok(checked > 40, `only ${checked} flags were looked at`);
  // the replay flags are all of l2cli.rs's ReplayArgs, the record flags all of RecordArgs
  for (const [commandId, struct] of [["cmd-replay", "ReplayArgs"], ["cmd-record", "RecordArgs"], ["cmd-run", "RunArgs"]]) {
    const command = CLI_GROUPS.flatMap((group) => group.commands).find((candidate) => candidate.id === commandId);
    const body = new RegExp(`pub struct ${struct} \\{([\\s\\S]*?)\\n\\}`).exec(rust)?.[1] ?? "";
    // a flag kept out of --help ("hide = true": the lab's own switches) is not in the tables either
    const declared = [...body.matchAll(/\n((?:[ \t]*(?:\/\/\/|#\[)[^\n]*\n)*)    pub ([a-z_0-9]+):/g)]
      .filter((match) => !match[1].includes("hide = true"))
      .map((match) => match[2])
      .filter((field) => field !== "no_open" && field !== "file");
    const documented = command.flags.map((flag) => /^--([a-z-]+)/.exec(flag.flag)[1].replace(/-/g, "_"));
    assert.deepEqual([...documented].sort(), [...declared].sort(), `${command.id}: the flags of ${struct}`);
  }
  assert.ok(BINARIES.some((binary) => binary.file === "kerf-cli.exe"));
  // the config: the order and the file names
  const places = read("crates/kerf/src/places.rs");
  for (const phrase of ["KERF_CONFIG", "APPDATA", "Application Support", "XDG_CONFIG_HOME", ".config"]) assert.ok(places.includes(phrase), `places.rs: ${phrase}`);
  const config = read("crates/kerf/src/config.rs");
  for (const file of ["kerf-ext.token", "kerf-ext-read.token", "kerf-hook.secret", "kerf-mcp.token", "kerf-keys.vault", "kerf-agent-"]) assert.ok(`${config}\n${read("crates/kerf/src/keystore.rs")}`.includes(file), `${file} is a file KERF writes`);
  assert.ok(read("crates/kerf/src/mcp.rs").includes("kerf-mcp-audit.jsonl"));
  assert.match(app, /const LOG_FILE: &str = "kerf.log"/);
  assert.match(app, /const LOG_LIMIT: u64 = 8 \* 1024 \* 1024/, "8 MiB");
});

test("the interface: every label of the interface that the page prints is in ui/src", () => {
  // [the text, a file of ui/src that holds it, the page file that prints it]
  const labels = [
    ["Try Paper now", "ui/src/components/wizard/steps.tsx", "QuickStart.tsx"],
    ["Connect a Hyperliquid wallet", "ui/src/components/wizard/steps.tsx", "QuickStart.tsx"],
    ["Connect wallet", "ui/src/components/header/AccountSelector.tsx", "QuickStart.tsx"],
    ["Open the Connect wallet wizard", "ui/src/components/setup/AccountTab.tsx", "QuickStart.tsx"],
    ["Open in Chrome / Default Browser", "ui/src/components/wizard/steps.tsx", "QuickStart.tsx"],
    ["Copy link", "ui/src/components/wizard/steps.tsx", "QuickStart.tsx"],
    ["Connect wallet & approve", "ui/src/components/wizard/steps.tsx", "QuickStart.tsx"],
    ["Continue", "ui/src/components/wizard/steps.tsx", "QuickStart.tsx"],
    ["Waiting for your wallet…", "ui/src/connectWizard.ts", "QuickStart.tsx"],
    ["Agent approved", "ui/src/connectWizard.ts", "QuickStart.tsx"],
    ["Builder fee approved", "ui/src/connectWizard.ts", "QuickStart.tsx"],
    ["Connected ✓", "ui/src/connectWizard.ts", "QuickStart.tsx"],
    ["Already approved? Check status", "ui/src/components/wizard/steps.tsx", "QuickStart.tsx"],
    ["Approve the trading agent", "ui/src/connectWizard.ts", "QuickStart.tsx"],
    ["Approve the builder fee", "ui/src/connectWizard.ts", "QuickStart.tsx"],
    ["Unlock & go live on mainnet", "ui/src/setupSteps.ts", "QuickStart.tsx"],
    ["Lock to Paper", "ui/src/setupSteps.ts", "QuickStart.tsx"],
    ["Experimental / Labs modules", "ui/src/labs.ts", "../data/features.ts"],
    ["Set stop", "ui/src/components/BottomPanel.tsx", "QuickStart.tsx"],
    ["Local automation API", "ui/src/components/ExtensionsTab.tsx", "Api.tsx"],
    ["Self-check OK", "ui/src/components/setup/FeedsTab.tsx", "Verify.tsx"],
    ["Self-check failed", "ui/src/components/setup/FeedsTab.tsx", "Verify.tsx"],
    ["Technical details", "ui/src/components/setup/FeedsTab.tsx", "Verify.tsx"],
    ["Allowed hosts", "ui/src/components/setup/FeedsTab.tsx", "Verify.tsx"],
    ["Connected so far", "ui/src/components/setup/FeedsTab.tsx", "Verify.tsx"],
    ["Ref prices on (read-only)", "ui/src/recording.ts", "Verify.tsx"],
    ["Instant Flatten (no confirm)", "ui/src/components/setup/RiskTab.tsx", "../data/hotkeys.ts"],
  ];
  for (const [label, uiFile, pageFile] of labels) {
    const page = pageFile.startsWith("../") ? read(`website/src/docs/${pageFile.slice(3)}`) : read(`website/src/docs/sections/${pageFile}`);
    assert.ok(page.includes(label), `the page does not print "${label}"`);
    assert.ok(read(uiFile).includes(label), `"${label}" is not in ${uiFile}`);
  }
  // the two signatures and what they are called on the wire
  assert.ok(read("ui/src/connectWizard.ts").includes("approveAgent") && read("ui/src/connectWizard.ts").includes("approveBuilderFee"));
  // the link of the one-time wallet page: works once, for ten minutes (CONNECT_LINK_TTL_MS = 10 * 60_000)
  assert.match(read("crates/kerf/src/api.rs"), /CONNECT_LINK_TTL_MS: u64 = 10 \* 60_000/);
  assert.match(read("website/src/docs/sections/QuickStart.tsx"), /works once, for 10 minutes/);
  // the cap of the builder fee the second signature allows
  assert.equal(FEES.builderCapPct, "0.005%");
  assert.match(read("crates/hl-core/src/builder.rs"), /assert_eq!\(cfg\.max_fee_rate_string\(\), "0\.005%"\)/);
  // the Setup tabs the page names
  const tabs = read("ui/src/setupSearch.ts");
  for (const tab of ["Account & Mode", "Risk & Execution", "Workspace", "Feeds & MCP"]) assert.ok(tabs.includes(`label: "${tab}"`), tab);
});

test("connect a bot: the section is docs/bots-quickstart.md whole, and its links lead somewhere", async () => {
  const { inline, parseGuide, partText } = await module("website/src/docs/quickstart.ts");
  const source = read("docs/bots-quickstart.md");
  const parts = parseGuide(source);
  assert.deepEqual(parts.map((part) => part.title).filter(Boolean), [...source.replace(/```[\s\S]*?```/g, "").matchAll(/^##+ (.+)$/gm)].map((match) => match[1]), "every heading, in its order");
  assert.equal(new Set(parts.map((part) => part.id)).size, parts.length, "an anchor for each");
  // no word of the document is lost, whatever the marks around it
  const bare = (text) => text.toLowerCase().replace(/\]\([^)\s]+\)/g, "").replace(/^```\w*$/gm, "").replace(/[^a-z0-9]+/g, "");
  assert.equal(bare(parts.map(partText).join(" ")), bare(source.replace(/^# .+$/m, "").replace(/^\d+\. /gm, "")));
  const links = (list) => list.flatMap((part) => (part.kind === "link" ? [part.href] : part.parts ? links(part.parts) : []));
  const all = [...source.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]);
  const drawn = parts.flatMap((part) => part.blocks.flatMap((block) => links(inline(block.kind === "text" ? block.text : block.kind === "list" ? block.items.join(" ") : block.kind === "table" ? block.rows.flat().join(" ") : ""))));
  assert.deepEqual(drawn, all);
  for (const href of all) if (!/^https?:/.test(href)) assert.ok(existsSync(path.join(ROOT, "docs", href.split("#")[0])), href);
  // three words a newcomer does not know, said where they first stand
  for (const [word, means] of [["429", "too many requests"], ["REST", "plain requests"], ["cloid", "its own order ID"]]) {
    assert.ok(source.split(new RegExp(`\\b${word}\\b`))[1].startsWith(` (${means})`), word);
  }
});

test("the release: file names, hashes and the build recipe are what release.yml and Dockerfile.headless say", () => {
  const workflow = read(".github/workflows/release.yml");
  for (const name of ["kerf-${GITHUB_REF_NAME}-${{ matrix.name }}", "windows-x64", "linux-x64", "macos-arm64", "SHA256SUMS.txt", "gh attestation verify"]) assert.ok(workflow.includes(name), `release.yml: ${name}`);
  assert.ok(workflow.includes("7z a -tzip") && workflow.includes("tar -czf"), "a zip for Windows, tar.gz for the others");
  const quick = read("website/src/docs/sections/QuickStart.tsx");
  for (const name of ["-windows-x64.zip", "-macos-arm64.tar.gz", "-linux-x64.tar.gz"]) assert.ok(quick.includes(name), `Getting started names ${name}`);
  const verify = read("website/src/docs/sections/Verify.tsx");
  for (const phrase of ["Get-FileHash", "-Algorithm SHA256", "shasum -a 256", "sha256sum -c", "gh attestation verify", "GITHUB_REPO_SLUG"]) assert.ok(verify.includes(phrase), `Verify: ${phrase}`);
  assert.match(workflow, /--repo kerfdesk\/kerf/);
  // the server path: the Dockerfile BUILDS a binary; there is no run step, no compose file and no published port anywhere
  const dockerfile = read("Dockerfile.headless");
  assert.ok(dockerfile.includes("docker build -f Dockerfile.headless -o out ."));
  assert.ok(!/^(ENTRYPOINT|CMD|EXPOSE)\b/m.test(dockerfile), "Dockerfile.headless has no ENTRYPOINT, CMD or EXPOSE: it is a build recipe");
  for (const page of ["QuickStart.tsx", "Verify.tsx"]) {
    const text = read(`website/src/docs/sections/${page}`);
    assert.ok(!/docker run|docker compose|docker-compose|-p 8787|EXPOSE/i.test(text.replace(/there is no `docker run` step/g, "")), `${page} invents a Docker run command`);
  }
  assert.ok(quick.includes("there is no `docker run` step"), "the page says plainly that there is no run step");
  // the vault and the key
  const keystore = read("crates/kerf/src/keystore.rs");
  for (const name of ["KERF_VAULT_PASSWORD", "KERF_VAULT_PASSWORD_FILE", "kerf-keys.vault"]) assert.ok(keystore.includes(name) && quick.includes(name), `${name}: in keystore.rs and on the page`);
  // the tunnel and the attach link
  const reproducible = read("docs/reproducible-build.md");
  for (const command of ["./kerf run --headless --paper", "./kerf attach --print", "ssh -N -L 8787:127.0.0.1:8787 user@vps"]) {
    assert.ok(reproducible.includes(command), `docs/reproducible-build.md: ${command}`);
    assert.ok(quick.includes(command), `Getting started: ${command}`);
  }
  assert.match(read("crates/kerf/src/app.rs"), /would open the desk to the network, and KERF serves this machine only/);
});

test("verify: the build-info example, the builder address and the hosts are what config.rs, app.rs and endpoints.rs say", () => {
  const verify = read("website/src/docs/sections/Verify.tsx");
  const config = read("crates/kerf/src/config.rs");
  const address = /DEFAULT_BUILDER_ADDRESS: &str = "(0x[0-9a-fA-F]{40})"/.exec(config)?.[1];
  assert.ok(address, "config.rs has the builder address");
  assert.ok(verify.includes(`builder=${address}`), "the build-info example carries the builder address of config.rs");
  assert.ok(config.includes('"release build"'), "kind=release build");
  const info = /fn build_info\(\) -> String \{[\s\S]*?\n\}/.exec(read("crates/kerf/src/app.rs"))?.[0] ?? "";
  for (const key of ["version=", "kind=", "builder=", "repo=", "window="]) {
    assert.ok(info.includes(key), `app.rs prints ${key}`);
    assert.ok(verify.includes(key), `the page shows ${key}`);
  }
  assert.match(info, /version=\{\}\nkind=\{\}\nbuilder=\{\}\nrepo=\{\}\nwindow=\{\}/, "the five lines, in this order");
  assert.ok(info.includes('"native"') && info.includes('"browser"'));
  const endpoints = read("crates/hl-core/src/endpoints.rs");
  const allowed = [...(/ALLOWED_HOSTS: \[&str; 2\] = \[([^\]]*)\]/.exec(endpoints)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  const reference = [...(/REFERENCE_HOSTS: \[&str; 6\] = \[([^\]]*)\]/.exec(endpoints)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  assert.equal(allowed.length, 2);
  assert.equal(reference.length, 6);
  for (const host of [...allowed, ...reference]) assert.ok(verify.includes(`"${host}"`), `Verify lists ${host}`);
  // what is printed about the connections card
  const feeds = read("ui/src/components/setup/FeedsTab.tsx");
  assert.ok(feeds.includes("Do not take the binary's word for it") && feeds.includes('title="Connections"'));
});

// ---------------------------------------------------------------------------------------------
// the host: Cloudflare Pages, in the little that matters here (the same rules as tests/site-audit.test.mjs)

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".webp": "image/webp", ".png": "image/png", ".txt": "text/plain; charset=utf-8" };

let host;
let page;
const answered = [];

before(async () => {
  if (skip) return;
  const rules = parseHeaders(readFileSync(path.join(DIST, "_headers"), "utf8"));
  const server = http.createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, "http://x").pathname);
    const file = resolveLikeTheHost(DIST, pathname);
    const fields = Object.fromEntries(headersFor(rules, pathname));
    answered.push({ path: pathname, status: file ? 200 : 404 });
    if (!file) {
      response.writeHead(404, { ...fields, "content-type": "text/plain; charset=utf-8" });
      return void response.end("not found");
    }
    response.writeHead(200, { ...fields, "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
    response.end(readFileSync(file));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  host = { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
  page = await launch(browser, { width: 1440, height: 900 });
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__violations = [];
      document.addEventListener("securitypolicyviolation", (event) => window.__violations.push({ directive: event.violatedDirective, blocked: event.blockedURI }), true);`,
  });
});

after(async () => {
  await page?.close();
  await host?.close();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const classify = (url) => (url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:") ? "inline" : url.startsWith(`${host.origin}/`) ? "local" : "foreign");

/** Opens an address (through about:blank, so that a change of the hash alone is a real load) and lets the page settle. */
async function open(address, size = null) {
  if (size) await page.viewport(size.width, size.height, { mobile: size.mobile === true });
  await page.goto("about:blank");
  page.requests.length = 0;
  page.errors.length = 0;
  await page.goto(`${host.origin}${address}`);
  await page.waitFor(() => document.readyState === "complete", { what: "the page to load" });
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "auto";
  });
  await sleep(500);
  const document_ = page.requests.find((request) => request.type === "Document");
  const requests = page.requests.map((request) => ({ ...request, kind: classify(request.url) }));
  return {
    status: document_?.status ?? null,
    foreign: requests.filter((request) => request.kind === "foreign").map((request) => request.url),
    sockets: requests.filter((request) => request.method === "WS"),
    failed: requests.filter((request) => request.failed || (request.status ?? 200) >= 400).map((request) => `${request.url} -> ${request.failed ?? request.status}`),
    violations: await page.evaluate(() => window.__violations ?? []),
    errors: [...page.errors],
    count: requests.filter((request) => request.kind !== "inline").length,
  };
}

const text = () => page.evaluate(() => document.body.innerText);
const units = () => page.evaluate(() => document.querySelectorAll("main [data-doc-unit]").length);
const key = async (name, code, windowsVirtualKeyCode) => {
  for (const type of ["rawKeyDown", "keyUp"]) await page.cdp("Input.dispatchKeyEvent", { type, key: name, code, windowsVirtualKeyCode });
  await sleep(200);
};
/** types into the filter as a person does: focus it, select what is there, let the browser insert the text */
async function typeFilter(value) {
  await page.evaluate(() => {
    const field = document.querySelector("[data-docs-filter]");
    field.focus();
    field.select();
  });
  if (value === "") await key("Backspace", "Backspace", 8);
  else await page.cdp("Input.insertText", { text: value });
  await sleep(250);
}

test("the built files: /docs and /docs/ are files of their own (200 with no redirect), one page, loading this site's own files by absolute path with nothing inline", { skip }, async () => {
  const nested = readFileSync(path.join(DIST, "docs", "index.html"), "utf8");
  assert.equal(readFileSync(path.join(DIST, "docs.html"), "utf8"), nested, "one page at both addresses");
  assert.match(nested, /<title>KERF for Hyperliquid - docs and reference<\/title>/);
  const description = /<meta\s+name="description"\s+content="([^"]*)"/.exec(nested)?.[1] ?? "";
  assert.ok(description.length > 80 && description.includes("BSL 1.1 (source-available)"), description);
  assert.ok(!/GPL|open[- ]source/i.test(description), "the description says neither GPL nor open source");
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(nested), "no inline script");
  assert.ok(!/\sstyle=/i.test(nested) && !/<style/i.test(nested), "no inline style");
  // the page's text is in the file now, its links to other sites included: what the browser loads is every src, and the href of a <link> (the canonical link is an address, not a file)
  const loads = [...nested.matchAll(/\ssrc="([^"]+)"/g), ...nested.matchAll(/<link(?! rel="canonical")[^>]*\shref="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(loads.length >= 3, "a script, a stylesheet and an icon");
  for (const load of loads) assert.ok(load.startsWith("/") && !load.startsWith("//"), `a reference that is not a path of this site: ${load}`);
  const rules = parseHeaders(readFileSync(path.join(DIST, "_headers"), "utf8"));
  const csp = headersFor(rules, "/docs").get("content-security-policy");
  assert.ok(csp?.includes("default-src 'none'") && csp.includes("connect-src 'self' https://cloudflareinsights.com;"));
  for (const address of ["/docs", "/docs/", "/", "/demo"]) {
    const given = await fetch(`${host.origin}${address}`, { redirect: "manual" });
    assert.equal(given.status, 200, address);
    // the demo's is its own: a page of this site may frame it (tests/demo-embed.test.mjs)
    assert.equal(given.headers.get("content-security-policy"), address === "/demo" ? headersFor(rules, "/demo").get("content-security-policy") : csp, `${address} carries the policy`);
    assert.match(given.headers.get("content-type"), /^text\/html/);
  }
  assert.equal(await (await fetch(`${host.origin}/docs`)).text(), await (await fetch(`${host.origin}/docs/`)).text(), "/docs and /docs/ are the same page");
  assert.notEqual(await (await fetch(`${host.origin}/docs`)).text(), await (await fetch(`${host.origin}/`)).text(), "the docs are not the product page");
});

for (const address of ["/docs", "/docs/"]) {
  test(`${address}: loads from this server alone, zero console errors, zero Content-Security-Policy violations, zero 404s, no foreign request, no socket`, { skip }, async () => {
    const result = await open(address, { width: 1440, height: 900 });
    assert.equal(result.status, 200, "HTTP status");
    assert.ok(result.count > 3, "the page loaded its own files");
    assert.deepEqual(result.foreign, [], "requests to another host");
    assert.deepEqual(result.sockets, [], "a WebSocket was opened");
    assert.deepEqual(result.violations, [], "Content-Security-Policy violations");
    assert.deepEqual(result.errors, [], "console errors");
    assert.deepEqual(result.failed, [], "requests that failed");
    assert.equal(await page.evaluate(() => document.querySelectorAll("main section[data-doc-section]").length > 0), true, "the sections are drawn");
    assert.equal(await page.evaluate(() => document.querySelector("h1")?.textContent), "KERF for Hyperliquid: documentation");
  });
}

for (const size of [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }, { width: 390, height: 844, mobile: true }]) {
  test(`${size.width}x${size.height}: the page never scrolls sideways, every code block and table is inside the screen or scrolls inside its own box`, { skip }, async () => {
    await open("/docs", size);
    const result = await page.evaluate(() => {
      const viewport = document.documentElement.clientWidth;
      const bad = [];
      for (const element of document.querySelectorAll("pre, table, [data-doc-code]")) {
        const box = element.getBoundingClientRect();
        if (box.width === 0) continue;
        // `pre` is its own scroller; a table is clipped by the box around it from 768 px up, and is a block of cards below that
        const clip = element.tagName === "TABLE" ? element.parentElement : element;
        const own = getComputedStyle(clip);
        const scrolls = ["auto", "scroll", "hidden"].includes(own.overflowX);
        const clipBox = clip.getBoundingClientRect();
        if (clipBox.right > viewport + 1 || clipBox.left < -1) bad.push(`${element.tagName} box ${Math.round(clipBox.left)}..${Math.round(clipBox.right)} of ${viewport}`);
        if (!scrolls && box.right > viewport + 1) bad.push(`${element.tagName} runs out: right ${Math.round(box.right)} of ${viewport}`);
      }
      const wide = [...document.querySelectorAll("main *")].filter((element) => element.getBoundingClientRect().right > viewport + 1 && !element.closest("pre, [data-doc-table], [data-docs-nav]")).slice(0, 5).map((element) => `${element.tagName}.${String(element.className).slice(0, 40)}`);
      return { viewport, scrollWidth: document.documentElement.scrollWidth, bodyScrollWidth: document.body.scrollWidth, bad, wide, pre: document.querySelectorAll("pre").length, tables: document.querySelectorAll("table").length };
    });
    assert.ok(result.scrollWidth <= result.viewport, `the page is ${result.scrollWidth} wide in a ${result.viewport} wide screen`);
    assert.ok(result.bodyScrollWidth <= result.viewport, `the body is ${result.bodyScrollWidth} wide`);
    assert.deepEqual(result.bad, [], "blocks that run out of the screen");
    assert.deepEqual(result.wide, [], "elements outside the screen");
    assert.ok(result.pre > 5 && result.tables > 5, `a page with ${result.pre} code blocks and ${result.tables} tables`);
  });
}

test("the docs as files: the PDF and the Markdown archive of the latest release, by the names release.yml uploads", { skip }, async () => {
  const { DOCS_FILES, RELEASES_URL } = await module("website/src/config.ts");
  assert.deepEqual(DOCS_FILES, { pdf: `${RELEASES_URL}/download/kerf-docs.pdf`, zip: `${RELEASES_URL}/download/kerf-docs.zip` });
  const html = readFileSync(path.join(DIST, "docs.html"), "utf8");
  for (const href of Object.values(DOCS_FILES)) assert.ok(html.includes(`href="${href}"`), `a link to ${href}`);
});

test("the section list: every link points at an id that exists, and a click or an address with #<id> brings that heading under the header", { skip }, async () => {
  await open("/docs", { width: 1440, height: 900 });
  const items = await page.evaluate(() => [...document.querySelectorAll("[data-docs-nav-item]")].map((item) => ({ id: item.dataset.docsNavItem, href: item.getAttribute("href") })));
  assert.ok(items.length >= 5, `${items.length} sections in the list`);
  for (const item of items) {
    assert.equal(item.href, `#${item.id}`);
    assert.equal(await page.evaluate((id) => document.getElementById(id) !== null && document.getElementById(`${id}-title`) !== null, item.id), true, `no section ${item.id}`);
  }
  // every in-page link of the whole page has a target
  const dead = await page.evaluate(() => [...document.querySelectorAll('main a[href^="#"], [data-docs-nav] a[href^="#"]')].map((link) => link.getAttribute("href").slice(1)).filter((id) => id && !document.getElementById(id)));
  assert.deepEqual([...new Set(dead)], [], "links to an id that is not there");
  for (const id of ["cli", "hotkeys", "verify", ...items.map((item) => item.id)]) {
    await open(`/docs#${id}`, { width: 1440, height: 900 });
    const place = await page.evaluate((target) => {
      const heading = document.getElementById(`${target}-title`);
      const header = document.querySelector("header");
      const box = heading.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, headerBottom: header.getBoundingClientRect().bottom, height: window.innerHeight };
    }, id);
    assert.ok(place.top >= place.headerBottom - 2 && place.top < place.headerBottom + 220 && place.bottom < place.height, `#${id}: the heading is at ${Math.round(place.top)} under a header that ends at ${Math.round(place.headerBottom)}`);
  }
  // a click on a link of the list does the same
  await open("/docs", { width: 1440, height: 900 });
  await page.click(() => document.querySelector('[data-docs-nav-item="hotkeys"]'));
  await sleep(300);
  assert.equal(await page.evaluate(() => location.hash), "#hotkeys");
  assert.ok(await page.evaluate(() => document.getElementById("hotkeys-title").getBoundingClientRect().top < 220));
});

test("on a phone: the header is one row, the list of sections is a row of chips that stays under it, and an anchor lands below both", { skip }, async () => {
  await open("/docs", { width: 390, height: 844, mobile: true });
  const bars = await page.evaluate(() => {
    const header = document.querySelector("header").getBoundingClientRect();
    const nav = document.querySelector("[data-docs-nav]");
    const list = nav.querySelector("ul");
    return { headerHeight: header.height, navPosition: getComputedStyle(nav).position, row: getComputedStyle(list).flexDirection, scrollsInside: list.scrollWidth > list.clientWidth && ["auto", "scroll"].includes(getComputedStyle(list).overflowX), secondHeaderRow: document.querySelectorAll("header nav").length };
  });
  assert.ok(bars.headerHeight < 70, `the header is ${bars.headerHeight} px tall: one row`);
  assert.equal(bars.secondHeaderRow, 1, "only the desktop links are in the header on this page");
  assert.equal(bars.navPosition, "sticky");
  assert.equal(bars.row, "row", "chips, not a column");
  assert.equal(bars.scrollsInside, true, "the chips scroll inside their own row");
  // scrolled far down, the chips are still there, right under the header
  await page.evaluate(() => window.scrollTo(0, 4000));
  await sleep(200);
  const stuck = await page.evaluate(() => ({ top: document.querySelector("[data-docs-nav]").getBoundingClientRect().top, header: document.querySelector("header").getBoundingClientRect().bottom }));
  assert.ok(Math.abs(stuck.top - stuck.header) < 3, `the chips are at ${stuck.top}, the header ends at ${stuck.header}`);
  for (const id of ["cli", "hotkeys", "verify", "quick-start"]) {
    await open(`/docs#${id}`, { width: 390, height: 844, mobile: true });
    const place = await page.evaluate((target) => {
      const heading = document.getElementById(`${target}-title`).getBoundingClientRect();
      return { top: heading.top, bottom: heading.bottom, bars: document.querySelector("[data-docs-nav]").getBoundingClientRect().bottom, height: window.innerHeight };
    }, id);
    assert.ok(place.top >= place.bars - 2 && place.bottom < place.height, `#${id}: the heading is at ${Math.round(place.top)}, the bars end at ${Math.round(place.bars)}`);
  }
});

test("an entry has an anchor: /docs#<entry> opens at that entry, under the sticky header (a function, a command, a key, a step)", { skip }, async () => {
  const { FEATURES } = await module("website/src/docs/data/features.ts");
  const targets = ["cmd-doctor", "key-buy_maker", "qs-live", "qs-server-4", "verify-build-info", "hotkeys-rules", ...(FEATURES.length > 0 ? [`feature-${FEATURES[0].id}`, `feature-${FEATURES[FEATURES.length - 1].id}`] : [])];
  for (const id of targets) {
    await open(`/docs#${id}`, { width: 1440, height: 900 });
    const place = await page.evaluate((target) => {
      const element = document.getElementById(target);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return { top: box.top, headerBottom: document.querySelector("header").getBoundingClientRect().bottom };
    }, id);
    assert.ok(place, `no element ${id}`);
    assert.ok(place.top >= place.headerBottom - 2 && place.top < place.headerBottom + 200, `#${id} is at ${Math.round(place.top)}, the header ends at ${Math.round(place.headerBottom)}`);
  }
});

test("the filter: a word that exists narrows the entries and hides the sections without a match, the counts of the list are the entries on the page, a nonsense word says so, Clear restores everything", { skip }, async () => {
  await open("/docs", { width: 1440, height: 900 });
  const before_ = await units();
  const sectionsBefore = await page.evaluate(() => document.querySelectorAll("main section[data-doc-section]").length);
  assert.ok(before_ > 60, `${before_} entries before the filter`);
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-docs-count]").length), 0, "no counts while nothing is typed");
  await typeFilter("doctor");
  const after_ = await units();
  assert.ok(after_ > 0 && after_ < before_, `before ${before_}, after ${after_}`);
  const sectionsAfter = await page.evaluate(() => [...document.querySelectorAll("main section[data-doc-section]")].map((section) => section.dataset.docSection));
  assert.ok(sectionsAfter.length > 0 && sectionsAfter.length < sectionsBefore, `sections: ${sectionsBefore} then ${sectionsAfter.join(", ")}`);
  assert.ok(sectionsAfter.includes("cli"), "doctor is in the CLI section");
  // every section of the list shows how many entries it keeps, and that is what the page holds; a section with none is no link
  const lists = await page.evaluate(() =>
    [...document.querySelectorAll("[data-docs-nav-item]")].map((item) => {
      const id = item.dataset.docsNavItem;
      const section = document.querySelector(`main section[data-doc-section="${id}"]`);
      return { id, count: Number(document.querySelector(`[data-docs-count="${id}"]`).textContent), onPage: section ? section.querySelectorAll("[data-doc-unit]").length : 0, link: item.tagName === "A" };
    }),
  );
  for (const row of lists) {
    assert.equal(row.count, row.onPage, `${row.id}: the list says ${row.count}, the page holds ${row.onPage}`);
    assert.equal(row.link, row.count > 0, `${row.id}: a section with no match is not a link`);
  }
  assert.equal(lists.reduce((sum, row) => sum + row.onPage, 0), after_);
  // the query is kept in the address, and an address with a query opens filtered
  assert.equal(await page.evaluate(() => location.hash), "#q=doctor");
  await open("/docs#q=doctor", { width: 1440, height: 900 });
  assert.equal(await units(), after_, "the address #q=doctor opens the same view");
  assert.equal(await page.evaluate(() => document.querySelector("[data-docs-filter]").value), "doctor");
  // every word has to match: a second word narrows further
  await typeFilter("doctor testnet");
  const two = await units();
  assert.ok(two > 0 && two <= after_, `two words: ${two}`);
  await typeFilter("DOCTOR");
  assert.equal(await units(), after_, "case does not matter");
  // a word that is nowhere
  await typeFilter("zzqxjw");
  assert.equal(await units(), 0);
  assert.equal(await page.evaluate(() => document.querySelector("[data-docs-empty]")?.querySelector("p")?.textContent), 'Nothing matches "zzqxjw"');
  assert.equal(await page.evaluate(() => document.querySelectorAll("main section[data-doc-section]").length), 0);
  await page.click(() => [...document.querySelectorAll("[data-docs-empty] button")].find((button) => button.textContent.trim() === "Clear"));
  await sleep(250);
  assert.equal(await units(), before_, "Clear restores every entry");
  assert.equal(await page.evaluate(() => document.querySelector("[data-docs-filter]").value), "");
  assert.ok(!(await page.evaluate(() => location.hash.startsWith("#q="))), "and takes the query out of the address");
  assert.equal(await page.evaluate(() => document.querySelector("[data-docs-empty]") === null), true);
});

test("the filter keys: / focuses it, Esc clears it, a hash anchor keeps working while a query is set", { skip }, async () => {
  await open("/docs", { width: 1440, height: 900 });
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), "BODY");
  await key("/", "Slash", 191);
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute("data-docs-filter")), true, "/ focuses the filter");
  assert.equal(await page.evaluate(() => document.querySelector("[data-docs-filter]").value), "", "and does not type itself into it");
  await page.cdp("Input.insertText", { text: "scan" });
  await sleep(250);
  assert.ok((await units()) > 0);
  assert.equal(await page.evaluate(() => document.querySelector("[data-docs-filter]").value), "scan");
  await key("Escape", "Escape", 27);
  assert.equal(await page.evaluate(() => document.querySelector("[data-docs-filter]").value), "", "Esc clears the filter");
  assert.ok((await units()) > 60);
  // a "/" typed into the field is a character, not the shortcut
  await typeFilter("a/b");
  assert.equal(await page.evaluate(() => document.querySelector("[data-docs-filter]").value), "a/b");
  await key("Escape", "Escape", 27);
});

test("a Copy button puts the exact text of its block on the clipboard (the asynchronous clipboard first, the selection copy when the site's policy refuses it)", { skip }, async () => {
  await open("/docs", { width: 1440, height: 900 });
  const blocks = await page.evaluate(() => document.querySelectorAll("[data-doc-code]").length);
  assert.ok(blocks > 10, `${blocks} code blocks`);
  // 1. the asynchronous clipboard, as a page without the policy has it
  await page.evaluate(() => {
    window.__copied = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (value) => (window.__copied.push(value), Promise.resolve()) } });
  });
  const sample = [0, 1, 7, blocks - 1];
  for (const index of sample) {
    const expected = await page.evaluate((i) => document.querySelectorAll("[data-doc-code] pre")[i].textContent, index);
    await page.click((i) => document.querySelectorAll("[data-doc-code] [data-doc-copy]")[i], index);
    await sleep(150);
    const got = await page.evaluate(() => window.__copied.at(-1));
    assert.equal(got, expected, `block ${index}: the exact text`);
    assert.equal(await page.evaluate((i) => document.querySelectorAll("[data-doc-code] [data-doc-copy]")[i].textContent, index), "Copied");
  }
  // the text is the block's, line for line, with no prompt added
  assert.ok((await page.evaluate(() => window.__copied)).every((value) => !value.endsWith("Copy")));
  // 2. the selection copy: the asynchronous one refuses, execCommand is asked with the text selected
  await page.evaluate(() => {
    window.__selected = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new DOMException("denied", "NotAllowedError")) } });
    document.execCommand = (command) => {
      const field = document.activeElement;
      window.__selected.push({ command, value: field && "value" in field ? field.value.slice(field.selectionStart, field.selectionEnd) : String(getSelection()) });
      return true;
    };
  });
  const expected = await page.evaluate(() => document.querySelectorAll("[data-doc-code] pre")[2].textContent);
  await page.click(() => document.querySelectorAll("[data-doc-code] [data-doc-copy]")[2]);
  await sleep(200);
  const selected = await page.evaluate(() => window.__selected);
  assert.deepEqual(selected, [{ command: "copy", value: expected }]);
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-doc-code] [data-doc-copy]")[2].textContent), "Copied");
  // the page's own copy works in this browser too (no stub): it answers true or false, and the button says which
  await page.evaluate(() => {
    delete document.execCommand;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  });
  await page.click(() => document.querySelectorAll("[data-doc-code] [data-doc-copy]")[3]);
  await sleep(200);
  assert.match(await page.evaluate(() => document.querySelectorAll("[data-doc-code] [data-doc-copy]")[3].textContent), /^(Copied|Copy failed)$/);
});

test("the words: the version, BSL 1.1 and none of the words the site does not use (outside code), no long dash, no GPL, no 'open source'", { skip }, async () => {
  await open("/docs", { width: 1440, height: 900 });
  const all = await text();
  assert.ok(all.includes(VERSION), `the page prints ${VERSION}`);
  assert.ok(all.includes("BSL 1.1"), "and BSL 1.1");
  assert.ok(all.includes("source-available"));
  assert.ok(!/\bGPL\b|GPLv3|GNU General Public/i.test(all), "no GPL");
  assert.ok(!/open[- ]source/i.test(all), "no open source");
  // the prose: the page without its code blocks and inline code
  const prose = await page.evaluate(() => {
    const copy = document.body.cloneNode(true);
    for (const element of copy.querySelectorAll("pre, code, kbd, script, style")) element.remove();
    return copy.innerText ?? copy.textContent;
  });
  const banned = [/\bdelve/i, /seamless/i, /empower/i, /unlock(?:s|ed)? (?:your|the) (?:power|potential|full|true)/i, /supercharge/i, /elevate/i, /cutting-edge/i, /next-generation/i, /institutional-grade/i, /game-changer/i, /revolutioniz/i, /\brobust/i, /comprehensive/i, /effortless/i, /not just .{1,40}[-,] it'?s/i, /whether you'?re/i];
  for (const pattern of banned) assert.ok(!pattern.test(prose), `a word the site does not use: ${pattern} in "${(pattern.exec(prose) ?? [""])[0]}"`);
  assert.ok(!prose.includes("—"), "no long dash in the prose");
  assert.ok(!/ – /.test(prose), "no spaced en dash in the prose");
  const dash = [...all.matchAll(/.{20}—.{20}/g)].map((match) => match[0]);
  // a long dash may stay only where the product prints one (a notification title, quoted as code)
  assert.deepEqual(dash.filter((line) => !/KERF —/.test(line)), [], "a long dash outside a quoted product string");
});

test("the plain-words promises: native Rust engine on the machine, direct to Hyperliquid, trade-only agent, Live sends real orders, a leaked agent key still loses money through trades", { skip }, async () => {
  await open("/docs", { width: 1440, height: 900 });
  const all = (await text()).replace(/\s+/g, " ");
  for (const phrase of ["native Rust", "127.0.0.1", "Hyperliquid", "trade-only", "cannot withdraw", "LIVE sends real orders", "a leaked one can still lose funds through trades", "no telemetry", "SmartScreen", "there is no docker run step", "Never publish port 8787"]) {
    assert.ok(all.toLowerCase().includes(phrase.toLowerCase()), `the page never says: ${phrase}`);
  }
  assert.ok(!/docker run -|docker run [a-z]/i.test(all.replace(/there is no docker run step/gi, "")), "no docker run command");
});

test("the header: / has a Docs link to /docs; on /docs the header leads to the other pages and Docs is the current one", { skip }, async () => {
  const home = await open("/", { width: 1440, height: 900 });
  assert.equal(home.status, 200);
  const link = await page.evaluate(() => {
    const docs = [...document.querySelectorAll("header a")].find((anchor) => anchor.textContent.trim() === "Docs");
    return docs ? { href: docs.getAttribute("href"), visible: docs.offsetParent !== null } : null;
  });
  assert.deepEqual(link, { href: "/docs", visible: true }, "the Docs link of the product page's header");
  await page.click(() => [...document.querySelectorAll("header a")].find((anchor) => anchor.textContent.trim() === "Docs" && anchor.offsetParent !== null));
  await page.waitFor(() => location.pathname === "/docs" && document.querySelector("h1") !== null, { what: "the docs page after the click" });
  assert.equal(await page.evaluate(() => document.querySelector("h1").textContent), "KERF for Hyperliquid: documentation");
  const header = await page.evaluate(() => ({
    links: [...document.querySelectorAll("header nav a")].filter((anchor) => anchor.offsetParent !== null).map((anchor) => [anchor.textContent.trim(), anchor.getAttribute("href"), anchor.getAttribute("aria-current")]),
    logo: document.querySelector("header a").getAttribute("href"),
  }));
  assert.deepEqual(header.links.map(([label]) => label), ["Bots", "Features", "Fees", "Docs"]);
  for (const [label, href, current] of header.links) {
    if (label === "Docs") assert.deepEqual([href, current], ["/docs", "page"]);
    else if (label === "Bots") assert.deepEqual([href, current], ["/bots", null], "the page for bot builders, a page of its own");
    else assert.equal(href, { Features: "/features", Fees: "/#fees" }[label], label);
  }
  assert.equal(header.logo, "/", "the logo leads to the product page");
});

test("the audit: every request of every visit was answered by this server, and none was a 404", { skip }, () => {
  const bad = answered.filter((entry) => entry.status >= 400 && entry.path !== "/favicon.ico");
  assert.deepEqual(bad, [], "the server answered a 4xx");
  assert.ok(answered.some((entry) => entry.path === "/docs") && answered.some((entry) => entry.path === "/docs/"), "both addresses were asked for");
});

test("the docs open with the newcomer's guide: the first trade's five steps are docs/getting-started.md, word for word", () => {
  const guide = read("docs/getting-started.md").replace(/\r\n/g, "\n");
  const part = guide.slice(guide.indexOf("## Your first trade, on paper"), guide.indexOf("The same steps point"));
  const steps = [...part.matchAll(/^\d\. (.*)$/gm)].map(([, text]) => text.replaceAll("**", ""));
  assert.equal(steps.length, 5);
  const page = read("website/src/docs/sections/QuickStart.tsx");
  for (const step of steps) assert.ok(page.includes(JSON.stringify(step)), step);
  assert.ok(page.indexOf('title: "Start"') > 0 && page.indexOf('title: "Start"') < page.indexOf('title: "Your first trade, on paper"') && page.indexOf('title: "Your first trade, on paper"') < page.indexOf('title: "Live in two signatures"'));
  assert.match(read("website/src/docs/DocsApp.tsx"), /const SECTIONS[\s\S]{0,60}\{ id: "quick-start", title: "Getting started"/);
});
