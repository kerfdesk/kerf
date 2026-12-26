// A small driver for the system's Chrome or Edge over the DevTools protocol, and a static file
// server, for the tests that need a real layout engine (visual.test.mjs). No dependencies: Node's
// own WebSocket (22+), http and child_process. Not a test file itself.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pinClockSource } from "./clock-pin.mjs";
import { requestsSource } from "./request-corpus.mjs";
import { fuse } from "./timed.mjs";

const CANDIDATES = {
  win32: [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    `${process.env.LOCALAPPDATA ?? ""}/Google/Chrome/Application/chrome.exe`,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  ],
  darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
  linux: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium", "/usr/bin/microsoft-edge"],
};

/** The browser to drive: `CHROME_PATH`, else the usual places of this system. `null` when there is none. */
export function findBrowser() {
  const asked = process.env.CHROME_PATH;
  if (asked) return existsSync(asked) ? asked : null;
  return (CANDIDATES[process.platform] ?? CANDIDATES.linux).find((candidate) => candidate && existsSync(candidate)) ?? null;
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".webp": "image/webp", ".png": "image/png", ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".woff2": "font/woff2" };

/**
 * Serves `dir` on 127.0.0.1. `routes` maps a path to a file (`{ "/": "sandbox.html" }`); `headers`
 * are added to every answer. Resolves with `{ url, close }`.
 */
export async function serve(dir, { routes = {}, headers = {} } = {}) {
  const root = path.resolve(dir);
  const server = http.createServer(async (request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, "http://x").pathname);
    const file = path.resolve(root, `.${routes[pathname] ? `/${routes[pathname]}` : pathname}`);
    if (!file.startsWith(root)) return void response.writeHead(403).end();
    try {
      const body = await readFile(file);
      response.writeHead(200, { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream", "Cache-Control": "no-store", ...headers }).end(body);
    } catch {
      response.writeHead(404, { "Content-Type": "text/plain", ...headers }).end("not found");
    }
  });
  const listen = (port) =>
    new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  // any free port; the range the project's previews use is tried first
  let bound = false;
  for (const port of [4174, 4175, 4176, 4177, 4178, 4179, 0]) {
    try {
      await listen(port);
      bound = true;
      break;
    } catch {
      // taken: the next one
    }
  }
  if (!bound) throw new Error("no free port for the test server");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Presses a tab of the bottom panel by its words, wherever the strip has put it: in the strip, or, when the window is too narrow for every tab
 * in the font in use, in its More menu. `findButton(pattern, scope)` is the page-side finder of the test (shipped to the page as source).
 */
export async function pressBottomTab(page, findButton, pattern) {
  const strip = '[data-bottom-panel] [role="tablist"]';
  const direct = await page.evaluate(`Boolean((${findButton})(${JSON.stringify(pattern)}, ${JSON.stringify(strip)}))`);
  if (direct) {
    await page.click(findButton, pattern, strip);
    return;
  }
  await page.click(findButton, "^More", strip);
  await page.waitFor(() => document.querySelector("[data-bottom-more-menu]") !== null, { what: "the More menu of the bottom tabs" });
  await page.click(findButton, pattern, "[data-bottom-more-menu]");
}

/**
 * The Experimental / Labs switch (KERF Script, News-to-Trade, Pairs / Spread, the Edge Radar: src/labs.ts) is OFF on a clean desk, here as in
 * /demo. The tests written before it exist walk those modules (and the four main tabs), so the page driver opens the sandbox's desk pages with
 * `?labs=1`, which seeds the switch ON where the browser has no choice of its own: the ONE helper, used by every browser test through
 * `page.goto`. A test of the default (the clean profile) opens its page with `launch(browser, { labs: false })` or `page.goto(url, { labs: false })`;
 * an address that carries its own `labs=` is left as it is. Only the sandbox's desk pages are touched: the sandbox at the root (it always carries
 * `seed=`), `/sandbox.html` and the website's `/demo`.
 */
export function withLabs(url) {
  const hash = url.indexOf("#");
  const base = hash < 0 ? url : url.slice(0, hash);
  const tail = hash < 0 ? "" : url.slice(hash);
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    return url;
  }
  const rootDesk = (parsed.pathname === "/" || parsed.pathname === "/index.html") && parsed.searchParams.has("seed");
  const desk = rootDesk || parsed.pathname === "/sandbox.html" || parsed.pathname === "/demo" || parsed.pathname === "/demo/" || parsed.pathname === "/demo.html";
  if (!desk || parsed.searchParams.has("labs")) return url;
  return `${base}${base.includes("?") ? "&" : "?"}labs=1${tail}`;
}

