// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Replaying a recording file: the recording's header made into the market the replay trades on,
//! one run or the same tape at several latencies, and what a run tells besides its numbers (the
//! state of the file it read).

use crate::l2fmt::{FileTape, Header};
use hl_engines::l2lab::{self, Control, Market, Params, Report, RunError};
use serde::Serialize;
use std::path::Path;

/// The market the replay trades on, from the recording's header.
pub fn market_of(header: &Header) -> Market {
    Market {
        coin: header.market.clone(),
        asset_id: header.asset_id,
        sz_decimals: header.sz_decimals,
        px_decimals: header.px_decimals,
        spot: header.spot,
        growth_mode: header.growth_mode,
        maker_fee: header.maker_fee,
        taker_fee: header.taker_fee,
        levels: header.levels as usize,
    }
}

/// What the replay says of the file it read.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Source {
    pub name: String,
    pub market: String,
    pub network: String,
    pub start_ms: u64,
    pub px_decimals: u32,
    pub sz_decimals: u32,
    pub levels: u32,
    pub streams: Vec<String>,
    pub format_version: u32,
    /// the recording ended the way a finished one does
    pub complete: bool,
    /// what is wrong with it, when something is
    pub problem: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Replay {
    pub source: Source,
    pub report: Report,
}

fn name_of(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Runs `params` over the recording at `path`.
pub fn run_file(path: &Path, params: &Params, control: &mut dyn Control) -> Result<Replay, String> {
    let mut tape = FileTape::open(path)?;
    let market = market_of(tape.header());
    let outcome = l2lab::run(&market, params, &mut tape, control);
    let mut report = match outcome {
        Ok(report) => report,
        Err(RunError::Cancelled) => return Err("the replay was cancelled".into()),
        Err(RunError::Invalid(why)) => return Err(why),
    };
    let problem = tape.damage().map(str::to_string);
    if let Some(problem) = &problem {
        report.notes.insert(
            0,
            format!("{problem}: the replay covers what could be read"),
        );
    }
    let header = tape.header().clone();
    Ok(Replay {
        source: Source {
            name: name_of(path),
            market: header.market,
            network: header.network,
            start_ms: header.start_ms,
            px_decimals: header.px_decimals,
            sz_decimals: header.sz_decimals,
            levels: header.levels,
            streams: header.streams,
            format_version: header.schema_version,
            complete: tape.complete(),
            problem,
        },
        report,
    })
}

/// The same tape and settings at each of `latencies_ms`, one after the other; the progress the
/// control sees runs across all of them.
pub fn run_latencies(
    path: &Path,
    params: &Params,
    latencies_ms: &[u64],
    control: &mut dyn Control,
) -> Result<Vec<Replay>, String> {
    let total = latencies_ms.len().max(1) as f64;
    let mut out = Vec::new();
    for (i, latency) in latencies_ms.iter().enumerate() {
        let each = Params {
            latency_ms: *latency,
            ..params.clone()
        };
        let base = i as f64;
        let mut inner = |fraction: f64| control.report((base + fraction) / total);
        out.push(run_file(path, &each, &mut inner)?);
    }
    Ok(out)
}

#[cfg(test)]
#[path = "l2run_tests.rs"]
mod tests;
