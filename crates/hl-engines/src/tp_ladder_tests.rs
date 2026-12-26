// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

fn rungs(shares: &[f64]) -> Vec<TpRung> {
    shares
        .iter()
        .enumerate()
        .map(|(i, share)| TpRung::at_px(110.0 + i as f64, *share))
        .collect()
}

/// xorshift: the property tests need no more than this.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

#[test]
fn thirds_split_on_the_lot_grid() {
    let sized = sizes(&rungs(&[30.0, 30.0, 40.0]), d("1"), 3);
    assert_eq!(sized, vec![d("0.3"), d("0.3"), d("0.4")]);
    // 0.007 in three rungs: the cuts fall at 2, 4 and 7 lots
    let sized = sizes(&rungs(&[30.0, 30.0, 40.0]), d("0.007"), 3);
    assert_eq!(sized, vec![d("0.002"), d("0.002"), d("0.003")]);
    assert_eq!(sized.iter().sum::<Decimal>(), d("0.007"));
}

#[test]
fn full_ladder_leaves_no_dust() {
    for (position, decimals) in [("0.00013", 5), ("17", 0), ("3.3", 1), ("0.999", 3)] {
        let sized = sizes(&rungs(&[33.33, 33.33, 33.34]), d(position), decimals);
        assert_eq!(sized.iter().sum::<Decimal>(), d(position), "{position}");
    }
}

#[test]
fn partial_ladder_leaves_the_rest_to_the_stop() {
    let sized = sizes(&rungs(&[25.0, 25.0]), d("1.001"), 3);
    assert_eq!(sized, vec![d("0.25"), d("0.25")]);
}

#[test]
fn fired_rung_leaves_its_share_to_the_others() {
    let mut ladder = rungs(&[30.0, 30.0, 40.0]);
    ladder[0].done = true;
    // 0.7 is left of 1.0: the other two keep the 0.3 and 0.4 they were set with
    assert_eq!(
        sizes(&ladder, d("0.7"), 3),
        vec![d("0"), d("0.3"), d("0.4")]
    );
    // half of what was left closed by hand: both shrink in proportion, nothing above the position
    let sized = sizes(&ladder, d("0.35"), 3);
    assert_eq!(sized, vec![d("0"), d("0.15"), d("0.2")]);
    ladder[1].done = true;
    ladder[2].done = true;
    assert!(sizes(&ladder, d("0.35"), 3).iter().all(Decimal::is_zero));
}

#[test]
fn shares_from_sizes_give_the_sizes_back() {
    // rungs found on the exchange after a restart: their shares are sizes over the position
    for (position, parts) in [
        ("0.7", vec!["0.3", "0.4"]),
        ("1", vec!["0.333", "0.333", "0.334"]),
        ("123456.7", vec!["41152.2", "0.1", "82304.4"]),
        ("0.00091", vec!["0.00013", "0.00077"]),
    ] {
        let position = d(position);
        let ladder: Vec<TpRung> = parts
            .iter()
            .map(|sz| TpRung::at_px(110.0, to_f64(d(sz) / position * Decimal::ONE_HUNDRED)))
            .collect();
        let decimals = parts.iter().map(|p| d(p).scale()).max().unwrap();
        let expect: Vec<Decimal> = parts.iter().map(|p| d(p)).collect();
        assert_eq!(sizes(&ladder, position, decimals), expect);
    }
}

