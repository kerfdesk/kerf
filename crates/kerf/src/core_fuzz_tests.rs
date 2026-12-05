//! Fuzz tests of the trading core: tens of thousands of random requests with hostile parameters
//! (NaN, +-inf, zero, negative, huge, unknown markets, stale ids), mixed with degenerate market
//! data (one-sided, crossed and empty books, crashes and spikes, contexts full of NaN). The core
//! must not panic, every buffer must stay within its bound, and the invariants below must hold at
//! every step.

use super::*;
use hl_core::book::Level;
use hl_core::ws::{FastCtx, Trade};
use hl_engines::hip3_guard::{GuardConfig, WeekTime, WeekendMode};
use hl_engines::pairs_engine::FundingGuardConfig;
use hl_engines::passive_twap::SliceMode;
use hl_engines::position_protector::{ProtectConfig, ProtectMode};
use std::cell::RefCell;

/// Broken invariants: kind -> (count, first example).
type Violations = BTreeMap<String, (u64, String)>;

thread_local! {
    /// Set while a randomized run watches the wire (other tests are not observed).
    static WIRE: RefCell<Option<Violations>> = const { RefCell::new(None) };
}

fn violate(violations: &mut Violations, kind: &str, example: String) {
    violations.entry(kind.to_string()).or_insert((0, example)).0 += 1;
}

/// Called by `Core::exec` (tests only) for every command about to be signed.
pub(super) fn observe_wire(core: &Core, owner: Owner, cmd: &ExecCmd, action: &Action) {
    WIRE.with(|wire| {
        if let Some(violations) = wire.borrow_mut().as_mut() {
            check_wire(core, owner, cmd, action, violations);
        }
    });
}

/// What may reach the wire: every placement with its tier's builder fee; nothing that adds
/// exposure on a guard reduce-only market; no passive entry on a market the guard paused or whose
/// data is stale (for a pair: while either leg is); no placement by a finished engine.
fn check_wire(core: &Core, owner: Owner, cmd: &ExecCmd, action: &Action, v: &mut Violations) {
    let coin = cmd.coin();
    let placements = match cmd {
        ExecCmd::Place { .. } | ExecCmd::PlaceTrigger { .. } => 1,
        ExecCmd::PlaceBatch { orders, .. } => orders.len(),
        _ => 0,
    };
    if placements > 0 && core.builder.is_active() {
        let want = core.builder.tenths_bps_for(core.builder_tier(coin));
        let stamped = matches!(action, Action::Order { orders, builder: Some(b), .. } if b.f == want && orders.len() == placements);
        // An emergency close - a FLATTEN ALL round, a guard's close, a stop-loss - goes out bare
        // from its first attempt, and nothing else may: an order that could add exposure always
        // carries its tier's fee.
        let emergency = core.emergency_close(owner, cmd) && hl_core::builder::closes_only(action);
        let bare = matches!(action, Action::Order { orders, builder: None, .. } if orders.len() == placements);
        if emergency && !bare {
            violate(
                v,
                "emergency close sent with a builder code",
                format!("{} {coin}: {action:?}", owner.label()),
            );
        }
        if !emergency && !stamped {
            violate(
                v,
                "placement without its tier's builder fee",
                format!("{} {coin}: {action:?}", owner.label()),
            );
        }
    }
    if cmd.can_add_exposure() && core.reduce_only.contains(coin) {
        violate(
            v,
            "exposure added on a guard reduce-only market",
            format!("{} {cmd:?}", owner.label()),
        );
    }
    // Spot: nothing reduce-only, no stop, and no sell beyond the free tokens - the gate cuts a
    // taker sell down or refuses before anything is signed.
    if core.universe.get(coin).is_some_and(|m| m.is_spot()) {
        let reduce_only = match cmd {
            ExecCmd::Place { reduce_only, .. } | ExecCmd::Modify { reduce_only, .. } => {
                *reduce_only
            }
            ExecCmd::PlaceBatch { orders, .. } => orders.iter().any(|o| o.reduce_only),
            _ => false,
        };
        if reduce_only || matches!(cmd, ExecCmd::PlaceTrigger { .. }) {
            violate(
                v,
                "reduce-only order or stop sent on a spot market",
                format!("{} {cmd:?}", owner.label()),
            );
        }
        let selling = match cmd {
            ExecCmd::Place {
                is_buy: false, sz, ..
            } => Some((*sz, None)),
            ExecCmd::Modify {
                is_buy: false,
                sz,
                oid,
                ..
            } => Some((*sz, Some(*oid))),
            _ => None,
        };
        if let Some((sz, except)) = selling {
            let free = core.spot_free(coin, except).unwrap_or_default();
            if sz > free {
                violate(
                    v,
                    "spot sell beyond the free tokens (a short)",
                    format!("{} {cmd:?}, {free} free", owner.label()),
                );
            }
        }
    }
    let now = now_ms();
    // The stale set is refreshed once a second: count a market as stale when both agree.
    let held = |c: &str| {
        core.paused.contains(c) || (core.stale.contains(c) && core.staleness(c, now).is_some())
    };
    let entry = match cmd {
        ExecCmd::Place {
            tif: Tif::Alo | Tif::Gtc,
            reduce_only: false,
            cloid,
            ..
        }
        | ExecCmd::Modify {
            reduce_only: false,
            cloid,
            ..
        } => Some(*cloid),
        ExecCmd::PlaceBatch { orders, .. } => {
            orders.iter().find(|o| !o.reduce_only).map(|o| o.cloid)
        }
        _ => None,
    };
    if let Some(cloid) = entry {
        let leg = parse_cloid(&cloid).map(|(_, leg, _)| leg);
        match owner {
            Owner::Chase(_) | Owner::Ladder(_) if held(coin) => {
                violate(
                    v,
                    "passive entry on a stale or guard-held market",
                    format!("{} {cmd:?}", owner.label()),
                );
            }
            Owner::Pair(id)
                if leg == Some(hl_engines::pairs_engine::LEG_A_ENTRY)
                    && core
                        .pairs
                        .get(&id)
                        .is_some_and(|p| p.coins().iter().any(|c| held(c))) =>
            {
                violate(
                    v,
                    "pair entry while a leg is stale or guard-held",
                    format!("pair#{id} {cmd:?}"),
                );
            }
            Owner::Router(_) | Owner::Twap(_) if held(coin) => {
                violate(
                    v,
                    "routed entry on a stale or guard-held market",
                    format!("{} {cmd:?}", owner.label()),
                );
            }
            _ => {}
        }
    }
    // A routed task only ever orders on its own venues, each under that venue's id; its only
    // taker orders are the catch-up IOCs.
    if let (Owner::Router(_) | Owner::Twap(_), ExecCmd::Place { cloid, tif, .. }) =
        (owner, &with_tif(cmd))
    {
        let venue = parse_cloid(cloid).map(|(id, leg, _)| (id, leg));
        let known = venue.is_some_and(|(id, _)| {
            core.task_of_engine(id) == Some(owner)
                && core
                    .task_ref(owner)
                    .is_some_and(|t| t.venues().iter().any(|(vid, c)| *vid == id && *c == coin))
        });
        if !known {
            violate(
                v,
                "routed order outside its venues",
                format!("{} {cmd:?}", owner.label()),
            );
        }
        let taker = venue.is_some_and(|(_, leg)| leg == hl_engines::smart_router::LEG_TAKER);
        if (*tif == Tif::Ioc) != taker || matches!(tif, Tif::Gtc) {
            violate(
                v,
                "routed order with the wrong time in force",
                format!("{} {cmd:?}", owner.label()),
            );
        }
        if *tif == Tif::Ioc && held(coin) {
            violate(
                v,
                "catch-up on a stale or guard-held market",
                format!("{} {cmd:?}", owner.label()),
            );
        }
    }
    if placements > 0 || matches!(cmd, ExecCmd::Modify { .. }) {
        let finished = match owner {
            Owner::Chase(id) => core.chases.get(&id).is_none_or(|c| c.is_terminal()),
            Owner::Pair(id) => core.pairs.get(&id).is_none_or(|p| p.is_terminal()),
            Owner::Ladder(id) => core.ladders.get(&id).is_none_or(|l| l.is_terminal()),
            Owner::Router(_) | Owner::Twap(_) => {
                core.task_ref(owner).is_none_or(|t| t.is_terminal())
            }
            _ => false,
        };
        if finished {
            violate(
                v,
                "placement by a finished engine",
                format!("{} {cmd:?}", owner.label()),
            );
        }
    }
}

