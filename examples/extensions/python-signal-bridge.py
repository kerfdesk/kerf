#!/usr/bin/env python3
"""KERF extensions API (kerf.ext.v1) from plain Python: a read tour, an event listener, a paper demo.

Standard library only, Python 3.8+. The script talks to KERF on 127.0.0.1 and to nothing else.

Tokens (KERF: Setup -> Extensions & API -> switch the API on -> copy):
  KERF_READ_TOKEN   Read-Only token, used for every read and for the event stream
  KERF_TRADE_TOKEN  Trade token, only --demo needs it (POST /signals). KERF_TOKEN is the older
                    name for it and is still read as a fallback.
  KERF_URL          http://127.0.0.1:8787/api/ext/v1 by default (the port is the desk's bind)

    PowerShell:      $env:KERF_READ_TOKEN = "<64 hex>"
    cmd.exe:         set KERF_READ_TOKEN=<64 hex>
    macOS / Linux:   export KERF_READ_TOKEN=<64 hex>

Usage:
  python python-signal-bridge.py                  read tour: capabilities, one market's tick /
                                                  lot / leverage, radar top rows, scorecard, candles
  python python-signal-bridge.py --coin xyz:NVDA --class hip3 --top 3 --interval 15m
  python python-signal-bridge.py --listen         stream events forever (reconnects by itself)
  python python-signal-bridge.py --listen --topics fill,markout,guard_trip
  python python-signal-bridge.py --demo [COIN]    PAPER mode only: one $12 maker_sell signal,
                                                  sent twice (KERF answers the repeat with
                                                  deduplicated: true), then its fill and its
                                                  +5 s / +30 s markouts from the stream

KerfStream below is a small RFC 6455 client: masked client frames, pong with the ping's
payload, close handshake, continuation frames, 16/64-bit lengths. Put your own logic in on_event().
"""

import argparse
import base64
import hashlib
import json
import os
import random
import socket
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_URL = "http://127.0.0.1:8787/api/ext/v1"
SOURCE = "python-bridge"
TOPICS = ("fill", "markout", "toxic_retreat", "guard_trip", "radar_signal", "funding_flip")
# Configuration errors that retrying will not fix.
FATAL_CODES = {"unauthorized", "insufficient_scope", "browser_refused", "bad_request", "bad_url", "bad_handshake", "http_403"}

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
    """Plain-text answers (the desk's local-only check, a malformed query string) become a KerfError too."""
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


def call(method, path, token, body=None, query=None, timeout=20):
    """One request; returns the `data` field or raises KerfError."""
    url = BASE + path + ("?" + urllib.parse.urlencode(query) if query else "")
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(url, data=data, method=method)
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


# WebSocket (RFC 6455)
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_MESSAGE = 16 * 1024 * 1024


class StreamClosed(Exception):
    def __init__(self, code=1006, reason="connection lost"):
        super().__init__(f"{code} {reason}")
        self.code, self.reason = code, reason


