// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::app::{Cli, Command};
use crate::l2testdata::{make, scratch};
use clap::Parser;

fn parse(args: &[&str]) -> Result<Command, clap::Error> {
    Cli::try_parse_from(args).map(|cli| cli.command.expect("a command"))
}

#[test]
fn record_takes_its_market_and_its_limits() {
    let Command::Record(args) = parse(&["kerf", "record", "--coin", "BTC"]).unwrap() else {
        panic!("not a record command");
    };
    assert_eq!(args.coin, "BTC");
    assert_eq!(args.minutes, 30);
    assert_eq!(args.network, Network::Mainnet);
    assert_eq!(args.out, None);
    let Command::Record(args) = parse(&[
        "kerf",
        "record",
        "--coin",
        "xyz:NVDA",
        "--minutes",
        "120",
        "--out",
        "d/nvda.kl2",
        "--network",
        "testnet",
    ])
    .unwrap() else {
        panic!("not a record command");
    };
    assert_eq!((args.coin.as_str(), args.minutes), ("xyz:NVDA", 120));
    assert_eq!(args.network, Network::Testnet);
    assert_eq!(args.out, Some(PathBuf::from("d/nvda.kl2")));
    // a market is required, and the words are the program's
    assert!(parse(&["kerf", "record"]).is_err());
    assert!(parse(&["kerf", "record", "--coin", "BTC", "--minutes", "soon"]).is_err());
    let wrong = parse(&["kerf", "record", "--coin", "BTC", "--network", "devnet"]).unwrap_err();
    assert!(
        wrong.to_string().contains("expected testnet or mainnet"),
        "{wrong}"
    );
}

#[test]
fn replay_arguments_become_the_replay_settings() {
    let Command::Replay(args) = parse(&["kerf", "replay", "a.kl2"]).unwrap() else {
        panic!("not a replay command");
    };
    let defaults = args.params().unwrap();
    assert_eq!(defaults, Params::default());
    assert_eq!(defaults.latency_ms, 50);
    assert!(defaults.anti_snipe && defaults.cancel_model == CancelModel::Proportional);
    let Command::Replay(args) = parse(&[
        "kerf",
        "replay",
        "a.kl2",
        "--latency-ms",
        "200",
        "--strategy",
        "join",
        "--side",
        "both",
        "--size-usd",
        "250",
        "--offset-ticks",
        "2",
        "--anti-snipe",
        "off",
        "--cancel-model",
        "pessimistic",
        "--tier",
        "pro",
        "--referral",
        "--json",
    ])
    .unwrap() else {
        panic!("not a replay command");
    };
    assert!(args.json);
    let p = args.params().unwrap();
    assert_eq!(p.latency_ms, 200);
    assert_eq!((p.strategy, p.side), (StrategyKind::Join, SideKind::Both));
    assert_eq!((p.size_usd, p.offset_ticks), (250.0, 2));
    assert!(!p.anti_snipe && p.referral);
    assert_eq!(
        (p.cancel_model, p.tier),
        (CancelModel::Pessimistic, Tier::Pro)
    );
    // what the words do not allow is refused by the parser, what the numbers do not allow by the settings
    for bad in [
        ["kerf", "replay", "a.kl2", "--strategy", "magic"].as_slice(),
        &["kerf", "replay", "a.kl2", "--side", "up"],
        &["kerf", "replay", "a.kl2", "--anti-snipe", "maybe"],
        &["kerf", "replay", "a.kl2", "--tier", "gold"],
        &["kerf", "replay"],
    ] {
        assert!(parse(bad).is_err(), "{bad:?}");
    }
    let Command::Replay(small) = parse(&["kerf", "replay", "a.kl2", "--size-usd", "5"]).unwrap()
    else {
        panic!();
    };
    assert!(small.params().unwrap_err().to_string().contains("$10"));
    let Command::Replay(far) =
        parse(&["kerf", "replay", "a.kl2", "--latency-ms", "999999"]).unwrap()
    else {
        panic!();
    };
    assert!(far.params().is_err());
}

