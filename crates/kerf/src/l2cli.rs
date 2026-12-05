//! `kerf record` and `kerf replay`: the L2 recorder and the replay from the command line.
//!
//! The recorder reads public Hyperliquid market data only (the same client and the same two hosts
//! as every other command): no account, no key, nothing signed. The replay reads a file and talks
//! to nobody.

use crate::l2rec::{self, L2Recorder, Limits};
use crate::l2run::{self, Replay};
use anyhow::{anyhow, bail, Result};
use clap::Args;
use hl_core::client::HlClient;
use hl_core::hip3::{self, DiscoverOptions};
use hl_core::ws::{Subscription, WsClient, WsEvent};
use hl_core::{now_ms, Network};
use hl_engines::l2lab::{Params, Report, SideKind, StrategyKind, Tier};
use hl_engines::l2sim::CancelModel;
use std::path::{Path, PathBuf};
use std::time::Duration;

fn network_arg(text: &str) -> Result<Network, String> {
    text.parse()
        .map_err(|_| "expected testnet or mainnet".to_string())
}

#[derive(Args, Debug, Clone, PartialEq)]
pub struct RecordArgs {
    /// The market to record: BTC, a HIP-3 market like xyz:NVDA, or a spot pair's name
    #[arg(long)]
    pub coin: String,
    /// How long to record, 1 to 240 minutes
    #[arg(long, default_value_t = l2rec::DEFAULT_MINUTES)]
    pub minutes: u64,
    /// The file to write (default: the recordings folder of KERF's data folder)
    #[arg(long)]
    pub out: Option<PathBuf>,
    /// testnet or mainnet (read-only market data on either)
    #[arg(long, default_value = "mainnet", value_parser = network_arg)]
    pub network: Network,
}

#[derive(Args, Debug, Clone, PartialEq)]
pub struct ReplayArgs {
    /// The recording: a file, or the name of one in KERF's recordings folder
    pub file: PathBuf,
    /// One way, decision to effect at the exchange; answers and fills come back as late
    #[arg(long, default_value_t = 50)]
    pub latency_ms: u64,
    /// What trades: the desk's Smart Maker, or a plain post-only order at the best price
    #[arg(long, default_value = "smart_maker", value_parser = ["smart_maker", "join"])]
    pub strategy: String,
    /// Which side quotes: buy, sell, or both (one engine per side)
    #[arg(long, default_value = "buy", value_parser = ["buy", "sell", "both"])]
    pub side: String,
    /// The size of one order, in USD (when it is filled the next one starts)
    #[arg(long, default_value_t = 100.0)]
    pub size_usd: f64,
    /// Smart Maker: ticks behind the best price (0 joins it)
    #[arg(long, default_value_t = 0)]
    pub offset_ticks: i32,
    /// Smart Maker: the anti-snipe shield
    #[arg(long, default_value = "on", value_parser = ["on", "off"])]
    pub anti_snipe: String,
    /// Where size that leaves a level without a trade is taken from
    #[arg(long, default_value = "proportional", value_parser = ["proportional", "pessimistic", "optimistic"])]
    pub cancel_model: String,
    /// The account's volume tier, which sets KERF's builder fee
    #[arg(long, default_value = "standard", value_parser = ["standard", "pro", "desk"])]
    pub tier: String,
    /// The account is bound to KERF's referral code (waives the builder fee from Pro up)
    #[arg(long)]
    pub referral: bool,
    /// Print the report as JSON
    #[arg(long)]
    pub json: bool,
    /// Rows of the fill table in the readable report (0: none)
    #[arg(long, default_value_t = 10)]
    pub fills: usize,
}

impl ReplayArgs {
    pub fn params(&self) -> Result<Params> {
        let side = match self.side.as_str() {
            "sell" => SideKind::Sell,
            "both" => SideKind::Both,
            _ => SideKind::Buy,
        };
        let params = Params {
            strategy: if self.strategy == "join" {
                StrategyKind::Join
            } else {
                StrategyKind::SmartMaker
            },
            side,
            size_usd: self.size_usd,
            offset_ticks: self.offset_ticks,
            anti_snipe: self.anti_snipe == "on",
            latency_ms: self.latency_ms,
            cancel_model: CancelModel::parse(&self.cancel_model).unwrap_or_default(),
            tier: Tier::parse(&self.tier).unwrap_or_default(),
            referral: self.referral,
            ..Params::default()
        };
        params.checked().map_err(|e| anyhow!(e))
    }
}

