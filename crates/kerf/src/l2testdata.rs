// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Recordings for the tests of the L2 modules: a random market on the exchange's own price grid,
//! written with the real encoder and writer.

use crate::l2fmt::{self, FileWriter, FrameEncoder, Header};
use hl_core::book::Level;
use rust_decimal::Decimal;
use std::path::{Path, PathBuf};

pub fn scratch(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "kerf-l2-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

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

/// One tick of BTC at 97,000 is 1.0, which is 10 price steps of 0.1.
pub const TICK: i64 = 10;
pub const START_MS: u64 = 1_700_000_000_000;

/// The header of the test recordings.
pub fn header() -> Header {
    Header {
        app: "kerf test".into(),
        market: "BTC".into(),
        network: "mainnet".into(),
        source: "test".into(),
        start_ms: START_MS,
        px_decimals: 1,
        sz_decimals: 5,
        tick_size: Header::step_text(1),
        lot_size: Header::step_text(5),
        levels: 20,
        maker_fee: 0.00015,
        taker_fee: 0.00045,
        streams: vec!["book".into(), "trades".into()],
        ..Header::default()
    }
}

/// A recording of `seconds` of a random market at `path`; `finish`: its end frame is written.
/// Answers the number of book updates it holds.
pub fn make(path: &Path, seed: u64, seconds: u64, finish: bool) -> usize {
    let header = header();
    let mut encoder = FrameEncoder::new(&header);
    let mut writer = FileWriter::create(path, &header).unwrap();
    let mut rng = Rng(seed | 1);
    let mut t = header.start_ms;
    let end = t + seconds * 1_000;
    let mut mid = 970_000i64;
    let mut depth = [300_000i64; 20];
    let mut tid = 1_000u64;
    let mut books = 0;
    let level = |px: i64, sz: i64| Level {
        px: Decimal::new(px, 1),
        sz: Decimal::new(sz, 5),
        n: 1,
    };
    while t < end {
        t += 100 + rng.below(250);
        match rng.below(10) {
            0 => mid += TICK,
            1 => mid -= TICK,
            _ => {}
        }
        for d in depth.iter_mut() {
            *d = (*d + rng.below(200_000) as i64 - 100_000).clamp(20_000, 900_000);
        }
        if rng.below(10) < 7 {
            let buy = rng.below(2) == 0;
            let sz = 100 + rng.below(40_000) as i64;
            tid += 1;
            let px = if buy { mid + TICK } else { mid - TICK };
            encoder.trade(t, Decimal::new(px, 1), Decimal::new(sz, 5), buy, tid);
        }
        let bids: Vec<Level> = (0..20)
            .map(|i| level(mid - (1 + i) * TICK, depth[i as usize]))
            .collect();
        let asks: Vec<Level> = (0..20)
            .map(|i| level(mid + (1 + i) * TICK, depth[i as usize]))
            .collect();
        encoder.book(t, &bids, &asks);
        books += 1;
        if encoder.len() >= l2fmt::FRAME_BYTES
            || (!encoder.is_empty() && t - encoder.first_ms() >= l2fmt::FRAME_MS)
        {
            let (raw, stats) = encoder.take().unwrap();
            writer.data(&raw, &stats).unwrap();
        }
    }
    if let Some((raw, stats)) = encoder.take() {
        writer.data(&raw, &stats).unwrap();
    }
    if finish {
        writer.finish("finished").unwrap();
    }
    books
}
