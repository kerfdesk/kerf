// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! FLATTEN ALL as an explicit two-step protocol.
//!
//! **Step 1.** CANCEL ALL at once (a new panic epoch, PAUSE BOTS when the automation API is on),
//! then every position is closed with a reduce-only IOC whose price is bounded by the
//! `Flatten Slippage Cap`: the touch at the first closing round moved by that many percent,
//! never further - later rounds are measured from the same price and do not follow a thin book
//! down. Two ways to bound
//! it, the person's choice (`GET` / `POST /api/flatten/config`, kept in the `flatten` section of
//! `kerf-prefs.json`):
//! * `capped` (the default, 3 %): every closing round uses the same cap. A book too thin to close
//!   the position inside the cap leaves a residual rather than selling through it.
//! * `escalating`: 2 %, then 5 %, then 10 % - a round goes out only when the account, read again
//!   after the round before it, still shows a position.
//!
//! **Step 2.** When the rounds are spent and the account, read over REST after the last of them,
//! still shows a position, the desk says so and keeps saying so: a critical alert `RESIDUAL
//! POSITION REMAINS` with the size, the rows in `state.flatten.residual`, and one request that
//! closes it at the widest cap (`POST /api/flatten/force`, the page's FORCE FLATTEN (10% CAP)
//! button). A position is never left open silently, and never sold beyond a cap nobody chose.
//!
//! **The spot legs of a carry.** A delta-neutral carry is long spot and short the perp. Closing
//! the perp alone turns it into a naked long in the middle of the move FLATTEN ALL was pressed
//! for. With `Unwind spot carry legs` on (the default; kept in the same prefs section, and the
//! request may say otherwise) the spot leg of every ACTIVE Cash & Carry pair opened here goes with
//! its perp: the pair sells its own, after the cancellation of the spot orders that hold its
//! balance is confirmed. Off, only the perps are closed and the alert says the spot is now
//! unhedged.
//!
//! Spot OUTSIDE such a pair is never sold, whatever the switch says (v1.2.0). Up to v1.1.4 the
//! rounds sold, by a heuristic, the spot that "hedged" a perp short outside a pair - on a unified
//! account that is the investor's own tokens beside a scalped short. The short is closed, the
//! tokens stay, and the alert names them (`state.flatten.spot_plan.unhedged`, `spot_unhedged`
//! in the answer).

use super::*;

/// How long a stop the exchange took off (`reduceOnlyCanceled`) waits for the account to be read.
const REMOVED_STOP_WAIT_MS: u64 = 30_000;
/// How often the account is asked for meanwhile, when a read of it failed...
const REMOVED_STOP_ASK_MS: u64 = 2_000;
/// ...and how soon again when another stop was taken off since the last read: FLATTEN ALL closes
/// every position at once, and one read of the account shows them all.
const REMOVED_STOP_BURST_MS: u64 = 500;

/// How soon the account is read again past the door while the last such read is not answered.
const URGENT_READ_EVERY_MS: u64 = 2_000;

/// A stop the exchange took off with the position it protected, until the account is read.
#[derive(Debug, Clone, Copy)]
struct RemovedStop {
    /// when this desk heard of the first one: the wait is counted from there
    since: u64,
    /// when it heard of the last one
    at: u64,
    /// the exchange's own time of that
    status_ms: u64,
}

const PREFS_SECTION: &str = "flatten";
/// The cap of a new profile, in percent of the touch.
pub const DEFAULT_CAP_PCT: f64 = 3.0;
/// The cap of FORCE FLATTEN, and the widest a cap can be set.
pub const FORCE_CAP_PCT: f64 = 10.0;
/// The narrowest cap that can be set.
pub const MIN_CAP_PCT: f64 = 0.1;
/// The rounds of the escalating mode, in percent.
pub const ESCALATION_PCT: [f64; 3] = [2.0, 5.0, 10.0];
/// Closing rounds of the capped mode: the same cap twice (the second catches what the first
/// missed while the book refilled), then the verdict.
const CAPPED_ROUNDS: usize = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FlattenMode {
    Capped,
    Escalating,
}

impl FlattenMode {
    fn word(self) -> &'static str {
        match self {
            FlattenMode::Capped => "capped",
            FlattenMode::Escalating => "escalating",
        }
    }
}

/// `POST /api/flatten/config`: either field may be left out.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FlattenConfig {
    #[serde(default)]
    pub mode: Option<FlattenMode>,
    #[serde(default)]
    pub slippage_cap_pct: Option<f64>,
    /// `Unwind spot carry legs`: FLATTEN ALL sells the spot legs of a carry with the perps
    #[serde(default)]
    pub unwind_spot: Option<bool>,
}

/// `1 position` / `3 positions`.
pub(super) fn positions_words(count: usize) -> String {
    if count == 1 {
        "1 position".to_string()
    } else {
        format!("{count} positions")
    }
}

/// Worth less than the exchange's minimum order. Without a price that is not known.
fn under_minimum(usd: Option<f64>) -> bool {
    usd.is_some_and(|usd| usd < hl_engines::MIN_ORDER_NOTIONAL)
}

/// A position FLATTEN ALL could not close inside its cap.
#[derive(Debug, Clone, Serialize)]
pub(super) struct Residual {
    pub coin: String,
    pub szi: String,
    pub usd: Option<f64>,
    /// the account was read after the last closing round (false: the read kept failing and this
    /// is the position as last seen)
    pub confirmed: bool,
    /// worth less than the exchange's minimum order ($10): `DUST (< $10)`, not a position at risk
    pub dust: bool,
    /// always false since v1.2.0: the run sells no spot of its own (a Cash & Carry pair sells
    /// its own spot leg, and spot outside a pair is never sold); kept for the page's type
    pub spot: bool,
}

