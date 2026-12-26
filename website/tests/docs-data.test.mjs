// The data of the /docs page (src/docs/data/features.ts and api.ts) against the repository it describes.
// Plain Node, no browser: Node 22.18+ strips the TypeScript types when it imports the two files.
// Run: npm test, or node --test tests/docs-data.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FEATURES, FEATURE_IDS } from "../src/docs/data/features.ts";
import { API_EXAMPLES, MCP, ROUTE_GROUPS, SECURITY_MODEL } from "../src/docs/data/api.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const read = (relative) => fs.readFileSync(path.join(repo, relative), "utf8");

const extApi = read("crates/kerf/src/ext_api.rs");
const extHook = read("crates/kerf/src/ext_hook.rs");
const extIntents = read("crates/kerf/src/ext_intents.rs");
const deskApi = read("crates/kerf/src/api.rs");
const mcpRs = read("crates/kerf/src/mcp.rs");
const mcpTools = read("crates/kerf/src/mcp_tools.rs");
const appRs = read("crates/kerf/src/app.rs");
const l2cli = read("crates/kerf/src/l2cli.rs");

/** Every string of a value, with the path it was found at. */
function strings(value, where = "") {
  if (typeof value === "string") return [[where, value]];
  if (Array.isArray(value)) return value.flatMap((item, i) => strings(item, `${where}[${i}]`));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => strings(item, where ? `${where}.${key}` : key));
  return [];
}

const everything = [...strings(FEATURES, "FEATURES"), ...strings(SECURITY_MODEL, "SECURITY_MODEL"), ...strings(ROUTE_GROUPS, "ROUTE_GROUPS"), ...strings(API_EXAMPLES, "API_EXAMPLES"), ...strings(MCP, "MCP")];

/** The `code` strings: the steps' code, the examples' code and the MCP steps' code. */
const codes = [
  ...FEATURES.flatMap((feature) => feature.enable.filter((step) => step.code).map((step) => [`${feature.id} step`, step.code, step.lang])),
  ...API_EXAMPLES.map((example) => [`example ${example.id}`, example.code, example.lang]),
  ...MCP.steps.filter((step) => step.code).map((step, i) => [`MCP step ${i}`, step.code, step.lang]),
];

test("FEATURES holds exactly the ids of FEATURE_IDS, in order, each filled in", () => {
  assert.deepEqual(FEATURES.map((feature) => feature.id), [...FEATURE_IDS]);
  assert.equal(new Set(FEATURE_IDS).size, FEATURE_IDS.length);
  for (const feature of FEATURES) {
    const label = feature.id;
    assert.ok(feature.name.trim(), `${label}: name`);
    for (const key of ["summary"]) assert.ok(feature[key].trim().length > 20, `${label}: ${key}`);
    for (const key of ["pain", "how", "when", "enable", "source"]) assert.ok(Array.isArray(feature[key]) && feature[key].length > 0, `${label}: ${key} is empty`);
    assert.ok(feature.pain.length <= 3, `${label}: pain has ${feature.pain.length} lines, the brief says 1-3`);
    assert.ok(feature.how.length >= 3 && feature.how.length <= 6, `${label}: how has ${feature.how.length} facts, the brief says 3-6`);
    assert.ok(feature.when.length >= 2 && feature.when.length <= 4, `${label}: when has ${feature.when.length} lines, the brief says 2-4`);
    assert.ok(feature.enable.length >= 2 && feature.enable.length <= 6, `${label}: enable has ${feature.enable.length} steps, the brief says 2-6`);
    for (const step of feature.enable) {
      assert.ok(step.text.trim(), `${label}: a step without text`);
      if (step.code) assert.ok(step.lang, `${label}: code without a language`);
    }
    for (const line of [...feature.pain, ...feature.how, ...feature.when, ...(feature.notes ?? [])]) assert.ok(line.trim(), `${label}: an empty line`);
  }
});

test("every file named in a source exists in the repository", () => {
  for (const feature of FEATURES) {
    for (const file of feature.source) {
      assert.ok(!path.isAbsolute(file) && !file.includes(".."), `${feature.id}: ${file} must be a path inside the repository`);
      assert.ok(fs.existsSync(path.join(repo, file)), `${feature.id}: ${file} does not exist`);
    }
  }
});

