// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Price and size rounding under Hyperliquid's rules.
//!
//! Hyperliquid has no fixed tick size per market. The rule ("Tick and lot size" in the docs):
//!
//! - a price may have at most 5 significant figures,
//! - and at most `MAX_DECIMALS - szDecimals` decimal places, where `MAX_DECIMALS` is 6 for perps
//!   and 8 for spot,
//! - integer prices are always valid, however many digits they have,
//! - a size may have at most `szDecimals` decimal places.
//!
//! So the effective tick depends on the price level: `xyz:NVDA` (szDecimals = 3) at 141.64 ticks
//! in 0.01, but below 100 it ticks in 0.001. Everything here uses exact decimal arithmetic.
//!
//! The price functions take the market's [`Grid`]. A bare `u32` is a perp's szDecimals, so
//! `tick_at(px, 3)` is the perp grid; a spot market passes `Grid::spot(sz_decimals)`.

use rust_decimal::prelude::*;
use serde::de::Error as _;
use serde::{Deserialize, Deserializer};

pub const MAX_SIG_FIGS: i32 = 5;
pub const MAX_DECIMALS_PERP: u32 = 6;
pub const MAX_DECIMALS_SPOT: u32 = 8;

/// The price grid of one market: its szDecimals and the decimal cap of its kind (perp or spot).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Grid {
    pub sz_decimals: u32,
    pub max_decimals: u32,
}

impl Grid {
    pub const fn perp(sz_decimals: u32) -> Self {
        Grid {
            sz_decimals,
            max_decimals: MAX_DECIMALS_PERP,
        }
    }

    pub const fn spot(sz_decimals: u32) -> Self {
        Grid {
            sz_decimals,
            max_decimals: MAX_DECIMALS_SPOT,
        }
    }

    /// The most decimal places a price on this grid may carry, at any level.
    pub const fn max_px_decimals(&self) -> u32 {
        self.max_decimals.saturating_sub(self.sz_decimals)
    }

    pub const fn is_spot(&self) -> bool {
        self.max_decimals == MAX_DECIMALS_SPOT
    }
}

