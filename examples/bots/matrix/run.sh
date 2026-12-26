#!/usr/bin/env bash
# The gateway against the libraries bots are written with, in PAPER, nothing changed in them but the address.
#   examples/bots/matrix/run.sh <kerf binary> <python with requirements.txt> <folder with node_modules of package.json> [library ...]
# Libraries: sdk ccxt ts (all three when none is named); freqtrade (FREQTRADE_PYTHON, about four minutes) only when named. Leaves journal.jsonl: every request each library made.
set -u
kerf=$(realpath "$1"); python=$(realpath -s "$2"); modules=$(realpath "$3"); shift 3
here=$(cd "$(dirname "$0")" && pwd)
work=${KERF_MATRIX_DIR:-$(mktemp -d)}; mkdir -p "$work"; cd "$work" || exit 2
port=${KERF_MATRIX_PORT:-8983}; journal=$((port + 1))
"$kerf" --config "$work/kerf.toml" run --headless --api --paper --network mainnet --bind "127.0.0.1:$port" > desk.log 2>&1 < /dev/null &
desk=$!
node "$here/journal.mjs" "$journal" "$port" "$work/journal.jsonl" > /dev/null &
tap=$!
trap 'kill $desk $tap 2> /dev/null' EXIT
for _ in $(seq 60); do [ -s "kerf-ui-$port.secret" ] && curl -s -o /dev/null "http://127.0.0.1:$port/" && break; sleep 1; done
sleep 8 # the desk's own start takes most of the minute's request budget: the bots start into that
curl -s -c ck -o /dev/null "http://127.0.0.1:$port/?k=$(cat "kerf-ui-$port.secret")"
# a market is one bot's, and these all trade ETH: each library has its bot after the one before is removed
bot() { rm -f made; curl -s -b ck -H 'Content-Type: application/json' -d "{\"name\":\"$1\",\"mode\":\"paper\"}" "http://127.0.0.1:$port/api/bots" > made; sed -E 's#.*"base_url":"http://127.0.0.1:[0-9]+(/hl/[^"]*)".*#\1#' made; }
gone() { curl -s -b ck -o /dev/null -X DELETE "http://127.0.0.1:$port/api/bots/$(sed -E 's#.*"bot":\{[^}]*"id":([0-9]+).*#\1#' made)"; rm -f made; }
bad=0
for library in ${@:-sdk ccxt ts}; do
  export KERF_BASE_URL="http://127.0.0.1:$journal/$library$(bot "$library")"
  case $library in
    sdk) "$python" "$here/sdk_matrix.py" || bad=1 ;;
    ccxt) "$python" "$here/ccxt_matrix.py" || bad=1 ;;
    freqtrade) KERF_MATRIX_DIR="$work" "${FREQTRADE_PYTHON:?the python of an environment with freqtrade}" "$here/freqtrade/smoke.py" || bad=1 ;;
    ts) cp "$here/ts_matrix.mjs" "$modules/ts_matrix.mjs" && node "$modules/ts_matrix.mjs" || bad=1 ;;
  esac 2>&1 | sed -E 's#/hl/[A-Za-z0-9_-]+#/hl/***#g'
  [ "${PIPESTATUS[0]}" = 0 ] || bad=1
  gone
done
echo "requests of each library (journal.jsonl in $work):"
node -e '
const rows = require("node:fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => JSON.parse(l));
const seen = new Map();
for (const r of rows) { const k = `${r.library} ${r.route} ${r.type}`; const e = seen.get(k) ?? { n: 0, refused: new Set() }; e.n += 1; if (r.refused) e.refused.add(r.refused.slice(0, 90)); seen.set(k, e); }
for (const [k, e] of [...seen].sort()) if (e.refused.size) console.log(`  ${k} x${e.n} refused: ${[...e.refused].join(" | ")}`);
console.log(`  ${seen.size} kinds of requests, ${rows.length} in all`);' "$work/journal.jsonl"
if grep -q '"status":429' "$work/journal.jsonl"; then echo "FAIL a library was told 429"; bad=1; else echo "PASS no library was told 429"; fi
exit $bad