class KerfStream:
    """WebSocket client for /api/ext/v1/stream: text messages, no extensions. recv() answers
    pings, joins fragmented messages and handles close."""

    def __init__(self, token, topics=None, timeout=10.0):
        parts = urllib.parse.urlsplit(BASE)
        if parts.scheme != "http":
            raise KerfError(0, "bad_url", f"KERF_URL must start with http:// (KERF serves plain HTTP on loopback): {BASE}")
        host, port = parts.hostname or "127.0.0.1", parts.port or 80
        path = parts.path.rstrip("/") + "/stream"
        if topics:
            path += "?topics=" + urllib.parse.quote(",".join(topics), safe=",")
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        self.sock, self.buf, self.fragments = None, b"", None
        try:
            self.sock = socket.create_connection((host, port), timeout=timeout)
            host_header = f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
            # The token goes in a header of the upgrade request, never in the URL. No Origin
            # header: KERF refuses anything that looks like a browser.
            request = (f"GET {path} HTTP/1.1\r\nHost: {host_header}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                       f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer {token}\r\n"
                       f"X-KERF-Source: {SOURCE}\r\n\r\n")
            self.sock.sendall(request.encode("ascii"))
            status_line, headers = self._read_head(timeout)
            status = int(status_line.split()[1])
        except (OSError, ValueError, IndexError) as error:
            self._close_socket()
            raise KerfError(0, "unreachable", f"cannot open the stream at {host}:{port} ({error})",
                            "is KERF running with the API switched on, and is KERF_URL right?") from None
        if status != 101:
            body = self._read_body(headers, timeout)
            self._close_socket()
            raise error_from(status, body, headers.get("retry-after"))
        expected = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
        if headers.get("sec-websocket-accept") != expected or headers.get("upgrade", "").lower() != "websocket":
            self._close_socket()
            raise KerfError(101, "bad_handshake", "the WebSocket handshake answer is not valid", "is KERF_URL pointing at KERF?")

    def _read_head(self, timeout):
        self.sock.settimeout(timeout)
        data = b""
        while b"\r\n\r\n" not in data:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise OSError("connection closed during the handshake")
            data += chunk
            if len(data) > 65536:
                raise OSError("handshake answer too large")
        head, self.buf = data.split(b"\r\n\r\n", 1)
        lines = head.decode("iso-8859-1").split("\r\n")
        headers = {}
        for line in lines[1:]:
            name, _, value = line.partition(":")
            headers[name.strip().lower()] = value.strip()
        return lines[0], headers

    def _read_body(self, headers, timeout):
        try:
            length = int(headers.get("content-length") or 0)
        except ValueError:
            length = 0
        body = self.buf
        try:
            self.sock.settimeout(timeout)
            while len(body) < length:
                chunk = self.sock.recv(65536)
                if not chunk:
                    break
                body += chunk
        except OSError:
            pass
        return body[:length] if length else body

    def _send(self, opcode, payload=b""):
        """One frame; client frames are always masked (RFC 6455, 5.3)."""
        if self.sock is None:
            raise OSError("the stream is closed")
        header = bytearray([0x80 | opcode])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header += struct.pack("!H", length)
        else:
            header.append(0x80 | 127)
            header += struct.pack("!Q", length)
        mask = os.urandom(4)
        masked = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
        self.sock.settimeout(10)
        self.sock.sendall(bytes(header) + mask + masked)

    def send_text(self, text):
        self._send(0x1, text.encode("utf-8"))

    def _parse_frame(self):
        """A complete frame from the buffer as (fin, opcode, payload), or None if incomplete."""
        buf = self.buf
        if len(buf) < 2:
            return None
        first, second = buf[0], buf[1]
        if first & 0x70:
            raise self._fail(1002, "reserved bits set (no extension was negotiated)")
        fin, opcode = bool(first & 0x80), first & 0x0F
        if second & 0x80:
            raise self._fail(1002, "a server must not mask its frames")
        length, offset = second & 0x7F, 2
        if length == 126:
            if len(buf) < 4:
                return None
            length, offset = struct.unpack("!H", buf[2:4])[0], 4
        elif length == 127:
            if len(buf) < 10:
                return None
            length, offset = struct.unpack("!Q", buf[2:10])[0], 10
        if opcode not in (0x0, 0x1, 0x2, 0x8, 0x9, 0xA):
            raise self._fail(1002, f"unknown opcode {opcode}")
        if opcode >= 0x8 and (not fin or length > 125):
            raise self._fail(1002, "invalid control frame")
        if length > MAX_MESSAGE:
            raise self._fail(1009, "frame too large")
        if len(buf) < offset + length:
            return None
        payload = buf[offset:offset + length]
        self.buf = buf[offset + length:]
        return fin, opcode, payload

    def _next_frame(self, deadline):
        while True:
            frame = self._parse_frame()
            if frame is not None:
                return frame
            if self.sock is None:
                raise StreamClosed(1006, "the stream is closed")
            wait = None if deadline is None else deadline - time.monotonic()
            if wait is not None and wait <= 0:
                return None
            self.sock.settimeout(wait)
            try:
                chunk = self.sock.recv(65536)
            except socket.timeout:
                return None
            except OSError as error:
                self._close_socket()
                raise StreamClosed(1006, str(error)) from None
            if not chunk:
                self._close_socket()
                raise StreamClosed(1006, "connection closed by KERF")
            self.buf += chunk

    def recv(self, timeout=None):
        """The next text message (str), or None if nothing complete arrived within `timeout`
        seconds. Raises StreamClosed when the connection ends."""
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            frame = self._next_frame(deadline)
            if frame is None:
                return None
            fin, opcode, payload = frame
            if opcode == 0x9:  # ping (KERF sends one every 15 s): pong with the same payload
                try:
                    self._send(0xA, payload)
                except OSError:
                    pass
                continue
            if opcode == 0xA:  # an unsolicited pong
                continue
            if opcode == 0x8:  # close: answer with the same code, then stop
                code = struct.unpack("!H", payload[:2])[0] if len(payload) >= 2 else 1005
                reason = payload[2:].decode("utf-8", "replace")
                try:
                    self._send(0x8, payload[:2])
                except OSError:
                    pass
                self._close_socket()
                raise StreamClosed(code, reason or "closed by KERF")
            if opcode in (0x1, 0x2):
                if self.fragments is not None:
                    raise self._fail(1002, "a new message inside a fragmented one")
                if not fin:
                    self.fragments = (opcode, [payload])
                    continue
                kind, data = opcode, payload
            else:  # 0x0: continuation
                if self.fragments is None:
                    raise self._fail(1002, "a continuation frame without a first frame")
                self.fragments[1].append(payload)
                if sum(len(part) for part in self.fragments[1]) > MAX_MESSAGE:
                    raise self._fail(1009, "message too large")
                if not fin:
                    continue
                kind, data = self.fragments[0], b"".join(self.fragments[1])
                self.fragments = None
            if kind == 0x2:  # KERF only sends text; ignore binary messages
                continue
            try:
                return data.decode("utf-8")
            except UnicodeDecodeError:
                raise self._fail(1007, "invalid UTF-8 in a text message") from None

    def _fail(self, code, reason):
        try:
            self._send(0x8, struct.pack("!H", code) + reason.encode("utf-8")[:120])
        except OSError:
            pass
        self._close_socket()
        return StreamClosed(code, reason)

    def close(self, code=1000):
        if self.sock is not None:
            try:
                self._send(0x8, struct.pack("!H", code))
            except OSError:
                pass
        self._close_socket()

    def _close_socket(self):
        if self.sock is not None:
            try:
                self.sock.close()
            except OSError:
                pass
            self.sock = None