/**
 * v1.3: which desk the sandbox's desk pages open on. The screens of v1.2.3 (its header, its main tabs, its bar of layouts) are the CLASSIC desk now, and
 * the tests written for them say so in the address (`desk=classic`), as they say `labs=1`; a test of the new desk sets `page.desk = "modes"` or carries
 * its own `desk=` in the address, which is left as it is. Only the sandbox's desk pages are touched (see `withLabs`).
 */
export function withDesk(url, desk = "classic") {
  const hash = url.indexOf("#");
  const base = hash < 0 ? url : url.slice(0, hash);
  const tail = hash < 0 ? "" : url.slice(hash);
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    return url;
  }
  const rootDesk = (parsed.pathname === "/" || parsed.pathname === "/index.html") && parsed.searchParams.has("seed");
  const isDesk = rootDesk || parsed.pathname === "/sandbox.html" || parsed.pathname === "/demo" || parsed.pathname === "/demo/" || parsed.pathname === "/demo.html";
  if (!isDesk || parsed.searchParams.has("desk")) return url;
  return `${base}${base.includes("?") ? "&" : "?"}desk=${desk}${tail}`;
}

/**
 * v1.3: how often the sandbox's desk pages draw the book where the settings have no choice (src/bookPace.ts): Live (every update) for the tests, so
 * what a test reads right after the clock moved is the book of that moment and no screenshot lands in a slide of the rows. A new folder draws it
 * Calm (four frames a second); a test of that sets `page.book = "calm"`, carries its own `book=` in the address, or saves the choice in the settings.
 * Only the sandbox's desk pages are touched (see `withLabs`).
 */
export function withBook(url, book = "live") {
  const hash = url.indexOf("#");
  const base = hash < 0 ? url : url.slice(0, hash);
  const tail = hash < 0 ? "" : url.slice(hash);
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    return url;
  }
  const rootDesk = (parsed.pathname === "/" || parsed.pathname === "/index.html") && parsed.searchParams.has("seed");
  const isDesk = rootDesk || parsed.pathname === "/sandbox.html" || parsed.pathname === "/demo" || parsed.pathname === "/demo/" || parsed.pathname === "/demo.html";
  if (!isDesk || parsed.searchParams.has("book") || !book) return url;
  return `${base}${base.includes("?") ? "&" : "?"}book=${book}${tail}`;
}

/**
 * Starts the browser headless with its own throw-away profile and opens one page. Resolves with a
 * page driver; `close()` ends the browser and removes the profile. `labs`: see `withLabs` (default on). `callLimitMs`: how long a call to the
 * browser (and the load of a page) may go unanswered before it fails with its name (a fuse: 180 s, scaled by KERF_TEST_FUSE_SCALE).
 */
