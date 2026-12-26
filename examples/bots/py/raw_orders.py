#!/usr/bin/env python3
"""Raw /info and /exchange against KERF's PAPER desk, standard library only.

    KERF_BASE_URL=http://127.0.0.1:8787/hl/<token> python raw_orders.py

The signature and nonce are not checked (KERF signs), so none is sent.
"""
import json
import os
import time
import urllib.request

BASE = os.environ["KERF_BASE_URL"]


def post(path, body):
    request = urllib.request.Request(BASE + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(request))


meta = post("/info", {"type": "meta"})
btc = [i for i, a in enumerate(meta["universe"]) if a["name"] == "BTC"][0]
mid = float(post("/info", {"type": "allMids"})["BTC"])
cloid = "0x" + "%032x" % int(time.time())
action = {"type": "order", "grouping": "na", "orders": [
    {"a": btc, "b": True, "p": str(round(mid * 0.99)), "s": "0.001", "r": False, "t": {"limit": {"tif": "Gtc"}}, "c": cloid}]}
print(post("/exchange", {"action": action, "nonce": int(time.time() * 1000)}))
print(post("/info", {"type": "orderStatus", "user": "0x0", "oid": cloid}))
print(post("/exchange", {"action": {"type": "cancelByCloid", "cancels": [{"asset": btc, "cloid": cloid}]}, "nonce": int(time.time() * 1000)}))