test("no string uses a banned word, a long dash, GPL or open source", () => {
  const banned = [
    /\bdelve/i,
    /\bseamless/i,
    /\bempower/i,
    /\bunlock/i,
    /supercharge/i,
    /\belevate/i,
    /cutting[- ]edge/i,
    /next[- ]generation/i,
    /institutional[- ]grade/i,
    /game[- ]changer/i,
    /revolutioni[sz]/i,
    /\brobust/i,
    /\bcomprehensive/i,
    /effortless/i,
    /whether you/i,
    /not just\b/i,
    new RegExp(String.fromCharCode(0x2014)),
    new RegExp(String.fromCharCode(0x2013)),
    /\bGPL/,
    /open[- ]source/i,
    /\beasily\b/i,
    /\bwe\b/i,
  ];
  for (const [where, text] of everything) {
    for (const pattern of banned) assert.ok(!pattern.test(text), `${where}: "${text.slice(0, 80)}..." matches ${pattern}`);
  }
});

test("no sentence is a wall: at most 40 words", () => {
  for (const [where, text] of everything) {
    if (where.includes(".code") || where.endsWith(".body") || /\.path$/.test(where)) continue;
    // a sentence ends at a full stop followed by a space, outside backquotes
    const plain = text.replace(/`[^`]*`/g, "X");
    for (const sentence of plain.split(/(?<=[.!?])\s+/)) {
      const words = sentence.trim().split(/\s+/).filter(Boolean).length;
      assert.ok(words <= 40, `${where}: ${words} words in "${sentence.slice(0, 90)}..."`);
    }
  }
});

// ---- the routes ----

/** The text of the router that registers `route`, from its literal up to the next `.route(`. */
function routeSlice(source, literal) {
  const at = source.indexOf(`"${literal}"`);
  if (at < 0) return null;
  const rest = source.slice(at);
  const next = rest.indexOf(".route(", 10);
  return next < 0 ? rest.slice(0, 400) : rest.slice(0, next);
}

const METHOD_WORD = { GET: /\bget\(/, POST: /\bpost\(/, DELETE: /\.delete\(/, WS: /\bget\(/ };

test("every route path is under /api/ or is /mcp, and is in the router of the code", () => {
  assert.ok(ROUTE_GROUPS.length >= 6, "the groups of the brief");
  const seen = new Set();
  for (const group of ROUTE_GROUPS) {
    assert.ok(group.id && group.title && group.lead, `${group.id}: id, title and lead`);
    assert.ok(group.routes.length > 0, `${group.id}: no routes`);
    for (const route of group.routes) {
      const label = `${route.method} ${route.path}`;
      assert.ok(route.path.startsWith("/api/") || route.path === "/mcp", `${label}: path`);
      assert.ok(route.what.trim(), `${label}: what`);
      assert.ok(!seen.has(label), `${label}: listed twice`);
      seen.add(label);
      // the literal segments around a {placeholder} must be in the source
      const literal = route.path.split(/\{[^}]+\}/)[0];
      if (route.path.startsWith("/api/ext/v1")) {
        assert.ok(extApi.includes(`"${literal}`), `${label}: not found in crates/kerf/src/ext_api.rs`);
        const stem = route.path.replace(/\{[^}]+\}/, ":id");
        const slice = routeSlice(extApi, stem);
        assert.ok(slice, `${label}: no .route("${stem}") in ext_api.rs`);
        assert.ok(METHOD_WORD[route.method].test(slice), `${label}: the router does not register that method: ${slice.slice(0, 120)}`);
        assert.ok(["read", "trade"].includes(route.auth), `${label}: auth`);
        if (route.method !== "GET" && route.method !== "WS") assert.equal(route.auth, "trade", `${label}: a write needs the Trade token`);
        if (route.method === "GET" || route.method === "WS") assert.equal(route.auth, "read", `${label}: a read takes the Read-Only token`);
      } else if (route.path.startsWith("/api/hook/v1")) {
        assert.ok(extHook.includes(`"${route.path}"`), `${label}: not found in ext_hook.rs`);
        assert.equal(route.method, "POST", label);
        assert.equal(route.auth, "hmac", label);
      } else if (route.path === "/mcp") {
        assert.ok(mcpRs.includes(`MCP_PATH: &str = "/mcp"`), `${label}: MCP_PATH`);
        assert.equal(route.method, "POST", label);
        assert.equal(route.auth, "mcp", label);
      } else {
        const slice = routeSlice(deskApi, route.path);
        assert.ok(slice, `${label}: no .route("${route.path}") in api.rs`);
        assert.ok(METHOD_WORD[route.method].test(slice), `${label}: the router does not register that method: ${slice.slice(0, 120)}`);
        assert.equal(route.auth, "session", label);
      }
    }
  }
  // the groups the brief names
  const ids = ROUTE_GROUPS.map((group) => group.id);
  for (const id of ["state", "market-data", "tasks-intents", "signals-webhooks", "stream", "page-api"]) assert.ok(ids.includes(id), `missing group ${id}`);
  // the five routes of the desk's own page API the brief names
  const page = ROUTE_GROUPS.find((group) => group.id === "page-api").routes.map((route) => route.path);
  for (const path of ["/api/quit", "/api/markets/refresh", "/api/window/notifications", "/api/flatten-all", "/api/cancel-all"]) assert.ok(page.includes(path), `page API: ${path}`);
});

