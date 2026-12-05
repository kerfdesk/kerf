#!/usr/bin/env python3
"""KERF -> Telegram alert forwarder (standard library only, Python 3.8+).

KERF never contacts Telegram (kerf.exe only connects to the Hyperliquid API hosts); this script
does, from your computer. It reads KERF's local event stream (WS /api/ext/v1/stream) with the
Read-Only token, which cannot trade, and posts short messages to your chat:

    FILL SELL 0.00012 BTC @ 98512 ($11.82, maker) [engine#12]
    MARKOUT +5s BTC SELL: +3.20 bps (+$0.0038) good
    GUARD TRIP xyz:NVDA: DEPLOYER ORACLE ANOMALY ...
    FUNDING FLIP pair#7 xyz:NVDA: ...
    SESSION KERF now runs mainnet / LIVE      (a network, mode or account switch in the desk)

Setup:
  1. Telegram: talk to @BotFather -> /newbot -> copy the bot token.
  2. Send any message to your bot, then open https://api.telegram.org/bot<TOKEN>/getUpdates
     in your browser and copy "chat": {"id": ...}. (Telegram puts the bot token in the URL
     path by design; this script never prints that URL.)
  3. KERF: Setup -> Extensions & API -> switch the API on -> copy the Read-Only token.

Environment:
  KERF_READ_TOKEN     KERF's Read-Only token (required; the Trade token is never needed here)
  KERF_URL            http://127.0.0.1:8787/api/ext/v1 by default
  TELEGRAM_BOT_TOKEN  from @BotFather (not needed with --dry-run)
  TELEGRAM_CHAT_ID    the chat, group or channel id (not needed with --dry-run)

Usage:
  python telegram-alert-forwarder.py --dry-run     print the messages instead of sending them
  python telegram-alert-forwarder.py               forward fill, markout, guard_trip, funding_flip
  python telegram-alert-forwarder.py --topics guard_trip,funding_flip --min-interval 3
  python telegram-alert-forwarder.py --topics intent,bots   what your bots' intents did (done, refused) and PAUSE BOTS

Telegram allows about one message a second per chat (20 a minute in groups), so lines that
arrive together go out as one message and a 429 from Telegram is waited out. The script
reconnects to KERF with exponential backoff and skips messages it cannot read.
"""

import argparse
import base64
import collections
import hashlib
import json
import os
import random
import socket
import struct
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_URL = "http://127.0.0.1:8787/api/ext/v1"
DEFAULT_TOPICS = "fill,markout,guard_trip,funding_flip"
SOURCE = "telegram-forwarder"
MAX_TEXT = 3900          # Telegram's limit is 4096 characters per message
MAX_QUEUE = 500          # lines waiting for Telegram; beyond this the oldest are dropped (and counted)
FATAL_CODES = {"unauthorized", "insufficient_scope", "browser_refused", "bad_request", "bad_url", "bad_handshake", "http_403"}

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


def log(text):
    print(time.strftime("%H:%M:%S ") + text, flush=True)


class KerfError(Exception):
    def __init__(self, status, code, message, hint=""):
        super().__init__(message)
        self.status, self.code, self.message, self.hint = status, code, message, hint

    def __str__(self):
        head = f"HTTP {self.status} {self.code}" if self.status else self.code
        return f"{head}: {self.message}" + (f" (hint: {self.hint})" if self.hint else "")


def error_from(status, raw):
    text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
    try:
        body = json.loads(text)
        error = body.get("error") if isinstance(body, dict) else None
        if isinstance(error, dict):
            return KerfError(status, error.get("code", "?"), error.get("message", ""), error.get("hint", ""))
    except ValueError:
        pass
    return KerfError(status, f"http_{status}", text.strip()[:300] or "(empty answer)")


_KERF_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # loopback only, never via a proxy


def kerf_get(path, token):
    request = urllib.request.Request(BASE + path, method="GET")
    request.add_header("Authorization", "Bearer " + token)
    request.add_header("X-KERF-Source", SOURCE)
    try:
        with _KERF_OPENER.open(request, timeout=10) as response:
            return json.loads(response.read().decode("utf-8")).get("data")
    except urllib.error.HTTPError as error:
        raise error_from(error.code, error.read()) from None
    except (urllib.error.URLError, OSError, ValueError) as error:
        raise KerfError(0, "unreachable", str(getattr(error, "reason", error))) from None


WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_MESSAGE = 16 * 1024 * 1024


class StreamClosed(Exception):
    def __init__(self, code=1006, reason="connection lost"):
        super().__init__(f"{code} {reason}")
        self.code, self.reason = code, reason


class KerfStream:
    """RFC 6455 client for /api/ext/v1/stream, the same one as in python-signal-bridge.py."""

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
            request = (f"GET {path} HTTP/1.1\r\nHost: {host_header}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                       f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer {token}\r\n"
                       f"X-KERF-Source: {SOURCE}\r\n\r\n")
            self.sock.sendall(request.encode("ascii"))
            status_line, headers = self._read_head(timeout)
            status = int(status_line.split()[1])
        except (OSError, ValueError, IndexError) as error:
            self._close_socket()
            raise KerfError(0, "unreachable", f"cannot reach KERF at {host}:{port} ({error})") from None
        if status != 101:
            body = self._read_body(headers, timeout)
            self._close_socket()
            raise error_from(status, body)
        expected = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
        if headers.get("sec-websocket-accept") != expected or headers.get("upgrade", "").lower() != "websocket":
            self._close_socket()
            raise KerfError(101, "bad_handshake", "the WebSocket handshake answer is not valid")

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

    def _parse_frame(self):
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
        """The next text message, or None if nothing complete arrived within `timeout` s."""
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            frame = self._next_frame(deadline)
            if frame is None:
                return None
            fin, opcode, payload = frame
            if opcode == 0x9:  # ping: pong with the same payload
                try:
                    self._send(0xA, payload)
                except OSError:
                    pass
                continue
            if opcode == 0xA:
                continue
            if opcode == 0x8:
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
            else:
                if self.fragments is None:
                    raise self._fail(1002, "a continuation frame without a first frame")
                self.fragments[1].append(payload)
                if sum(len(part) for part in self.fragments[1]) > MAX_MESSAGE:
                    raise self._fail(1009, "message too large")
                if not fin:
                    continue
                kind, data = self.fragments[0], b"".join(self.fragments[1])
                self.fragments = None
            if kind == 0x2:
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


def money(value):
    return ("-" if value < 0 else "+") + "$" + format(abs(value), ",.4f")


def format_event(message):
    """One short line for a stream message, or None for messages that are not alerts."""
    kind = message.get("type")
    data = message.get("data") if isinstance(message.get("data"), dict) else {}
    if kind in ("hello", "heartbeat", "pong"):
        return None
    if kind == "session":  # KERF restarted while connected: network, mode or account switched
        return f"SESSION KERF now runs {data['network']} / {str(data['exec_mode']).upper()}"
    if kind == "fill":
        return (f"FILL {data['side']} {data['sz']:g} {data['coin']} @ {data['px']:g} "
                f"(${float(data['notional']):,.2f}, {data['liquidity']}) [{data['owner']}]")
    if kind == "markout":
        bps = float(data["bps"])
        tag = "good" if bps >= 0 else "ADVERSE"
        side = "BUY" if data.get("is_buy") else "SELL"
        return f"MARKOUT +{data['horizon_s']}s {data['coin']} {side}: {bps:+.2f} bps ({money(float(data['usd']))}) {tag}"
    if kind == "guard_trip":
        drill = " (drill)" if data.get("drill") else ""
        return f"GUARD TRIP {data['coin']}{drill}: {data['message']}"
    if kind == "funding_flip":
        return f"FUNDING FLIP {data['owner']} {data['coin']}: {data['text']}"
    if kind == "toxic_retreat":
        return f"SHIELD {data['owner']} {data['coin']}: {data['text']}"
    if kind == "radar_signal":
        return f"RADAR {data['coin']}: {data['label']} ({data['module']}) {data['summary']}"
    if kind == "intent":  # a bot's intent: only how it ended or why it was refused (fills have their own topic)
        name = f"{data.get('intent')} {data.get('side') or ''} {data.get('coin')} [{data.get('client_id')}]"
        if data.get("event") == "done":
            return f"INTENT {name} {str(data.get('state')).upper()}: filled {data.get('filled_usd')} USD at {data.get('avg_px')} - {data.get('reason') or 'no reason given'}"
        if data.get("event") == "refused":
            return f"INTENT {name} REFUSED ({data.get('code')}): {data.get('reason')}"
        return None
    if kind == "bots":
        return f"BOTS {'PAUSED' if data.get('paused') else 'RESUMED'}: {data.get('held')} task(s) held, {data.get('pulled_ladders')} ladder(s) pulled"
    if kind == "lagged":
        return f"WARNING: KERF dropped {message.get('skipped')} events for this forwarder (it read too slowly)"
    return f"{kind}: {json.dumps(data)[:300]}"


