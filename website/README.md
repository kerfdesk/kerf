# KERF website

The product site for KERF: the product page and `/demo`, the interactive sandbox. Vite + React +
TypeScript + Tailwind CSS, built to a fully static `dist/`. Neither page makes a network request
of its own: no fonts, scripts or images from another host (the sandbox carries the two fonts of the terminal, Inter and JetBrains Mono, as files of its own), no CDNs, and no analytics code in this repository. The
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
npm run build      # tsc --noEmit, then vite build -> dist/ (index.html, demo/index.html, demo.html)
npm run preview    # serves dist/ on http://127.0.0.1:4173 (the sandbox at /demo)
npm test           # the savings formula (src/calc.ts), the product page, /demo and /docs; run it after a build
```

The build reads the terminal's sources from `../ui/src` (the sandbox), so the site is built from
a checkout of the whole repository. Only this folder's `npm install` is needed: React is
resolved from here for those files too (`resolve.dedupe` in `vite.config.ts`, `paths` in
`tsconfig.json`).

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
| `src/calc.ts` | The savings estimate: one pure function. `tests/calc.test.mjs` checks it. |
| `src/features.ts`, `src/components/Features.tsx` | The six main functions right under the hero, as data and as the cards that draw it: the problem, what it does, and a fold with the numbered steps to switch it on (a native `<details>`, closed at first). Every `backquoted` label in the data is a label of the interface of that release, every flag is one of `crates/kerf/src/app.rs` or `l2cli.rs`, and the MCP block is the one Setup's Copy button writes: `tests/home-features.test.mjs` checks all three against the sources. A step with a command has a `CodeBlock` (`components/ui.tsx`) with a `Copy` button. |
| `src/components/` | One file per section of the product page, in page order: `Hero`, `Features`, `Showcase` (the screenshots and their lightbox, as the `Screens` section), `Capabilities` (the rest of the list: 14 rows in four groups, each row a fold), `Calculator`, `Security`, `Economics` (fees and the local API), `QuickStart` (with the footer). `ui.tsx` has the small shared pieces (`SectionHead`, `Rich`, `CodeBlock`). |
| `src/index.css`, `tailwind.config.js` | The design tokens and component classes, copied from the terminal UI, and the sizes of the lightbox picture. |
| `demo/index.html`, `src/demo/` | The sandbox page: `main.tsx` mounts the terminal's own `App` (`ui/src`) on its simulated core (`ui/src/demo`) inside `SandboxStrip.tsx`; `demo.css` and `tailwind.demo.config.js` build it with the terminal's stylesheet and tokens, not this site's. `demo.css` also carries, whole, the two texts the chart would inject as an inline `<style>` (`OVERLAY_STYLE` and `CURSOR_STYLE` of `ui/src/chartView.ts`); the page's CSP forbids that, and `main.tsx` puts the element the chart looks for in the head first. |
| `tests/demo.test.mjs` | What `/demo` may load and what the build must leave in `dist/`; that `demo.css` has both of the chart's texts, read from `ui/src/chartView.ts`; the files and markers of the desk that the sandbox and the product page's feature list rely on, and the sentences of `Capabilities.tsx` checked against the desk's own tables. |
| `tests/home-features.test.mjs` | The six cards and their folds (by click and by keyboard), the layout at 1920x1080, 1440x900, 768x1024 and 390x844 (no horizontal scroll, code blocks inside the screen or scrolling in their own box, the first card on the first screen, text of 14 px and up on a phone), the links into `/docs`, the Copy buttons, the words of the page (BSL 1.1, no GPL, no "open source", no banned word, no long dash), the flags, the MCP block and the labels against the sources of the release, and a clean network log. `KERF_SITE_DIST=<folder>` runs it against a build made with `vite build --outDir <folder>`. |
| `tests/site-audit.test.mjs`, `tests/desk-walk.mjs` | The built site served with `public/_headers` and loaded in headless Chrome, and the walk of the sandbox (see below). Run after `npm run build`. |
| `tests/referrer.test.mjs` | What the site a visitor goes on to is told: this website's origin and nothing more. The header of `public/_headers`, the `<meta name="referrer">` of the three pages and the `rel` of every outbound link, then a click on a link of each built page in headless Chrome with the `Referer` read at another local origin. Run after `npm run build`. |
| `public/_headers` | Cloudflare Pages headers: the CSP, the other security headers, cache rules. |
| `public/media/` | The four terminal screenshots (`*.webp` at 1920x1080, `*-960.webp` for small screens). |

Before a release, check in `src/config.ts`: `GITHUB_REPO_URL`, `VERSION`, `RELEASE_STATUS` (what
that release is, in a sentence or two; it is written for one version and names the version itself, not
through `VERSION`, so `tests/demo.test.mjs` fails after a version bump until it is written again; for v1.2.3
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

## The sandbox at /demo

`/demo` runs the terminal's real interface in the browser. Nothing of it is rewritten here:
`src/demo/main.tsx` imports `ui/src/demo/mount`, which puts a simulated core
(`ui/src/demo/sim.ts`: a seeded market, the engines, fills, the desk's own messages and `/api`
answers) in place of the terminal's WebSocket and fetch, and then mounts `ui/src/App`. The
market is generated in the page; no price on it is market data, and the page has no wallet.
`?seed=42` in the address fixes the market.

At `/demo` the chart opens in a "wow" start (`ui/src/demo/wow.ts`): the simulated Binance and Coinbase
quotes are on (the Ghost line moves against the simulated Hyperliquid price with a basis that changes),
Walls and Whale bubbles are on (the sandbox's X-Ray prints a large print now and then and its book grows
walls), and a Live R:R box sits on the chart. The page knows it is the public demo by its address: `/demo`,
`/demo/` and `/demo.html` start in it, `?wow=0` refuses it, and `?wow=1` asks for it on any other address
(the tests serve the sandbox at the root and ask for it so). It is the demo's default only: the real desk's
overlays stay off, and a visitor's own choices, kept in the browser from an earlier visit, win over the
preset. `SandboxStrip.tsx` says so in the tooltip of its facts line. Everything on it is made up in the page.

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

The terminal's interface is laid out for 1280 px and more. On a narrower screen the sandbox
keeps that width and scrolls sideways inside its frame; the strip above it says so.

## The Content-Security-Policy

`public/_headers` sets `default-src 'none'` with
`script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com`, `style-src 'self'`,
`img-src 'self' data:`, `font-src 'self'` and
`connect-src 'self' https://cloudflareinsights.com`. For the page to work under it:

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

