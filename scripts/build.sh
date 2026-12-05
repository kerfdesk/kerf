#!/usr/bin/env sh
# Builds the web UI and KERF, a single self-contained binary (Linux / macOS).
#
#   scripts/build.sh              release build; with DEFAULT_BUILDER_ADDRESS empty in
#                                 crates/kerf/src/config.rs (a fork that removed it) it becomes a
#                                 LOCAL TEST build (feature dev-allow-empty-builder), clearly
#                                 labelled, not for distribution.
#   scripts/build.sh --strict     exactly what the release workflow builds: no developer features;
#                                 checks the builder address and REPO_URL in the source and asks
#                                 the built binary what it carries (`kerf build-info`).
#   scripts/build.sh --self-test  proves that a release build without a valid builder address is
#                                 refused: expects none, the zero address and a foreign one
#                                 (KERF_BUILDER_ADDRESS) and checks that the compiler stops each.
#
# KERF_BUILDER_ADDRESS in the environment says which address the build must carry. It can only
# refuse a build, never change the address.
set -eu
root="$(cd "$(dirname "$0")/.." && pwd)"
published_repo="https://github.com/kerfdesk/kerf"
mode="${1:-}"

config="$root/crates/kerf/src/config.rs"
address="$(sed -n 's/^pub const DEFAULT_BUILDER_ADDRESS: &str = "\(.*\)";/\1/p' "$config" | head -n 1)"
repo="$(sed -n 's/^pub const REPO_URL: &str = "\(.*\)";/\1/p' "$config" | head -n 1)"

# 0x + 40 hex digits, not all zero: the zero address receives nothing.
valid_address() {
  printf '%s' "$1" | grep -Eq '^0[xX][0-9a-fA-F]{40}$' && ! printf '%s' "$1" | grep -Eq '^0[xX]0{40}$'
}

if [ "$mode" = "--self-test" ]; then
  valid_address "$address" || { echo "Self-test needs a tree with a valid DEFAULT_BUILDER_ADDRESS (found '$address')" >&2; exit 1; }
  cd "$root"
  log="$(mktemp)"
  trap 'rm -f "$log"' EXIT
  for expected in "" "0x0000000000000000000000000000000000000000" "0x00000000000000000000000000000000000000b1"; do
    if KERF_BUILDER_ADDRESS="$expected" cargo check --release --locked -p kerf 2> "$log"; then
      echo "FAIL: a release build expecting '$expected' compiled" >&2; exit 1
    fi
    grep -q "set DEFAULT_BUILDER_ADDRESS" "$log" || { echo "FAIL: expecting '$expected' failed for another reason" >&2; cat "$log" >&2; exit 1; }
    echo "ok: a release build expecting '$expected' is refused by the compiler"
  done
  KERF_BUILDER_ADDRESS="$address" cargo check --release --locked -p kerf
  echo "ok: a release build expecting the committed address $address compiles"
  echo "Self-test passed: no release build without the builder address."
  exit 0
fi

strict=0
[ "$mode" = "--strict" ] && strict=1

features=""
if ! valid_address "$address"; then
  if [ "$strict" = 1 ]; then
    echo "Strict release build refused: DEFAULT_BUILDER_ADDRESS is not set in crates/kerf/src/config.rs." >&2
    echo "A release build without it would trade without the fee that funds KERF, so it does not exist." >&2
    exit 1
  fi
  if [ -n "$address" ]; then
    echo "DEFAULT_BUILDER_ADDRESS is not a valid address: '$address' (expected 0x + 40 hex digits, not all zero)" >&2
    exit 1
  fi
  features="--features dev-allow-empty-builder"
  echo "LOCAL TEST BUILD: no builder address compiled in (feature dev-allow-empty-builder). Not for distribution."
fi
if [ "$strict" = 1 ]; then
  if [ "$repo" != "$published_repo" ]; then
    echo "Strict release build refused: REPO_URL is '$repo', not $published_repo." >&2
    exit 1
  fi
  if [ "${KERF_BUILDER_ADDRESS+set}" = "set" ] && [ "$KERF_BUILDER_ADDRESS" != "$address" ]; then
    echo "Strict release build refused: KERF_BUILDER_ADDRESS expects '$KERF_BUILDER_ADDRESS', the source carries $address." >&2
    echo "The variable can only refuse a build; it never changes the address." >&2
    exit 1
  fi
fi

cd "$root/ui"
[ -d node_modules ] || npm install --no-audit --no-fund
npm run build
cd "$root"
# shellcheck disable=SC2086
cargo build --release --locked -p kerf --bin kerf $features

if [ "$strict" = 1 ]; then
  # What the binary says it carries, not what the source says.
  info="$("$root/target/release/kerf" build-info)"
  for wanted in "builder=$address" "repo=$published_repo" "kind=release build"; do
    printf '%s\n' "$info" | grep -Fxq "$wanted" || { echo "the binary does not report '$wanted':" >&2; printf '%s\n' "$info" >&2; exit 1; }
  done
fi
echo "Built: $root/target/release/kerf"
