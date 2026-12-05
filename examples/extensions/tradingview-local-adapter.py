#!/usr/bin/env python3
"""TradingView -> KERF local adapter (standard library only, Python 3.8+).

Turns TradingView alerts (webhooks) into KERF signals, on your computer:

    TradingView --HTTPS--> tunnel --> this adapter (127.0.0.1:9898) --> KERF (127.0.0.1:8787)
                           (Cloudflare Tunnel / ngrok)    POST /webhook       POST /api/ext/v1/signals

kerf.exe still connects to nothing but Hyperliquid, and the Trade token never leaves this
computer: the tunnel reaches only this adapter, and only the adapter talks to KERF.

Each POST /webhook goes through these steps:
  1. rate limit: 2 webhooks a second (bursts of 4), else 429; body up to 16 KB, else 413
  2. the body must be a JSON object (400) whose "secret" equals KERF_TV_SECRET, compared in
     constant time (hmac.compare_digest); a wrong secret gets 401 and is not forwarded
  3. build the signal:
     - signal_id = "<coin>|<the alert's id>" if KERF accepts that as it is (1-128 visible
       ASCII characters, no " or \\), else "tv-" + 32 hex of its SHA-256, so two different ids,
       or one id on two charts, never become one signal. Without an id: 32 hex of a SHA-256
       of the alert minus the secret, which stays the same when TradingView resends it.
     - source = "tv-<strategy>" in the characters KERF accepts (letters, digits, ._:-), else
       "tradingview"
     - only the signal fields below are passed on; "secret", "strategy" and "id" are dropped
       and any other field is refused (400), because a typo must not silently drop a stop
     - "buy"/"sell" (TradingView's {{strategy.order.action}}) mean maker_buy / maker_sell;
       numbers in quotes become numbers
  4. POST it to /api/ext/v1/signals with the Trade token and answer with KERF's own JSON and
     status code. Duplicates are forwarded too: KERF's signal_id memory (10 minutes) answers
     them with deduplicated: true, so nothing trades twice.
One log line per webhook; the secret and the token are never logged.

Signal fields passed on: action, coin, size_usd, max_risk_usd, sl_pct, tp_pct, side, leg_b,
direction, fraction, maker, orders, start_bps, end_bps, profile, offset_ticks, slice_usd,
stealth, shield (docs/extensions.md describes each).

Environment:
  KERF_TV_SECRET    the shared secret, at least 16 characters (required). Make one with
                    python -c "import secrets; print(secrets.token_hex(24))"
  KERF_TRADE_TOKEN  KERF's Trade token (required; the older name KERF_TOKEN also works)
  KERF_READ_TOKEN   KERF's Read-Only token (--self-test only)
  KERF_URL          http://127.0.0.1:8787/api/ext/v1 by default

Run it, then expose it through a tunnel (TradingView calls only ports 80 and 443, and a
tunnel gives you an HTTPS address without opening anything on your router):
  python tradingview-local-adapter.py
  cloudflared tunnel --url http://127.0.0.1:9898      -> https://<random>.trycloudflare.com
  ngrok http 127.0.0.1:9898                           -> https://<random>.ngrok-free.app
The TradingView webhook URL is then https://<that address>/webhook. The secret is what
protects the adapter: anyone who knows the address and the secret can send signals (within
KERF's extension order cap and Allowed Markets). Never point a tunnel at KERF itself (port
8787): KERF refuses non-local requests anyway, and the adapter is the only thing that should
ever hold the Trade token.

A TradingView alert message (Alert -> Message; Notifications -> Webhook URL):
  {
    "secret": "<KERF_TV_SECRET>",
    "id": "{{ticker}}-{{strategy.order.id}}-{{timenow}}",
    "action": "maker_buy",
    "coin": "BTC",
    "size_usd": 250,
    "sl_pct": 1.5,
    "tp_pct": 3,
    "strategy": "my-strat"
  }
or, from a strategy: "action": "{{strategy.order.action}}". Keep {{ticker}} and {{timenow}}
(or another changing value) in "id": two alerts with the same id within 10 minutes are one
signal for KERF, and the same strategy on two charts fires the same order id in the same second.

Self-test against a running KERF in PAPER mode (needs KERF_TRADE_TOKEN and KERF_READ_TOKEN;
it makes its own secret):
  python tradingview-local-adapter.py --self-test [--coin BTC]
It starts the adapter on a free loopback port and checks: (a) a wrong secret gets 401 from the
adapter; (b) a valid alert is forwarded and KERF accepts it (a $12 paper Smart Maker buy);
(c) the same alert again gets deduplicated: true; (d) the same signal sent straight to KERF
with the Read-Only token gets 403 insufficient_scope. PASS/FAIL per step, exit code 1 on a FAIL.
"""

