// The built site for a reader that runs no scripts (a search engine, an AI assistant): the text of each page is in its HTML, robots.txt,
// sitemap.xml and llms.txt are files of their own, and an address that is no page answers 404. Then, in a browser, that React takes the built HTML
// over without a word in the console. Run after `npm run build`.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
import { DIST, SITE, serveDist } from "./dist-host.mjs";
import { GITHUB_REPO_URL, RELEASES_URL, VERSION } from "../src/config.ts";
import { FAQ } from "../src/faq.ts";
import { DEMO_TEXT, PAGES, PREVIEW, SITE_URL } from "../src/pages.ts";
import { AUDIENCE, HERO, IS_NOT, NOT_FOR, ONE_LINE, SEARCH, SHORT } from "../src/words.ts";

const skip = existsSync(path.join(DIST, "llms.txt")) ? false : "no dist/ yet: run `npm run build` first";
const browser = findBrowser();
const skipBrowser = skip || (browser ? false : "no Chrome, Chromium or Edge on this machine");

let host;
before(async () => {
  if (!skip) host = await serveDist();
});
after(async () => host?.close());

const get = async (address) => {
  const given = await fetch(`${host.origin}${address}`, { redirect: "manual" });
  return { status: given.status, type: given.headers.get("content-type"), text: await given.text() };
};
const plain = (html) =>
  html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
const bodyText = (html) => plain(html.slice(html.indexOf("<body")));