/// A modify is always post-only: lets one pattern read the time in force of both.
fn with_tif(cmd: &ExecCmd) -> ExecCmd {
    match cmd {
        ExecCmd::Modify {
            req_id,
            coin,
            asset,
            is_buy,
            px,
            sz,
            reduce_only,
            cloid,
            ..
        } => ExecCmd::Place {
            req_id: *req_id,
            coin: coin.clone(),
            asset: *asset,
            is_buy: *is_buy,
            px: *px,
            sz: *sz,
            tif: Tif::Alo,
            reduce_only: *reduce_only,
            cloid: *cloid,
        },
        other => other.clone(),
    }
}

/// Paper bookkeeping once the core drained its queue: each position equals the fills routed to
/// the engines (read from the session journal), and every resting order or stop of ours is
/// claimed by the engine that placed it (paper mode has no re-sync to cancel an orphan).
fn check_state(
    core: &Core,
    routed: &mut HashMap<String, f64>,
    last_tid: &mut u64,
    v: &mut Violations,
) {
    for record in core.fill_journal.iter().filter(|r| r.tid > *last_tid) {
        *routed.entry(record.coin.clone()).or_default() +=
            if record.is_buy { record.sz } else { -record.sz };
    }
    *last_tid = core
        .fill_journal
        .iter()
        .map(|r| r.tid)
        .max()
        .unwrap_or(0)
        .max(*last_tid);
    let coins: HashSet<String> = routed
        .keys()
        .cloned()
        .chain(core.paper.positions().keys().cloned())
        .collect();
    let spot = |coin: &str| core.universe.get(coin).is_some_and(|m| m.is_spot());
    for coin in coins {
        // a spot fill moves the wallet (less the fee taken in the token), never a position
        if spot(&coin) {
            if !core.paper.position(&coin).is_zero() {
                violate(v, "spot fill booked as a position", coin);
            }
            continue;
        }
        let held = to_f64(core.paper.position(&coin));
        let sum = routed.get(&coin).copied().unwrap_or(0.0);
        if (held - sum).abs() > 1e-6 * held.abs().max(1.0) {
            violate(
                v,
                "paper position != sum of the fills routed to the engines",
                format!("{coin}: paper {held}, routed {sum}"),
            );
            routed.insert(coin, held);
        }
    }
    // the spot wallet is never short: no token below zero, no hold above what is there
    let usdc = core.paper.spot_usdc();
    if usdc.total < Decimal::ZERO || usdc.hold > usdc.total {
        violate(v, "spot USDC short", format!("{usdc:?}"));
    }
    for (coin, balance) in core.paper.spot_tokens() {
        if balance.total < Decimal::ZERO || balance.hold > balance.total {
            violate(
                v,
                "spot wallet short (a spot short)",
                format!("{coin}: {balance:?}"),
            );
        }
    }
    if let Some(stop) = core.paper.triggers().find(|t| spot(&t.coin)) {
        violate(
            v,
            "stop resting on a spot market",
            format!("{} {}", stop.coin, stop.trigger_px),
        );
    }
    let resting = core
        .paper
        .orders()
        .map(|o| {
            (
                o.cloid,
                format!("oid {} {} {} @ {}", o.oid, o.coin, o.sz, o.px),
            )
        })
        .chain(core.paper.triggers().map(|t| {
            (
                t.cloid,
                format!("stop oid {} {} {} @ {}", t.oid, t.coin, t.sz, t.trigger_px),
            )
        }));
    for (cloid, text) in resting {
        if parse_cloid(&cloid).is_some_and(|(id, _, _)| id != 0 && !core.claims(id, &cloid)) {
            violate(
                v,
                "resting paper order that no engine claims",
                format!("{text} ({})", owner_of_cloid(Some(&cloid.to_hex()))),
            );
        }
    }
    // One budget per routed task: what its venues filled never exceeds its size, and what a TWAP
    // released never exceeds its total.
    for (id, router) in &core.routers {
        if router.filled() > router.budget() {
            violate(
                v,
                "split order filled more than its size",
                format!("split#{id}: {} of {}", router.filled(), router.budget()),
            );
        }
    }
    for (id, twap) in &core.twaps {
        if twap.filled() > twap.total_sz() || twap.released() > twap.total_sz() {
            violate(
                v,
                "TWAP beyond its size",
                format!(
                    "twap#{id}: filled {}, released {} of {}",
                    twap.filled(),
                    twap.released(),
                    twap.total_sz()
                ),
            );
        }
    }
    // A protector exists only for a market, and a stop move it waits on only for a protector.
    if core
        .protect_pending
        .keys()
        .any(|coin| !core.protectors.contains_key(coin))
    {
        violate(
            v,
            "stop move pending without its protector",
            format!("{:?}", core.protect_pending.keys().collect::<Vec<_>>()),
        );
    }
}

/// A line moved on the chart and accepted: the level is on the safe side of the price the move
/// was judged against, and every stop of the position moved there.
fn check_move(core: &Core, coin: &str, kind: MoveKind, answer: &Value, v: &mut Violations) {
    let Some(level) = answer["px"].as_str().and_then(|p| p.parse::<f64>().ok()) else {
        violate(
            v,
            "a move answered without its price",
            format!("{coin} {kind:?}: {answer}"),
        );
        return;
    };
    if kind == MoveKind::Limit {
        return;
    }
    let position = core.position_of(coin);
    let is_long = position > Decimal::ZERO;
    if position.is_zero() {
        violate(
            v,
            "a stop moved without a position",
            format!("{coin} {kind:?} -> {level}"),
        );
        return;
    }
    let mid = core.mid_of(coin).unwrap_or(0.0);
    let safe = match (kind, is_long) {
        (MoveKind::Sl, true) | (MoveKind::Tp, false) => level < mid,
        _ => level > mid,
    };
    if !safe {
        violate(
            v,
            "a chart level accepted on the wrong side of the price",
            format!("{coin} {kind:?} long={is_long} -> {level}, mid {mid}"),
        );
    }
    for bracket in core
        .brackets
        .values()
        .filter(|b| b.coin() == coin && b.is_active() && b.is_long() == is_long)
    {
        let cfg = bracket.config();
        let moved = match kind {
            MoveKind::Sl => cfg.stop_px == Some(level) && cfg.stop_pct.is_none(),
            _ => {
                cfg.tp_px.is_none_or(|tp| tp == level)
                    && (cfg.tp_px.is_some() || cfg.tp_pct.is_none())
            }
        };
        if !moved {
            violate(
                v,
                "a stop of the position not moved with the line",
                format!("{coin} {kind:?} -> {level}: {cfg:?}"),
            );
        }
    }
}

