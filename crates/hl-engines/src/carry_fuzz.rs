// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Randomized invariant test of the Cash & Carry mode: the pairs harness with a spot leg A. The
//! simulated exchange keeps the fee of a spot buy in the token bought (and reports it in the
//! token, in dollars, or not at all), refuses reduce-only spot orders and spot sells beyond the
//! free balance; the user also flattens keeping the spot, during the episode and at its end. Some
//! episodes refuse the perp hedge for good: hard refusals (margin, size, asset), no liquidity for
//! it, windows where the perp book has no bid or the hedge is held back locally; and some refuse
//! spot sales or take the bids off the spot book for a while, so that the unwind after a refused
//! hedge fails too.
//!
//! Checked after every engine call, on top of the pairs invariants: the spot position never goes
//! below zero, in the engine's books or on the exchange; no spot order is reduce-only; no spot
//! sell is larger than what the pair holds, and there is none at all once FLATTEN ALL kept the
//! spot; the perp short never exceeds the gross spot bought by more than one lot; each passive
//! leg and each kind of IOC of the pair has at most one request in flight; the spot is left as
//! dust only when its whole lots are worth less than $10 at the bid; in every state, through every
//! close, the perp short never exceeds the spot still held plus the fees taken in the token and a
//! lot (unless it is dust), and a failed close gives the exact dollars left unhedged. After a
//! refused hedge the unwind ends either Reverted, flat up to dust (also on the exchange, at the
//! end) with a note for the host, or Failed with a note giving the exact dollars left unhedged
//! (never $0 while tokens are held), and never stays stuck.
//!
//! Environment: FUZZ_SCALE (multiplies the 100,000 steps of the default run; FUZZ_STEPS sets
//! the base), FUZZ_SEED, FUZZ_LATE_FILLS_ONLY, FUZZ_STRICT, FUZZ_REPLAY=<seed> (one carry episode
//! with a full trace).

use super::*;

/// (spot leg, its mid, perp leg, its mid): listed pairs at real prices and lot sizes, the perp a
/// little off the spot. USOL trades in 0.001 against SOL's 0.01.
fn carry_markets() -> Vec<(MarketSpec, f64, MarketSpec, f64)> {
    let spot = |coin: &str, asset_id: u32, sz_decimals: u32| MarketSpec {
        coin: coin.into(),
        asset_id,
        sz_decimals,
        taker_fee: 0.0007,
        maker_fee: 0.0004,
        spot: true,
    };
    let perp = |coin: &str, asset_id: u32, sz_decimals: u32| MarketSpec {
        coin: coin.into(),
        asset_id,
        sz_decimals,
        taker_fee: 0.00045,
        maker_fee: 0.00015,
        spot: false,
    };
    vec![
        (spot("@107", 10_107, 2), 60.54, perp("HYPE", 159, 2), 60.6),
        (
            spot("@142", 10_142, 5),
            60_550.0,
            perp("BTC", 0, 5),
            60_590.0,
        ),
        (spot("@151", 10_151, 4), 2_025.4, perp("ETH", 1, 4), 2_026.1),
        (spot("@156", 10_156, 3), 151.25, perp("SOL", 5, 2), 151.3),
        (
            spot("@188", 10_188, 0),
            0.0026373,
            perp("PUMP", 202, 0),
            0.002641,
        ),
        (
            spot("PURR/USDC", 10_000, 0),
            0.070469,
            perp("PURR", 152, 0),
            0.07051,
        ),
    ]
}

/// The request lane of a command: the entry chase, the passive close, and each kind of IOC of
/// the pair itself (hedge, close of leg B, taker close of leg A, told apart by the leg tag of
/// their client order id).
pub(super) fn lane(cmd: &ExecCmd) -> u8 {
    match cmd.req_id() {
        id if id < CLOSE_REQ_BASE => 0,
        id if id < OWN_REQ_BASE => 1,
        _ => match cmd {
            ExecCmd::Place { cloid, .. } => {
                crate::parse_cloid(cloid).map_or(u8::MAX, |(_, leg, _)| 2 + leg)
            }
            _ => u8::MAX,
        },
    }
}

/// What the carry checks remember from one engine call to the next.
#[derive(Default)]
pub(super) struct Watch {
    /// the lane of every request still unanswered
    lanes: HashMap<u64, u8>,
    /// the spot leg was dust after the previous call
    dust: bool,
    /// the pair's state after the previous call
    state: Option<PairState>,
    /// unwinds after a refused hedge that ended Failed
    pub(super) unwind_failures: u64,
}

