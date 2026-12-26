# Bots on KERF

Start the desk in PAPER and make a bot: `./kerf run --paper --api` in the folder of the archive (Windows: `.\kerf-cli.exe run --paper --api`), then Bots (F8) -> **Connect a bot** ([the quick start](../../docs/bots-quickstart.md)). Every example runs against PAPER with one command and nothing else installed except where it says so.

| File | What it is | Needs |
| --- | --- | --- |
| `py/sdk_compat.py` | a bot written for the official `hyperliquid-python-sdk`; only `base_url` is KERF's | `pip install hyperliquid-python-sdk`, `KERF_BASE_URL` |
| `py/raw_orders.py` | raw `/info` and `/exchange` by hand, standard library only; it trades BTC, so the bot must have that market | `KERF_BASE_URL` |
| `ts/kerf_bot.ts` | the client of the door in one file, no dependencies: orders, modify, cancel, `orderStatus` by cloid, a socket that reconnects, a 429 that waits (Node 22: `node kerf_bot.ts`; the dialog downloads it) | `KERF_BASE_URL` |
| `ts/raw_orders.ts` | the same in TypeScript (Node 22: `node raw_orders.ts`) | `KERF_BASE_URL` |
| `py/mm_intents.py` | a market maker that states what it wants (a Smart Maker intent) and reads what happened | `KERF_TRADE_TOKEN`: the text of `kerf-ext.token` next to the config |
| `ts/mm_intents.ts` | the same in TypeScript | `KERF_TRADE_TOKEN` |
| `py/sdk_quoter.py` | a two-sided quoter on the official Python SDK that a bot should be like before LIVE: a 429 waits longer each time, a lost answer is asked about by cloid before anything is sent again, it waits for a REPLAY tape to start and leaves nothing behind; its Chaos checklist goes green | `pip install hyperliquid-python-sdk`, `KERF_BASE_URL`, `KERF_COIN` |
| `py/ccxt_quoter.py` | the same quoter on CCXT | `pip install ccxt`, `KERF_BASE_URL`, `KERF_COIN` |
| `ts/sdk_quoter.mjs` | the same quoter on `@nktkas/hyperliquid`, with the book from a socket that the SDK opens again when it drops | `npm i @nktkas/hyperliquid viem`, `KERF_BASE_URL`, `KERF_COIN` |
| `freqtrade/kerf.json` | the part of a Freqtrade config that is KERF's: `freqtrade trade -c config.json -c kerf.json` (replace the three `http://127.0.0.1:8787/hl/PASTE-THE-TOKEN` with the address Create showed) | Freqtrade |

`matrix/` is not an example but the check of the gateway against the libraries themselves: `matrix/run.sh`.

`KERF_BASE_URL` is the address the dialog shows, for example `http://127.0.0.1:8787/hl/<token>`.
