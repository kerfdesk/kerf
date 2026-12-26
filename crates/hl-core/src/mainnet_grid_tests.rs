// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The price grid and the lot against Hyperliquid mainnet, on a snapshot taken on 2026-12-02:
//! the first levels of 264 live books (perps, the busiest spot pairs, HIP-3 markets), and inputs
//! off the grid around each touch and around the powers of ten next to it. The expected values
//! were worked out by an independent reference of the exchange's rule on integer arithmetic (at
//! most 5 significant figures, at most 6 - szDecimals decimals for a perp and 8 - szDecimals for
//! spot, integers always valid), not by this crate. The page's own rounding is held to the same
//! file (`ui/tests/mainnet-grid.test.mjs`).

use crate::px::{self, Grid, Round};
use rust_decimal::Decimal;
use serde_json::Value;
use std::str::FromStr;

const SNAPSHOT: &str = include_str!("testdata/mainnet_grid_2026_12_02.json");

fn dec(value: &Value) -> Decimal {
    Decimal::from_str(value.as_str().expect("a decimal string")).expect("a decimal")
}

fn markets() -> Vec<Value> {
    let snapshot: Value = serde_json::from_str(SNAPSHOT).expect("the snapshot parses");
    snapshot["markets"].as_array().expect("markets").clone()
}

fn grid_of(market: &Value) -> Grid {
    let sz_decimals = market["sz_decimals"].as_u64().expect("szDecimals") as u32;
    if market["kind"] == "spot" {
        Grid::spot(sz_decimals)
    } else {
        Grid::perp(sz_decimals)
    }
}

/// Every price resting on a real book is a price this crate calls valid and leaves alone.
#[test]
fn every_real_level_is_on_our_grid() {
    let (mut levels, mut names) = (0, 0);
    for market in markets() {
        let grid = grid_of(&market);
        names += 1;
        for side in ["bids", "asks"] {
            for level in market[side].as_array().expect("levels") {
                let px = dec(level);
                levels += 1;
                assert!(px::is_valid_px(px, grid), "{} {px}", market["coin"]);
                for mode in [Round::Down, Round::Up, Round::Nearest] {
                    assert_eq!(px::round_px(px, grid, mode), px, "{} {px}", market["coin"]);
                }
            }
        }
        // neighbouring levels are never closer than our tick
        for side in ["bids", "asks"] {
            let levels: Vec<Decimal> = market[side].as_array().unwrap().iter().map(dec).collect();
            for pair in levels.windows(2) {
                let (hi, lo) = (pair[0].max(pair[1]), pair[0].min(pair[1]));
                assert!(
                    hi - lo >= px::tick_at(lo, grid),
                    "{}: {lo} and {hi} are closer than a tick",
                    market["coin"]
                );
            }
        }
    }
    assert!(
        names >= 250 && levels >= 3_000,
        "{names} markets, {levels} levels"
    );
}

/// Off-grid inputs round to exactly what the reference says, in all three modes, and the result
/// is always a valid price.
#[test]
fn rounding_matches_the_reference_to_the_last_digit() {
    let mut checked = 0;
    for market in markets() {
        let grid = grid_of(&market);
        for vector in market["vectors"].as_array().expect("vectors") {
            let px = dec(&vector["px"]);
            assert_eq!(
                u64::from(px::px_decimals_at(px, grid)),
                vector["decimals"].as_u64().unwrap(),
                "{} decimals at {px}",
                market["coin"]
            );
            for (mode, key) in [
                (Round::Down, "down"),
                (Round::Up, "up"),
                (Round::Nearest, "nearest"),
            ] {
                let got = px::round_px(px, grid, mode);
                assert_eq!(got, dec(&vector[key]), "{} {px} {key}", market["coin"]);
                assert!(
                    px::is_valid_px(got, grid),
                    "{} {px} {key} -> {got}",
                    market["coin"]
                );
                assert_eq!(
                    px::wire(got),
                    vector[key].as_str().unwrap(),
                    "wire of {got}"
                );
            }
            checked += 1;
        }
    }
    assert!(checked >= 5_000, "{checked} vectors");
}

/// A size is cut down to the lot, never up, and its wire form has no trailing zero.
#[test]
fn sizes_are_floored_to_the_lot() {
    let mut checked = 0;
    for market in markets() {
        let sz_decimals = market["sz_decimals"].as_u64().unwrap() as u32;
        for vector in market["sizes"].as_array().expect("sizes") {
            let raw = dec(&vector["sz_raw"]);
            let got = px::round_sz(raw, sz_decimals);
            assert_eq!(got, dec(&vector["sz"]), "{} {raw}", market["coin"]);
            assert!(got <= raw);
            assert!(raw - got < px::lot(sz_decimals));
            assert_eq!(px::wire(got), vector["sz"].as_str().unwrap());
            checked += 1;
        }
    }
    assert!(checked >= 1_500, "{checked} sizes");
}