import argparse
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DEFAULT_URL = "http://127.0.0.1:8787/api/ext/v1"
MAX_BODY = 16 * 1024
RATE_PER_S, BURST = 2.0, 4.0
# The signal fields KERF accepts (besides signal_id and source, which the adapter sets).
SIGNAL_FIELDS = {
    "action": str, "coin": str, "size_usd": float, "max_risk_usd": float, "sl_pct": float, "tp_pct": float,
    "side": str, "leg_b": str, "direction": str, "fraction": float, "maker": bool, "orders": int,
    "start_bps": float, "end_bps": float, "profile": str, "offset_ticks": int, "slice_usd": float,
    "stealth": bool, "shield": bool,
}
ADAPTER_FIELDS = ("secret", "id", "strategy")
ACTION_ALIASES = {"buy": "maker_buy", "sell": "maker_sell"}
LOOPBACK = ("127.0.0.1", "localhost", "::1")

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(errors="replace")
    except (AttributeError, ValueError):
        pass


def base_url():
    url = (os.environ.get("KERF_URL") or DEFAULT_URL).strip().rstrip("/")
    if not url.endswith("/api/ext/v1"):
        url += "/api/ext/v1"
    return url


BASE = base_url()
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # loopback only, never via a proxy


def log(text):
    print(time.strftime("%Y-%m-%dT%H:%M:%SZ ", time.gmtime()) + text, flush=True)


def env_token(*names):
    for name in names:
        value = (os.environ.get(name) or "").strip()
        if value:
            return value
    return None


def envelope(code, message, hint=""):
    return {"ok": False, "error": {"code": code, "message": message, "hint": hint}}


class AlertError(Exception):
    def __init__(self, message, hint=""):
        super().__init__(message)
        self.message, self.hint = message, hint


def finite(value):
    """math.isfinite, also for an integer too large for a float (JSON allows 400 digits)."""
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def coerce(name, value, kind):
    """TradingView substitutes placeholders as text: accept "250" for 250 and "true" for true."""
    if kind is str:
        if not isinstance(value, str):
            raise AlertError(f"{name} must be text, got {json.dumps(value)}")
        return value.strip()
    if kind is bool:
        if isinstance(value, bool):
            return value
        if isinstance(value, str) and value.strip().lower() in ("true", "false"):
            return value.strip().lower() == "true"
        raise AlertError(f"{name} must be true or false, got {json.dumps(value)}")
    if isinstance(value, bool):
        raise AlertError(f"{name} must be a number, got {json.dumps(value)}")
    if isinstance(value, str):
        try:
            value = float(value.strip())
        except ValueError:
            raise AlertError(f"{name} must be a number, got {json.dumps(value)}") from None
    if not isinstance(value, (int, float)) or not finite(value):
        raise AlertError(f"{name} must be a finite number, got {json.dumps(value)[:40]}")
    if kind is int:
        if float(value) != int(value):
            raise AlertError(f"{name} must be a whole number, got {json.dumps(value)}")
        return int(value)
    return value


def source_tag(strategy):
    """tv-<strategy> in the characters KERF accepts for a source (letters, digits, ._:-), 32 at most."""
    text = re.sub(r"[^A-Za-z0-9._:-]+", "-", str(strategy if strategy is not None else "")).strip("-")
    return ("tv-" + text)[:32].rstrip("-") if text else "tradingview"


KERF_SIGNAL_ID = re.compile(r'[!#-\[\]-~]{1,128}')  # 1-128 visible ASCII characters except " and \


