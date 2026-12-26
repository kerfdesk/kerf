# KERF website

The product site for KERF: the product page, `/features` (everything KERF does), `/docs`, `/demo` (the interactive sandbox) and `/check` (the fee check of an account). Vite + React +
TypeScript + Tailwind CSS, built to a fully static `dist/`. One page makes a request
of its own: on `/check` the visitor's browser reads the public fills of the address typed there from Hyperliquid (`api.hyperliquid.xyz`), and the address goes nowhere else. The others make none: no fonts, scripts or images from another host (the sandbox carries the two fonts of the terminal, Inter and JetBrains Mono, as files of its own), no CDNs, and no analytics code in this repository. The
published site does measure page views and load times: Cloudflare Web Analytics is switched on
for the site in Cloudflare, which adds its script to the HTML at its edge (no cookies; see "The
Content-Security-Policy" below). That is the website only: the KERF application has no
telemetry and loads nothing from this site. The product page uses the terminal's
design tokens (`ui/tailwind.config.js`, `ui/src/index.css`) and the same logo; the sandbox is
the terminal's interface itself.

## Develop, build, preview

Node.js 22.18 or newer: the tests load the TypeScript sources as they are.

```sh
cd website
npm install
npm run dev        # http://127.0.0.1:5173 with hot reload
npm run build      # tsc --noEmit, then vite build -> dist/ (every page with its text in the HTML, 404.html, sitemap.xml, llms.txt)
npm run preview    # serves dist/ on http://127.0.0.1:4173 (the sandbox at /demo)
npm test           # the savings formula (src/calc.ts), the product page, /demo and /docs; run it after a build
```

The build reads the terminal's sources from `../ui/src` (the sandbox), so the site is built from
a checkout of the whole repository. Those files find the chart library and the types of React in
`../ui/node_modules`: when it is not there, `npm run build` installs it first
(`scripts/ui-packages.mjs`), so only this folder's `npm install` is yours to run. React itself is
resolved from here for them too (`resolve.dedupe` in `vite.config.ts`).

`npm run preview` does not send the headers from `public/_headers`. To check the page under the
real Content-Security-Policy, serve `dist/` with any static server that adds that header, or look
at a Cloudflare Pages preview deployment.

A commit that changes only the site must not carry `[skip ci]` (or `[ci skip]`) in its message:
Cloudflare Pages skips such a commit and the site is not deployed. To spare GitHub Actions a run
for it, write `[skip actions]`, which only GitHub Actions honours.

## Where things live

| File | What |
| --- | --- |
| `src/config.ts` | Every link to the repository, the version, every metric on the page, every fee constant of the calculator and the table of KERF's volume tiers (`VIP`, with the referral code and link). Change numbers here and nowhere else. |
| `src/words.ts`, `src/faq.ts`, `src/pages.ts` | The words that say what KERF is, each written once: `ONE_LINE` and the rest of the first screen, for whom it is, what it is not; the questions; the title and the description of each page. The site, the data for search engines and `llms.txt` read them from here; the top of the repository's `README.md` and the first paragraph of `docs/overview.md` repeat them, and `tests/words.test.mjs` fails when they part. |
| `site-build.ts`, `src/prerender.tsx`, `src/mount.tsx` | What the build adds to Vite's pages (see "Without JavaScript"). |
| `404.html`, `src/NotFound.tsx`, `public/robots.txt` | The page of an address that does not exist (it runs no script), and the file for crawlers: everything is allowed. |
| `src/calc.ts` | The savings estimate: one pure function. `tests/calc.test.mjs` checks it. |
| `src/features.ts`, `src/components/Features.tsx` | The six main functions, as data and as the cards that draw it: the problem, what it does, and a fold with the numbered steps to switch it on (a native `<details>`, closed at first). Every `backquoted` label in the data is a label of the interface of that release, every flag is one of `crates/kerf/src/app.rs` or `l2cli.rs`, and the MCP block is the one Setup's Copy button writes: `tests/home-features.test.mjs` checks all three against the sources. A step with a command has a `CodeBlock` (`components/ui.tsx`) with a `Copy` button. |
| `features/index.html`, `src/features/` | The page "All features": the same sections as `src/components/`, with a list of them at the top. The product page had these sections until 1.3.0; an old link to one of its anchors goes on here (`src/main.tsx`). |
| `src/App.tsx`, `src/home/`, `src/components/Hero.tsx` | The product page: the desk's picture, in whose place `Try it right here` opens `/demo?embed=1`; one order at market and as a Smart Maker, drawn on a canvas (`minute.ts` holds the data and counts every sum, `drawMinute.ts` draws, `Minute.tsx` runs it while it is seen); the two fee tables (`FeeTables.tsx`, from `config.ts`, `calc.ts` and `otherFees.ts`); the line a bot changes; the files to download. |
| `tests/home.test.mjs` | The product page: its sums against `docs/fees.md` and against each other, the demo in the page, the old anchors, the way in at four widths, no layout shift, the work of a frame, 700 kB at most before a scroll. |
| `src/tokens.css` | Every colour of the site, as numbers: the page, the band, the words, the lines, the lime of the cut, code, and the same names on paper. The stylesheets, the text and the strip of `/demo`, the picture of `/check` and the `theme-color` of each page read them from here; `tests/home.test.mjs` finds a colour written anywhere else. |
| `src/components/` | The header, the footer and one file per section of `/features`, in page order: `WhoFor` (and, further down, `IsNot`), `Features`, `Showcase` (the screenshots and their lightbox, as the `Screens` section), `Capabilities` (the rest of the list: 14 rows in four groups, each row a fold), `Calculator`, `Security`, `Economics` (fees and the local API), `InShort` (the questions), `QuickStart` (with the footer). `ui.tsx` has the small shared pieces (`SectionHead`, `Rich`, `CodeBlock`). |
| `src/index.css`, `src/fonts.css`, `tailwind.config.js` | The design tokens and component classes: the desk's own colours (`ui/src/theme/tokens.css`), in one place for every page, and Inter from the desk's files, preloaded, with a fallback of the same width. |
| `demo/index.html`, `src/demo/` | The sandbox page: `start.ts` opens the desk at once from 900 px up and by a button below that; `main.tsx` mounts the terminal's own `App` (`ui/src`) on its simulated core (`ui/src/demo`) inside `SandboxStrip.tsx`; `demo.css` and `tailwind.demo.config.js` build it with the terminal's stylesheet and tokens, not this site's. `demo.css` also carries, whole, the two texts the chart would inject as an inline `<style>` (`OVERLAY_STYLE` and `CURSOR_STYLE` of `ui/src/chartView.ts`); the page's CSP forbids that, and `main.tsx` puts the element the chart looks for in the head first. |
| `tests/demo.test.mjs` | What `/demo` may load and what the build must leave in `dist/`; that `demo.css` has both of the chart's texts, read from `ui/src/chartView.ts`; the files and markers of the desk that the sandbox and the product page's feature list rely on, and the sentences of `Capabilities.tsx` checked against the desk's own tables. |
| `tests/words.test.mjs`, `tests/static.test.mjs`, `tests/demo-narrow.test.mjs` | The words above and the names the site does not use; the built site for a reader that runs no scripts (the text of each page, robots.txt, sitemap.xml, llms.txt, status 404) and React taking the built HTML over with a clean console; `/demo` on a narrow and a wide screen. |
| `tests/home-features.test.mjs` | The six cards and their folds (by click and by keyboard), the layout at 1920x1080, 1440x900, 768x1024 and 390x844 (no horizontal scroll, code blocks inside the screen or scrolling in their own box, the frame of the desk on the first screen, text of 14 px and up on a phone), the links into `/docs`, the Copy buttons, the words of the page (BSL 1.1, no GPL, "open source" only to say that KERF is not, no banned word, no long dash), the flags, the MCP block and the labels against the sources of the release, and a clean network log. `KERF_SITE_DIST=<folder>` runs it against a build made with `vite build --outDir <folder>`. |
| `tests/site-audit.test.mjs`, `tests/desk-walk.mjs` | The built site served with `public/_headers` and loaded in headless Chrome, and the walk of the sandbox (see below). Run after `npm run build`. |
| `tests/check.test.mjs` | The fee check: its sums, what it estimates and what it leaves out, its reads of a busy account, its policy, and the built page with made-up answers: only Hyperliquid is told the address and nothing is kept. |
| `tests/referrer.test.mjs` | What the site a visitor goes on to is told: this website's origin and nothing more. The header of `public/_headers`, the `<meta name="referrer">` of the pages and the `rel` of every outbound link, then a click on a link of each built page in headless Chrome with the `Referer` read at another local origin. Run after `npm run build`. |
| `public/_headers` | Cloudflare Pages headers: the CSP, the other security headers, cache rules. |
| `public/media/` | The four screenshots of the desk (`<name>-131.webp` at 1920x1080, `-960` for small screens), `desk-131.webp` with `desk-131-768.webp`: the Bots screen on `/demo`. `home-desk-`, `home-ticket-` and `home-bots-131.webp`: the pictures of the product page. `link-131.jpg`: the picture of a link preview. |
| `scripts/shots.mjs` | Takes the pictures of the desk, and the five pictures of the repository's `README.md` in `docs/media/`, in one run (see "How the screenshots were captured"). |
| `scripts/home-shots.mjs`, `scripts/link-card.mjs` | Take the pictures of the product page from the built demo, and the link preview from the built product page. Run after a build, in this order, then build again. The clock of the made-up market is moved by the script, so every figure of a picture is of one moment. |

Before a release, check in `src/config.ts`: `GITHUB_REPO_URL`, `VERSION`, `RELEASE_STATUS` (what
that release is, in a sentence or two; it is written for one version and names the version itself, not
through `VERSION`, so `tests/demo.test.mjs` fails after a version bump until it is written again; for v1.3.0
it is where its run with real orders on mainnet stands) and
`METRICS` (from `kerf bench` and the test suite of that release). The lines of `METRICS` that
change with every build (the test count, the fuzz steps) end with `// FINAL`:
set them, and the version in the comment above `METRICS`, from the last build. The binary's size is
not in `METRICS` until it is measured on the artifacts `release.yml` publishes (`binarySizeBytes` and
`binarySizeMib`, together; a local build's size is not entered). The page and this
file quote none of these numbers themselves; the components read them from `METRICS`. The first
screen and the Security section no longer print the binary size, the test count or the fuzz steps
(they were values of an earlier release): the page prints only what the code of the release shows.

The words of the page follow the rules of the site phase: English only, short facts, `BSL 1.1 (source-available)` as the only name of the license, no long dash, a term explained where it first shows (trade-only agent, oracle corridor, maker chase, MCP, builder fee, HIP-3). A step, a button label, a flag or a JSON block is printed only after it was read in the source of the release.

The lightbox opens with the screenshot fitted to the screen at any width. A tap on the picture, or
`Zoom 1:1`, shows it at its own 1920x1080 pixels in a frame that scrolls; the next tap fits it
again. The two states are classes in `src/index.css` (`.lightbox-img`, `.is-zoomed`), which assume
a 1920x1080 file.

## Without JavaScript

Most crawlers and AI assistants run no scripts, so the text of `/`, `/bots`, `/docs` and `/check` is in the HTML. After Vite has made the
pages, `site-build.ts` builds `src/prerender.tsx` for Node, renders each page with `react-dom/server` and writes the result into its file;
in the browser `src/mount.tsx` takes that HTML over with `hydrateRoot`. What this asks of a component: the first render must be the same in
Node and in the browser, so nothing in it may read `window`, the address, the clock or the storage (read them in an effect), and there is
no `style` prop (the policy refuses a `style` attribute in HTML). `npm run dev` has no built HTML and renders in the browser as before.

`/demo` is the desk itself and is not rendered so: `demo/index.html` carries a short text with links instead.

The build also writes `sitemap.xml`, `llms.txt` (what KERF is, for whom, what it is not, the links) and `llms-full.txt` (the same with the
documents of `docs/`), and fills in the head of each page from `src/pages.ts`: title, description, canonical link, Open Graph, and on `/`
the `SoftwareApplication` and `FAQPage` data. Because `dist/` has a `404.html`, Cloudflare Pages answers an unknown address with it and with
status 404; without that file it would answer with the product page and 200.

## The sandbox at /demo

`/demo` runs the terminal's real interface in the browser. Nothing of it is rewritten here:
`src/demo/main.tsx` imports `ui/src/demo/mount`, which puts a simulated core
(`ui/src/demo/sim.ts`: a seeded market, the engines, fills, the desk's own messages and `/api`
answers) in place of the terminal's WebSocket and fetch, and then mounts `ui/src/App`. The
market is generated in the page; no price on it is market data, and the page has no wallet.
`?seed=42` in the address fixes the market.

At `/demo` the chart opens clean, as it does in the desk. `?wow=1` in the address opens it in the "wow" start
(`ui/src/demo/wow.ts`): the simulated Binance and Coinbase quotes are on (the Ghost line moves against the simulated
Hyperliquid price with a basis that changes), Walls and Whale bubbles are on (the sandbox's X-Ray prints a large print now
and then and its book grows walls), and a Live R:R box sits on the chart. A visitor's own choices, kept in the browser from
an earlier visit, win over the preset. Everything on it is made up in the page.

/demo opens as the focused execution core, like a clean desk: the Experimental / Labs modules (KERF Script, News-to-Trade,
Pairs / Spread with Spot-Perp Cash & Carry, and the HIP-3 Cross-Deployer Arb in the Edge Radar) are off, so it has two
tabs (Smart Maker & Ladder, HIP-3 Guard) and the Replay Lab where SCRIPTS was. One switch in Setup -> Workspace
(`Experimental / Labs modules`) shows them at once, no reload, and the choice is kept in the page's saved settings like
the others. `?labs=1` on the address turns it on where the browser has no choice of its own yet (the tests that walk
those modules open the page so: `withLabs` in `ui/tests/browser.mjs`, which `site-audit` and `desk-walk` go through).

Setup -> Account & Mode is the desk's three steps (Wallet, Trade-Only Agent, Go Live). /demo starts with the preset
`Simulated account` bound (a made-up address, nothing is signed; `?account=0` refuses it), so a visitor walks all of
Setup with no wallet: Wallet shows Connected, the agent and its fees show as verified, labelled "Simulated", and the
VIP Fee Tier card is there. The sandbox never reads a wallet extension (`window.ethereum` is not touched) and LIVE
does not exist in it: the top bar's LIVE, step 3's Unlock & Go Live, the mainnet-lock switch, the command palette's
Unlock Live Mode, the wallet and agent buttons and Apply Code KERF each open one modal, "Simulation only", with the
sentence "This is an isolated browser simulation with no way out to the network. To connect a wallet and trade on
Hyperliquid Mainnet, download the local KERF." and a Download KERF button (the releases page of the repository);
the mode stays PAPER and nothing is signed, stored or sent. The Whale Dossier of a wallet on the X-Ray
tape is made up from its address and says "simulated account". What the sandbox does not have
(another network, a real wallet and the approvals it signs, saving or switching accounts, the config folder,
the automation API and the webhook) answers "not available in the sandbox", in plain words.

The SCRIPTS tab of the sandbox runs KERF Script on the desk's own engine, built to WebAssembly and
kept in `ui/src/demo/scriptWasm.ts` (the site needs no Rust toolchain; `npm run script-wasm` in
`ui/` rebuilds it, `npm run script-wasm:check` says whether it is older than the engine). The bars
a script runs over are the simulator's own history, its flow and context come from the sandbox's
recording, and a strategy trades through the simulator's paper engines.

Setup -> MCP has the Inspector in the sandbox too. An MCP server listens on the machine and a web
page cannot, so the server switch stays off here; the Inspector's calls go through the same
transport as every other request of the page (`POST /mcp` in `ui/src/demo/transport.ts`, answered by
`ui/src/demo/mcp.ts`, nothing leaves the page) and the simulator answers the same JSON-RPC messages
the desk's server does, with the same tool names and closed input schemas, from the simulated
market, journal, risk and recording. The sandbox also has a simulated agent queue with the real core's rules (limits, time to
live, double confirm, PAPER auto-confirm, PAUSE BOTS / CANCEL ALL / FLATTEN ALL clearing it): "Send a test proposal" in Setup, or
`propose_order` from the Inspector, shows the notice and the PROPOSALS tab. The panel says "sandbox: answered by the simulator" and the
calls are in its audit log (a row, with the calls folded under Details). `tests/site-audit.test.mjs` walks it
under the real policy.

### The walk of the sandbox

`tests/site-audit.test.mjs` serves `dist/` as Cloudflare Pages does (`public/_headers` applied, `/demo` and
`/demo/` mapped) and loads `/`, `/demo`, `/demo/` and `/demo?seed=42&frozen=1&walk=1` in headless Chrome. It records
every request, every Content-Security-Policy violation and every console error, and asks for no request to any host
but that server, none violated and none logged (this is the build itself: the analytics script Cloudflare adds to the
published pages is not in `dist/`; see "The Content-Security-Policy"). The last address is walked by `tests/desk-walk.mjs` with the page's
clock held (`frozen=1`), so a price does not move between a read and a click. The walk covers: the chart moved and
traded on, the partial closes and Chase Exit, the order ticket (its four groups, the summary above the one action
that names the same size and follows the side, the fee line saying its builder fee is simulated, the closes only in the
order book card and the positions table, the 1-click chip, the CHASING BID tag of a working order), the Tilt Guard with
its head-room chip in the top bar and the lock that replaces it, the command palette (a market, a timeframe, a
workspace, a Setup tab, a row that says why it cannot run, Flatten All that asks first), the free workspace, Setup in
five tabs, Account & Mode on the preset simulated account with LIVE blocked (the header, Setup's unlock and the palette
each open the "Simulation only" modal and its Download KERF button; nothing is sent and the session stays PAPER), and the X-Ray tape (a badge and a size bar on each line)
with the Whale Dossier and its liquidation scale. A step of the walk is a name in `walkTheDesk`; add a step there and
in `tests/demo.test.mjs`, which pins the walk's steps and the controls it drives.

The build writes the page twice, `dist/demo/index.html` and `dist/demo.html` (a copy made by
`vite.config.ts`). Cloudflare Pages serves the first at `/demo/` and the second at `/demo`, so
both addresses answer 200 with no redirect, on a direct visit and on a reload alike. Both load
their files by absolute path (`/assets/...`).

The terminal's interface is laid out for 1280 px and more. From 900 px up the page opens the desk at once
and gives it the whole first screen; the text and the links of the page are under it. On a screen narrower
than 900 px the page shows what the demo is and frames of the desk, with two buttons: `Open it on a computer`
copies the link, and `Open anyway` opens the desk, which keeps its width and scrolls sideways inside its
frame (the strip above it says so). The desk's files are not loaded until it opens.

## The Content-Security-Policy

`public/_headers` sets `default-src 'none'` with
`script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com`, `style-src 'self'`,
`img-src 'self' data:`, `font-src 'self'` and
`connect-src 'self' https://cloudflareinsights.com`. `/check` has the same policy with `https://api.hyperliquid.xyz` added to
`connect-src`: the rule takes the first policy off (`! Content-Security-Policy`) and sets its own. For the page to work under it:

- the two Cloudflare hosts are there for Cloudflare Web Analytics and for nothing else. The
  script is not in this repository: with Web Analytics switched on for the site in Cloudflare,
  Cloudflare adds `<script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/...">`
  to every HTML page at its edge. The script reports to `/cdn-cgi/rum` on the site's own origin
  (which is why `connect-src` has `'self'`; before v1.2.2 it was `'none'`), or to
  `cloudflareinsights.com` where a page is not proxied. Until v1.2.2 the policy refused the
  script, and every page of the published site logged that refusal in the console.
  `tests/analytics-csp.test.mjs` serves the built pages the way the edge does, with that tag
  added and `/cdn-cgi/rum` answered, and sees the script run and report with no violation,
  while a script or a connection of any other host is still refused. No test loads the real
  script: `dist/` holds no analytics code, which is why the other tests still find no request to
  another host. Switch Web Analytics off in Cloudflare and the two hosts can go again;

- `'wasm-unsafe-eval'` is in `script-src` and nowhere else. The sandbox runs KERF Script with the
  same engine as the desk, built to WebAssembly (`ui/src/demo/scriptWasm.ts`), and the browser may
  compile a module only when the policy says so. The keyword allows compiling WebAssembly and
  nothing more: JavaScript `eval`, `new Function` and inline scripts stay refused, and
  `tests/demo.test.mjs` fails if `'unsafe-eval'` or `'unsafe-inline'` ever appear. The desk's own
  page does not get it: it runs scripts in the desk;
- no inline `<script>` and no `style=""` attributes in any markup (use classes; the slider's
  filled track is an SVG `<rect>` whose width is an attribute, see `Range` in `Calculator.tsx`).
  The terminal's interface in `/demo` sets sizes from React's `style` prop, which goes through
  the element's style object in script and is allowed by `style-src 'self'`; a headless browser
  that loads the built site under these headers counts zero violations on both pages;
- `vite.config.ts` turns off the module-preload polyfill and asset inlining;
- every image and font must be a file in this folder.

Outbound links (GitHub, releases) are plain `<a rel="noopener">`. The site a visitor goes on to is
told where they came from as the origin only, `https://kerfdesk.app/`: `Referrer-Policy:
strict-origin-when-cross-origin` in `public/_headers` (and the same `<meta name="referrer">` in the
three pages) never sends the path or the query, and sends nothing to a site that is not https.
That is what lets the releases page count this website as a source. The demo's `Report bug` link
keeps `rel="noopener noreferrer"`, as in the application: it sends no source at all.
`tests/referrer.test.mjs` holds both in a real browser.

## The demo in a frame

`/demo?embed=1` in a frame of this site is the desk alone: no strip above it, no text under it, at any width. It is laid out for 1280x800. The
desk's own line that the market is simulated is hidden on this site, so the page around the frame has to say it. Opened by itself, the address
is the whole of `/demo`. `public/_headers` lets a page of this origin frame `/demo` and nobody else; no other page can be framed.

## Deploy to Cloudflare Pages

Create a Pages project from the repository with:

| Setting | Value |
| --- | --- |
| Root directory | `website` |
| Build command | `npm run build` |
| Build output directory | `dist` |
| Environment variable | `NODE_VERSION` = `22` |

Or upload a local build: `npm run build`, then `npx wrangler pages deploy dist`. `_headers` is
copied into `dist/` by the build and applied by Pages. `/assets/*` files carry a content hash and
are cached for a year; `/media/*` keeps its file names and is cached for 30 days, so rename a
screenshot (and its reference in `src/components/Showcase.tsx`) if it must change sooner.

## How the screenshots were captured

They are real screenshots of the desk on Paper: live mainnet market data, simulated execution, no wallet and no account. The set in
`public/media/` and the five pictures of the repository's `README.md` (`docs/media/hero.png`, `bots.png`, `trade.png`, `review.png`, `ai.png`) were
captured on 2026-12-24 on the look of v1.3.0, all in one run of one script. Take them again on the release build with the same script, and
change a caption in `src/components/Showcase.tsx` only to say what its picture shows.

1. Start the desk on a new, empty profile: `kerf-cli run --paper --api --headless` (mainnet, 127.0.0.1:8787).
2. Make four bots on Paper, each on a market of its own and with limits: Freqtrade on XRP, `examples/bots/py/ccxt_quoter.py` on SOL, the
   TypeScript quoter on HYPE, and on ETH a ladder of post-only orders whose trades close every minute or so, for Orders in flight. Let them run
   for ten minutes, with a few orders by hand on BTC (Smart Maker, and one at market), so that Review has something to say.
3. With no other window of the desk open:

```sh
node website/scripts/shots.mjs <port> <folder of the desk's kerf.toml>
```

What the script does to the desk is said at its top: a small paper position with a stop, and one proposal over MCP that nobody confirms. It
drives headless Chrome with the driver of the desk's own tests, waits until the page is quiet and two bots are sending, and refuses a frame
with an address, a token, a path, a dialog, a notice, a word of the sandbox or a bot that is not on line on Paper. Chrome encodes the files,
so no image library is needed; the script then drops the colour chunks Chrome adds and refuses a file over 400 KB or with anything in it but the
picture. It measures the smallest text of the first screen's picture and refuses it under 11 px on the page 1440 wide.

It prints the size of every file: its `bots-hero` was the first screen of the product page until 1.3.0 and is shown nowhere now. For a new release change `TAG` in
the script and in `src/components/Showcase.tsx`, and the names in `src/pages.ts` and `demo/index.html`: a file of `/media/` is kept by a browser for 30 days, so a
picture under its old name may be the old one.