/// A protector only ever tightens: the stop it confirmed never goes back toward a loss. (A move by
/// hand to a looser level removes the protector, so its next instance starts over.)
fn check_protectors(core: &Core, seen: &mut HashMap<(String, u64), f64>, v: &mut Violations) {
    seen.retain(|(coin, started), _| {
        core.protectors
            .get(coin)
            .is_some_and(|p| p.snapshot().started_ms == *started)
    });
    for (coin, protector) in &core.protectors {
        let snapshot = protector.snapshot();
        let Some(stop) = snapshot.stop_px else {
            continue;
        };
        let key = (coin.clone(), snapshot.started_ms);
        if let Some(before) = seen.get(&key).copied() {
            let worse = if snapshot.is_long {
                stop < before - 1e-12
            } else {
                stop > before + 1e-12
            };
            if worse {
                violate(
                    v,
                    "a protector moved its stop back toward a loss",
                    format!("{coin}: {before} -> {stop}"),
                );
            }
        }
        seen.insert(key, stop);
    }
}

/// xorshift64*: deterministic, so a failure replays from its seed.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.next() % 100 < percent
    }
    fn flag(&mut self) -> bool {
        self.next() & 1 == 1
    }
}

const NUMBERS: [f64; 18] = [
    f64::NAN,
    f64::INFINITY,
    f64::NEG_INFINITY,
    0.0,
    -0.0,
    -1.0,
    1e-300,
    1e300,
    f64::MAX,
    f64::MIN_POSITIVE,
    0.5,
    5.0,
    10.0,
    25.0,
    100.0,
    1_000.0,
    50_000.0,
    2e9,
];

/// A number that is usually reasonable and often hostile.
fn number(rng: &mut Rng, sane: f64) -> f64 {
    if rng.chance(55) {
        sane * (0.5 + rng.below(1000) as f64 / 1000.0)
    } else {
        NUMBERS[rng.below(NUMBERS.len())]
    }
}

fn maybe(rng: &mut Rng, sane: f64) -> Option<f64> {
    rng.chance(70).then(|| number(rng, sane))
}

fn coin(rng: &mut Rng, coins: &[String]) -> String {
    match rng.below(20) {
        0 => String::new(),
        1 => "NOPE".into(),
        2 => "xyz:".into(),
        3 => "😀".repeat(40),
        _ => coins[rng.below(coins.len())].clone(),
    }
}

fn stop(rng: &mut Rng) -> Option<BracketConfig> {
    rng.chance(40).then(|| BracketConfig {
        stop_pct: maybe(rng, 2.0),
        stop_px: if rng.chance(30) {
            maybe(rng, 10.0)
        } else {
            None
        },
        tp_pct: maybe(rng, 3.0),
        tp_px: None,
        tp_ladder: if rng.chance(30) {
            let rungs = rng.below(6);
            (0..rungs)
                .map(|_| hl_engines::tp_ladder::TpRung {
                    px: if rng.flag() { maybe(rng, 12.0) } else { None },
                    pct: maybe(rng, 2.0),
                    share_pct: number(rng, 30.0),
                    done: false,
                })
                .collect()
        } else {
            Vec::new()
        },
    })
}

fn chase(rng: &mut Rng, coins: &[String]) -> ChaseParams {
    ChaseParams {
        coin: coin(rng, coins),
        is_buy: rng.flag(),
        usd: maybe(rng, 200.0),
        size: if rng.chance(25) {
            maybe(rng, 20.0)
        } else {
            None
        },
        offset_ticks: [i32::MIN, -6, -1, 0, 1, 3, 25, i32::MAX][rng.below(8)],
        max_chase_bps: number(rng, 50.0),
        slice_usd: if rng.chance(30) {
            maybe(rng, 50.0)
        } else {
            None
        },
        reduce_only: rng.chance(15),
        min_requote_ms: rng
            .chance(20)
            .then(|| [0, 1, 49, 500, u64::MAX][rng.below(5)]),
        shield_enabled: rng.chance(50).then(|| rng.flag()),
        exchange_stop: stop(rng),
        stealth: rng.flag(),
        split: rng.chance(15),
        zero_overfill: rng.chance(30),
        toxicity: None,
    }
}

fn twap(rng: &mut Rng, coins: &[String]) -> TwapParams {
    TwapParams {
        coin: coin(rng, coins),
        is_buy: rng.flag(),
        usd: maybe(rng, 400.0),
        size: if rng.chance(25) {
            maybe(rng, 20.0)
        } else {
            None
        },
        duration_min: if rng.chance(70) {
            [1.0, 2.0, 30.0, 1_440.0][rng.below(4)]
        } else {
            number(rng, 5.0)
        },
        slice_interval_s: if rng.chance(50) {
            maybe(rng, 10.0)
        } else {
            None
        },
        randomize: rng.flag(),
        price_guard: if rng.chance(30) {
            maybe(rng, 20.0)
        } else {
            None
        },
        mode: if rng.flag() {
            SliceMode::CatchUp
        } else {
            SliceMode::StrictPassive
        },
        max_spread_bps: if rng.chance(30) {
            maybe(rng, 30.0)
        } else {
            None
        },
        split: rng.chance(40),
        offset_ticks: [i32::MIN, -6, 0, 1, 25, i32::MAX][rng.below(6)],
        max_chase_bps: number(rng, 50.0),
        shield_enabled: rng.chance(50).then(|| rng.flag()),
        exchange_stop: stop(rng),
        adaptive: None,
    }
}

fn protect(rng: &mut Rng) -> Option<ProtectConfig> {
    let mode = if rng.flag() {
        ProtectMode::AutoBe {
            trigger_pct: number(rng, 0.3),
            offset_bps: if rng.flag() { maybe(rng, 5.0) } else { None },
            trigger_bps: None,
            after_tp1: false,
        }
    } else {
        ProtectMode::Trail {
            activate_pct: number(rng, 0.3),
            trail_pct: if rng.chance(60) {
                number(rng, 0.2)
            } else {
                0.0
            },
            min_step_bps: number(rng, 20.0),
            trail_bps: if rng.chance(30) {
                maybe(rng, 40.0)
            } else {
                None
            },
            trail_usd: if rng.chance(30) {
                maybe(rng, 0.05)
            } else {
                None
            },
            activate_px: if rng.chance(30) {
                maybe(rng, 10.0)
            } else {
                None
            },
        }
    };
    rng.chance(85).then(|| ProtectConfig {
        mode,
        cooldown_ms: [0, 3_000, u64::MAX][rng.below(3)],
    })
}

fn ladder(rng: &mut Rng, coins: &[String]) -> LadderParams {
    LadderParams {
        coin: coin(rng, coins),
        is_buy: rng.flag(),
        total_usd: number(rng, 600.0),
        orders: [0, 1, 2, 6, 50, 51, 1_000, u32::MAX][rng.below(8)],
        start_bps: number(rng, 10.0),
        end_bps: number(rng, 80.0),
        start_px: if rng.chance(20) {
            maybe(rng, 10.0)
        } else {
            None
        },
        end_px: if rng.chance(20) {
            maybe(rng, 9.0)
        } else {
            None
        },
        profile: [
            Profile::Flat,
            Profile::Linear,
            Profile::Exponential,
            Profile::FrontLoaded,
        ][rng.below(4)],
        skew: number(rng, 3.0),
        tp_bps: maybe(rng, 20.0),
        exchange_stop: stop(rng),
        risk_usd: if rng.chance(30) {
            maybe(rng, 50.0)
        } else {
            None
        },
        limit: rng.flag(),
    }
}