def signal_id_for(alert):
    """"<coin>|<id>" when KERF accepts it as it is, else "tv-" + a hash of it (no lossy clean-up:
    ids that differ only in non-ASCII text must stay two signals). Without an id, a stable hash
    of the alert minus its secret, so a retried alert gets the same signal_id. The coin is part
    of the id because the same strategy on two charts fires the same order id in the same second."""
    raw = alert.get("id")
    if raw is not None and str(raw).strip():
        text = str(raw).strip()
        coin = alert.get("coin")
        if isinstance(coin, str) and coin.strip():
            text = f"{coin.strip()}|{text}"
        return text if KERF_SIGNAL_ID.fullmatch(text) else "tv-" + hashlib.sha256(text.encode("utf-8")).hexdigest()[:32]
    canonical = json.dumps({k: v for k, v in alert.items() if k != "secret"}, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:32]


def alert_to_signal(alert):
    """The KERF signal for a TradingView alert (the secret is not checked here)."""
    unknown = sorted(name for name in alert if name not in SIGNAL_FIELDS and name not in ADAPTER_FIELDS)
    if unknown:
        raise AlertError(f"unknown field(s) in the alert: {', '.join(unknown)}",
                         "allowed: " + ", ".join(sorted(SIGNAL_FIELDS)) + " (plus secret, id and strategy)")
    signal = {}
    for name, kind in SIGNAL_FIELDS.items():
        if alert.get(name) is not None:
            signal[name] = coerce(name, alert[name], kind)
    if "action" in signal:
        action = signal["action"].lower()
        signal["action"] = ACTION_ALIASES.get(action, action)
    signal["source"] = source_tag(alert.get("strategy"))
    signal["signal_id"] = signal_id_for(alert)
    return signal


def kerf_post(path, body, token, source):
    """(status, raw body, content type, retry-after) of one POST to KERF."""
    data = json.dumps(body, sort_keys=True, separators=(",", ":")).encode("utf-8")
    request = urllib.request.Request(BASE + path, data=data, method="POST")
    request.add_header("Authorization", "Bearer " + token)
    request.add_header("Content-Type", "application/json")
    request.add_header("X-KERF-Source", source)
    try:
        with _OPENER.open(request, timeout=20) as response:
            status, raw, content_type = response.status, response.read(), response.headers.get("Content-Type", "application/json")
        try:
            json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            # Not KERF's API (a KERF_URL typo lands on the desk's page, which answers 200 with
            # HTML): the signal was not delivered, and TradingView must not hear "200".
            body = envelope("kerf_bad_answer", f"{BASE}{path} answered HTTP {status} without KERF's JSON: the signal was not delivered",
                            "check KERF_URL: it ends in /api/ext/v1, e.g. http://127.0.0.1:8787/api/ext/v1")
            return 502, json.dumps(body).encode("utf-8"), "application/json", None
        return status, raw, content_type, None
    except urllib.error.HTTPError as error:
        return error.code, error.read(), error.headers.get("Content-Type", "application/json"), error.headers.get("Retry-After")
    except socket.timeout:
        body = envelope("kerf_timeout", "KERF did not answer within 20 s", "the signal may still have been executed: resending it with the same id is safe")
        return 504, json.dumps(body).encode("utf-8"), "application/json", None
    except (urllib.error.URLError, OSError) as error:
        reason = getattr(error, "reason", error)
        if isinstance(reason, socket.timeout):
            body = envelope("kerf_timeout", "KERF did not answer within 20 s", "the signal may still have been executed: resending it with the same id is safe")
            return 504, json.dumps(body).encode("utf-8"), "application/json", None
        body = envelope("kerf_unreachable", f"cannot reach KERF at {BASE} ({reason})", "is KERF running, with the API switched on (Setup -> Extensions & API)?")
        return 502, json.dumps(body).encode("utf-8"), "application/json", None


def kerf_get(path, token):
    request = urllib.request.Request(BASE + path, method="GET")
    request.add_header("Authorization", "Bearer " + token)
    request.add_header("X-KERF-Source", "tv-adapter")
    try:
        with _OPENER.open(request, timeout=10) as response:
            return 200, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        raw = error.read().decode("utf-8", "replace")
        try:
            return error.code, json.loads(raw)
        except ValueError:
            return error.code, envelope(f"http_{error.code}", raw.strip()[:200])
    except (urllib.error.URLError, OSError, ValueError) as error:
        return 0, envelope("kerf_unreachable", f"cannot reach KERF at {BASE} ({getattr(error, 'reason', error)})")