#[test]
fn any_position_any_shares_stays_covered() {
    let scale = std::env::var("FUZZ_SCALE")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(1);
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
    for case in 0..20_000 * scale {
        let decimals = rng.below(6) as u32;
        let lot = px::lot(decimals);
        let most = if rng.below(4) == 0 { 2_000_000 } else { 400 };
        let lots = 1 + rng.below(most);
        let position = Decimal::from(lots) * lot;
        // up to four rungs whose shares may or may not use the whole position
        let count = 1 + rng.below(4) as usize;
        let mut left = 100.0_f64;
        let mut ladder = Vec::new();
        for i in 0..count {
            let share = if i + 1 == count && rng.below(2) == 0 {
                left
            } else {
                (rng.below(10_000) as f64 / 100.0).min(left)
            };
            if share <= 0.0 {
                continue;
            }
            left -= share;
            let mut rung = TpRung::at_px(110.0 + i as f64, share);
            rung.done = rng.below(5) == 0;
            ladder.push(rung);
        }
        let sized = sizes(&ladder, position, decimals);
        let total: Decimal = sized.iter().sum();
        assert!(
            total <= position,
            "case {case}: rungs {sized:?} above the position {position}"
        );
        for (rung, sz) in ladder.iter().zip(&sized) {
            assert!(*sz >= Decimal::ZERO, "case {case}");
            assert_eq!(
                px::round_sz(*sz, decimals),
                *sz,
                "case {case}: off the grid"
            );
            assert!(
                !rung.done || sz.is_zero(),
                "case {case}: a fired rung sized"
            );
        }
        // the stop is sized to the whole position, so what the rungs leave is covered by it;
        // a ladder that uses every share that is left closes the position to the last lot
        let open: f64 = ladder.iter().filter(|r| !r.done).map(|r| r.share_pct).sum();
        let spent: f64 = ladder.iter().filter(|r| r.done).map(|r| r.share_pct).sum();
        if open > 0.0 && (open + spent - 100.0).abs() < 1e-9 {
            assert_eq!(total, position, "case {case}: dust left by a full ladder");
        }
        // one more lot never shrinks a rung's cut by more than it adds
        let more = sizes(&ladder, position + lot, decimals);
        let more_total: Decimal = more.iter().sum();
        assert!(
            more_total >= total && more_total <= total + lot,
            "case {case}"
        );
    }
}

#[test]
fn refuses_a_ladder_that_cannot_rest() {
    let err = |ladder: &[TpRung], is_long: bool| validate(ladder, is_long, 100.0).unwrap_err();
    assert!(err(&rungs(&[20.0; 5]), true).contains("at most 4 rungs"));
    assert!(err(&rungs(&[60.0, 50.0]), true).contains("add up to 110%"));
    assert!(err(&rungs(&[0.0]), true).contains("rung 1: the share must be above 0"));
    assert!(err(&rungs(&[50.0, 101.0]), true).contains("rung 2: the share"));
    assert!(err(&rungs(&[f64::NAN]), true).contains("rung 1: the share"));
    let none = TpRung {
        px: None,
        pct: None,
        share_pct: 50.0,
        done: false,
    };
    assert!(err(&[none], true).contains("set a price or a distance"));
    let both = TpRung {
        pct: Some(2.0),
        ..TpRung::at_px(110.0, 50.0)
    };
    assert!(err(&[both], true).contains("not both"));
    // on the wrong side of the price it would fire at once
    assert!(err(&[TpRung::at_px(99.0, 50.0)], true).contains("must be above the price"));
    assert!(err(&[TpRung::at_px(101.0, 50.0)], false).contains("must be below the price"));
    assert!(err(&[TpRung::at_pct(100.0, 50.0)], false).contains("below 100%"));
    assert!(err(&[TpRung::at_pct(500.0, 50.0)], true).contains("between 0 and 500%"));
    assert!(err(&[TpRung::at_px(-1.0, 50.0)], true).contains("above zero"));
    // a rung that has fired is behind the price by now: not judged against it
    let mut fired = TpRung::at_px(99.0, 30.0);
    fired.done = true;
    assert!(validate(&[fired, TpRung::at_px(105.0, 70.0)], true, 100.0).is_ok());
    assert!(validate(&rungs(&[30.0, 30.0, 40.0]), true, 100.0).is_ok());
    assert!(validate(&[], true, 100.0).is_ok());
}