fn pair(rng: &mut Rng, coins: &[String]) -> PairParams {
    PairParams {
        entry: hl_engines::pairs_engine::PairEntry::Passive,
        hedge: hl_engines::pair_stats::PairHedge::Beta,
        leg_a: coin(rng, coins),
        leg_b: coin(rng, coins),
        long_spread: rng.flag(),
        usd_per_leg: number(rng, 200.0),
        beta: number(rng, 1.0),
        tp_pct: maybe(rng, 0.5),
        sl_pct: maybe(rng, 0.5),
        hedge_slippage_bps: number(rng, 10.0),
        offset_ticks: [i32::MIN, 0, 2, i32::MAX][rng.below(4)],
        max_chase_bps: number(rng, 50.0),
        slice_usd: maybe(rng, 50.0),
        close_mode: rng.chance(50).then(|| {
            if rng.flag() {
                CloseMode::Maker
            } else {
                CloseMode::Taker
            }
        }),
        shield_enabled: rng.chance(50).then(|| rng.flag()),
        funding_guard: rng.chance(30).then(|| FundingGuardConfig {
            min_net_apr_pct: number(rng, 0.0),
            sustain_ms: [0, 59_999, 60_000, 900_000, u64::MAX][rng.below(5)],
        }),
        kind: if rng.chance(20) {
            PairKind::Carry
        } else {
            PairKind::Spread
        },
    }
}

fn guard_config(rng: &mut Rng) -> GuardConfig {
    let base = GuardConfig::default();
    let weekend_start = week_time(rng);
    GuardConfig {
        oracle_warn_pct: number(rng, base.oracle_warn_pct),
        oracle_trip_pct: number(rng, base.oracle_trip_pct),
        depth_window_pct: number(rng, base.depth_window_pct),
        depth_drop_pct: number(rng, base.depth_drop_pct),
        spread_mult: number(rng, base.spread_mult),
        spread_min_bps: number(rng, base.spread_min_bps),
        median_window: [0, 1, 300, 100_000][rng.below(4)],
        min_samples: [0, 1, 20, 1_000_000][rng.below(4)],
        recover_ms: [0, 1, 60_000, u64::MAX][rng.below(4)],
        auto_cancel: rng.flag(),
        protective_mode: rng.flag(),
        oracle_stop_pct: number(rng, base.oracle_stop_pct),
        cross_deployer: rng.flag(),
        cross_deployer_trip_pct: number(rng, base.cross_deployer_trip_pct),
        weekend_mode: [WeekendMode::Off, WeekendMode::On, WeekendMode::Auto][rng.below(3)],
        weekend_start,
        // now and then the same minute twice: an empty window, refused
        weekend_end: if rng.chance(10) {
            weekend_start
        } else {
            week_time(rng)
        },
    }
}

fn week_time(rng: &mut Rng) -> WeekTime {
    WeekTime::new(rng.below(7) as u8, rng.below(24) as u8, rng.below(60) as u8)
        .expect("a minute of the week")
}

