// Every request the page sends in the browser tests, judged by the real core. The simulated core takes what it is given; the real one refuses a name
// it does not know and a request that leaves out what it must say (crates/kerf/src/strict.rs), so a field only the page knows would be a button that
// does nothing.
//
//   KERF_TEST_REQUESTS=<file> node --test tests/<any>-visual.test.mjs      each request of every page goes to the file, a line each
//   node tests/request-corpus.mjs <file> http://127.0.0.1:<port> <key>     sends each shape of them once to a desk of its own
//
// The desk is a new one in PAPER with an empty folder (`kerf --config <empty folder>/kerf.toml run --paper --headless`), never a person's: the
// requests are orders. Only the routes that act on trading are sent; the answers that count are the ones about the names of a request.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Runs in every page before its own scripts: the sandbox's list of requests tells each one as it is added. What a test posts itself is not the page's. */
export const requestsSource = `(() => {
  let box;
  let ofTest = false;
  const tell = (list) => {
    const push = list.push;
    list.push = function (...rows) {
      for (const row of ofTest ? [] : rows) {
        try { window.__kerfRequest(JSON.stringify({ method: row.method, path: row.path, body: row.body ?? null })); } catch { /* the page is leaving */ }
      }
      return push.apply(this, rows);
    };
    return list;
  };
  Object.defineProperty(window, "__KERF_SANDBOX__", {
    configurable: true,
    get: () => box,
    set: (value) => {
      box = value;
      if (!value || !Array.isArray(value.requests)) return;
      tell(value.requests);
      const post = value.post;
      value.post = (...sent) => {
        ofTest = true;
        try { return post(...sent); } finally { ofTest = false; }
      };
    },
  });
})();`;

const TRADES = /^\/api\/(oneclick|copy\/config|script\/strategy|positions|orders?|tilt|rules\/save|leverage|chase|ladder|iceberg|entry|twap|pairs|carry|basket|guard|risk|alerts|bots)(\/|$)/;
const ABOUT_NAMES = /unknown field|nothing was (done|changed)|missing field|is missing|left out|named fields/i;

/** The names of a body, with those inside it: two orders of different sizes are one shape. */
export function shapeOf(value) {
  if (Array.isArray(value)) return `[${[...new Set(value.map(shapeOf))].sort().join("|")}]`;
  if (value === null || typeof value !== "object") return value === null ? "null" : typeof value;
  return `{${Object.keys(value).sort().map((key) => `${key}:${shapeOf(value[key])}`).join(",")}}`;
}

/** One request of each shape on each route that acts on trading. */
export function corpusOf(text) {
  const shapes = new Map();
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const { method, path, body } = JSON.parse(line);
    const route = path.split("?")[0];
    if (method !== "POST" || body === null || !TRADES.test(route)) continue;
    const key = `${route.replace(/\/\d+(?=\/|$)/g, "/<id>")} ${shapeOf(body)}`;
    if (!shapes.has(key)) shapes.set(key, { path: route, body });
  }
  return [...shapes].map(([key, one]) => ({ key, ...one }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [file, desk, secret] = process.argv.slice(2);
  const corpus = corpusOf(readFileSync(file, "utf8"));
  const signedIn = await fetch(`${desk}/?k=${secret}`, { redirect: "manual" });
  const cookie = signedIn.headers.getSetCookie().map((one) => one.split(";")[0]).join("; ");
  let refused = 0;
  const statuses = {};
  for (const { key, path, body } of corpus) {
    const answer = await fetch(desk + path, { method: "POST", headers: { "content-type": "application/json", cookie, origin: desk }, body: JSON.stringify(body) });
    const text = await answer.text();
    statuses[answer.status] = (statuses[answer.status] ?? 0) + 1;
    // a 404 in words is about a bot or a task that is not there; one without words is a route the core does not have
    if (answer.status === 401 || answer.status === 403 || (answer.status === 404 && text === "") || ABOUT_NAMES.test(text)) {
      refused += 1;
      console.log(`${answer.status} ${key.slice(0, 300)}\n    ${text.slice(0, 300)}`);
    }
  }
  console.log(`${corpus.length} shapes on ${new Set(corpus.map((one) => one.path.replace(/\/\d+(?=\/|$)/g, "/<id>"))).size} routes, ${refused} refused for their names; answers ${JSON.stringify(statuses)}`);
  process.exitCode = refused === 0 && corpus.length > 0 ? 0 : 1;
}
