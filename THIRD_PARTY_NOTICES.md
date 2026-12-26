# Third-party notices

KERF itself is source-available under the Business Source License 1.1 (BSL 1.1; Licensor: KERF; see LICENSE). This file lists the third-party software and fonts that ship inside the desk's web interface (the `ui/` bundle that is built into the binary and into the sandbox) and the packages of the desk's own window. The other Rust dependencies are listed by `Cargo.lock`.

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

## Inter and JetBrains Mono (the desk's fonts)

The desk draws its text in Inter and its numbers in JetBrains Mono, and ships both: the files are in the `ui/` bundle (built into the binary and into the sandbox) and
are served by the desk itself, so the page loads no font from outside. They are the variable fonts in the Latin and Latin Extended subsets, taken unchanged from the
npm packages `@fontsource-variable/inter` and `@fontsource-variable/jetbrains-mono` (5.3.1; the packages are not dependencies of KERF, only the four `.woff2`
files and the two licence texts were copied, to `ui/src/assets/fonts/`). Both fonts are licensed under the SIL Open Font License, Version 1.1; neither declares a
Reserved Font Name. The licence texts as the packages carry them are in `ui/src/assets/fonts/OFL-Inter.txt` and `OFL-JetBrainsMono.txt`.

| Font | Copyright | Source | Files |
| --- | --- | --- | --- |
| Inter | Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter) | https://github.com/rsms/inter | `inter-latin-wght-normal.woff2`, `inter-latin-ext-wght-normal.woff2` |
| JetBrains Mono | Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono) | https://github.com/JetBrains/JetBrainsMono | `jetbrains-mono-latin-wght-normal.woff2`, `jetbrains-mono-latin-ext-wght-normal.woff2` |

The text of the SIL Open Font License 1.1, which is the same for both fonts:

```
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

## Geologica (the typeface of KERF's name)

The name and the few headings where KERF speaks for itself are set in Geologica, one static face made from the variable font (weight 700, SHRP 100) and cut to
Latin: `ui/src/assets/fonts/geologica-700-sharp.woff2`, served by the desk itself. Copyright 2020 The Geologica Project Authors
(https://github.com/googlefonts/geologica), licensed under the SIL Open Font License, Version 1.1, whose text is above; the font declares no Reserved Font Name.
Its licence text is in `ui/src/assets/fonts/OFL-Geologica.txt`.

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

## Starter colour palettes (Setup > Appearance and `examples/themes/`)

The desk offers six colour palettes as looks. A palette is a list of colours (a table of hex values, no code), taken from the project named below and completed
with tints that `ui/scripts/derive-palettes.mjs` computes from them; where a colour had to move for readability the file `ui/src/theme/palettes.ts` says which and by
how much. The palettes are written into the person's `kerf-theme.toml` when chosen and are in `examples/themes/*.toml`. KERF's own default look is its own design and
needs no notice. All six projects publish their colours under the MIT licence:

| Palette | Author | Source | Licence and copyright |
| --- | --- | --- | --- |
| Catppuccin Mocha | Catppuccin | https://github.com/catppuccin/catppuccin (colours: https://github.com/catppuccin/palette) | MIT, Copyright (c) 2021 Catppuccin |
| Tokyo Night | Enkia | https://github.com/tokyo-night/tokyo-night-vscode-theme | MIT, Copyright (c) 2018-present Enkia |
| Gruvbox Dark | Pavel Pertsev (morhetz) | https://github.com/morhetz/gruvbox | MIT (MIT/X11), as stated in the project's README and `package.json`; the repository has no licence file and names no copyright year |
| Nord | Sven Greb | https://github.com/nordtheme/nord | MIT, Copyright (c) 2016-present Sven Greb <development@svengreb.de> (https://www.svengreb.de) |
| Rose Pine | Rosé Pine | https://github.com/rose-pine/rose-pine-theme (colours: https://github.com/rose-pine/palette) | MIT, Copyright (c) 2023 Rosé Pine |
| Dracula | Dracula Theme | https://github.com/dracula/dracula-theme | MIT, Copyright (c) 2023 Dracula Theme |

The names are those the projects give their palettes; KERF is not affiliated with any of them. The permission notice below is the one each of the six projects ships
(the copyright line of each is in the table above):

```
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
