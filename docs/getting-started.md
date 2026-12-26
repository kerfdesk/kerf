# Getting started

From the download to the first trade, first on simulated money, then live. The short version is in the [README](../README.md).

## Start

Take the file for your system from the [latest release](https://github.com/kerfdesk/kerf/releases/latest). Nothing is installed: KERF is a folder with one program.

| System | File | What to do |
| --- | --- | --- |
| Windows 10 and 11 | `kerf-<version>-windows-x64.zip` | Right-click it, Extract All. In the folder, double-click `kerf.exe` |
| macOS, Apple silicon | `kerf-<version>-macos-arm64.tar.gz` | Double-click it to unpack. In the folder, double-click `kerf` |
| Linux, x86-64 | `kerf-<version>-linux-x64.tar.gz` | `tar -xzf` it and run `./kerf` in the folder |

**Your system may warn you.** The program is not code-signed, so the system does not know who made it. [Check the download](#check-a-download) first, then:

- Windows says "The publisher could not be verified": press Run. If the screen is blue ("Windows protected your PC"): More info, then Run anyway.
- macOS blocks the first start: open System Settings, Privacy & Security, find the line about `kerf` and press Open Anyway. (Not verified on a live Mac.)
- Linux does not warn.

The desk opens in Paper: live prices, simulated money. Nothing is sent to Hyperliquid, and no wallet is asked for. A first start asks three short questions to pick your layout; Skip leaves the plain one.

**To update**, press Quit engine in the `...` menu, unpack the new archive and start it. Your settings, layouts and journal are in a folder of their own, so they stay ([where](commands.md#where-the-settings-are)). **To remove KERF**, delete its folder and that one; if you traded live, also take the key's permission away at <https://app.hyperliquid.xyz/API>.

## Your first trade, on paper

Five steps on the Trading screen (F2). It opens on BTC.

1. **Look at the price of the order.** In the Order panel, click the size and type yours, for example 100. Two prices stand side by side: Smart Maker waits for a better price, a market order fills right now.
2. **Buy.** Press the green button: it says what it will buy. A Smart Maker order may take a minute to fill; the Order panel's Market fills at once.
3. **Set a stop.** Your position gets a row under the chart. Press Set stop in that row: the stop closes the position by itself if the price goes against you.
4. **Close it.** Close in the row ends one position. Flatten all in the top bar cancels the resting orders and closes every perp position: hold it for half a second. The stops and take-profits of those positions go with them.
5. **See what it cost.** Review (F3) says what you made, and Costs says what you paid for it: the fee, the spread and the funding.

The same steps point at the buttons on the screen itself: the tour in the `...` menu. No download at hand? The demo at [kerfdesk.app/demo](https://kerfdesk.app/demo) is this interface in the browser, on a made-up market.

Paper is careful with limit orders: yours joins the back of the queue and fills when real trades reach it. It does not count your own market orders moving the price. It shows how the desk works; it is no forecast of what you will make.

Next: [connect a bot](bots-quickstart.md), or find out what each screen does in [Features](features.md).

## Make it yours

1. Arrange the screen. Four layouts are built in (Standard, Clean, Scalper, Orderflow), and Classic brings back the desk
   of 1.2.3. `Panels` adds a panel or brings one back; drag a panel by its head to split the screen or join
   a tab, and `Layout -> Save layout as...` keeps any arrangement (`Alt+L`). A layouts file holds the arrangement only, never an
   account, an address, a key or a balance. The order book's OBI and VPIN readouts and the reference quotes are behind
   `Pro metrics` in Setup -> Workspace, All settings (on for a desk that was used before, off in a new settings folder).
2. Pick a look. Setup -> Workspace -> Theme lists the default look and eight palettes (KERF Night, KERF Light, Catppuccin Mocha, Tokyo
   Night, Gruvbox Dark, Nord, Rose Pine and Dracula). Three illustrated themes, Sakura Day, Night Cat and Unbothered, are
   a free download: `KERF-Theme-Pack.zip` in the [1.2.3 release](https://github.com/kerfdesk/kerf/releases/tag/v1.2.3)
   (CC0-1.0). Copy a theme's two files into the folder that holds your `kerf.toml`: the desk repaints within a second, no
   restart. A text file, `kerf-theme.toml`, changes any colour ([themes.md](themes.md)).
3. Show the screen safely. Share mode (`Alt+V`, or the first row of `... -> Desk Health`) hides addresses, account names,
   file paths and, by default, balances, P&L and sizes, so the desk can be recorded or streamed. It is not remembered: the
   next start is off.
4. Learn the keys. `?` lists every hotkey, `Ctrl+K` opens the command palette, `Ctrl+,` opens Setup, and Cancel all
   (`Ctrl+Shift+X`) is always in the top bar. The execution hotkeys are off until you switch them on.

## Going Live safely

Three things to know before the first real order:

- **The key.** Orders are signed by a trading key that is made on your computer and approved once in your wallet. It can place and cancel orders and it cannot withdraw. A stolen key is still dangerous: a thief could lose your deposit in bad trades. So start with a separate sub-account of $50 to $200.
- **The builder fee.** Your wallet asks you to approve KERF's builder fee, `0.005%` (0.5 bps). That is a ceiling, not a charge on every trade. It is taken in two places only: on what the limit orders of a Passive TWAP fill, and when a bot asks KERF to work its order. Orders you send yourself cost $0 on top of Hyperliquid's own fee ([Fees](fees.md)).
- **The lock.** Real trading stays locked until you open it yourself.

The steps:

1. Press Connect wallet in the top bar, choose Connect a Hyperliquid wallet, then Connect in my browser. A page opens in your browser and takes the address from MetaMask or Rabby: there is nothing to type. For a sub-account, or a wallet that is not on this computer, paste the address instead.
2. The page shows the account and what is on it. If it is the wrong one, press Use another account. If it is right, press Approve with this account and sign twice in your wallet: once for the trading key, once for the builder fee. If a signature fails, press again: it goes on from the one that failed. If the page waits, it says for what. No window of your wallet? Press its icon in the browser's toolbar.
3. The last step shows your account, its balance and your limits. Set two ticks, type `LIVE` and press Go live.
4. Send a small order first, and set a stop.

`Lock to Paper` closes the lock again in one click. What was run with real orders, and what was not, is listed in [verification.md](verification.md).

## Live on testnet

The same steps with test money, if you want to try them first. Use `BTC`, `ETH` or `SOL`: the other books of the testnet are not real.

1. Get test USDC at <https://app.hyperliquid-testnet.xyz/drip>.
2. Start KERF with `kerf run --network testnet` (on Windows `kerf-cli run --network testnet`).
3. Connect the wallet and sign twice, as above. The testnet has no lock: `Go live on testnet` asks one question.

For a sub-account the wallet signs with its master. The addresses, the rates and the way to approve by hand at app.hyperliquid.xyz/API are in Setup, Account & Mode, under Technical details. From a terminal, with the desk not running: `kerf mainnet-live unlock`, `lock` and `status` ([Commands](commands.md)).

## Check a download

The archives stand next to `SHA256SUMS.txt`. The files are not code-signed: the Windows files carry no Authenticode signature, and the macOS file is
neither signed with a Developer ID nor notarised. What shows that a file is the one this project built is the checksum and the
attestation, not the absence of a warning.

```sh
sha256sum -c SHA256SUMS.txt --ignore-missing      # Linux, Git Bash
shasum -a 256 -c SHA256SUMS.txt --ignore-missing  # macOS
gh attestation verify <the archive> --repo kerfdesk/kerf
```

On Windows, `(Get-FileHash .\<the archive> -Algorithm SHA256).Hash` must equal the line of the archive in
`SHA256SUMS.txt`. The first command says the file is the one the release lists. The second says GitHub
built it, from a public commit of this repository, and not someone's laptop. Both are explained, with
`kerf build-info`, in [SECURITY.md](../SECURITY.md#verifying-a-download).

## Install from the command line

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

## What the first start shows, per system

- Windows. A double-click starts KERF with no console window; the desk opens in a window of its own (the
  system WebView2). If the WebView2 runtime is missing or broken, the desk opens in the browser and says
  so. A second double-click brings the first window to the front. For a terminal there is
  `kerf-cli.exe`, the console version beside it: `kerf-cli doctor`. Settings and logs: `%APPDATA%\kerf`.
- macOS (Apple silicon). The desk opens in a window of its own with a tray icon. The program is a bare
  executable and not an app bundle: started from Finder it runs in a Terminal window that shows the start
  banner with the sign-in link and stays open behind the desk. Quit with Quit engine in the desk or Ctrl+C
  in that Terminal window; closing the Terminal window ends the desk at once, without the clean stop (in
  Paper nothing is at risk). Not verified on a live Mac. Settings and logs:
  `~/Library/Application Support/kerf`.
- Linux (x86-64). It needs glibc 2.31 or newer and no other library (no OpenSSL, no GTK); checked on Ubuntu 22.04, Ubuntu 24.04 and Debian 12.
  `./kerf` prints the start banner with the address of the desk
  (`http://127.0.0.1:8787/?k=<secret>`), then opens the default browser on it, signed in. With no desktop
  (a server, a minimal system) nothing opens and nothing is said: the printed address is the way in. On
  such a machine start `./kerf run --headless` and read the link with `./kerf attach --print` (the desk
  listens on 127.0.0.1 only: from another computer use an SSH tunnel, see
  [reproducible-build.md](reproducible-build.md)). Settings and logs: `~/.config/kerf`.