test("every route of the automation router is documented", () => {
  const router = extApi.slice(extApi.indexOf("pub fn router(state: Shared)"), extApi.indexOf("async fn method_not_allowed"));
  const documented = new Set(ROUTE_GROUPS.flatMap((group) => group.routes.map((route) => route.path.replace(/\{[^}]+\}/, ":id"))));
  for (const [, route] of router.matchAll(/\.route\(\s*"(\/api\/ext\/v1\/[^"*]+)"/g)) {
    assert.ok(documented.has(route), `${route} is in the router and not in ROUTE_GROUPS`);
  }
});

// ---- the fields ----

/** The field names of a Rust struct, by its name. */
function structFields(source, name) {
  const at = source.indexOf(`struct ${name} {`);
  assert.ok(at >= 0, `struct ${name} not found`);
  const body = source.slice(at, source.indexOf("\n}", at));
  return new Set([...body.matchAll(/^\s+(?:pub )?([a-z_0-9]+):/gm)].map((match) => match[1]));
}

/** The names an intent may carry: COMMON plus the extras of every intent. */
function intentKeys() {
  const names = new Set();
  const common = extIntents.slice(extIntents.indexOf("const COMMON"), extIntents.indexOf("];", extIntents.indexOf("const COMMON")));
  for (const [, name] of common.matchAll(/"([a-z_]+)"/g)) names.add(name);
  const extras = extIntents.slice(extIntents.indexOf("fn extras"), extIntents.indexOf("fn every_key"));
  for (const [, name] of extras.matchAll(/"([a-z_]+)"/g)) names.add(name);
  // the intent names themselves are values, not fields
  for (const name of ["smart_maker", "chase_exit", "scaled_ladder", "twap"]) names.delete(name);
  return names;
}

/** JSON objects written inside a code block: a line that is one object, or -d '{...}'. */
function jsonBodies(code) {
  const bodies = [];
  for (const line of code.split("\n")) {
    const quoted = line.match(/-d '(\{.*\})'/);
    const bare = line.trim().startsWith("{") && line.trim().endsWith("}") ? line.trim() : null;
    for (const text of [quoted?.[1], bare]) {
      if (!text) continue;
      try {
        bodies.push(JSON.parse(text));
      } catch {
        assert.fail(`a JSON body that does not parse: ${text.slice(0, 100)}`);
      }
    }
  }
  return bodies;
}