export async function launch(executable, { width = 1280, height = 720, labs = true, callLimitMs = fuse(180_000) } = {}) {
  const profile = mkdtempSync(path.join(os.tmpdir(), "kerf-ui-test-"));
  const child = spawn(
    executable,
    ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--mute-audio", "--hide-scrollbars", "--force-device-scale-factor=1", ...(process.platform === "linux" ? ["--no-sandbox"] : []), `--window-size=${width},${height}`, "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let closed = false;
  const kill = async () => {
    if (closed) return;
    closed = true;
    child.kill();
    // a browser that does not leave when it is asked to (a hot machine, a renderer stuck in the kernel) is not waited for for ever
    await new Promise((resolve) => {
      // (a browser that was killed from outside, by the kernel under memory pressure say, has a signal and no exit code, and its exit event is long past)
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const escalate = setTimeout(() => child.kill("SIGKILL"), 10_000);
      child.once("exit", () => (clearTimeout(escalate), resolve()));
    });
    // the profile's files are let go a moment after the process ends (Windows)
    for (let i = 0; i < 10; i += 1) {
      try {
        rmSync(profile, { recursive: true, force: true });
        break;
      } catch {
        await sleep(200);
      }
    }
  };
  try {
    const endpoint = await new Promise((resolve, reject) => {
      let text = "";
      const timer = setTimeout(() => reject(new Error(`the browser did not open its DevTools port: ${text.slice(-400)}`)), 30_000);
      child.stderr.on("data", (chunk) => {
        text += chunk;
        const match = text.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.once("exit", (code) => reject(new Error(`the browser exited (${code}) before it was ready: ${text.slice(-400)}`)));
    });
    const socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error("could not connect to the browser's DevTools port"));
    });
    let nextId = 1;
    const waiting = new Map();
    const listeners = new Set();
    // A call the browser never answers - a renderer that died or stalled under load, a browser that was killed - must end the test with its name,
    // not hang the run: every call has a limit (a fuse, KERF_TEST_FUSE_SCALE moves it, see timed.mjs), and what the browser is known to have lost
    // ends every call that waits (`dead`).
    let callLimit = callLimitMs;
    let dead = null;
    const lose = (why) => {
      dead ??= why;
      for (const { reject } of waiting.values()) reject(new Error(why));
      waiting.clear();
    };
    socket.onclose = () => lose("the browser's DevTools connection closed");
    child.once("exit", (code) => lose(`the browser exited (${code})`));
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id && waiting.has(message.id)) {
        const { resolve, reject } = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message}${message.error.data ? `: ${message.error.data}` : ""}`));
        else resolve(message.result);
      } else if (message.method) {
        if (message.method === "Inspector.targetCrashed") lose("the page crashed (Inspector.targetCrashed)");
        for (const listener of listeners) listener(message);
      }
    };
    const send = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        if (dead) return reject(new Error(`${method}: ${dead}`));
        const id = nextId++;
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`${method} was not answered within ${callLimit / 1000} s: the browser stalled or lost the page`));
        }, callLimit);
        waiting.set(id, {
          resolve: (value) => (clearTimeout(timer), resolve(value)),
          reject: (error) => (clearTimeout(timer), reject(error)),
        });
        socket.send(JSON.stringify({ id, method, params, sessionId }));
      });
    // One tab of the browser and its driver. The first one is what `launch` resolves with (closing it ends the browser); `newPage()` of any
    // page opens a further tab of the same profile, which shares the origin's storage and BroadcastChannels with the others.
    const openPage = async (first) => {
    // a further tab gets a window of its own: in one window only the tab in front is drawn (no animation frames for the others)
    const { targetId } = await send("Target.createTarget", first ? { url: "about:blank" } : { url: "about:blank", newWindow: true });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cdp = (method, params) => send(method, params, sessionId);

    const page = {
      /** console errors, uncaught exceptions, failed and foreign requests seen so far */
      errors: [],
      console: [],
      requests: [],
      cdp,
      on: (listener) => listeners.add(listener),
      async viewport(w, h, { mobile = false, scale = 1 } = {}) {
        await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: scale, mobile });
      },
      /** whether `goto` opens the sandbox's desk pages with the Labs modules on (see `withLabs`); a test may set it */
      labs,
      /** which desk `goto` opens the sandbox's desk pages on (see `withDesk`): the classic one unless a test of the new desk says "modes" */
      desk: "classic",
      /** how the sandbox's desk pages draw the book while the settings have no choice (see `withBook`): Live unless a test of the Calm book says "calm" */
      book: "live",
      /** changes the limit of a call (and of a page load) from now on: what a test of the limit itself sets once the browser is up */
      setCallLimit(ms) {
        callLimit = ms;
      },
      async goto(url, { labs: withLabsOn = page.labs } = {}) {
        const target = withBook(withDesk(withLabsOn ? withLabs(url) : url, page.desk), page.book);
        // (the load event of a page that never finishes loading is a fuse too: the test fails, it does not wait for ever)
        const loaded = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            listeners.delete(listener);
            reject(new Error(`${target} did not finish loading within ${callLimit / 1000} s`));
          }, callLimit);
          const listener = (message) => {
            if (message.method === "Page.loadEventFired" && message.sessionId === sessionId) {
              clearTimeout(timer);
              listeners.delete(listener);
              resolve();
            }
          };
          listeners.add(listener);
        });
        loaded.catch(() => {});
        const { errorText } = await cdp("Page.navigate", { url: target });
        if (errorText) throw new Error(`${target}: ${errorText}`);
        await loaded;
        // the desk's own fonts (ui/src/fonts.css) are loaded before the first render (src/fontsReady.ts); this waits for the ones a later character brings
        await page.evaluate("document.fonts.ready.then(() => true)");
      },
      /** evaluates an expression (or calls a function with JSON arguments) in the page and returns its JSON value */
      async evaluate(code, ...args) {
        const expression = typeof code === "function" ? `(${code})(...${JSON.stringify(args)})` : code;
        const { result, exceptionDetails } = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (exceptionDetails) throw new Error(`in the page: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
        return result.value;
      },
      /** waits until the function returns something truthy in the page, and returns it (the timeout is a fuse: KERF_TEST_FUSE_SCALE moves it, see timed.mjs) */
      async waitFor(code, { timeout = 15_000, args = [], what = "" } = {}) {
        const started = Date.now();
        const limit = fuse(timeout);
        for (;;) {
          let value;
          try {
            value = await page.evaluate(code, ...args);
          } catch (error) {
            // a wait that spans a navigation (a click on a link, a reload) meets the old document going away under a call in flight: the page
            // is not there yet, which is what a wait is for. Anything else is an error of the wait.
            if (!/Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id/.test(String(error?.message ?? error))) throw error;
          }
          if (value) return value;
          if (Date.now() - started > limit) throw new Error(`timed out waiting for ${what || String(code).slice(0, 120)}`);
          await sleep(50);
        }
      },
      /** a real click (mouse down and up) on the middle of the first element the function returns */
      async click(find, ...args) {
        const box = await page.evaluate(
          `(() => { const el = (${find})(...${JSON.stringify(args)}); if (!el) return null; el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
        );
        if (!box) throw new Error(`nothing to click: ${String(find).slice(0, 160)} ${JSON.stringify(args)}`);
        await page.mouse("mouseMoved", box.x, box.y);
        await page.mouse("mousePressed", box.x, box.y);
        await page.mouse("mouseReleased", box.x, box.y);
        return box;
      },
      async mouse(type, x, y, buttons = type === "mouseMoved" ? 0 : 1) {
        const hover = type === "mouseMoved" && buttons === 0;
        const sent = cdp("Input.dispatchMouseEvent", { type, x, y, button: hover ? "none" : "left", buttons: type === "mouseReleased" ? 0 : buttons, clickCount: type === "mouseMoved" ? 0 : 1 });
        // A headless browser may hold back its answer to a move with no button down for seconds
        // (seen: about 5 s), though the page gets the event at once. Waiting for that answer would
        // turn every click into a 5 s affair and let a two-step button (Confirm flatten?, 3 s) go
        // back to its first step. So a hover is sent and given a moment, not awaited.
        if (hover) {
          sent.catch(() => {});
          await sleep(40);
        } else {
          await sent;
        }
      },
      /** presses the left button at one point, moves in steps and lets go at the other */
      async drag(fromX, fromY, toX, toY, steps = 8) {
        await page.mouse("mouseMoved", fromX, fromY);
        await page.mouse("mousePressed", fromX, fromY);
        for (let i = 1; i <= steps; i += 1) {
          await page.mouse("mouseMoved", fromX + ((toX - fromX) * i) / steps, fromY + ((toY - fromY) * i) / steps, 1);
          await sleep(16);
        }
        await page.mouse("mouseReleased", toX, toY);
      },
      async screenshot(file) {
        const { data } = await cdp("Page.captureScreenshot", { format: "png" });
        const { writeFile } = await import("node:fs/promises");
        await writeFile(file, Buffer.from(data, "base64"));
      },
      /** a further tab of the same browser profile, with a driver of its own (its `close` closes that tab alone) */
      newPage: () => openPage(false),
      close: async () => {
        if (!first) {
          await send("Target.closeTarget", { targetId }).catch(() => {});
          return;
        }
        try {
          socket.close();
        } catch {
          // already gone
        }
        await kill();
      },
    };
    page.on((message) => {
      if (message.sessionId !== sessionId) return;
      const p = message.params;
      if (message.method === "Runtime.bindingCalled" && p.name === "__kerfRequest") appendFileSync(process.env.KERF_TEST_REQUESTS, `${p.payload}\n`);
      else if (message.method === "Runtime.consoleAPICalled") {
        const text = p.args.map((arg) => arg.value ?? arg.description ?? "").join(" ");
        page.console.push({ type: p.type, text });
        if (p.type === "error") page.errors.push(`console.error: ${text}`);
      } else if (message.method === "Runtime.exceptionThrown") {
        page.errors.push(`uncaught: ${p.exceptionDetails.exception?.description ?? p.exceptionDetails.text}`);
      } else if (message.method === "Log.entryAdded" && p.entry.level === "error") {
        page.errors.push(`${p.entry.source}: ${p.entry.text}${p.entry.url ? ` (${p.entry.url})` : ""}`);
      } else if (message.method === "Network.requestWillBeSent") {
        page.requests.push({ id: p.requestId, url: p.request.url, method: p.request.method, type: p.type });
      } else if (message.method === "Network.responseReceived") {
        const request = page.requests.find((r) => r.id === p.requestId);
        if (request) request.status = p.response.status;
      } else if (message.method === "Network.loadingFailed") {
        const request = page.requests.find((r) => r.id === p.requestId);
        if (request) request.failed = p.errorText;
      } else if (message.method === "Network.webSocketCreated") {
        page.requests.push({ id: p.requestId, url: p.url, method: "WS", type: "WebSocket" });
      }
    });
    await cdp("Page.enable");
    await cdp("Inspector.enable");
    await cdp("Runtime.enable");
    await cdp("Log.enable");
    await cdp("Network.enable");
    // KERF_TEST_CLOCK=<instant> (2026-12-09T07:40:00Z): every page the driver opens has its clock held there (clock-pin.mjs), to run any test at
    // an hour and a day of its own and find the ones that depend on the wall clock. Not set: the real clock, as before.
    if (process.env.KERF_TEST_CLOCK) await cdp("Page.addScriptToEvaluateOnNewDocument", { source: pinClockSource(process.env.KERF_TEST_CLOCK) });
    // KERF_TEST_REQUESTS=<file>: every request the simulated core gets from any page of any test is written there, one line each, and
    // `node tests/request-corpus.mjs <file>` compares their names with the structs of the real core, which refuses a name it does not know.
    if (process.env.KERF_TEST_REQUESTS) {
      await cdp("Runtime.addBinding", { name: "__kerfRequest" });
      await cdp("Page.addScriptToEvaluateOnNewDocument", { source: requestsSource });
    }
    await page.viewport(width, height);
    return page;
    };
    return await openPage(true);
  } catch (error) {
    await kill();
    throw error;
  }
}
