<p align="center"><img src="docs/kerf-mark.svg" width="72" height="72" alt=""></p>
<h1 align="center">KERF</h1>
<p align="center"><b>A trading desk for Hyperliquid that runs on your computer.</b><br>You, your bots and your AI assistant trade through one screen.</p>

<p align="center">
  <a href="https://github.com/kerfdesk/kerf/releases/latest"><img src="docs/media/btn-download.svg" height="44" alt="Download"></a>&nbsp;
  <a href="https://kerfdesk.app/demo"><img src="docs/media/btn-demo.svg" height="44" alt="Try the demo"></a>&nbsp;
  <a href="docs/bots-quickstart.md"><img src="docs/media/btn-bot.svg" height="44" alt="Connect a bot"></a>&nbsp;
  <a href="docs/README.md"><img src="docs/media/btn-docs.svg" height="44" alt="Docs"></a>
</p>

<!-- hero.png: 1600x930. bots, trade, review, ai: 900x540. PNG or WebP up to 400 KB each, in docs/media. -->
<p align="center"><a href="https://kerfdesk.app/demo"><img src="docs/media/hero.png" width="1600" alt="The KERF desk: chart, order book, order ticket and positions"></a></p>
<p align="center"><sub>Windows, macOS (Apple silicon) and Linux. KERF adds $0 to almost every order. No sign-up, no telemetry.</sub></p>

## See it work

https://github.com/user-attachments/assets/3b9dd4c7-1dc8-4d55-888c-e2456c08e9ae

## What it does

<table>
<tr><td width="55%"><img src="docs/media/bots.png" width="900" alt="The Bots screen"></td><td><h3>Runs beside your bots</h3>A Freqtrade, CCXT or SDK bot changes one address and shows up here. KERF checks its every order against the limits you set. You try it on simulated money and stop it with one button.<br><br><a href="docs/bots-quickstart.md">Connect a bot</a></td></tr>
<tr><td><h3>Shows the price before you send</h3>The ticket says what an order will cost in fees before it goes. Smart Maker works for the cheaper fill. Stops rest on the exchange.<br><br><a href="docs/features.md">What the desk does</a></td><td><img src="docs/media/trade.png" width="900" alt="The order ticket and the book"></td></tr>
<tr><td><img src="docs/media/review.png" width="900" alt="The Review screen"></td><td><h3>Tells you where the money went</h3>Fees, spread, slippage and funding, for each fill and each market. You see the largest leak and what to change.<br><br><a href="docs/fees.md#one-cost-calculation">How costs are counted</a></td></tr>
<tr><td><h3>Lets an AI suggest, and you decide</h3>Your assistant reads the desk over MCP and proposes an order with a reason. In Live nothing is sent until you confirm.<br><br><a href="docs/features.md#agent-proposals-the-agent-scorecard-and-connect-your-ai">Connect your AI</a></td><td><img src="docs/media/ai.png" width="900" alt="An order an AI proposed, waiting for a person"></td></tr>
</table>

## What it costs

| | KERF's fee |
| --- | --- |
| Your own orders, stops and closes. Your bot's own orders. Everything else in the desk | **$0** |
| Passive TWAP, on what its limit orders fill | up to 0.5 bps, $0.50 on $10,000 |
| A bot asks KERF to work its order: it says "buy $10,000 of BTC over 10 minutes" in one request (`kerfIntent`) and KERF places the orders; on what the limit orders fill | up to 0.5 bps, $0.50 on $10,000 |

You pay KERF in these two places and nowhere else. What an app adds to a $10,000 perp order you send by hand:

| KERF | Hyperliquid's app | Insilico Terminal | Hyperdash | Phantom |
| --- | --- | --- | --- | --- |
| **$0** | $0 | $1.00 | $1.50 | $5.00 |

<sub>Hyperliquid's own fee comes on top everywhere. Published rates on 2026-12-26, Hyperdash before cashback. Join Hyperliquid with the code KERF: you pay it 4% less on your first $25M, and it pays KERF a part of its fee. <a href="docs/fees.md">Sources and every rate</a></sub>

## Start

1. [Download](https://github.com/kerfdesk/kerf/releases/latest) the file for your system, unpack it, open `kerf` (on Windows `kerf.exe`). The names end in `windows-x64.zip`, `macos-arm64.tar.gz` and `linux-x64.tar.gz`; nothing is installed. [What to do with it, system by system](docs/getting-started.md#start)
2. You are in Paper: live prices, simulated money, no wallet.
3. Go Live when you want to. [Step by step](docs/getting-started.md#going-live-safely)

Your system may warn you, because the program is not code-signed. [Check the download in 30 seconds](docs/getting-started.md#check-a-download).

VirusTotal reports: [Windows zip](https://www.virustotal.com/gui/file/e715de54c58aab087c9a7060b9df899ee8d7be4fbafa94a3843f5f9bb2b7ce7d), [kerf.exe](https://www.virustotal.com/gui/file/04ad07abc244c30fafae32c6c97391e58546bb7e65906ff64ce27c0170be0632), [kerf-cli.exe](https://www.virustotal.com/gui/file/f509c8c22948711343051f0866021553e13e9614f210a302d49c96bdf616d864).

## Your keys

- KERF trades with a key made on your computer. It can't withdraw. It can still lose money if stolen, so keep only trading money on that account.
- It talks to Hyperliquid and nobody else, unless you turn on another data source.
- The code is public, and GitHub signs where each build came from. [How to check](docs/trust-model.md)

## Docs

[Overview](docs/overview.md) · [Getting started](docs/getting-started.md) · [Bots](docs/bots.md) · [Features](docs/features.md) · [Hotkeys](docs/hotkeys.md) · [Fees](docs/fees.md) · [Safety](docs/safety-and-recovery.md) · [API](docs/extensions-api.md) · [Changelog](CHANGELOG.md)

Read them offline: download the [PDF](https://github.com/kerfdesk/kerf/releases/latest/download/kerf-docs.pdf) or the [ZIP](https://github.com/kerfdesk/kerf/releases/latest/download/kerf-docs.zip).

---

<sub>Source-available under the <a href="LICENSE">Business Source License 1.1</a>, free for trading your own accounts. KERF is not an exchange, not a signal service and has no token. It is not related to KerfDesk, the laser software. What a coding assistant may do with this code: <a href="AGENTS.md">AGENTS.md</a>.</sub>