def parse_message(text):
    try:
        message = json.loads(text)
        return message if isinstance(message, dict) else {"type": "unknown", "raw": text}
    except ValueError:
        return {"type": "unknown", "raw": text}


def num(value, spec=",.2f", none="-"):
    if value is None:
        return none
    try:
        return format(value, spec)
    except (TypeError, ValueError):
        return str(value)


def usd(value):
    if value is None:
        return "-"
    return ("-" if value < 0 else "+") + "$" + format(abs(value), ",.4f")


def utc(ms):
    return time.strftime("%Y-%m-%d %H:%M:%SZ", time.gmtime(ms / 1000.0)) if ms else "-"


def on_event(message):
    """Called for every stream message; here it only prints it. Swap in your own logic."""
    kind = message.get("type")
    data = message.get("data") if isinstance(message.get("data"), dict) else {}
    try:
        if kind == "hello":
            log(f"stream open: {message.get('network')} / {str(message.get('exec_mode')).upper()}, "
                f"topics {', '.join(message.get('topics') or [])}, heartbeat {message.get('heartbeat_ms')} ms")
        elif kind in ("heartbeat", "pong"):
            pass
        elif kind == "session":  # KERF restarted while connected: network, mode or account switched
            log(f"SESSION   KERF now runs {data.get('network')} / {str(data.get('exec_mode')).upper()}")
        elif kind == "lagged":
            log(f"WARNING: this client read too slowly, KERF dropped {message.get('skipped')} events")
        elif kind == "fill":
            log(f"fill      {data['side']} {data['sz']} {data['coin']} @ {data['px']}  ${num(data['notional'])}  "
                f"{data['liquidity']}  fee {num(data.get('fee'), '.6f')}  [{data['owner']}]  trade {data['trade_id']}")
        elif kind == "markout":
            verdict = "good entry" if data["bps"] >= 0 else "adverse selection"
            log(f"markout   +{data['horizon_s']:>2}s  {data['coin']} {'BUY' if data['is_buy'] else 'SELL'}  "
                f"{data['bps']:+.2f} bps ({usd(data['usd'])})  {verdict}  trade {data['id']}")
        elif kind == "guard_trip":
            log(f"GUARD     {data['coin']}{' (drill)' if data.get('drill') else ''}: {data['message']}")
        elif kind == "toxic_retreat":
            log(f"shield    {data['owner']} {data['coin']}: {data['text']}")
        elif kind == "funding_flip":
            log(f"funding   {data['owner']} {data['coin']}: {data['text']}")
        elif kind == "radar_signal":
            log(f"radar     {data['coin']}  {data['label']} ({data['module']}): {data['summary']}")
        else:
            log(f"{kind}: {json.dumps(message)[:300]}")
    except (KeyError, TypeError, ValueError):
        log(f"unreadable {kind} message: {json.dumps(message)[:300]}")