impl Watch {
    pub(super) fn answered(&mut self, req_id: u64) {
        self.lanes.remove(&req_id);
    }

    /// The carry invariants after one engine call that returned `cmds` (see the module notes).
    pub(super) fn check(
        &mut self,
        p: &PairsEngine,
        ex: &FzEx,
        cmds: &[ExecCmd],
    ) -> Vec<(&'static str, String)> {
        let mut problems = Vec::new();
        for cmd in cmds {
            let lane = lane(cmd);
            if self.lanes.values().any(|l| *l == lane) {
                problems.push((
                    "two requests in flight on one lane",
                    format!("{cmd:?} while {:?} unanswered", self.lanes),
                ));
            }
            self.lanes.insert(cmd.req_id(), lane);
            let spot_sell = match cmd {
                ExecCmd::Place {
                    coin,
                    is_buy: false,
                    sz,
                    ..
                }
                | ExecCmd::Modify {
                    coin,
                    is_buy: false,
                    sz,
                    ..
                } if *coin == p.cfg.leg_a => Some(*sz),
                _ => None,
            };
            if let Some(sz) = spot_sell {
                if sz > p.a.pos {
                    problems.push((
                        "spot sell larger than what the pair holds",
                        format!("{cmd:?} holding {}", p.a.pos),
                    ));
                }
                if p.keep_spot {
                    problems.push(("spot sold after FLATTEN ALL kept it", format!("{cmd:?}")));
                }
            }
        }
        if p.a.pos < Decimal::ZERO || ex.pos[0] < Decimal::ZERO {
            problems.push((
                "spot position below zero",
                format!("engine {} exchange {}", p.a.pos, ex.pos[0]),
            ));
        }
        let lot = px::lot(p.a.spec.sz_decimals.min(p.b.spec.sz_decimals));
        if -ex.pos[1] > ex.bought[0] + lot {
            problems.push((
                "perp short beyond the gross spot bought",
                format!("short {} bought {}", -ex.pos[1], ex.bought[0]),
            ));
        }
        // the spot is given up as dust only when its whole lots are worth less than $10 at the bid
        let sellable = px::round_sz(p.a.pos.max(Decimal::ZERO), p.a.spec.sz_decimals);
        let worth_ten =
            p.a.bid
                .is_some_and(|bid| sellable * bid >= px::from_f64(MIN_ORDER_NOTIONAL));
        if p.a.dust && !self.dust && worth_ten {
            problems.push((
                "spot left as dust while worth $10 at the bid",
                format!("{sellable} at {:?}", p.a.bid),
            ));
        }
        self.dust = p.a.dust;
        // No close (a user's, the Funding Guard's, TP / SL, the unwind after a refused hedge) ever
        // sells the spot below the perp short still open, and no hedge shorts more than was bought:
        // the short never exceeds the spot still held plus what the buys' fees took aside, unless
        // it is dust the exchange would not close.
        let reverting = p.reverting.is_some() && !p.keep_spot;
        if !p.b.dust && -ex.pos[1] > ex.pos[0] + ex.fee_kept[0] + lot {
            problems.push((
                "perp short larger than the spot held",
                format!(
                    "state {:?} short {} spot {} fees {}",
                    p.state, -ex.pos[1], ex.pos[0], ex.fee_kept[0]
                ),
            ));
        }
        // How an unwind ends: Reverted, flat, telling the host; or Failed, telling the host the
        // exact dollars left unhedged.
        if self.state != Some(p.state) {
            let note = p
                .notes
                .last()
                .filter(|n| n.t_ms == p.finished_ms.unwrap_or(u64::MAX));
            match p.state {
                PairState::Reverted => {
                    if !note.is_some_and(|n| {
                        n.kind == "reverted"
                            && n.text
                                .starts_with("hedge refused: spot sold back, pair reverted, net ")
                    }) {
                        problems
                            .push(("reverted without a note for the host", format!("{note:?}")));
                    }
                    if !(p.a.is_flat() && p.b.is_flat()) {
                        problems.push((
                            "reverted while a leg still holds a position",
                            format!("A {} B {}", p.a.pos, p.b.pos),
                        ));
                    }
                }
                PairState::Failed if reverting => {
                    self.unwind_failures += 1;
                    let unhedged = p.unhedged_usd();
                    let exact = format!("{} unhedged", usd(unhedged));
                    if !note.is_some_and(|n| n.kind == "failed" && n.text.contains(&exact)) {
                        problems.push((
                            "unwind failed without a note giving the exact unhedged dollars",
                            format!("{exact} / {note:?}"),
                        ));
                    }
                    if unhedged == 0.0 && !(p.a.pos + p.b.pos).is_zero() {
                        problems.push((
                            "unhedged shown as $0 while tokens are held",
                            format!("A {} B {}", p.a.pos, p.b.pos),
                        ));
                    }
                    if p.reason.contains("below the $10 minimum") && worth_ten {
                        problems.push((
                            "unwind gave up a spot worth $10 at the bid",
                            format!("{sellable} at {:?}", p.a.bid),
                        ));
                    }
                }
                // a carry fails from OPENING / OPEN only with nothing bought: a refused hedge sells
                // the spot back first
                PairState::Failed
                    if matches!(self.state, Some(PairState::Opening | PairState::Open))
                        && p.a.pos > Decimal::ZERO =>
                {
                    problems.push((
                        "a refused hedge left the spot held instead of selling it back",
                        p.reason.clone(),
                    ));
                }
                // a close that failed tells the host the exact gap it leaves
                PairState::Failed if p.holds_position() => {
                    let exact = format!("{} unhedged", usd(p.unhedged_usd()));
                    if !note.is_some_and(|n| n.kind == "failed" && n.text.contains(&exact)) {
                        problems.push((
                            "close failed without a note giving the exact unhedged dollars",
                            format!("{exact} / {note:?}"),
                        ));
                    }
                }
                PairState::Closed if reverting => problems.push((
                    "an unwind ended Closed instead of Reverted",
                    p.reason.clone(),
                )),
                _ => {}
            }
            self.state = Some(p.state);
        }
        problems
    }
}

