// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use std::collections::BTreeMap;

use super::*;

fn none() -> BTreeMap<String, f64> {
    BTreeMap::new()
}

fn plot(out: &Output, name: &str) -> Vec<f64> {
    assert!(out.ok, "{:?}", out.error);
    out.plots
        .iter()
        .find(|p| p.name == name)
        .unwrap_or_else(|| panic!("no plot {name}"))
        .values
        .clone()
}

fn close_to(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-9 * b.abs().max(1.0)
}

/// A wavy market with every optional series, `n` hourly bars.
pub(crate) fn market(n: usize) -> Bars {
    let mut b = Bars::default();
    let mut px = 100.0;
    for i in 0..n {
        let x = i as f64;
        let open = px;
        px = 100.0 + 10.0 * (x / 17.0).sin() + 3.0 * (x / 5.0).cos() + x * 0.01;
        b.time.push(1_700_000_000_000 + i as i64 * 3_600_000);
        b.open.push(open);
        b.high.push(open.max(px) + 0.5 + (x / 3.0).sin().abs());
        b.low.push(open.min(px) - 0.5 - (x / 7.0).cos().abs());
        b.close.push(px);
        b.volume.push(1000.0 + 300.0 * (x / 11.0).sin());
        let buy = 500.0 + 200.0 * (x / 9.0).sin();
        b.buy_vol.push(buy);
        b.sell_vol.push(1000.0 - buy);
        b.oi.push(50_000.0 + 2_000.0 * (x / 23.0).cos());
        b.funding.push(0.0000125 * (1.0 + (x / 31.0).sin()));
        b.mark.push(px * 1.0001);
        b.oracle.push(px);
    }
    b
}