/// Any request the desk, the CLI or an extension can send, with hostile parameters.
fn request(rng: &mut Rng, coins: &[String], core: &Core) -> ApiRequest {
    let id = rng.below(core.next_engine_id as usize + 4) as u32;
    let oid = core
        .orders_view()
        .first()
        .map(|o| o.oid)
        .filter(|_| rng.flag())
        .unwrap_or(rng.next() % 1_000);
    match rng.below(71) {
        69 => ApiRequest::MainnetLatch {
            open: rng.flag(),
            changed: rng.flag(),
        },
        70 => ApiRequest::AccountPreview {
            address: Address::from_hex(&format!("0x{:040x}", rng.below(4))).unwrap(),
        },
        61 => ApiRequest::LadderMove(LadderMoveParams {
            id,
            start_px: number(rng, 10.0),
            end_px: number(rng, 9.5),
        }),
        // Tilt Guard: mostly its view and soft settings, so the engines keep being reached; a
        // hard guard only with a long streak (the guard's own fuzz covers its locks)
        62 => {
            use hl_engines::tilt::{TiltConfig, TiltMode};
            if rng.chance(60) {
                ApiRequest::TiltView
            } else {
                let hard = rng.chance(20);
                ApiRequest::TiltConfig(TiltConfig {
                    mode: if hard {
                        TiltMode::Hard
                    } else if rng.flag() {
                        TiltMode::Soft
                    } else {
                        TiltMode::Off
                    },
                    daily_max_loss_usd: if hard { None } else { maybe(rng, 50.0) },
                    daily_max_loss_pct: if hard { None } else { maybe(rng, 5.0) },
                    max_consecutive_losses: Some(20 + rng.below(40) as u32),
                    revenge_multiplier: if hard { None } else { maybe(rng, 2.0) },
                    revenge_window_min: rng.below(2_000) as u32,
                    cooldown_min: rng.below(2_000) as u32,
                    day_start_utc_hour: rng.below(30) as u8,
                })
            }
        }
        63 => ApiRequest::ChaseExit(ChaseExitParams {
            coin: coin(rng, coins),
            fraction: number(rng, 0.5),
            max_chase_bps: maybe(rng, 100.0),
        }),
        64 => ApiRequest::MarketOrder(MarketOrderParams {
            coin: coin(rng, coins),
            is_buy: rng.flag(),
            usd: maybe(rng, 200.0),
            size: maybe(rng, 5.0),
            slippage_bps: maybe(rng, 50.0),
            reduce_only: rng.chance(30),
        }),
        65 => ApiRequest::CancelLast {
            coin: rng.flag().then(|| coin(rng, coins)),
        },
        66 => ApiRequest::XrayDossier(DossierParams {
            address: if rng.flag() {
                "0x00000000000000000000000000000000000a11ce".into()
            } else {
                coin(rng, coins)
            },
            refresh: rng.flag(),
        }),
        67 => ApiRequest::XrayAlertNext(AlertNextParams {
            address: if rng.chance(80) {
                format!("0x{:040x}", rng.below(4))
            } else {
                coin(rng, coins)
            },
            on: rng.flag(),
            label: coin(rng, coins),
        }),
        55 => {
            use hl_engines::rules::{Action, Match, Rule, Side, Trigger};
            let trigger = match rng.below(4) {
                0 => Trigger::ObiAbove {
                    value: number(rng, 0.3),
                },
                1 => Trigger::VpinAbove {
                    value: number(rng, 0.5),
                },
                2 => Trigger::PriceAbove {
                    px: number(rng, 10.0),
                },
                _ => Trigger::PriceBelow {
                    px: number(rng, 10.0),
                },
            };
            let action = if rng.flag() {
                Action::Alert { text: None }
            } else {
                Action::SmartMaker {
                    side: if rng.flag() { Side::Buy } else { Side::Sell },
                    usd: number(rng, 20.0),
                    offset_ticks: rng.below(30) as i32 - 5,
                    stop_pct: rng.flag().then(|| number(rng, 2.0)),
                    reduce_only: rng.flag(),
                }
            };
            ApiRequest::RulesSave(Box::new(Rule {
                id: if rng.chance(20) {
                    format!("r{}", rng.below(4))
                } else {
                    String::new()
                },
                name: "fuzz".into(),
                enabled: rng.chance(80),
                coin: coin(rng, coins),
                match_: if rng.flag() { Match::All } else { Match::Any },
                triggers: vec![trigger],
                actions: vec![action],
                cooldown_s: rng.below(5) as u64,
                max_fires_per_hour: 1 + rng.below(70) as u32,
                max_notional_usd: rng.chance(80).then(|| number(rng, 60.0)),
                live: rng.flag(),
            }))
        }
        56 => ApiRequest::RulesPause {
            paused: rng.chance(30),
        },
        57 => ApiRequest::RulesEnable {
            id: format!("r{}", rng.below(5)),
            enabled: rng.flag(),
        },
        58 => ApiRequest::RulesRemove {
            id: format!("r{}", rng.below(5)),
        },
        59 => ApiRequest::McpMarket {
            coin: coin(rng, coins),
            levels: rng.below(25),
        },
        60 => {
            if rng.flag() {
                ApiRequest::McpWhales {
                    coin: rng.flag().then(|| coin(rng, coins)),
                    limit: rng.below(120),
                    min_usd: number(rng, 1_000.0),
                }
            } else {
                ApiRequest::McpRisk
            }
        }
        0 => ApiRequest::Select {
            coin: coin(rng, coins),
        },
        1..=4 => ApiRequest::ChaseStart(chase(rng, coins)),
        5 => ApiRequest::ChaseCancel { id },
        6 | 7 => ApiRequest::LadderStart(ladder(rng, coins)),
        8 => ApiRequest::LadderPreview(ladder(rng, coins)),
        9 => ApiRequest::LadderPull { id },
        10 => ApiRequest::LadderCancel { id },
        11 => ApiRequest::RadarView(RadarFilter {
            class: [RadarClass::All, RadarClass::Hip3, RadarClass::Crypto][rng.below(3)],
            min_volume_usd: number(rng, 250_000.0),
        }),
        12 => ApiRequest::PairWatch(rng.chance(80).then(|| PairWatchParams {
            leg_a: coin(rng, coins),
            leg_b: coin(rng, coins),
            long_spread: rng.flag(),
            beta: number(rng, 1.0),
        })),
        13 => ApiRequest::Risk(RiskParams {
            coin: coin(rng, coins),
            is_buy: rng.flag(),
            risk_usd: number(rng, 50.0),
            stop_pct: number(rng, 2.0),
            leverage: maybe(rng, 5.0),
            maker: rng.flag(),
            leg_b: rng.chance(30).then(|| coin(rng, coins)),
            beta: maybe(rng, 1.0),
        }),
        14 => ApiRequest::CancelAll,
        15 => ApiRequest::FlattenAll {
            sell_spot: match rng.below(3) {
                0 => None,
                choice => Some(choice == 1),
            },
        },
        16 => ApiRequest::OneClickArm { on: rng.flag() },
        17 => ApiRequest::OneClickOrder {
            coin: coin(rng, coins),
            is_buy: rng.flag(),
            px: number(rng, 10.0),
            usd: number(rng, 100.0),
        },
        18 => ApiRequest::OneClickCancelLevel {
            coin: coin(rng, coins),
            px: number(rng, 10.0),
        },
        19 | 20 => ApiRequest::PairStart(pair(rng, coins)),
        21 => ApiRequest::PairClose {
            id,
            mode: rng.chance(50).then(|| {
                if rng.flag() {
                    CloseMode::Maker
                } else {
                    CloseMode::Taker
                }
            }),
        },
        22 => ApiRequest::Impact {
            coin: coin(rng, coins),
            is_buy: rng.flag(),
            usd: number(rng, 1_000.0),
        },
        23 => ApiRequest::GuardOracleStop {
            coin: coin(rng, coins),
            stop_px: maybe(rng, 10.0),
        },
        24 if rng.flag() => ApiRequest::GuardEdit(guard_config(rng)),
        24 => ApiRequest::GuardConfig(guard_config(rng)),
        25 => ApiRequest::GuardWatch {
            coin: coin(rng, coins),
            on: rng.chance(70),
        },
        26 => ApiRequest::GuardDrill {
            coin: coin(rng, coins),
        },
        27 => ApiRequest::CancelOrder {
            coin: coin(rng, coins),
            oid,
        },
        28 => ApiRequest::Flatten {
            coin: coin(rng, coins),
        },
        29 => ApiRequest::ClosePosition {
            coin: coin(rng, coins),
            fraction: number(rng, 0.5),
            maker: rng.flag(),
        },
        30 => ApiRequest::PositionStop {
            coin: coin(rng, coins),
            cfg: stop(rng).unwrap_or_default(),
        },
        31 => ApiRequest::Dismiss { id },
        32 => ApiRequest::SetLeverage {
            coin: coin(rng, coins),
            leverage: [0, 1, 3, 10, 20, 21, 1_000, u32::MAX][rng.below(8)],
            cross: rng.flag(),
        },
        33 => ApiRequest::BreakevenStop {
            coin: coin(rng, coins),
        },
        34 => ApiRequest::PaperDemo {
            coin: rng.chance(70).then(|| coin(rng, coins)),
        },
        // three desk connections (tabs), which also close
        35 if rng.chance(15) => ApiRequest::CandleSessionEnd(rng.below(3) as u64),
        35 => ApiRequest::CandleWatch {
            session: rng.below(3) as u64,
            watch: rng.chance(70).then(|| {
                (
                    coin(rng, coins),
                    Interval::ALL[rng.below(Interval::ALL.len())],
                )
            }),
        },
        36 => {
            let inner = match rng.below(5) {
                0 => ApiRequest::ChaseStart(chase(rng, coins)),
                1 => ApiRequest::LadderStart(ladder(rng, coins)),
                2 => ApiRequest::PairStart(pair(rng, coins)),
                3 => ApiRequest::ClosePosition {
                    coin: coin(rng, coins),
                    fraction: number(rng, 1.0),
                    maker: rng.flag(),
                },
                4 => ApiRequest::TwapStart(twap(rng, coins)),
                _ => ApiRequest::GuardWatch {
                    coin: coin(rng, coins),
                    on: rng.flag(),
                },
            };
            ApiRequest::Ext {
                label: "fuzz".into(),
                cap_usd: number(rng, 5_000.0),
                inner: Box::new(inner),
                source: rng.chance(50).then(|| "fuzz-bot".to_string()),
            }
        }
        37 => ApiRequest::Warm {
            coins: (0..rng.below(40)).map(|_| coin(rng, coins)).collect(),
        },
        38 => ApiRequest::ExtMarkets {
            coin: rng.chance(40).then(|| coin(rng, coins)),
            class: [RadarClass::All, RadarClass::Hip3, RadarClass::Crypto][rng.below(3)],
            kind: [MarketsKind::Perp, MarketsKind::Spot, MarketsKind::All][rng.below(3)],
        },
        39 => [
            ApiRequest::ExtRadar(RadarFilter::default()),
            ApiRequest::ExtState,
            ApiRequest::ExtScorecard,
        ][rng.below(3)]
        .clone_request(),
        40 => [
            ApiRequest::SessionCsv,
            ApiRequest::ActiveCount,
            ApiRequest::Diagnostics,
            ApiRequest::Resync,
        ][rng.below(4)]
        .clone_request(),
        41 => ApiRequest::StopAll,
        42 => ApiRequest::DrillReconnect {
            hold_ms: [0, 1, 500, u64::MAX][rng.below(4)],
        },
        43..=45 => ApiRequest::TwapStart(twap(rng, coins)),
        46 => ApiRequest::TwapPreview(twap(rng, coins)),
        47 => ApiRequest::TwapCancel { id },
        48 => ApiRequest::Venues {
            coin: coin(rng, coins),
            is_buy: rng.flag(),
            usd: number(rng, 1_000.0),
        },
        49 => ApiRequest::Protect {
            coin: coin(rng, coins),
            cfg: protect(rng),
        },
        50 => ApiRequest::SizePct {
            coin: coin(rng, coins),
            pct: number(rng, 25.0),
            leg_b: rng.chance(30).then(|| coin(rng, coins)),
            beta: maybe(rng, 1.0),
        },
        51 => ApiRequest::CancelMarket {
            coin: coin(rng, coins),
        },
        52..=54 => {
            let kind = [MoveKind::Sl, MoveKind::Tp, MoveKind::Limit][rng.below(3)];
            // mostly something that is there to move: a stop of a position, a resting limit order
            let there: Vec<(String, Option<u64>, Option<bool>)> = match kind {
                MoveKind::Limit => core
                    .orders_view()
                    .into_iter()
                    .filter(|o| o.trigger_px.is_none() && (o.owner == "manual" || rng.chance(10)))
                    .map(|o| (o.coin, Some(o.oid), Some(o.is_buy)))
                    .collect(),
                _ => core
                    .brackets
                    .values()
                    .filter(|b| b.is_active() && !b.position().is_zero())
                    .map(|b| (b.coin().to_string(), None, None))
                    .collect(),
            };
            let (coin, oid, side) = if !there.is_empty() && rng.chance(80) {
                there[rng.below(there.len())].clone()
            } else {
                (coin(rng, coins), Some(rng.next() % 1_000), None)
            };
            // near the market most of the time, so moves are accepted as well as refused; a limit
            // mostly away from the touch (a buy lower, a sell higher)
            let mid = core.mid_of(&coin).unwrap_or(10.0);
            let step = (rng.below(81) as f64 - 40.0) / 1000.0;
            let step = match side {
                Some(is_buy) if rng.chance(80) => {
                    if is_buy {
                        -step.abs() - 0.001
                    } else {
                        step.abs() + 0.001
                    }
                }
                _ => step,
            };
            let px = if rng.chance(90) {
                mid * (1.0 + step)
            } else {
                number(rng, mid)
            };
            let oid = if kind == MoveKind::Limit && rng.chance(97) {
                oid
            } else {
                None
            };
            ApiRequest::MoveOrder {
                coin,
                kind,
                px,
                oid,
            }
        }
        _ => ApiRequest::SetExtensions(Arc::new(ExtensionSet::default())),
    }
}

