#!/usr/bin/env python3
"""A two-sided quoter on the official hyperliquid-python-sdk that survives what an exchange does to a bot:
a 429 (it waits, longer each time), a lost answer (it asks what became of the order by its cloid before it
sends anything again), a slow answer (it does not send again while it waits). It is the shape a bot should
have before LIVE: run it with Chaos on in PAPER and in REPLAY and its checklist goes green.

    pip install hyperliquid-python-sdk
    KERF_BASE_URL=http://127.0.0.1:8787/hl/<token> KERF_COIN=BTC python sdk_quoter.py [minutes]

Every 20 s it takes its two post-only orders off and puts them back 0.3% either side of the mid, $12 each;
with a position worth more than $100 it quotes only the side that brings it back.
"""
import os
import secrets
import sys
import time

import eth_account
from hyperliquid.exchange import Exchange
from hyperliquid.info import Info
from hyperliquid.utils.error import ClientError, ServerError
from hyperliquid.utils.types import Cloid

BASE_URL = os.environ["KERF_BASE_URL"]            # <- the one line that is KERF's
COIN = os.environ.get("KERF_COIN", "BTC")
MINUTES = float(sys.argv[1]) if len(sys.argv) > 1 else 60.0
wallet = eth_account.Account.create()              # any key: KERF signs with its own
pause = 1.0
GAP_S = 2.0                                        # one request every 2 s at most: no burst after a 429
last = 0.0


def call(what, *args, **kwargs):
    """One request; a 429 waits (1 s, then twice as long each time, at most 30 s) and asks again."""
    global pause, last
    while True:
        time.sleep(max(0.0, last + GAP_S - time.time()))
        last = time.time()
        try:
            answer = what(*args, **kwargs)
            pause = 1.0
            return answer
        except ClientError as e:
            if e.status_code != 429:
                raise
            print(f"429: waiting {pause:.0f} s", flush=True)
            time.sleep(pause)
            pause = min(pause * 2, 30.0)


def status_of(cloid):
    """What became of an order whose answer was lost: its status by cloid, or None when it was never placed."""
    answer = call(info.query_order_by_cloid, wallet.address, cloid)
    return None if answer.get("status") == "unknownOid" else answer


def place(is_buy, px, sz):
    cloid = Cloid.from_str("0x" + secrets.token_hex(16))
    for _ in range(3):
        try:
            return call(exchange.order, COIN, is_buy, sz, px, {"limit": {"tif": "Alo"}}, cloid=cloid), cloid
        except (ServerError, OSError) as e:          # the answer is lost: the order may stand all the same
            print(f"no answer ({type(e).__name__}): asking by cloid before anything is sent again", flush=True)
            if status_of(cloid) is not None:
                return {"status": "ok", "asked": True}, cloid
    return None, cloid


def price(px):
    """As the exchange takes a price: five significant figures, at most 6 - szDecimals decimals."""
    return round(float(f"{px:.5g}"), 6 - decimals)


# the clients read the markets as they are made: a 429 there waits too
info = call(Info, BASE_URL, skip_ws=True)
exchange = call(Exchange, wallet, BASE_URL, account_address=wallet.address)
meta = call(info.meta)
decimals = next(a["szDecimals"] for a in meta["universe"] if a["name"] == COIN)
while True:                                        # a REPLAY tape may start later: wait for the market
    try:
        if call(info.l2_snapshot, COIN).get("levels"):
            break
    except (ClientError, ServerError, OSError) as e:
        print(f"no book yet: {str(e)[:100]}", flush=True)
    time.sleep(10)
end = time.time() + MINUTES * 60
mine = []
while time.time() < end:
    try:
        for cloid in mine:
            call(exchange.cancel_by_cloid, COIN, cloid)
        mine = []
        book = call(info.l2_snapshot, COIN)
        bid, ask = float(book["levels"][0][0]["px"]), float(book["levels"][1][0]["px"])
        mid = (bid + ask) / 2
        state = call(info.user_state, wallet.address)
        held = sum(float(p["position"]["szi"]) for p in state["assetPositions"] if p["position"]["coin"] == COIN)
        sz = round(12 / mid + 10 ** -decimals, decimals)
        sides = [s for s in (True, False) if abs(held * mid) < 100 or (s != (held > 0))]
        for is_buy in sides:
            px = price(mid * (0.997 if is_buy else 1.003))
            answer, cloid = place(is_buy, px, sz)
            mine.append(cloid)
            print("placed" if answer else "not placed", "buy" if is_buy else "sell", px, flush=True)
    except (ServerError, OSError) as e:
        print(f"skipped a round: {type(e).__name__}", flush=True)
    time.sleep(20)
for cloid in mine:
    call(exchange.cancel_by_cloid, COIN, cloid)
# a bot leaves its world with nothing behind: no order, no position
if any(float(p["position"]["szi"]) for p in call(info.user_state, wallet.address)["assetPositions"] if p["position"]["coin"] == COIN):
    print("close:", call(exchange.market_close, COIN), flush=True)
print("done", flush=True)