They are real screenshots of the desk running `kerf run --network mainnet --paper` on a spare
port: live mainnet market data, paper execution, no wallet and no account. The set in
`public/media/` was captured on 2026-12-01 on the build with the order ticket's summary, the
1-click chip of the order book and the chart's one-row strip; capture it again on the release build when a view
has changed, and change a caption in `src/components/Showcase.tsx` only to say what its picture
shows.

1. Start the desk: `kerf --config <throwaway kerf.toml> run --network mainnet --paper --bind 127.0.0.1:8788 --headless`.
2. Start headless Chrome with `--headless=new --remote-debugging-port=<port> --user-data-dir=<new folder>
   --window-size=1920,1080 --force-device-scale-factor=1 --hide-scrollbars` and drive it over the
   DevTools Protocol from a Node script: `Emulation.setDeviceMetricsOverride` 1920x1080 at scale 1,
   open the desk's sign-in link (`/?k=<secret>` from `kerf-ui-8788.secret`), click tabs and buttons
   by their text with `Runtime.evaluate`, wait until no toast and no dialog is on screen, then
   `Page.captureScreenshot` as WebP.
3. The four views: Edge Radar with the table filled; Pairs / Spread opened from the NVDA row's
   `Open arb pair` and left for 60 s so the spread chart has a line; Smart Maker & Ladder on
   `xyz:NVDA` with Market Pulse on `CANDLES` and `PASSIVE TWAP` selected; HIP-3 Guard. No task,
   pair or watch was started.
4. Chrome encodes them itself (`format: "webp"`): quality 88 at 1920x1080, and the 960x540 variant
   from the same page with `clip.scale` 0.5 at quality 86 - no image library is needed. The page picks one with `srcset`; the lightbox always shows the 1920 file.
5. Stop the desk with `POST /api/quit`.
