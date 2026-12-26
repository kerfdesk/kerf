#!/usr/bin/env python3
"""A bot written for the official hyperliquid-python-sdk, pointed at KERF's PAPER desk.

The one KERF line is base_url (from "Connect a bot"). The wallet signs as the SDK always does and
KERF ignores that signature: it signs with the agent key of its own store, after the bot's limits.

    pip install hyperliquid-python-sdk
    KERF_BASE_URL=http://127.0.0.1:8787/hl/<token> python sdk_compat.py
"""
import os
import time

import eth_account
from hyperliquid.exchange import Exchange
from hyperliquid.info import Info

BASE_URL = os.environ["KERF_BASE_URL"]            # <- the one line that is KERF's
wallet = eth_account.Account.create()              # any key: it is not the account's and nothing is sent with it
info = Info(BASE_URL, skip_ws=True)
exchange = Exchange(wallet, BASE_URL, account_address=wallet.address)

mid = float(info.all_mids()["BTC"])
price = round(mid * 0.99)                          # a buy 1% under the market: it rests
placed = exchange.order("BTC", True, 0.001, price, {"limit": {"tif": "Gtc"}})
print("order:", placed)
oid = placed["response"]["data"]["statuses"][0]["resting"]["oid"]
print("open orders:", [o["oid"] for o in info.open_orders(wallet.address)])
time.sleep(1)
print("cancel:", exchange.cancel("BTC", oid))