/// What tells a position opened after the press of a run from those it was pressed on.
#[derive(Default)]
struct AfterPress {
    /// the run this is about, by its press
    run_ms: u64,
    /// the dexes read since, and the markets with a position there at the last of those reads
    seen: HashMap<String, HashSet<String>>,
    /// the markets whose position came later than such a read
    opened: HashSet<String>,
}

pub(super) struct FlattenDesk {
    pub(super) mode: FlattenMode,
    pub(super) cap_pct: f64,
    /// `Unwind spot carry legs`: what FLATTEN ALL does with the spot legs when the request does
    /// not say
    pub(super) unwind_spot: bool,
    dir: Option<std::path::PathBuf>,
    pub(super) residual: Vec<Residual>,
    pub(super) residual_ms: Option<u64>,
    /// the cap the residual survived, in percent
    residual_cap_pct: f64,
    /// how the last FLATTEN ALL / FORCE FLATTEN ended
    pub(super) last: Option<Value>,
    /// (v1.2.1) the dexes the last run could not read in time: a position there is unknown, not
    /// closed. Emptied as they are read (`core_v121.rs`) and by the next press.
    pub(super) unread_dexs: Vec<String>,
    /// when that run was pressed: a read asked for since then is news of them, also one that was on its
    /// way when the run gave up
    pub(super) unread_ms: Option<u64>,
    /// the markets whose stop the exchange took off with the position it protected, and not read
    /// since
    removed_stops: HashMap<String, RemovedStop>,
    /// when the account was asked for on their behalf last
    removed_asked_ms: u64,
    /// the last read of the account that did not wait for room, until it is answered: its number
    /// and when it was asked for
    pub(super) urgent_read: Option<(u64, u64)>,
    after: AfterPress,
}

impl FlattenDesk {
    pub(super) fn in_memory() -> FlattenDesk {
        FlattenDesk {
            mode: FlattenMode::Capped,
            cap_pct: DEFAULT_CAP_PCT,
            unwind_spot: true,
            dir: None,
            residual: Vec::new(),
            residual_ms: None,
            residual_cap_pct: DEFAULT_CAP_PCT,
            last: None,
            unread_dexs: Vec::new(),
            unread_ms: None,
            removed_stops: HashMap::new(),
            removed_asked_ms: 0,
            urgent_read: None,
            after: AfterPress::default(),
        }
    }

    /// The markets whose position was opened after the press of the run of `started_ms`.
    fn opened_after(&self, started_ms: u64) -> HashSet<String> {
        match self.after.run_ms == started_ms {
            true => self.after.opened.clone(),
            false => HashSet::new(),
        }
    }

