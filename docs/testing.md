# Tests

```sh
cargo test --workspace --locked   # add +stable-x86_64-pc-windows-gnullvm on Windows without MSVC
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all --check
```

2450 Rust tests in a debug build on Windows (hl-core 193, hl-engines 814, kerf 1419, the whole-core
soak test 3, KERF Script 18 + 1 doc test, its WebAssembly build 2; kerf has 9 more, ignored in the
normal run: 2 are started by other tests in a process of their own, 5 are probes of the real
exchange, 1 reads a Parquet file by hand and 1 builds a recording ring of gigabytes on disk), all
green in the v1.2.3 gate of 2026-12-11 (`cargo test --workspace --locked`). The same gate ran the
workspace three times in a row in a release build on Linux: 2430 tests each time (191, 810, 1405,
3, 18 + 1, 2). The v1.2.1 gate of 2026-12-05 also counted a release build:
2012 of the 2018 of that day (149, 765, 1074, 3, 18 + 1, 2). A release build, as the release workflow
runs it, compiles out the developer-only fee constructors and their 6 tests. The counts are those
of Windows: a few tests (file permissions, saving while another program holds a file) exist for
one platform only. CI also runs a `native-window` job on windows-latest and macos-14: clippy and
`cargo test -p kerf` with the window compiled in, and a check that `kerf build-info` prints
`window=native`; the Linux job asserts `window=browser`.

What they cover:

- The engines as pure state machines: Smart Maker, pairs and Cash & Carry, ladder, exchange
  stops, the guard, the radar, markouts, risk sizing, fees, the spot grid and the spot-perp link.
  Signatures are checked against the official SDK's vectors (action hash, orders, cloids,
  triggers, `vaultAddress`, a user-signed action), `updateLeverage` by its wire shape and
  signature recovery on both networks.
- One regression test per real-money fix: missed fills after a reconnect, lost answers cleared by
  client order id, earlier sessions' stops adopted, final order statuses, the stale data and
  rate guards, 5-significant-figure boundaries, the $10 minimum and dust endings, certified fee
  batches and the release-only builder invariants, log rotation.
- The automation API end to end over real HTTP: scopes, idempotency, the cap, Allowed Markets,
  request buckets, the stream limits, the error envelope. Penetration tests: DNS rebinding, CSRF,
  token tricks, a 3 MiB body, 10,000-level JSON, path traversal, wrong methods, 200 idle sockets
  plus a 400-request flood.
- A local mock of the exchange over real HTTP and WebSocket (its info and exchange endpoints,
  book, order and fill streams): a two-legged Cash & Carry from entry to unwind, the journal and
  both CSV exports reconciled with the mock's fills to the cent, no order and no position left.
  The mock tests open real sockets, so they count them: a desk's client holds at most 7 connections to
  the mock (3 WebSockets and at most 4 idle HTTP ones), which keeps `cargo test -p kerf --lib` at 12
  threads near 500 open files on Linux, under the usual limit of 1,024 (`mock_sockets_tests`, and a
  guard on ten accounts copying, fail when the bound is lost).
- Breakout entries: the engine (every side and direction, the confirmation, a 2-hour sleep, a
  clock set back, the cap in both order styles, partial fills, refusals, restarts), the desk core
  in paper mode (the kill switches, the dead man's switch, the guard, Max Risk at the cross,
  restarts on a real standing file next to another section, a trailing stop moving the entry's
  own stop), the mock exchange in LIVE mode (one capped IOC with the builder fee, the stop and
  take-profit for what filled, a gap past the cap, HTTP 429 and a lost answer at the cross) and
  two fuzzers with spikes, stale gaps, sleeps, clock changes, reconnects, restarts and kill
  switches: at most one order per entry, no fill beyond the cap, nothing after a cancel. The
  exchange-trigger mode has its own tests and fuzzer: the trigger rests, fires and arms the stop,
  CANCEL ALL takes it off, a guard pause pulls it, a trigger of an earlier session is followed
  after a restart, and the mock exchange in LIVE mode fires it.