test("the JSON bodies in the examples use the field names of the handlers", () => {
  const intents = intentKeys();
  const twap = structFields(extApi, "TwapTask");
  let checked = 0;
  for (const [where, code] of codes) {
    for (const body of jsonBodies(code)) {
      checked += 1;
      if (typeof body.intent === "string") {
        assert.ok(["smart_maker", "chase_exit", "scaled_ladder", "twap"].includes(body.intent), `${where}: unknown intent ${body.intent}`);
        assert.ok(body.client_id, `${where}: an intent needs client_id`);
        for (const key of Object.keys(body)) assert.ok(intents.has(key), `${where}: "${key}" is not a field of an intent`);
      } else if ("duration_min" in body && "usd" in body) {
        for (const key of Object.keys(body)) assert.ok(twap.has(key), `${where}: "${key}" is not a field of TwapTask`);
      }
    }
  }
  assert.ok(checked >= 5, `only ${checked} JSON bodies were found`);
});

test("the intent field lists of the code match the router's four intents", () => {
  assert.match(extIntents, /const INTENTS: \[&str; 4\] = \["smart_maker", "chase_exit", "scaled_ladder", "twap"\]/);
  const body = ROUTE_GROUPS.flatMap((group) => group.routes).find((route) => route.path === "/api/ext/v1/intents" && route.method === "POST");
  for (const name of ["smart_maker", "chase_exit", "scaled_ladder", "twap"]) assert.ok(body.body.includes(name), `the intents route names ${name}`);
});

// ---- the examples ----

