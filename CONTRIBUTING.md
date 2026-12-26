# Contributing to KERF

KERF trades real accounts. A change is accepted when it is small, tested and leaves the trust
model of [docs/trust-model.md](docs/trust-model.md) as it is.

## Build

Requirements: Rust (stable) and Node.js 20 or newer. The UI and website tests need Node 22.18 or
newer; CI runs them on Node 22. The locked dependencies declare Rust 1.88 as their minimum (1.92 with the desk's own window, on Windows and macOS); CI
builds with the current stable only, and older toolchains are not tested.

The web UI is compiled into the binary, so it is built first. The scripts do both steps:

```sh
# Windows (PowerShell 5.1 or 7)
./scripts/build.ps1          # target/release/kerf.exe and kerf-cli.exe (the console version)

# Linux, macOS
./scripts/build.sh           # target/release/kerf
```

By hand:

```sh
cd ui && npm ci && npm run build && cd ..
cargo build --release --locked -p kerf
```

`cargo build` without a built UI still compiles: `crates/kerf/build.rs` writes a placeholder page
into `ui/dist`.

### Windows without the Visual Studio C++ Build Tools

`scripts/build.ps1` uses the default toolchain when it finds the MSVC linker. Otherwise it
installs and uses `stable-x86_64-pc-windows-gnullvm`, which links with the LLD inside the Rust
toolchain (`.cargo/config.toml`) and needs no administrator rights. The same by hand:

```powershell
rustup toolchain install stable-x86_64-pc-windows-gnullvm --profile minimal
cargo +stable-x86_64-pc-windows-gnullvm build --release --locked -p kerf
```

Add `+stable-x86_64-pc-windows-gnullvm` to every `cargo` command below. Run `cargo` from
PowerShell, not Git Bash: Git Bash puts a different `link.exe` on the PATH.

### Linux and macOS

The default TLS backend is the operating system's (OpenSSL on Linux, which needs its development
headers and `pkg-config`; Secure Transport on macOS). `--no-default-features --features rustls`
selects rustls instead.

### Release checks

`./scripts/build.ps1 -Strict` and `./scripts/build.sh --strict` build what the release workflow
builds: no developer features, the builder address and the repository checked in the source and
then asked from the binary (`kerf build-info`). `-SelfTest` / `--self-test` proves that a release
build without a valid builder address is refused by the compiler.

`node scripts/release-check.mjs [<folder or archive>...]` checks the published texts (the tree, or
the release archives with the strings of their binaries): no Cyrillic, no transliteration, the MCP
client named neutrally, and the screens named as the desk shows them. A name the desk no longer has
is listed in `RETIRED` with what stands there now, and every list of Review's and Automation's pages
must name each page by its label in `ui/src/deskShell.ts`. On the tree it also holds the left of the
desk bar (the mark, the wordmark, the four modes) and the bar's padding to the window's width alone:
no `fit-N` level of `ui/src/headerFit.ts` reaches them, so a press on a mode never moves the modes.
`ui/tests/release-texts.test.mjs` runs it on the tree.

## Run a developer build

```sh
cargo run -p kerf --bin kerf-cli -- run --network testnet --paper
```

Paper mode sends nothing to the exchange. One desk runs per config folder: for a second desk use
its own folder and port (`--config <dir>/kerf.toml --bind 127.0.0.1:8788`). For UI work,
`cd ui && npm run dev` serves the UI with hot reload on port 5173 and proxies `/api` and `/ws` to
the desk on 8787; only debug builds accept that origin.

## Test

All of these must pass before a pull request. CI ([`ci.yml`](.github/workflows/ci.yml)) runs the
same commands.

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked

cd ui && npm ci && npm test && npm run build && cd ..
cd website && npm ci && npm run build && npm test && cd ..
```

- `cargo test` includes the regression tests, the fuzzers at their default size, the mock
  exchange and the 200,000-update soak test (`crates/kerf/tests/soak.rs`). The release workflow
  runs the suite with `--release` too; do the same for a change to an engine or the core.
- Longer fuzz runs: `KERF_FUZZ_SEEDS`, `KERF_FUZZ_STEPS`, `KERF_PAPER_FUZZ_SEEDS`,
  `KERF_PAPER_FUZZ_STEPS`, `KERF_PX_FUZZ_CASES`, and `FUZZ_SCALE`, `FUZZ_REPLAY`, `FUZZ_MODE` for
  the engine harness (`cargo test -p hl-engines fuzz -- --nocapture`). See [docs/testing.md](docs/testing.md).
- `cd ui && npm run test:perf` measures the chart's frame rate against its threshold (40 frames a
  second with the overlays on). Run it alone, on a machine doing nothing else: inside the full
  suite, with six test files at once, the number says how busy the machine is. `npm test` keeps
  the functional half of that test.
- The UI tests are plain `node --test`. `ui/tests/visual.test.mjs` drives a headless Chrome,
  Chromium or Edge; `CHROME_PATH` names another browser. Without a browser these tests are
  skipped and say so. A layout or error-boundary change must be run with one.
- The website tests check what the build left in `website/dist`, so the build comes first.
- No test places an order on Hyperliquid. Live paths run against the local mock exchange
  (`crates/kerf/src/mock_exchange.rs`). `kerf doctor` talks to the real API with a throw-away key
  and places nothing; `kerf verify-builder` places real testnet orders and is not part of any
  test run.

## Pull requests

- One change per pull request. A refactoring and a behavior change go in separate ones.
- A fix comes with a regression test that fails without it. Name tests after the behavior
  (`torn_journal_line_is_skipped`).
- No new network hosts. `kerf.exe` opens outgoing connections only to the hosts of the
  allow-list in `crates/hl-core/src/endpoints.rs` (`api.hyperliquid.xyz`,
  `api.hyperliquid-testnet.xyz`) and to what the person switches on (the read-only reference feeds, the
  Top traders file, read endpoints of their own); the list and its
  tests stay as they are.
- No new dependency (Cargo or npm) without a reason stated in the pull request. Commit the
  updated lock file: every build uses `--locked` and `npm ci`.
- The fee path:
  - orders reach the exchange only as a `CertifiedOrderBatch` of `FeeStampedOrder`s;
  - the builder code is attached in one place, `crates/hl-core/src/builder.rs`;
  - a release build has no way to zero the fee or change the builder address, and
    `.github/workflows/release.yml` enables no developer feature (its one feature is `rustls`, for Linux);
  - the developer features (`dev-allow-empty-builder`, `dev-custom-builder`) stay out of
    release builds.
- Signing stays in `crates/hl-core/src/signing.rs`, without I/O, and keeps reproducing the
  official SDK's test vectors.
- The engines in `crates/hl-engines` stay pure state machines: no I/O, no clock, no keys.
- Comments say why (an exchange quirk, an invariant, a race), not what the code does.
- A change in behavior updates the documents that describe it: `README.md`, `CHANGELOG.md`, the
  documents of `docs/` (`docs/README.md` is their index), `docs/extensions.md` and `docs/openapi.yaml` for the automation API, `docs/api-spec.md` for
  anything learned about the Hyperliquid API.
- A commit that changes only the site (`website/`) carries `[skip actions]` in its message, which only
  GitHub Actions honours; never `[skip ci]` or `[ci skip]`, which also stops Cloudflare Pages from
  deploying the site ([website/README.md](website/README.md)).
- Never commit `kerf.toml`, a `*.key`, `*.token` or `*.secret` file, a journal or a log.

Contributions are accepted under the project's license, the Business Source License 1.1
(BSL 1.1, source-available; Licensor: KERF; see [LICENSE](LICENSE)). A modified build must take
another name ([TRADEMARK.md](TRADEMARK.md)); what it may be used for is set by the license.

## Reporting

Bugs: the bug form, <https://github.com/kerfdesk/kerf/issues/new?template=bug_report.yml> (a
GitHub Issue Form, `.github/ISSUE_TEMPLATE/bug_report.yml`; "Report bug" in the desk's Help
dialog, in Setup and on the demo's strip opens it with the version and the mode filled in, and
"Copy diagnostics" next to it copies a sanitized report to paste in). Never paste a key, a token,
the `/?k=` link or a wallet address. Feature requests: <https://github.com/kerfdesk/kerf/issues>.
Vulnerabilities: privately, as [SECURITY.md](SECURITY.md) describes.