- The forms added with the order tab, each as an engine test plus the desk core in paper mode,
  and where noted the mock exchange in LIVE mode: Iceberg (a fuzzer in which the exchange crosses
  post-only slices, fills them in part or in full and answers late or never: never more than one
  order on the book and never more filled than the total; `FUZZ_SCALE=50` runs 20,000 episodes;
  also on the mock exchange), Reverse (both sides, a partial close, nothing closed, lost answers,
  a refused open, dust; also on the mock exchange), Passive Chase Close, the risk plan (loss at
  the stop, lot rounding, margin and leverage checks), the stress test and the ADL index, bulk
  actions and the basket, a ladder's bounds moved, and synchronized pairs (engine tests, a share
  of the pairs fuzzer's episodes, and the mock exchange sending both legs at once).
- The recorder (`recorder_tests.rs`): trades and books come back with their coverage, a restart
  and a lost connection leave holes, the ring keeps its size and its newest records, a foreign or
  torn segment is read around, a full queue drops and counts without ever blocking, and a stress
  test of 10,000 trades a second (3 s in the normal run, `KERF_RECORD_STRESS_S=60` for 60 s).
- The window, accounts, keys and webhook. The window's pure parts (the choice of how the desk is
  shown, which addresses stay inside the window, the text of notifications) and a desk test with
  a stand-in window (critical alerts reach it, its tray can stop the desk, a second launch asks it
  to the front); the webview itself is not driven by the Rust suite. The accounts overview and
  sub-account discovery, one nonce source per signer across threads (no nonce handed out twice),
  the key store (a vault round trip, wrong passwords, keys moved out of files; the real Windows
  Credential Manager only with `KERF_TEST_OS_KEYSTORE=1`), the versions of the files, and the
  webhook (signature, window, replay, idempotency, rate, size).
- Added in 1.1.0, each against the paper engine or the local mock exchange: the fee rule for
  every combination of tier, referral and cumulative volume with the boundaries exact ($25M,
  $100M, $1B, a volume that is not a number), the `setReferrer` signature against a fixed vector
  on both networks, and mock-exchange runs of a Standard account, a Pro account under the code
  (no `builder` field), a Pro account without it, a Desk account past $1B, the apply flow with its
  refusals, and a restart from the kept numbers while the exchange fails; the Execution Leak Audit
  worked out on paper from a hand-built journal; the config-path rules on temporary folders for
  Windows, macOS and Linux layouts, and the port diagnostics; Crash Mode's detector (enter, hold,
  leave, no flapping) and the request priority (a flood of queued book updates, then CANCEL ALL);
  the `reference_move` window math and each Anti-Snipe action on the mock exchange (stops survive,
  the pause ends by itself, nothing fires with the feeds off); the intents routes and PAUSE BOTS;
  every sizing mode of the Multi-Account Desk, its group limit and a leader with three followers
  on the mock exchange; the L2 file format (round trip, truncation, version refusal, drops), the
  Zstandard encoder against the in-tree decoder and a reference implementation, the replay's
  determinism and its queue model on hand-built tapes; the fill history's paging, merge and cache
  over the mock exchange; and the breakeven preview equal to what the button sends.
- Fuzzing: mutated WebSocket frames, absurd book levels and garbage candles through the parsers;
  random hostile requests against the core between degenerate books (one-sided, crossed, empty,
  crashes); the engines against a simulated exchange with partial fills, delays, lost answers and
  rate limits; Cash & Carry episodes (spot never below zero, no reduce-only spot order, the perp
  short never above the spot bought; hedges refused, perps without a bid: the spot sold back or
  the pair failed with the exact gap, never stuck); the paper exchange; price rounding and the
  book tracker against independent models. No panic, every buffer within its bound.
- The 200,000-update soak test of the whole core (Smart Maker engines, paper fills, guard, radar,
  UI pushes) in its own test binary with a counting allocator: the heap must stay flat after
  warm-up, and the last tenth of the run may not be slower than the first.

Longer fuzz runs are set with environment variables: `KERF_FUZZ_SEEDS` and `KERF_FUZZ_STEPS`
(the core fuzzer, whose `KERF_FUZZ_SEEDS=10 KERF_FUZZ_STEPS=40000` runs ten seeds of 40,000
steps; the step count also applies to the API and module fuzzers),
`KERF_FUZZ_SEED=<hex>` (the one seed a failure names) and `KERF_FUZZ_FIRST=<n>` (start at the n-th seed, to
split a long run over processes; the core, entry and funding fuzzers),
`KERF_PAPER_FUZZ_SEEDS` and `KERF_PAPER_FUZZ_STEPS` (the paper exchange), `KERF_PX_FUZZ_CASES`
(price rounding), and `FUZZ_SCALE`, `FUZZ_FIRST_EPISODE`, `FUZZ_REPLAY`, `FUZZ_MODE` for the engine harness
(`cargo test -p hl-engines fuzz -- --nocapture` prints a summary per profile; the carry fuzzer
is `fuzz_carry_keeps_its_invariants`).