#[test]
fn small_rung_refused_with_its_value() {
    // 5% of 0.02 at ~110 is 0.001 = $0.10
    let err = check_sizes(&rungs(&[5.0, 95.0]), true, 100.0, None, d("0.02"), 3).unwrap_err();
    assert!(
        err.contains("rung 1") && err.contains("refuses orders under $10"),
        "{err}"
    );
    // too small for one lot
    let err = check_sizes(&rungs(&[1.0, 50.0]), true, 100.0, None, d("0.02"), 3).unwrap_err();
    assert!(err.contains("less than one lot (0.001)"), "{err}");
    // a long's take-profit sells with a limit 10% under the trigger: $10.5 at the trigger is
    // $9.45 where the exchange counts it
    let err = check_sizes(
        &[TpRung::at_px(105.0, 10.0), TpRung::at_px(120.0, 50.0)],
        true,
        100.0,
        None,
        d("1"),
        3,
    )
    .unwrap_err();
    assert!(err.contains("worth $9.45"), "{err}");
    // a short's take-profit buys with a limit above the trigger: counted at the trigger
    assert!(check_sizes(&[TpRung::at_px(95.0, 11.0)], false, 100.0, None, d("1"), 3).is_ok());
    assert!(check_sizes(&rungs(&[30.0, 30.0, 40.0]), true, 100.0, None, d("1"), 3).is_ok());
    // the one rung that closes everything may be as small as the position is
    assert!(check_sizes(&rungs(&[100.0]), true, 100.0, None, d("0.01"), 3).is_ok());
    // percent rungs are valued from the entry
    let pct = [TpRung::at_pct(5.0, 50.0), TpRung::at_pct(10.0, 50.0)];
    assert!(check_sizes(&pct, true, 100.0, None, d("0.4"), 3).is_ok());
    assert!(check_sizes(&pct, true, 100.0, None, d("0.2"), 3).is_err());
    // the position is already past the first percent rung
    let err = check_sizes(&pct, true, 100.0, Some(106.0), d("0.4"), 3).unwrap_err();
    assert!(
        err.contains("rung 1") && err.contains("would fire at once"),
        "{err}"
    );
    assert!(check_sizes(&pct, true, 100.0, Some(104.0), d("0.4"), 3).is_ok());
}

#[test]
fn old_config_json_reads_as_before() {
    use crate::bracket::BracketConfig;
    let old = r#"{"stop_pct":2.0,"stop_px":null,"tp_pct":5.0,"tp_px":null}"#;
    let cfg: BracketConfig = serde_json::from_str(old).unwrap();
    assert_eq!(cfg.stop_pct, Some(2.0));
    assert_eq!(cfg.tp_pct, Some(5.0));
    assert!(cfg.tp_ladder.is_empty());
    // and writes back without a field an older reader would not know
    assert_eq!(serde_json::to_string(&cfg).unwrap(), old);
    let bare: BracketConfig = serde_json::from_str(r#"{"stop_px":95.5}"#).unwrap();
    assert_eq!(bare.stop_px, Some(95.5));

    let new = r#"{"stop_pct":2.0,"tp_ladder":[{"pct":3.0,"share_pct":30.0},{"px":110.0,"share_pct":70.0}]}"#;
    let cfg: BracketConfig = serde_json::from_str(new).unwrap();
    assert_eq!(
        cfg.tp_ladder,
        vec![TpRung::at_pct(3.0, 30.0), TpRung::at_px(110.0, 70.0)]
    );
    let again: BracketConfig = serde_json::from_str(&serde_json::to_string(&cfg).unwrap()).unwrap();
    assert_eq!(again, cfg);
    assert!(cfg.validate(true, 100.0).is_ok());
    // one take-profit or a ladder
    let mixed = BracketConfig {
        tp_px: Some(120.0),
        ..cfg
    };
    assert!(mixed
        .validate(true, 100.0)
        .unwrap_err()
        .contains("not both"));
}
