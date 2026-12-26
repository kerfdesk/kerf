#!/usr/bin/env python3
"""The official hyperliquid-python-sdk against KERF's PAPER desk: every call a trading bot makes, only base_url changed."""
import os
import time

import eth_account
from hyperliquid.exchange import Exchange
from hyperliquid.info import Info
from hyperliquid.utils.types import Cloid

from checks import Checks

URL = os.environ["KERF_BASE_URL"]
COIN = "ETH"
c = Checks("python-sdk")
wallet = eth_account.Account.create()
me = wallet.address
info = Info(URL)
ex = Exchange(wallet, URL, account_address=me)
heard = {"allMids": [], "l2Book": [], "userFills": [], "orderUpdates": []}
for kind, extra in (("allMids", {}), ("l2Book", {"coin": COIN}), ("userFills", {"user": me}), ("orderUpdates", {"user": me})):
    info.subscribe({"type": kind, **extra}, heard[kind].append)


def status(answer):
    return answer["response"]["data"]["statuses"][0]


mid = float(c.run("all_mids", info.all_mids, lambda a: float(a[COIN]) > 0)[COIN])
sz = round(50 / mid, 4)
low = round(mid * 0.98, 1)
c.run("meta", info.meta, lambda a: len(a["universe"]) > 50)
c.run("user_state", lambda: info.user_state(me), lambda a: float(a["marginSummary"]["accountValue"]) > 0)
c.run("spot_user_state", lambda: info.spot_user_state(me), lambda a: a["balances"][0]["coin"] == "USDC")
c.run("user_fees", lambda: info.user_fees(me), lambda a: float(a["userCrossRate"]) > 0)
c.run("update_leverage", lambda: ex.update_leverage(3, COIN, False), lambda a: a["status"] == "ok")

cloid = Cloid.from_int(int(time.time() * 1000))
placed = c.run("order Alo with a cloid", lambda: ex.order(COIN, True, sz, low, {"limit": {"tif": "Alo"}}, cloid=cloid), lambda a: "resting" in status(a))
oid = status(placed)["resting"]["oid"]
c.run("open_orders", lambda: info.open_orders(me), lambda a: any(o["oid"] == oid for o in a))
c.run("frontend_open_orders", lambda: info.frontend_open_orders(me), lambda a: any(o["orderType"] == "Limit" for o in a))
c.run("query_order_by_cloid", lambda: info.query_order_by_cloid(me, cloid), lambda a: a["order"]["status"] == "open")
c.run("modify_order", lambda: ex.modify_order(oid, COIN, True, sz, round(low * 0.999, 1), {"limit": {"tif": "Alo"}}, cloid=cloid), lambda a: "resting" in status(a))
c.run("cancel_by_cloid", lambda: ex.cancel_by_cloid(COIN, cloid), lambda a: status(a) == "success")
c.run("a canceled order says so", lambda: info.query_order_by_cloid(me, cloid), lambda a: a["order"]["status"] == "canceled")
c.run("bulk_orders", lambda: ex.bulk_orders([
    {"coin": COIN, "is_buy": True, "sz": sz, "limit_px": round(low * k, 1), "order_type": {"limit": {"tif": "Gtc"}}, "reduce_only": False}
    for k in (0.99, 0.98)]), lambda a: len(a["response"]["data"]["statuses"]) == 2)
c.run("bulk_cancel", lambda: ex.bulk_cancel([{"coin": COIN, "oid": o["oid"]} for o in info.open_orders(me) if o["coin"] == COIN]), lambda a: status(a) == "success")

c.run("market_open (5% slippage)", lambda: ex.market_open(COIN, True, sz), lambda a: "filled" in status(a))
c.soon("the position", lambda: info.user_state(me), lambda a: any(p["position"]["coin"] == COIN and float(p["position"]["szi"]) > 0 for p in a["assetPositions"]))
c.soon("user_fills", lambda: info.user_fills(me), lambda a: a and a[0]["coin"] == COIN)
c.run("user_fills_by_time", lambda: info.user_fills_by_time(me, int(time.time() * 1000) - 60_000), lambda a: len(a) >= 1)
stop = {"trigger": {"triggerPx": round(mid * 0.95, 1), "isMarket": True, "tpsl": "sl"}}
c.run("a stop", lambda: ex.order(COIN, False, sz, round(mid * 0.9, 1), stop, reduce_only=True), lambda a: "resting" in status(a))
take = {"trigger": {"triggerPx": round(mid * 1.05, 1), "isMarket": False, "tpsl": "tp"}}
c.run("a take-profit limit", lambda: ex.order(COIN, False, sz, round(mid * 1.05, 1), take, reduce_only=True), lambda a: "resting" in status(a))
c.run("both rest as triggers", lambda: info.frontend_open_orders(me), lambda a: sorted(o["orderType"] for o in a if o["coin"] == COIN) == ["Stop Market", "Take Profit Limit"])
c.run("cancel the triggers", lambda: ex.bulk_cancel([{"coin": COIN, "oid": o["oid"]} for o in info.open_orders(me) if o["coin"] == COIN]), lambda a: all(s == "success" for s in a["response"]["data"]["statuses"]))
c.run("market_close", lambda: ex.market_close(COIN), lambda a: "filled" in status(a))
c.soon("flat", lambda: info.user_state(me), lambda a: not any(p["position"]["coin"] == COIN and float(p["position"]["szi"]) for p in a["assetPositions"]))
c.run("historical_orders", lambda: info.historical_orders(me), lambda a: len(a) >= 5)

# KERF's own intent through the SDK's plain post: no signature is read
intent = {"type": "kerfIntent", "intent": "smart_maker", "client_id": f"sm-{int(time.time())}", "coin": COIN, "side": "buy", "usd": 20, "limit_px": low}
send = lambda action: ex.post("/exchange", {"action": action, "nonce": int(time.time() * 1000), "signature": {}})
c.run("kerfIntent smart_maker", lambda: send(intent), lambda a: a["status"] == "ok" and a["response"]["data"]["state"] == "working")
c.run("the same intent again is the same work", lambda: send(intent), lambda a: a["response"]["data"]["deduplicated"] is True)
c.run("the same client_id with another body", lambda: send({**intent, "usd": 30}), lambda a: a["status"] == "err")
c.soon("it rests as the bot's order", lambda: info.open_orders(me), lambda a: any(o["coin"] == COIN for o in a))
c.run("kerfIntent says how it goes", lambda: info.post("/info", {"type": "kerfIntent", "client_id": intent["client_id"]}), lambda a: a["filled_sz"] == "0")
c.run("kerfIntentCancel", lambda: send({"type": "kerfIntentCancel", "client_id": intent["client_id"]}), lambda a: a["status"] == "ok")
c.soon("nothing of it rests", lambda: info.open_orders(me), lambda a: not any(o["coin"] == COIN for o in a))

c.run("schedule_cancel is not 'ok'", lambda: ex.schedule_cancel(int(time.time() * 1000) + 60_000), lambda a: a["status"] == "err")
c.run("approve_builder_fee is not sent", lambda: ex.approve_builder_fee("0x" + "1" * 40, "0.01%"), lambda a: a["status"] == "err")
for kind in heard:
    c.soon(f"ws {kind}", lambda kind=kind: heard[kind], lambda a: len(a) > 0, 25)  # allMids: one in 12 s
c.run("ws orderUpdates: each end once", lambda: [u["order"]["oid"] for m in heard["orderUpdates"] for u in m["data"] if u["status"] in ("filled", "canceled")],
      lambda a: len(a) >= 5 and len(a) == len(set(a)))
info.disconnect_websocket()
c.end()
