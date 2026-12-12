# KERF - Microstructure Execution Desk

<img src="docs/kerf-icon-128.png" width="64" height="64" align="right" alt="KERF">

KERF is a local, non-custodial execution desk for Hyperliquid: perps, HIP-3 markets (stocks, indices, commodities) and spot pairs. It is a single binary: a native Rust execution core that serves its own web UI on `http://127.0.0.1:8787` and shows it in a window of its own (Windows and macOS builds; a lightweight native WebView) or in your browser.

https://github.com/user-attachments/assets/21e9b8fc-86d8-4d83-8d22-f9320ab22893

*42s look at 1.2.3 (paper mode on live mainnet data): an AI agent proposes, you confirm → six palettes and the illustrated Theme Pack → CANCEL ALL / FLATTEN ALL → order-flow footprint → how it's checked. Try it in the browser with no wallet at kerfdesk.app/demo.*

## Download

Get the archive for your system from the [latest release](https://github.com/kerfdesk/kerf/releases/latest):

| System | Archive |
| --- | --- |
| Windows 10 / 11, 64-bit | `kerf-v<version>-windows-x64.zip` |
| macOS, Apple silicon only (there is no Intel build) | `kerf-v<version>-macos-arm64.tar.gz` |
| Linux, x86-64 | `kerf-v<version>-linux-x64.tar.gz` |

Each release also has `SHA256SUMS.txt` and a build attestation for every archive. The source is BSL 1.1 (source-available): to trust no binary at all, build it yourself ([docs/build.md](docs/build.md)).

## Check it in 30 seconds

Put the archive and `SHA256SUMS.txt` in one folder and run:

```sh
sha256sum -c SHA256SUMS.txt --ignore-missing        # macOS: shasum -a 256 -c SHA256SUMS.txt --ignore-missing
gh attestation verify <the archive> --repo kerfdesk/kerf
```

On Windows, `(Get-FileHash .\<the archive>).Hash` must equal the archive's line in `SHA256SUMS.txt`. The first check says the file is the one the release lists; the second says GitHub built it from a public commit of this repository, not someone's laptop.

## Install without the browser warning

The binaries are not code-signed. The "Windows protected your PC" and "Open File - Security Warning" screens and macOS Gatekeeper warn about files that a browser downloaded. A file fetched from the command line carries no such mark, so the system says nothing. What gives trust is the hash and the attestation above, not the absence of the warning. Each line below downloads, compares or unpacks; nothing is fetched and run.

Windows, in PowerShell:

```powershell
$v = (Invoke-RestMethod https://api.github.com/repos/kerfdesk/kerf/releases/latest).tag_name; $z = "kerf-$v-windows-x64.zip"
foreach ($f in $z, "SHA256SUMS.txt") { Invoke-WebRequest "https://github.com/kerfdesk/kerf/releases/download/$v/$f" -OutFile $f }
if ((Get-FileHash $z).Hash -eq (Select-String $z SHA256SUMS.txt).Line.Split(" ")[0]) { Expand-Archive $z . } else { "HASH DIFFERS: do not open it" }
```

Then double-click `kerf-<version>-windows-x64\kerf.exe`.

Linux and macOS, in a terminal (macOS: `macos-arm64` in the name and `shasum -a 256 -c` in place of `sha256sum -c`):

```sh
v=$(curl -sL -o /dev/null -w '%{url_effective}' https://github.com/kerfdesk/kerf/releases/latest); v=${v##*/}
f=kerf-$v-linux-x64.tar.gz; b=https://github.com/kerfdesk/kerf/releases/download/$v
curl -LO $b/$f -O $b/SHA256SUMS.txt && sha256sum -c SHA256SUMS.txt --ignore-missing && tar -xzf $f
```

Then `cd kerf-$v-linux-x64 && ./kerf`.

If you downloaded in a browser, the warning comes up at the first start. On Windows press Run in "Open File - Security Warning" (Publisher: Unknown Publisher), or More info, then Run anyway, on the blue screen. On macOS press Open Anyway in System Settings -> Privacy & Security, or open the file from its context menu, or run `xattr -d com.apple.quarantine ./kerf` in Terminal; these macOS steps are not verified on a live Mac. Linux shows no warning. Details for each system: [docs/getting-started.md](docs/getting-started.md).

## Start

Double-click `kerf.exe` on Windows, or run `./kerf` on macOS and Linux. KERF starts in PAPER mode on mainnet market data: the engines run for real on live prices, their orders are answered by a local simulator, and nothing is sent to Hyperliquid until you switch to LIVE. There is no account, wallet or key at this point. The first start shows the live PAPER desk at once, on BTC, in the CLEAN workspace, with no dialog over it. The desk opens in a window of its own on Windows and macOS, and in your browser on Linux. On a Linux machine with no desktop, run `kerf run --headless`, then `kerf attach --print` prints the link. Settings and logs are in `%APPDATA%\kerf`, `~/Library/Application Support/kerf` or `~/.config/kerf`. To look before you download anything, the sandbox at [kerfdesk.app/demo](https://kerfdesk.app/demo) runs the same interface on a simulated market.

## The first 5 minutes

1. Place a paper order. The market search finds every class (perps, HIP-3 markets, spot pairs). One click on the big BUY or SELL button of the order entry starts a Smart Maker order: post-only, it follows the touch and never crosses the spread. Watch it fill, close half of the position in Positions, and use Flatten all to close everything. CANCEL ALL (`Ctrl+Shift+X`) is always in the header. The paper simulator joins the back of the queue and fills on real trade prints, but models neither latency nor market impact: it shows the mechanics, not a performance forecast.
2. Arrange the screen. Four workspaces are built in (`CLASSIC`, `CLEAN`, `SCALPER`, `ORDERFLOW`); drag a panel by its header to split the screen or join a tab, and `Save Layout As...` keeps any arrangement (`Alt+L`). A layouts file holds the arrangement only, never an account, an address, a key or a balance. The order book's OBI and VPIN readouts and the reference quotes are behind `Pro metrics` in Setup -> Workspace (on for a desk that was used before, off in a new settings folder).
3. Pick a look. Setup -> Workspace -> Appearance lists six palettes (Catppuccin Mocha, Tokyo Night, Gruvbox Dark, Nord, Rose Pine, Dracula). Three illustrated themes, Sakura Day, Night Cat and Unbothered, are a free download: `KERF-Theme-Pack.zip` in the [1.2.3 release](https://github.com/kerfdesk/kerf/releases/tag/v1.2.3) (CC0-1.0). Copy a theme's two files into the folder that holds your `kerf.toml`; the desk repaints within a second, no restart. A text file, `kerf-theme.toml`, changes any colour ([docs/themes.md](docs/themes.md)).
4. Show the screen safely. Share mode (`Alt+V`, or the first row of Desk Health) hides addresses, account names, file paths and, by default, balances, P&L and sizes, so the desk can be recorded or streamed. It is not remembered: the next start is off.
5. Learn the keys. `?` lists every hotkey, `Ctrl+K` opens the command palette and `Ctrl+,` opens Setup. The execution hotkeys are off until you switch them on.

## Going LIVE safely

- Orders are signed by a trade-only agent key, made on your machine and approved once by your account in your wallet. It is kept in the system's credential store or an encrypted vault. It can place and cancel orders and it cannot withdraw. A stolen agent key is still dangerous: an attacker could drain the deposit through trades on illiquid markets. Start with an isolated sub-account of $50 to $200.
- Test on testnet first: `kerf run --network testnet`, testnet USDC from the faucet at app.hyperliquid-testnet.xyz/drip, and `kerf verify-builder --network testnet` before the first order. While a wallet or the trading agent is missing, the LIVE button in the header opens the Connect Wallet wizard; its last step has a Go LIVE button.
- Live trading on mainnet stays locked until you unlock it in the last step of the Connect Wallet window, which the header's LIVE opens: your account and limits, two ticks and the word `LIVE`. `Lock to PAPER` closes it again in one click.
- What was run with real orders, and what was not, is listed in [docs/verification.md](docs/verification.md). The steps are in [docs/getting-started.md](docs/getting-started.md).

## Connect your AI

KERF has a local MCP server, off until you switch it on. In Desk Health, `Connect your AI` takes two steps on a PAPER desk: press `Turn on` and copy the block into your assistant; the connection test then runs by itself. `Turn on` switches on the server and `May propose orders` together; a LIVE desk keeps them as two separate switches. With the server alone the assistant only reads the desk: the order book's microstructure, the recorded order flow, the journal, the portfolio's risk. With `May propose orders` on, it can also propose one order at a time, with a reason. An agent can only propose; a person confirms on the desk. A proposal waits on the desk, `Ctrl+Alt+O` confirms and `Ctrl+Alt+I` rejects, and nothing goes to the exchange before you confirm. No MCP token reaches the confirm. Limits that only the desk's page can change: $100 per proposal, $500 per hour, 10 waiting. In PAPER an auto-confirm switch lets an agent run with nothing at risk; in LIVE nothing is confirmed by itself. An agent can also propose a theme or a layout for the desk; you preview and apply it, and it is never an order. An agent that is persuasive or wrong can still ask for a bad order that fits the limits, so read what you confirm. See [Agent proposals](docs/features.md#agent-proposals-the-agent-scorecard-and-connect-your-ai).

## Fees and trust

The fee is a Hyperliquid builder fee on filled notional, by your account's 14-day volume: 0.5 bps (0.2 bps on HIP-3 growth-mode markets) below $25M, 0.2 bps from $25M, 0.1 bps from $100M, and 0.0 bps from $25M for an account that joined through KERF's referral code (`KERF`) until its cumulative volume reaches $1B. No subscription. Details: [docs/fees.md](docs/fees.md).

- KERF talks to `api.hyperliquid.xyz` and `api.hyperliquid-testnet.xyz` only: every outgoing address is checked against these two. No telemetry, no update check. Read-only public quotes from Binance, Bybit, OKX and Coinbase, and Top traders (one public file of Hyperliquid's leaderboard from `stats-data.hyperliquid.xyz`), are off until you turn them on.
- Your main key stays in your wallet. The agent key cannot withdraw (see above), and a release build has no setting that changes the fee or the builder address.
- All of it, signing code and fee path included, is in this repository: read it, build it, compare checksums.

More in [docs/trust-model.md](docs/trust-model.md) and [SECURITY.md](SECURITY.md).

## Links

- [Documentation](docs/README.md): commands, hotkeys, workspaces, features, safety, fees, the API and the build.
- [CHANGELOG.md](CHANGELOG.md), [SECURITY.md](SECURITY.md) (threat model, reporting, verifying a download), [CONTRIBUTING.md](CONTRIBUTING.md).

## License

KERF is source-available under the Business Source License 1.1 (BSL 1.1). All of it, the signing
code, the fee path and the engines included, is in this repository, so anyone can read what runs
next to their trading account, build it themselves and compare checksums. What you may do with
the code is set by the license text, not by this README. The name "KERF", the logo and the
official builds stay with the project ([TRADEMARK.md](TRADEMARK.md)): a modified build, especially
one with another fee model, must carry another name and cannot pass itself off as KERF. How the
official builds are funded: [Fee transparency](docs/fees.md#fee-transparency).