for (const [address, h1] of [
  ["/", HERO.lines.join(" ")],
  ["/features", "All features"],
  ["/bots", "Your bot keeps its code and changes its address"],
  ["/docs", "KERF for Hyperliquid: documentation"],
  ["/check", "Hyperliquid fee check"],
]) {
  test(`${address} without JavaScript: the whole text is in the HTML`, { skip }, async () => {
    const page = await get(address);
    assert.equal(page.status, 200);
    const text = bodyText(page.text);
    assert.ok(text.length >= 1500, `${text.length} characters of text`);
    assert.equal(plain(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(page.text)[1]), h1);
    // the menu is real links
    for (const href of ["/docs", "/bots", "/features", "/demo"]) assert.ok(new RegExp(`<a [^>]*href="${href}"`).test(page.text), `a link to ${href}`);
    assert.ok(!/\sstyle="/.test(page.text), "no inline style: the policy forbids it");
  });
}

test("the text of /features holds what a stranger asks: what it is, for whom, what it is not, every question; / says it short; /bots has all four clients", { skip }, async () => {
  const all = bodyText((await get("/features")).text);
  for (const phrase of [ONE_LINE, NOT_FOR, ...AUDIENCE.flatMap(({ who, body }) => [who, body]), ...IS_NOT, ...FAQ.flatMap(({ q, a }) => [q, a])]) assert.ok(all.includes(phrase), phrase);
  // the first screen explains itself without the words of the trade
  const home = bodyText((await get("/")).text);
  for (const phrase of [HERO.text, HERO.small, HERO.systems, "# any key will do:", "# KERF signs with its own", "not a signal service, no token", "not affiliated with Hyperliquid"]) assert.ok(home.includes(phrase), phrase);
  assert.doesNotMatch(home, /microstructure|toxic flow|execution desk/i);
  const bots = bodyText((await get("/bots")).text);
  for (const line of ["freqtrade trade -c config.json -c kerf.json", "ccxt.hyperliquid(", "Exchange(any_wallet, URL)", "new HttpTransport("]) assert.ok(bots.includes(line), line);
});

test("what KERF costs is the first thing on /features: the two places where it is paid, the rates of others with their pages and the date, no superlative", { skip: skipBrowser, timeout: 60_000 }, async () => {
  const page = await launch(browser, { width: 1440, height: 900 });
  try {
    for (const [width, height] of [[1440, 900], [1280, 720], [390, 844]]) {
      await page.viewport(width, height);
      await page.goto(`${host.origin}/features`);
      const seen = await page.evaluate(() => {
        const at = document.querySelector("#costs");
        const box = at.getBoundingClientRect();
        return { top: box.top + scrollY, text: at.innerText.replace(/\s+/g, " "), links: [...at.querySelectorAll("a")].map((a) => a.href), wide: [...at.querySelectorAll("table")].every((t) => t.getBoundingClientRect().right <= innerWidth) };
      });
      assert.ok(seen.top <= height * 1.25, `${width}x${height}: the fees start at ${Math.round(seen.top)} px`);
      assert.equal(seen.wide, true, `${width}x${height}: the tables are inside the window`);
      assert.match(seen.text, /You pay Hyperliquid its usual fee\./);
      assert.match(seen.text, /Passive TWAP.*0\.5 bps \$0\.50 on \$10,000.*A bot asks KERF to work its order/);
      assert.match(seen.text, /KERF \$0 Insilico Terminal 1 bps \$1\.00 Hyperdash 1\.5 bps \$1\.50 before cashback Phantom 5 bps \$5\.00/);
      assert.match(seen.text, /checked on \d{4}-\d{2}-\d{2}/);
      assert.doesNotMatch(seen.text, /cheapest|only free|free terminal/i);
      assert.ok(seen.links.filter((href) => /insilico|hyperdash|phantom/.test(href)).length === 3, "each rate links to its page");
    }
  } finally {
    await page.close();
  }
});

test("/demo without JavaScript: what it is and the links, in the HTML", { skip }, async () => {
  const page = await get("/demo");
  const text = bodyText(page.text);
  for (const line of DEMO_TEXT) assert.ok(text.includes(line), line);
  for (const href of ["/", "/bots", "/docs", RELEASES_URL, GITHUB_REPO_URL]) assert.ok(page.text.includes(`<a href="${href}"`), `a link to ${href}`);
});

test("each page has a title, a description, a canonical link and a preview of its own", { skip }, async () => {
  for (const page of PAGES) {
    const { text } = await get(page.path);
    const one = (pattern) => {
      const found = [...text.matchAll(pattern)].map((match) => plain(match[1]));
      assert.equal(found.length, 1, `${page.path}: ${pattern}`);
      return found[0];
    };
    assert.equal(one(/<title>([^<]*)<\/title>/g), page.title);
    assert.equal(one(/<meta name="description" content="([^"]*)"/g), page.description);
    assert.equal(one(/<link rel="canonical" href="([^"]*)"/g), `${SITE_URL}${page.path}`);
    assert.equal(one(/<meta property="og:url" content="([^"]*)"/g), `${SITE_URL}${page.path}`);
    assert.equal(one(/<meta property="og:title" content="([^"]*)"/g), page.title);
    assert.equal(one(/<meta property="og:description" content="([^"]*)"/g), page.description);
    assert.equal(one(/<meta property="og:image" content="([^"]*)"/g), `${SITE_URL}${PREVIEW.src}`);
    assert.ok(page.title.includes("KERF for Hyperliquid"), "the name with Hyperliquid beside it");
    assert.ok(!text.includes("<!--head-->") && !text.includes("<!--demo-text-->"), "nothing left to fill in");
  }
  assert.equal(PAGES[0].title, "KERF for Hyperliquid - one desk for you and your bots");
  assert.equal(PAGES[0].description, SEARCH);
  assert.equal(new Set(PAGES.map((page) => page.title)).size, PAGES.length);
  assert.equal(new Set(PAGES.map((page) => page.description)).size, PAGES.length);
  assert.ok(existsSync(path.join(DIST, PREVIEW.src)), "the picture of the preview is a file of the site");
});

test("the data of /: the product, free, on its systems, told from the others; no rating and no review", { skip }, async () => {
  const { text } = await get("/");
  const product = [...text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((match) => JSON.parse(match[1])).find((block) => block["@type"] === "SoftwareApplication");
  assert.equal(product.name, "KERF");
  assert.equal(product.alternateName, "KERF for Hyperliquid");
  assert.equal(product.description, ONE_LINE);
  assert.match(product.disambiguatingDescription, /Not KerfDesk.*not a token/);
  assert.match(product.operatingSystem, /Windows.*macOS.*Linux/);
  assert.deepEqual([product.offers.price, product.offers.priceCurrency], ["0", "USD"]);
  assert.equal(product.softwareVersion, VERSION.slice(1));
  assert.equal(product.downloadUrl, RELEASES_URL);
  assert.deepEqual(product.sameAs, [GITHUB_REPO_URL, "https://x.com/kerfdesk"]);
  assert.ok(!("aggregateRating" in product) && !("review" in product));
});

test("robots.txt, sitemap.xml, llms.txt and llms-full.txt are files of their own, not the home page", { skip }, async () => {
  const robots = await get("/robots.txt");
  assert.deepEqual([robots.status, robots.type], [200, "text/plain; charset=utf-8"]);
  assert.match(robots.text, /^User-agent: \*\nAllow: \/\n\nSitemap: https:\/\/kerfdesk\.app\/sitemap\.xml$/m);
  assert.doesNotMatch(robots.text, /Disallow/i);
  const sitemap = await get("/sitemap.xml");
  assert.deepEqual([sitemap.status, sitemap.type], [200, "application/xml"]);
  assert.deepEqual([...sitemap.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]), ["/", "/features", "/bots", "/docs", "/check", "/demo"].map((address) => SITE_URL + address));
  const llms = await get("/llms.txt");
  assert.deepEqual([llms.status, llms.type], [200, "text/plain; charset=utf-8"]);
  assert.ok(llms.text.startsWith(`# KERF for Hyperliquid\n\n> ${ONE_LINE}\n\n${SHORT}\n`));
  for (const line of IS_NOT) assert.ok(llms.text.includes(`- ${line}`), line);
  assert.doesNotMatch(llms.text, /[^\x00-\x7F]/, "ASCII: it reads the same in any encoding");
  // the documents it points at are files of the repository
  const files = [...llms.text.matchAll(/\/blob\/main\/([\w./-]+)\)/g)].map((match) => match[1]);
  assert.deepEqual(files, ["README.md", "docs/bots-quickstart.md", "docs/fees.md", "docs/trust-model.md"]);
  for (const file of files) assert.ok(existsSync(path.join(SITE, "..", file)), file);
  const full = await get("/llms-full.txt");
  assert.equal(full.status, 200);
  assert.ok(full.text.startsWith(llms.text) && full.text.includes("# Connect a bot: the quick start") && full.text.includes("\n# Fees\n"));
  // a link of a document leads somewhere from here too, and to a file that is there
  const links = [...full.text.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]);
  assert.deepEqual(links.filter((link) => !/^(https?:|mailto:)/.test(link)), [], "no relative link is left");
  const gone = links.filter((link) => link.startsWith(`${GITHUB_REPO_URL}/blob/main/`)).map((link) => decodeURIComponent(link.slice(`${GITHUB_REPO_URL}/blob/main/`.length).replace(/#.*/, ""))).filter((file) => !existsSync(path.join(SITE, "..", file)));
  assert.deepEqual([...new Set(gone)], []);
});

test("an address that is no page answers 404 with a page that says so, runs no script and asks not to be indexed", { skip }, async () => {
  for (const address of ["/no-such-page", "/docs/no-such-page", "/llms", "/sitemap"]) {
    const lost = await get(address);
    assert.equal(lost.status, 404, address);
    assert.match(lost.text, /There is no page at this address/);
    assert.ok(lost.text.includes('<meta name="robots" content="noindex" />') && !/<script/.test(lost.text));
  }
});

test("in a browser: React takes the built HTML over with nothing in the console and no violation of the policy, and the page is alive", { skip: skipBrowser, timeout: 120_000 }, async () => {
  const page = await launch(browser, { width: 1440, height: 900, labs: false });
  try {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.__violations = []; document.addEventListener("securitypolicyviolation", (event) => window.__violations.push(event.violatedDirective + " " + event.blockedURI), true);
        document.addEventListener("DOMContentLoaded", () => { window.__built = document.querySelector("#root")?.firstElementChild ?? null; });`,
    });
    for (const address of ["/", "/features", "/bots", "/docs", "/docs#q=twap", "/check", "/no-such-page"]) {
      await page.goto("about:blank");
      page.errors.length = 0;
      await page.goto(`${host.origin}${address}`);
      // React has taken the root over: it leaves its mark on the element it rendered
      if (address !== "/no-such-page") await page.waitFor(() => Object.keys(document.querySelector("#root").firstElementChild).some((name) => name.startsWith("__reactFiber")), { what: `${address}: the page to come alive` });
      await new Promise((resolve) => setTimeout(resolve, 300));
      // a 404 is itself a line of the console
      assert.deepEqual(page.errors.filter((line) => !(address === "/no-such-page" && /404/.test(line))), [], `${address}: the console`);
      assert.deepEqual(await page.evaluate(() => window.__violations), [], `${address}: the policy`);
      assert.equal(await page.evaluate(() => window.__built === document.querySelector("#root").firstElementChild), true, `${address}: the built HTML was kept, not drawn again`);
      if (address.includes("#q=")) assert.deepEqual(await page.evaluate(() => [document.querySelector("[data-docs-filter]").value, location.hash]), ["twap", "#q=twap"], "a filter in the address is read once the page is alive");
    }
  } finally {
    await page.close();
  }
});