#[test]
fn a_recording_is_found_by_path_or_by_its_name() {
    let dir = scratch("locate");
    let folder = dir.join(l2rec::SUBDIR);
    std::fs::create_dir_all(&folder).unwrap();
    let inside = folder.join("BTC-mainnet-20231114-221320.kl2");
    make(&inside, 1, 20, true);
    // a path that exists
    assert_eq!(locate(&inside, &dir).unwrap(), inside);
    // the name, with or without its extension
    assert_eq!(
        locate(Path::new("BTC-mainnet-20231114-221320.kl2"), &dir).unwrap(),
        inside
    );
    assert_eq!(
        locate(Path::new("BTC-mainnet-20231114-221320"), &dir).unwrap(),
        inside
    );
    let missing = locate(Path::new("ETH-nothing.kl2"), &dir)
        .unwrap_err()
        .to_string();
    assert!(
        missing.contains("no recording") && missing.contains("recordings"),
        "{missing}"
    );
    // a name never reaches outside the folder
    assert!(locate(Path::new("../x.kl2"), &dir).is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_numbers_are_written_the_way_a_person_reads_them() {
    assert_eq!(group(1_234_567.891, 2), "1,234,567.89");
    assert_eq!(group(999.0, 0), "999");
    assert_eq!(group(1_000.0, 0), "1,000");
    assert_eq!(group(-0.001, 2), "0.00", "no minus on a zero");
    assert_eq!(group(-1_500.0, 1), "-1,500.0");
    assert_eq!(usd(-3.5), "-$3.50");
    assert_eq!(usd(12.0), "$12.00");
    assert_eq!(signed_usd(0.0), "+$0.00");
    assert_eq!(signed_usd(4.2), "+$4.20");
    assert_eq!(signed_usd(-4.2), "-$4.20");
    assert_eq!(bps(Some(-1.234)), "-1.23 bps");
    assert_eq!(bps(None), "-");
    assert_eq!(seconds(500), "0.5 s");
    assert_eq!(seconds(125_000), "2 min 5 s");
    assert_eq!(seconds(7_380_000), "2 h 3 min");
    assert_eq!(clock(1_700_000_000_000), "2023-11-14 22:13:20 UTC");
}

#[test]
fn the_report_is_readable_and_the_json_is_the_same_numbers() {
    let dir = scratch("render");
    let path = dir.join("a.kl2");
    make(&path, 4, 400, true);
    let params = Params {
        side: SideKind::Both,
        size_usd: 200.0,
        ..Params::default()
    };
    let replay = l2run::run_file(&path, &params, &mut |_: f64| true).unwrap();
    let text = render(&replay, 5);
    for part in [
        "KERF L2 replay: BTC on mainnet",
        "finished",
        "Settings    Smart Maker, 0 ticks behind the best, shield on, both sides, $200.00 per order",
        "latency 50 ms each way",
        "Tape ",
        "Fills ",
        "Orders ",
        "Queue ",
        "Result      net ",
        "Markout     +5 s",
        "(+ = the price moved the way of the fill)",
    ] {
        assert!(text.contains(part), "missing {part:?} in:\n{text}");
    }
    // a table of the first fills, and a line for the rest
    assert!(text.contains("time") && text.contains("how"), "{text}");
    let rows = text.lines().filter(|l| l.starts_with('+')).count();
    assert_eq!(rows, 5.min(replay.report.fills.len()));
    if replay.report.fills_total > 5 {
        assert!(text.contains("more fills"), "{text}");
    }
    // no table without rows (the header starts with "time"; the notes say "shown" and "how")
    assert!(!render(&replay, 0).lines().any(|l| l.starts_with("time")));
    // the JSON holds the report and where it came from, and reads back to the same numbers
    let json = serde_json::to_string_pretty(&replay).unwrap();
    let value: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(value["source"]["market"], "BTC");
    assert_eq!(value["source"]["complete"], true);
    assert_eq!(
        value["report"]["fills_total"].as_u64().unwrap() as u32,
        replay.report.fills_total
    );
    assert_eq!(value["report"]["params"]["latency_ms"], 50);
    assert_eq!(value["report"]["params"]["cancel_model"], "proportional");
    assert!(value["report"]["curve"].as_array().unwrap().len() <= 300);
    assert!(value["report"]["markout_5s"]["bps"].is_number() || replay.report.fills_total == 0);
    // the same run prints the same bytes
    let again = l2run::run_file(&path, &params, &mut |_: f64| true).unwrap();
    assert_eq!(json, serde_json::to_string_pretty(&again).unwrap());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_cut_recording_says_so_in_the_report() {
    let dir = scratch("renderCut");
    let path = dir.join("a.kl2");
    make(&path, 4, 300, true);
    let bytes = std::fs::read(&path).unwrap();
    let cut = dir.join("cut.kl2");
    std::fs::write(&cut, &bytes[..bytes.len() / 2]).unwrap();
    let replay = l2run::run_file(&cut, &Params::default(), &mut |_: f64| true).unwrap();
    let text = render(&replay, 0);
    assert!(text.contains("cut off"), "{text}");
    assert!(
        text.contains("Note        the recording is cut off"),
        "{text}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn record_refuses_what_it_cannot_do_before_it_touches_the_network() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let dir = scratch("recordRefuse");
    for (coin, minutes, expect) in [
        ("BTC", 0, "--minutes is 1 to 240"),
        ("BTC", 241, "--minutes is 1 to 240"),
        ("  ", 5, "--coin names the market"),
    ] {
        let args = RecordArgs {
            coin: coin.into(),
            minutes,
            out: None,
            network: Network::Mainnet,
            allow_reference_feeds: false,
        };
        let error = runtime
            .block_on(record(&args, &dir))
            .unwrap_err()
            .to_string();
        assert!(error.contains(expect), "{error}");
    }
    // nothing was made
    assert!(!dir.join(l2rec::SUBDIR).exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_printed_report_carries_the_note_of_the_model_it_ran_with_and_the_fill_model() {
    let dir = scratch("renderNotes");
    let path = dir.join("a.kl2");
    make(&path, 4, 400, true);
    let note_of = |model: CancelModel, shield: bool| {
        let params = Params {
            cancel_model: model,
            anti_snipe: shield,
            ..Params::default()
        };
        let replay = l2run::run_file(&path, &params, &mut |_: f64| true).unwrap();
        render(&replay, 0)
    };
    let upper = "Model       Fill-through model: adverse selection shown is an upper bound";
    let estimate = "Model       Queue-position estimate (PROP/OPT): L2 approximation \u{2014} actual adverse selection may be higher than shown";
    let pess = note_of(CancelModel::Pessimistic, true);
    let prop = note_of(CancelModel::Proportional, true);
    let opt = note_of(CancelModel::Optimistic, true);
    assert!(pess.contains(upper), "{pess}");
    assert!(!pess.contains("PROP/OPT"), "{pess}");
    for text in [&prop, &opt] {
        assert!(text.contains(estimate), "{text}");
        assert!(!text.contains("upper bound"), "{text}");
    }
    // how a fill is modelled is said whatever the model
    for text in [&pess, &prop, &opt] {
        assert!(
            text.contains("Fill model  Size filled: partial fills follow the tape")
                && text.contains("not L3 precision"),
            "{text}"
        );
    }
    // the shield switched off prints its zero
    let off = note_of(CancelModel::Proportional, false);
    assert!(off.contains("shield off"), "{off}");
    assert!(off.contains("shield retreats 0"), "{off}");
    let _ = std::fs::remove_dir_all(&dir);
}
