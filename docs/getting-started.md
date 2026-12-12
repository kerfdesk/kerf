# Getting started

Starting the desk, looking at it with no funds and no keys, and going live on testnet. The short version is in the [README](../README.md); this is the full text.

## Download, check and install

The archives are on <https://github.com/kerfdesk/kerf/releases/latest>: `kerf-<version>-windows-x64.zip`,
`kerf-<version>-macos-arm64.tar.gz` (Apple silicon only: there is no Intel build) and
`kerf-<version>-linux-x64.tar.gz`, next to `SHA256SUMS.txt`. Each archive holds a folder with the
program, this documentation, the licence and `kerf.example.toml`. KERF opens in PAPER mode on live
mainnet data, and nothing is sent to the exchange until you switch to LIVE.

The binaries are not code-signed. The Windows files carry no Authenticode signature, and the macOS file is
neither signed with a Developer ID nor notarised. A system that puts a mark on what a browser downloaded
will warn about them. What shows that a file is the one this project built is the checksum and the
attestation below, not the absence of a warning.

### Check a download

```sh
sha256sum -c SHA256SUMS.txt --ignore-missing      # Linux, Git Bash
shasum -a 256 -c SHA256SUMS.txt --ignore-missing  # macOS
gh attestation verify <the archive> --repo kerfdesk/kerf
```