/// The handful of parameterless requests above, built afresh (requests are not `Clone`).
trait CloneRequest {
    fn clone_request(&self) -> ApiRequest;
}

impl CloneRequest for ApiRequest {
    fn clone_request(&self) -> ApiRequest {
        match self {
            ApiRequest::ExtRadar(filter) => ApiRequest::ExtRadar(*filter),
            ApiRequest::ExtState => ApiRequest::ExtState,
            ApiRequest::ExtScorecard => ApiRequest::ExtScorecard,
            ApiRequest::SessionCsv => ApiRequest::SessionCsv,
            ApiRequest::ActiveCount => ApiRequest::ActiveCount,
            ApiRequest::Diagnostics => ApiRequest::Diagnostics,
            _ => ApiRequest::Resync,
        }
    }
}

/// A book around `mid`, sometimes degenerate: one-sided, crossed, empty, absurd sizes.
fn book(rng: &mut Rng, coin: &str, mid: f64, step: u64) -> L2Book {
    let tick = (mid * 0.0001).max(1e-6);
    let level = |px: f64, sz: f64| Level {
        px: px::from_f64(px),
        sz: px::from_f64(sz),
        n: 1,
    };
    let size = |rng: &mut Rng| {
        if rng.chance(3) {
            [0.0, 1e-12, 1e15][rng.below(3)]
        } else {
            1.0 + rng.below(50) as f64
        }
    };
    let mut bids: Vec<Level> = (0..12)
        .map(|k| level(mid - tick * (k as f64 + 1.0), size(rng)))
        .collect();
    let mut asks: Vec<Level> = (0..12)
        .map(|k| level(mid + tick * (k as f64 + 1.0), size(rng)))
        .collect();
    match rng.below(40) {
        0 => bids.clear(),
        1 => asks.clear(),
        2 => {
            bids.clear();
            asks.clear();
        }
        3 => std::mem::swap(&mut bids, &mut asks), // crossed
        _ => {}
    }
    L2Book {
        coin: coin.to_string(),
        time_ms: step,
        bids,
        asks,
    }
}

fn ctx(rng: &mut Rng, mid: f64) -> AssetCtx {
    let odd = |rng: &mut Rng, sane: f64| {
        if rng.chance(8) {
            NUMBERS[rng.below(NUMBERS.len())]
        } else {
            sane
        }
    };
    let drift = 1.0 + (rng.below(41) as f64 - 20.0) / 1000.0;
    AssetCtx {
        mark_px: odd(rng, mid),
        oracle_px: odd(rng, mid * drift),
        mid_px: Some(odd(rng, mid)),
        funding: odd(rng, 0.00001),
        open_interest: odd(rng, 10_000.0),
        day_ntl_vlm: odd(rng, 5_000_000.0),
        prev_day_px: odd(rng, mid),
        premium: Some(odd(rng, 0.0001)),
        impact_bid: Some(odd(rng, mid * 0.999)),
        impact_ask: Some(odd(rng, mid * 1.001)),
    }
}