def show_capabilities(token):
    caps = call("GET", "/capabilities", token)
    limits = caps.get("limits") or {}
    allowed = ", ".join(limits.get("allowed_coins") or []) or "all"
    log(f"KERF {caps.get('version')}  {caps.get('schema')}  {caps.get('network')} / {str(caps.get('exec_mode')).upper()}  "
        f"(this token: {caps.get('scope')})")
    log(f"  extension order cap ${num(limits.get('max_order_usd'))} per task, markets extensions may trade: {allowed}")
    log(f"  buckets: reads {num(limits.get('read_per_s'), 'g')}/s (bursts of {num(limits.get('read_burst'), 'g')}), "
        f"trading {num(limits.get('trade_per_s'), 'g')}/s (bursts of {num(limits.get('trade_burst'), 'g')}); "
        f"{limits.get('max_streams')} streams; a signal_id is remembered {limits.get('signal_ttl_s')} s")
    log(f"  modules: {', '.join(caps.get('modules') or []) or 'none'}")
    return caps


def show_market(token, coin):
    market = call("GET", "/markets", token, query={"coin": coin})["markets"][0]
    leverage = market.get("leverage") or {}
    fees = market.get("fees_bps") or {}
    kind = f"HIP-3 on {market['dex']}" if market.get("hip3") else "validator perp"
    log(f"\nMarket {market['coin']} ({kind}, asset {market['asset_id']})")
    log(f"  tick {market.get('tick_size') or '- (no price yet)'}   lot {market['lot_size']}   minimum ${num(market['min_order_usd'], 'g')}")
    log(f"  leverage {leverage.get('value')}x {'cross' if leverage.get('cross') else 'isolated'} ({leverage.get('source')}, "
        f"max {market['max_leverage']}x)   margin {market.get('margin_mode') or ('isolated only' if market.get('only_isolated') else 'normal')}"
        f"{'   ISO-ADL' if market.get('iso_adl') else ''}{'   growth mode' if market.get('growth_mode') else ''}")
    log(f"  fees: taker {num(fees.get('taker'))} bps, maker {num(fees.get('maker'))} bps, KERF {num(fees.get('builder'))} bps")
    log(f"  mark {num(market.get('mark'), ',.8g')}  oracle {num(market.get('oracle'), ',.8g')}  mid {num(market.get('mid'), ',.8g')}  "
        f"funding {num(market.get('funding_apr_pct'), '+.2f')}% APR  24 h volume ${num(market.get('volume_24h_usd'), ',.0f')}")