def summarize(status, raw):
    try:
        body = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, AttributeError):
        return f"{status} {raw[:120]!r}"
    if isinstance(body, dict) and body.get("ok") is True and isinstance(body.get("data"), dict):
        data = body["data"]
        what = "deduplicated" if data.get("deduplicated") else "accepted"
        return f"{status} {what}, task #{data.get('task_id')}"
    error = body.get("error") if isinstance(body, dict) else None
    if isinstance(error, dict):
        return f"{status} {error.get('code')}: {error.get('message')}"
    return f"{status}"


class Bucket:
    def __init__(self, rate, burst):
        self.rate, self.burst, self.tokens, self.last = rate, burst, burst, time.monotonic()
        self.lock = threading.Lock()

    def take(self):
        with self.lock:
            now = time.monotonic()
            self.tokens = min(self.burst, self.tokens + (now - self.last) * self.rate)
            self.last = now
            if self.tokens >= 1.0:
                self.tokens -= 1.0
                return True
            return False


class AdapterServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = os.name != "nt"  # on Windows SO_REUSEADDR would let another program take the port

    def __init__(self, address, secret, trade_token):
        if ":" in address[0]:
            self.address_family = socket.AF_INET6
        super().__init__(address, Handler)
        self.secret = secret.encode("utf-8")
        self.trade_token = trade_token
        self.bucket = Bucket(RATE_PER_S, BURST)

    def shutdown_request(self, request):
        """Lingering close: after answering, drain what the client still sends (bounded), so the
        close does not reset the connection before the client has read the answer."""
        try:
            request.shutdown(socket.SHUT_WR)
            request.settimeout(0.5)
            for _ in range(16):
                if not request.recv(65536):
                    break
        except OSError:
            pass
        self.close_request(request)


class Handler(BaseHTTPRequestHandler):
    server_version = "kerf-tv-adapter/1.0"
    sys_version = ""
    timeout = 15  # a client that sends nothing for 15 s is dropped

    def log_message(self, fmt, *args):  # one line per webhook is written by do_POST
        pass

    def reply(self, status, body, content_type="application/json", retry_after=None):
        raw = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        if retry_after:
            self.send_header("Retry-After", str(retry_after))
        self.end_headers()
        try:
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError, socket.timeout):
            pass  # TradingView stopped waiting; the signal was handled all the same
        return status, raw

    def do_GET(self):
        self.reply(404, envelope("no_such_path", "this adapter only takes POST /webhook", "point the TradingView webhook at https://<tunnel>/webhook"))

    def do_POST(self):
        started = time.monotonic()
        peer = self.headers.get("X-Forwarded-For") or self.headers.get("CF-Connecting-IP") or self.client_address[0]
        status, raw, detail = self.handle_webhook()
        log(f"webhook from {peer}: {detail} -> {summarize(status, raw)} ({(time.monotonic() - started) * 1000:.0f} ms)")

    def handle_webhook(self):
        # read the body before answering: a client only reliably sees the answer once the
        # server has read what it sent
        self.close_connection = True
        if self.headers.get("Transfer-Encoding"):
            return self.reply(411, envelope("length_required", "send the body with a Content-Length")) + ("chunked body",)
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.reply(411, envelope("length_required", "send the body with a Content-Length")) + ("no length",)
        if length < 0 or length > MAX_BODY:
            if 0 < length <= 1024 * 1024:  # read and drop a sanely sized excess, so the 413 arrives
                self.rfile.read(length)
            return self.reply(413, envelope("alert_too_large", f"the alert is {length} bytes, the limit is {MAX_BODY}")) + ("too large",)
        try:
            body = self.rfile.read(length)
        except (socket.timeout, OSError):
            return self.reply(400, envelope("bad_alert", "the body did not arrive")) + ("body timeout",)
        if urllib.parse.urlsplit(self.path).path != "/webhook":
            return self.reply(404, envelope("no_such_path", "this adapter only takes POST /webhook")) + ("wrong path",)
        if not self.server.bucket.take():
            return self.reply(429, envelope("adapter_rate_limited", "more than 2 webhooks a second", "slow the alerts down"), retry_after=1) + ("rate limited",)
        try:
            alert = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError, RecursionError):  # deep nesting: RecursionError on older Pythons
            return self.reply(400, envelope("bad_alert", "the body is not JSON", "the alert message must be a JSON object")) + ("not JSON",)
        if not isinstance(alert, dict):
            return self.reply(400, envelope("bad_alert", "the alert message must be a JSON object")) + ("not an object",)
        secret = alert.get("secret")
        if not isinstance(secret, str) or not hmac.compare_digest(secret.encode("utf-8"), self.server.secret):
            return self.reply(401, envelope("bad_secret", "wrong or missing secret", "the alert's \"secret\" must equal KERF_TV_SECRET")) + ("wrong secret, not forwarded",)
        try:
            signal = alert_to_signal(alert)
        except AlertError as error:
            return self.reply(400, envelope("bad_alert", error.message, error.hint)) + ("invalid alert",)
        status, raw, content_type, retry_after = kerf_post("/signals", signal, self.server.trade_token, signal["source"])
        detail = f"signal {signal['signal_id']} {signal.get('action')} {signal.get('coin', '')} ({signal['source']})"
        return self.reply(status, raw, content_type, retry_after) + (detail,)


