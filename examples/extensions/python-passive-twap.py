#!/usr/bin/env python3
"""Start one KERF Passive TWAP from plain Python (kerf.ext.v1) and watch it for a few polls.

Standard library only, Python 3.8+. The script talks to KERF on 127.0.0.1 and to nothing else.

By default it sends one passive_twap signal to POST /signals. A signal is idempotent: run the same
command again with the same --signal-id within 10 minutes and KERF starts nothing new, it answers
the first result again with deduplicated: true. With --task the script calls POST /tasks/twap
instead, which is not idempotent: two calls start two TWAPs.

Tokens (KERF: Setup -> Extensions & API -> switch the API on -> copy):
  KERF_TRADE_TOKEN  Trade token, needed to start the TWAP. KERF_TOKEN is the older name for it
                    and is still read as a fallback.
  KERF_READ_TOKEN   Read-Only token, used for GET /capabilities and GET /state when it is set
                    (without it the Trade token reads too)
  KERF_URL          http://127.0.0.1:8787/api/ext/v1 by default (the port is the desk's bind)

    PowerShell:      $env:KERF_TRADE_TOKEN = "<64 hex>"
    cmd.exe:         set KERF_TRADE_TOKEN=<64 hex>
    macOS / Linux:   export KERF_TRADE_TOKEN=<64 hex>

Usage:
  python python-passive-twap.py --coin BTC --side buy --usd 200 --minutes 10
  python python-passive-twap.py --coin xyz:NVDA --side sell --usd 500 --minutes 30 --mode catch_up --price-guard 141
  python python-passive-twap.py --coin xyz:NVDA --side buy --usd 500 --minutes 30 --split
  python python-passive-twap.py --coin BTC --side buy --usd 200 --minutes 10 --task
  python python-passive-twap.py --coin BTC --side buy --usd 200 --minutes 10 --signal-id my-twap-1

Before you run it:
  - KERF must be in PAPER mode, or pass --i-know-this-is-live: in LIVE mode this places real orders.
  - The size is fixed in contracts when the TWAP starts (--usd at the current mid).
  - The TWAP keeps running in KERF after this script ends. Stop it in the desk, or stop every
    engine with POST /emergency/cancel-all.
  - --split is refused (403 coin_not_allowed) while Allowed Markets is set in KERF, because a
    split may trade other deployers' listings of the same contract.
"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

DEFAULT_URL = "http://127.0.0.1:8787/api/ext/v1"
SOURCE = "python-twap"

for _stream in (sys.stdout, sys.stderr):
    try:  # KERF's messages can hold non-ASCII text: don't crash on a console that can't show it
        _stream.reconfigure(errors="replace")
    except (AttributeError, ValueError):
        pass


def base_url():
    """KERF_URL with /api/ext/v1 appended when it is missing (http://127.0.0.1:8787 is enough)."""
    url = (os.environ.get("KERF_URL") or DEFAULT_URL).strip().rstrip("/")
    if not url.endswith("/api/ext/v1"):
        url += "/api/ext/v1"
    return url


BASE = base_url()


def env_token(*names):
    for name in names:
        value = (os.environ.get(name) or "").strip()
        if value:
            return value
    return None


def log(text=""):
    print(text, flush=True)


class KerfError(Exception):
    """KERF's error envelope {"code", "message", "hint"}, or a transport failure."""

    def __init__(self, status, code, message, hint="", retry_after=None):
        super().__init__(message)
        self.status, self.code, self.message, self.hint, self.retry_after = status, code, message, hint, retry_after

    def __str__(self):
        head = f"HTTP {self.status} {self.code}" if self.status else self.code
        text = f"{head}: {self.message}"
        if self.hint:
            text += f"\n    hint: {self.hint}"
        if self.retry_after:
            text += f"\n    retry after: {self.retry_after} s"
        return text


def error_from(status, raw, retry_after=None):
    """Plain-text answers (the desk's local-only check) become a KerfError too."""
    text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
    try:
        body = json.loads(text)
        error = body.get("error") if isinstance(body, dict) else None
        if isinstance(error, dict):
            return KerfError(status, error.get("code", "?"), error.get("message", ""), error.get("hint", ""), retry_after)
    except ValueError:
        pass
    return KerfError(status, f"http_{status}", text.strip()[:300] or "(empty answer)")


# Calls to KERF never go through a proxy: the token must not leave this computer.
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def call(method, path, token, body=None, timeout=30):
    """One request; returns the `data` field or raises KerfError."""
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(BASE + path, data=data, method=method)
    request.add_header("Authorization", "Bearer " + token)
    request.add_header("X-KERF-Source", SOURCE)
    if data is not None:
        request.add_header("Content-Type", "application/json")
    try:
        with _OPENER.open(request, timeout=timeout) as response:
            status, raw = response.status, response.read()
    except urllib.error.HTTPError as error:
        raise error_from(error.code, error.read(), error.headers.get("Retry-After")) from None
    except (urllib.error.URLError, OSError) as error:
        reason = getattr(error, "reason", error)
        raise KerfError(0, "unreachable", f"cannot reach KERF at {BASE} ({reason})",
                        "is KERF running with the API switched on (Setup -> Extensions & API), and is KERF_URL right?") from None
    try:
        payload = json.loads(raw.decode("utf-8") or "{}")
    except (UnicodeDecodeError, ValueError):
        # e.g. a KERF_URL typo: the desk answers unknown paths with its page (200, HTML)
        raise KerfError(status, "bad_answer", f"{BASE}{path} did not answer with KERF's JSON: {raw[:80]!r}",
                        "check KERF_URL: it ends in /api/ext/v1, e.g. http://127.0.0.1:8787/api/ext/v1") from None
    if not isinstance(payload, dict) or payload.get("ok") is not True:
        raise KerfError(200, "unexpected", f"unexpected answer: {str(payload)[:200]}")
    return payload.get("data")


def num(value, spec=",.2f", none="-"):
    if value is None:
        return none
    try:
        return format(value, spec)
    except (TypeError, ValueError):
        return str(value)


def what_to_do(error, args):
    """The 403 and 429 answers in this script's own terms. Nothing was started in any of them."""
    if error.code == "insufficient_scope":
        return "KERF_TRADE_TOKEN holds the Read-Only token: copy the Trade token (Setup -> Extensions & API)"
    if error.code == "extension_cap":
        return "lower --usd, or raise Max Order USD in Setup -> Extensions & API"
    if error.code == "coin_not_allowed" and args.split:
        return ("Allowed Markets is set in KERF, and then a split is always refused (it may trade other deployers' "
                "listings). Run it without --split, or clear Allowed Markets in Setup -> Extensions & API")
    if error.code == "coin_not_allowed":
        return f"add {args.coin} to Allowed Markets in Setup -> Extensions & API, or leave that list empty"
    if error.code == "browser_refused":
        return "KERF saw an Origin or Sec-Fetch-* header and took the request for a web page's: call KERF directly"
    if error.code == "http_403":  # plain text, from the desk's local-only check
        return "KERF only accepts requests addressed to 127.0.0.1 or localhost: check KERF_URL"
    if error.status == 429 and error.retry_after:
        return f"too many requests: wait {error.retry_after} s, then run the same command again"
    if error.status == 429:
        return "the desk's rate guard holds new entries back for a moment: run the same command again later"
    return ""


def build_body(args, signal_id):
    """The body of POST /signals (default) or POST /tasks/twap (--task): the same TWAP either way."""
    if args.task:
        body = {"coin": args.coin, "side": args.side, "usd": args.usd, "duration_min": args.minutes}
    else:
        body = {"signal_id": signal_id, "action": "passive_twap", "coin": args.coin, "side": args.side,
                "size_usd": args.usd, "duration_min": args.minutes}
    body["mode"] = args.mode
    if args.price_guard is not None:
        body["price_guard"] = args.price_guard
    if args.split:
        body["split"] = True
    body["source"] = SOURCE
    return body


def start(args, trade_token):
    """Sends the request and prints the answer; returns the task id, or None when KERF refused."""
    signal_id = args.signal_id or f"python-twap-{int(time.time())}-{os.urandom(3).hex()}"
    path = "/tasks/twap" if args.task else "/signals"
    # --usd and --minutes are floats, so a repeat sends the very same JSON (200.0, never 200):
    # KERF compares the body of a repeated signal_id, and 200 and 200.0 would be two signals.
    body = build_body(args, signal_id)
    log(f"POST {path}  {json.dumps(body)}")
    try:
        answer = call("POST", path, trade_token, body)
    except KerfError as error:
        log(f"KERF refused it: {error}")
        advice = what_to_do(error, args)
        if advice:
            log(f"    what to do: {advice}")
        if error.status == 429 and not args.task:
            log(f"    a repeat with --signal-id {signal_id} cannot start a second TWAP")
        return None
    if not isinstance(answer, dict):
        log(f"unexpected answer: {json.dumps(answer)[:300]}")
        return None
    log(json.dumps(answer, indent=2))
    if args.task:
        task_id, result = answer.get("id"), answer
    else:
        task_id, result = answer.get("task_id"), answer.get("result") or {}
        if answer.get("deduplicated") is True:
            log(f"signal {signal_id} was sent before: KERF started nothing new and answered the first result again")
        else:
            log(f"signal {signal_id} accepted (the same command with --signal-id {signal_id} is safe to repeat for 10 minutes)")
    if task_id is None:
        log("the answer names no task: nothing to watch")
        return None
    venues = ", ".join(result.get("venues") or []) or args.coin
    seconds = num((result.get("slice_interval_ms") or 0) / 1000.0, "g")
    log(f"Passive TWAP #{task_id} on {venues}: {result.get('slices')} slices, one every {seconds} s")
    return task_id


def watch(read_token, task_id, polls, every):
    """GET /state a few times: the TWAP's entry in tasks.passive_twap and the session's TWAP numbers."""
    for n in range(1, polls + 1):
        try:
            state = call("GET", "/state", read_token)
        except KerfError as error:
            log(f"poll {n}/{polls}: KERF refused GET /state: {error}")
            return 1
        tasks = state.get("tasks") or {}
        entry = None
        for item in tasks.get("passive_twap") or []:
            if item.get("id") == task_id:
                entry = item
        if entry is None:
            log(f"poll {n}/{polls}: TWAP #{task_id} is not in tasks.passive_twap: it has finished or was canceled")
            return 0
        card = state.get("scorecard") or {}
        log(f"poll {n}/{polls}: tasks.passive_twap has {json.dumps(entry)}")
        log(f"    TWAPs of this session: saved ${num(card.get('twap_saved_usd'), ',.4f')} "
            f"({num(card.get('twap_saved_bps'), '+.2f')} bps) against taking each slice at its start, "
            f"which would have cost ${num(card.get('twap_usd'))} for the size filled so far")
        if n < polls:
            time.sleep(every)
    log(f"TWAP #{task_id} keeps running in KERF. Stop it in the desk, or stop every engine with POST /emergency/cancel-all.")
    return 0


def main():
    parser = argparse.ArgumentParser(
        description="Start one KERF Passive TWAP and watch it in GET /state (standard library only).",
        epilog="environment: KERF_TRADE_TOKEN or KERF_TOKEN (required), KERF_READ_TOKEN (optional, for the reads), "
               f"KERF_URL (default {DEFAULT_URL})",
    )
    parser.add_argument("--coin", required=True, help="market, by its exact name (HIP-3: dex:SYMBOL), e.g. BTC or xyz:NVDA")
    parser.add_argument("--side", required=True, choices=["buy", "sell"], help="buy or sell")
    parser.add_argument("--usd", required=True, type=float, help="total size in USD (at least 10, at most KERF's Max Order USD)")
    parser.add_argument("--minutes", required=True, type=float, help="duration in minutes, 1 to 1440")
    parser.add_argument("--mode", choices=["carry", "strict_passive", "catch_up"], default="carry",
                        help="carry: what a slice leaves goes into the next, the rest is taken at the end (default); "
                             "strict_passive: post-only orders only; catch_up: 80%% into each slice window, "
                             "take what the schedule is behind by with IOC orders")
    parser.add_argument("--price-guard", type=float, default=None, metavar="PRICE",
                        help="the highest price to buy at, or the lowest to sell at (default: no limit)")
    parser.add_argument("--split", action="store_true",
                        help="split across the deployers that list the same contract (refused while Allowed Markets is set)")
    parser.add_argument("--signal-id", default="", metavar="ID",
                        help="signal_id to send (default: a new one each run). The same id and options again within "
                             "10 minutes start nothing new")
    parser.add_argument("--task", action="store_true", help="call POST /tasks/twap instead of POST /signals (not idempotent)")
    parser.add_argument("--polls", type=int, default=5, help="how many times to read GET /state afterwards (default 5, 0 = none)")
    parser.add_argument("--every", type=float, default=5.0, metavar="SECONDS", help="pause between the polls (default 5)")
    parser.add_argument("--i-know-this-is-live", dest="allow_live", action="store_true",
                        help="run even when KERF is in LIVE mode (real orders)")
    args = parser.parse_args()

    infinity = float("inf")
    if not 0 < args.usd < infinity:
        parser.error("--usd must be a positive number")
    if not 1 <= args.minutes <= 1440:
        parser.error("--minutes must be between 1 and 1440")
    if args.price_guard is not None and not 0 < args.price_guard < infinity:
        parser.error("--price-guard must be a positive price")
    if args.polls < 0 or not 1 <= args.every <= 3600:
        parser.error("--polls must be 0 or more, --every between 1 and 3600 seconds")
    if args.task and args.signal_id:
        parser.error("--signal-id belongs to a signal: drop it, or drop --task")

    trade_token = env_token("KERF_TRADE_TOKEN", "KERF_TOKEN")
    if not trade_token:
        log("Set KERF_TRADE_TOKEN to KERF's Trade token (Setup -> Extensions & API -> switch on -> copy).")
        return 2
    read_token = env_token("KERF_READ_TOKEN") or trade_token

    try:
        try:
            caps = call("GET", "/capabilities", read_token)
        except KerfError as error:
            log(f"KERF refused GET /capabilities: {error}")
            return 1
        mode = str(caps.get("exec_mode"))
        limits = caps.get("limits") or {}
        allowed = ", ".join(limits.get("allowed_coins") or []) or "all"
        log(f"KERF {caps.get('version')} on {caps.get('network')}, mode {mode.upper()}, "
            f"extension cap ${num(limits.get('max_order_usd'))}, markets extensions may trade: {allowed}")
        if "POST tasks/twap" not in (caps.get("endpoints") or []):
            log("This KERF has no Passive TWAP in its API: update KERF.")
            return 2
        if mode != "paper" and not args.allow_live:
            log("KERF is in LIVE mode: this would place real orders. Switch KERF to PAPER mode "
                "(or pass --i-know-this-is-live).")
            return 2
        task_id = start(args, trade_token)
        if task_id is None:
            return 1
        if args.polls == 0:
            return 0
        return watch(read_token, task_id, args.polls, args.every)
    except KeyboardInterrupt:
        log("\nstopped (a TWAP that was started keeps running in KERF)")
        return 130


if __name__ == "__main__":
    sys.exit(main())
