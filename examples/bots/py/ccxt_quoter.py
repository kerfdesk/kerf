#!/usr/bin/env python3
"""The two-sided quoter of sdk_quoter.py on CCXT: the same care with a 429, a lost answer and a slow one.
Only the exchange's addresses are KERF's.

    pip install ccxt
    KERF_BASE_URL=http://127.0.0.1:8787/hl/<token> KERF_COIN=BTC python ccxt_quoter.py [minutes]
"""
import os
import secrets
import sys
import time

import ccxt
from eth_account import Account

URL = os.environ["KERF_BASE_URL"]                 # <- the one line that is KERF's
COIN = os.environ.get("KERF_COIN", "BTC")
PAIR = f"{COIN}/USDC:USDC"
MINUTES = float(sys.argv[1]) if len(sys.argv) > 1 else 60.0
CAP_USD = float(os.environ.get("KERF_MAX_USD", "100"))  # quote both sides while the position is worth less than this
wallet = Account.create()                          # any key: KERF signs with its own
# perps only: the spot and HIP-3 markets would cost ~13 reads of 20 weight at every start
# CCXT's own rateLimit stays: it is multiplied by a request's weight. After a 429 the bot waits in call()
x = ccxt.hyperliquid({"walletAddress": wallet.address, "privateKey": wallet.key.hex(),
                      "options": {"fetchMarkets": {"types": ["swap"]}}})
x.urls["api"] = {"public": URL, "private": URL}
pause = 1.0


def call(what, *args, **kwargs):
    """One request; a 429 waits (1 s, then twice as long, at most 30 s) and asks again."""
    global pause
    while True:
        try:
            answer = what(*args, **kwargs)
            pause = 1.0
            return answer
        except ccxt.RateLimitExceeded:
            pass
        except ccxt.DDoSProtection:
            pass
        print(f"429: waiting {pause:.0f} s", flush=True)
        time.sleep(pause)
        pause = min(pause * 2, 30.0)


def place(side, px, amount):
    cloid = "0x" + secrets.token_hex(16)
    params = {"postOnly": True, "clientOrderId": cloid}
    for _ in range(3):
        try:
            return call(x.create_order, PAIR, "limit", side, amount, px, params), cloid
        except (ccxt.NetworkError, ccxt.ExchangeNotAvailable) as e:
            # the answer is lost: the order may stand all the same; ask by cloid before anything is sent again
            print(f"no answer ({type(e).__name__}): asking by cloid", flush=True)
            try:
                return call(x.fetch_order, None, PAIR, {"clientOrderId": cloid}), cloid
            except ccxt.OrderNotFound:
                continue
    return None, cloid


while True:                                        # the list of markets, and a REPLAY tape may start later: wait for the market
    try:
        if call(x.fetch_order_book, PAIR, 1)["bids"]:
            break
    except ccxt.BaseError as e:
        print(f"no book yet: {str(e)[:100]}", flush=True)
    time.sleep(10)
end = time.time() + MINUTES * 60
mine = []
while time.time() < end:
    try:
        for cloid in mine:
            try:
                call(x.cancel_order, None, PAIR, {"clientOrderId": cloid})
            except ccxt.OrderNotFound:
                pass
        mine = []
        book = call(x.fetch_order_book, PAIR, 1)
        mid = (book["bids"][0][0] + book["asks"][0][0]) / 2
        held = sum(p["contracts"] * (1 if p["side"] == "long" else -1) for p in call(x.fetch_positions, [PAIR]) if p["contracts"])
        amount = float(x.amount_to_precision(PAIR, 12.5 / mid))
        sides = [s for s in ("buy", "sell") if abs(held * mid) < CAP_USD or (s == "buy") == (held < 0)]
        for side in sides:
            px = float(x.price_to_precision(PAIR, mid * (0.997 if side == "buy" else 1.003)))
            answer, cloid = place(side, px, amount)
            mine.append(cloid)
            print("placed" if answer else "not placed", side, px, flush=True)
    except (ccxt.NetworkError, ccxt.ExchangeError) as e:
        print(f"skipped a round: {type(e).__name__}: {str(e)[:120]}", flush=True)
    time.sleep(20)
for cloid in mine:
    try:
        call(x.cancel_order, None, PAIR, {"clientOrderId": cloid})
    except ccxt.BaseError:
        pass
# a bot leaves its world with nothing behind: no order, no position
for p in call(x.fetch_positions, [PAIR]):
    if p["contracts"]:
        book = call(x.fetch_order_book, PAIR, 1)
        mid = (book["bids"][0][0] + book["asks"][0][0]) / 2
        side = "sell" if p["side"] == "long" else "buy"
        print("close:", call(x.create_order, PAIR, "market", side, p["contracts"], mid, {"reduceOnly": True})["id"], flush=True)
print("done", flush=True)