def telegram_send(bot_token, chat_id, text):
    """Returns (ok, retry_after_seconds_or_None, description). Never log the URL: it holds the token."""
    url = f"https://api.telegram.org/bot{bot_token}/sendMessage"
    body = json.dumps({"chat_id": chat_id, "text": text}).encode("utf-8")
    request = urllib.request.Request(url, data=body, method="POST", headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            payload = json.loads(response.read().decode("utf-8") or "{}")
            return bool(payload.get("ok")), None, payload.get("description", "")
    except urllib.error.HTTPError as error:
        try:
            payload = json.loads(error.read().decode("utf-8") or "{}")
        except ValueError:
            payload = {}
        if error.code == 429:  # too many messages: Telegram says how long to wait
            retry = float((payload.get("parameters") or {}).get("retry_after") or 5)
        elif error.code >= 500:  # Telegram's own trouble: retry with backoff
            retry = -1.0
        else:  # a refusal (wrong token, unknown chat, bot blocked): retrying will not help
            retry = None
        return False, retry, f"HTTP {error.code}: {payload.get('description', 'refused')}"
    except (urllib.error.URLError, OSError, ValueError) as error:
        return False, -1.0, f"network: {getattr(error, 'reason', error)}"


class Sender(threading.Thread):
    """Batches lines into as few messages as possible, at least `min_interval` s apart. A failed
    batch is retried (network, 429) or dropped (a refusal like a wrong token or chat id)."""

    def __init__(self, bot_token, chat_id, dry_run, min_interval):
        super().__init__(daemon=True)
        self.bot_token, self.chat_id, self.dry_run, self.min_interval = bot_token, chat_id, dry_run, min_interval
        self.lines = collections.deque()
        self.cond = threading.Condition()
        self.dropped = 0
        self.stopping = False
        self.idle = threading.Event()
        self.idle.set()

    def push(self, line):
        with self.cond:
            if len(self.lines) >= MAX_QUEUE:
                self.lines.popleft()
                self.dropped += 1
            self.lines.append(line)
            self.idle.clear()
            self.cond.notify()

    def stop(self, flush_seconds=5.0):
        with self.cond:
            self.stopping = True
            self.cond.notify()
        self.idle.wait(flush_seconds)

    def _take_batch(self):
        with self.cond:
            parts, size = [], 0
            if self.dropped:
                parts.append(f"({self.dropped} earlier lines dropped)")
                size = len(parts[0])
                self.dropped = 0
            while self.lines and size + len(self.lines[0]) + 1 <= MAX_TEXT:
                line = self.lines.popleft()
                parts.append(line)
                size += len(line) + 1
            if not parts and self.lines:  # one line longer than a message
                parts.append(self.lines.popleft()[:MAX_TEXT])
            return parts

    def _give_back(self, parts):
        with self.cond:
            for line in reversed(parts):
                self.lines.appendleft(line)

    def run(self):
        last_send = 0.0
        failures = 0
        while True:
            with self.cond:
                while not self.lines and not self.dropped and not self.stopping:
                    self.idle.set()
                    self.cond.wait()
                if not self.lines and not self.dropped:
                    self.idle.set()
                    return
            wait = last_send + self.min_interval - time.monotonic()
            if wait > 0 and not self.stopping:
                time.sleep(wait)  # meanwhile more lines arrive: they go into the same message
            parts = self._take_batch()
            if not parts:
                continue
            text = "\n".join(parts)
            last_send = time.monotonic()
            if self.dry_run:
                print("[dry-run] would send to Telegram:\n  " + text.replace("\n", "\n  "), flush=True)
                continue
            ok, retry_after, description = telegram_send(self.bot_token, self.chat_id, text)
            if ok:
                failures = 0
                continue
            if retry_after is None:
                log(f"Telegram refused the message ({description}); dropped {len(parts)} line(s). "
                    "Check TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID.")
                continue
            failures += 1
            pause = retry_after if retry_after > 0 else min(60.0, 2.0 ** min(failures, 6))
            log(f"Telegram: {description}; retrying in {pause:.0f} s")
            self._give_back(parts)
            if self.stopping and failures > 2:
                return
            time.sleep(pause)


def check_scope(token):
    """Warns when the token given can trade; reading is all this script needs."""
    try:
        caps = kerf_get("/capabilities", token)
        if isinstance(caps, dict) and caps.get("scope") == "trade":
            log("WARNING: KERF_READ_TOKEN holds the Trade token. This script only needs the Read-Only token: use that one.")
    except KerfError:
        pass


def run(token, topics, sender):
    backoff, first, scope_checked = 1.0, True, False
    while True:
        try:
            stream = KerfStream(token, topics)
        except KerfError as error:
            if error.code in FATAL_CODES:
                log(f"KERF refused the stream: {error}")
                return 2
            log(f"cannot connect to KERF ({error}); retrying in {backoff:.0f} s")
            time.sleep(backoff + random.uniform(0, 0.5))
            backoff = min(backoff * 2, 60.0)
            continue
        last = time.monotonic()
        try:
            while True:
                text = stream.recv(1.0)
                now = time.monotonic()
                if text is None:
                    if now - last > 45:  # three heartbeats missed
                        raise StreamClosed(1006, "no message for 45 s")
                    continue
                last = now
                try:
                    message = json.loads(text)
                    if not isinstance(message, dict):
                        raise ValueError("not an object")
                except ValueError:
                    log(f"skipped a message that is not JSON: {text[:200]}")
                    continue
                if message.get("type") == "hello":
                    backoff = 1.0
                    mode = f"{message.get('network')} / {str(message.get('exec_mode')).upper()}"
                    log(f"connected to KERF ({mode}), topics {', '.join(message.get('topics') or [])}")
                    if not scope_checked:
                        check_scope(token)
                        scope_checked = True
                    if first:
                        sender.push(f"KERF alerts connected ({mode}): {', '.join(message.get('topics') or [])}")
                        first = False
                    continue
                try:
                    line = format_event(message)
                except (KeyError, TypeError, ValueError) as problem:
                    log(f"skipped an unreadable {message.get('type')} message ({problem!r}): {text[:200]}")
                    continue
                if line:
                    log(line)
                    sender.push(line)
        except StreamClosed as closed:
            log(f"the stream closed ({closed.code} {closed.reason}); reconnecting in {backoff:.0f} s")
        finally:
            stream.close()
        time.sleep(backoff + random.uniform(0, 0.5))
        backoff = min(backoff * 2, 60.0)


def main():
    parser = argparse.ArgumentParser(
        description="Forward KERF's stream events (fills, markouts, guard trips, funding flips) to Telegram.",
        epilog="environment: KERF_READ_TOKEN, KERF_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID. KERF itself never contacts Telegram.",
    )
    parser.add_argument("--dry-run", action="store_true", help="print the messages instead of sending them (no Telegram variables needed)")
    parser.add_argument("--topics", default=DEFAULT_TOPICS, help=f"comma-separated stream topics (default {DEFAULT_TOPICS})")
    parser.add_argument("--min-interval", type=float, default=1.1,
                        help="seconds between two Telegram messages; lines arriving meanwhile are batched (default 1.1)")
    args = parser.parse_args()

    token = (os.environ.get("KERF_READ_TOKEN") or "").strip()
    if not token:
        print("Set KERF_READ_TOKEN to KERF's Read-Only token (Setup -> Extensions & API -> switch on -> copy).", file=sys.stderr)
        return 2
    bot_token = (os.environ.get("TELEGRAM_BOT_TOKEN") or "").strip()
    chat_id = (os.environ.get("TELEGRAM_CHAT_ID") or "").strip()
    if not args.dry_run and not (bot_token and chat_id):
        print("Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID, or run with --dry-run.", file=sys.stderr)
        return 2
    topics = [topic.strip() for topic in args.topics.split(",") if topic.strip()]
    sender = Sender(bot_token, chat_id, args.dry_run, max(0.5, args.min_interval))
    sender.start()
    log(f"forwarding {', '.join(topics)} from {BASE}/stream to " + ("the console (dry run)" if args.dry_run else "Telegram"))
    try:
        return run(token, topics, sender)
    except KeyboardInterrupt:
        log("stopping: sending what is left ...")
        return 130
    finally:
        sender.stop()


if __name__ == "__main__":
    sys.exit(main())