#[test]
fn moving_averages_match_their_definitions() {
    let bars = Bars::from_closes(&[1.0, 2.0, 3.0, 4.0, 5.0, 6.0]);
    let src = "plot_line(\"sma\", sma(close, 3))
plot_line(\"ema\", ema(close, 3))
plot_line(\"wma\", wma(close, 3))
plot_line(\"rma\", rma(close, 3))
plot_line(\"sd\", stdev(close, 2))
plot_line(\"hi\", highest(close, 2))
plot_line(\"sum\", sum(close, 2))";
    let out = run(src, &bars, &none());
    let sma = plot(&out, "sma");
    assert!(sma[0].is_nan() && sma[1].is_nan());
    assert_eq!(&sma[2..], &[2.0, 3.0, 4.0, 5.0]);
    // ema: seeded with the sma, alpha 0.5
    let ema = plot(&out, "ema");
    assert_eq!(&ema[2..], &[2.0, 3.0, 4.0, 5.0]);
    let wma = plot(&out, "wma");
    // (1*1 + 2*2 + 3*3) / 6
    assert!(close_to(wma[2], 14.0 / 6.0));
    assert!(close_to(wma[5], (4.0 + 10.0 + 18.0) / 6.0));
    let rma = plot(&out, "rma");
    assert!(close_to(rma[3], 2.0 + (4.0 - 2.0) / 3.0));
    let sd = plot(&out, "sd");
    assert!(close_to(sd[1], 0.5));
    assert_eq!(plot(&out, "hi")[5], 6.0);
    assert_eq!(plot(&out, "sum")[5], 11.0);
}

#[test]
fn rsi_and_atr_follow_wilder() {
    // up 1, down 1 alternating: up and down averages meet at 50
    let closes: Vec<f64> = (0..40)
        .map(|i| if i % 2 == 0 { 10.0 } else { 11.0 })
        .collect();
    let bars = Bars::from_closes(&closes);
    let out = run("plot_line(\"r\", rsi(close, 14))", &bars, &none());
    let r = plot(&out, "r");
    assert!(r[13].is_nan(), "14 changes are needed: {}", r[13]);
    assert!(r[14].is_finite());
    assert!((r[39] - 50.0).abs() < 5.0, "{}", r[39]);
    // only rises: 100
    let up: Vec<f64> = (0..30).map(|i| i as f64).collect();
    let out = run(
        "plot_line(\"r\", rsi(close, 5))",
        &Bars::from_closes(&up),
        &none(),
    );
    assert_eq!(plot(&out, "r")[29], 100.0);
    // constant range of 2 per bar: atr = 2
    let mut bars = Bars::from_closes(&[10.0; 20]);
    bars.high = vec![11.0; 20];
    bars.low = vec![9.0; 20];
    let out = run("plot_line(\"a\", atr(5))", &bars, &none());
    assert!(close_to(plot(&out, "a")[19], 2.0));
}

#[test]
fn bars_back_inputs_and_conditions() {
    let bars = Bars::from_closes(&[1.0, 2.0, 3.0, 4.0]);
    let src = "input k = 1
let prev = close[k]
plot_line(\"prev\", prev)
plot_line(\"pick\", close > 2 ? 10 : -10)
plot_line(\"both\", close > 1 and close < 4)";
    let out = run(src, &bars, &none());
    assert_eq!(out.inputs[0].value, 1.0);
    let prev = plot(&out, "prev");
    assert!(prev[0].is_nan());
    assert_eq!(&prev[1..], &[1.0, 2.0, 3.0]);
    assert_eq!(plot(&out, "pick"), vec![-10.0, -10.0, 10.0, 10.0]);
    assert_eq!(plot(&out, "both"), vec![0.0, 1.0, 1.0, 0.0]);
    // the input given by the desk wins over the default
    let mut given = none();
    given.insert("k".into(), 2.0);
    let out = run(src, &bars, &given);
    assert_eq!(out.inputs[0].value, 2.0);
    assert_eq!(plot(&out, "prev")[3], 2.0);
}

#[test]
fn no_value_never_raises_a_signal() {
    // the warm-up of an average has no value: neither the condition nor its negation fires
    let bars = Bars::from_closes(&[5.0, 4.0, 3.0, 2.0, 3.0, 4.0, 5.0, 6.0]);
    let src = "let fast = sma(close, 2)
let slow = sma(close, 4)
enter_long(not (fast < slow))
enter_short(fast < slow)
alert(\"cross\", crossover(fast, slow))";
    let out = run(src, &bars, &none());
    assert!(out.ok, "{:?}", out.error);
    assert!(out.signals.enter_long.iter().all(|&i| i >= 3));
    assert!(out.signals.enter_short.iter().all(|&i| i >= 3));
    assert!(!out.signals.enter_long.is_empty());
    assert_eq!(out.alerts[0].bars, vec![5]);
    // `na` and nz
    let out = run(
        "plot_line(\"z\", nz(close[1], 0) + na(close[1]))",
        &bars,
        &none(),
    );
    assert_eq!(plot(&out, "z")[0], 1.0);
}

#[test]
fn errors_name_the_line_and_column() {
    let bars = Bars::from_closes(&[1.0, 2.0]);
    let cases = [
        ("let a = (1 + 2\nplot_line(\"a\", a)", 2, "expected"),
        ("let a = sma(close)", 1, "takes 2 arguments"),
        ("let a = 1\nlet a = 2", 2, "already defined"),
        ("let close = 1", 1, "built-in series"),
        ("plot_line(\"x\", foo)", 1, "foo is not defined"),
        ("let x = 1\nlet y = nope(x)", 2, "not a function"),
        ("sma(close, 3)", 1, "not used"),
        ("let x = plot_line(\"a\", 1)", 1, "statement of its own"),
        ("plot_line(\"a\", close, \"red\")", 1, "not a color"),
        ("let x = close[1.5]", 1, "whole number"),
        ("let x = sma(close, 0)", 1, "whole number"),
        ("let x = 'open", 1, "not closed"),
        ("let x = 1 $ 2", 1, "not part of KERF Script"),
        ("close + 1", 1, "a statement is"),
        (
            "plot_marker(\"m\", close > 1, \"left\")",
            1,
            "\"up\" or \"down\"",
        ),
        ("order_usd(5)", 1, "$10"),
        (
            "urgency(\"soon\")",
            1,
            "\"passive\", \"normal\", \"urgent\" or \"now\"",
        ),
        ("urgency(2)", 1, "the urgency"),
    ];
    for (src, line, text) in cases {
        let out = run(src, &bars, &none());
        let e = out.error.unwrap_or_else(|| panic!("{src:?} ran"));
        assert!(!out.ok);
        assert_eq!(e.line, line, "{src:?}: {e}");
        assert!(e.message.contains(text), "{src:?}: {e}");
    }
    // the column of the unknown name
    let out = run("let a = 1\nlet b = a + missing", &bars, &none());
    let e = out.error.unwrap();
    assert_eq!((e.line, e.col), (2, 13));
}

#[test]
fn limits_hold() {
    let bars = market(200);
    // operations: a chain of averages over many bars runs out of budget
    let mut src = String::from("let a0 = close\n");
    for i in 1..400 {
        src.push_str(&format!("let a{i} = rsi(a{}, 3)\n", i - 1));
    }
    let out = run(&src, &bars, &none());
    let e = out.error.expect("over budget");
    assert!(e.message.contains("operations"), "{e}");
    assert!(out.ops > out.ops_limit);
    // nesting
    let deep = format!("let x = {}1{}", "(".repeat(200), ")".repeat(200));
    let e = run(&deep, &bars, &none()).error.expect("too deep");
    assert!(e.message.contains("nests"), "{e}");
    let minus = format!("let x = {}1", "-".repeat(60_000));
    let e = run(&minus, &bars, &none()).error.expect("too deep");
    assert!(e.message.contains("nests"), "{e}");
    let nots = format!("let x = {}1", "not ".repeat(10_000));
    assert!(run(&nots, &bars, &none()).error.is_some());
    let chain = format!("let x = 1{}", " + 1".repeat(5_000));
    let e = run(&chain, &bars, &none()).error.expect("too deep");
    assert!(e.message.contains("nests"), "{e}");
    // size, statements, plots, named series
    let big = "// x\n".repeat(20_000);
    assert!(run(&big, &bars, &none())
        .error
        .unwrap()
        .message
        .contains("KiB"));
    let many = "plot_line(\"a\", 1)\n".repeat(40);
    assert!(run(&many, &bars, &none())
        .error
        .unwrap()
        .message
        .contains("plots"));
    let lets: String = (0..600).map(|i| format!("let v{i} = {i}\n")).collect();
    assert!(run(&lets, &bars, &none())
        .error
        .unwrap()
        .message
        .contains("statements"));
    let named: String = (0..300)
        .map(|i| format!("let s{i} = close + {i}\n"))
        .collect();
    assert!(run(&named, &bars, &none())
        .error
        .unwrap()
        .message
        .contains("named series"));
    // too many bars
    let huge = Bars::from_closes(&vec![1.0; MAX_BARS + 1]);
    assert!(run("plot_line(\"a\", close)", &huge, &none())
        .error
        .unwrap()
        .message
        .contains("bars"));
}

#[test]
fn every_builtin_runs_and_draws() {
    let bars = market(600);
    assert!(library().len() >= 17);
    let mut ids = std::collections::BTreeSet::new();
    for b in library() {
        assert!(ids.insert(b.id), "{} twice", b.id);
        let out = run(b.source, &bars, &none());
        assert!(out.ok, "{}: {:?}", b.name, out.error);
        assert!(!out.plots.is_empty(), "{} draws nothing", b.name);
        assert!(out.ops <= out.ops_limit);
        for p in &out.plots {
            if p.kind != PlotKind::Marker {
                let shown = p.values.iter().filter(|v| v.is_finite()).count();
                assert!(shown > 0, "{} / {} shows nothing", b.name, p.name);
            }
        }
        let most = out
            .plots
            .iter()
            .map(|p| p.values.iter().filter(|v| v.is_finite()).count());
        assert!(most.max().unwrap() > 300, "{}", b.name);
        match b.kind {
            library::Kind::Strategy => assert!(!out.signals.is_empty(), "{}", b.name),
            library::Kind::Indicator => assert!(out.signals.is_empty(), "{}", b.name),
        }
        // the inputs read without running
        let inputs = inputs_of(b.source).unwrap();
        assert_eq!(inputs, out.inputs, "{}", b.name);
        // a saved file reads back
        assert_eq!(from_file(&to_file(b.source)).unwrap(), b.source);
    }
    // without the recording, flow indicators run and show nothing
    let mut plain = bars.clone();
    plain.buy_vol.clear();
    plain.sell_vol.clear();
    plain.oi.clear();
    let id = |id: &str| library().iter().find(|b| b.id == id).unwrap().source;
    let out = run(id("delta_divergence"), &plain, &none());
    assert!(out.ok);
    assert!(plot(&out, "CVD").iter().all(|v| v.is_nan()));
    assert!(out.alerts.iter().all(|a| a.bars.is_empty()));
    let out = run(id("oi_divergence"), &plain, &none());
    assert!(out.ok && plot(&out, "OI %").iter().all(|v| v.is_nan()));
}

#[test]
fn supertrend_and_dmi_stay_in_range() {
    let bars = market(500);
    let out = run(
        "plot_line(\"d\", supertrend_dir(3, 10))
plot_line(\"l\", supertrend(3, 10))
plot_line(\"adx\", adx(14))
plot_line(\"p\", plus_di(14))
plot_line(\"s\", stoch(close, high, low, 14))
plot_line(\"v\", vwap())",
        &bars,
        &none(),
    );
    let d = plot(&out, "d");
    assert!(d
        .iter()
        .filter(|v| v.is_finite())
        .all(|v| *v == 1.0 || *v == -1.0));
    assert!(
        d.contains(&1.0) && d.contains(&-1.0),
        "the wave turns both ways"
    );
    let l = plot(&out, "l");
    for i in 1..bars.len() {
        if d[i] == 1.0 && d[i - 1] == 1.0 {
            assert!(l[i] <= bars.close[i], "the up line stays under the close");
        }
        if d[i] == -1.0 && d[i - 1] == -1.0 {
            assert!(l[i] >= bars.close[i], "the down line stays over the close");
        }
    }
    for name in ["adx", "p", "s"] {
        let v = plot(&out, name);
        assert!(v
            .iter()
            .filter(|x| x.is_finite())
            .all(|x| (0.0..=100.0).contains(x)));
        assert!(v.iter().filter(|x| x.is_finite()).count() > 400, "{name}");
    }
    let v = plot(&out, "v");
    let low = bars.low.iter().copied().fold(f64::MAX, f64::min);
    let high = bars.high.iter().copied().fold(f64::MIN, f64::max);
    assert!(v.iter().all(|x| *x >= low && *x <= high));
}

#[test]
fn saved_files_carry_the_schema() {
    assert_eq!(
        to_file("plot_line(\"a\", 1)"),
        "// schema_version: 1\nplot_line(\"a\", 1)"
    );
    assert_eq!(
        to_file("// schema_version: 1\nlet a = 1"),
        "// schema_version: 1\nlet a = 1"
    );
    assert_eq!(
        from_file("// schema_version: 1\nlet a = 1").unwrap(),
        "let a = 1"
    );
    assert_eq!(from_file("let a = 1").unwrap(), "let a = 1");
    assert!(from_file("// schema_version: 2\nlet a = 1")
        .unwrap_err()
        .contains("schema 2"));
    assert!(from_file("// schema_version: x\n").is_err());
    // a byte order mark from another editor
    assert_eq!(
        from_file("\u{feff}// schema_version: 1\nlet a = 1").unwrap(),
        "let a = 1"
    );
}

#[test]
fn output_travels_as_json_with_null_for_no_value() {
    let bars = Bars::from_closes(&[1.0, 2.0, 3.0]);
    let out = run("plot_line(\"s\", sma(close, 2))", &bars, &none());
    let json = serde_json::to_value(&out).unwrap();
    assert_eq!(
        json["plots"][0]["values"],
        serde_json::json!([null, 1.5, 2.5])
    );
    assert_eq!(json["pane"], "below");
    let back: Output = serde_json::from_value(json).unwrap();
    assert!(back.plots[0].values[0].is_nan());
    // bars with null optional values read as no value
    let bars: Bars = serde_json::from_str(
        r#"{"time":[0,60000],"open":[1,2],"high":[1,2],"low":[1,2],"close":[1,2],
            "volume":[1,1],"oi":[null,5]}"#,
    )
    .unwrap();
    assert!(bars.oi[0].is_nan() && bars.oi[1] == 5.0);
    assert!(bars.problem().is_none());
}

// ---- backtester ----

fn flat_bars(opens: &[f64]) -> Bars {
    let mut b = Bars::default();
    for (i, &o) in opens.iter().enumerate() {
        b.time.push(i as i64 * time::HOUR_MS);
        b.open.push(o);
        b.high.push(o);
        b.low.push(o);
        b.close.push(o);
        b.volume.push(1.0);
    }
    b
}

fn no_costs() -> BacktestConfig {
    BacktestConfig {
        order_usd: Some(100.0),
        initial_equity: 1000.0,
        taker_bps: 0.0,
        builder_bps: 0.0,
        slippage_bps: 0.0,
        use_funding: false,
        stop_loss_pct: None,
        take_profit_pct: None,
    }
}

#[test]
fn a_signal_fills_at_the_next_open_and_pays_fees_both_ways() {
    let bars = flat_bars(&[100.0, 100.0, 110.0, 120.0, 120.0]);
    let signals = Signals {
        enter_long: vec![0],
        exit_long: vec![2],
        ..Signals::default()
    };
    let r = backtest(&bars, &signals, &Settings::default(), &[], &no_costs());
    assert_eq!(r.trades.len(), 1);
    let t = &r.trades[0];
    assert_eq!((t.entry_bar, t.exit_bar), (1, 3));
    assert_eq!((t.entry_px, t.exit_px), (100.0, 120.0));
    assert!(close_to(t.pnl, 20.0));
    assert_eq!(t.reason, "signal");
    // with costs: 5 bps fee + 1 bps builder + 10 bps slippage
    let cfg = BacktestConfig {
        taker_bps: 5.0,
        builder_bps: 1.0,
        slippage_bps: 10.0,
        ..no_costs()
    };
    let r = backtest(&bars, &signals, &Settings::default(), &[], &cfg);
    let t = &r.trades[0];
    assert!(close_to(t.entry_px, 100.1));
    assert!(close_to(t.exit_px, 120.0 * 0.999));
    let size = 100.0 / 100.1;
    let fees = size * 100.1 * 0.0006 + size * 119.88 * 0.0006;
    assert!(close_to(t.fees, fees));
    assert!(close_to(t.pnl, (119.88 - 100.1) * size - fees));
    assert!(close_to(r.metrics.net_pnl, t.pnl));
    assert!(close_to(r.metrics.gross_pnl, (119.88 - 100.1) * size));
    assert_eq!(r.metrics.win_rate, 100.0);
    assert!(r.metrics.profit_factor.is_none());
    assert!(close_to(r.equity.last().unwrap().1, 1000.0 + t.pnl));
}

#[test]
fn the_stop_wins_when_one_bar_reaches_both() {
    let mut bars = flat_bars(&[100.0, 100.0, 100.0, 100.0]);
    // bar 2 spans 95..106: both the 2% stop and the 5% target are inside
    bars.high[2] = 106.0;
    bars.low[2] = 95.0;
    let signals = Signals {
        enter_long: vec![0],
        ..Signals::default()
    };
    let settings = Settings {
        stop_loss_pct: Some(2.0),
        take_profit_pct: Some(5.0),
        order_usd: None,
        urgency: None,
    };
    let r = backtest(&bars, &signals, &settings, &[], &no_costs());
    assert_eq!(r.trades.len(), 1);
    assert_eq!(r.trades[0].reason, "stop");
    assert!(close_to(r.trades[0].exit_px, 98.0));
    // a gap through the stop fills at the open
    let mut gap = flat_bars(&[100.0, 100.0, 90.0, 90.0]);
    gap.low[2] = 89.0;
    let r = backtest(&gap, &signals, &settings, &[], &no_costs());
    assert!(close_to(r.trades[0].exit_px, 90.0));
    // a target only
    let mut up = flat_bars(&[100.0, 100.0, 100.0]);
    up.high[2] = 106.0;
    let r = backtest(&up, &signals, &settings, &[], &no_costs());
    assert_eq!(r.trades[0].reason, "take_profit");
    assert!(close_to(r.trades[0].exit_px, 105.0));
}

#[test]
fn an_opposite_entry_reverses_and_the_end_closes() {
    let bars = flat_bars(&[100.0, 100.0, 90.0, 80.0, 85.0]);
    let signals = Signals {
        enter_long: vec![0],
        enter_short: vec![1],
        ..Signals::default()
    };
    let r = backtest(&bars, &signals, &Settings::default(), &[], &no_costs());
    assert_eq!(r.trades.len(), 2);
    assert_eq!(r.trades[0].reason, "reverse");
    assert_eq!(r.trades[0].side, "long");
    assert_eq!(r.trades[1].side, "short");
    assert_eq!(r.trades[1].reason, "end");
    assert!(close_to(r.trades[1].exit_px, 85.0));
    assert!(close_to(r.trades[0].pnl, -10.0));
    assert!(close_to(r.trades[1].pnl, 100.0 / 90.0 * 5.0));
    // max drawdown: 1000 -> 990 after the long
    assert!(r.metrics.max_drawdown >= 10.0 - 1e-9);
    assert_eq!(r.metrics.trades, 2);
    assert!(close_to(r.metrics.win_rate, 50.0));
    let csv = trades_csv(&r);
    assert!(csv.starts_with("side,entry_time"));
    assert_eq!(csv.lines().count(), 3);
    assert!(csv.contains("1970-01-01T01:00:00Z"));
}

#[test]
fn funding_is_charged_on_every_hour_held() {
    // 4 hourly bars; long from bar 1's open to bar 3's open: the boundaries at 2h and 3h
    let bars = flat_bars(&[100.0, 100.0, 100.0, 100.0, 100.0]);
    let signals = Signals {
        enter_long: vec![0],
        exit_long: vec![2],
        ..Signals::default()
    };
    let rates: Vec<FundingRate> = (0..6)
        .map(|h| FundingRate {
            time: h * time::HOUR_MS,
            rate: 0.0001,
        })
        .collect();
    let cfg = BacktestConfig {
        use_funding: true,
        ..no_costs()
    };
    let r = backtest(&bars, &signals, &Settings::default(), &rates, &cfg);
    let t = &r.trades[0];
    // notional 100 x 1 bp x 2 hours, paid by the long
    assert!(close_to(t.funding, -0.02), "{}", t.funding);
    assert!(close_to(r.metrics.funding, -0.02));
    // a short receives it
    let short = Signals {
        enter_short: vec![0],
        exit_short: vec![2],
        ..Signals::default()
    };
    let r = backtest(&bars, &short, &Settings::default(), &rates, &cfg);
    assert!(close_to(r.trades[0].funding, 0.02));
    // 15-minute bars over the same two hours: the same two boundaries
    let mut quarter = Bars::default();
    for i in 0..17 {
        quarter.time.push(i * 900_000);
        for v in [
            &mut quarter.open,
            &mut quarter.high,
            &mut quarter.low,
            &mut quarter.close,
        ] {
            v.push(100.0);
        }
        quarter.volume.push(1.0);
    }
    let s = Signals {
        enter_long: vec![3],
        exit_long: vec![11],
        ..Signals::default()
    };
    let r = backtest(&quarter, &s, &Settings::default(), &rates, &cfg);
    assert!(
        close_to(r.trades[0].funding, -0.02),
        "{}",
        r.trades[0].funding
    );
}

#[test]
fn a_strategy_script_backtests_end_to_end() {
    let bars = market(1500);
    let src = library()
        .iter()
        .find(|b| b.id == "ema_cross")
        .unwrap()
        .source;
    let out = run(src, &bars, &none());
    assert!(out.ok);
    let cfg = BacktestConfig::default();
    let funding: Vec<FundingRate> = bars
        .time
        .iter()
        .zip(&bars.funding)
        .map(|(&time, &rate)| FundingRate { time, rate })
        .collect();
    let r = backtest(&bars, &out.signals, &out.settings, &funding, &cfg);
    assert!(r.metrics.trades > 10);
    assert_eq!(r.order_usd, 100.0);
    assert_eq!(r.stop_loss_pct, Some(2.0));
    assert_eq!(r.equity.len(), bars.len());
    assert!(r.drawdown.iter().all(|d| d.1 <= 0.0));
    let sum: f64 = r.trades.iter().map(|t| t.pnl).sum();
    assert!(close_to(sum, r.metrics.net_pnl));
    assert!(close_to(
        r.equity.last().unwrap().1,
        1000.0 + r.metrics.net_pnl
    ));
    assert!(r.metrics.fees > 0.0);
    assert!(r.metrics.exposure_pct > 0.0 && r.metrics.exposure_pct <= 100.0);
    for t in &r.trades {
        assert!(t.exit_bar >= t.entry_bar);
        assert!(t.entry_bar >= 1);
    }
    // the report travels as JSON
    let json = serde_json::to_string(&r).unwrap();
    assert!(json.contains("\"profit_factor\""));
}

// ---- random input never breaks the engine ----

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn pick<'a>(&mut self, items: &[&'a str]) -> &'a str {
        items[(self.next() % items.len() as u64) as usize]
    }
}

#[test]
fn random_scripts_fail_cleanly() {
    let words = [
        "let",
        "input",
        "x",
        "y",
        "close",
        "high",
        "oi",
        "cvd",
        "(",
        ")",
        "[",
        "]",
        ",",
        "=",
        "?",
        ":",
        "+",
        "-",
        "*",
        "/",
        "%",
        "<",
        ">=",
        "==",
        "and",
        "or",
        "not",
        "1",
        "0",
        "14",
        "2.5",
        "na",
        "\n",
        ";",
        "sma",
        "ema",
        "rsi",
        "atr",
        "highest",
        "valuewhen",
        "supertrend",
        "plot_line",
        "plot_marker",
        "enter_long",
        "alert",
        "\"up\"",
        "\"#fff\"",
        "crossover",
        "zscore",
        "cum",
        "barssince",
        "stoch",
        "adx",
        "max",
        "pow",
        "round",
        "nz",
        "-1e309",
    ];
    let bars = market(120);
    // FUZZ_SCALE=n runs n times as many (the other fuzzers of the workspace read it too)
    let scale: u64 = std::env::var("FUZZ_SCALE")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1)
        .max(1);
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15 ^ scale);
    let mut ran = 0;
    for _ in 0..20_000 * scale {
        let len = 1 + rng.next() % 30;
        let src: Vec<&str> = (0..len).map(|_| rng.pick(&words)).collect();
        let out = run(&src.join(" "), &bars, &none());
        if out.ok {
            ran += 1;
            assert!(out.ops <= out.ops_limit);
        } else {
            let e = out.error.unwrap();
            assert!(e.line >= 1 && e.col >= 1);
        }
    }
    // well-formed scripts built from parts
    let exprs = [
        "close",
        "sma(close, 5)",
        "rsi(close, 3)",
        "close[2]",
        "high - low",
        "oi / 1000",
        "crossover(close, sma(close, 4))",
        "close > open ? high : low",
        "cum(delta)",
        "barssince(close > open)",
        "valuewhen(close > open, close, 1)",
        "zscore(close, 10)",
        "supertrend(2, 7)",
        "adx(5)",
        "nz(funding, 0) * 10000",
        "max(open, close, 3)",
        "highest_since(high, hour == 0)",
        "-close",
        "not (close > open)",
        "vwap(close)",
    ];
    for _ in 0..3_000 * scale {
        let a = rng.pick(&exprs);
        let b = rng.pick(&exprs);
        let op = rng.pick(&["+", "-", "*", "/", ">", "and", "or", "%"]);
        let src = format!(
            "let a = {a}\nlet b = {b}\nplot_line(\"v\", a {op} b)\nenter_long(a > b)\nexit_long(a < b)"
        );
        let out = run(&src, &bars, &none());
        assert!(out.ok, "{src}: {:?}", out.error);
        ran += 1;
        let r = backtest(
            &bars,
            &out.signals,
            &out.settings,
            &[],
            &BacktestConfig::default(),
        );
        assert!(r.metrics.net_pnl.is_finite());
        assert!(r
            .trades
            .iter()
            .all(|t| t.pnl.is_finite() && t.exit_bar >= t.entry_bar));
    }
    assert!(ran > 3_000);
}

/// The sandbox cannot be made to spin. The language has no loop, no recursion and no way to
/// define a function, so `while true` is a syntax error before anything runs; and the dearest
/// script the limits allow - a long chain of indicators over the most bars a run may have - ends
/// by its operation budget (`OPS_FIXED + OPS_PER_BAR x bars`), in bounded time, with every series
/// it could allocate capped by `MAX_SERIES` x `MAX_BARS`.
#[test]
fn a_runaway_script_cannot_run_away() {
    use std::time::{Duration, Instant};
    // The two time bounds below are fuses against a hang, not the proof (the proof is the operation
    // budget, counted): KERF_TEST_FUSE_SCALE (at least 1, default 1) moves them on a slow machine,
    // as it does every other fuse of the workspace (docs/testing.md, "Timed tests").
    let fuse = |limit: Duration| {
        let scale = std::env::var("KERF_TEST_FUSE_SCALE")
            .ok()
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 1.0)
            .unwrap_or(1.0);
        limit.mul_f64(scale)
    };
    let bars = Bars::from_closes(&vec![100.0; MAX_BARS]);
    for source in [
        "while true { }",
        "while true\nlet a = close",
        "let a = 1\nwhile (true) { let a = a + 1 }",
        "loop { let a = close }",
        "for i in 0..1000000000 { }",
        "let f = fn() { f() }",
        "fn spin() { spin() }\nspin()",
        "let a = a + 1",
    ] {
        let started = Instant::now();
        let out = run(source, &bars, &none());
        assert!(
            !out.ok && out.error.is_some(),
            "{source:?} must be refused, not run"
        );
        assert!(
            out.plots.is_empty() && out.alerts.is_empty(),
            "{source:?} produced output"
        );
        assert!(
            started.elapsed() < fuse(Duration::from_secs(2)),
            "{source:?} took {:?}",
            started.elapsed()
        );
    }
    // the dearest legal shape: as many chained indicators as there may be named series, each
    // over all the bars
    let mut heavy = String::from("let a0 = close\n");
    for i in 1..(MAX_SERIES - 1) {
        heavy.push_str(&format!("let a{i} = rsi(a{}, 3)\n", i - 1));
    }
    let started = Instant::now();
    let out = run(&heavy, &bars, &none());
    let took = started.elapsed();
    let error = out.error.expect("over its budget");
    assert!(error.message.contains("operations"), "{error}");
    assert!(out.ops_limit == ops_limit(MAX_BARS));
    // it stops at the first operation past the budget, not some time after
    assert!(
        out.ops <= out.ops_limit + OPS_PER_BAR * MAX_BARS as u64,
        "{} of {}",
        out.ops,
        out.ops_limit
    );
    assert!(took < fuse(Duration::from_secs(20)), "{took:?}");
}

#[test]
fn a_script_names_the_urgency_of_its_entries() {
    let bars = Bars::from_closes(&[1.0, 2.0, 3.0]);
    for word in ["passive", "normal", "urgent", "now"] {
        let out = run(
            &format!("urgency(\"{word}\")\nenter_long(close > 1)"),
            &bars,
            &none(),
        );
        assert!(out.ok, "{word}: {:?}", out.error);
        assert_eq!(out.settings.urgency.as_deref(), Some(word));
    }
    let out = run("enter_long(close > 1)", &bars, &none());
    assert_eq!(out.settings.urgency, None, "the desk's own default");
    assert!(statements().contains(&"urgency"));
}
