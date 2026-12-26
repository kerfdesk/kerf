// The product page's six main functions (src/features.ts, src/components/Features.tsx) and the plain words of the page around them.
//
// What it checks: the six cards and their folds (by click and by keyboard), the layout at 1920x1080, 1440x900 and 390x844 (no horizontal
// scroll, code blocks inside the screen or scrolling in their own box, the frame of the desk on the first screen, text of 14 px and up on a phone), the
// links into /docs, the Copy buttons, the words of the page (BSL 1.1, no GPL, no "open source", none of the banned words, no long dash), every
// flag against the Rust sources, the MCP block as JSON, every label against the interface's own sources, and a clean network log.
//
// Run it after `npm run build` (the built dist/ is served with its own _headers, the Content-Security-Policy included). KERF_SITE_DIST names
// another folder with a build of the site (a build into a folder of its own, `vite build --outDir`). Without a build or without Chrome,
// Chromium or Edge (CHROME_PATH names another one) it is skipped, with the reason.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
import { FEES, VERSION } from "../src/config.ts";
import { FEATURES, MCP_CLIENT_BLOCK } from "../src/features.ts";
import { ROOM_AMBER, ROOM_ASK } from "../../ui/src/tilt.ts";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(SITE, "..");
const DIST = process.env.KERF_SITE_DIST ? path.resolve(process.env.KERF_SITE_DIST) : path.join(SITE, "dist");
const browser = findBrowser();
const built = existsSync(path.join(DIST, "index.html")) && existsSync(path.join(DIST, "_headers"));
const skip = !built ? "no dist/ yet: run `npm run build` first" : browser ? false : "no Chrome, Chromium or Edge on this machine (set CHROME_PATH to run the browser tests)";

const read = (file) => readFileSync(path.join(SITE, file), "utf8");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------
// the host: dist/ with the headers of dist/_headers, as Cloudflare Pages sends them

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".webp": "image/webp", ".png": "image/png", ".json": "application/json; charset=utf-8", ".txt": "text/plain; charset=utf-8" };