/// One seed by default; `KERF_FUZZ_SEEDS=8 KERF_FUZZ_STEPS=100000` for a long run.
#[test]
fn random_api_sequences_stay_bounded() {
    let seeds: u64 = std::env::var("KERF_FUZZ_SEEDS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1);
    let steps: u64 = std::env::var("KERF_FUZZ_STEPS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(24_000);
    for seed in 0..seeds {
        fuzz_run(
            0x5EED_CAFE ^ seed.wrapping_mul(0x9E37_79B9_7F4A_7C15),
            steps,
        );
    }
}

fn fuzz_run(seed: u64, steps: u64) {
    let (mut core, mut rx, mut ui) = offline_core(12);
    // Other deployers of two of the HIP-3 contracts, so a split and the venue advisor have
    // something to choose from (their prices walk apart like any market's: sometimes the same
    // unit, sometimes not).
    let mut markets = core.universe.markets.clone();
    for (base, dex, index) in [(1, "io", 2), (1, "km", 3), (3, "io", 2)] {
        let listing = markets[base].clone();
        let symbol = listing
            .coin
            .split_once(':')
            .map_or("", |(_, symbol)| symbol)
            .to_string();
        markets.push(hip3::Market {
            coin: format!("{dex}:{symbol}"),
            dex: dex.into(),
            dex_index: index,
            asset_id: 100_000 + index * 10_000 + base as u32,
            growth_mode: index == 3,
            ..listing
        });
    }
    // A spot pair trading the first perp's token, linked to it for Cash & Carry.
    let perp = markets[0].clone();
    let perp_ctx = perp.ctx.unwrap_or_default();
    let spot = hip3::Market {
        coin: "@1".into(),
        kind: hip3::MarketKind::Spot,
        name: format!("{}/USDC", perp.coin),
        base: perp.coin.clone(),
        quote: "USDC".into(),
        dex: hl_core::spot::SPOT_DEX.into(),
        dex_index: 0,
        index_in_meta: 1,
        asset_id: hl_core::spot::spot_asset_id(1),
        max_leverage: 1,
        is_hip3: false,
        growth_mode: false,
        fees: hip3::FeeRates {
            taker: 0.0007,
            maker: 0.0004,
        },
        ctx: Some(AssetCtx::spot(
            perp_ctx.mark_px,
            perp_ctx.mid_px,
            perp_ctx.day_ntl_vlm,
            perp_ctx.prev_day_px,
        )),
        ..perp
    };
    core.universe = Universe::from_markets(markets);
    core.universe.add_spot(vec![spot]);
    core.rebuild_radar();
    // A builder address, so every placement must carry its tier's fee on the wire.
    core.builder = BuilderConfig::new(
        Address::from_hex("0x8c967E73E7B15087c42A10D344cFf4c96D877f1D").unwrap(),
    );
    WIRE.with(|wire| *wire.borrow_mut() = Some(Violations::new()));
    let mut state_violations = Violations::new();
    let (mut routed, mut last_tid) = (HashMap::new(), 0u64);
    let coins: Vec<String> = core
        .universe
        .markets
        .iter()
        .map(|m| m.coin.clone())
        .collect();
    let mut mids: HashMap<String, f64> = core
        .universe
        .markets
        .iter()
        .map(|m| (m.coin.clone(), m.ctx.map(|c| c.mark_px).unwrap_or(10.0)))
        .collect();
    let mut rng = Rng(seed.max(1));
    // the weekend clock's own generator: the rest of the run draws what it drew before
    let mut clock = Rng(seed.rotate_left(17).max(1));
    let mut tid = 1u64;
    let mut protected = HashMap::new();
    // chart moves accepted / refused: the run has to exercise both
    let mut moves = (0u64, 0u64);
    let mut refusals: BTreeMap<String, u64> = BTreeMap::new();
    // Diagnostic (off unless asked for): the whole process stalls for KERF_FUZZ_STALL_MS every
    // KERF_FUZZ_STALL_EVERY steps, as it does on a machine that is busy with something else.
    // The run reads the real clock, so a stall is five seconds without market data to the core.
    let stall_ms: u64 = std::env::var("KERF_FUZZ_STALL_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let stall_every: u64 = std::env::var("KERF_FUZZ_STALL_EVERY")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4_000);
    for step in 0..steps {
        if stall_ms > 0 && stall_every > 0 && step % stall_every == stall_every / 2 {
            std::thread::sleep(Duration::from_millis(stall_ms));
        }
        // Market data on a random market: a random walk with crashes and spikes.
        let market = coins[rng.below(coins.len())].clone();
        let mid = mids.get(&market).copied().unwrap_or(10.0);
        let next = match rng.below(200) {
            0 => mid * 1.6,
            1 => mid * 0.4,
            _ => mid * (1.0 + (rng.below(21) as f64 - 10.0) * 0.0004),
        }
        .clamp(1e-4, 1e7);
        mids.insert(market.clone(), next);
        core.on_ws(WsEvent::Book(book(&mut rng, &market, next, step)));
        if rng.chance(20) {
            let px = px::from_f64(next * (1.0 + (rng.below(11) as f64 - 5.0) * 0.0005));
            let trades = vec![Trade {
                coin: market.clone(),
                side: if rng.flag() { "B".into() } else { "A".into() },
                px,
                sz: px::from_f64(1.0 + rng.below(20) as f64),
                time: now_ms(),
                tid,
                users: None,
            }];
            tid += 1;
            core.on_ws(WsEvent::Trades(trades));
        }
        if rng.chance(15) {
            core.on_ws(WsEvent::AssetCtx {
                coin: market.clone(),
                ctx: ctx(&mut rng, next),
            });
        }
        if rng.chance(5) {
            let entries = (0..rng.below(5))
                .map(|_| {
                    (
                        coins[rng.below(coins.len())].clone(),
                        FastCtx {
                            mark: Some(number(&mut rng, next)),
                            mid: Some(number(&mut rng, next)),
                        },
                    )
                })
                .collect();
            core.on_ws_radar(WsEvent::FastCtxs(entries));
        }
        if rng.chance(2) {
            let ctxs = (0..rng.below(8))
                .map(|_| rng.chance(80).then(|| ctx(&mut rng, next)))
                .collect();
            core.on_ws_radar(WsEvent::DexCtxs {
                dex: if rng.flag() {
                    "xyz".into()
                } else {
                    String::new()
                },
                ctxs,
            });
        }
        // outages come and go: the feed is down about a third of the run
        if rng.chance(1) {
            core.on_ws(if rng.chance(30) {
                WsEvent::Disconnected("fuzz".into())
            } else {
                WsEvent::Connected
            });
        }
        // A random request, sometimes a burst of them.
        for _ in 0..1 + rng.below(3) {
            let request = request(&mut rng, &coins, &core);
            let kill = matches!(
                request,
                ApiRequest::CancelAll | ApiRequest::FlattenAll { .. }
            );
            let moving = match &request {
                ApiRequest::MoveOrder { coin, kind, .. } => Some((coin.clone(), *kind)),
                _ => None,
            };
            let answer = core.on_api(request);
            match (moving, &answer) {
                (Some((coin, kind)), Ok(answer)) => {
                    moves.0 += 1;
                    check_move(&core, &coin, kind, answer, &mut state_violations);
                }
                (Some(_), Err(error)) => {
                    moves.1 += 1;
                    *refusals
                        .entry(error.chars().take(48).collect())
                        .or_default() += 1;
                }
                _ => {}
            }
            if kill {
                // CANCEL ALL / FLATTEN ALL leave no order of ours resting (exchange stops stay).
                pump(&mut core, &mut rx);
                let left: Vec<String> = core
                    .paper
                    .orders()
                    .map(|o| {
                        format!(
                            "oid {} {} {} @ {} ({})",
                            o.oid,
                            o.coin,
                            o.sz,
                            o.px,
                            owner_of_cloid(Some(&o.cloid.to_hex()))
                        )
                    })
                    .collect();
                if !left.is_empty() {
                    violate(
                        &mut state_violations,
                        "order still resting right after CANCEL ALL / FLATTEN ALL",
                        left.join("; "),
                    );
                }
            }
        }
        pump(&mut core, &mut rx);
        check_state(&core, &mut routed, &mut last_tid, &mut state_violations);
        // The wall clock the Guard's weekend schedule reads jumps now and then, up to a week
        // either way (a sleep, a clock set right); the ticks bring it back to the real one.
        if clock.chance(2) {
            let jump = clock.below(14 * 86_400_000) as i64 - 7 * 86_400_000;
            core.weekend_tick(now_ms().saturating_add_signed(jump));
            pump(&mut core, &mut rx);
            check_state(&core, &mut routed, &mut last_tid, &mut state_violations);
        }
        if step % 3 == 0 {
            core.on_tick();
            pump(&mut core, &mut rx);
            check_state(&core, &mut routed, &mut last_tid, &mut state_violations);
            check_protectors(&core, &mut protected, &mut state_violations);
        }
        while ui.try_recv().is_ok() {}
    }
    core.on_tick();
    pump(&mut core, &mut rx);
    check_state(&core, &mut routed, &mut last_tid, &mut state_violations);
    let mut violations = WIRE
        .with(|wire| wire.borrow_mut().take())
        .unwrap_or_default();
    for (kind, (count, example)) in state_violations {
        violations.entry(kind).or_insert((0, example)).0 += count;
    }
    let report: String = violations
        .iter()
        .map(|(kind, (count, first))| format!("  {count} x {kind}\n    first: {first}\n"))
        .collect();
    assert!(
        violations.is_empty(),
        "invariants broken (seed {seed:#x}, {steps} steps):\n{report}"
    );
    assert!(
        steps < 10_000 || (moves.0 > 0 && moves.1 > 0),
        "chart moves accepted / refused: {moves:?}, refused for {refusals:#?}"
    );
    println!(
        "seed {seed:#x}: {steps} steps, chart moves {} accepted / {} refused",
        moves.0, moves.1
    );

    // Every buffer stays within its bound. Finished engines are pruned once a second of wall time
    // and the run above is far faster than that, so prune once more, a few seconds on (past the
    // pairs' settle window).
    core.fills_watermark_ms = now_ms() + PAIR_SETTLE_MS;
    core.prune_finished();
    assert!(core.chases.values().filter(|c| c.is_terminal()).count() <= MAX_FINISHED_ENGINES);
    assert!(core.pairs.values().filter(|p| p.is_terminal()).count() <= MAX_FINISHED_ENGINES);
    assert!(core.ladders.values().filter(|l| l.is_terminal()).count() <= MAX_FINISHED_ENGINES);
    assert!(core.routers.values().filter(|r| r.is_terminal()).count() <= MAX_FINISHED_ENGINES);
    assert!(core.twaps.values().filter(|t| t.is_terminal()).count() <= MAX_FINISHED_ENGINES);
    // every venue id still leads to a task in the list, at most two extra venues each
    assert!(
        core.venue_owner
            .values()
            .all(|owner| core.task_ref(*owner).is_some()),
        "{:?}",
        core.venue_owner
    );
    assert!(core.venue_owner.len() <= 2 * (core.routers.len() + core.twaps.len()));
    assert!(core.protectors.len() <= 32 && core.protect_pending.len() <= core.protectors.len());
    assert!(
        core.exec_log.len() <= MAX_EXEC_LOG,
        "{}",
        core.exec_log.len()
    );
    assert!(core.fill_journal.len() <= MAX_FILL_JOURNAL);
    assert!(core.alerts.len() <= 200, "{}", core.alerts.len());
    assert!(core.candle_cache.len() <= CANDLE_CACHE_MAX);
    assert!(core.candles.bounded());
    assert!(core.warm.len() <= 16);
    assert!(core.pulse.values().all(|s| s.len() <= PULSE_KEEP));
    assert!(core.seen_tids.len() <= SEEN_TIDS);

    // After all that, the desk still trades normally.
    let _ = core.on_api(ApiRequest::CancelAll);
    pump(&mut core, &mut rx);
    let fresh = coins[0].clone();
    core.ws_connected = true;
    for step in 0..3 {
        core.on_ws(WsEvent::Book(synthetic_book(&fresh, 10.0, step)));
    }
    core.reduce_only.clear();
    // a hard Tilt Guard the run may have locked is the guard working, not the desk failing
    core.tilt = tilt_desk::TiltDesk::in_memory();
    let params = ChaseParams {
        coin: fresh.clone(),
        is_buy: true,
        usd: Some(200.0),
        size: None,
        offset_ticks: 0,
        max_chase_bps: 50.0,
        slice_usd: None,
        reduce_only: false,
        min_requote_ms: None,
        shield_enabled: None,
        exchange_stop: None,
        stealth: false,
        split: false,
        zero_overfill: false,
        toxicity: None,
    };
    let started = core.on_api(ApiRequest::ChaseStart(params));
    assert!(started.is_ok(), "{started:?}");
}

/// Every request is answered - the asynchronous ones too (`/candles`, live `updateLeverage`) - and
/// the engines are told exactly what the guards hold (`engines_paused == paused || stale`), on a
/// paper core and on a live one whose orders are held back locally (account role unknown).
/// `KERF_FUZZ_SEEDS` / `KERF_FUZZ_STEPS` as above; 2,000 steps per mode by default.
#[test]
fn every_request_is_answered() {
    let seeds: u64 = std::env::var("KERF_FUZZ_SEEDS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1);
    let steps: u64 = std::env::var("KERF_FUZZ_STEPS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(2_000);
    let mut failures = Vec::new();
    for seed in 0..seeds {
        for live in [false, true] {
            failures.extend(reply_run(
                0xA11_7E57 ^ seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ u64::from(live),
                steps,
                live,
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// The first violation of each invariant in one run.
fn reply_run(seed: u64, steps: u64, live: bool) -> Vec<String> {
    let (mut core, mut rx, mut ui) = offline_core(12);
    if live {
        core.exec_mode = ExecMode::Live;
        core.dms.simulated = false;
        core.agent = Some(Arc::new(Wallet::random()));
    }
    let mode = if live { "live" } else { "paper" };
    let coins: Vec<String> = core
        .universe
        .markets
        .iter()
        .map(|m| m.coin.clone())
        .collect();
    let mut mids: HashMap<String, f64> = core
        .universe
        .markets
        .iter()
        .map(|m| (m.coin.clone(), m.ctx.map(|c| c.mark_px).unwrap_or(10.0)))
        .collect();
    let mut rng = Rng(seed.max(1));
    let (mut unanswered, mut mismatch, mut parked) =
        (None::<String>, None::<String>, None::<String>);
    let mut last: VecDeque<String> = VecDeque::new();
    for step in 0..steps {
        let market = coins[rng.below(coins.len())].clone();
        let next =
            (mids[&market] * (1.0 + (rng.below(21) as f64 - 10.0) * 0.0004)).clamp(1e-4, 1e7);
        mids.insert(market.clone(), next);
        core.on_ws(WsEvent::Book(book(&mut rng, &market, next, step)));
        if rng.chance(15) {
            core.on_ws(WsEvent::AssetCtx {
                coin: market.clone(),
                ctx: ctx(&mut rng, next),
            });
        }
        if rng.chance(1) {
            core.on_ws(if rng.flag() {
                WsEvent::Disconnected("fuzz".into())
            } else {
                WsEvent::Connected
            });
        }
        for _ in 0..1 + rng.below(3) {
            let request = match rng.below(100) {
                0..=5 => ApiRequest::Candles {
                    coin: coin(&mut rng, &coins),
                    interval: Interval::ALL[rng.below(Interval::ALL.len())],
                    limit: [0, 1, 500, usize::MAX][rng.below(4)],
                },
                6..=8 => ApiRequest::SetLeverage {
                    coin: coin(&mut rng, &coins),
                    leverage: [0, 1, 3, 20, 21, u32::MAX][rng.below(6)],
                    cross: rng.flag(),
                },
                _ => request(&mut rng, &coins, &core),
            };
            let label: String = format!("{request:?}").chars().take(120).collect();
            if last.len() >= 5 {
                last.pop_front();
            }
            last.push_back(label.clone());
            let (reply, mut answer) = oneshot::channel();
            core.handle(CoreMsg::Api(request, reply));
            pump(&mut core, &mut rx);
            if let Err(error) = answer.try_recv() {
                unanswered.get_or_insert_with(|| {
                    format!("[{mode} {seed:#x} step {step}] no answer ({error:?}) to {label}")
                });
            }
        }
        if step % 3 == 0 {
            core.on_tick();
            pump(&mut core, &mut rx);
        }
        while ui.try_recv().is_ok() {}
        if mismatch.is_none() {
            let markets: HashSet<&String> = core
                .paused
                .iter()
                .chain(&core.stale)
                .chain(&core.engines_paused)
                .collect();
            if let Some(c) = markets.into_iter().find(|c| {
                core.engines_paused.contains(*c)
                    != (core.paused.contains(*c) || core.stale.contains(*c))
            }) {
                mismatch = Some(format!(
                    "[{mode} {seed:#x} step {step}] {c}: engines paused {}, guard {}, stale {} - after {last:?}",
                    core.engines_paused.contains(c),
                    core.paused.contains(c),
                    core.stale.contains(c)
                ));
            }
        }
        if parked.is_none() && !core.candle_waiters.is_empty() {
            parked = Some(format!(
                "[{mode} {seed:#x} step {step}] a candle request is parked with nothing in flight"
            ));
        }
    }
    // The live core never sees a fill stream, so nothing settles there: the cap alone holds.
    core.prune_finished();
    let finished = core.pairs.values().filter(|p| p.is_terminal()).count();
    let piled = (finished > MAX_FINISHED_PAIRS)
        .then(|| format!("[{mode} {seed:#x}] {finished} finished pairs kept"));
    [unanswered, mismatch, parked, piled]
        .into_iter()
        .flatten()
        .collect()
}
