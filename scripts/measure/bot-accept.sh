#!/usr/bin/env bash
# Acceptance of the bot door (T-034, stage 1): from the start of KERF to the first PAPER order of a bot written for the official
# Python SDK, and the SDK's own examples against the door with nothing changed but base_url. PAPER only.
#   bot-accept.sh <kerf binary> <sdk repo (cloned examples)> <folder with the installed hyperliquid package> <work dir>
# Writes <work dir>/accept.log and prints a summary. The steps a person takes in the desk are the three presses of the dialog
# (Connect a bot, Create, Copy: ui/tests/bots-visual.test.mjs counts them); here each is the HTTP call it makes.
set -uo pipefail
KERF="$1"; SDK="$2"; PKG="$3"; W="$4"
rm -rf "$W"; mkdir -p "$W/desk" "$W/ex"; cd "$W"
PORT=8787
now() { date +%s.%N; }
t0=$(now)
"$KERF" --config "$W/desk/kerf.toml" run --headless --api --paper > "$W/desk.log" 2>&1 &
DESK=$!
trap 'kill $DESK 2>/dev/null' EXIT
secret=""
for _ in $(seq 1 120); do
  secret=$(ls "$W"/desk/kerf-ui-*.secret 2>/dev/null | head -1)
  [ -n "$secret" ] && curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break
  sleep 0.5
done
[ -n "$secret" ] || { echo "FAIL: the desk did not start"; tail -5 "$W/desk.log"; exit 1; }
t_up=$(now)
curl -s -c "$W/cookie" -o /dev/null "http://127.0.0.1:$PORT/?k=$(cat "$secret")"
made=$(curl -s -b "$W/cookie" -H 'Content-Type: application/json' -d '{"name":"accept","mode":"paper"}' "http://127.0.0.1:$PORT/api/bots")
BASE=$(node -e 'console.log(JSON.parse(process.argv[1]).base_url)' "$made" 2>/dev/null)
[ -n "$BASE" ] || { echo "FAIL: no bot made: $made"; exit 1; }
t_bot=$(now)
echo "desk up in $(echo "$t_up - $t0" | bc) s; bot made $(echo "$t_bot - $t_up" | bc) s later"
# the examples: copied, the base_url swapped for the door's, nothing else touched
cp "$SDK"/examples/*.py "$W/ex/"
export PYTHONPATH="$PKG"
python3 - "$W/ex" <<'PY'
import json, sys, eth_account
d = sys.argv[1]
k = eth_account.Account.create().key.hex()
json.dump({"account_address": "", "secret_key": k, "keystore_path": ""}, open(d + "/config.json", "w"))
PY
sed -i "s#constants\.TESTNET_API_URL#\"$BASE\"#g; s#constants\.MAINNET_API_URL#\"$BASE\"#g" "$W"/ex/*.py
cd "$W/ex"
run() { # name seconds
  local n="$1" s="$2"; local t=$(now)
  timeout "$s" python3 -u "$n.py" > "$W/$n.out" 2>&1; local code=$?
  echo "== $n: exit $code, $(echo "$(now) - $t" | bc) s"; head -c 1500 "$W/$n.out" | sed 's/^/   /' | head -14
}
# a bot started the moment the desk is up meets "market data is stale" until the book of its market arrives: it asks again
: > "$W/first.txt"
until { run basic_order 60 >> "$W/first.txt"; grep -q "oid" "$W/basic_order.out"; }; do
  [ "$(echo "$(now) - $t0 > 60" | bc)" = 1 ] && break; sleep 1
done
sort "$W/first.txt" | uniq -c | cut -c1-240 | head -8
t_first=$(now)
echo "start of KERF -> first PAPER order answered: $(echo "$t_first - $t0" | bc) s (60 s allowed)"
run basic_order_modify 60
run cancel_open_orders 60
run basic_ws 15
run basic_adding 25
run basic_tpsl 30
# the same example buying: its entry crosses and fills at once, so the group answers waitingForTrigger and the desk arms the children
echo "== basic_tpsl --is_buy (the entry fills at once), the group's answer:"
timeout 30 python3 -u basic_tpsl.py --is_buy 2>&1 | tail -1 | cut -c1-400
# after the group of basic_tpsl: the stop and target the desk placed once the entry filled, and the last fills as the bot reads them
sleep 1
echo "--- open orders after basic_tpsl (the armed stop and target):"
curl -s -H "Content-Type: application/json" -d "{\"type\":\"openOrders\",\"user\":\"0x0000000000000000000000000000000000000000\"}" "$BASE/info" | grep -o '{[^{}]*"isTrigger":true[^{}]*}' | cut -c1-400
echo "--- the last fills (userFills, newest first):"
curl -s -H "Content-Type: application/json" -d "{\"type\":\"userFills\",\"user\":\"0x0000000000000000000000000000000000000000\"}" "$BASE/info" | head -c 1300; echo
echo "--- the desk's bots list:"
curl -s -b "$W/cookie" "http://127.0.0.1:$PORT/api/bots" | head -c 600; echo
