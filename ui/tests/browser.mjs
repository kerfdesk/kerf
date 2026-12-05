// A small driver for the system's Chrome or Edge over the DevTools protocol, and a static file
// server, for the tests that need a real layout engine (visual.test.mjs). No dependencies: Node's
// own WebSocket (22+), http and child_process. Not a test file itself.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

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

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".webp": "image/webp", ".png": "image/png", ".json": "application/json", ".txt": "text/plain; charset=utf-8" };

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
 * Starts the browser headless with its own throw-away profile and opens one page. Resolves with a
 * page driver; `close()` ends the browser and removes the profile. `labs`: see `withLabs` (default on).
 */
export async function launch(executable, { width = 1280, height = 720, labs = true } = {}) {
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
    await new Promise((resolve) => (child.exitCode !== null ? resolve() : child.once("exit", resolve)));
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
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id && waiting.has(message.id)) {
        const { resolve, reject } = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message}${message.error.data ? `: ${message.error.data}` : ""}`));
        else resolve(message.result);
      } else if (message.method) {
        for (const listener of listeners) listener(message);
      }
    };
    const send = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        waiting.set(id, { resolve, reject });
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
      async goto(url, { labs: withLabsOn = page.labs } = {}) {
        const target = withLabsOn ? withLabs(url) : url;
        const loaded = new Promise((resolve) => {
          const listener = (message) => {
            if (message.method === "Page.loadEventFired" && message.sessionId === sessionId) {
              listeners.delete(listener);
              resolve();
            }
          };
          listeners.add(listener);
        });
        const { errorText } = await cdp("Page.navigate", { url: target });
        if (errorText) throw new Error(`${target}: ${errorText}`);
        await loaded;
      },
      /** evaluates an expression (or calls a function with JSON arguments) in the page and returns its JSON value */
      async evaluate(code, ...args) {
        const expression = typeof code === "function" ? `(${code})(...${JSON.stringify(args)})` : code;
        const { result, exceptionDetails } = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (exceptionDetails) throw new Error(`in the page: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
        return result.value;
      },
      /** waits until the function returns something truthy in the page, and returns it */
      async waitFor(code, { timeout = 15_000, args = [], what = "" } = {}) {
        const started = Date.now();
        for (;;) {
          const value = await page.evaluate(code, ...args);
          if (value) return value;
          if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what || String(code).slice(0, 120)}`);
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
      if (message.method === "Runtime.consoleAPICalled") {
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
    await cdp("Runtime.enable");
    await cdp("Log.enable");
    await cdp("Network.enable");
    await page.viewport(width, height);
    return page;
    };
    return await openPage(true);
  } catch (error) {
    await kill();
    throw error;
  }
}
