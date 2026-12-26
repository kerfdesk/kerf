# Connect a bot: the quick start

Your bot keeps its code. It changes the address it sends to (Freqtrade: one config file more, below). PAPER takes a few minutes. The checklist before LIVE takes about two and a half hours the first time: an hour in PAPER, 70 minutes to record a market (they can run together), and an hour in REPLAY. KERF signs for it, holds it to its limits and keeps the key; the bot never sees the key. The reference is [bots.md](bots.md).

A bot goes through three worlds, in this order, and the same address works in all of them:

| World | What it trades against | Key |
| --- | --- | --- |
| **PAPER** | the live market, simulated fills (by the queue, with the exchange's latency) | none |
| **REPLAY** | a recorded hour of one market, at the pace it was recorded | none |
| **LIVE** | Hyperliquid, with the account's agent key | the desk's, never the bot's |

Before LIVE, a checklist: an hour in PAPER and an hour in REPLAY with Chaos on, which brings in a 429 (too many requests), a lost answer, a slow answer and a dropped socket, one every two minutes. It is advice: a person moves the bot to LIVE, and a move with the checklist still open is written in the bot's journal.

## 1. The desk and the bot

Open the desk as always ([Start](getting-started.md#start)); in PAPER, making a bot switches the API on by itself. For a desk that starts from a terminal with the API on: `./kerf run --paper --api` (Windows: `.\kerf-cli.exe run --paper --api`).

Press **F8** (Bots), then **Connect a bot**, and say how your bot was made:

- **An AI wrote it for me**: a text is copied. Paste it into the chat with your AI; it does the rest.
- **I wrote it myself**: the bot's address is copied. Put it in place of Hyperliquid's.
- **It is Freqtrade**: `kerf.json` is saved with the address in it. Put it next to your `config.json`.
- **I have no bot yet**: KERF's own small bot trades for 10 minutes in PAPER.

The same screen waits for the bot and shows its first order. Limits are optional: **Set limits** there, or later on the bot's card. The address looks like this (the screen shortens the token; **Copy** takes it whole):

```
http://127.0.0.1:8787/hl/<token>
```

The bot is made in PAPER. Lost the address? **Rotate token** in its card, under Address and token, shows a new one, once.

## 2. Point the bot at it

### Freqtrade

Put the `kerf.json` that Connect a bot saved next to your `config.json`, and add it after your own config. (By hand: take [`examples/bots/freqtrade/kerf.json`](../examples/bots/freqtrade/kerf.json) and replace the three `http://127.0.0.1:8787/hl/PASTE-THE-TOKEN` in it with the bot's address; the third keeps its `ws://` and its `/ws`.)

```
freqtrade trade -c config.json -c kerf.json
```

Your own `config.json` stays for Hyperliquid perps: `"trading_mode": "futures"`, a `margin_mode`, `"stake_currency": "USDC"` and pairs written `ETH/USDC:USDC`. Markets the bot was not given are refused with `limit markets`.

What `kerf.json` sets, and why:

- `ccxt_config.urls`: KERF's address. Any `walletAddress` and `privateKey` of the right length will do; KERF signs with its own key.
- `"rateLimit": 600`: CCXT multiplies it by the weight of a request: a pause of 1.2 s after an order book, 2.4 s after candles. Freqtrade asks a refused read again at once, and Chaos wants at least 1 s after a 429. A larger number makes Freqtrade's start longer.
- `"enable_ws": false`: Freqtrade's socket does not subscribe again within 30 s after a drop. Without it, the bot reads by REST (plain requests).
- `"fetchMarkets": {"types": ["swap"]}`: perps only. Freqtrade otherwise loads the spot and every HIP-3 market at each start, which is more than a third of the bots' weight of one minute. The two empty `options` work around a CCXT 4.5 error (`KeyError: 'hip3TokensByName'`) when only perps are loaded.
- `"dry_run": false`: Freqtrade sends its orders, to KERF; in PAPER and REPLAY the desk simulates them.

An order is worth its stake times its leverage: with a stake of 12 and leverage 2, a bot whose largest order is $15 is refused with `limit max_order`. Keep the two under the bot's limit.

### CCXT

```python
x = ccxt.hyperliquid({"walletAddress": "0x" + "0" * 39 + "1",   # any made-up pair of the right length:
                      "privateKey": "0x" + "0" * 63 + "1",      # KERF signs with its own key
                      "options": {"fetchMarkets": {"types": ["swap"]}}})
x.urls["api"] = {"public": URL, "private": URL}
```

CCXT asks for both and sends no order without them. Leave its own `rateLimit` as it is: it is multiplied by the weight of each request, so a large one makes one heavy read wait for a long time.

A whole bot: [`examples/bots/py/ccxt_quoter.py`](../examples/bots/py/ccxt_quoter.py). After a lost answer (`NetworkError`), it asks by cloid (its own order ID) before it sends anything again.

### Python SDK (hyperliquid-python-sdk)

```python
from eth_account import Account          # comes with the SDK
from hyperliquid.exchange import Exchange
from hyperliquid.info import Info

info = Info(URL, skip_ws=True)
exchange = Exchange(Account.create(), URL)   # any made-up wallet: KERF signs with its own key
print(exchange.order("ETH", True, 0.01, round(float(info.all_mids()["ETH"]) * 0.98, 1), {"limit": {"tif": "Gtc"}}))
```

A whole bot: [`examples/bots/py/sdk_quoter.py`](../examples/bots/py/sdk_quoter.py).

### TypeScript (@nktkas/hyperliquid)

```ts
const http = new HttpTransport({ apiUrl: URL });
const live = new WebSocketTransport({ url: `ws${URL.slice(4)}/ws` });
```

A whole bot: [`examples/bots/ts/sdk_quoter.mjs`](../examples/bots/ts/sdk_quoter.mjs). Its book comes from a socket that the SDK opens again when it drops. With version 0.24 and older, end the address with a slash.

### Running the example bots

The whole bots above read the address from `KERF_BASE_URL` and the market from `KERF_COIN`. A market is one bot's: give each bot its own.

```
pip install ccxt hyperliquid-python-sdk          # the Python bots
npm i @nktkas/hyperliquid viem                   # the TypeScript bot, in its folder

KERF_BASE_URL=http://127.0.0.1:8787/hl/<token> KERF_COIN=ETH python ccxt_quoter.py           # Linux, macOS
$env:KERF_BASE_URL="http://127.0.0.1:8787/hl/<token>"; $env:KERF_COIN="ETH"; python ccxt_quoter.py   # Windows PowerShell
```

`sdk_quoter.py` and `node sdk_quoter.mjs` start the same way. A number after the file is how many minutes the bot runs (60 when none is given).

## 3. Its checklist

In the bot's card (F8):

1. Turn **Chaos** on, and tick the line "a position without an exchange stop is not protected when this machine stops": if your computer goes off, only a stop that rests on the exchange still closes the position. Let it trade an hour in PAPER. Start the recording for step 2 now with Record in Review (F3) -> Replay: it takes 70 minutes and does not disturb the bot. The card counts the minutes, and the bot's journal says what Chaos did and how the bot answered.
2. Move it to **REPLAY**: pick a recording of one market, a little over an hour (Record in Review (F3) -> Replay, or `./kerf record --coin BTC --minutes 70` in a terminal, on Windows `.\kerf-cli.exe record …`). It keeps its address and trades that one market only. The tape starts within five minutes, and the card counts down to it. (A bot on candles longer than 5 minutes: choose "at its minute of the hour" beside the tape; the wait is then up to an hour.) Its hour counts while the tape plays. Let it trade that hour.
3. Read the checklist. A red line says what the bot did, with the time. Fix the bot, press **Start over**, and run it again.
4. Once the checklist is green, press **Move to Live** (the desk must be LIVE, see [Going Live safely](getting-started.md#going-live-safely), with the API on: `--live --api`, or Setup -> Feeds & MCP -> Extensions & API). For its first 20 LIVE fills, each order is at most $50.

**Stop** has three choices: cancel its orders and keep its stops, cancel every order, or cancel every order and close its position. It says Stopped only once the exchange has confirmed it.

## What a bot needs to pass

- After a 429: ask the refused request again no sooner than 1 s later, and send no more than before it (5 requests in 10 s are always allowed). Other requests at their usual pace are not asking again. A pause of 1 s after a 429, twice as long after the next one, does this.
- After a lost or late answer: ask `orderStatus` by cloid (or `openOrders`) before you send the order again.
- After a dropped socket: subscribe again within 30 s, or read by REST.
- Stay inside the token's limits while Chaos is on.

Checked on 2026-12-18: Freqtrade 2026.11, CCXT 4.5.98, hyperliquid-python-sdk 0.24.1 and @nktkas/hyperliquid 0.33.3 passed the Chaos checklist in the sandbox; the CCXT quoter and Freqtrade then traded LIVE.

KERF's fee: none on the orders a bot sends itself; up to 0.5 bps on what the limit orders fill when a bot asks KERF to work an order for it (one `kerfIntent`) ([bots.md](bots.md)).