def make_server(host, port, secret, trade_token):
    return AdapterServer((host, port), secret, trade_token)


def post_json(url, body):
    data = json.dumps(body).encode("utf-8")
    request = urllib.request.Request(url, data=data, method="POST", headers={"Content-Type": "application/json"})
    try:
        with _OPENER.open(request, timeout=30) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        raw = error.read().decode("utf-8", "replace")
        try:
            return error.code, json.loads(raw)
        except ValueError:
            return error.code, {"raw": raw}
    except (urllib.error.URLError, OSError, ValueError) as error:
        return 0, envelope("no_answer", str(getattr(error, "reason", error)))


def code_of(body):
    error = body.get("error") if isinstance(body, dict) else None
    return error.get("code") if isinstance(error, dict) else None


def self_test(coin):
    read_token = env_token("KERF_READ_TOKEN")
    trade_token = env_token("KERF_TRADE_TOKEN", "KERF_TOKEN")
    if not read_token or not trade_token:
        log("--self-test needs both KERF_TRADE_TOKEN and KERF_READ_TOKEN (Setup -> Extensions & API).")
        return 2
    status, caps = kerf_get("/capabilities", read_token)
    if status != 200:
        log(f"FAIL  KERF capabilities: {status} {code_of(caps)}: {(caps.get('error') or {}).get('message')}")
        return 1
    data = caps.get("data") or {}
    log(f"KERF {data.get('version')} on {data.get('network')}, mode {str(data.get('exec_mode')).upper()}, KERF_READ_TOKEN scope: {data.get('scope')}")
    if data.get("exec_mode") != "paper":
        log("KERF is in LIVE mode: the self-test sends a $12 order. Switch KERF to PAPER mode and run it again.")
        return 2

    secret = secrets.token_hex(24)
    os.environ["KERF_TV_SECRET"] = secret  # the self-test gives itself a fresh secret
    server = make_server("127.0.0.1", 0, secret, trade_token)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}/webhook"
    log(f"adapter on {url}")
    alert = {"secret": secret, "id": f"selftest-{secrets.token_hex(6)}", "action": "maker_buy", "coin": coin,
             "size_usd": 12, "strategy": "self-test"}
    results = []
    task = None

    def step(name, passed, detail):
        results.append(passed)
        log(f"{'PASS' if passed else 'FAIL'}  ({name}) {detail}")

    try:
        status, body = post_json(url, dict(alert, secret="wrong-" + secrets.token_hex(8)))
        step("a", status == 401 and code_of(body) == "bad_secret",
             f"a wrong secret is refused by the adapter and never forwarded: {status} {code_of(body)}")
        time.sleep(0.6)
        status, first = post_json(url, alert)
        task = (first.get("data") or {}).get("task_id")
        step("b", status == 200 and first.get("ok") is True and (first.get("data") or {}).get("deduplicated") is False and isinstance(task, int),
             f"a valid alert is forwarded and KERF accepts it: {status} " + (f"task #{task}" if task is not None else f"{code_of(first)}: {(first.get('error') or {}).get('message')}"))
        time.sleep(0.6)
        status, again = post_json(url, alert)
        repeat = again.get("data") or {}
        step("c", status == 200 and repeat.get("deduplicated") is True and repeat.get("task_id") == task,
             f"the same alert again is deduplicated by KERF: {status} deduplicated={json.dumps(repeat.get('deduplicated'))}, task #{repeat.get('task_id')}")
        signal = alert_to_signal(alert)
        status, raw, _, _ = kerf_post("/signals", signal, read_token, "tv-self-test")
        try:
            direct = json.loads(raw.decode("utf-8"))
        except ValueError:
            direct = {}
        step("d", status == 403 and code_of(direct) == "insufficient_scope",
             f"the same signal sent to KERF with the Read-Only token is refused: {status} {code_of(direct)}")
    finally:
        server.shutdown()
        server.server_close()
    if task is not None:
        log(f"note: the $12 paper Smart Maker #{task} on {coin} keeps working in the desk (stop it there, or let it fill).")
    passed = all(results)
    log("self-test " + ("PASSED" if passed else "FAILED"))
    return 0 if passed else 1