`kerf doctor --network testnet` checks 22 request formats against the real testnet API, and
`kerf doctor --network mainnet` the same 22 in the mainnet signing domain (see below).

The UI has its own 4267 tests in 391 files (`cd ui && npm test`, Node 22.18 or newer; the chart's frame-rate threshold is measured apart, alone, by `npm run test:perf`). Most are plain unit
tests of its logic: the order forms and their requests, the chart's levels, drag and indicators,
the order-flow views, drawings and alerts, the DOM ladder, the plan and the basket, the
positions table, analytics, the command palette, hotkeys and layouts, pop-outs, and Setup's
one-click onboarding against a fake wallet and a fake core. The webhook examples shown in Setup
are run for real, and the signature each puts in the request is compared with an HMAC computed
with `node:crypto`. `tests/visual.test.mjs` runs the interface itself in a headless Chrome,
Chromium or Edge (the usual places are searched, `CHROME_PATH` names another one; without a
browser these tests are skipped and say so), on the sandbox's simulated core with a fixed seed and
a clock the test moves by hand:

- layout: the four tabs at 1920x1080, 1536x864 and 1280x720, on a fresh desk and on a busy one
  (tasks, pairs, a ladder, a TWAP, stops, the guard), must show no page scroll, no card or control
  past the window or cut off, no text cut off without a tooltip, nothing outside its card and no
  two controls on top of each other; a second test breaks the page in each of these ways and
  checks that the probe reports it;
- error boundaries: a panel fed a broken message shows its own card while the rest of the desk
  works, and Try again brings it back; a failed header becomes the emergency bar, whose CANCEL
  ALL, FLATTEN ALL and QUIT ENGINE reach the core;
- FLATTEN ALL goes out when the audio device throws (the alarm is played before the request).

Five more browser tests of the same kind, each building the sandbox into a folder of its own:
the Breakout entry (arm it, drag its level, follow the card to the fill and its stop); the
positions table, the Basket, the Stress test and the DOM ladder (what is on screen and what a
click or a drag sends); the Analytics and Alerts tabs with the reference-feeds badge, the recorder
chip and the reference quotes; the command palette, the navigation hotkeys, the layouts menu and
the pop-out pages; and Setup's account overview, one-click wallet setup and webhook section.
Several of them also check that nothing overflows at the window sizes above.

The visual gate (`tests/v123-visual.test.mjs`, part of `npm test` and alone as `npm run visual`) walks the
four workspaces at four window sizes, every bottom tab, Setup, the main dialogs and menus and the
states that carry known defects, on the simulated core in headless Chrome with the clock pinned. It
fails on an overflow, a cut text, an overlap, a covered CANCEL ALL or FLATTEN ALL, a dialog that
keeps the keyboard badly and any console or page error. The defects the UI audit found and left are
listed by name in the test; the list can only shrink. Where baseline pictures exist, each scene is
also compared with its picture pixel by pixel. `npm run visual:accept` writes the baselines from the
build as it stands; they are not committed, because each system rasterises text its own way (the
desk's fonts are its own now, so the family no longer differs), and without them that layer is
skipped and says so. Guards walk the source: `v123-no-raw-colors` (every colour is a design token,
so that a theme can change the whole look), `v123-no-tiny-text` (no text under 10 px, except the
small labels the chart draws on its canvas), `v123-type-roles` (every text size is one of six
roles), `v123-control-classes` (the height of a control comes from a size class, never from a
padding), `v123-no-native-select` (the desk's own list control, never the browser's),
`v123-no-raw-checkbox` (the desk has one tick-box, `Check`: the box, its words and the whole row are
a 24 px target, never an `<input type="checkbox">` written by hand) and `v123-no-raw-switch` (a
switch is a 24 px row; a new hand-made `role="switch"` has to be listed with its reason).
`v123-control-scale` measures the real page and fails on a control, a tick-box or a switch under
24 px or a row of controls of mixed heights. `v123-action-once` (three clicks in one tick on a button
that sends a request make one request) and `v123-task-box` / `v123-task-box-steady` (the order
ticket's button and Size field whole at every height of its frame, with no task, one and four) are
measured on the real page the same way.

`tests/sandbox.test.mjs` checks the simulated core itself: the same seed gives the same market,
a carry stays hedged, a Smart Maker never fills more than its size, FLATTEN ALL leaves no order
and no position; `tests/sandbox-*.test.mjs` hold its recording, analytics and accounts answers
to the definitions of the real core. The website has 109 tests of its own (`cd website && npm run build && npm test`), among them an audit of the built site in headless Chrome: `/`, `/demo` and `/demo/` served with the headers of `_headers` (the CSP included) answer 200 and make no request to any other host, with no CSP violation and no console error. That is the build; the published pages also carry the Cloudflare Web Analytics script that Cloudflare adds, and `tests/analytics-csp.test.mjs` checks that the policy lets that one script run and report and still refuses every other host.

## Timed tests

A few tests compare a measured time with a constant: CANCEL ALL answered in under 50 ms behind 40,000 queued book updates, a chart that keeps 40 frames a second, a palette that opens in under 50 ms. On a hot or busy machine they fail without the product being any worse, so a test that uses a clock follows one of three rules.

- **A number the project states** (the 50 ms is on the site's Security page; the others are in the test names and in these docs). The constant is never changed, and it is enforced where the timing can be trusted: the Linux test machine of the gate sets `KERF_TIMED_TESTS=1`, and with it the test requires exactly the stated number. Without it the test holds the same code to the stated number times how much slower than the gate machine a fixed probe says this one is just now (a CPU-bound loop in the same process or page, taken before and after the measurement, the slower of the two counting; the chart's frame rate is held to the same share of the frame rate of the idle page), and the CANCEL ALL test says the part that does not depend on the machine by counting, not timing: the request queued right behind CANCEL ALL finds the mode's counter of handled market data at zero. Every such test prints the time it measured and the rule that judged it (`cargo test -p kerf --lib -- --nocapture cancel_all`; in the browser tests a `# ...` line of the test runner).
- **A deadline in a logic test** ("it does not wait for the other side"). Where the code under test takes a clock, the test moves it by hand: the page's `performance.now()` in `tests/v120-impact-after-lock.test.mjs` is the test's own (`installVirtualClock` in `ui/tests/timed.mjs`). Where a real socket to the local mock exchange is in the way, the bound sits between the time the right behaviour takes and the time the wrong one would, with seconds to spare on both sides, and the test says so.
- **A fuse against a hang** (a poll that gives up after 30 s, a read that is never answered). One variable moves every fuse of the workspace: `KERF_TEST_FUSE_SCALE`, a number of at least 1 (default 1), read by `test_timing::fuse` in the Rust tests, by `fuse` in `ui/tests/timed.mjs` (the browser driver's `waitFor` included) and by the one fuse of `kerf-script`.

On the gate machine: `KERF_TIMED_TESTS=1 cargo test --workspace --locked`, and `KERF_TIMED_TESTS=1 npm test` and `KERF_TIMED_TESTS=1 npm run test:perf` in `ui/`. What the relative mode proves is that the mechanism holds: a request is not queued behind market data, a chart is not slower than the same page doing nothing, a script does not stand between a person and CANCEL ALL. It does not prove the stated number; only a run with the switch does. The browser driver (`ui/tests/browser.mjs`) gives every call to the browser, and the load of every page, a limit of its own (a fuse, 180 s), tells at once when the browser or the page died, and does not wait for ever for a browser that will not leave; so a browser that stalled or was killed under load fails the test that was using it and does not stop the run (`tests/browser-driver.test.mjs`). The website's `npm test` runs four files at a time (`--test-concurrency=4`), with a limit of five minutes for any test and a forced exit at the end of the run.

## Technical benchmarks: the engine's overhead

`kerf bench` measures what the engine itself costs, on a quiet machine, three runs, the median
(v1.1.0): order signing p50 36 µs (p99 48 µs), book update to a signed `batchModify` p50 37 µs, a
Smart Maker decision p50 0.8 µs, the shield about 0.12 µs per book update and its retreat decision
p50 1.3 µs. At the median that is less than 0.04 ms on top of the network. It is the engine's
overhead, not the time an order takes to reach the exchange: in the live run of 2026-11-27 the
request log showed signing of 50-1,200 µs and an acknowledgement about a second away from that
connection ([What is and is not verified](verification.md#what-is-and-is-not-verified)).