/** The headers of the `/*` block of `_headers`. */
function everywhereHeaders(text) {
  const block = text.split(/\r?\n(?=\/)/).find((b) => b.startsWith("/*"));
  assert.ok(block, "dist/_headers has a /* block");
  const out = {};
  for (const line of block.split(/\r?\n/).slice(1)) {
    if (line.trim().startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon > 0) out[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return out;
}

let host;
let page;

async function serveDist() {
  const headers = everywhereHeaders(readFileSync(path.join(DIST, "_headers"), "utf8"));
  const answered = [];
  const server = http.createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, "http://x").pathname);
    const relative = pathname === "/" ? "/index.html" : pathname;
    const file = path.resolve(DIST, `.${relative}`);
    const send = (status, body, type) => {
      answered.push({ path: pathname, status });
      response.writeHead(status, { ...headers, "content-type": type });
      response.end(body);
    };
    if (!file.startsWith(DIST) || !existsSync(file) || !path.extname(file)) return send(404, "not found", "text/plain; charset=utf-8");
    send(200, readFileSync(file), TYPES[path.extname(file)] ?? "application/octet-stream");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    answered,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

before(async () => {
  if (skip) return;
  host = await serveDist();
  page = await launch(browser, { width: 1920, height: 1080 });
  // a Content-Security-Policy violation is an event of the page, and what a Copy button asks of the clipboard is recorded: the Clipboard API
  // is asked first (the site's Permissions-Policy refuses it), then the browser's copy command on the selection
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__violations = [];
      document.addEventListener("securitypolicyviolation", (event) => window.__violations.push({ directive: event.violatedDirective, blocked: event.blockedURI }), true);
      window.__copied = [];
      const exec = document.execCommand.bind(document);
      document.execCommand = (command, ...rest) => {
        if (command === "copy") window.__copied.push({ via: "execCommand", text: String(window.getSelection()) });
        return exec(command, ...rest);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        const write = navigator.clipboard.writeText.bind(navigator.clipboard);
        navigator.clipboard.writeText = (text) => {
          window.__copied.push({ via: "clipboard", text: String(text) });
          return write(text);
        };
      }`,
  });
});

after(async () => {
  await page?.close();
  await host?.close();
});

/** Opens /features (until 1.3.0 all of it was the first page) at a size, as a phone when asked, and lets it settle. */
async function visit(width, height, mobile = false) {
  await page.viewport(width, height, { mobile });
  page.requests.length = 0;
  page.errors.length = 0;
  await page.goto(`${host.origin}/features.html`);
  await page.waitFor(() => document.readyState === "complete" && document.querySelectorAll("[data-feature]").length === 6, { what: "the six cards" });
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "auto";
  });
  await sleep(300);
}

const folds = (open) => page.evaluate((state) => document.querySelectorAll("details").forEach((d) => (d.open = state)), open);

// ---------------------------------------------------------------------------------------------
// the cards

const ORDER = ["bots", "smart-maker", "anti-snipe-shield", "post-trade-tca", "mcp", "safety"];

test("the data: six functions in the order of the brief, each with a problem, facts and steps", () => {
  assert.deepEqual(
    FEATURES.map((f) => f.id),
    ORDER,
  );
  for (const f of FEATURES) {
    assert.ok(f.problem.length > 40 && f.problem.length < 420, `${f.id}: the problem is one or two sentences`);
    assert.ok(f.does.length >= 2 && f.does.length <= 4, `${f.id}: two to four facts`);
    assert.ok(f.enable.steps.length >= 4 && f.enable.steps.length <= 6, `${f.id}: four to six steps`);
    assert.equal(f.enable.label, f.id === "bots" || f.id === "mcp" ? "How to connect" : "How to enable", `${f.id}: the label of the fold`);
    assert.match(f.docs.href, f.id === "bots" ? /^\/bots$/ : /^\/docs#[a-z0-9-]+$/, `${f.id}: the docs link`);
  }
  // the names the product uses, in the titles
  const title = (id) => FEATURES.find((f) => f.id === id).title;
  for (const name of ["Smart Maker", "Chase Exit", "Chase + IOC"]) assert.ok(title("smart-maker").includes(name), name);
  assert.ok(title("anti-snipe-shield").includes("Anti-Snipe Shield"));
  assert.ok(title("post-trade-tca").includes("Post-Trade TCA") && title("post-trade-tca").includes("L2 Replay"));
  assert.ok(title("bots").includes("bots"));
  // the first screen promises bots: the first card is about them, from paper to live, with the one button
  const bots = JSON.stringify(FEATURES[0]);
  for (const word of ["changes the address", "`Paper`", "`Replay`", "`Chaos`", "`Live`", "or not to set", "`Stop all`"]) assert.ok(bots.includes(word), `the bots card says ${word}`);
  assert.ok(title("mcp").includes("MCP"));
  for (const name of ["Safety", "Hyperliquid"]) assert.ok(title("safety").includes(name), name);
  // the numbers of the fee line are the page's own (config.ts), not typed twice
  const maker = FEATURES.find((f) => f.id === "smart-maker");
  const first = maker.problem;
  const standard = FEES.markets.standard;
  for (const number of [standard.takerBps, standard.makerBps]) assert.ok(first.includes(`${number.toFixed(1)} bps`) || first.includes(`${number.toFixed(1)} against`) || first.includes(`${number.toFixed(1)}.`), `the fee line says ${number}`);
  assert.match(first, /KERF adds no fee to a Smart Maker you start/);
  assert.ok(JSON.stringify(maker.enable.steps).includes(FEES.builderCapPct), "the cap of the builder fee");
});

test("/features: six cards in order, each with The problem, What it does and a fold that opens and closes by click and by keyboard", { skip, timeout: 120_000 }, async () => {
  await visit(1920, 1080);
  const cards = await page.evaluate(() =>
    [...document.querySelectorAll("[data-feature]")].map((card) => ({
      id: card.dataset.feature,
      title: card.querySelector("h3").textContent.replace(/\s+/g, " ").trim(),
      parts: [...card.querySelectorAll("h4")].map((h) => h.textContent.trim()),
      // the caret in front of the label is drawn text (aria-hidden), so it is not part of what the fold says
      fold: [...card.querySelector("details[data-feature-enable] > summary").childNodes].filter((n) => !(n.nodeType === 1 && n.getAttribute("aria-hidden") === "true")).map((n) => n.textContent).join(" ").replace(/\s+/g, " ").trim(),
      open: card.querySelector("details[data-feature-enable]").open,
    })),
  );
  assert.deepEqual(
    cards.map((c) => c.id),
    ORDER,
  );
  cards.forEach((card, i) => {
    assert.ok(card.title.includes(FEATURES[i].title), `${card.id}: its title`);
    assert.deepEqual(card.parts, ["The problem", "What it does"], `${card.id}: the two parts`);
    assert.ok(card.fold.startsWith(FEATURES[i].enable.label), `${card.id}: the fold says ${FEATURES[i].enable.label}: ${card.fold}`);
    assert.ok(card.fold.includes(`${FEATURES[i].enable.steps.length} steps`), `${card.id}: it counts its steps`);
    assert.equal(card.open, false, `${card.id}: closed at first`);
  });
  // a closed fold's steps are not visible; an open one's are
  const visible = (id) =>
    page.evaluate((card) => {
      const steps = document.querySelector(`[data-feature="${card}"] [data-feature-steps]`);
      const box = steps.getBoundingClientRect();
      return box.height > 0 && box.width > 0 && steps.getClientRects().length > 0 && (typeof steps.checkVisibility !== "function" || steps.checkVisibility());
    }, id);
  const clickSummary = (id) => page.click((card) => document.querySelector(`[data-feature="${card}"] [data-feature-enable] > summary`), id);
  const isOpen = (id) => page.evaluate((card) => document.querySelector(`[data-feature="${card}"] details[data-feature-enable]`).open, id);
  for (const id of ORDER) assert.equal(await visible(id), false, `${id}: a closed fold shows no step`);
  for (const id of ORDER) {
    // by click
    await clickSummary(id);
    await sleep(120);
    assert.equal(await isOpen(id), true, `${id}: a click opens the fold`);
    assert.equal(await visible(id), true, `${id}: and its steps show`);
    await clickSummary(id);
    await sleep(120);
    assert.equal(await isOpen(id), false, `${id}: a second click closes it`);
    assert.equal(await visible(id), false, `${id}: and the steps are gone`);
  }
  // by keyboard: the summary takes the focus, Enter opens and closes it, Space does the same
  const press = async (key, code, windowsVirtualKeyCode, text) => {
    await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode, text });
    await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
    await sleep(150);
  };
  for (const id of ["bots", "smart-maker"]) {
    assert.ok(await page.evaluate((card) => (document.querySelector(`[data-feature="${card}"] [data-feature-enable] > summary`).focus(), document.activeElement.tagName === "SUMMARY"), id), `${id}: the summary can take the focus`);
    await press("Enter", "Enter", 13, "\r");
    assert.equal(await isOpen(id), true, `${id}: Enter opens the fold`);
    await press("Enter", "Enter", 13, "\r");
    assert.equal(await isOpen(id), false, `${id}: Enter closes it`);
    await press(" ", "Space", 32, " ");
    assert.equal(await isOpen(id), true, `${id}: Space opens it`);
    await press(" ", "Space", 32, " ");
    assert.equal(await isOpen(id), false, `${id}: Space closes it`);
  }
});

// ---------------------------------------------------------------------------------------------
// the look at three sizes

for (const [width, height, mobile] of [
  [1920, 1080, false],
  [1440, 900, false],
  [390, 844, true],
]) {
  test(`/features at ${width}x${height}: no horizontal scroll, code blocks inside the screen or scrolling in their own box`, { skip, timeout: 120_000 }, async () => {
    await visit(width, height, mobile);
    const measure = () =>
      page.evaluate(() => {
        const wide = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const blocks = [...document.querySelectorAll("[data-codebox]")].map((box) => {
          const pre = box.querySelector("pre");
          const edge = box.getBoundingClientRect();
          return {
            label: pre.getAttribute("aria-label"),
            inside: edge.left >= -0.5 && edge.right <= window.innerWidth + 0.5,
            scrolls: pre.scrollWidth > pre.clientWidth ? /auto|scroll/.test(getComputedStyle(pre).overflowX) : true,
          };
        });
        return { wide, blocks };
      });
    const closed = await measure();
    assert.ok(closed.wide <= 0, `the page scrolls sideways by ${closed.wide}px with every fold closed`);
    await folds(true);
    await sleep(250);
    const open = await measure();
    assert.ok(open.wide <= 0, `the page scrolls sideways by ${open.wide}px with every fold open`);
    assert.ok(open.blocks.length >= 7, `the code blocks of the six cards are there: ${open.blocks.length}`);
    for (const block of open.blocks) {
      assert.ok(block.inside, `${block.label}: inside the screen`);
      assert.ok(block.scrolls, `${block.label}: scrolls in its own box when it is wider than itself`);
    }
    // the three-by-two grid on a desktop, one column on a phone
    const columns = await page.evaluate(() => new Set([...document.querySelectorAll("[data-feature]")].map((card) => Math.round(card.getBoundingClientRect().left))).size);
    assert.equal(columns, width >= 1280 ? 3 : width >= 768 ? 2 : 1, "the columns of the grid");
  });
}

test("/features at 768x1024: two columns, no horizontal scroll", { skip, timeout: 120_000 }, async () => {
  await visit(768, 1024);
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)) <= 0, "no horizontal scroll");
  await folds(true);
  await sleep(200);
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)) <= 0, "no horizontal scroll with the folds open");
  assert.equal(await page.evaluate(() => new Set([...document.querySelectorAll("[data-feature]")].map((card) => Math.round(card.getBoundingClientRect().left))).size), 2);
});

test("/features on a phone: the text of the first screen, the six cards and the list is 14 px and up", { skip, timeout: 120_000 }, async () => {
  await visit(390, 844, true);
  await folds(true);
  await sleep(200);
  // section labels and chips are small caps by design; everything that is read as a sentence, a step, a button or a code block is not
  const small = await page.evaluate(() => {
    const out = [];
    for (const scope of ["#top", "#who-for", "#is-not", "#features", "[data-cap-group]", "#quick-start", "footer"]) {
      for (const root of document.querySelectorAll(scope)) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!node.textContent.trim()) continue;
          const el = node.parentElement;
          if (el.closest(".eyebrow, .chip, .label, .th, .td, summary[aria-hidden]")) continue;
          if (el.closest("[aria-hidden='true']")) continue;
          const size = parseFloat(getComputedStyle(el).fontSize);
          if (size < 14) out.push(`${size}px: ${node.textContent.trim().slice(0, 50)}`);
        }
      }
    }
    return out;
  });
  assert.deepEqual(small.slice(0, 12), [], `${small.length} text runs under 14 px`);
});

// ---------------------------------------------------------------------------------------------
// the links, the Copy buttons, the words

test("every `Details in the docs` link points into /docs, at the anchors of the brief, and the bots card to /bots", { skip, timeout: 120_000 }, async () => {
  await visit(1920, 1080);
  const links = await page.evaluate(() =>
    [...document.querySelectorAll("[data-feature]")].map((card) => ({
      id: card.dataset.feature,
      links: [...card.querySelectorAll("[data-feature-docs] a")].map((a) => ({ text: a.textContent.replace(/\s+/g, " ").trim(), href: a.getAttribute("href") })),
    })),
  );
  const allowed = new Set(["smart-maker", "chase-exit", "chase-ioc", "anti-snipe-shield", "post-trade-tca", "l2-replay", "flatten-all", "live-rr-box", "be"].map((id) => `/docs#feature-${id}`).concat(["/bots", "/docs#mcp"]));
  const primary = { "smart-maker": "/docs#feature-smart-maker", "anti-snipe-shield": "/docs#feature-anti-snipe-shield", "post-trade-tca": "/docs#feature-post-trade-tca", bots: "/bots", mcp: "/docs#mcp", safety: "/docs#feature-flatten-all" };
  for (const card of links) {
    assert.match(card.links[0].text, card.id === "bots" ? /^The page for bot builders/ : /^Details in the docs/, `${card.id}: the first link`);
    assert.equal(card.links[0].href, primary[card.id], `${card.id}: where it goes`);
    for (const link of card.links) assert.ok(allowed.has(link.href), `${card.id}: ${link.href} is one of the anchors of the brief`);
  }
});

test("a Copy button puts the exact text of its block on the clipboard, and says so", { skip, timeout: 180_000 }, async () => {
  await visit(1920, 1080);
  await folds(true);
  await sleep(200);
  const boxes = await page.evaluate(() => [...document.querySelectorAll("[data-feature] [data-codebox]")].map((box) => box.querySelector("pre code").textContent));
  assert.equal(
    boxes.length,
    FEATURES.reduce((n, f) => n + f.enable.steps.filter((s) => s.code).length, 0),
    "every block of the data is on the page",
  );
  for (let i = 0; i < boxes.length; i += 1) {
    await page.evaluate(() => (window.__copied = []));
    await page.click((n) => document.querySelectorAll("[data-feature] [data-codebox] [data-copy]")[n], i);
    await page.waitFor((n) => document.querySelectorAll("[data-feature] [data-codebox] [data-copy]")[n].textContent !== "Copy", { args: [i], what: `the answer of the Copy button ${i}` });
    const label = await page.evaluate((n) => document.querySelectorAll("[data-feature] [data-codebox] [data-copy]")[n].textContent, i);
    assert.equal(label, "Copied", `block ${i}: the button says Copied`);
    const copied = await page.evaluate(() => window.__copied);
    assert.ok(copied.length > 0, `block ${i}: something was copied`);
    for (const entry of copied) assert.equal(entry.text, boxes[i], `block ${i}: ${entry.via} copied the block's exact text`);
    assert.equal(await page.evaluate(() => String(window.getSelection())), "", `block ${i}: the selection is let go`);
  }
  // the button says Copy again a moment later
  await page.waitFor(() => document.querySelector("[data-feature] [data-codebox] [data-copy]").textContent === "Copy", { timeout: 6000, what: "the first button to say Copy again" });
  // the commands of the data are the ones on the page, character for character
  const wanted = FEATURES.flatMap((f) => f.enable.steps.flatMap((s) => (s.code ? [s.code.text] : [])));
  assert.deepEqual(boxes, wanted);
});

/** The words of the page as a reader's browser holds them: closed folds included, `<script>` not. */
const pageText = () => page.evaluate(() => document.getElementById("root").textContent.replace(/\s+/g, " "));

test("the words of the page: BSL 1.1, the version, no GPL, no open source, none of the banned words, no long dash", { skip, timeout: 120_000 }, async () => {
  await visit(1920, 1080);
  const text = await pageText();
  assert.ok(text.includes("BSL 1.1"), "it says BSL 1.1");
  assert.ok(text.includes("source-available"), "and source-available");
  assert.ok(text.includes(VERSION), `it prints ${VERSION}`);
  assert.ok(!/GPL/i.test(text), "no GPL");
  assert.ok(!/open[- ]source/i.test(text.replaceAll("under BSL 1.1, not open source.", "")), "open source is named once, to say that KERF is not");
  assert.ok(!/—/.test(text), "no long dash");
  assert.ok(!/ – /.test(text), "no spaced en dash");
  const banned = [/\bdelve/i, /seamless/i, /\bempower/i, /supercharge/i, /\belevate/i, /cutting-edge/i, /next-generation/i, /institutional-grade/i, /game-changer/i, /revolutioni[sz]e/i, /\brobust/i, /comprehensive/i, /effortless/i, /not just .{1,60}it'?s/i, /whether you'?re/i, /\bleverag(e|es|ing) (the|our|your|this)\b/i, /\bunlock(s|ing)? (the|your|new|more|full|hidden|real|true)\b/i];
  for (const pattern of banned) assert.ok(!pattern.test(text), `a banned phrase: ${pattern}`);
  // the headings of the sections say what the section holds
  const headings = await page.evaluate(() => [...document.querySelectorAll("main h2")].map((h) => h.textContent.trim()));
  assert.deepEqual(headings, ["KERF adds $0 to almost everything", "Who it is for", "Six main functions", "The desk, as it runs", "What the desk does", "Savings calculator", "Security model", "Fees, and the local API", "What KERF is not", "KERF for Hyperliquid in short", "Quick start"]);
  assert.ok(!/Core Execution Alpha|Zero-Trust|Strict 2-Host|Transparent Economics|60-Second|100% Open/i.test(text), "no heading of the old page is left");
  // the list at the top leads to every part of the page
  const parts = await page.evaluate(() => [...document.querySelectorAll('[aria-label="On this page"] a')].map((a) => Boolean(document.querySelector(a.getAttribute("href")))));
  assert.deepEqual(parts, Array(11).fill(true));
  // the title and the description, in the page's own head
  const head = await page.evaluate(() => ({ title: document.title, description: document.querySelector('meta[name="description"]').content, og: document.querySelector('meta[property="og:description"]').content }));
  for (const words of [head.title, head.description, head.og]) {
    assert.ok(!/GPL|open[- ]source/i.test(words), `the head says no GPL and no open source: ${words}`);
  }
});

test("the Docker commands are the one that exists: a build, never a run or a compose file", { skip, timeout: 120_000 }, async () => {
  await visit(1920, 1080);
  const text = await pageText();
  const docker = [...text.matchAll(/\bdocker\s+([a-z-]+)/g)].map((m) => m[1]);
  assert.ok(docker.length > 0 && docker.every((word) => word === "build"), `docker words on the page: ${docker.join(", ")}`);
  assert.ok(!/docker-compose|compose\.ya?ml|ENTRYPOINT|EXPOSE/.test(text));
  const dockerfile = readFileSync(path.join(REPO, "Dockerfile.headless"), "utf8");
  assert.ok(!/^\s*(ENTRYPOINT|CMD|EXPOSE)\b/m.test(dockerfile), "Dockerfile.headless is a build recipe: no ENTRYPOINT, CMD or EXPOSE");
  assert.ok(text.includes("docker build -f Dockerfile.headless -o out ."), "the build command is the documented one");
});

test("the network log: no console error, no policy violation, no 404, no request to another host, with every fold open and every Copy pressed", { skip, timeout: 180_000 }, async () => {
  await visit(1440, 900);
  await folds(true);
  const count = await page.evaluate(() => document.querySelectorAll("[data-feature] [data-copy]").length);
  for (let i = 0; i < count; i += 1) await page.click((n) => document.querySelectorAll("[data-feature] [data-copy]")[n], i);
  await sleep(300);
  assert.deepEqual(page.errors, [], "console errors");
  assert.deepEqual(await page.evaluate(() => window.__violations), [], "Content-Security-Policy violations");
  const foreign = page.requests.filter((r) => !(r.url.startsWith(`${host.origin}/`) || r.url.startsWith("data:") || r.url.startsWith("blob:") || r.url.startsWith("about:")));
  assert.deepEqual(foreign.map((r) => r.url), [], "requests to another host");
  assert.deepEqual(page.requests.filter((r) => r.failed || (r.status ?? 200) >= 400).map((r) => `${r.url} ${r.failed ?? r.status}`), [], "failed or refused requests");
  assert.deepEqual(page.requests.filter((r) => r.method === "WS"), [], "no WebSocket");
});

// ---------------------------------------------------------------------------------------------
// the facts: every flag, command, JSON block and label is checked against the sources of the release

/** The long flags a clap-derived command line has: a field under `#[arg(long...)]`, written with dashes. */
function flagsOf(source) {
  const flags = new Set();
  for (const match of source.matchAll(/#\[arg\(([^\n]*)\)\]\s*\n\s*(?:pub\s+)?(\w+)\s*:/g)) {
    if (/\blong\b/.test(match[1])) flags.add(`--${match[2].replace(/_/g, "-")}`);
  }
  return flags;
}

const dataText = () => FEATURES.map((f) => [f.title, f.problem, ...f.does, ...f.enable.steps.flatMap((s) => [s.text, s.code?.text ?? ""])].join("\n")).join("\n");

test("every flag printed in a card is a flag of crates/kerf/src/app.rs or l2cli.rs, and every command is a command", () => {
  const app = readFileSync(path.join(REPO, "crates/kerf/src/app.rs"), "utf8");
  const l2 = readFileSync(path.join(REPO, "crates/kerf/src/l2cli.rs"), "utf8");
  const known = new Set([...flagsOf(app), ...flagsOf(l2)]);
  assert.ok(known.has("--headless") && known.has("--latency-ms") && known.has("--coin"), "the extraction found the flags of the files");
  // the cards, and the rows of "What the desk does" under them
  const all = `${dataText()}\n${read("src/components/Capabilities.tsx")}`;
  const printed = new Set([...all.matchAll(/(?<![\w-])--[a-z][a-z0-9-]*/g)].map((m) => m[0]));
  for (const flag of ["--headless", "--paper", "--api", "--mcp", "--config", "--mcp-server", "--mcp-allow-backtest", "--allow-reference-feeds", "--coin", "--minutes", "--latency-ms", "--size-usd"]) assert.ok(printed.has(flag), `the cards print ${flag}`);
  for (const flag of printed) assert.ok(known.has(flag), `${flag} is a flag of app.rs or l2cli.rs`);
  // `kerf <command>` is a variant of the Command enum
  const commands = new Set([...all.matchAll(/\bkerf\s+([a-z]+)\b/g)].map((m) => m[1]));
  for (const command of ["run", "attach", "record", "replay"]) assert.ok(commands.has(command), `the cards print kerf ${command}`);
  for (const command of commands) assert.match(app, new RegExp(`\\n    ${command[0].toUpperCase()}${command.slice(1)}\\b\\s*[({,]`), `kerf ${command} is a command`);
  // the ports and the addresses: the desk's own default, loopback only
  assert.match(app, /127\.0\.0\.1:8787/, "the default address is 127.0.0.1:8787");
  assert.match(app, /would open the desk to the network, and KERF serves this machine only/, "a non-loopback bind is refused");
});

test("the MCP block parses as JSON, and is the block Setup's Copy button writes", () => {
  const parsed = JSON.parse(MCP_CLIENT_BLOCK);
  assert.equal(parsed.mcpServers.kerf.args[0], "--mcp");
  assert.equal(parsed.mcpServers.kerf.args[1], "--config");
  assert.equal(typeof parsed.mcpServers.kerf.command, "string");
  assert.deepEqual(Object.keys(parsed.mcpServers), ["kerf"]);
  assert.equal(MCP_CLIENT_BLOCK, JSON.stringify(parsed, null, 2), "pretty-printed the way Setup's configText prints it");
  const mcp = readFileSync(path.join(REPO, "crates/kerf/src/mcp.rs"), "utf8");
  assert.match(mcp, /"client_config": \{ "mcpServers": \{ "kerf": \{ "command": command, "args": args \} \} \}/, "the core writes this shape");
  assert.match(mcp, /let mut args = vec!\["--mcp"\.to_string\(\), "--config"\.to_string\(\), config_path\];/, "with these arguments");
  assert.match(mcp, /if !written\.unwrap_or\(true\) \{\s+args\.extend\(\["--bind"/, "and an address only for a desk that is not where its config says");
  const stdio = readFileSync(path.join(REPO, "ui/src/mcp.ts"), "utf8");
  assert.match(stdio, /JSON\.stringify\(view\.client_config, null, 2\)/, "and the page copies it as it is");
  const card = FEATURES.find((f) => f.id === "mcp");
  assert.ok(card.enable.steps.some((s) => s.code?.text === MCP_CLIENT_BLOCK && s.code.lang === "json"), "the card prints it");
});

test("every label in `backquotes` in a card is a label, a command or a name that the release has", () => {
  const files = [];
  const walk = (folder, keep) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "target") continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full, keep);
      else if (keep(entry.name)) files.push(full);
    }
  };
  walk(path.join(REPO, "ui/src"), (name) => /\.(ts|tsx)$/.test(name));
  walk(path.join(REPO, "crates"), (name) => name.endsWith(".rs"));
  // the README is a short page now: the words of the desk's features are in the documents of docs/ (all of them are read)
  for (const extra of ["README.md", "Dockerfile.headless", ".github/workflows/release.yml", ...readdirSync(path.join(REPO, "docs")).filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`)]) files.push(path.join(REPO, extra));
  // the page's own words in the sources differ in small ways: &amp; for &, case set by CSS, spaces
  const norm = (text) => text.replace(/&amp;/g, "&").replace(/ /g, " ").replace(/\s+/g, " ").toLowerCase();
  const corpus = norm(files.map((file) => readFileSync(file, "utf8")).join("\n"));
  const labels = new Set();
  for (const text of dataText().split("\n")) for (const match of text.matchAll(/`([^`]+)`/g)) labels.add(match[1]);
  assert.ok(labels.size > 80, `the cards name ${labels.size} things`);
  const missing = [];
  for (const label of labels) {
    if (/^\d+%$/.test(label)) continue; // the share buttons are drawn from a list of fractions
    if (!corpus.includes(norm(label))) missing.push(label);
  }
  assert.deepEqual(missing, [], "labels that no source of the release has");
});

test("the hosts the page lists for the read-only feeds are the hosts of crates/hl-core/src/endpoints.rs", () => {
  const endpoints = readFileSync(path.join(REPO, "crates/hl-core/src/endpoints.rs"), "utf8");
  const list = endpoints.match(/pub const REFERENCE_HOSTS: \[&str; \d+\] = \[([^\]]*)\]/)?.[1] ?? "";
  const hosts = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.equal(hosts.length, 6);
  const security = read("src/components/Security.tsx");
  for (const host of hosts) assert.ok(security.includes(`<C>${host}</C>`), `the Security section lists ${host}`);
  for (const host of ["api.hyperliquid.xyz", "api.hyperliquid-testnet.xyz"]) assert.ok(endpoints.includes(`"${host}"`) && security.includes(`<C>${host}</C>`), host);
});

test("the Tilt Guard card: the room that is left is a row of Desk Health & Guardrails, and a chip only when it needs the eye", () => {
  const cards = read("src/components/Capabilities.tsx").replace(/\{" "\}/g, " ").replace(/\s+/g, " ");
  assert.ok(!cards.includes("Before a lock the top bar shows the room that is left"), "the old sentence is gone");
  assert.ok(cards.includes("is always a row of the Desk Health &amp; Guardrails popover"), "the row of the popover");
  assert.ok(cards.includes(`It comes into the top bar as a chip only when it needs the eye, amber from <N>${Math.round(ROOM_AMBER * 100)}%</N> and red from <N>${Math.round(ROOM_ASK * 100)}%</N>.`), "the chip, with the desk's own numbers");
  const popover = readFileSync(path.join(REPO, "ui/src/components/header/DeskHealth.tsx"), "utf8");
  assert.ok(popover.includes('aria-label="Desk Health & Guardrails"') && popover.includes('name="Tilt Guard"'), "the popover has the Tilt Guard row");
  const health = readFileSync(path.join(REPO, "ui/src/components/header/health.ts"), "utf8");
  assert.ok(health.includes('tiltRoom.tone !== "calm"'), "the chip comes into the bar only from amber");
});

test("the list of the rest: grouped rows that open by keyboard, 16 cards in four groups", { skip, timeout: 120_000 }, async () => {
  await visit(1440, 900);
  const groups = await page.evaluate(() => [...document.querySelectorAll("[data-cap-group]")].map((g) => ({ id: g.dataset.capGroup, rows: g.querySelectorAll("[data-cap-row]").length, title: g.querySelector("h3").firstChild.textContent.trim() })));
  assert.deepEqual(
    groups.map((g) => g.id),
    ["orders", "chart", "workspace", "automation"],
  );
  assert.equal(groups.reduce((n, g) => n + g.rows, 0), 16);
  assert.ok(groups.every((g) => g.rows >= 2), "no group of one");
  // a row opens by Enter and shows what the card said
  assert.ok(await page.evaluate(() => (document.querySelector("[data-cap-row] > summary").focus(), document.activeElement.tagName === "SUMMARY")));
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await sleep(200);
  assert.equal(await page.evaluate(() => document.querySelector("[data-cap-row]").open), true);
  assert.ok((await page.evaluate(() => document.querySelector("[data-cap-row] ul").getBoundingClientRect().height)) > 0, "the facts show");
});

test("on paper: every heading of the page is printed, and what only a screen can press is not", { skip, timeout: 60_000 }, async () => {
  await visit(1440, 900);
  const heads = () => page.evaluate(() => [...document.querySelectorAll("main h1, main h2, main h3")].filter((el) => el.getClientRects().length > 0).map((el) => el.textContent.trim()));
  const screen = await heads();
  await page.cdp("Emulation.setEmulatedMedia", { media: "print" });
  try {
    const paper = await heads();
    assert.ok(screen.length > 12, `${screen.length} headings`);
    assert.deepEqual(screen.filter((name) => !paper.includes(name)), [], "a heading is lost on paper");
    assert.equal(await page.evaluate(() => [...document.querySelectorAll("body > div > header, nav, footer, button")].filter((el) => el.getClientRects().length > 0).length), 0);
  } finally {
    await page.cdp("Emulation.setEmulatedMedia", { media: "" });
  }
});
