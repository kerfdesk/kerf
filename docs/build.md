# Build

Requirements: Rust (stable) and Node.js 20+. [CONTRIBUTING.md](../CONTRIBUTING.md) has the details.

```sh
# Windows (PowerShell 5.1 or 7), with or without the Visual Studio C++ Build Tools
./scripts/build.ps1          # target/release/kerf.exe (icon embedded) and kerf.com
./scripts/build.ps1 -Strict  # exactly what the release workflow builds (no developer features)

# Linux / macOS
./scripts/build.sh           # target/release/kerf      (--strict: as the release workflow)
```

The source tree carries the publisher's builder address and repository, so both scripts make a
release build. A fork that empties `DEFAULT_BUILDER_ADDRESS` gets a local test build from them
(feature `dev-allow-empty-builder`: no builder code on orders, "local test build" in Setup and in
`kerf build-info`, not for distribution); `-Strict` refuses to build without a valid address, and
so does the compiler. `-SelfTest` proves that refusal without building anything for real.

Reproducible Linux build, in a pinned container, with nothing to install but Docker:

```sh
docker build -f Dockerfile.headless -o out .   # out/kerf and out/kerf.sha256
```

The same commit and the same base images give the same bytes, so you can compare the SHA-256 with a
second build of your own. The binaries of the GitHub release and of Windows and macOS are built
and signed another way and are not expected to match it. What is and is not deterministic, and how
to run the result headless on a VPS over an SSH tunnel: [docs/reproducible-build.md](reproducible-build.md).

<details>
<summary>Windows without the MSVC linker</summary>

`scripts/build.ps1` falls back to the `x86_64-pc-windows-gnullvm` toolchain, which links with the
LLD that ships inside Rust (configured in `.cargo/config.toml`) and needs no administrator rights:

```powershell
rustup toolchain install stable-x86_64-pc-windows-gnullvm --profile minimal
cargo +stable-x86_64-pc-windows-gnullvm build --release --locked -p kerf
```

Run `cargo` from PowerShell, not Git Bash: Git Bash puts a different `link.exe` on the PATH. The
icon and version information are written into a `.res` file by `crates/kerf/build.rs`, so no
resource compiler is needed.

The desk's own window is compiled in for every Windows and macOS target (the default
`native-window` feature, `crates/kerf/build.rs`), the gnullvm build included: the WebView2
bindings come from `vendor/webview2-com-sys`, whose loader finds the WebView2 Runtime installed in
Windows at run time, so the executable needs no DLL beside it and links no part of Microsoft's
WebView2 SDK (see THIRD_PARTY_NOTICES.md). The browser-only binary (`kerf build-info` prints
`window=browser`):

```powershell
cargo +stable-x86_64-pc-windows-gnullvm build --release --locked -p kerf --no-default-features --features native-tls
```
</details>

Linux builds never include the window, so they need no GTK or WebKit libraries. On a machine with
a Secret Service the agent key goes there through `secret-tool` (libsecret); without one, set
`KERF_VAULT_PASSWORD` (see [Trust model](trust-model.md#trust-model)).
