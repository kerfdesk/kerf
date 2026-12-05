# Third-party notices

KERF itself is source-available under the Business Source License 1.1 (BSL 1.1; Licensor: KERF; see LICENSE). This file lists the third-party software that ships inside the desk's web interface (the `ui/` bundle that is built into the binary and into the sandbox) and the packages of the desk's own window. The other Rust dependencies are listed by `Cargo.lock`.

## lightweight-charts 5.3.0

- Package: `lightweight-charts`, pinned to 5.3.0 in `ui/package.json`
- License: Apache License 2.0
- Copyright (c) 2026 TradingView, Inc.
- Source: https://github.com/tradingview/lightweight-charts
- Used for: the candle charts (candles, volume, indicator lines, panes and the time axis). The library is bundled into the page by vite: the page loads nothing from outside and makes no request to tradingview.com. The library's logo, a link to its website, is switched off; every chart carries the credit "Charts: TradingView Lightweight Charts" as plain text, with this notice in its tooltip.

The NOTICE text of the library, from the NOTICE file of its repository at tag v5.3.0 (the npm package does not carry a NOTICE file):

```
TradingView Lightweight Charts™
Copyright (c) 2025 TradingView, Inc. https://www.tradingview.com/
```

The text of the Apache License 2.0 is in `ui/node_modules/lightweight-charts/LICENSE` after `npm install` and at https://www.apache.org/licenses/LICENSE-2.0. The library's README states that it incorporates parts of tslib (BSD Zero Clause License, Copyright (c) Microsoft Corporation).

## fancy-canvas 2.1.0

- Package: `fancy-canvas`, installed as the dependency of lightweight-charts
- License: MIT, as declared in the package's `package.json` (the package carries no license file)
- Authored at TradingView, per the author field of its `package.json`
- Used for: sizing and drawing the canvases of lightweight-charts

## KERF Script in the website's `/demo` (WebAssembly)

The sandbox runs KERF Script from `ui/src/demo/scriptWasm.ts`: the engine (`crates/kerf-script`,
BSL 1.1 like the rest of KERF) built to WebAssembly by `ui/scripts/script-wasm.mjs`. The module
carries, compiled in, these Rust crates and the Rust standard library (`core`, `alloc`, `std`; MIT OR
Apache-2.0, Copyright (c) The Rust Project Developers, https://github.com/rust-lang/rust):

| Crate | Version | License | Authors | Source |
| --- | --- | --- | --- | --- |
| serde, serde_core | 1.0.229 | MIT OR Apache-2.0 | Erick Tryzelaar, David Tolnay | https://github.com/serde-rs/serde |
| serde_json | 1.0.154 | MIT OR Apache-2.0 | Erick Tryzelaar, David Tolnay | https://github.com/serde-rs/json |
| itoa | 1.0.19 | MIT OR Apache-2.0 | David Tolnay | https://github.com/dtolnay/itoa |
| zmij | 1.0.23 | MIT | David Tolnay | https://github.com/dtolnay/zmij |
| memchr | 2.8.3 | Unlicense OR MIT | Andrew Gallant, bluss | https://github.com/BurntSushi/memchr |

The same crates are in the desk's binary (listed by `Cargo.lock`). The license texts are in each
crate's source package and at the links above.
## The desk's own window (Windows and macOS builds)

Windows and macOS builds of `kerf` carry a window of their own (`crates/kerf/src/shell.rs`, the
default `native-window` feature); Linux builds show the desk in the system browser instead (see
`crates/kerf/build.rs`). The window is made of these Rust packages, pinned in `Cargo.lock`:

| Package | Version | License |
| --- | --- | --- |
| `wry` | 0.58 | Apache-2.0 OR MIT |
| `tao` | 0.38 | Apache-2.0 |
| `tray-icon` | 0.27 | MIT OR Apache-2.0 |
| `muda` (menus, through `tray-icon`) | 0.22 | Apache-2.0 OR MIT |
| `tauri-winrt-notification` (Windows) | 0.8 | MIT OR Apache-2.0 |
| `webview2-com` (Windows) | 0.39 | MIT |
| `webview2-com-sys` (Windows), vendored in `vendor/webview2-com-sys` | 0.39.1 | MIT, Copyright (c) 2021 Bill Avery (`vendor/webview2-com-sys/LICENSE-MIT`) |

The page itself is drawn by the system's webview: Microsoft Edge WebView2 Runtime on Windows,
WebKit on macOS. Neither is shipped with KERF; both are part of the operating system (the
WebView2 Runtime comes with Windows 11 and is serviced by Windows Update), and KERF only calls
them at run time.

No part of Microsoft's WebView2 SDK is in KERF. The published `webview2-com-sys` package ships the
SDK's loader (`WebView2LoaderStatic.lib`, `WebView2Loader.dll`) and links it; the workspace
replaces that package with the copy in `vendor/webview2-com-sys` (`[patch.crates-io]` in
`Cargo.toml`), which has the same generated bindings and implements the loader in Rust
(`src/loader.rs`): it reads where the installed runtime is from the registry, loads the runtime's
own `EmbeddedBrowserWebView.dll` and calls its entry point. The vendored copy contains no
binaries. The release workflow checks this on every Windows build (no file named
`WebView2Loader*` in the build, the bindings resolved from the tree, the executable naming no
`WebView2Loader`).