def show_radar(token, klass, top):
    snapshot = call("GET", "/radar", token, query={"class": klass, "min_volume_usd": 250000})
    radar = snapshot["radar"]
    log(f"\nEdge Radar ({klass}, >= $250k/24 h): {radar['stats']['markets']} markets, "
        f"{'connected' if snapshot.get('connected') else 'DISCONNECTED'}")
    for row in radar["dislocations"][:top]:
        flags = (" ISO-ADL" if row.get("iso") else "") + (f" {row['oi_flag']}" if row.get("oi_flag") else "")
        log(f"  {row['coin']:<16} mark-oracle {row['dislocation_bps']:+8.1f} bps   funding {row['funding_apr_pct']:+8.1f}% APR   "
            f"vol ${row['volume_usd'] / 1e6:,.1f}M{flags}")
    for row in radar["arbs"][:top]:
        log(f"  gap {row['base']:<10} buy {row['long']} / sell {row['short']}: edge {row['edge_bps']:+.1f} bps, "
            f"net executable {num(row.get('net_exec_bps'), '+.1f')} bps")
    for row in radar["funding"][:top]:
        log(f"  funding {row['coin']:<16} {row['apr_pct']:+8.1f}% APR, earns {row['earns']}")
    for hit in snapshot.get("rule_hits", [])[:top]:
        log(f"  rule hit {hit['coin']}: {hit['label']} ({hit['summary']})")


def show_scorecard(token):
    report = call("GET", "/scorecard", token)
    card = report["scorecard"]
    minutes = report.get("uptime_ms", 0) // 60000
    log(f"\nExecution Scorecard ({report['network']} / {report['exec_mode']}, up {minutes // 60}h{minutes % 60:02d}m): "
        f"net ${num(card['net_usd'], '+,.2f')} = value ${num(card['value_usd'])} - KERF fee ${num(card['kerf_fee_usd'])}")
    log(f"  fee saved ${num(card['fee_saved_usd'])} ({num(card.get('fee_saved_bps'))} bps), impact saved ${num(card['impact_saved_usd'])}, "
        f"shield ${num(card['shield_saved_usd'])} ({card['retreats']} retreats, {num(card.get('confirmed_pct'), '.0f')}% confirmed)")
    log(f"  markouts: +5 s {num(card.get('markout_5s_bps'), '+.2f')} bps over {card['markouts_5s']}, "
        f"+30 s {num(card.get('markout_30s_bps'), '+.2f')} bps over {card['markouts_30s']}; "
        f"{card['fills']} fills, ${num(card['volume_usd'])} volume")


def show_candles(token, coin, interval, count):
    answer = call("GET", "/candles", token, query={"coin": coin, "interval": interval, "limit": count})
    log(f"\nCandles {answer['coin']} {answer['interval']} (from {answer['source']}): {len(answer['candles'])}")
    for candle in answer["candles"]:
        log(f"  {utc(candle['t'])}  o {candle['o']:<10g} h {candle['h']:<10g} l {candle['l']:<10g} c {candle['c']:<10g} "
            f"v {candle['v']:<12g} n {candle['n']}")


def read_tour(token, args):
    try:
        show_capabilities(token)
    except KerfError as error:
        log(f"KERF refused GET /capabilities: {error}")
        return 1
    status = 0
    for step in (lambda: show_market(token, args.coin), lambda: show_radar(token, args.klass, args.top),
                 lambda: show_scorecard(token), lambda: show_candles(token, args.coin, args.interval, args.candles)):
        try:
            step()
        except KerfError as error:
            log(f"\nKERF refused: {error}")
            status = 1
    return status