fn carry_episode(seed: u64, id: u32, env: FzEnv, st: &mut FzStats, max_steps: u64) {
    let mut rng = FzRng(seed);
    let markets = carry_markets();
    let (spec_a, mid_a, spec_b, mid_b) =
        markets[rng.range(0, markets.len() as u64 - 1) as usize].clone();
    let stamp = hl_core::builder::FeeStamp::published(hl_core::builder::FeeTier::Standard);
    // now and then a spot short, which the constructor must refuse
    let spot_short = rng.chance(0.03);
    let cfg = PairConfig {
        kind: PairKind::Carry,
        entry: crate::pairs_engine::PairEntry::Passive,
        leg_a: spec_a.coin.clone(),
        leg_b: spec_b.coin.clone(),
        long_spread: !spot_short,
        usd_per_leg: rng.uni(12.0, 3_000.0),
        // a carry ignores it
        beta: rng.uni(0.3, 2.0),
        tp_pct: rng.chance(0.3).then(|| rng.uni(0.2, 2.0)),
        sl_pct: rng.chance(0.3).then(|| rng.uni(0.2, 2.0)),
        trigger_confirm_ms: rng.range(0, 1_500),
        // now and then as wide as the desk allows, so retries run into MAX_SLIPPAGE_BPS
        hedge_slippage_bps: if rng.chance(0.1) {
            rng.uni(300.0, 500.0)
        } else {
            rng.uni(2.0, 60.0)
        },
        offset_ticks: rng.range(0, 3) as i32 - 1,
        max_chase_bps: rng.uni(10.0, 300.0),
        slice_usd: rng.chance(0.4).then(|| rng.uni(5.0, 600.0)),
        fee_a: stamp,
        fee_b: stamp,
        reprice_mode: if rng.chance(0.5) {
            RepriceMode::Modify
        } else {
            RepriceMode::CancelReplace
        },
        close_mode: if rng.chance(0.5) {
            CloseMode::Taker
        } else {
            CloseMode::Maker
        },
        maker_close_timeout_ms: rng.range(3_000, 30_000),
        shield_enabled: rng.chance(0.5),
        funding_guard: rng.chance(0.3).then(|| FundingGuardConfig {
            min_net_apr_pct: rng.uni(-5.0, 5.0),
            sustain_ms: rng.range(1_000, 60_000),
        }),
    };
    let mut ex = fz_exchange(seed, env, [&spec_a, &spec_b], [mid_a, mid_b], &mut rng);
    // Hedges refused for good: hard refusals, a perp without liquidity for them, windows without a
    // perp bid or with hedges held back locally; and spot sales refused, so an unwind fails too.
    if rng.chance(0.25) {
        ex.p_hedge_refuse = rng.uni(0.02, 0.5);
    }
    if rng.chance(0.1) {
        ex.p_hedge_dry = rng.uni(0.6, 0.95);
    }
    if rng.chance(0.25) {
        ex.p_no_bid_window = rng.uni(0.0005, 0.004);
    }
    if rng.chance(0.1) {
        ex.p_blocked_window = rng.uni(0.0005, 0.004);
    }
    if rng.chance(0.08) {
        ex.p_spot_sell_refuse = rng.uni(0.3, 1.0);
    }
    let book_a = ex.make_book(0, false);
    let book_b = ex.make_book(1, false);
    let (book_mid_a, book_mid_b) = (book_a.mid().unwrap_or(mid_a), book_b.mid().unwrap_or(mid_b));
    let p = match PairsEngine::new(id, cfg, spec_a, spec_b, book_mid_a, book_mid_b, ex.now) {
        Ok(_) if spot_short => {
            st.bad("a spot short was accepted", format!("seed {seed:#x}"));
            return;
        }
        Ok(p) => p,
        Err(_) => {
            st.refused += 1;
            return;
        }
    };
    st.episodes += 1;
    // one base quantity on both legs, on the coarser lot, each leg worth $10, and no more than
    // the size asked for plus the rounding of `size_for_usd`
    let coarse = p.a.spec.sz_decimals.min(p.b.spec.sz_decimals);
    let (sz_a, sz_b) = (p.a.target_sz, p.b.target_sz);
    let usd = to_f64(sz_a) * book_mid_a;
    let worth_ten = usd >= MIN_ORDER_NOTIONAL && to_f64(sz_b) * book_mid_b >= MIN_ORDER_NOTIONAL;
    if sz_a != sz_b
        || px::round_sz(sz_a, coarse) != sz_a
        || !worth_ten
        || usd > p.cfg.usd_per_leg * crate::MAX_ROUND_UP + 1e-6
    {
        st.bad(
            "carry legs not sized on one base quantity",
            format!(
                "seed {seed:#x}: A {sz_a} B {sz_b} (${usd:.2} for ${:.2})",
                p.cfg.usd_per_leg
            ),
        );
    }
    play(ex, p, [book_a, book_b], seed, env, st, max_steps);
}