impl From<u32> for Grid {
    /// A bare szDecimals is a perp's.
    fn from(sz_decimals: u32) -> Self {
        Grid::perp(sz_decimals)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Round {
    Down,
    Up,
    Nearest,
}

/// `e` such that `10^e <= px < 10^(e+1)`; 0 for non-positive input.
fn magnitude(px: Decimal) -> i32 {
    if px <= Decimal::ZERO {
        return 0;
    }
    let mut e = 0;
    let mut v = px;
    if v >= Decimal::ONE {
        while v >= Decimal::TEN {
            v /= Decimal::TEN;
            e += 1;
        }
    } else {
        while v < Decimal::ONE {
            v *= Decimal::TEN;
            e -= 1;
        }
    }
    e
}

/// Number of decimal places a price near `px` may carry.
pub fn px_decimals_at(px: Decimal, grid: impl Into<Grid>) -> u32 {
    let max_dp = grid.into().max_px_decimals();
    let sig_dp = (MAX_SIG_FIGS - 1 - magnitude(px)).max(0) as u32;
    sig_dp.min(max_dp)
}

pub fn tick_at(px: Decimal, grid: impl Into<Grid>) -> Decimal {
    Decimal::new(1, px_decimals_at(px, grid))
}

pub fn round_px(px: Decimal, grid: impl Into<Grid>, mode: Round) -> Decimal {
    let strategy = match mode {
        Round::Down => RoundingStrategy::ToZero,
        Round::Up => RoundingStrategy::AwayFromZero,
        Round::Nearest => RoundingStrategy::MidpointAwayFromZero,
    };
    px.round_dp_with_strategy(px_decimals_at(px, grid), strategy)
        .normalize()
}

pub fn is_valid_px(px: Decimal, grid: impl Into<Grid>) -> bool {
    px > Decimal::ZERO && px.normalize().scale() <= px_decimals_at(px, grid)
}

/// Moves a grid-aligned price by `ticks` increments (negative = down), re-evaluating the tick at
/// every step because it changes when the price crosses a power of ten.
pub fn step_px(px: Decimal, ticks: i32, grid: impl Into<Grid>) -> Decimal {
    let grid = grid.into();
    let mut out = px;
    for _ in 0..ticks.unsigned_abs() {
        if ticks > 0 {
            out += tick_at(out, grid);
        } else {
            let tick = tick_at(out, grid);
            let candidate = out - tick;
            if candidate <= Decimal::ZERO {
                break;
            }
            // Just below a power of ten the grid gets finer: 100.00 -> 99.999, not 99.99.
            let finer = tick_at(candidate, grid);
            out = if finer < tick { out - finer } else { candidate };
        }
    }
    out.normalize()
}

/// Rounds a size down to the lot size, never up, so we can't exceed what the user asked for.
pub fn round_sz(sz: Decimal, sz_decimals: u32) -> Decimal {
    sz.round_dp_with_strategy(sz_decimals, RoundingStrategy::ToZero)
        .normalize()
}

/// One lot: the smallest tradable size increment.
pub fn lot(sz_decimals: u32) -> Decimal {
    // szDecimals comes from exchange metadata; Decimal panics above scale 28
    Decimal::new(1, sz_decimals.min(28))
}

/// Wire format: plain decimal, no trailing zeros, no exponent. A trailing zero changes the
/// MessagePack bytes and therefore the signature.
pub fn wire(value: Decimal) -> String {
    let value = value.normalize();
    // a zero keeps no sign: "-0" is another string, another hash, a refused signature
    if value.is_zero() {
        return "0".to_string();
    }
    value.to_string()
}

/// The largest price or size there is. `Decimal` panics when a product or a sum leaves its range
/// (about 7.9e28), and a panic ends the program: a number from outside stops here, so that a price
/// times a size, and a sum of a few hundred of them, always fits.
pub const LARGEST: Decimal = Decimal::from_parts(1_316_134_912, 2_328, 0, false, 0);

/// Whether a number from outside can be a price, a size or a sum of money, of either sign.
pub fn possible(value: Decimal) -> bool {
    value.abs() <= LARGEST
}

/// Reads a field that is a price or a size; one that is neither ([`possible`]) is an error.
pub fn bounded<'de, D: Deserializer<'de>>(from: D) -> Result<Decimal, D::Error> {
    let value = <Decimal as Deserialize>::deserialize(from)?;
    if possible(value) {
        Ok(value)
    } else {
        Err(D::Error::custom("a number beyond any price or size"))
    }
}

/// [`bounded`] for a field that may be missing.
pub fn bounded_opt<'de, D: Deserializer<'de>>(from: D) -> Result<Option<Decimal>, D::Error> {
    match Option::<Decimal>::deserialize(from)? {
        Some(value) if !possible(value) => {
            Err(D::Error::custom("a number beyond any price or size"))
        }
        value => Ok(value),
    }
}

/// For a field told beside the others: an impossible number is a missing one, the rest is read.
pub fn possible_opt<'de, D: Deserializer<'de>>(from: D) -> Result<Option<Decimal>, D::Error> {
    Ok(Option::<Decimal>::deserialize(from)?.filter(|value| possible(*value)))
}

/// Not a number, infinity and a value beyond [`LARGEST`] all read as ZERO here, so a zero
/// is how a missing or broken price reaches an order.
pub fn from_f64(value: f64) -> Decimal {
    Decimal::from_f64(value)
        .filter(|value| possible(*value))
        .unwrap_or(Decimal::ZERO)
}

/// Whether a number can be an order's price or size: above zero. The one definition the desk's
/// order check and the signer's last check both use ([`crate::actions::Action::bad_number`]).
pub fn positive(value: Decimal) -> bool {
    value > Decimal::ZERO
}

pub fn to_f64(value: Decimal) -> f64 {
    value.to_f64().unwrap_or(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    #[test]
    fn documented_perp_examples() {
        // From the "Tick and lot size" page.
        assert!(is_valid_px(d("1234.5"), 0));
        assert!(
            !is_valid_px(d("1234.56"), 0),
            "too many significant figures"
        );
        assert!(is_valid_px(d("0.001234"), 0));
        assert!(!is_valid_px(d("0.0012345"), 0), "more than 6 decimals");
        assert!(is_valid_px(d("0.01234"), 1));
        assert!(
            !is_valid_px(d("0.012345"), 1),
            "more than 6 - szDecimals decimals"
        );
        assert!(is_valid_px(d("123456"), 0), "integers are always valid");
        assert!(!is_valid_px(d("12345.6"), 0));
    }

    #[test]
    fn tick_depends_on_price_level() {
        // xyz:NVDA, szDecimals = 3 -> at most 3 decimals, 5 significant figures.
        assert_eq!(tick_at(d("141.64"), 3), d("0.01"));
        assert_eq!(tick_at(d("99.5"), 3), d("0.001"));
        assert_eq!(tick_at(d("9.5"), 3), d("0.001"), "capped by 6 - szDecimals");
        // BTC, szDecimals = 5 -> at most 1 decimal; 5 sig figs means integers above 10k.
        assert_eq!(tick_at(d("61709"), 5), d("1"));
        assert_eq!(tick_at(d("9500.5"), 5), d("0.1"));
        assert_eq!(tick_at(d("123456"), 5), d("1"));
        // xyz:XYZ100 (szDecimals 4) at 26357.
        assert_eq!(tick_at(d("26357"), 4), d("1"));
        // xyz:SP500 (szDecimals 3) at 7184.3.
        assert_eq!(tick_at(d("7184.3"), 3), d("0.1"));
    }

    #[test]
    fn rounding_modes() {
        assert_eq!(round_px(d("141.6449"), 3, Round::Down), d("141.64"));
        assert_eq!(round_px(d("141.6401"), 3, Round::Up), d("141.65"));
        assert_eq!(round_px(d("141.645"), 3, Round::Nearest), d("141.65"));
        assert_eq!(round_px(d("61709.4"), 5, Round::Nearest), d("61709"));
        // Rounding up across a power of ten stays valid.
        assert_eq!(round_px(d("99999.7"), 5, Round::Up), d("100000"));
        assert_eq!(round_px(d("9.99996"), 0, Round::Up), d("10"));
        for px in [
            "141.6449",
            "0.00123456",
            "99999.7",
            "7184.34",
            "26357.4",
            "3.14159265",
        ] {
            for szd in 0..=5 {
                for mode in [Round::Down, Round::Up, Round::Nearest] {
                    let r = round_px(d(px), szd, mode);
                    // A price below one tick legitimately rounds down to zero.
                    assert!(
                        r.is_zero() || is_valid_px(r, szd),
                        "{px} szd={szd} {mode:?} -> {r}"
                    );
                }
            }
        }
    }

    #[test]
    fn stepping_across_decades() {
        assert_eq!(step_px(d("141.64"), 1, 3), d("141.65"));
        assert_eq!(step_px(d("141.64"), -2, 3), d("141.62"));
        // Finer grid below 100 for szDecimals = 3.
        assert_eq!(step_px(d("100"), -1, 3), d("99.999"));
        assert_eq!(step_px(d("99.999"), 1, 3), d("100"));
        assert_eq!(step_px(d("100"), 1, 3), d("100.01"));
        // BTC around 100k.
        assert_eq!(step_px(d("100000"), -1, 5), d("99999"));
        assert_eq!(step_px(d("99999"), 2, 5), d("100001"));
        // Every intermediate price is valid.
        let mut px = d("100.05");
        for _ in 0..200 {
            px = step_px(px, -1, 3);
            assert!(is_valid_px(px, 3), "{px}");
        }
        assert_eq!(step_px(px, 0, 3), px);
    }

    #[test]
    fn documented_spot_examples() {
        // "Tick and lot size": 0.0001234 is valid on spot when szDecimals is 0 or 1, not when it
        // is 2 or more (more than 8 - szDecimals decimals).
        assert!(is_valid_px(d("0.0001234"), Grid::spot(0)));
        assert!(is_valid_px(d("0.0001234"), Grid::spot(1)));
        assert!(!is_valid_px(d("0.0001234"), Grid::spot(2)));
        assert!(
            !is_valid_px(d("0.0001234"), 0),
            "the perp grid stops at 6 decimals"
        );
        assert!(
            is_valid_px(d("123456"), Grid::spot(0)),
            "integers are always valid"
        );
        assert!(is_valid_px(d("1234567"), Grid::spot(5)));
        assert!(
            !is_valid_px(d("1234.56"), Grid::spot(0)),
            "5 significant figures on spot too"
        );
        assert_eq!(Grid::from(3), Grid::perp(3));
        assert!(Grid::spot(3).is_spot() && !Grid::from(3).is_spot());
        assert_eq!(
            (
                Grid::spot(2).max_px_decimals(),
                Grid::perp(2).max_px_decimals()
            ),
            (6, 4)
        );
        assert_eq!(
            Grid::spot(9).max_px_decimals(),
            0,
            "szDecimals above the cap: integers only"
        );
    }

    #[test]
    fn spot_ticks_of_listed_pairs() {
        // UPUMP (@188), szDecimals 0: five significant figures decide below one cent.
        let upump = Grid::spot(0);
        assert!(is_valid_px(d("0.0026373"), upump));
        assert_eq!(tick_at(d("0.0026373"), upump), d("0.0000001"));
        assert!(
            !is_valid_px(d("0.0026373"), 0),
            "seven decimals do not fit a perp"
        );
        // PURR/USDC, szDecimals 0, at 0.070469.
        assert!(is_valid_px(d("0.070469"), Grid::spot(0)));
        assert_eq!(tick_at(d("0.070469"), Grid::spot(0)), d("0.000001"));
        // HYPE (@107), szDecimals 2: up to 6 decimals, 5 significant figures at 60.539.
        let hype = Grid::spot(2);
        assert!(is_valid_px(d("60.539"), hype));
        assert_eq!(tick_at(d("60.539"), hype), d("0.001"));
        assert_eq!(
            tick_at(d("60.539"), 2),
            d("0.001"),
            "the same tick as a perp at this level"
        );
        assert_eq!(tick_at(d("0.60539"), hype), d("0.00001"));
        assert_eq!(
            tick_at(d("0.0060539"), hype),
            d("0.000001"),
            "capped by 8 - szDecimals"
        );
        // UBTC (@142), szDecimals 5: at most 3 decimals, and 5 significant figures at 60550.
        let ubtc = Grid::spot(5);
        assert_eq!(ubtc.max_px_decimals(), 3);
        assert_eq!(tick_at(d("60550"), ubtc), d("1"));
        assert!(is_valid_px(d("60550"), ubtc) && !is_valid_px(d("60550.5"), ubtc));
        assert_eq!(tick_at(d("9.5"), ubtc), d("0.001"));
        assert_eq!(
            tick_at(d("9.5"), 5),
            d("0.1"),
            "a perp of szDecimals 5 stops at one decimal"
        );
    }

    #[test]
    fn spot_rounding_and_stepping() {
        let upump = Grid::spot(0);
        assert_eq!(
            round_px(d("0.00263736"), upump, Round::Down),
            d("0.0026373")
        );
        assert_eq!(round_px(d("0.00263731"), upump, Round::Up), d("0.0026374"));
        assert_eq!(
            round_px(d("0.00263735"), upump, Round::Nearest),
            d("0.0026374")
        );
        assert_eq!(step_px(d("0.0026373"), 1, upump), d("0.0026374"));
        assert_eq!(step_px(d("0.0026373"), -3, upump), d("0.002637"));
        // The grid gets finer below a power of ten, as on perps.
        let hype = Grid::spot(2);
        assert_eq!(step_px(d("100"), -1, hype), d("99.999"));
        assert_eq!(step_px(d("99.999"), 1, hype), d("100"));
        assert_eq!(step_px(d("100"), 1, hype), d("100.01"));
        for px in [
            "60.5394",
            "0.00263736",
            "0.0704695",
            "60550.4",
            "99999.7",
            "0.000000123456",
        ] {
            for szd in 0..=8 {
                for mode in [Round::Down, Round::Up, Round::Nearest] {
                    let r = round_px(d(px), Grid::spot(szd), mode);
                    assert!(
                        r.is_zero() || is_valid_px(r, Grid::spot(szd)),
                        "{px} szd={szd} {mode:?} -> {r}"
                    );
                }
            }
        }
        // Every intermediate price is valid, across 0.01 where the tick goes from 1e-6 to 1e-7.
        let mut px = d("0.010005");
        for _ in 0..200 {
            px = step_px(px, -1, upump);
            assert!(is_valid_px(px, upump), "{px}");
        }
    }

    #[test]
    fn sizes_round_down_including_fractional_shares() {
        // HIP-3 stocks trade in fractional shares: xyz:NVDA lot is 0.001 share.
        assert_eq!(round_sz(d("7.0659"), 3), d("7.065"));
        assert_eq!(round_sz(d("0.0009"), 3), d("0"));
        assert_eq!(round_sz(d("0.00379999"), 4), d("0.0037"));
        assert_eq!(round_sz(d("12.99"), 0), d("12"));
        assert_eq!(lot(3), d("0.001"));
        assert_eq!(lot(0), d("1"));
    }

    /// The canonical number of the wire: no trailing zero, no exponent, no negative zero, for
    /// whatever way the value was arrived at.
    #[test]
    fn wire_format_is_canonical() {
        assert_eq!(wire(d("64.100")), "64.1");
        assert_eq!(wire(d("-0.0")), "0");
        assert_eq!(wire(d("-0")), "0");
        assert_eq!(wire(d("0.000")), "0");
        assert_eq!(wire(-Decimal::ZERO), "0");
        assert_eq!(wire(d("0.5") - d("0.5")), "0");
        assert_eq!(wire(d("-1.50")), "-1.5", "a real negative keeps its sign");
        // values that print with an exponent as floats
        assert_eq!(wire(Decimal::from_scientific("1e-5").unwrap()), "0.00001");
        assert_eq!(wire(from_f64(1e-5)), "0.00001");
        assert_eq!(wire(from_f64(1e-7)), "0.0000001");
        assert_eq!(wire(from_f64(1.0e9)), "1000000000");
        assert_eq!(wire(Decimal::from_scientific("2.5e3").unwrap()), "2500");
        // every size and price the grid can produce, across fifteen decades
        let mut value = d("0.000000123456789");
        for _ in 0..15 {
            for sz_decimals in 0..=6 {
                for text in [
                    wire(round_sz(value, sz_decimals)),
                    wire(round_px(value, sz_decimals, Round::Nearest)),
                    wire(round_px(value, Grid::spot(sz_decimals), Round::Up)),
                ] {
                    assert!(!text.contains(['e', 'E', '+']), "{text}");
                    assert!(!text.starts_with('-'), "{text}");
                    assert!(
                        !text.contains('.') || !text.ends_with('0'),
                        "trailing zero: {text}"
                    );
                    assert!(!text.ends_with('.'), "{text}");
                }
            }
            value *= Decimal::TEN;
        }
    }

    /// Five significant figures at the edge of a decade: 9.9999 is on the grid, the next step up
    /// is 10 (written "10", not "10.000"), and the tick there is ten times coarser.
    #[test]
    fn rounding_across_a_power_of_ten() {
        let grid = 0u32; // a perp with szDecimals 0: up to 6 decimals, 5 significant figures
        assert!(is_valid_px(d("9.9999"), grid));
        assert_eq!(round_px(d("9.9999"), grid, Round::Nearest), d("9.9999"));
        assert_eq!(round_px(d("9.99994"), grid, Round::Nearest), d("9.9999"));
        for (mode, text) in [(Round::Nearest, "9.99995"), (Round::Up, "9.99991")] {
            let up = round_px(d(text), grid, mode);
            assert_eq!(up, d("10"), "{text}");
            assert_eq!(wire(up), "10");
            assert!(is_valid_px(up, grid));
        }
        assert_eq!(round_px(d("9.99999"), grid, Round::Down), d("9.9999"));
        assert_eq!(step_px(d("9.9999"), 1, grid), d("10"));
        assert_eq!(wire(step_px(d("9.9999"), 1, grid)), "10");
        assert_eq!(step_px(d("10"), 1, grid), d("10.001"));
        assert_eq!(step_px(d("10"), -1, grid), d("9.9999"));
        // the same edge four decades up, where the grid is whole numbers
        assert_eq!(round_px(d("99999.6"), grid, Round::Nearest), d("100000"));
        assert_eq!(wire(round_px(d("99999.6"), grid, Round::Nearest)), "100000");
        assert_eq!(round_px(d("99999.4"), grid, Round::Up), d("100000"));
        // and where szDecimals caps the decimals before the significant figures do
        assert_eq!(round_px(d("0.99996"), 3, Round::Nearest), d("1"));
        assert_eq!(wire(round_px(d("0.99996"), 3, Round::Nearest)), "1");
        // sizes: the lot never rounds a size up across the edge
        assert_eq!(wire(round_sz(d("9.9999"), 3)), "9.999");
        assert_eq!(wire(round_sz(d("10.000"), 3)), "10");
    }

    #[test]
    fn wire_format_strips_trailing_zeros() {
        assert_eq!(wire(d("100.0")), "100");
        assert_eq!(wire(d("1670.10")), "1670.1");
        assert_eq!(wire(d("0.014700")), "0.0147");
        assert_eq!(wire(d("0")), "0");
        assert_eq!(wire(d("0.00001")), "0.00001");
    }

    /// Hyperliquid's documentation (tick and lot size, signing): trailing zeros are removed from
    /// a number before it is signed, so `"141.640"` and `"141.64"` are two different actions.
    /// What the wire carries for every way a price or a size comes about, one line each: the value
    /// (as text, as an exponent, as the float it was computed from, as the result of a rounding),
    /// and the text.
    #[test]
    fn wire_table_of_edge_cases() {
        let fixed = |text: &str| d(text);
        let sci = |text: &str| Decimal::from_scientific(text).unwrap();
        let table: Vec<(&str, Decimal, &str)> = vec![
            // trailing zeros
            ("trailing zero", fixed("1.50"), "1.5"),
            ("a whole number with .0", fixed("100.0"), "100"),
            ("many trailing zeros", fixed("0.1000"), "0.1"),
            (
                "zeros after the point of a large number",
                fixed("12345.000"),
                "12345",
            ),
            (
                "eight decimals, six of them zeros",
                fixed("0.50000000"),
                "0.5",
            ),
            ("zeros inside stay", fixed("100.001"), "100.001"),
            (
                "zeros before the last digit stay",
                fixed("0.00100001"),
                "0.00100001",
            ),
            // leading zeros
            ("a leading zero in the text", fixed("007.5"), "7.5"),
            ("two leading zeros", fixed("00.25"), "0.25"),
            ("the zero before the point is kept", fixed("0.5"), "0.5"),
            ("only zeros", fixed("000"), "0"),
            // zero, however it comes about
            ("zero", fixed("0"), "0"),
            ("zero with decimals", fixed("0.00000000"), "0"),
            ("negative zero", fixed("-0"), "0"),
            ("negative zero with decimals", fixed("-0.0"), "0"),
            ("zero of scale 8", Decimal::new(0, 8), "0"),
            (
                "a negative number times zero",
                fixed("-1.5") * Decimal::ZERO,
                "0",
            ),
            (
                "a difference that is zero",
                fixed("0.25") - fixed("0.25"),
                "0",
            ),
            ("a negated zero", -Decimal::ZERO, "0"),
            (
                "an amount rounded down to nothing",
                round_sz(fixed("0.0004"), 3),
                "0",
            ),
            // tiny sizes and prices
            ("1e-8 as text", fixed("0.00000001"), "0.00000001"),
            ("1e-8 as an exponent", sci("1e-8"), "0.00000001"),
            ("1e-8 as a float", from_f64(1e-8), "0.00000001"),
            (
                "1e-8 with a trailing zero",
                fixed("0.000000010"),
                "0.00000001",
            ),
            ("1.5e-7 as an exponent", sci("1.5e-7"), "0.00000015"),
            ("1e-6 padded", fixed("0.00000100"), "0.000001"),
            (
                "the smallest decimal there is",
                Decimal::new(1, 28),
                "0.0000000000000000000000000001",
            ),
            // eight decimals
            ("eight decimals", fixed("0.12345678"), "0.12345678"),
            (
                "eight decimals padded to ten",
                fixed("0.1234567800"),
                "0.12345678",
            ),
            (
                "a large number with eight decimals",
                fixed("12345.67890000"),
                "12345.6789",
            ),
            // prices above 100,000 dollars
            ("six digits", fixed("100000"), "100000"),
            ("six digits with .0", fixed("100000.0"), "100000"),
            ("six digits", fixed("123456"), "123456"),
            (
                "seven digits with decimals of zeros",
                fixed("1000000.00"),
                "1000000",
            ),
            ("seven digits with a half", fixed("9999999.5"), "9999999.5"),
            ("a BTC price as a float", from_f64(104_250.0), "104250"),
            (
                "a rounded BTC price",
                round_px(fixed("104250.46"), 5, Round::Nearest),
                "104250",
            ),
            // integers that arrive with a .0
            ("65000.0", fixed("65000.0"), "65000"),
            ("100.0 as a float", from_f64(100.0), "100"),
            ("a size of one with decimals", fixed("1.000"), "1"),
            // five significant figures, perps and HIP-3: what the rounding leaves
            (
                "NVDA down",
                round_px(fixed("141.6449"), 3, Round::Down),
                "141.64",
            ),
            (
                "NVDA up",
                round_px(fixed("141.6401"), 3, Round::Up),
                "141.65",
            ),
            (
                "NVDA at the half",
                round_px(fixed("141.645"), 3, Round::Nearest),
                "141.65",
            ),
            (
                "NVDA across the decade",
                round_px(fixed("99.9999"), 3, Round::Nearest),
                "100",
            ),
            (
                "NVDA under 100 has a finer tick",
                round_px(fixed("99.12345"), 3, Round::Down),
                "99.123",
            ),
            (
                "BTC at five figures",
                round_px(fixed("61709.46"), 5, Round::Nearest),
                "61709",
            ),
            (
                "BTC at four figures and a decimal",
                round_px(fixed("9500.55"), 5, Round::Down),
                "9500.5",
            ),
            (
                "a six-decimal perp price",
                round_px(fixed("0.00123456"), 0, Round::Nearest),
                "0.001235",
            ),
            (
                "XYZ100 (szDecimals 4)",
                round_px(fixed("26357.4"), 4, Round::Nearest),
                "26357",
            ),
            (
                "a perp with szDecimals 5 at 3.14159265",
                round_px(fixed("3.14159265"), 5, Round::Down),
                "3.1",
            ),
            // spot prices: up to 8 - szDecimals decimals, five significant figures
            (
                "spot szDecimals 0, 8 decimals",
                round_px(fixed("0.00001234567"), Grid::spot(0), Round::Nearest),
                "0.00001235",
            ),
            (
                "spot szDecimals 2, 6 decimals",
                round_px(fixed("0.0123456"), Grid::spot(2), Round::Nearest),
                "0.012346",
            ),
            (
                "spot szDecimals 2 at 40.12349",
                round_px(fixed("40.12349"), Grid::spot(2), Round::Down),
                "40.123",
            ),
            (
                "spot szDecimals 5 caps at 3 decimals",
                round_px(fixed("0.1234"), Grid::spot(5), Round::Down),
                "0.123",
            ),
            (
                "spot at four figures",
                round_px(fixed("1234.5678"), Grid::spot(2), Round::Nearest),
                "1234.6",
            ),
            // sizes
            ("a size on the lot", round_sz(fixed("7.0659"), 3), "7.065"),
            ("a size of whole units", round_sz(fixed("12.99"), 0), "12"),
            (
                "a size that rounds to a whole number",
                round_sz(fixed("10.0009"), 3),
                "10",
            ),
            // values that come from a float
            ("0.1 + 0.2", from_f64(0.1 + 0.2), "0.3"),
            ("141.64", from_f64(141.64), "141.64"),
            ("7.065", from_f64(7.065), "7.065"),
            ("a long float", from_f64(123_456.789), "123456.789"),
            ("one million", from_f64(1.0e6), "1000000"),
            ("the largest there is", from_f64(1.0e13), "10000000000000"),
            ("beyond the largest reads as zero", from_f64(1.0e21), "0"),
            ("not a number reads as zero", from_f64(f64::NAN), "0"),
            ("infinity reads as zero", from_f64(f64::INFINITY), "0"),
            (
                "beyond the decimal range reads as zero",
                from_f64(1.0e30),
                "0",
            ),
            // the edges of the type
            ("the largest", Decimal::MAX, "79228162514264337593543950335"),
            (
                "the smallest",
                Decimal::MIN,
                "-79228162514264337593543950335",
            ),
            ("a real negative keeps its sign", fixed("-0.50"), "-0.5"),
        ];
        for (what, value, wanted) in &table {
            assert_eq!(&wire(*value), wanted, "{what}");
        }
    }

    /// Whatever the mantissa and the scale, the text is the number, in the one canonical form: no
    /// exponent, no sign unless negative, no trailing zero after a point, no point at the end, no
    /// zero in front of a whole number, and reading it back gives the same value.
    #[test]
    fn wire_text_is_the_number_in_one_form() {
        let mantissas = [
            0i64,
            1,
            5,
            10,
            100,
            15,
            120,
            1_000_000,
            12_345_678,
            100_000_000,
            99_999_999_999,
            i64::MAX / 7,
            -1,
            -120,
            -12_345_678,
        ];
        for mantissa in mantissas {
            for scale in 0..=28u32 {
                let value = Decimal::new(mantissa, scale);
                let text = wire(value);
                assert!(!text.contains(['e', 'E', '+']), "{value}: {text}");
                assert!(!text.ends_with('.'), "{value}: {text}");
                assert!(
                    !text.contains('.') || !text.ends_with('0'),
                    "{value}: {text}"
                );
                assert_ne!(text, "-0", "{value}");
                let digits = text.trim_start_matches('-');
                assert!(
                    digits == "0" || !digits.starts_with('0') || digits.starts_with("0."),
                    "{text}"
                );
                assert_eq!(Decimal::from_str(&text).unwrap(), value, "{value}: {text}");
                // written once, it stays written that way
                assert_eq!(wire(Decimal::from_str(&text).unwrap()), text);
            }
        }
    }

    /// The signature covers the MessagePack bytes of the action: a price or a size written with a
    /// trailing zero is another action. An order built from numbers with padding, from an exponent
    /// or from a float is the same bytes as one built from the plain number.
    #[test]
    fn an_order_is_the_same_bytes_however_its_numbers_were_written() {
        use crate::actions::{OrderWire, Tif};
        let order = |px: Decimal, sz: Decimal| {
            let wire = OrderWire::limit(110_002, true, px, sz, Tif::Alo, false, None);
            (
                rmp_serde::to_vec_named(&wire).unwrap(),
                serde_json::to_string(&wire).unwrap(),
            )
        };
        let plain = order(d("141.64"), d("7.065"));
        assert!(
            plain.1.contains(r#""p":"141.64","s":"7.065""#),
            "{}",
            plain.1
        );
        for (px, sz) in [
            (d("141.640"), d("7.0650")),
            (d("141.6400000"), d("7.065000")),
            (from_f64(141.64), from_f64(7.065)),
            (
                Decimal::from_scientific("1.4164e2").unwrap(),
                Decimal::from_scientific("7065e-3").unwrap(),
            ),
            (d("0141.64"), d("07.065")),
        ] {
            assert_eq!(order(px, sz), plain, "{px} {sz}");
        }
        // and a different number is a different order
        assert_ne!(order(d("141.65"), d("7.065")), plain);
        // the trailing zero the exchange would sign differently is what the old text had
        let padded = OrderWire {
            p: "141.640".into(),
            ..OrderWire::limit(
                110_002,
                true,
                d("141.64"),
                d("7.065"),
                Tif::Alo,
                false,
                None,
            )
        };
        assert_ne!(rmp_serde::to_vec_named(&padded).unwrap(), plain.0);
    }
}