    /// The desk of the config folder `dir`, with the person's last choice.
    pub(super) fn open(dir: std::path::PathBuf) -> FlattenDesk {
        let (sections, _) = crate::prefs::load(&dir);
        let section = sections.get(PREFS_SECTION);
        let mode = match section.and_then(|s| s.get("mode")).and_then(Value::as_str) {
            Some("escalating") => FlattenMode::Escalating,
            _ => FlattenMode::Capped,
        };
        let cap_pct = section
            .and_then(|s| s.get("slippage_cap_pct"))
            .and_then(Value::as_f64)
            .filter(|cap| cap.is_finite())
            .map_or(DEFAULT_CAP_PCT, |cap| cap.clamp(MIN_CAP_PCT, FORCE_CAP_PCT));
        let unwind_spot = section
            .and_then(|s| s.get("unwind_spot"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        FlattenDesk {
            mode,
            cap_pct,
            unwind_spot,
            dir: Some(dir),
            ..FlattenDesk::in_memory()
        }
    }

    /// The caps of the closing rounds of a FLATTEN ALL pressed now, in bps of the touch.
    pub(super) fn caps_bps(&self) -> Vec<f64> {
        match self.mode {
            FlattenMode::Capped => vec![self.cap_pct * 100.0; CAPPED_ROUNDS],
            FlattenMode::Escalating => ESCALATION_PCT.iter().map(|pct| pct * 100.0).collect(),
        }
    }
}

/// One FLATTEN ALL (or FORCE FLATTEN) as the page shows it while it runs.
pub(super) fn run_view(flatten: &Flatten, now: u64) -> Value {
    json!({
        "reason": flatten.reason,
        // until the last sweep that is set (none: a pair of this desk still closes its legs)
        "left_ms": flatten.sweeps.iter().max().map(|at| at.saturating_sub(now)),
        "started_ms": flatten.started_ms,
        "running_ms": now.saturating_sub(flatten.started_ms),
        "rounds_sent": flatten.step,
        // (v1.2.2) closes the exchange answered with HTTP 429: they never reached the book
        "refused_429": flatten.refused_429,
        "rounds": flatten.caps_bps.len(),
        "caps_pct": flatten.caps_bps.iter().map(|bps| bps / 100.0).collect::<Vec<_>>(),
        "flat_ms": flatten.flat_ms,
    })
}

impl Core {
    /// Why an order that opens is not taken now: a run of FLATTEN ALL (or FORCE FLATTEN) has a
    /// sweep to come and would close what the order opens. Closes and cancels never ask.
    pub(super) fn flatten_holds_entries(&self, now: u64) -> Option<String> {
        let run = self.flatten.as_ref()?;
        let left = run.sweeps.iter().max().map(|at| at.saturating_sub(now));
        let how_long = match left {
            Some(ms) => format!("{} s", ms.div_ceil(1_000).max(1)),
            None => "a pair is closing its legs".into(),
        };
        Some(format!(
            "{} is still sweeping, {how_long}: nothing new is opened until it is done; closes and cancels go at once",
            run.reason
        ))
    }

    /// Whether `cmd` is an emergency close, which goes out WITHOUT the builder code from its first
    /// attempt (`exec`): an order of a running FLATTEN ALL / FORCE FLATTEN (its own rounds, the
    /// pairs it closes, the spot it sells), a guard's protective close, an exchange stop-loss.
    /// Only what cannot add exposure loses the code (`emergency_without_builder` leaves anything
    /// else as it is): opening orders and planned ones - a take-profit, a chase exit, a close
    /// from the position's row - keep it, and fall back to a bare copy only when the exchange
    /// refuses the code.
    pub(super) fn emergency_close(&self, owner: Owner, cmd: &ExecCmd) -> bool {
        match cmd {
            ExecCmd::PlaceTrigger {
                reduce_only: true,
                tpsl: Tpsl::Sl,
                ..
            } => true,
            ExecCmd::Place { .. } | ExecCmd::PlaceBatch { .. } => {
                self.flatten.is_some() || matches!(owner, Owner::Guard)
            }
            _ => false,
        }
    }

    /// The account's open positions as the desk knows them now.
    pub(super) fn open_positions(&self) -> Vec<(String, Decimal)> {
        let all: Vec<(String, Decimal)> = match self.exec_mode {
            ExecMode::Paper => self
                .paper
                .positions()
                .iter()
                .map(|(coin, p)| (coin.clone(), p.szi))
                .collect(),
            ExecMode::Live => self
                .live_positions
                .iter()
                .filter_map(|p| Decimal::from_str(&p.szi).ok().map(|s| (p.coin.clone(), s)))
                .collect(),
        };
        all.into_iter().filter(|(_, szi)| !szi.is_zero()).collect()
    }

    /// `state.flatten`: the policy, the run in progress, how the last one ended, and what is left.
    pub(super) fn flatten_view(&self, now: u64) -> Value {
        json!({
            "mode": self.flat.mode,
            "slippage_cap_pct": self.flat.cap_pct,
            "unwind_spot": self.flat.unwind_spot,
            "caps_pct": self.flat.caps_bps().iter().map(|bps| bps / 100.0).collect::<Vec<_>>(),
            "escalation_pct": ESCALATION_PCT,
            "force_cap_pct": FORCE_CAP_PCT,
            "min_cap_pct": MIN_CAP_PCT,
            "default_cap_pct": DEFAULT_CAP_PCT,
            "running": self.flatten.as_ref().map(|f| run_view(f, now)),
            "last": self.flat.last,
            "residual": self.flat.residual,
            "residual_ms": self.flat.residual_ms,
            "residual_cap_pct": self.flat.residual_cap_pct,
            "unread_dexs": self.flat.unread_dexs,
            "spot_plan": self.flatten_spot_plan(),
        })
    }

    /// `state.flatten.spot_plan`: what FLATTEN ALL does about spot right now. `carry_legs`: the
    /// spot legs of the Cash & Carry pairs this desk runs - the only spot it ever sells, and only
    /// with `Unwind spot carry legs` on. `unhedged`: spot outside any pair that happens to hedge
    /// an open perp short - never sold; closing the short leaves it without a hedge.
    pub(super) fn flatten_spot_plan(&self) -> Value {
        let leg = |coin: &str, sz: Decimal, pair: Option<u32>, perp: Option<&str>| {
            let usd = self.mid_of(coin).map(|mid| to_f64(sz) * mid);
            json!({
                "coin": self.display_name(coin),
                "sz": px::wire(sz),
                "usd": usd,
                "pair_id": pair,
                "perp": perp,
            })
        };
        let carry_legs: Vec<Value> = self
            .pairs
            .iter()
            .filter(|(_, p)| p.config().kind == PairKind::Carry)
            .filter(|(_, p)| {
                !p.is_terminal() || (p.state() == PairState::Failed && p.holds_position())
            })
            .filter_map(|(id, p)| {
                let cfg = p.config();
                let sz = p.position_on(&cfg.leg_a);
                (sz > Decimal::ZERO).then(|| leg(&cfg.leg_a, sz, Some(*id), Some(&cfg.leg_b)))
            })
            .collect();
        let unhedged: Vec<Value> = self
            .carry_spot_outside_pairs()
            .into_iter()
            .map(|(coin, sz)| {
                let perp = self.universe.get(&coin).and_then(|m| m.carry_perp.clone());
                leg(&coin, sz, None, perp.as_deref())
            })
            .collect();
        json!({ "carry_legs": carry_legs, "unhedged": unhedged })
    }

    /// `GET` / `POST /api/flatten/config`: the policy as it stands; a change is kept and applies
    /// to the next FLATTEN ALL (a run in progress keeps the caps it started with).
    pub(super) fn flatten_api(&mut self, change: Option<FlattenConfig>) -> Result<Value, String> {
        let now = now_ms();
        if let Some(change) = change {
            let mode = change.mode.unwrap_or(self.flat.mode);
            let cap = match change.slippage_cap_pct {
                Some(cap) if !cap.is_finite() || !(MIN_CAP_PCT..=FORCE_CAP_PCT).contains(&cap) => {
                    return Err(format!(
                        "the Flatten Slippage Cap is {MIN_CAP_PCT}-{FORCE_CAP_PCT} % of the touch"
                    ));
                }
                Some(cap) => (cap * 100.0).round() / 100.0,
                None => self.flat.cap_pct,
            };
            let unwind = change.unwind_spot.unwrap_or(self.flat.unwind_spot);
            if mode != self.flat.mode || cap != self.flat.cap_pct || unwind != self.flat.unwind_spot
            {
                if let Some(dir) = self.flat.dir.clone() {
                    crate::prefs::save(
                        &dir,
                        PREFS_SECTION,
                        json!({ "v": 1, "mode": mode.word(), "slippage_cap_pct": cap, "unwind_spot": unwind }),
                    )
                    .map_err(|e| format!("the choice could not be saved: {e}"))?;
                }
                let policy = mode != self.flat.mode || cap != self.flat.cap_pct;
                let spot_changed = unwind != self.flat.unwind_spot;
                self.flat.mode = mode;
                self.flat.cap_pct = cap;
                self.flat.unwind_spot = unwind;
                let mut text = match mode {
                    FlattenMode::Capped => format!("FLATTEN ALL closes with IOC orders capped at {cap} % of the touch; what a thin book leaves is reported, never sold through the cap"),
                    FlattenMode::Escalating => "FLATTEN ALL closes with IOC orders escalating 2 % -> 5 % -> 10 % of the touch".to_string(),
                };
                if spot_changed {
                    let spot = if unwind {
                        "FLATTEN ALL also sells the spot legs of a carry (capped IOC, no builder code)"
                    } else {
                        "FLATTEN ALL closes perps only: the spot leg of a carry stays in the wallet, unhedged"
                    };
                    text = if policy {
                        format!("{text}; {spot}")
                    } else {
                        spot.to_string()
                    };
                }
                self.log_exec(
                    "manual",
                    "flatten",
                    "",
                    text,
                    "ok".into(),
                    true,
                    Timing::default(),
                );
                self.state_dirty = true;
            }
        }
        Ok(self.flatten_view(now))
    }

    /// `POST /api/flatten/force` (FORCE FLATTEN (10% CAP)): closes every position still open with
    /// reduce-only IOC orders at the widest cap. Only on the person's click, after a residual or
    /// at any time: it adds no exposure.
    pub(super) fn flatten_force(&mut self, now: u64) -> Result<Value, String> {
        if self.flatten.is_some() {
            return Err(
                "FLATTEN ALL is still closing - FORCE FLATTEN is for what it leaves".into(),
            );
        }
        let open = self.open_positions();
        if open.is_empty() {
            self.flat.residual.clear();
            self.flat.residual_ms = None;
            self.state_dirty = true;
            return Err("no position is open: nothing to force".into());
        }
        self.flat.residual.clear();
        self.flat.residual_ms = None;
        self.flat.unread_dexs.clear();
        self.flat.unread_ms = None;
        self.flatten = Some(Flatten {
            started_ms: now,
            sweeps: vec![now],
            held: HashSet::new(),
            looked_ms: now,
            closing: HashMap::new(),
            unanswered: HashMap::new(),
            sends: 0,
            refunded: 0,
            refused_429: 0,
            caps_bps: vec![FORCE_CAP_PCT * 100.0; CAPPED_ROUNDS],
            anchors: HashMap::new(),
            step: 0,
            reason: "FORCE FLATTEN",
            first_done: true,
            flat_ms: None,
            dust: HashSet::new(),
            unread_asked_ms: 0,
            stale_from_ms: now,
            found: Vec::new(),
        });
        // after the run is there: its reads do not wait for room (`account_read_urgent`)
        if self.exec_mode == ExecMode::Live {
            self.refresh_account();
        }
        self.alert(
            AlertLevel::Critical,
            "",
            format!(
                "FORCE FLATTEN: closing {} with reduce-only IOC orders capped at {FORCE_CAP_PCT} % of the touch",
                positions_words(open.len())
            ),
        );
        self.state_dirty = true;
        // no spot is ever sold by FORCE FLATTEN: `spot_legs` stays for the page's type
        Ok(json!({ "positions": open.len(), "spot_legs": 0, "cap_pct": FORCE_CAP_PCT }))
    }

    /// Whether the account is read without waiting for room in the minute's weight: for the whole
    /// of a FLATTEN ALL (its cancels are looked after within a second, its closes are not known to
    /// be done before the positions are read) and until what it left is known, while a stop the
    /// exchange took off waits to hear whether its position is gone, and while a close or a stop
    /// waits for the first read of its position.
    pub(super) fn account_read_urgent(&self) -> bool {
        self.panic.sweeping()
            || self.flatten.is_some()
            || self.flat.residual.iter().any(|row| !row.confirmed)
            || !self.flat.removed_stops.is_empty()
            || self.position_awaited()
    }

    /// The exchange took a stop or a target off because nothing was left for it to reduce
    /// (`status_ms`: its own time of that). The account is asked for with the next tick: in a full
    /// minute the read of the fill waits its turn, and the stop would go back up for a position
    /// that is closed (`REMOVED_RECHECK_MS`).
    pub(super) fn stop_leg_removed(&mut self, coin: &str, status_ms: u64, now: u64) {
        if self.exec_mode == ExecMode::Live {
            let stop = self
                .flat
                .removed_stops
                .entry(coin.to_string())
                .or_insert(RemovedStop {
                    since: now,
                    at: now,
                    status_ms,
                });
            // opened and closed again meanwhile: a read from between the two is not the word
            stop.at = stop.at.max(now);
            stop.status_ms = stop.status_ms.max(status_ms);
        }
    }

    /// An account snapshot asked for at `requested` read `fresh`. It is the word a removed stop
    /// waits for when it was asked for after the removal and the exchange made it later; a
    /// dex that did not answer is not in `fresh`.
    pub(super) fn removed_stops_read(
        &mut self,
        fresh: &HashSet<String>,
        state_ms: &HashMap<String, u64>,
        requested: u64,
    ) {
        self.flat.removed_stops.retain(|coin, stop| {
            let dex = hip3::split_coin(coin).0;
            !(fresh.contains(dex)
                && requested >= stop.at
                && state_ms.get(dex).is_none_or(|t| *t > stop.status_ms))
        });
    }

    /// The same for what a run left without knowing it (`UNVERIFIED`): a read asked for after the
    /// verdict shows the position, so it does remain, with this size, and is called so. A row
    /// whose position is gone is dropped by `flatten_watch`. Known either way, the reads wait for
    /// their turn again.
    pub(super) fn residual_read(&mut self, fresh: &HashSet<String>, requested: u64) {
        self.flatten_new_positions(fresh, requested);
        if self
            .flat
            .residual_ms
            .is_none_or(|verdict| requested < verdict)
        {
            return;
        }
        let open: HashMap<String, Decimal> = self.open_positions().into_iter().collect();
        let mut rows = std::mem::take(&mut self.flat.residual);
        let mut changed = false;
        let mut remain = Vec::new();
        for row in rows.iter_mut().filter(|row| !row.confirmed && !row.spot) {
            if !fresh.contains(hip3::split_coin(&row.coin).0) {
                continue;
            }
            let Some(szi) = open.get(&row.coin).filter(|szi| !szi.is_zero()) else {
                continue;
            };
            // dust stays dust unless more of it is there than was thought
            let grew = Decimal::from_str(&row.szi).is_ok_and(|was| szi.abs() > was.abs());
            changed = true;
            row.confirmed = true;
            row.szi = px::wire(*szi);
            row.usd = self.worth_usd(&row.coin, *szi);
            row.dust = under_minimum(row.usd) || (row.dust && !grew);
            if !row.dust {
                remain.push(format!(
                    "{} {}{}",
                    self.display_name(&row.coin),
                    row.szi,
                    row.usd.map_or(String::new(), |usd| format!(" (${usd:.2})"))
                ));
            }
        }
        self.flat.residual = rows;
        self.state_dirty |= changed;
        if remain.is_empty() {
            return;
        }
        // the run ended on what was known then: its state is what is known now
        if let Some(last) = self.flat.last.as_mut().filter(|_| self.flatten.is_none()) {
            last["state"] = json!("residual");
        }
        let text = format!(
            "RESIDUAL POSITION REMAINS after FLATTEN ALL: {} - the account is read again, and it is still open. FORCE FLATTEN ({FORCE_CAP_PCT:.0}% CAP) closes it now, or close it by hand",
            remain.join(", ")
        );
        self.log_exec(
            "panic",
            "flatten",
            "",
            text.clone(),
            "residual".into(),
            false,
            Timing::default(),
        );
        self.alert(AlertLevel::Critical, "", text);
    }

    /// A run in progress, and dexes read for it. A position on a dex that was read since the press
    /// without it was opened after the press: it is not the run's to close, nothing is sent for it,
    /// and the verdict calls it what it is.
    ///
    /// Only a read that cannot be from before the press counts as "without it", the node that
    /// answers may be [`READ_LAGS_MS`] behind, and only on a dex where no order from before the
    /// press can fill any more. A position that shows up earlier cannot be told apart: it is closed.
    fn flatten_new_positions(&mut self, fresh: &HashSet<String>, requested: u64) {
        if self.exec_mode != ExecMode::Live {
            return;
        }
        let open: HashSet<String> = (self.open_positions().into_iter())
            .map(|(coin, _)| coin)
            .collect();
        let Some(flatten) = self.flatten.as_mut() else {
            return;
        };
        let after = &mut self.flat.after;
        if after.run_ms != flatten.started_ms {
            *after = AfterPress {
                run_ms: flatten.started_ms,
                ..AfterPress::default()
            };
        }
        // a pair's hedge is the desk's own, and so is a position whose close may not be read yet
        let own = |coin: &str| {
            let closed = flatten.closing.get(coin);
            closed.is_some_and(|sent| requested < sent + READ_LAGS_MS)
                || (self.pairs.values())
                    .filter(|p| !p.is_terminal() || p.holds_position())
                    .any(|p| p.coins().contains(&coin))
        };
        let mut opened: Vec<String> = Vec::new();
        for dex in fresh {
            let Some(clear) = self.panic.no_older_orders_since(dex) else {
                continue;
            };
            if requested < flatten.started_ms.max(clear) + READ_LAGS_MS {
                continue;
            }
            let on_it: HashSet<String> = (open.iter())
                .filter(|coin| hip3::split_coin(coin).0 == dex)
                .cloned()
                .collect();
            if let Some(seen) = after.seen.get(dex) {
                opened.extend(on_it.difference(seen).filter(|coin| !own(coin)).cloned());
            }
            after.seen.insert(dex.clone(), on_it);
        }
        // "nothing more is sent for it", as for dust
        flatten.dust.extend(opened.iter().cloned());
        after.opened.extend(opened);
    }

    /// What a position is worth. `None` without a price: 0 is no price, and says nothing of it.
    fn worth_usd(&self, coin: &str, szi: Decimal) -> Option<f64> {
        let mid = self.mid_of(coin).filter(|m| m.is_finite() && *m > 0.0)?;
        Some((to_f64(szi) * mid).abs())
    }

    /// Whether a read that does not wait is on its way: the next one goes when it is answered, or
    /// after `URGENT_READ_EVERY_MS`. With a position on every dex a read costs 24, and one a
    /// second that nobody answers would use up the room an exit needs. A press asks whatever is on
    /// its way (`refresh_account`).
    pub(super) fn urgent_read_flying(&self, now: u64) -> bool {
        self.flat
            .urgent_read
            .is_some_and(|(_, at)| now < at + URGENT_READ_EVERY_MS)
    }

    /// The stops that wait for that read. One read serves all that were taken off together, the
    /// next goes out when another was taken off since, or when the read does not come. After
    /// `REMOVED_STOP_WAIT_MS` they go by the position the desk knows: a position without its stop
    /// is worse than a reduce-only stop without its position.
    pub(super) fn removed_stops_tick(&mut self, now: u64) {
        self.flat
            .removed_stops
            .retain(|_, stop| now < stop.since + REMOVED_STOP_WAIT_MS);
        let Some(newest) = self.flat.removed_stops.values().map(|stop| stop.at).max() else {
            return;
        };
        for stop in self.brackets.values_mut() {
            if self.flat.removed_stops.contains_key(stop.coin()) {
                stop.await_account(now + SECOND_MS);
            }
        }
        let asked = self.flat.removed_asked_ms;
        let every = if newest > asked {
            REMOVED_STOP_BURST_MS
        } else {
            REMOVED_STOP_ASK_MS
        };
        if now >= asked + every && !self.urgent_read_flying(now) {
            self.flat.removed_asked_ms = now;
            self.refresh_account_hot();
        }
    }

    /// The price this run measures its caps from on `coin`: fixed at the first round (the touch
    /// then), so a second round cannot follow a thin book down. `None`: no price is known yet.
    pub(super) fn flatten_anchor(&mut self, coin: &str, is_buy: bool) -> Option<Decimal> {
        if let Some(anchor) = self.flatten.as_ref().and_then(|f| f.anchors.get(coin)) {
            return Some(*anchor);
        }
        let touch = self.ioc_touch(coin, is_buy).ok()?;
        if let Some(flatten) = self.flatten.as_mut() {
            flatten.anchors.insert(coin.to_string(), touch);
        }
        Some(touch)
    }

    /// A position the run has never tried to close, found once its rounds are spent (its dex
    /// answered late), gets rounds of its own, at the caps the run began with. Once per market: the
    /// try leaves its anchor behind.
    fn flatten_late_round(&mut self, left: &[(String, Decimal, bool)], now: u64) -> bool {
        let untried = |flatten: &Flatten, coin: &str| {
            !flatten.anchors.contains_key(coin)
                && !flatten.closing.contains_key(coin)
                && !flatten.dust.contains(coin)
        };
        let late = self.flatten.as_ref().is_some_and(|flatten| {
            left.iter().any(|(coin, szi, confirmed)| {
                *confirmed
                    && untried(flatten, coin)
                    && !under_minimum(self.worth_usd(coin, *szi))
                    && self.ioc_touch(coin, *szi < Decimal::ZERO).is_ok()
            })
        });
        let Some(flatten) = self.flatten.as_mut().filter(|_| late) else {
            return false;
        };
        let caps = &mut flatten.caps_bps;
        // the run's own rounds: up to where the caps stop growing (one cap: the same one twice)
        let grows = caps.windows(2).take_while(|two| two[1] > two[0]).count();
        let mut again: Vec<f64> = caps.iter().take(grows + 1).copied().collect();
        let widest = again.last().copied().unwrap_or(FLATTEN_SLIPPAGE_BPS);
        again.resize(again.len().max(CAPPED_ROUNDS), widest);
        caps.extend(again);
        flatten.sweeps.push(now);
        true
    }

    /// The verdict of a run whose closing rounds are spent: what the account still holds.
    pub(super) fn flatten_verdict(&mut self, left: Vec<(String, Decimal, bool)>, now: u64) {
        if self.flatten_late_round(&left, now) {
            return;
        }
        self.flatten_left(left, now, false);
    }

    /// What the run in progress leaves, for the page, the log and an alert. `last`: the run is over.
    fn flatten_left(&mut self, mut left: Vec<(String, Decimal, bool)>, now: u64, last: bool) {
        let Some(flatten) = self.flatten.as_ref() else {
            return;
        };
        let opened = self.flat.opened_after(flatten.started_ms);
        let dusty = |coin: &str, szi: Decimal| {
            flatten.dust.contains(coin) || under_minimum(self.worth_usd(coin, szi))
        };
        // Beside dust only a position opened after the press: the run goes on for the dexes that
        // have not answered, and tells of it when it ends.
        if !last && left.iter().all(|(coin, szi, _)| dusty(coin, *szi)) {
            left.retain(|(coin, _, _)| !opened.contains(coin));
        }
        let (reason, cap_pct) = (
            flatten.reason,
            flatten.caps_bps.last().copied().unwrap_or(0.0) / 100.0,
        );
        let (refused_429, started_ms) = (flatten.refused_429, flatten.started_ms);
        let sent_to: HashSet<String> = (flatten.closing.keys())
            .chain(flatten.found.iter().map(|(coin, _)| coin))
            .cloned()
            .collect();
        if left.is_empty() {
            return;
        }
        let refused: HashSet<String> = flatten.dust.clone();
        let rows: Vec<Residual> = left
            .iter()
            .map(|(coin, szi, confirmed)| {
                let usd = self.worth_usd(coin, *szi);
                Residual {
                    coin: coin.clone(),
                    szi: px::wire(*szi),
                    usd,
                    confirmed: *confirmed,
                    dust: (refused.contains(coin) && !opened.contains(coin)) || under_minimum(usd),
                    spot: false,
                }
            })
            .collect();
        let words = |r: &Residual| {
            format!(
                "{} {}{}{}",
                self.display_name(&r.coin),
                r.szi,
                r.usd.map_or(String::new(), |usd| format!(" (${usd:.2})")),
                if r.confirmed {
                    String::new()
                } else {
                    let dex = v121::dex_words(hip3::split_coin(&r.coin).0);
                    format!(", as last seen: the account could not be read on {dex}")
                }
            )
        };
        let is_new = |r: &Residual| !r.dust && opened.contains(&r.coin);
        let list: Vec<String> = (rows.iter()).filter(|r| !is_new(r)).map(words).collect();
        let new: Vec<String> = (rows.iter()).filter(|r| is_new(r)).map(words).collect();
        // Only dust is left: a status, not an alarm. Nothing more is sent for it - an order under
        // the exchange's $10 minimum is refused however often it is asked for.
        let only_dust = rows.iter().all(|r| r.dust);
        // the same dust, seen again while the run waits for a dex: it was told of (the reads of
        // the dexes come in any order, and so do the rows)
        let told = &self.flat.residual;
        let same = |r: &Residual| {
            (told.iter()).any(|was| was.dust && was.coin == r.coin && was.szi == r.szi)
        };
        if only_dust && rows.len() == told.len() && rows.iter().all(same) {
            return;
        }
        // A run that leaves more than dust does not wait for the dexes that have not answered
        // since the press (FORCE FLATTEN has to be free): this alert names them. The dex of an
        // unconfirmed row is named by its row.
        let mut silent = self.flatten_unread_dexs();
        silent.retain(|dex| {
            let on_it = |r: &Residual| !r.confirmed && hip3::split_coin(&r.coin).0 == dex;
            !only_dust && !rows.iter().any(on_it)
        });
        // The closes went out and the account was not read since: what is left is not known. That
        // is no position the book did not take, and it is not called one.
        let only_new = !new.is_empty() && rows.iter().all(|r| r.dust || is_new(r));
        let unread = !only_dust && !only_new && {
            let mut older = rows.iter().filter(|r| !is_new(r));
            older.all(|r| r.dust || !r.confirmed)
        };
        // no close of it left the desk: the book was not even asked
        let unsent = (rows.iter()).all(|r| r.dust || is_new(r) || !sent_to.contains(&r.coin));
        let new = (!new.is_empty()).then(|| {
            format!(
                "OPENED AFTER THE PRESS of {reason}, and left open: {} - the account had been read without it since the press. Press FLATTEN ALL again to close it too, or close it by hand",
                new.join(", ")
            )
        });
        let mut text = if let Some(new) = new.as_ref().filter(|_| only_new) {
            new.clone()
        } else if only_dust {
            format!(
                "DUST (< $10) left after {reason}: {} - under Hyperliquid's $10 minimum order, so nothing more is sent for it. It carries no position risk worth an order; close it from the position's row (a 100 % close is taken below $10) or leave it",
                list.join(", ")
            )
        } else if refused_429 > 0 {
            // (v1.2.2) not the book's doing: closes of this run never reached it
            format!(
                "RESIDUAL POSITION REMAINS after {reason}: {} - the exchange answered HTTP 429 to {refused_429} of its closes: the request limit of this IP address (1200 of weight a minute, shared by every program behind the address) was spent, and those orders never reached the book. Stop what else polls Hyperliquid from this address, then press {reason} again, or close it by hand",
                list.join(", ")
            )
        } else if unsent {
            format!(
                "RESIDUAL POSITION REMAINS after {reason}: {} - no close of it could be sent: its book has nobody on the side that would take it, no price has come yet, or a pair still works on it. Press {reason} again once it trades, or close it by hand",
                list.join(", ")
            )
        } else if unread {
            format!(
                "{reason} UNVERIFIED: {} - its close was sent, and what is left of it is UNKNOWN until the account is read: KERF goes on asking and says so here. FORCE FLATTEN ({FORCE_CAP_PCT:.0}% CAP) sends a reduce-only close again, which never opens a position",
                list.join(", ")
            )
        } else {
            format!(
                "RESIDUAL POSITION REMAINS after {reason}: {} - the book did not take it within {cap_pct} % of the price at the press (the slippage cap). FORCE FLATTEN ({FORCE_CAP_PCT}% CAP) closes it now, or close it by hand",
                list.join(", ")
            )
        };
        if let Some(new) = new.as_ref().filter(|_| !only_new) {
            text.push_str(&format!(". {new}"));
        }
        // (the last word of a run comes after the one that named the dexes nobody could read)
        let named = |dex: &String| self.flat.unread_dexs.contains(dex);
        if !silent.is_empty() && !(last && silent.iter().all(named)) {
            text.push_str(&format!(
                ". Not read since the press: {} - a position there is UNKNOWN, not closed",
                v121::dexs_words(&silent)
            ));
            self.flat.unread_dexs = silent;
            self.flat.unread_ms = Some(started_ms);
        }
        self.log_exec(
            "panic",
            "flatten",
            "",
            text.clone(),
            match (only_dust, unread) {
                (true, _) => "dust",
                (_, true) => "unverified",
                _ if only_new => "opened after the press",
                _ => "residual",
            }
            .into(),
            only_dust,
            Timing::default(),
        );
        self.alert(
            if only_dust {
                AlertLevel::Info
            } else {
                AlertLevel::Critical
            },
            "",
            text,
        );
        self.flat.residual_ms = (!rows.is_empty()).then_some(now);
        self.flat.residual = rows;
        self.flat.residual_cap_pct = cap_pct;
        self.state_dirty = true;
    }

    /// The spot that hedges a perp short outside the pairs: per spot market linked to a perp
    /// (`carry_perp`), the tokens free in the wallet up to the size of that short, on the spot
    /// market's lot. What a working pair holds on either leg is the pair's own to close and is
    /// left out; a short hedged by two spot markets of one token is covered once.
    ///
    /// It is NOT sold by anything (v1.2.0): this spot is not a leg of a pair opened in KERF - an
    /// investment held beside a scalped short looks exactly like it. FLATTEN ALL closes the short
    /// and says, before and after, that this spot is left without a hedge.
    pub(super) fn carry_spot_outside_pairs(&self) -> Vec<(String, Decimal)> {
        // nothing is hedged without a short
        if !self
            .open_positions()
            .iter()
            .any(|(_, szi)| *szi < Decimal::ZERO)
        {
            return Vec::new();
        }
        let pairs_on = |coin: &str| -> Decimal {
            self.pairs
                .values()
                .filter(|p| !p.is_terminal() || p.holds_position())
                .map(|p| p.position_on(coin))
                .sum()
        };
        let mut markets: Vec<(String, String, u32)> = self
            .universe
            .spot_markets()
            .filter_map(|m| Some((m.coin.clone(), m.carry_perp.clone()?, m.sz_decimals)))
            .collect();
        markets.sort();
        let mut short_left: HashMap<String, Decimal> = HashMap::new();
        let mut out = Vec::new();
        for (coin, perp, sz_decimals) in markets {
            let short = *short_left.entry(perp.clone()).or_insert_with(|| {
                let outside = self.position_of(&perp) - pairs_on(&perp);
                (-outside).max(Decimal::ZERO)
            });
            if short.is_zero() {
                continue;
            }
            // unknown balance: nothing is sold on a guess
            let Some(free) = self.spot_free(&coin, None) else {
                continue;
            };
            let own = (free - pairs_on(&coin).max(Decimal::ZERO)).max(Decimal::ZERO);
            let hedge = px::round_sz(own.min(short), sz_decimals);
            if hedge.is_zero() {
                continue;
            }
            short_left.insert(perp, short - hedge);
            out.push((coin, hedge));
        }
        out
    }

    /// A verdict in the middle of a run named the dexes that had not answered by then. Those read
    /// since are unknown no longer; a position found there was closed or told of by the run itself.
    fn flatten_unread_answered(&mut self, flatten: &Flatten) {
        let named = std::mem::take(&mut self.flat.unread_dexs);
        let (still, read): (Vec<String>, Vec<String>) = {
            let since = flatten.started_ms;
            let unread = v121::dexs_unread_since(&named, &self.dex_requested_ms, since);
            named.into_iter().partition(|dex| unread.contains(dex))
        };
        if still.is_empty() {
            self.flat.unread_ms = None;
        }
        self.flat.unread_dexs = still;
        let open = self.open_positions();
        let empty: Vec<String> = read
            .into_iter()
            .filter(|dex| !(open.iter()).any(|(coin, _)| hip3::split_coin(coin).0 == dex))
            .collect();
        if empty.is_empty() {
            return;
        }
        let text = format!(
            "{}: {} did not answer at first and is read now: no position there",
            flatten.reason,
            v121::dexs_words(&empty)
        );
        self.log_exec(
            "panic",
            "flatten",
            "",
            text.clone(),
            "flat".into(),
            true,
            Timing::default(),
        );
        self.alert(AlertLevel::Info, "", text);
    }

    /// A run ended (no sweep is due any more): what it did, for the log and `state.flatten.last`.
    pub(super) fn flatten_finished(&mut self, mut flatten: Flatten, now: u64) {
        let took_ms = now.saturating_sub(flatten.started_ms);
        // a position is open that nothing was said of: its close could not be sent
        let mut open = self.open_positions();
        open.retain(|(_, szi)| !szi.is_zero());
        let told = |coin: &str| self.flat.residual.iter().any(|r| r.coin == coin);
        if open.iter().any(|(coin, _)| !told(coin)) {
            let live = self.exec_mode == ExecMode::Live;
            self.flatten = Some(flatten);
            let left = open
                .into_iter()
                .map(|(coin, szi)| {
                    let read = !live || !self.flatten_position_stale(&coin, now);
                    (coin, szi, read)
                })
                .collect();
            self.flatten_left(left, now, true);
            let Some(back) = self.flatten.take() else {
                return;
            };
            flatten = back;
        }
        // (v1.2.1) a dex the run could not read is not "flat": its positions are unknown
        self.flatten_unread_answered(&flatten);
        let unread = !self.flat.unread_dexs.is_empty();
        let clean = self.flat.residual.is_empty() && !unread;
        self.flat.last = Some(json!({
            "reason": flatten.reason,
            "started_ms": flatten.started_ms,
            "rounds_sent": flatten.step,
            // (v1.2.2) closes the exchange answered with HTTP 429 (they never reached the book)
            "refused_429": flatten.refused_429,
            // one cap per round that went out: `caps_pct.len() == rounds_sent`
            "caps_pct": flatten.caps_bps.iter().take(flatten.step).map(|bps| bps / 100.0).collect::<Vec<_>>(),
            "flat_ms": flatten.flat_ms,
            "took_ms": took_ms,
            "unread_dexs": self.flat.unread_dexs,
            "state": if clean {
                "flat"
            } else if self.flat.residual.iter().any(|r| !r.dust) {
                "residual"
            } else if unread {
                "unverified"
            } else {
                "dust"
            },
            "residual": self.flat.residual.len(),
        }));
        if clean && flatten.step > 0 {
            let text = match flatten.flat_ms {
                Some(flat) => format!(
                    "{}: no position is left ({} closing round(s), flat {flat} ms after the press)",
                    flatten.reason, flatten.step
                ),
                None => format!(
                    "{}: no position is left ({} closing round(s))",
                    flatten.reason, flatten.step
                ),
            };
            self.log_exec(
                "panic",
                "flatten",
                "",
                text,
                "flat".into(),
                true,
                Timing::default(),
            );
        }
        self.state_dirty = true;
    }

    /// Once a tick: a residual that is gone (closed by hand, by FORCE FLATTEN, by a stop) is no
    /// longer shown, and a run notes the moment the account first showed no position.
    pub(super) fn flatten_watch(&mut self, now: u64) {
        if self.flat.residual.is_empty() && self.flatten.is_none() {
            return;
        }
        let open = self.open_positions();
        if let Some(flatten) = self.flatten.as_mut() {
            if flatten.flat_ms.is_none() && flatten.step > 0 && open.is_empty() {
                flatten.flat_ms = Some(now.saturating_sub(flatten.started_ms));
                self.state_dirty = true;
            }
        }
        if !self.flat.residual.is_empty() {
            let before = self.flat.residual.len();
            self.flat
                .residual
                .retain(|r| open.iter().any(|(coin, _)| *coin == r.coin));
            if self.flat.residual.len() != before {
                if self.flat.residual.is_empty() {
                    self.flat.residual_ms = None;
                    self.log_exec(
                        "panic",
                        "flatten",
                        "",
                        "the residual position is closed: nothing is left of FLATTEN ALL".into(),
                        "flat".into(),
                        true,
                        Timing::default(),
                    );
                }
                self.state_dirty = true;
            }
        }
    }
}