/// FUZZ_REPLAY=<seed>: one carry episode with a full trace (a no-op otherwise).
#[test]
fn fuzz_carry_replay() {
    let Some(seed) = env_u64("FUZZ_REPLAY") else {
        return;
    };
    let mut st = FzStats::default();
    carry_episode(
        seed,
        1,
        FzEnv {
            replay: true,
            ..fz_env()
        },
        &mut st,
        2_500,
    );
    for (kind, (count, detail)) in &st.violations {
        println!("VIOLATION x{count}: {kind}\n    first: {detail}\n");
    }
}

#[test]
fn fuzz_carry_keeps_its_invariants() {
    let target = env_u64("FUZZ_STEPS").unwrap_or(100_000) * crate::fuzz_tests::scale();
    let seed0 = env_u64("FUZZ_SEED").unwrap_or(0xCA44_0001);
    let env = fz_env();
    let mut st = FzStats::default();
    let mut episode = 0u64;
    let started = std::time::Instant::now();
    while st.steps < target {
        episode += 1;
        carry_episode(
            seed0.wrapping_add(episode.wrapping_mul(0x9E37_79B9)),
            (episode % 100_000) as u32 + 1,
            env,
            &mut st,
            2_500,
        );
    }
    println!(
        "carry fuzz: {} steps, {} engine calls, {} episodes ({} configs refused), {} closed ({} keeping the spot), {} reverted, {} failed, {} stuck; {} hedges ({} refused for good, {} windows without a bid, {} with hedges held back), {} unwinds failed, {} IOCs, {} ALOs, {} lost answers, {} spot sells refused for balance, {} re-closes after failure, {} late entry fills after a close, {} episodes with a maker-chase overfill; {:.1} s",
        st.steps,
        st.calls,
        st.episodes,
        st.refused,
        st.closed,
        st.kept_spot,
        st.reverted,
        st.failed,
        st.stuck,
        st.hedges,
        st.hedge_refusals,
        st.no_bid_windows,
        st.blocked_windows,
        st.unwind_failures,
        st.iocs,
        st.alos,
        st.transports,
        st.balance_refusals,
        st.recloses,
        st.late_fills_after_close,
        st.chase_overfills,
        started.elapsed().as_secs_f64()
    );
    for (kind, (count, detail)) in &st.violations {
        let seeds: Vec<String> = st
            .seeds
            .get(kind)
            .map(|v| v.iter().map(|s| format!("{s:#x}")).collect())
            .unwrap_or_default();
        println!(
            "VIOLATION x{count}: {kind}\n    seeds: {}\n    first: {detail}\n",
            seeds.join(" ")
        );
    }
    assert!(
        st.violations.is_empty(),
        "{} invariant(s) violated",
        st.violations.len()
    );
}