test("the examples are the three of the brief and carry the real paths and token files", () => {
  assert.ok(API_EXAMPLES.length >= 3);
  assert.equal(new Set(API_EXAMPLES.map((example) => example.id)).size, API_EXAMPLES.length);
  for (const example of API_EXAMPLES) {
    assert.ok(example.title && example.code.trim() && example.note.trim(), `${example.id}: title, code and note`);
    assert.ok(["sh", "python"].includes(example.lang), example.id);
  }
  const all = API_EXAMPLES.map((example) => example.code).join("\n");
  // the real token files and the real base path
  assert.ok(all.includes("kerf-ext-read.token") && all.includes("kerf-ext.token"));
  assert.ok(all.includes("/api/ext/v1/state") && all.includes("/intents"));
  assert.ok(extApi.includes("kerf-ext.token") || read("crates/kerf/src/config.rs").includes('"kerf-ext.token"'));
  assert.ok(read("crates/kerf/src/config.rs").includes('"kerf-ext-read.token"'));
  assert.ok(read("crates/kerf/src/config.rs").includes('"kerf-hook.secret"'));
  assert.ok(read("crates/kerf/src/config.rs").includes('"kerf-mcp.token"'));
  // every URL the examples call is on the loopback address and the default port
  for (const [url] of all.matchAll(/https?:\/\/[^\s"')]+/g)) assert.ok(url.startsWith("http://127.0.0.1:8787/"), url);
  // the client it uses is in the repository, with the function the example calls
  const client = read("examples/extensions/kerf_client.py");
  assert.ok(client.includes("def stream("), "kerf_client.stream");
  assert.ok(client.includes("KERF_TOKEN_FILE"), "KERF_TOKEN_FILE");
});

test("the security model has 8 to 12 entries and names the facts of the brief", () => {
  assert.ok(SECURITY_MODEL.length >= 8 && SECURITY_MODEL.length <= 12, `${SECURITY_MODEL.length} entries`);
  const text = SECURITY_MODEL.map((entry) => `${entry.title} ${entry.text}`).join("\n");
  for (const needle of ["127.0.0.1", "kerf-ext-read.token", "kerf-ext.token", "Authorization", "browser_refused", "max_order_usd", "allowed_coins", "X-KERF-Source", "8787"]) assert.ok(text.includes(needle), `missing ${needle}`);
  for (const entry of SECURITY_MODEL) assert.ok(entry.title.trim() && entry.text.trim());
  // the numbers come from the code
  assert.match(extApi, /READ_BUCKET: \(f64, f64\) = \(20\.0, 40\.0\)/);
  assert.match(extApi, /TRADE_BUCKET: \(f64, f64\) = \(5\.0, 10\.0\)/);
  assert.match(extApi, /MAX_STREAMS: usize = 16/);
  assert.match(extApi, /BODY_LIMIT: u64 = 2 \* 1024 \* 1024/);
  // 0f88098: max_order_usd = "none" is the default, no cap
  assert.match(read("crates/kerf/src/config.rs"), /DEFAULT_EXT_MAX_ORDER_USD: f64 = f64::INFINITY/);
  assert.ok(text.includes("max_order_usd") && !/\$5,000 by default/.test(read("website/src/docs/data/api.ts")));
});

// ---- MCP ----

test("every MCP tool is in mcp_tools.rs, and every tool of mcp_tools.rs is documented", () => {
  const real = [...mcpTools.matchAll(/ToolSpec \{\s*name: "([a-z_]+)"/g)].map((match) => match[1]);
  assert.equal(real.length, 13, "the TOOLS table has 13 entries");
  assert.deepEqual(MCP.tools.map((tool) => tool.name).sort(), [...real].sort());
  for (const tool of MCP.tools) {
    assert.ok(mcpTools.includes(`name: "${tool.name}"`), tool.name);
    assert.ok(tool.what.trim().length > 30, `${tool.name}: one line of what it does`);
  }
});

test("the MCP client block parses, and matches the block that mcp.rs builds", () => {
  const step = MCP.steps.find((candidate) => candidate.lang === "json" && candidate.code?.includes("mcpServers"));
  assert.ok(step, "a json step with the mcpServers block");
  const block = JSON.parse(step.code);
  assert.deepEqual(Object.keys(block), ["mcpServers"]);
  assert.deepEqual(Object.keys(block.mcpServers), ["kerf"]);
  assert.equal(block.mcpServers.kerf.args[0], "--mcp");
  assert.equal(block.mcpServers.kerf.args[1], "--config");
  assert.equal(block.mcpServers.kerf.args.length, 3);
  assert.ok(block.mcpServers.kerf.command);
  // mcp.rs: `let args = vec!["--mcp", "--config", config_path]` and `{ "mcpServers": { "kerf": { "command": command, "args": args } } }`
  assert.match(mcpRs, /vec!\["--mcp"\.to_string\(\), "--config"\.to_string\(\), config_path\]/);
  assert.match(mcpRs, /"client_config": \{ "mcpServers": \{ "kerf": \{ "command": command, "args": args \} \} \}/);
  assert.ok(MCP.lead.length >= 2);
  assert.ok(MCP.lead[0].includes("Model Context Protocol"));
  assert.ok(MCP.lead.join(" ").includes("No tool places, changes or cancels an order"));
  const text = MCP.steps.map((candidate) => candidate.text).join("\n");
  for (const needle of ["MCP server", "Read-only", "Inspector", "kerf-mcp.token", "kerf-mcp-audit.jsonl", "/mcp", "Authorization: Bearer"]) assert.ok(text.includes(needle), `missing ${needle}`);
});

// ---- the command line ----

test("every --flag in the data is a flag of the command line", () => {
  const curlFlags = new Set(["--data-binary"]);
  let checked = 0;
  for (const [where, text] of everything) {
    for (const [, flag] of text.matchAll(/(?<![\w-])(--[a-z][a-z0-9-]*)/g)) {
      if (curlFlags.has(flag)) continue;
      const snake = flag.slice(2).replace(/-/g, "_");
      const found = new RegExp(`pub ${snake}\\b`).test(appRs) || new RegExp(`pub ${snake}\\b`).test(l2cli);
      assert.ok(found, `${where}: ${flag} is not a field of the command line in app.rs or l2cli.rs`);
      checked += 1;
    }
  }
  assert.ok(checked >= 8, `only ${checked} flags were found`);
});

test("the ports and names that appear are the real ones", () => {
  assert.match(appRs, /127\.0\.0\.1:8787/);
  const all = everything.map(([, text]) => text).join("\n");
  assert.ok(all.includes("8787"));
  // no invented runtime: the repository has a Dockerfile that BUILDS the binary and nothing that runs it
  assert.ok(!/docker run|docker-compose|compose\.ya?ml|\bENTRYPOINT\b|\bEXPOSE\b/.test(all), "no docker run, compose, ENTRYPOINT or EXPOSE");
});