def main():
    parser = argparse.ArgumentParser(
        description="TradingView webhook -> KERF /api/ext/v1/signals adapter (standard library only).",
        epilog="environment: KERF_TV_SECRET, KERF_TRADE_TOKEN (or KERF_TOKEN), KERF_READ_TOKEN (--self-test), "
               f"KERF_URL (default {DEFAULT_URL})",
    )
    parser.add_argument("--host", default="127.0.0.1", help="address to listen on (default 127.0.0.1; keep it on loopback)")
    parser.add_argument("--port", type=int, default=9898, help="port to listen on (default 9898)")
    parser.add_argument("--self-test", action="store_true",
                        help="check the adapter against a running KERF in PAPER mode (needs KERF_TRADE_TOKEN and KERF_READ_TOKEN)")
    parser.add_argument("--coin", default="BTC", help="--self-test: a liquid market for the $12 paper order (default BTC)")
    args = parser.parse_args()
    if args.self_test:
        return self_test(args.coin)

    secret = os.environ.get("KERF_TV_SECRET") or ""
    if len(secret) < 16:
        print("Set KERF_TV_SECRET to a long random secret (at least 16 characters), e.g.\n"
              "  python -c \"import secrets; print(secrets.token_hex(24))\"\n"
              "and put the same value in the alert's \"secret\" field.", file=sys.stderr)
        return 2
    trade_token = env_token("KERF_TRADE_TOKEN", "KERF_TOKEN")
    if not trade_token:
        print("Set KERF_TRADE_TOKEN to KERF's Trade token (Setup -> Extensions & API).", file=sys.stderr)
        return 2
    if args.host not in LOOPBACK:
        print("\n" + "!" * 78 + f"\n!! WARNING: listening on {args.host}, not on loopback. Anything that can reach this\n"
              "!! address can send signals with the secret. Keep 127.0.0.1 and use a tunnel instead.\n" + "!" * 78 + "\n",
              file=sys.stderr, flush=True)
    try:
        server = make_server(args.host, args.port, secret, trade_token)
    except (OSError, OverflowError) as error:  # OverflowError: a port outside 0-65535
        print(f"cannot listen on {args.host}:{args.port}: {error}", file=sys.stderr)
        return 1
    status, caps = kerf_get("/capabilities", trade_token)
    if status == 200:
        data = caps.get("data") or {}
        mode = str(data.get("exec_mode")).upper()
        log(f"KERF {data.get('version')} on {data.get('network')}, mode {mode}" + (": signals place REAL orders" if mode == "LIVE" else ""))
    else:
        log(f"warning: KERF is not answering yet ({status} {code_of(caps)}); alerts will get its error until it does")
    log(f"listening on http://{args.host}:{args.port}/webhook -> {BASE}/signals")
    log(f"expose it with:  cloudflared tunnel --url http://127.0.0.1:{args.port}   or:  ngrok http 127.0.0.1:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log("stopped")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