On Windows, `(Get-FileHash .\<the archive> -Algorithm SHA256).Hash` must equal the line of the archive in
`SHA256SUMS.txt`. The first command says the file is the one the release lists. The second says GitHub
built it, from a public commit of this repository, and not someone's laptop. Both are explained, with
`kerf build-info`, in [SECURITY.md](../SECURITY.md#verifying-a-download).

### Install from the command line

A file fetched from a command line carries no "downloaded from the internet" mark, so the system does not
warn about it. That is no proof of anything: the hash is the check, and the lines below make it before
the archive is opened. Nothing is fetched and run: each line downloads, compares or unpacks.

Windows, in PowerShell (5.1 or 7); checked against the v1.2.2 release, where the hash compared `True`
and neither the zip nor the extracted `kerf.exe` carried a `Zone.Identifier` mark:

```powershell
$v = (Invoke-RestMethod https://api.github.com/repos/kerfdesk/kerf/releases/latest).tag_name; $z = "kerf-$v-windows-x64.zip"
foreach ($f in $z, "SHA256SUMS.txt") { Invoke-WebRequest "https://github.com/kerfdesk/kerf/releases/download/$v/$f" -OutFile $f }
(Get-FileHash $z).Hash -eq (Select-String $z SHA256SUMS.txt).Line.Split(" ")[0]   # must print True
Expand-Archive $z -DestinationPath .   # then double-click kerf-$v-windows-x64\kerf.exe
```

Linux:

```sh
v=$(curl -sL -o /dev/null -w '%{url_effective}' https://github.com/kerfdesk/kerf/releases/latest); v=${v##*/}
f=kerf-$v-linux-x64.tar.gz; base=https://github.com/kerfdesk/kerf/releases/download/$v
curl -LO $base/$f -O $base/SHA256SUMS.txt
sha256sum -c SHA256SUMS.txt --ignore-missing    # must say OK
tar -xzf $f && cd kerf-$v-linux-x64 && ./kerf
```

macOS (Apple silicon): the same, with `macos-arm64` in the name and `shasum -a 256 -c SHA256SUMS.txt
--ignore-missing` in place of `sha256sum -c`. A file made by `curl` carries no quarantine mark, so
Gatekeeper does not block the first start. Not verified on a live Mac.

### Install from a browser download

A browser marks the file it saves, and the system warns on its first start.

- Windows. Extract the zip first (right-click, Extract All; do not start the program from inside the zip),
  then double-click `kerf.exe`. Windows shows the classic dialog "Open File - Security Warning": "The
  publisher could not be verified. Are you sure you want to run this software?", Publisher: Unknown
  Publisher, with Run and Cancel. Press Run. On a default Windows 11 an unsigned program that few people
  have downloaded may get the blue "Windows protected your PC" screen instead: press More info, then Run
  anyway. Both mean that the file has no digital signature. The dialog was seen on the v1.2.2 release; the
  blue screen was not reproduced.
- macOS. Gatekeeper blocks a downloaded program that is not notarised. Either open System Settings ->
  Privacy & Security, find the message about `kerf` and press Open Anyway; or open the file from its
  context menu (Control-click -> Open; newer versions of macOS no longer let this skip the block); or, in
  Terminal, in the extracted folder, `xattr -d com.apple.quarantine ./kerf` and then `./kerf`. None of the
  three is verified on a live Mac.
- Linux. Nothing marks the file. Extract the archive, `chmod +x kerf` if the mode was lost, run `./kerf`.

### What the first start shows, per system

- Windows. A double-click starts KERF with no console window; the desk opens in a window of its own (the
  system WebView2). If the WebView2 runtime is missing or broken, the desk opens in the browser and says
  so. A second double-click brings the first window to the front. `kerf` typed in a terminal runs
  `kerf.com`, the console version beside `kerf.exe`. Settings and logs: `%APPDATA%\kerf`.
- macOS (Apple silicon). The desk opens in a window of its own with a tray icon. The program is a bare
  executable and not an app bundle: started from Finder it runs in a Terminal window that shows the start
  banner with the sign-in link and stays open behind the desk. Quit with QUIT ENGINE in the desk or Ctrl+C
  in that Terminal window; closing the Terminal window ends the desk at once, without the clean stop (in
  PAPER nothing is at risk). Not verified on a live Mac. Settings and logs:
  `~/Library/Application Support/kerf`.
- Linux (x86-64). `./kerf` prints the start banner with the address of the desk
  (`http://127.0.0.1:8787/?k=<secret>`), then opens the default browser on it, signed in. With no desktop
  (a server, a minimal system) nothing opens and nothing is said: the printed address is the way in. On
  such a machine start `./kerf run --headless` and read the link with `./kerf attach --print` (the desk
  listens on 127.0.0.1 only: from another computer use an SSH tunnel, see
  [reproducible-build.md](reproducible-build.md)). Settings and logs: `~/.config/kerf`.

## Start

On Windows, double-click `kerf.exe`. The start is in paper mode on mainnet market data and opens the
desk in a window of its own, whatever network the header was last switched to (`--network testnet`
gives paper on testnet for one run; switching the header in a running desk works for that session).
A first start (no account, no agent key, a desk never welcomed before) shows the live PAPER desk at
once, with no dialog over it. When nothing of yours is saved yet it opens in the CLEAN workspace (the
chart large, the order entry, the book and positions); a saved screen is never touched, and the lime CONNECT
WALLET chip in the top bar is the way in to a wallet. The desk opens on BTC; with no BTC listed it
takes ETH, then `xyz:NVDA` and `xyz:XYZ100`. It never changes a market you picked. At the start only,
once, a desk whose start market is not BTC and has no two-sided book or no candles opens BTC instead
and says why in the execution log and `kerf.log`.
There is no console window; the log goes to `kerf.log` next to the config. Quit engine (header or
Setup) stops every task, disarms the dead man's switch and exits. A browser tab left open shows
"KERF engine stopped" and comes back by itself when KERF runs again and the tab is returned to
(or with its Reconnect button).

The window is the system webview (WebView2 on Windows, WebKit on macOS) in the Windows and macOS
builds; the Linux build shows the desk in the
system browser, so it needs no GTK or WebKit and runs on a server too. `kerf build-info` prints
`window=native` or `window=browser` for the binary in hand. `--browser` shows the desk in the
browser for one run and `mode = "browser"` under `[window]` in `kerf.toml` always does;
`--headless` shows nothing (see below). Closing the window does not stop the desk: it works on in
the tray, and the first time a notification says so. The tray menu has Show KERF, Open in browser,
Cancel all orders and Quit KERF (the same as Quit engine). With `close_to_tray = false` closing
the window quits. If KERF is already running, a second double-click brings its window to the
front. More on the window under [Desk controls](features.md#desk-controls).

One desk runs per config folder (the folder of the `kerf.toml` in use), whatever its port: its log,
journals, `kerf.network` and session file live there. Starting KERF again on the same folder, by a
double-click or with `kerf run` on any port, starts no second desk: it says `KERF is already
running on port 8787 (PID 1234)` (in a message box for `kerf.exe`), shows the running desk (its
window comes to the front; a desk shown in a browser is opened there) and exits, writing nothing in
the folder. If no desk answers at that address, or another
program holds `kerf.lock`, it opens nothing, says so and exits with an error. A desk with its config in another folder runs
alongside, for example a second paper desk with `--config D:\desk-paper\kerf.toml --bind
127.0.0.1:8788`. When the port itself is taken, KERF waits up to two seconds for a desk that is
quitting or a socket that has just closed, then says who holds it (a KERF desk of another config
folder, with where to reach it and QUIT ENGINE, or another program, with the `netstat` or `lsof`
line that finds it) and how to start on another port, and exits without opening anything. The
running desk holds `kerf.lock` in its folder. The system lets go of it when
the process ends, however it ends, so a desk that crashed never blocks the next start (the PID in
the file is only for the message). The commands that serve no desk (`doctor`, `bench`,
`build-info`, `scan`, `verify-builder`, `mainnet-live status`) work next to a running desk. `init`,
`agent-new` and `mainnet-live unlock | lock`, which write into the folder, are refused while a desk
runs there, with the same message (do it in the desk's Setup, or quit the desk first).

The window and the browser are signed in by the link KERF opens at start
(`http://127.0.0.1:8787/?k=<secret>`, also printed on the console). Opened by hand,
`http://127.0.0.1:8787` shows a page asking you to start kerf.exe again, which opens the desk
signed in. With `--headless` (`--no-open` is its older, hidden name) or `open_browser = false`,
nothing is opened and `kerf.exe` writes the link to `kerf.log` instead; a second launch still
shows the desk unless it is given `--headless`.

Every subcommand works from the command line. On Windows type `kerf` in a terminal: that runs
`kerf.com`, the console version shipped next to `kerf.exe` (Windows tries `.COM` before `.EXE`).

```sh
kerf run --network testnet          # or: --network mainnet --paper, --live, --browser, --headless
kerf doctor --network testnet       # check every request format against the real testnet API
kerf doctor --network mainnet       # the same check in the mainnet signing domain (nothing is placed)
```

A desk with no window, for a server or for bots, is `kerf run --headless --api --paper`: no window
and no browser, and while no page is attached the core builds nothing for one (no state, book,
tape, chart or radar push). `--api` switches the automation API on for that run and `--mcp-server`
the MCP server; the start banner says where the desk listens, the mode, the network and where the
token files are (never a token). `kerf attach` opens a page on the running desk, signed in
(`kerf attach --print` only prints the link). See [Headless desk, bots and intents](features.md#headless-desk-bots-and-intents).

Configuration lives in `kerf.toml` (see [`kerf.example.toml`](../kerf.example.toml)). Which file is
used, and so the folder every other file of the desk lives in, is decided in this order:
`--config <file>`; the `KERF_CONFIG` variable; a `kerf.toml` (or the older `hl-edge.toml`) that
already sits next to the executable (portable mode, only when that folder is no system or
program folder and a file can really be written there); otherwise your user folder,
`%APPDATA%\kerf` on Windows, `~/Library/Application Support/kerf` on macOS,
`$XDG_CONFIG_HOME/kerf` or `~/.config/kerf` elsewhere, made at the first start. The working
directory is never searched: a shortcut that starts in `C:\Windows\System32` keeps its files in
the user folder, and a `kerf.toml` found in the working directory that is not the one in use is
named once in the log. A config in a program folder is not used in place: it is copied once into
the user folder when that has none yet, and key files (`*agent*.key`, `kerf-keys.vault`) are never
copied - the log names them. An older
`hl-edge.toml` and `agent-<network>.key` are still read; the config is saved again as `kerf.toml`,
and a key file of an older version moves into the credential store at start. `kerf.toml` and the
files next to it carry a `schema_version`. A `kerf.toml` that cannot be used is set aside as
`kerf.toml.bad-<ms>` and the desk starts on the defaults, in paper, with a critical alert; one
written by a newer KERF is read as far as it is understood, never written over, and keeps LIVE
off.

On Linux and macOS `kill -HUP <pid>` (a service manager's `ExecReload=/bin/kill -HUP $MAINPID`)
makes the running desk read `kerf-theme.toml` and `kerf.toml` again, without a restart. It takes up
what Setup also changes in the running desk - Keep Awake, the system notifications, the Guard's
settings, and a recording size that does not drop recorded history - and leaves everything else as
it is: the log names each key it leaves alone, with the reason (the address the desk listens on, the
network, PAPER or LIVE, the mainnet LIVE latch, accounts and keys, the builder, the markets to load,
the order expiry, what the window does; they need a restart or a switch in the desk). The two
switches that let the desk read from an outside host, the reference feeds and Top traders, are taken
up only when they go off: a file that turns one on is not the consent the desk asks for in Setup, so
the log names it ("needs your consent: switch it on in Setup ... or restart the desk") and nothing
new is read. Every key and what a reload does with it is in
[Commands](commands.md#reloading-kerftoml-with-sighup). The file is only read, never written, and a
file that cannot be read changes nothing. A signal never switches
PAPER and LIVE and never changes the network. A desk started in a terminal that has since gone (a
closed window, a dropped ssh session) takes the signal as the hangup it always was and stops the way
`Ctrl+C` stops it. Windows has no such signal: the theme is looked at every second there, and the
rest of `kerf.toml` is read at the start.

## Try it in two minutes (no funds, no keys)

Double-click `kerf.exe` (or run `kerf run --network mainnet --paper`). The engines run for real on
live mainnet market data, and their orders are answered by a local simulator. Nothing is sent to
Hyperliquid.

1. A first start opens on BTC in the CLEAN workspace: the chart large, the market list, the order
   book, the order entry and the positions (the DOM ladder, the tape and the order-flow views are
   in the SCALPER and ORDERFLOW workspaces). The market search finds every class while it has text: perps, HIP-3
   markets and spot pairs. One click on the big BUY or SELL button of the order entry places a
   simulated Smart Maker order at the touch; until the session has its first order the line under
   the button says so ("Press the button: a PAPER order, nothing is sent.").
   Edge Radar, Pairs / Spread, News-to-Trade and KERF Script are Labs modules: switch on
   *Experimental / Labs modules* in Setup -> Workspace (one click, no restart) to see them.
2. With Labs on: *Edge Radar* fills within a second or two; Open arb pair on a row puts the pair into
   *Pairs / Spread* (the spread, its Z-score, the net funding; Open pair, later Maker close).
3. *Smart Maker & Ladder*: turn on Attach Exchange Stop, press Start Smart Maker, and watch
   `EXCHANGE SL ARMED` appear with the SL level in the order book.
4. Unlock 1-CLICK in the order book and click a bid; right-click it to cancel.
5. *Positions*: 50% with Mkt, then Set SL on what is left. Flatten all closes everything.

The paper simulator is conservative for resting orders (it joins the back of the queue and fills
on real trade prints) but models neither latency nor market impact. It shows the mechanics, not a
performance forecast. The radar is a scanner, not advice.

To look before downloading anything, open the interactive sandbox at
[kerfdesk.app/demo](https://kerfdesk.app/demo). It is this same interface, built from `ui/src`,
running in the browser on a simulated core and a simulated market (`ui/src/demo`): the four tabs,
the book, the DOM ladder and the tape, the charts with their order-flow views drawn from the
simulated tape, SL / TP and ladder lines you can drag, the order forms (Smart Maker with
risk-based sizing and Strict Zero-Overfill, split orders, ladders, TWAP, iceberg, breakout entries
on the desk or on the exchange), pairs and carry, the positions actions (Chase Close, Reverse,
bulk, basket, stress test), price alerts, analytics, layouts, Ctrl+K, CANCEL ALL and FLATTEN ALL.
What needs the real desk is refused with the reason: a wallet, saving or switching accounts,
settings files, the automation API and the webhook, pop-out windows. The sandbox makes no request
to a host other than the one that serves it, the exchange included (the site's audit loads
`/demo` in headless Chrome and checks it): its prices are generated in the page and are not market
data. One thing on the published website is not the sandbox's and not in this repository: the
site measures page views and load times with Cloudflare Web Analytics, a script Cloudflare adds to
its pages (no cookies). That is the website only; the application has no telemetry.
At `/demo` the chart opens in a "wow" start: simulated Binance and Coinbase quotes drive the
Ghost line, Walls and Whale bubbles are on, and a Live R:R box sits on the chart. It is the
public demo's default only: `?wow=0` refuses it, `?wow=1` asks for it on any other address of the
sandbox, and a visitor's own saved choices win over it. The real desk's overlays stay off until
you turn them on.

## Live on testnet

Test execution on testnet with `BTC` / `ETH` / `SOL`; testnet HIP-3 books are not real
(`docs/api-spec.md`, 1.6).

1. Get testnet USDC: <https://app.hyperliquid-testnet.xyz/drip>.
2. Run `kerf run --network testnet`. Setup is the SETUP button (`Ctrl + ,`). The LIVE button
   in the header opens the Connect Wallet wizard while the wallet or the trading agent is missing
   (its tooltip says which); the wizard stays on its last step, Connected, with a Go LIVE button
   and Done, and Go LIVE opens the last check, which is the next step of the same window (two ticks and
   the word `LIVE`; or the header's one question when the mainnet lock is open). A desk that is connected
   already and only goes from PAPER to LIVE lands on that last step when the header's LIVE (or Unlock
   Live Mode in the palette) is pressed. The wizard's twin in Setup, Account & Mode, is a
   rail of three steps, each with one status (Ready, Action needed, Locked), and one main button:
   the next thing to do.
3. Step 1, Wallet: Connect Wallet, or type your account's public address (an isolated $50-$200
   sub-account is a good first choice). The browser wallet button and the address field are under the
   fold "Without the wizard: a browser wallet or a public address": it is shut where a wallet is at
   hand, because the wizard is the way, and open where none can be reached, as in the sandbox. Setup reads its type and what is available from Hyperliquid
   while you type and shows them under the field; Use This Account saves it. Only the public address
   is asked for. `Skip & Try PAPER Mode (Live Data)` closes Setup and leaves the desk in PAPER.
   Every saved account, with its account value, margin, positions, unrealized P&L and spot USDC,
   and the search for a master's sub-accounts are under ADVANCED.
4. Step 2, Trade-Only Agent: Approve in Wallet (1-Click) makes the agent key on this machine and
   asks your browser wallet for the two signatures, the trade-only agent and the builder fee
   (0.005% max), until the step reads `Trade-Only Agent & Fees Verified`. For a sub-account the
   wallet signs with the master. A retry resumes from the signature that failed. A wallet
   extension lives in a browser, not in the desk's own window, so there the button opens Setup in
   your browser and the same flow runs in the browser. The addresses, the rates and the way to
   approve by hand at app.hyperliquid.xyz/API are under Technical details.
5. Before anything else, run `kerf verify-builder --network testnet`: does `batchModify` keep the
   builder code?
6. Step 3, Go Live: Go Live on Testnet, one confirmation. Testnet has no lock.

Live trading on mainnet stays locked until you open the lock: the last step of the Connect Wallet
window, from the header's LIVE or from `UNLOCK & GO LIVE ON MAINNET` in Setup's Go Live step (it
shows the account, the balance and the risk limits, wants two ticks and the word `LIVE`, writes `allow_mainnet_live = true` into `kerf.toml` and switches to LIVE
without a restart; `Lock to PAPER` closes it again in one click). From a terminal, with the desk
not running: `kerf mainnet-live unlock` (asks for the word `LIVE`; `--yes` for scripts),
`kerf mainnet-live lock`, `kerf mainnet-live status`. Editing the file by hand works as before.
