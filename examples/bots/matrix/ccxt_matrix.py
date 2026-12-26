#!/usr/bin/env python3
"""CCXT (REST and pro) against KERF's PAPER desk: only the addresses changed."""
import asyncio
import os
import time

import ccxt
import ccxt.pro
import eth_account

from checks import Checks

URL = os.environ["KERF_BASE_URL"]
PAIR = "ETH/USDC:USDC"
c = Checks("ccxt")
wallet = eth_account.Account.create()
keys = {"walletAddress": wallet.address, "privateKey": wallet.key.hex(), "enableRateLimit": True}
urls = {"api": {"public": URL, "private": URL, "ws": {"public": "ws" + URL[4:] + "/ws"}}}


def make(of):
    x = of.hyperliquid(keys)
    x.urls["api"] = urls["api"]
    return x


x = make(ccxt)
c.run("load_markets", x.load_markets, lambda a: PAIR in a)
last = float(c.run("fetch_ticker", lambda: x.fetch_ticker(PAIR), lambda a: a["last"] or a["bid"])["last"])
amount = float(x.amount_to_precision(PAIR, 50 / last))
low = float(x.price_to_precision(PAIR, last * 0.98))
c.run("fetch_order_book", lambda: x.fetch_order_book(PAIR), lambda a: a["bids"] and a["asks"])
c.run("fetch_ohlcv", lambda: x.fetch_ohlcv(PAIR, "5m", limit=50), lambda a: len(a) >= 40)
c.run("fetch_balance", lambda: x.fetch_balance({"type": "swap"}), lambda a: float(a["USDC"]["total"]) > 0)
c.run("set_margin_mode", lambda: x.set_margin_mode("isolated", PAIR, {"leverage": 2}), lambda a: a["status"] == "ok")
c.run("set_leverage", lambda: x.set_leverage(2, PAIR), lambda a: a["status"] == "ok")
placed = c.run("create_order limit", lambda: x.create_order(PAIR, "limit", "buy", amount, low), lambda a: a["id"])
oid = placed["id"]
c.run("fetch_order open", lambda: x.fetch_order(oid, PAIR), lambda a: a["status"] == "open")
c.run("fetch_open_orders", lambda: x.fetch_open_orders(PAIR), lambda a: any(o["id"] == oid for o in a))
edited = c.run("edit_order", lambda: x.edit_order(oid, PAIR, "limit", "buy", amount, float(x.price_to_precision(PAIR, low * 0.999))), lambda a: a["id"])
c.run("cancel_order", lambda: x.cancel_order(edited["id"], PAIR))
c.run("fetch_order canceled", lambda: x.fetch_order(edited["id"], PAIR), lambda a: a["status"] == "canceled")
c.run("create_order market", lambda: x.create_order(PAIR, "market", "buy", amount, last), lambda a: a["id"])
c.soon("fetch_positions", lambda: x.fetch_positions([PAIR]), lambda a: a and a[0]["contracts"] == amount and a[0]["side"] == "long")
trades = c.soon("fetch_my_trades", lambda: x.fetch_my_trades(PAIR), lambda a: a and a[-1]["amount"] == amount)
c.run("no builder's fee in the trades", lambda: [t["info"].get("builderFee") for t in trades], lambda a: not any(a))
stop = float(x.price_to_precision(PAIR, last * 0.95))
placed = c.run("a stop-limit", lambda: x.create_order(PAIR, "limit", "sell", amount, float(x.price_to_precision(PAIR, last * 0.94)), {"stopLossPrice": stop, "reduceOnly": True}), lambda a: a["id"])
c.run("it rests as a Stop Limit", lambda: x.fetch_open_orders(PAIR), lambda a: [o["info"]["orderType"] for o in a] == ["Stop Limit"])
c.run("cancel the stop", lambda: x.cancel_order(placed["id"], PAIR))
c.run("close at market", lambda: x.create_order(PAIR, "market", "sell", amount, last, {"reduceOnly": True}), lambda a: a["id"])
c.soon("flat", lambda: x.fetch_positions([PAIR]), lambda a: not [p for p in a if p["contracts"]])
c.run("fetch_canceled_and_closed_orders", lambda: x.fetch_canceled_and_closed_orders(PAIR), lambda a: len(a) >= 3)
c.run("fetch_trading_fee", lambda: x.fetch_trading_fee(PAIR), lambda a: a["taker"] > 0)


async def pro():
    p = make(ccxt.pro)
    p.set_markets(x.markets, x.currencies)  # read once: CCXT asks every dex for them

    async def got(what):
        return await asyncio.wait_for(what, 25)

    out = {}
    for name, call in {
        "watch_order_book": lambda: p.watch_order_book(PAIR),
        "watch_trades": lambda: p.watch_trades(PAIR),
        "watch_ohlcv": lambda: p.watch_ohlcv(PAIR, "1m"),
    }.items():
        try:
            out[name] = await got(call())
        except Exception as e:  # noqa: BLE001
            out[name] = e
    orders = asyncio.ensure_future(got(p.watch_orders(PAIR)))
    fills = asyncio.ensure_future(got(p.watch_my_trades(PAIR)))
    await asyncio.sleep(1)
    made = await p.create_order(PAIR, "limit", "buy", amount, low)
    for name, task in (("watch_orders", orders), ("watch_my_trades", fills)):
        try:
            out[name] = await task
        except Exception as e:  # noqa: BLE001
            out[name] = e
    await p.cancel_order(made["id"], PAIR)
    await p.close()
    return out


said = asyncio.run(pro())
for name, answer in said.items():
    c.run(f"pro {name}", lambda answer=answer: answer, lambda a: bool(a) and not isinstance(a, Exception))
c.end()