/// The recording a name or a path stands for: a file that exists, else a name in `recordings`.
pub fn locate(file: &Path, data_dir: &Path) -> Result<PathBuf> {
    if file.is_file() {
        return Ok(file.to_path_buf());
    }
    let folder = data_dir.join(l2rec::SUBDIR);
    let name = file.to_string_lossy();
    if let Ok(path) = l2rec::resolve(&folder, &name) {
        return Ok(path);
    }
    if let Ok(path) = l2rec::resolve(&folder, &format!("{name}.{}", crate::l2fmt::EXTENSION)) {
        return Ok(path);
    }
    bail!(
        "there is no recording {}: give the path of a file, or the name of one in {}",
        file.display(),
        folder.display()
    )
}

/// `kerf replay <file> ...`
pub fn replay(args: &ReplayArgs, data_dir: &Path) -> Result<()> {
    let params = args.params()?;
    let path = locate(&args.file, data_dir)?;
    let replay = l2run::run_file(&path, &params, &mut |_: f64| true).map_err(|e| anyhow!(e))?;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&replay)?);
    } else {
        print!("{}", render(&replay, args.fills));
    }
    Ok(())
}

// ---- the readable report ----

/// `1234567.891` as `1,234,567.89`.
fn group(value: f64, decimals: usize) -> String {
    let text = format!("{:.*}", decimals, value.abs());
    let (whole, fraction) = text.split_once('.').unwrap_or((&text, ""));
    let mut out = String::new();
    for (i, digit) in whole.chars().enumerate() {
        if i > 0 && (whole.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(digit);
    }
    if !fraction.is_empty() {
        out.push('.');
        out.push_str(fraction);
    }
    if value < 0.0 && out.chars().any(|c| c.is_ascii_digit() && c != '0') {
        format!("-{out}")
    } else {
        out
    }
}

fn usd(value: f64) -> String {
    match group(value, 2) {
        s if s.starts_with('-') => format!("-${}", &s[1..]),
        s => format!("${s}"),
    }
}

fn signed_usd(value: f64) -> String {
    if value < 0.0 && usd(value).starts_with('-') {
        usd(value)
    } else {
        format!("+{}", usd(value.abs()))
    }
}

fn bps(value: Option<f64>) -> String {
    value.map_or("-".into(), |v| format!("{v:+.2} bps"))
}

fn seconds(ms: u64) -> String {
    let secs = ms / 1_000;
    if secs >= 3_600 {
        format!("{} h {} min", secs / 3_600, secs % 3_600 / 60)
    } else if secs >= 60 {
        format!("{} min {} s", secs / 60, secs % 60)
    } else {
        format!("{} s", ms as f64 / 1_000.0)
    }
}

fn clock(ms: u64) -> String {
    let stamp = l2rec::stamp_of(ms);
    let (date, time) = stamp.split_once('-').unwrap_or((&stamp, ""));
    format!(
        "{}-{}-{} {}:{}:{} UTC",
        &date[..4],
        &date[4..6],
        &date[6..8],
        &time[..2],
        &time[2..4],
        &time[4..6]
    )
}

fn settings(report: &Report) -> String {
    let p = &report.params;
    let who = match p.strategy {
        StrategyKind::SmartMaker => format!(
            "Smart Maker, {} ticks behind the best, shield {}",
            p.offset_ticks,
            if p.anti_snipe { "on" } else { "off" }
        ),
        StrategyKind::Join => "join the best price".to_string(),
    };
    let side = match p.side {
        SideKind::Buy => "buy",
        SideKind::Sell => "sell",
        SideKind::Both => "both sides",
    };
    format!(
        "{who}, {side}, {} per order, latency {} ms each way, cancellations {}, KERF fee {}{}",
        usd(p.size_usd),
        p.latency_ms,
        p.cancel_model.name(),
        report.fees.tier,
        if p.referral { " with the referral" } else { "" }
    )
}

/// The report a person reads.
pub fn render(replay: &Replay, table_rows: usize) -> String {
    use std::fmt::Write as _;
    let (source, r) = (&replay.source, &replay.report);
    let mut out = String::new();
    let state = if source.complete {
        "finished".to_string()
    } else {
        source
            .problem
            .clone()
            .unwrap_or_else(|| "not finished".into())
    };
    let _ = writeln!(
        out,
        "KERF L2 replay: {} on {}, {} from {} ({})",
        source.market,
        source.network,
        seconds(r.to_ms.saturating_sub(r.from_ms)),
        clock(source.start_ms),
        state
    );
    let _ = writeln!(out, "Settings    {}", settings(r));
    let _ = writeln!(
        out,
        "Tape        {} book updates, {} trades, {} quotes of other venues, {} dropped, {} connection breaks",
        group(r.tape.books as f64, 0),
        group(r.tape.trades as f64, 0),
        group(r.tape.reference as f64, 0),
        group(r.tape.dropped as f64, 0),
        r.tape.gaps
    );
    let rate = |v: Option<f64>| v.map_or("-".into(), |v| format!("{:.1}%", v * 100.0));
    let _ = writeln!(
        out,
        "Fills       {} orders of {} started, {} filled in full: {} of the size filled ({} of {})",
        r.orders.rounds_started,
        usd(r.params.size_usd),
        r.orders.rounds_done,
        rate(r.orders.fill_rate_size),
        usd(r.orders.filled_usd),
        usd(r.orders.target_usd)
    );
    let _ = writeln!(
        out,
        "Orders      {} posted, {} with a fill ({}); requotes {}, cancels {}, post-only rejects {}, lost cancel races {}, shield retreats {}",
        r.orders.posted,
        r.orders.filled,
        rate(r.orders.fill_rate_orders),
        r.orders.requotes,
        r.orders.cancels,
        r.orders.post_only_rejects,
        r.orders.lost_cancel_races,
        r.orders.shield_retreats
    );
    let _ = writeln!(
        out,
        "Queue       {} fills reached through the queue, {} through the price, {} by the book moving through; median wait {}",
        r.queue.queue_fills,
        r.queue.through_fills,
        r.queue.book_through_fills,
        r.queue.median_wait_ms.map_or("-".into(), seconds)
    );
    let _ = writeln!(
        out,
        "Result      net {} after {} of fees ({}); gross {}; max drawdown {}; {} bought, {} sold, {} traded; position {:+.5} ({})",
        signed_usd(r.pnl.net_usd),
        usd(r.fees.total_usd),
        bps(r.pnl.net_bps_of_volume),
        signed_usd(r.pnl.gross_usd),
        usd(r.pnl.max_drawdown_usd),
        r.pnl.buys,
        r.pnl.sells,
        usd(r.pnl.volume_usd),
        r.pnl.position,
        signed_usd(r.pnl.position_usd)
    );
    let _ = writeln!(
        out,
        "Markout     +5 s {} ({}), +30 s {} ({})   (+ = the price moved the way of the fill)",
        bps(r.markout_5s.bps),
        signed_usd(r.markout_5s.usd),
        bps(r.markout_30s.bps),
        signed_usd(r.markout_30s.usd)
    );
    // the notes that belong to this result: the queue model it ran with, and how a fill is modelled
    let _ = writeln!(out, "Model       {}", r.queue_model_note);
    let _ = writeln!(out, "Fill model  {}", r.fill_model_note);
    for note in &r.notes {
        let _ = writeln!(out, "Note        {note}");
    }
    if table_rows > 0 && !r.fills.is_empty() {
        let _ = writeln!(out);
        let _ = writeln!(
            out,
            "{:<8} {:<4} {:>12} {:>12} {:>9} {:>8} {:>12} {:>11} {:>11}",
            "time", "side", "price", "size", "fee $", "wait", "how", "+5 s bps", "+30 s bps"
        );
        let start = r.from_ms;
        for fill in r.fills.iter().take(table_rows) {
            let _ = writeln!(
                out,
                "{:<8} {:<4} {:>12} {:>12} {:>9.4} {:>8} {:>12} {:>11} {:>11}",
                format!("+{:.1}s", fill.t_ms.saturating_sub(start) as f64 / 1_000.0),
                fill.side,
                fill.px,
                fill.sz,
                fill.fee_usd,
                seconds(fill.wait_ms),
                fill.kind,
                fill.m5_bps.map_or("-".into(), |v| format!("{v:+.2}")),
                fill.m30_bps.map_or("-".into(), |v| format!("{v:+.2}")),
            );
        }
        if r.fills_total as usize > table_rows.min(r.fills.len()) {
            let _ = writeln!(
                out,
                "... {} more fills (--json lists up to {})",
                r.fills_total as usize - table_rows.min(r.fills.len()),
                r.fills.len()
            );
        }
    }
    out
}

// ---- the recorder ----

fn failure(network: Network, what: &str, error: &hl_core::Error) -> anyhow::Error {
    let advice = match error {
        hl_core::Error::Http(_) => format!("Check the internet connection (a VPN, a firewall, a proxy) and that {} can be reached, then run the command again.", network.api_url()),
        hl_core::Error::RateLimited => "Wait a minute, then run the command again.".to_string(),
        _ => "Run the command again; if it repeats, look for a newer KERF.".to_string(),
    };
    anyhow!("{what} failed on {network}: {error}. {advice}")
}

/// `kerf record --coin BTC --minutes 30`
pub async fn record(args: &RecordArgs, data_dir: &Path) -> Result<()> {
    if !(1..=l2rec::MAX_MINUTES).contains(&args.minutes) {
        bail!("--minutes is 1 to {}", l2rec::MAX_MINUTES);
    }
    let network = args.network;
    let wanted = args.coin.trim();
    if wanted.is_empty() {
        bail!("--coin names the market to record, like BTC");
    }
    let client =
        HlClient::new(network).map_err(|e| failure(network, "setting up the connection", &e))?;
    let featured = wanted
        .split_once(':')
        .map(|(dex, _)| vec![dex.to_string()])
        .unwrap_or_default();
    let universe = hip3::discover(
        &client,
        &DiscoverOptions {
            featured_dexs: featured,
            load_all_up_to: 16,
            user: None,
        },
    )
    .await
    .map_err(|e| failure(network, "reading the list of markets", &e))?;
    let mut found = universe.get(wanted).filter(|m| !m.is_delisted).cloned();
    if found.is_none() {
        if let Ok(spot) = hl_core::spot::discover_spot(&client, &universe.user_fees).await {
            found = spot
                .into_iter()
                .find(|m| m.coin == wanted || m.name.eq_ignore_ascii_case(wanted));
        }
    }
    let market = found.ok_or_else(|| {
        anyhow!("{wanted} is not a market on {network}: use a name as `kerf scan` prints it (BTC, xyz:NVDA, HYPE/USDC)")
    })?;
    let header = l2rec::header_of(&l2rec::Market {
        coin: &market.coin,
        network: &network.to_string(),
        source: "cli",
        asset_id: market.asset_id,
        sz_decimals: market.sz_decimals,
        spot: market.is_spot(),
        growth_mode: market.growth_mode,
        maker_fee: market.fees.maker,
        taker_fee: market.fees.taker,
        reference: false,
    });
    let mut recorder = L2Recorder::new();
    let started = now_ms();
    let limits = Limits::default();
    let path = match &args.out {
        Some(out) => recorder
            .start_to(out, header, args.minutes, limits, started)
            .map(|_| out.clone()),
        None => recorder.start(
            &data_dir.join(l2rec::SUBDIR),
            header,
            args.minutes,
            limits,
            started,
        ),
    }
    .map_err(|e| anyhow!(e))?;
    println!(
        "recording {} on {network} for {} minutes into {}",
        market.coin,
        args.minutes,
        path.display()
    );
    println!("(public market data only: no account, no key; Ctrl+C ends it early and keeps what was recorded)");

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let ws = WsClient::spawn(network.ws_url(), move |message| {
        let _ = tx.send(message);
    })
    .map_err(|e| failure(network, "opening the market data stream", &e))?;
    // what the desk follows a market with: the book, its best prices (faster) and the prints
    ws.subscribe(Subscription::L2 {
        coin: market.coin.clone(),
        n_sig_figs: None,
    });
    ws.subscribe(Subscription::Bbo {
        coin: market.coin.clone(),
    });
    ws.subscribe(Subscription::Trades {
        coin: market.coin.clone(),
    });
    let mut every_250 = tokio::time::interval(Duration::from_millis(250));
    let mut every_10s = tokio::time::interval(Duration::from_secs(10));
    every_10s.tick().await;
    let reason = loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                recorder.stop("stopped", now_ms());
                break "stopped".to_string();
            }
            _ = every_250.tick() => {
                if let Some(why) = recorder.tick(now_ms()) {
                    break why;
                }
            }
            _ = every_10s.tick() => {
                let s = recorder.status(now_ms());
                println!(
                    "  {} of {}: {} book updates, {} trades, {} KB, {} dropped",
                    seconds(s.elapsed_ms),
                    seconds(s.max_ms),
                    s.books,
                    s.trades,
                    s.bytes / 1024,
                    s.dropped
                );
                if s.books == 0 && s.elapsed_ms > 20_000 {
                    println!("  nothing recorded yet: is {} quiet, or is the connection blocked?", market.coin);
                }
            }
            message = rx.recv() => {
                let Some(message) = message else { break "the stream ended".to_string() };
                let now = now_ms();
                match message.event {
                    WsEvent::Connected => recorder.on_connection(true, now),
                    WsEvent::Disconnected(_) => recorder.on_connection(false, now),
                    WsEvent::Book(book) if book.coin == market.coin => recorder.on_book(&book, now),
                    WsEvent::Trades(trades) => {
                        for trade in &trades {
                            recorder.on_trade(trade, now);
                        }
                    }
                    _ => {}
                }
            }
        }
    };
    if recorder.is_on() {
        recorder.stop(&reason, now_ms());
    }
    recorder.wait();
    let status = recorder.status(now_ms());
    if let Some(error) = &status.error {
        bail!("{error}");
    }
    let summary = recorder.summary().unwrap_or_default();
    println!(
        "done ({reason}): {} book updates, {} trades, {} dropped, {} KB in {}",
        summary.books,
        summary.trades,
        summary.dropped,
        status.bytes / 1024,
        path.display()
    );
    println!("replay it with: kerf replay \"{}\"", path.display());
    Ok(())
}

#[cfg(test)]
#[path = "l2cli_tests.rs"]
mod tests;
