// The Python client of Setup -> Feeds & MCP -> Quick Start, as examples/extensions/kerf_client.py has it.
// Written by scripts/quick-start.mjs: change the example, then run `node scripts/quick-start.mjs`.

/** What the Copy button puts on the clipboard. */
export const KERF_CLIENT_PY = String.raw`#!/usr/bin/env python3
"""A small client for KERF's local automation API: standard library only.

KERF runs on this machine (kerf run --headless --api needs no window and no click in Setup).
A bot says what it wants (an intent) and reads what happened; KERF owns the nonces, the limits,
the reconnects and the order book. Run this file to try it in PAPER:

    python kerf_client.py            place a Smart Maker intent, watch it, cancel it
    python kerf_client.py pause      PAUSE BOTS: tasks pull their orders, new intents are refused
    python kerf_client.py resume     RESUME BOTS
    python kerf_client.py flatten    FLATTEN ALL: cancel everything, close every position
    python kerf_client.py stream     print the event stream (optional part, at the end of the file)
"""
import json, os, sys, time, urllib.error, urllib.request

URL = os.environ.get("KERF_URL", "http://127.0.0.1:8787/api/ext/v1")  # as the other examples read it
# KERF's folder, unless it was started with another --config: the start banner prints the token file
FOLDER = os.path.join(os.environ.get("APPDATA", ""), "kerf") if os.name == "nt" else (
    "~/Library/Application Support/kerf" if sys.platform == "darwin" else "~/.config/kerf")
# the Trade token (kerf-ext.token); the Read-Only one (kerf-ext-read.token) can look but never trade
TOKEN = open(os.environ.get("KERF_TOKEN_FILE") or os.path.join(os.path.expanduser(FOLDER), "kerf-ext.token")).read().strip()


def call(method, path, body=None):
    """One request. Answers data; a refusal is printed with its code and ends the program."""
    request = urllib.request.Request(
        URL + path, method=method, data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": "Bearer " + TOKEN, "Content-Type": "application/json", "X-Kerf-Source": "kerf-client"})
    try:
        with urllib.request.urlopen(request, timeout=15) as answer:
            return json.load(answer)["data"]
    except urllib.error.HTTPError as refused:
        error = json.load(refused)["error"]
        sys.exit(f"{refused.code} {error['code']}: {error['message']}")


def intent(**fields):
    """POST /intents: smart_maker, chase_exit, scaled_ladder or twap. The same client_id never trades twice."""
    return call("POST", "/intents", fields)


def status(name):
    """State, filled size, average price, fees and the engine's last words of an intent."""
    return call("GET", "/intents/" + name)


def cancel(name):
    return call("DELETE", "/intents/" + name)


def pause():
    return call("POST", "/pause")


def resume():
    return call("POST", "/resume")


def flatten():
    return call("POST", "/emergency/flatten-all")


def demo():
    if call("GET", "/capabilities")["exec_mode"] != "paper":
        sys.exit("this demo places an order: start KERF in PAPER (kerf run --paper) to try it")
    mine = f"quickstart-{int(time.time())}"
    placed = intent(intent="smart_maker", client_id=mine, coin="BTC", side="buy", size_usd=50,
                    anti_snipe=True, max_slippage_bps=25, sl_pct=1.5)
    print("placed", placed["intent_id"], placed["state"])
    for _ in range(10):
        time.sleep(1)
        now = status(mine)
        print(f'{now["state"]:8} filled {now["filled_usd"]} USD  avg {now["avg_px"]}  fees {now["fees"]["total_usd"]} USD  {now["reason"]}')
        if now["state"] in ("done", "canceled", "failed"):
            return
    print("cancel ->", cancel(mine)["state"])


# --- optional: the event stream (a WebSocket by hand, so that this file needs nothing installed) ---
def stream(topics="intent,bots,fill,alert"):
    """Prints the events: an intent's accepted / working / fill / done / refused, PAUSE BOTS, fills, alerts."""
    import base64, socket, struct, urllib.parse
    host = urllib.parse.urlparse(URL)
    sock = socket.create_connection((host.hostname, host.port), timeout=60)
    key = base64.b64encode(os.urandom(16)).decode()
    sock.sendall((f"GET {host.path}/stream?topics={topics} HTTP/1.1\r\nHost: {host.netloc}\r\nUpgrade: websocket\r\n"
                  f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n"
                  f"Authorization: Bearer {TOKEN}\r\n\r\n").encode())
    reader = sock.makefile("rb")
    if b" 101 " not in reader.readline():
        sys.exit("the stream was refused: is the API on, and is this the Trade or the Read-Only token?")
    while reader.readline().strip():
        pass
    while True:
        head = reader.read(2)
        size = head[1] & 0x7F
        size = struct.unpack(">H", reader.read(2))[0] if size == 126 else struct.unpack(">Q", reader.read(8))[0] if size == 127 else size
        payload = reader.read(size)
        if head[0] & 0x0F == 1:
            print(payload.decode())
        elif head[0] & 0x0F == 8:
            return


if __name__ == "__main__":
    commands = {"demo": demo, "pause": pause, "resume": resume, "flatten": flatten, "stream": stream}
    answer = commands.get(sys.argv[1] if len(sys.argv) > 1 else "demo", demo)()
    if answer is not None:
        print(json.dumps(answer, indent=2))
`;