def demo(read_token, trade_token, coin, timeout, allow_live):
    try:
        caps = call("GET", "/capabilities", read_token)
    except KerfError as error:
        log(f"KERF refused GET /capabilities: {error}")
        return 1
    mode = str(caps.get("exec_mode"))
    log(f"KERF {caps.get('version')} on {caps.get('network')}, mode {mode.upper()}")
    if mode != "paper" and not allow_live:
        log("KERF is in LIVE mode: the demo would send a real $12 order. Switch KERF to PAPER mode "
            "(or pass --i-know-this-is-live).")
        return 2
    if not trade_token:
        log("--demo sends a signal, which needs the Trade token: set KERF_TRADE_TOKEN "
            "(Setup -> Extensions & API -> Trade token).")
        return 2

    # subscribe before sending, so the fill cannot slip by between the signal and the subscription
    try:
        stream = KerfStream(read_token, ["fill", "markout"])
    except KerfError as error:
        log(f"cannot open the stream: {error}")
        return 1
    try:
        hello = parse_message(stream.recv(10) or "{}")
        if hello.get("type") != "hello":
            log("the stream sent no hello within 10 s")
            return 1
        on_event(hello)

        # offset_ticks -1 steps one tick in front of the queue (never crossing the spread), so
        # the paper order fills quickly
        signal = {
            "signal_id": f"python-bridge-demo-{int(time.time())}-{os.urandom(3).hex()}",
            "action": "maker_sell",
            "coin": coin,
            "size_usd": 12,
            "offset_ticks": -1,
            "source": SOURCE,
        }
        try:
            first = call("POST", "/signals", trade_token, signal)
        except KerfError as error:
            log(f"KERF refused the signal: {error}")
            return 1
        task = first.get("task_id")
        log(f"signal {signal['signal_id']}: {first.get('status')}, Smart Maker task #{task}, deduplicated: {json.dumps(first.get('deduplicated'))}")

        # the very same request again, like a retried webhook: no second task
        try:
            again = call("POST", "/signals", trade_token, signal)
        except KerfError as error:
            log(f"KERF refused the repeat: {error}")
            return 1
        if again.get("deduplicated") is True and again.get("task_id") == task:
            log(f"same signal again: KERF answered deduplicated: true (first seen {utc(again.get('first_seen_ms'))}), "
                f"the same task #{task}, nothing new started")
        else:
            log(f"UNEXPECTED: the repeat was not deduplicated: {json.dumps(again)}")

        # fills of our task, then their +5 s / +30 s markouts
        owner = f"engine#{task}"
        log(f"waiting up to {timeout:.0f} s for the fill of task #{task} ({owner}) ...")
        deadline = time.monotonic() + timeout
        fills, markouts = {}, set()
        while time.monotonic() < deadline:
            text = stream.recv(min(1.0, max(0.05, deadline - time.monotonic())))
            if text is None:
                continue
            message = parse_message(text)
            data = message.get("data") if isinstance(message.get("data"), dict) else {}
            kind = message.get("type")
            if kind == "fill" and data.get("owner") == owner:
                fills[data.get("trade_id")] = data
                on_event(message)
                # the +30 s markout arrives about 30 s after the fill
                deadline = max(deadline, time.monotonic() + 40)
            elif kind == "markout" and data.get("id") in fills:
                markouts.add((data.get("id"), data.get("horizon_s")))
                on_event(message)
                if all((trade, horizon) in markouts for trade in fills for horizon in (5, 30)):
                    break
            elif kind in ("lagged", "session"):
                on_event(message)
    except StreamClosed as closed:
        log(f"the stream closed: {closed.code} {closed.reason}")
        return 1
    finally:
        stream.close()
    if not fills:
        log(f"no fill within {timeout:.0f} s: task #{task} keeps working in the desk (stop it there, or let it fill).")
        return 0
    missing = [f"trade {trade} +{horizon}s" for trade in fills for horizon in (5, 30) if (trade, horizon) not in markouts]
    log(f"done: {len(fills)} fill(s), {len(markouts)} markout(s)" + (f"; still missing {', '.join(missing)}" if missing else ""))
    log(f'The paper position stays open: close it in the desk, or send {{"action": "close_position", "coin": "{coin}"}}.')
    return 0


