// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::urgency::Urgency;

const RATES: Rates = Rates {
    taker: 0.00045,
    maker: 0.00015,
    builder: 0.00005,
};

/// A busy tape: two coins a second trade against the side, five rest at its best price.
const BUSY: Flow = Flow {
    ahead: 5.0,
    trade_rate: 2.0,
    cancel_rate: 0.3,
    vol_bps: Some(0.7),
    event_rate: Some(1.5),
};

/// A tape on which a trade comes once in two minutes.
const QUIET: Flow = Flow {
    ahead: 500.0,
    trade_rate: 0.01,
    cancel_rate: 0.0,
    vol_bps: Some(0.7),
    event_rate: Some(1.0 / 120.0),
};

/// $1,000 of a market at 100,000 with a spread of one dollar.
fn order(is_buy: bool, urgency: Urgency, flow: Option<Flow>) -> Inputs {
    Inputs {
        is_buy,
        size: 0.01,
        mid: 100_000.0,
        maker_px: if is_buy { 99_999.5 } else { 100_000.5 },
        sweep_px: if is_buy { 100_000.5 } else { 99_999.5 },
        rates: RATES,
        flow,
        plan: urgency.plan(),
        bot: false,
        twap_s: 300.0,
    }
}

fn near(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

fn all(inputs: &Inputs) -> Ways {
    ways(inputs, &Model::FITTED).expect("the three ways")
}

#[test]
fn a_taker_is_done_now_and_pays_the_book() {
    let taker = all(&order(true, Urgency::Passive, Some(BUSY))).taker;
    // 4.5 bps of 1000.005 and half a dollar of spread on 0.01
    assert!(near(taker.fees_usd, 0.450_002_25), "{taker:?}");
    assert!(near(taker.price_usd, 0.005), "{taker:?}");
    assert!(near(taker.usd, 0.455_002_25), "{taker:?}");
    assert!((taker.bps.unwrap() - 4.55).abs() < 1e-3, "{taker:?}");
    assert_eq!(
        (taker.median_s, taker.chance, taker.within_s),
        (Some(0.0), Some(1.0), Some(TAKER_DELAY_S))
    );
    // its spread is what the mid moves while the order is on its way
    let arrival = 0.6745 * 1_000.0 * 0.7 / 10_000.0 * TAKER_DELAY_S.sqrt();
    assert!(
        near(taker.p25_usd.unwrap(), taker.usd - arrival),
        "{taker:?}"
    );
    assert!(
        near(taker.p75_usd.unwrap(), taker.usd + arrival),
        "{taker:?}"
    );
}

#[test]
fn a_passive_smart_maker_is_expected_at_its_resting_price() {
    let inputs = order(true, Urgency::Passive, Some(BUSY));
    let maker = all(&inputs).smart_maker;
    // the maker fee on 999.995 and no KERF fee, half a cent of spread earned
    assert!(near(maker.fees_usd, 0.149_999_25), "{maker:?}");
    assert!(near(maker.price_usd, -0.005), "{maker:?}");
    assert!(near(maker.usd, 0.144_999_25), "{maker:?}");
    // the Smart Maker of a bot pays KERF's half a basis point on top
    let bot = all(&Inputs {
        bot: true,
        ..inputs
    })
    .smart_maker;
    assert!(near(bot.fees_usd, 0.199_999), "{bot:?}");
    assert!(near(bot.usd, 0.194_999), "{bot:?}");
    let model = Model::FITTED;
    let expected = expected_fill_s(BUSY.ahead, inputs.size, BUSY.trade_rate, BUSY.cancel_rate);
    let median = model.median_s(expected, 0.0, BUSY.vol_bps).unwrap();
    assert!(
        median > std::f64::consts::LN_2 / 1.5,
        "the busy tape's cap must not bind: {median}"
    );
    assert_eq!(maker.median_s, Some(median));
    assert_eq!(maker.within_s, Some(PASSIVE_WITHIN_S));
    assert!(near(
        maker.chance.unwrap(),
        model.chance(PASSIVE_WITHIN_S, expected, 0.0, BUSY.vol_bps)
    ));
    // a quarter of the orders are filled a little better, a quarter after following the market
    let spread = 1_000.0 * 0.7 / 10_000.0 * median.sqrt();
    assert!(
        near(maker.p25_usd.unwrap(), maker.usd + MAKER_P25 * spread),
        "{maker:?}"
    );
    assert!(
        near(maker.p75_usd.unwrap(), maker.usd + MAKER_P75 * spread),
        "{maker:?}"
    );
    assert!(maker.p25_usd < Some(maker.usd) && Some(maker.usd) < maker.p75_usd);
}

#[test]
fn a_sell_costs_what_the_same_buy_costs() {
    for urgency in Urgency::ALL {
        let buy = all(&order(true, urgency, Some(BUSY)));
        let sell = all(&order(false, urgency, Some(BUSY)));
        for (a, b) in [
            (buy.taker, sell.taker),
            (buy.smart_maker, sell.smart_maker),
            (buy.twap, sell.twap),
        ] {
            // the notional differs by the spread, so the fees differ in the ninth digit
            assert!((a.usd - b.usd).abs() < 1e-5, "{urgency:?}: {a:?} {b:?}");
            assert_eq!((a.median_s, a.chance), (b.median_s, b.chance));
        }
        assert_eq!(buy.cheapest, sell.cheapest);
    }
}

#[test]
fn now_is_the_taker_under_the_smart_makers_name() {
    let now = all(&order(true, Urgency::Now, Some(BUSY)));
    assert_eq!(now.smart_maker.way, WayKind::SmartMaker);
    assert_eq!(
        Way {
            way: WayKind::Taker,
            ..now.smart_maker
        },
        now.taker
    );
    assert_eq!(now.cheapest, WayKind::Taker);
}

#[test]
fn an_urgent_order_on_a_busy_tape_is_expected_to_fill_as_a_maker() {
    let inputs = order(true, Urgency::Urgent, Some(BUSY));
    let all = all(&inputs);
    let urgent = all.smart_maker;
    let chance = urgent.chance.unwrap();
    assert!(chance > 0.5 && chance < 1.0, "{urgent:?}");
    assert_eq!(urgent.within_s, Some(15.0));
    // the maker's fees, and a price between the resting one and the taker's
    assert!(near(urgent.fees_usd, 0.149_999_25), "{urgent:?}");
    assert!(
        urgent.usd >= 0.144_999 && urgent.usd < all.taker.usd,
        "{urgent:?}"
    );
    assert!(urgent.median_s.unwrap() < 15.0, "{urgent:?}");
    // the dear quarter never costs more than taking what is left does
    assert!(urgent.p75_usd.unwrap() <= all.taker.usd + 0.2, "{urgent:?}");
    assert_eq!(all.cheapest, WayKind::SmartMaker);
}

#[test]
fn an_urgency_that_will_mostly_take_is_priced_as_taking() {
    let all = all(&order(true, Urgency::Urgent, Some(QUIET)));
    let urgent = all.smart_maker;
    assert!(urgent.chance.unwrap() < 0.25, "{urgent:?}");
    // the taker's fee, the book's price and the move the urgency allows before it takes
    assert!(
        (urgent.fees_usd - all.taker.fees_usd).abs() < 1e-4,
        "{urgent:?}"
    );
    assert!(urgent.usd > all.taker.usd, "{urgent:?}");
    let away_bps = (urgent.usd - all.taker.usd) / 1_000.0 * 10_000.0;
    let limit = Urgency::Urgent.plan().take_adverse_bps.unwrap();
    assert!(away_bps > 0.0 && away_bps <= limit + 1e-3, "{away_bps}");
    assert_eq!(urgent.median_s, Some(15.0));
    assert_eq!(
        (urgent.p25_usd, urgent.p75_usd),
        (Some(urgent.usd), Some(urgent.usd))
    );
    // waiting to take costs more than taking now
    assert_eq!(all.cheapest, WayKind::Taker);
}

#[test]
fn without_a_reading_of_the_tape_only_the_fees_and_the_spread_are_said() {
    for urgency in [Urgency::Passive, Urgency::Normal, Urgency::Urgent] {
        let all = all(&order(true, urgency, None));
        let maker = all.smart_maker;
        assert!(near(maker.usd, 0.144_999_25), "{urgency:?}: {maker:?}");
        assert_eq!(
            (maker.chance, maker.p25_usd, maker.p75_usd),
            (None, None, None)
        );
        assert_eq!((all.taker.p25_usd, all.twap.p25_usd), (None, None));
        // an urgency with a deadline is done by it at the latest
        let deadline = urgency.plan().take_after_ms.map(|ms| ms as f64 / 1_000.0);
        assert_eq!(maker.median_s, deadline, "{urgency:?}");
    }
    // a meter that has not measured the moves yet still gives the time and the chance
    let blind = Flow {
        vol_bps: None,
        ..BUSY
    };
    let maker = all(&order(true, Urgency::Passive, Some(blind))).smart_maker;
    assert!(
        maker.chance.is_some() && maker.median_s.is_some(),
        "{maker:?}"
    );
    assert_eq!((maker.p25_usd, maker.p75_usd), (None, None));
}

#[test]
fn the_cheapest_way_keeps_the_urgencys_deadline() {
    // resting is the cheapest where the maker's fees are the lower ones
    let passive = order(true, Urgency::Passive, Some(BUSY));
    assert_eq!(all(&passive).cheapest, WayKind::SmartMaker);
    // where resting costs more than taking, taking is the cheapest
    let dear_rest = Rates {
        taker: 0.0001,
        maker: 0.0005,
        builder: 0.00005,
    };
    for urgency in Urgency::ALL {
        let mut inputs = order(true, urgency, Some(BUSY));
        inputs.rates = dear_rest;
        assert_eq!(all(&inputs).cheapest, WayKind::Taker, "{urgency:?}");
    }
    // a TWAP that is cheaper than the order's own way is named only without a deadline
    let twap_only = |urgency: Urgency| {
        let mut inputs = order(true, urgency, Some(QUIET));
        inputs.plan.take_adverse_bps = None;
        all(&inputs)
    };
    let normal = twap_only(Urgency::Normal);
    assert!(normal.twap.usd < normal.smart_maker.usd, "{normal:?}");
    assert_ne!(normal.cheapest, WayKind::Twap);
    let mut no_twap = order(true, Urgency::Passive, Some(BUSY));
    no_twap.twap_s = 0.0;
    assert_ne!(all(&no_twap).cheapest, WayKind::Twap);
}

#[test]
fn nothing_is_said_about_a_size_or_a_price_that_is_not_a_positive_number() {
    let good = order(true, Urgency::Normal, Some(BUSY));
    assert!(ways(&good, &Model::FITTED).is_some());
    for bad in [0.0, -1.0, f64::NAN, f64::INFINITY] {
        for field in 0..4 {
            let mut inputs = good;
            match field {
                0 => inputs.size = bad,
                1 => inputs.mid = bad,
                2 => inputs.maker_px = bad,
                _ => inputs.sweep_px = bad,
            }
            assert!(ways(&inputs, &Model::FITTED).is_none(), "{field} {bad}");
        }
    }
    // readings that are not numbers are no readings
    let broken = Flow {
        ahead: f64::NAN,
        ..BUSY
    };
    let maker = all(&order(true, Urgency::Normal, Some(broken))).smart_maker;
    assert_eq!(maker.chance, None);
    for way in [
        all(&order(true, Urgency::Normal, Some(BUSY))),
        all(&order(false, Urgency::Urgent, Some(QUIET))),
    ] {
        for w in [way.taker, way.smart_maker, way.twap] {
            assert!(w.usd.is_finite() && w.fees_usd.is_finite(), "{w:?}");
            assert!(w.chance.is_none_or(|c| (0.0..=1.0).contains(&c)), "{w:?}");
            assert!(w.p25_usd <= w.p75_usd || w.p25_usd.is_none(), "{w:?}");
        }
    }
}

#[test]
fn the_normal_curve_and_the_chance_of_a_move_away() {
    for (x, share) in [
        (0.0, 0.5),
        (1.0, 0.841_344_7),
        (-1.0, 0.158_655_3),
        (1.96, 0.975_002_1),
        (-3.0, 0.001_349_9),
    ] {
        assert!((normal_below(x) - share).abs() < 2e-7, "{x}");
    }
    // 2 bps away on a market that moves 0.7 bps a second, within 15 s: 0.74 of a spread
    let p = moved_away(2.0, 0.7, 15.0);
    assert!((p - 0.4607).abs() < 2e-3, "{p}");
    assert!(moved_away(2.0, 0.7, 60.0) > p && moved_away(4.0, 0.7, 15.0) < p);
    for none in [
        moved_away(0.0, 0.7, 15.0),
        moved_away(2.0, 0.0, 15.0),
        moved_away(2.0, 0.7, 0.0),
        moved_away(f64::NAN, 0.7, 15.0),
    ] {
        assert_eq!(none, 0.0);
    }
}

/// `ui/src/estimate.ts` is held to this file by `testdata/estimate-vectors.json`.
#[test]
fn the_vectors_of_the_typescript_port_are_current() {
    let growth = Rates {
        taker: 0.00009,
        maker: 0.00003,
        builder: 0.00002,
    };
    let no_moves = Flow {
        vol_bps: None,
        ..BUSY
    };
    let alt = Inputs {
        is_buy: false,
        size: 250.0,
        mid: 39.5,
        maker_px: 39.51,
        sweep_px: 39.487,
        rates: growth,
        flow: Some(Flow {
            ahead: 1_800.0,
            trade_rate: 95.0,
            cancel_rate: 0.12,
            vol_bps: Some(1.3),
            event_rate: Some(4.0),
        }),
        plan: Urgency::Normal.plan(),
        bot: false,
        twap_s: 600.0,
    };
    let mut cases = Vec::new();
    for urgency in Urgency::ALL {
        for (name, flow) in [
            ("busy", Some(BUSY)),
            ("quiet", Some(QUIET)),
            ("no moves", Some(no_moves)),
            ("no tape", None),
        ] {
            for is_buy in [true, false] {
                let inputs = order(is_buy, urgency, flow);
                cases.push(serde_json::json!({
                    "name": format!("{} {name} {}", urgency.name(), if is_buy { "buy" } else { "sell" }),
                    "inputs": inputs,
                    "ways": ways(&inputs, &Model::FITTED),
                }));
            }
        }
        let inputs = Inputs {
            plan: urgency.plan(),
            ..alt
        };
        cases.push(serde_json::json!({
            "name": format!("{} alt sell", urgency.name()),
            "inputs": inputs,
            "ways": ways(&inputs, &Model::FITTED),
        }));
        let inputs = Inputs {
            bot: true,
            ..inputs
        };
        cases.push(serde_json::json!({
            "name": format!("{} alt sell of a bot", urgency.name()),
            "inputs": inputs,
            "ways": ways(&inputs, &Model::FITTED),
        }));
    }
    let curve: Vec<_> = [-3.0, -1.0, -0.2, 0.0, 0.5, 1.0, 1.96, 4.0]
        .iter()
        .map(|x| serde_json::json!({ "x": x, "share": normal_below(*x) }))
        .collect();
    let plans: Vec<_> = Urgency::ALL.iter().map(|u| u.plan()).collect();
    let vectors = serde_json::json!({
        "model": Model::FITTED,
        "constants": {
            "taker_delay_s": TAKER_DELAY_S,
            "passive_within_s": PASSIVE_WITHIN_S,
            "maker_p25": MAKER_P25,
            "maker_p75": MAKER_P75,
            "take_drift": TAKE_DRIFT,
        },
        "plans": plans,
        "normal_below": curve,
        "cases": cases,
    });
    let text = serde_json::to_string_pretty(&vectors).unwrap() + "\n";
    let path =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/testdata/estimate-vectors.json");
    if std::env::var_os("KERF_WRITE_ESTIMATE_VECTORS").is_some() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, &text).unwrap();
    }
    let on_disk = std::fs::read_to_string(&path)
        .unwrap_or_default()
        .replace("\r\n", "\n");
    assert_eq!(
        on_disk, text,
        "src/testdata/estimate-vectors.json is stale: run this test once with KERF_WRITE_ESTIMATE_VECTORS=1 and run the UI test of estimate.ts"
    );
}
