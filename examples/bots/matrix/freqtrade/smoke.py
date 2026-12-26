#!/usr/bin/env python3
"""Freqtrade itself, trading (dry_run off) against KERF's PAPER desk: one trade opens, gets its stop, and closes.
The key is made up on the spot; `ccxt_config.urls` is the only KERF part of the configuration.
KERF_PAIR, KERF_TIMEFRAME and KERF_STARTUP_CANDLES (REPLAY: a strategy that needs history before its tape) change the defaults."""
import json
import os
import pathlib
import secrets
import signal
import sqlite3
import subprocess
import sys
import time

here = pathlib.Path(__file__).resolve().parent
url = os.environ["KERF_BASE_URL"]
pair = os.environ.get("KERF_PAIR", "ETH/USDC:USDC")
timeframe = os.environ.get("KERF_TIMEFRAME", "1m")
startup = int(os.environ.get("KERF_STARTUP_CANDLES", "1"))
work = pathlib.Path(os.environ.get("KERF_MATRIX_DIR", ".")).resolve() / "freqtrade"
(work / "data").mkdir(parents=True, exist_ok=True)
address, key = "0x" + secrets.token_hex(20), "0x" + secrets.token_hex(32)
kerf = {"urls": {"api": {"public": url, "private": url, "ws": {"public": "ws" + url[4:] + "/ws"}}}}
book = {"price_side": "other", "use_order_book": True, "order_book_top": 1}
config = {
    "dry_run": False, "trading_mode": "futures", "margin_mode": "isolated", "stake_currency": "USDC",
    "stake_amount": 60, "max_open_trades": 1, "timeframe": timeframe, "strategy": "KerfSmoke",
    "entry_pricing": book, "exit_pricing": book, "unfilledtimeout": {"entry": 2, "exit": 2, "unit": "minutes"},
    "exchange": {"name": "hyperliquid", "walletAddress": address, "privateKey": key,
                 "pair_whitelist": [pair], "pair_blacklist": [], "ccxt_config": kerf},
    "pairlists": [{"method": "StaticPairList"}], "db_url": f"sqlite:///{work / 'trades.sqlite'}",
    "internals": {"process_throttle_secs": 5}, "initial_state": "running", "force_entry_enable": False,
}
(work / "config.json").write_text(json.dumps(config))
log = open(work / "freqtrade.log", "w")
bot = subprocess.Popen(env={**os.environ, "KERF_STARTUP_CANDLES": str(startup)}, args=[str(pathlib.Path(sys.executable).parent / "freqtrade"), "trade", "-c", str(work / "config.json"),
                        "--strategy-path", str(here), "--userdir", str(work / "data")], stdout=log, stderr=log)
row, orders = None, []
end = time.time() + 300
while time.time() < end and bot.poll() is None:
    time.sleep(3)
    try:
        with sqlite3.connect(work / "trades.sqlite") as db:
            row = db.execute("select id, is_open, open_rate, close_rate, exit_reason from trades order by id limit 1").fetchone()
            orders = db.execute("select ft_order_side, status, filled from orders where ft_trade_id = 1 order by id").fetchall()
    except sqlite3.Error:
        continue
    if row and not row[1]:
        break
if bot.poll() is None:
    bot.send_signal(signal.SIGINT)
    try:
        bot.wait(40)
    except subprocess.TimeoutExpired:
        bot.kill()
said = (work / "freqtrade.log").read_text().replace(url, "http://kerf")
bad = [line for line in said.splitlines() if " ERROR " in line or "Traceback" in line]
closed = bool(row) and not row[1] and row[4] == "smoke"
seen = [int(line.rsplit(" ", 1)[1]) for line in said.splitlines() if "KERF-CANDLES " in line]
warm = bool(seen) and max(seen) >= startup
stopped = any(side == "stoploss" for side, *_ in orders)
for name, ok, why in (("a trade opened and closed", closed, row), ("its stop stood on the exchange", stopped, orders), ("no errors in its log", not bad, bad[:3]),
                      (f"it had {startup} candles before its first signal", warm, seen[-3:])):
    print(f"{'PASS' if ok else 'FAIL'} freqtrade {name}{'' if ok else f': {why}'}")
print("orders:", orders)
done = sum((closed, stopped, not bad, warm))
print(f"MATRIX freqtrade: {done} passed, {4 - done} failed")
sys.exit(done != 4)