def listen(token, topics):
    backoff = 1.0
    while True:
        try:
            stream = KerfStream(token, topics)
        except KerfError as error:
            if error.code in FATAL_CODES:
                log(f"cannot open the stream: {error}")
                return 2
            log(f"cannot open the stream ({error.code}: {error.message}); retrying in {backoff:.0f} s")
            time.sleep(backoff + random.uniform(0, 0.5))
            backoff = min(backoff * 2, 30.0)
            continue
        last = time.monotonic()
        try:
            while True:
                text = stream.recv(1.0)
                now = time.monotonic()
                if text is None:
                    if now - last > 45:  # three heartbeats missed: the connection is dead
                        raise StreamClosed(1006, "no message for 45 s")
                    continue
                last = now
                message = parse_message(text)
                if message.get("type") == "hello":
                    backoff = 1.0
                on_event(message)
        except StreamClosed as closed:
            log(f"stream closed ({closed.code} {closed.reason}); reconnecting in {backoff:.0f} s")
        finally:
            stream.close()
        time.sleep(backoff + random.uniform(0, 0.5))
        backoff = min(backoff * 2, 30.0)


def main():
    parser = argparse.ArgumentParser(
        description="KERF Local Extensions & Automation API bridge (standard library only).",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="environment: KERF_READ_TOKEN (reads, stream), KERF_TRADE_TOKEN or KERF_TOKEN (--demo), "
               f"KERF_URL (default {DEFAULT_URL})",
    )
    parser.add_argument("--coin", default="BTC", help="market of the read tour, by its exact name (HIP-3: dex:SYMBOL); default BTC")
    parser.add_argument("--class", dest="klass", choices=["all", "hip3", "crypto"], default="all", help="radar class (default all)")
    parser.add_argument("--top", type=int, default=5, help="radar rows per table (default 5)")
    parser.add_argument("--interval", choices=["1m", "5m", "15m", "1h"], default="5m", help="candle interval (default 5m)")
    parser.add_argument("--candles", type=int, default=5, help="how many candles to show (default 5)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--demo", nargs="?", const="BTC", metavar="COIN",
                      help="PAPER mode only: one $12 maker_sell signal on COIN (default BTC), sent twice, then its fill and markouts")
    mode.add_argument("--listen", action="store_true", help="stream events forever, reconnecting with backoff")
    parser.add_argument("--topics", default="", help="--listen: comma-separated topics (default all: " + ",".join(TOPICS) + ")")
    parser.add_argument("--timeout", type=float, default=60.0, help="--demo: seconds to wait for the fill (default 60)")
    parser.add_argument("--i-know-this-is-live", dest="allow_live", action="store_true",
                        help="--demo: run even when KERF is in LIVE mode (a real $12 order)")
    args = parser.parse_args()

    read_token = env_token("KERF_READ_TOKEN")
    trade_token = env_token("KERF_TRADE_TOKEN", "KERF_TOKEN")
    if not read_token:
        if not trade_token:
            log("Set KERF_READ_TOKEN to KERF's Read-Only token (Setup -> Extensions & API -> switch on -> copy).")
            return 2
        log("note: KERF_READ_TOKEN is not set, reading with the Trade token")
        read_token = trade_token
    try:
        if args.listen:
            return listen(read_token, [t.strip() for t in args.topics.split(",") if t.strip()])
        if args.demo:
            return demo(read_token, trade_token, args.demo, args.timeout, args.allow_live)
        return read_tour(read_token, args)
    except KeyboardInterrupt:
        log("\nstopped")
        return 130


if __name__ == "__main__":
    sys.exit(main())
