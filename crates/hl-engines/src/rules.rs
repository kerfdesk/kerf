// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! No-code rules: a rule watches one market and, when its triggers become true, fires its actions
//! (an alert, a Smart Maker order, a close, a cancel, a pause of every rule).
//!
//! The book of rules is a pure state machine. The desk hands it what it knows about each watched
//! market ([`Facts`]) on every evaluation and carries out the actions it returns; nothing here
//! reaches the network. A rule fires on an edge, when its combined condition turns true, and only
//! within its limits: a cooldown after each fire, a number of fires in any 60 minutes, and for the
//! actions that place orders the dollars it may send in any 60 minutes. On a live desk the actions
//! that touch the exchange run only for a rule armed for live; otherwise the rule alerts with what
//! it would have done. An edge that arrives while rules are paused, the rule is cooling down or its
//! hourly count is spent is let go: the rule fires again only after its condition turns false and
//! true again.

use std::collections::VecDeque;

use serde::{Deserialize, Serialize};

use crate::microstructure::BookSide;
use crate::ref_move::{
    MoveDirection, RefBoard, RefVenue, MAX_LEADER_COINS, MAX_MOVE_BPS, MAX_MOVE_WINDOW_MS,
    MIN_MOVE_BPS, MIN_MOVE_WINDOW_MS, NEEDS_FEEDS,
};
use crate::xray::Intent;

pub const MAX_RULES: usize = 32;
pub const MAX_TRIGGERS: usize = 6;
pub const MAX_ACTIONS: usize = 4;
/// Markets the enabled rules may watch at once (each one is followed: book and trades).
pub const MAX_RULE_COINS: usize = 8;
pub const LOG_KEPT: usize = 100;
pub const MAX_COOLDOWN_S: u64 = 86_400;
pub const MAX_FIRES_PER_HOUR: u32 = 60;
pub const MAX_NOTIONAL_USD: f64 = 1_000_000.0;
pub const MIN_ORDER_USD: f64 = 10.0;
/// An absorption counts for this long after it was seen.
pub const ABSORPTION_WINDOW_MS: u64 = 5_000;
/// A large print counts for this long after it was seen.
pub const PRINT_WINDOW_MS: u64 = 10_000;
pub const MIN_WHALE_USD: f64 = 10_000.0;
pub const MAX_KEYWORDS: usize = 8;
/// How long `pause_smart_maker` may hold the desk's passive engines.
pub const MIN_PAUSE_S: u64 = 1;
pub const MAX_PAUSE_S: u64 = 300;
const HOUR_MS: u64 = 3_600_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Match {
    /// every trigger holds
    #[default]
    All,
    /// one trigger holds
    Any,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AbsorbSide {
    Bid,
    Ask,
    Any,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrintSide {
    Buy,
    Sell,
    Any,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MagnetSide {
    Longs,
    Shorts,
    Any,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PositionState {
    Flat,
    Long,
    Short,
}

fn default_news_window() -> u64 {
    60
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Trigger {
    PriceAbove {
        px: f64,
    },
    PriceBelow {
        px: f64,
    },
    ObiAbove {
        value: f64,
    },
    ObiBelow {
        value: f64,
    },
    VpinAbove {
        value: f64,
    },
    Absorption {
        side: AbsorbSide,
    },
    WhalePrint {
        min_usd: f64,
        side: PrintSide,
        #[serde(default)]
        intents: Vec<Intent>,
    },
    MagnetNear {
        within_bps: f64,
        #[serde(default)]
        min_usd: f64,
        side: MagnetSide,
    },
    FundingAbove {
        bps_per_hour: f64,
    },
    FundingBelow {
        bps_per_hour: f64,
    },
    SpreadBelow {
        bps: f64,
    },
    PnlAbove {
        usd: f64,
    },
    PnlBelow {
        usd: f64,
    },
    Position {
        state: PositionState,
    },
    TimeBetween {
        from: String,
        to: String,
    },
    News {
        keywords: Vec<String>,
        #[serde(default = "default_news_window")]
        window_s: u64,
    },
    /// A leading market moved `bps` or more within `window_ms` on a venue of the read-only feeds
    /// (needs them on). Judged when a quote arrives, not only on the rule tick.
    ReferenceMove {
        venue: RefVenue,
        /// the leader as Hyperliquid names it: BTC, ETH, kPEPE
        coin: String,
        bps: f64,
        window_ms: u64,
        direction: MoveDirection,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Side {
    Buy,
    Sell,
}

/// Which markets `cancel_makers` pulls the resting maker orders of.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MakerScope {
    /// every market but the leader(s) the rule's reference triggers name (the rule's own market
    /// when it has none)
    Alts,
    /// every market
    All,
    /// the rule's own market
    Market,
}

impl MakerScope {
    pub fn label(self) -> &'static str {
        match self {
            MakerScope::Alts => "the alts",
            MakerScope::All => "every market",
            MakerScope::Market => "this market",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Action {
    Alert {
        #[serde(default)]
        text: Option<String>,
    },
    SmartMaker {
        side: Side,
        usd: f64,
        #[serde(default)]
        offset_ticks: i32,
        #[serde(default)]
        stop_pct: Option<f64>,
        #[serde(default)]
        reduce_only: bool,
    },
    ClosePosition {
        fraction: f64,
        #[serde(default)]
        maker: bool,
    },
    CancelOrders {},
    PauseRules {},
    /// Pulls the resting maker orders of the desk's engines and its plain limit orders in the
    /// scope; stops and take-profits stay.
    CancelMakers {
        scope: MakerScope,
    },
    /// Holds the desk's passive engines for `seconds`: no new quote, resting quotes pulled,
    /// positions and stops untouched; they go on by themselves when the time is up.
    PauseSmartMaker {
        seconds: u64,
    },
}

impl Action {
    /// Whether it acts on the exchange (and so needs a rule armed for live on a live desk).
    pub fn touches_exchange(&self) -> bool {
        matches!(
            self,
            Action::SmartMaker { .. }
                | Action::ClosePosition { .. }
                | Action::CancelOrders {}
                | Action::CancelMakers { .. }
                | Action::PauseSmartMaker { .. }
        )
    }

    /// The dollars it sends that count against the rule's hourly cap (a close only reduces).
    pub fn notional_usd(&self) -> f64 {
        match self {
            Action::SmartMaker { usd, .. } => *usd,
            _ => 0.0,
        }
    }

    pub fn label(&self) -> String {
        match self {
            Action::Alert { .. } => "alert".into(),
            Action::SmartMaker {
                side,
                usd,
                reduce_only,
                ..
            } => format!(
                "Smart Maker {} ${usd:.0}{}",
                match side {
                    Side::Buy => "buy",
                    Side::Sell => "sell",
                },
                if *reduce_only { " reduce-only" } else { "" }
            ),
            Action::ClosePosition { fraction, maker } => format!(
                "close {:.0}% {}",
                fraction * 100.0,
                if *maker { "as a maker" } else { "at market" }
            ),
            Action::CancelOrders {} => "cancel the market's orders".into(),
            Action::PauseRules {} => "pause all rules".into(),
            Action::CancelMakers { scope } => format!("cancel makers on {}", scope.label()),
            Action::PauseSmartMaker { seconds } => format!("pause Smart Maker {seconds} s"),
        }
    }
}

fn default_cooldown() -> u64 {
    60
}

fn default_fires() -> u32 {
    4
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Rule {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub coin: String,
    #[serde(default, rename = "match")]
    pub match_: Match,
    pub triggers: Vec<Trigger>,
    pub actions: Vec<Action>,
    #[serde(default = "default_cooldown")]
    pub cooldown_s: u64,
    #[serde(default = "default_fires")]
    pub max_fires_per_hour: u32,
    #[serde(default)]
    pub max_notional_usd: Option<f64>,
    /// on a live desk its exchange actions run; otherwise they are only alerted
    #[serde(default)]
    pub live: bool,
}

/// "HH:MM" (UTC) as minutes of the day.
fn minutes_of(text: &str) -> Option<u32> {
    let (h, m) = text.trim().split_once(':')?;
    let (h, m) = (h.parse::<u32>().ok()?, m.parse::<u32>().ok()?);
    (h < 24 && m < 60 && text.trim().len() <= 5).then_some(h * 60 + m)
}

fn finite_in(value: f64, lo: f64, hi: f64) -> bool {
    value.is_finite() && value >= lo && value <= hi
}

impl Trigger {
    fn check(&self) -> Result<(), String> {
        let bad = |what: &str| Err(what.to_string());
        match self {
            Trigger::PriceAbove { px } | Trigger::PriceBelow { px } => {
                if !(px.is_finite() && *px > 0.0) {
                    return bad("a price trigger needs a price above 0");
                }
            }
            Trigger::ObiAbove { value } | Trigger::ObiBelow { value } => {
                if !finite_in(*value, -1.0, 1.0) {
                    return bad("the book imbalance is -1 to 1");
                }
            }
            Trigger::VpinAbove { value } => {
                if !finite_in(*value, 0.0, 1.0) {
                    return bad("VPIN is 0 to 1");
                }
            }
            Trigger::Absorption { .. } | Trigger::Position { .. } => {}
            Trigger::WhalePrint { min_usd, .. } => {
                if !finite_in(*min_usd, MIN_WHALE_USD, 1e10) {
                    return bad("a large print is $10,000 or more");
                }
            }
            Trigger::MagnetNear {
                within_bps,
                min_usd,
                ..
            } => {
                if !finite_in(*within_bps, 1.0, 2_500.0) {
                    return bad("a liquidation zone is looked for within 1 to 2,500 bps");
                }
                if !finite_in(*min_usd, 0.0, 1e12) {
                    return bad("the zone's size is $0 or more");
                }
            }
            Trigger::FundingAbove { bps_per_hour } | Trigger::FundingBelow { bps_per_hour } => {
                if !finite_in(*bps_per_hour, -10_000.0, 10_000.0) {
                    return bad("funding is given in bps per hour");
                }
            }
            Trigger::SpreadBelow { bps } => {
                if !(bps.is_finite() && *bps > 0.0 && *bps <= 10_000.0) {
                    return bad("the spread is above 0 bps");
                }
            }
            Trigger::PnlAbove { usd } | Trigger::PnlBelow { usd } => {
                if !usd.is_finite() {
                    return bad("the P&L is a dollar amount");
                }
            }
            Trigger::TimeBetween { from, to } => {
                if minutes_of(from).is_none() || minutes_of(to).is_none() {
                    return bad("times are HH:MM (UTC)");
                }
                if minutes_of(from) == minutes_of(to) {
                    return bad("the window needs two different times");
                }
            }
            Trigger::News { keywords, window_s } => {
                if keywords.is_empty() || keywords.len() > MAX_KEYWORDS {
                    return bad("news needs 1 to 8 keywords");
                }
                if keywords
                    .iter()
                    .any(|k| k.trim().is_empty() || k.chars().count() > 40)
                {
                    return bad("a keyword is 1 to 40 characters");
                }
                if !(5..=600).contains(window_s) {
                    return bad("news counts for 5 to 600 s");
                }
            }
            Trigger::ReferenceMove {
                coin,
                bps,
                window_ms,
                ..
            } => {
                if coin.is_empty()
                    || coin.len() > 20
                    || !coin.chars().all(|c| c.is_ascii_alphanumeric())
                {
                    return bad("the leading market is a name like BTC, ETH or kPEPE");
                }
                if !finite_in(*bps, MIN_MOVE_BPS, MAX_MOVE_BPS) {
                    return bad("a move is 1 to 2,000 bps");
                }
                if !(MIN_MOVE_WINDOW_MS..=MAX_MOVE_WINDOW_MS).contains(window_ms) {
                    return bad("a move is judged over 100 ms to 30 s");
                }
            }
        }
        Ok(())
    }

    /// The leading market a `reference_move` trigger follows, with its venue.
    pub fn leader(&self) -> Option<(RefVenue, &str)> {
        match self {
            Trigger::ReferenceMove { venue, coin, .. } => Some((*venue, coin.as_str())),
            _ => None,
        }
    }
}

impl Rule {
    /// The rule as given, or why it cannot be used.
    pub fn checked(mut self) -> Result<Rule, String> {
        self.name = self.name.trim().to_string();
        self.coin = self.coin.trim().to_string();
        if self.name.is_empty() || self.name.chars().count() > 48 {
            return Err("a rule needs a name of 1 to 48 characters".into());
        }
        if self.coin.is_empty() || self.coin.len() > 40 {
            return Err("a rule watches one market".into());
        }
        if self.triggers.is_empty() || self.triggers.len() > MAX_TRIGGERS {
            return Err(format!("a rule has 1 to {MAX_TRIGGERS} triggers"));
        }
        if self.actions.is_empty() || self.actions.len() > MAX_ACTIONS {
            return Err(format!("a rule has 1 to {MAX_ACTIONS} actions"));
        }
        if self.cooldown_s > MAX_COOLDOWN_S {
            return Err("the cooldown is at most 86,400 s (a day)".into());
        }
        if !(1..=MAX_FIRES_PER_HOUR).contains(&self.max_fires_per_hour) {
            return Err(format!(
                "a rule fires 1 to {MAX_FIRES_PER_HOUR} times an hour"
            ));
        }
        for trigger in &self.triggers {
            trigger.check()?;
        }
        for action in &self.actions {
            match action {
                Action::Alert { text } => {
                    if text.as_ref().is_some_and(|t| t.chars().count() > 120) {
                        return Err("an alert's text is at most 120 characters".into());
                    }
                }
                Action::SmartMaker {
                    usd,
                    offset_ticks,
                    stop_pct,
                    ..
                } => {
                    if !finite_in(*usd, MIN_ORDER_USD, MAX_NOTIONAL_USD) {
                        return Err("a Smart Maker order is $10 or more".into());
                    }
                    if !(-5..=20).contains(offset_ticks) {
                        return Err("the price offset is -5 to 20 ticks".into());
                    }
                    if stop_pct.is_some_and(|s| !finite_in(s, 0.1, 50.0)) {
                        return Err("the exchange stop is 0.1% to 50% from the entry".into());
                    }
                }
                Action::ClosePosition { fraction, .. } => {
                    if !finite_in(*fraction, 0.01, 1.0) {
                        return Err("a close takes 1% to 100% of the position".into());
                    }
                }
                Action::CancelOrders {} | Action::PauseRules {} | Action::CancelMakers { .. } => {}
                Action::PauseSmartMaker { seconds } => {
                    if !(MIN_PAUSE_S..=MAX_PAUSE_S).contains(seconds) {
                        return Err("the Smart Maker is paused for 1 to 300 s".into());
                    }
                }
            }
        }
        if self.actions.iter().any(|a| a.notional_usd() > 0.0) {
            let Some(cap) = self.max_notional_usd else {
                return Err(
                    "a rule that places orders needs Max notional: the most it may send in an hour"
                        .into(),
                );
            };
            if !finite_in(cap, MIN_ORDER_USD, MAX_NOTIONAL_USD) {
                return Err("Max notional is $10 to $1,000,000 an hour".into());
            }
            let per_fire: f64 = self.actions.iter().map(Action::notional_usd).sum();
            if per_fire > cap {
                return Err(format!(
                    "one fire sends ${per_fire:.0}, more than Max notional ${cap:.0}"
                ));
            }
        } else if let Some(cap) = self.max_notional_usd {
            if !finite_in(cap, 0.0, MAX_NOTIONAL_USD) {
                return Err("Max notional is $10 to $1,000,000 an hour".into());
            }
        }
        Ok(self)
    }

    pub fn needs_news(&self) -> bool {
        self.triggers
            .iter()
            .any(|t| matches!(t, Trigger::News { .. }))
    }

    /// Whether a trigger reads a leading market on another venue (the read-only feeds).
    pub fn needs_reference(&self) -> bool {
        self.triggers.iter().any(|t| t.leader().is_some())
    }

    /// The leading markets its triggers name, each once.
    pub fn leaders(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for (_, coin) in self.triggers.iter().filter_map(Trigger::leader) {
            if !out.iter().any(|c| c == coin) {
                out.push(coin.to_string());
            }
        }
        out
    }
}

/// A large print of the market, from X-Ray.
#[derive(Debug, Clone, PartialEq)]
pub struct PrintFact {
    pub at_ms: u64,
    pub usd: f64,
    pub buy: bool,
    pub intent: Option<Intent>,
}

/// A liquidation zone of the market, from X-Ray.
#[derive(Debug, Clone, PartialEq)]
pub struct MagnetFact {
    /// the zone holds long positions (it lies under the price)
    pub longs: bool,
    pub usd: f64,
    pub distance_bps: f64,
}

/// A news item, lower-cased for matching.
#[derive(Debug, Clone, PartialEq)]
pub struct NewsFact {
    pub at_ms: u64,
    pub text: String,
    pub coins: Vec<String>,
}

/// What the desk knows about one market at an evaluation.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Facts {
    pub mid: Option<f64>,
    pub spread_bps: Option<f64>,
    pub obi: Option<f64>,
    pub vpin: Option<f64>,
    /// when the last absorption at the bid and at the ask was seen
    pub absorbed_bid_ms: Option<u64>,
    pub absorbed_ask_ms: Option<u64>,
    pub prints: Vec<PrintFact>,
    pub magnets: Vec<MagnetFact>,
    /// whether X-Ray reads this market (otherwise prints and zones are unknown, not absent)
    pub xray: bool,
    /// the smallest print X-Ray keeps (smaller ones only of the wallets the person watches)
    pub prints_from_usd: f64,
    pub funding_bps_per_hour: Option<f64>,
    /// the signed position size; `None` while the account is not read yet
    pub position: Option<f64>,
    pub upnl: Option<f64>,
    pub news: Vec<NewsFact>,
    pub news_allowed: bool,
}

impl Facts {
    pub fn absorbed(&mut self, side: BookSide, at_ms: u64) {
        let slot = match side {
            BookSide::Bid => &mut self.absorbed_bid_ms,
            BookSide::Ask => &mut self.absorbed_ask_ms,
        };
        *slot = Some(slot.map_or(at_ms, |t| t.max(at_ms)));
    }
}

fn signed(value: f64, digits: usize) -> String {
    format!("{value:+.digits$}")
}

fn money(value: f64) -> String {
    let a = value.abs();
    let sign = if value < 0.0 { "-" } else { "" };
    if a >= 1e6 {
        format!("{sign}${:.1}M", a / 1e6)
    } else if a >= 1e3 {
        format!("{sign}${:.0}k", a / 1e3)
    } else {
        format!("{sign}${a:.0}")
    }
}

impl Trigger {
    /// Whether it holds now (`None`: the desk does not have what it looks at) and the reading.
    /// A reference trigger has no leaders to look at here: use [`Trigger::eval_with`].
    pub fn eval(&self, f: &Facts, coin: &str, now_ms: u64) -> (Option<bool>, String) {
        self.eval_with(f, &RefBoard::default(), coin, now_ms)
    }

    /// [`Trigger::eval`] with the leading markets of the read-only feeds (`refs`).
    pub fn eval_with(
        &self,
        f: &Facts,
        refs: &RefBoard,
        coin: &str,
        now_ms: u64,
    ) -> (Option<bool>, String) {
        let num = |v: Option<f64>, name: &str, digits: usize| match v {
            Some(v) => format!("{name} {v:.digits$}"),
            None => format!("{name} -"),
        };
        match self {
            Trigger::PriceAbove { px } => (f.mid.map(|m| m > *px), num(f.mid, "mid", 2)),
            Trigger::PriceBelow { px } => (f.mid.map(|m| m < *px), num(f.mid, "mid", 2)),
            Trigger::ObiAbove { value } => (
                f.obi.map(|o| o > *value),
                f.obi
                    .map_or("OBI -".into(), |o| format!("OBI {}", signed(o, 2))),
            ),
            Trigger::ObiBelow { value } => (
                f.obi.map(|o| o < *value),
                f.obi
                    .map_or("OBI -".into(), |o| format!("OBI {}", signed(o, 2))),
            ),
            Trigger::VpinAbove { value } => (
                f.vpin.map(|v| v >= *value),
                f.vpin
                    .map_or("VPIN has no value yet".into(), |v| format!("VPIN {v:.2}")),
            ),
            Trigger::Absorption { side } => {
                let recent = |t: Option<u64>| {
                    t.is_some_and(|t| now_ms.saturating_sub(t) <= ABSORPTION_WINDOW_MS)
                };
                let (bid, ask) = (recent(f.absorbed_bid_ms), recent(f.absorbed_ask_ms));
                let hit = match side {
                    AbsorbSide::Bid => bid,
                    AbsorbSide::Ask => ask,
                    AbsorbSide::Any => bid || ask,
                };
                let reading = match (bid, ask) {
                    (true, true) => "absorption at the bid and the ask",
                    (true, false) => "absorption at the bid",
                    (false, true) => "absorption at the ask",
                    (false, false) => "no absorption",
                };
                (f.mid.map(|_| hit), reading.into())
            }
            Trigger::WhalePrint {
                min_usd,
                side,
                intents,
            } => {
                if !f.xray {
                    return (None, "X-Ray does not read this market".into());
                }
                let best = f
                    .prints
                    .iter()
                    .filter(|p| now_ms.saturating_sub(p.at_ms) <= PRINT_WINDOW_MS)
                    .filter(|p| p.usd >= *min_usd)
                    .filter(|p| match side {
                        PrintSide::Buy => p.buy,
                        PrintSide::Sell => !p.buy,
                        PrintSide::Any => true,
                    })
                    .filter(|p| {
                        intents.is_empty() || p.intent.is_some_and(|i| intents.contains(&i))
                    })
                    .max_by(|a, b| a.usd.total_cmp(&b.usd));
                match best {
                    Some(p) => (
                        Some(true),
                        format!(
                            "{} {}{}",
                            if p.buy { "buy" } else { "sell" },
                            money(p.usd),
                            p.intent
                                .map_or(String::new(), |i| format!(" {}", i.label()))
                        ),
                    ),
                    // a sum under what X-Ray keeps waits for a print nobody will show it
                    None if *min_usd < f.prints_from_usd => (
                        Some(false),
                        format!(
                            "no print; X-Ray keeps prints from {}",
                            money(f.prints_from_usd)
                        ),
                    ),
                    None => (Some(false), "no print".into()),
                }
            }
            Trigger::MagnetNear {
                within_bps,
                min_usd,
                side,
            } => {
                if !f.xray {
                    return (None, "X-Ray does not read this market".into());
                }
                let near = f
                    .magnets
                    .iter()
                    .filter(|m| m.usd >= *min_usd && m.distance_bps.abs() <= *within_bps)
                    .filter(|m| match side {
                        MagnetSide::Longs => m.longs,
                        MagnetSide::Shorts => !m.longs,
                        MagnetSide::Any => true,
                    })
                    .min_by(|a, b| a.distance_bps.abs().total_cmp(&b.distance_bps.abs()));
                match near {
                    Some(m) => (
                        Some(true),
                        format!(
                            "{} {} at {:+.0} bps",
                            if m.longs { "longs" } else { "shorts" },
                            money(m.usd),
                            m.distance_bps
                        ),
                    ),
                    None => (Some(false), "no zone near".into()),
                }
            }
            Trigger::FundingAbove { bps_per_hour } => (
                f.funding_bps_per_hour.map(|r| r > *bps_per_hour),
                num(f.funding_bps_per_hour, "funding bps/h", 3),
            ),
            Trigger::FundingBelow { bps_per_hour } => (
                f.funding_bps_per_hour.map(|r| r < *bps_per_hour),
                num(f.funding_bps_per_hour, "funding bps/h", 3),
            ),
            Trigger::SpreadBelow { bps } => (
                f.spread_bps.map(|s| s < *bps),
                num(f.spread_bps, "spread bps", 2),
            ),
            Trigger::PnlAbove { usd } | Trigger::PnlBelow { usd } => {
                let held = f.position.map(|p| p != 0.0);
                match (held, f.upnl) {
                    (None, _) => (None, "the position is not read yet".into()),
                    (Some(false), _) => (Some(false), "flat".into()),
                    (Some(true), Some(pnl)) => (
                        Some(match self {
                            Trigger::PnlAbove { .. } => pnl > *usd,
                            _ => pnl < *usd,
                        }),
                        format!("P&L {}", money(pnl)),
                    ),
                    (Some(true), None) => (None, "no P&L yet".into()),
                }
            }
            Trigger::Position { state } => match f.position {
                None => (None, "the position is not read yet".into()),
                Some(p) => {
                    let now = if p > 0.0 {
                        PositionState::Long
                    } else if p < 0.0 {
                        PositionState::Short
                    } else {
                        PositionState::Flat
                    };
                    (
                        Some(now == *state),
                        match now {
                            PositionState::Long => "long",
                            PositionState::Short => "short",
                            PositionState::Flat => "flat",
                        }
                        .into(),
                    )
                }
            },
            Trigger::TimeBetween { from, to } => {
                let (Some(a), Some(b)) = (minutes_of(from), minutes_of(to)) else {
                    return (None, "bad times".into());
                };
                let minute = ((now_ms / 60_000) % 1_440) as u32;
                let inside = if a < b {
                    minute >= a && minute < b
                } else {
                    minute >= a || minute < b
                };
                (
                    Some(inside),
                    format!("{:02}:{:02} UTC", minute / 60, minute % 60),
                )
            }
            Trigger::News { keywords, window_s } => {
                if !f.news_allowed {
                    return (None, "news needs --allow-reference-feeds".into());
                }
                let window = window_s * 1_000;
                let hit = f
                    .news
                    .iter()
                    .filter(|n| now_ms.saturating_sub(n.at_ms) <= window)
                    .find(|n| news_matches(keywords, coin, &n.text, &n.coins));
                match hit {
                    Some(n) => (
                        Some(true),
                        format!("news: {}", n.text.chars().take(60).collect::<String>()),
                    ),
                    None => (Some(false), "no news".into()),
                }
            }
            Trigger::ReferenceMove {
                venue,
                coin: leader,
                bps,
                window_ms,
                direction,
            } => {
                if !refs.allowed() {
                    return (None, NEEDS_FEEDS.into());
                }
                match refs.best(*venue, leader, *direction, now_ms, *window_ms) {
                    None => (None, format!("{leader} on {}: no quote yet", venue.name())),
                    Some((feed, reading)) => (
                        // a hair of slack: 15 bps of price arithmetic is 14.999999999999998
                        Some(reading.moved(*direction) + 1e-9 >= *bps),
                        format!(
                            "{leader} {} {:+.1} bps in {} ms",
                            feed.name(),
                            reading.signed(*direction),
                            window_ms
                        ),
                    ),
                }
            }
        }
    }
}

/// Whether a news item matches a rule's keywords on its market: a keyword in the headline (any
/// case), and an item that names its markets must name this one.
pub fn news_matches(keywords: &[String], coin: &str, headline: &str, coins: &[String]) -> bool {
    let text = headline.to_lowercase();
    (coins.is_empty() || coins.iter().any(|c| c.eq_ignore_ascii_case(coin)))
        && keywords.iter().any(|k| {
            let k = k.trim().to_lowercase();
            !k.is_empty() && text.contains(&k)
        })
}

/// An action as the book hands it to the desk: carry it out, or say why it was skipped.
#[derive(Debug, Clone, PartialEq)]
pub struct Planned {
    pub action: Action,
    /// why it is not carried out (the desk alerts instead), `None` to carry it out
    pub skip: Option<String>,
}

/// A rule that fired: what the desk is to do.
#[derive(Debug, Clone, PartialEq)]
pub struct Firing {
    pub rule_id: String,
    pub name: String,
    pub coin: String,
    pub why: String,
    pub actions: Vec<Planned>,
    /// the leading markets its reference triggers name (what `cancel_makers` on the alts spares)
    pub leaders: Vec<String>,
}

/// What became of one action of a fire.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ActionResult {
    pub kind: &'static str,
    pub ok: bool,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Fire {
    pub t_ms: u64,
    pub rule_id: String,
    pub name: String,
    pub coin: String,
    pub why: String,
    pub paper: bool,
    pub actions: Vec<ActionResult>,
}

impl Action {
    pub fn kind(&self) -> &'static str {
        match self {
            Action::Alert { .. } => "alert",
            Action::SmartMaker { .. } => "smart_maker",
            Action::ClosePosition { .. } => "close_position",
            Action::CancelOrders {} => "cancel_orders",
            Action::PauseRules {} => "pause_rules",
            Action::CancelMakers { .. } => "cancel_makers",
            Action::PauseSmartMaker { .. } => "pause_smart_maker",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
struct RuleState {
    now: Option<bool>,
    truth: Vec<Option<bool>>,
    readings: Vec<String>,
    last_fired_ms: Option<u64>,
    fires: VecDeque<u64>,
    sent: VecDeque<(u64, f64)>,
    /// why the last edge did not fire
    held: Option<String>,
}

impl RuleState {
    fn forget_before(&mut self, now_ms: u64) {
        let from = now_ms.saturating_sub(HOUR_MS);
        while self.fires.front().is_some_and(|t| *t <= from) {
            self.fires.pop_front();
        }
        while self.sent.front().is_some_and(|(t, _)| *t <= from) {
            self.sent.pop_front();
        }
    }

    fn sent_hour(&self) -> f64 {
        self.sent.iter().map(|(_, usd)| usd).sum()
    }
}

/// What a rule that is on but not armed for a live desk says about itself, on a live desk.
pub const DRY_LIVE: &str = "alerts only: not armed for a live desk";
/// The same on a paper desk, where its actions are carried out on paper.
pub const DRY_PAPER: &str = "fires on paper only: not armed for a live desk";

/// How a rule stands, for the matrix.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RuleStatus {
    /// armed, dry, cooling, capped, off, paused, no_data or needs_feeds
    pub status: &'static str,
    pub detail: String,
    pub now: Option<bool>,
    pub truth: Vec<Option<bool>>,
    pub readings: Vec<String>,
    pub last_fired_ms: Option<u64>,
    pub fires_hour: u32,
    pub notional_hour: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RuleView {
    #[serde(flatten)]
    pub rule: Rule,
    pub state: RuleStatus,
}

/// The rules of a desk, their states and the log of fires.
#[derive(Debug, Clone, Default)]
pub struct RuleBook {
    rules: Vec<Rule>,
    states: Vec<RuleState>,
    paused: bool,
    paused_reason: Option<String>,
    log: VecDeque<Fire>,
    next_id: u32,
    changed: bool,
    /// the leading markets of the read-only feeds, for `reference_move`
    refs: RefBoard,
}

/// The saved part of a rule book.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SavedRules {
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub paused_reason: Option<String>,
    #[serde(default)]
    pub rules: Vec<Rule>,
}

impl RuleBook {
    /// The rules read back from a file: each one checked again, a broken one left out with why.
    pub fn restore(saved: SavedRules) -> (RuleBook, Vec<String>) {
        let mut book = RuleBook {
            paused: saved.paused,
            paused_reason: saved.paused_reason,
            ..RuleBook::default()
        };
        let mut notes = Vec::new();
        for rule in saved.rules.into_iter().take(MAX_RULES) {
            let id = rule.id.clone();
            match rule.checked() {
                Ok(rule) if !rule.id.is_empty() && book.index(&rule.id).is_none() => {
                    book.bump_id(&rule.id);
                    book.rules.push(rule);
                    book.states.push(RuleState::default());
                }
                Ok(_) => notes.push(format!("rule '{id}' left out: no id, or the id twice")),
                Err(e) => notes.push(format!("rule '{id}' left out: {e}")),
            }
        }
        (book, notes)
    }

    pub fn saved(&self) -> SavedRules {
        SavedRules {
            paused: self.paused,
            paused_reason: self.paused_reason.clone(),
            rules: self.rules.clone(),
        }
    }

    fn bump_id(&mut self, id: &str) {
        if let Some(n) = id.strip_prefix('r').and_then(|n| n.parse::<u32>().ok()) {
            self.next_id = self.next_id.max(n);
        }
    }

    fn index(&self, id: &str) -> Option<usize> {
        self.rules.iter().position(|r| r.id == id)
    }

    pub fn rules(&self) -> &[Rule] {
        &self.rules
    }

    pub fn is_paused(&self) -> bool {
        self.paused
    }

    pub fn paused_reason(&self) -> Option<&str> {
        self.paused_reason.as_deref()
    }

    /// Whether anything worth saving or showing changed since the last call.
    pub fn take_changed(&mut self) -> bool {
        std::mem::take(&mut self.changed)
    }

    /// The markets the enabled rules watch.
    pub fn coins(&self) -> Vec<String> {
        let mut coins: Vec<String> = Vec::new();
        for rule in self.rules.iter().filter(|r| r.enabled) {
            if !coins.contains(&rule.coin) {
                coins.push(rule.coin.clone());
            }
        }
        coins
    }

    /// Adds a rule (no id) or replaces the one with its id; answers the saved rule.
    pub fn save(&mut self, rule: Rule) -> Result<Rule, String> {
        let mut rule = rule.checked()?;
        let at = if rule.id.is_empty() {
            if self.rules.len() >= MAX_RULES {
                return Err(format!("at most {MAX_RULES} rules"));
            }
            None
        } else {
            Some(
                self.index(&rule.id)
                    .ok_or_else(|| format!("there is no rule {}", rule.id))?,
            )
        };
        let mut coins: Vec<&str> = self
            .rules
            .iter()
            .enumerate()
            .filter(|(i, r)| r.enabled && Some(*i) != at)
            .map(|(_, r)| r.coin.as_str())
            .collect();
        if rule.enabled {
            coins.push(&rule.coin);
        }
        coins.sort_unstable();
        coins.dedup();
        if coins.len() > MAX_RULE_COINS {
            return Err(format!(
                "enabled rules watch at most {MAX_RULE_COINS} markets at once"
            ));
        }
        // each leading market is a feed per venue: the desk follows only a few
        let mut leaders: Vec<&str> = self
            .rules
            .iter()
            .enumerate()
            .filter(|(i, r)| r.enabled && Some(*i) != at)
            .flat_map(|(_, r)| r.triggers.iter().filter_map(Trigger::leader))
            .map(|(_, coin)| coin)
            .collect();
        if rule.enabled {
            leaders.extend(
                rule.triggers
                    .iter()
                    .filter_map(Trigger::leader)
                    .map(|(_, c)| c),
            );
        }
        leaders.sort_unstable();
        leaders.dedup();
        if leaders.len() > MAX_LEADER_COINS {
            return Err(format!(
                "enabled rules follow at most {MAX_LEADER_COINS} leading markets on other venues"
            ));
        }
        match at {
            Some(i) => {
                let edited = self.rules[i] != rule;
                self.rules[i] = rule.clone();
                if edited {
                    // a changed rule starts over: its edge, not its limits
                    let state = &mut self.states[i];
                    state.now = None;
                    state.truth.clear();
                    state.readings.clear();
                    state.held = None;
                }
            }
            None => {
                self.next_id += 1;
                rule.id = format!("r{}", self.next_id);
                self.rules.push(rule.clone());
                self.states.push(RuleState::default());
            }
        }
        self.changed = true;
        Ok(rule)
    }

    pub fn remove(&mut self, id: &str) -> Result<(), String> {
        let i = self
            .index(id)
            .ok_or_else(|| format!("there is no rule {id}"))?;
        self.rules.remove(i);
        self.states.remove(i);
        self.changed = true;
        Ok(())
    }

    pub fn enable(&mut self, id: &str, enabled: bool) -> Result<Rule, String> {
        let i = self
            .index(id)
            .ok_or_else(|| format!("there is no rule {id}"))?;
        let mut rule = self.rules[i].clone();
        rule.enabled = enabled;
        self.save(rule)
    }

    /// PAUSE ALL RULES (by hand, or by the desk with its reason); resuming clears the reason.
    pub fn pause(&mut self, paused: bool, reason: Option<String>) {
        if self.paused != paused || (paused && reason.is_some() && self.paused_reason != reason) {
            self.changed = true;
        }
        self.paused = paused;
        self.paused_reason = if paused { reason } else { None };
    }

    /// Evaluates every rule on the facts of its market and answers the rules that fire. `facts`
    /// gives a market's facts (`None`: the desk knows nothing of it yet). `live`: the desk trades
    /// for real.
    pub fn evaluate<'a>(
        &mut self,
        facts: impl Fn(&str) -> Option<&'a Facts>,
        live: bool,
        now_ms: u64,
    ) -> Vec<Firing> {
        let mut out = Vec::new();
        for i in 0..self.rules.len() {
            let known = facts(&self.rules[i].coin);
            out.extend(self.step_rule(i, known, live, now_ms));
        }
        out
    }

    /// A quote of the leading market `coin` on `feed` arrived: it is noted, and the rules that read
    /// that leader are judged at once (not on the next tick of the rule book), so a move shows in
    /// the milliseconds it takes the quote to reach the desk. `facts` gives what the desk last
    /// knew of a market for the other triggers of those rules. Ignored while the feeds are off.
    pub fn on_reference<'a>(
        &mut self,
        feed: RefVenue,
        coin: &str,
        mid: f64,
        t_ms: u64,
        facts: impl Fn(&str) -> Option<&'a Facts>,
        live: bool,
    ) -> Vec<Firing> {
        self.on_reference_at(feed, coin, mid, t_ms, None, facts, live)
    }

    /// [`RuleBook::on_reference`] for a quote the venue stamped with its own event time
    /// (`event_ms`, Binance's futures `bookTicker`): the window of a `reference_move` trigger is
    /// then counted on the venue's clock, and `t_ms` is when the quote reached the desk.
    #[allow(clippy::too_many_arguments)]
    pub fn on_reference_at<'a>(
        &mut self,
        feed: RefVenue,
        coin: &str,
        mid: f64,
        t_ms: u64,
        event_ms: Option<u64>,
        facts: impl Fn(&str) -> Option<&'a Facts>,
        live: bool,
    ) -> Vec<Firing> {
        if !self.refs.allowed() {
            return Vec::new();
        }
        self.refs.push_at(feed, coin, t_ms, event_ms, mid);
        let mut out = Vec::new();
        for i in 0..self.rules.len() {
            let reads_it = self.rules[i].enabled
                && self.rules[i].triggers.iter().any(|t| {
                    t.leader()
                        .is_some_and(|(venue, leader)| venue.covers(feed) && leader == coin)
                });
            if reads_it {
                let known = facts(&self.rules[i].coin);
                out.extend(self.step_rule(i, known, live, t_ms));
            }
        }
        out
    }

    /// How far the USDT venues stand from Coinbase's USD price on the leader `coin`: the widest
    /// gap in bps with its venue (see `ref_move::QUOTE_GAP_BPS`).
    pub fn reference_quote_gap(&self, coin: &str, now_ms: u64) -> Option<(RefVenue, f64)> {
        self.refs.widest_quote_gap(coin, now_ms)
    }

    /// The desk says whether the read-only feeds are on. Off, the leaders' quotes are forgotten and
    /// a rule that reads them has nothing to look at (it shows "needs Read-Only Market Feeds").
    pub fn set_reference_allowed(&mut self, on: bool) {
        if self.refs.allowed() != on {
            self.refs.set_allowed(on);
            self.changed = true;
        }
    }

    pub fn reference_allowed(&self) -> bool {
        self.refs.allowed()
    }

    /// The leading markets the enabled rules follow, per venue (`any` is every venue): what the
    /// desk has to keep a feed for.
    pub fn leaders(&self) -> Vec<(RefVenue, String)> {
        let mut out: Vec<(RefVenue, String)> = Vec::new();
        for rule in self.rules.iter().filter(|r| r.enabled) {
            for (venue, coin) in rule.triggers.iter().filter_map(Trigger::leader) {
                let feeds: &[RefVenue] = if venue == RefVenue::Any {
                    &RefVenue::FEEDS
                } else {
                    std::slice::from_ref(&venue)
                };
                for feed in feeds {
                    if !out.iter().any(|(v, c)| v == feed && c == coin) {
                        out.push((*feed, coin.to_string()));
                    }
                }
            }
        }
        out.sort();
        out
    }

    /// [`RuleBook::leaders`], with the quotes of the leaders no enabled rule follows any more dropped.
    pub fn leaders_wanted(&mut self) -> Vec<(RefVenue, String)> {
        let wanted = self.leaders();
        self.refs.keep_only(&wanted);
        wanted
    }

    /// One rule judged on `known` (what the desk knows of its market) at `now_ms`: its truth and
    /// readings are kept, and the firing comes back if it turned true and its limits allow.
    fn step_rule(
        &mut self,
        i: usize,
        known: Option<&Facts>,
        live: bool,
        now_ms: u64,
    ) -> Option<Firing> {
        {
            let rule = &self.rules[i];
            let state = &mut self.states[i];
            state.forget_before(now_ms);
            let none = Facts::default();
            let (truth, readings): (Vec<Option<bool>>, Vec<String>) = rule
                .triggers
                .iter()
                .map(|t| match known {
                    Some(f) => t.eval_with(f, &self.refs, &rule.coin, now_ms),
                    // a leading market needs none of the rule's own market
                    None if t.leader().is_some() => {
                        t.eval_with(&none, &self.refs, &rule.coin, now_ms)
                    }
                    None => (None, "no data for this market yet".to_string()),
                })
                .unzip();
            let now = match rule.match_ {
                Match::All => {
                    if truth.contains(&Some(false)) {
                        Some(false)
                    } else if truth.contains(&None) {
                        None
                    } else {
                        Some(true)
                    }
                }
                Match::Any => {
                    if truth.contains(&Some(true)) {
                        Some(true)
                    } else if truth.contains(&None) {
                        None
                    } else {
                        Some(false)
                    }
                }
            };
            if state.truth != truth || state.now != now {
                self.changed = true;
            }
            let edge = now == Some(true) && state.now != Some(true);
            state.now = now;
            state.truth = truth;
            state.readings = readings;
            if !edge || !rule.enabled {
                return None;
            }
            let hold = if self.paused {
                Some("rules are paused".to_string())
            } else if let Some(left) = state
                .last_fired_ms
                .map(|t| (t + rule.cooldown_s * 1_000).saturating_sub(now_ms))
                .filter(|left| *left > 0)
            {
                Some(format!("cooling down, {} s left", left.div_ceil(1_000)))
            } else if state.fires.len() as u32 >= rule.max_fires_per_hour {
                Some(format!(
                    "{} fires in the last hour, the most it may",
                    state.fires.len()
                ))
            } else {
                None
            };
            if let Some(why) = hold {
                state.held = Some(why);
                self.changed = true;
                return None;
            }
            state.held = None;
            let mut sent = state.sent_hour();
            let cap = rule.max_notional_usd.unwrap_or(0.0);
            let actions = rule
                .actions
                .iter()
                .map(|action| {
                    let skip = if action.touches_exchange() && live && !rule.live {
                        Some("not armed for live: alerted instead".to_string())
                    } else if action.notional_usd() > 0.0
                        && sent + action.notional_usd() > cap + 1e-9
                    {
                        Some(format!(
                            "${:.0} sent in the last hour, ${:.0} more would pass Max notional ${cap:.0}",
                            sent,
                            action.notional_usd()
                        ))
                    } else {
                        None
                    };
                    if skip.is_none() {
                        sent += action.notional_usd();
                    }
                    Planned {
                        action: action.clone(),
                        skip,
                    }
                })
                .collect::<Vec<_>>();
            for planned in actions.iter().filter(|p| p.skip.is_none()) {
                let usd = planned.action.notional_usd();
                if usd > 0.0 {
                    state.sent.push_back((now_ms, usd));
                }
            }
            state.last_fired_ms = Some(now_ms);
            state.fires.push_back(now_ms);
            let why = rule
                .triggers
                .iter()
                .zip(&state.readings)
                .zip(&state.truth)
                .filter(|(_, t)| **t == Some(true))
                .map(|((_, reading), _)| reading.clone())
                .collect::<Vec<_>>()
                .join(" · ");
            self.changed = true;
            Some(Firing {
                rule_id: rule.id.clone(),
                name: rule.name.clone(),
                coin: rule.coin.clone(),
                why,
                actions,
                leaders: rule.leaders(),
            })
        }
    }

    /// Keeps what became of a fire in the log.
    pub fn record(&mut self, fire: Fire) {
        if self.log.len() >= LOG_KEPT {
            self.log.pop_back();
        }
        self.log.push_front(fire);
        self.changed = true;
    }

    /// Writes what became of an action over what its fire said: a close whose fill is known.
    pub fn amend(&mut self, t_ms: u64, rule_id: &str, index: usize, ok: bool, detail: String) {
        let fire = self
            .log
            .iter_mut()
            .find(|f| f.t_ms == t_ms && f.rule_id == rule_id);
        if let Some(action) = fire.and_then(|f| f.actions.get_mut(index)) {
            action.ok = ok;
            action.detail = detail;
            self.changed = true;
        }
    }

    pub fn log(&self) -> impl Iterator<Item = &Fire> {
        self.log.iter()
    }

    /// [`RuleBook::views_on`] of a paper desk.
    pub fn views(&self, now_ms: u64) -> Vec<RuleView> {
        self.views_on(now_ms, false)
    }

    /// The rules with their states. `desk_live`: the desk trades for real, which only chooses the
    /// words of `dry`: a rule that is enabled and would fire, but is not armed for a live desk
    /// and has actions that reach the exchange, is `dry` and never `armed` (on a live desk it only
    /// alerts; on a paper desk it acts on paper).
    pub fn views_on(&self, now_ms: u64, desk_live: bool) -> Vec<RuleView> {
        self.rules
            .iter()
            .zip(&self.states)
            .map(|(rule, state)| {
                let fires_hour = state
                    .fires
                    .iter()
                    .filter(|t| now_ms.saturating_sub(**t) < HOUR_MS)
                    .count() as u32;
                let notional_hour: f64 = state
                    .sent
                    .iter()
                    .filter(|(t, _)| now_ms.saturating_sub(*t) < HOUR_MS)
                    .map(|(_, usd)| usd)
                    .sum();
                let cooling = state
                    .last_fired_ms
                    .map(|t| (t + rule.cooldown_s * 1_000).saturating_sub(now_ms))
                    .filter(|left| *left > 0);
                // a rule that reads a leading market cannot fire while the read-only feeds are off
                let needs_feeds = !self.refs.allowed()
                    && rule.needs_reference()
                    && (rule.match_ == Match::All
                        || rule.triggers.iter().all(|t| t.leader().is_some()));
                let (status, detail) = if !rule.enabled {
                    ("off", "switched off".to_string())
                } else if needs_feeds {
                    ("needs_feeds", NEEDS_FEEDS.to_string())
                } else if self.paused {
                    (
                        "paused",
                        self.paused_reason
                            .clone()
                            .unwrap_or_else(|| "rules are paused".into()),
                    )
                } else if let Some(left) = cooling {
                    ("cooling", format!("cooling {} s", left.div_ceil(1_000)))
                } else if fires_hour >= rule.max_fires_per_hour {
                    (
                        "capped",
                        format!(
                            "{fires_hour} of {} fires this hour",
                            rule.max_fires_per_hour
                        ),
                    )
                } else if state.now.is_none() {
                    let missing = state
                        .truth
                        .iter()
                        .zip(&state.readings)
                        .find(|(t, _)| t.is_none())
                        .map(|(_, r)| r.clone())
                        .unwrap_or_else(|| "waiting for the first evaluation".into());
                    ("no_data", missing)
                } else if !rule.live && rule.actions.iter().any(Action::touches_exchange) {
                    (
                        "dry",
                        if desk_live {
                            DRY_LIVE.to_string()
                        } else {
                            DRY_PAPER.to_string()
                        },
                    )
                } else {
                    (
                        "armed",
                        state.held.clone().unwrap_or_else(|| {
                            format!(
                                "{fires_hour} of {} fires this hour",
                                rule.max_fires_per_hour
                            )
                        }),
                    )
                };
                RuleView {
                    rule: rule.clone(),
                    state: RuleStatus {
                        status,
                        detail,
                        now: state.now,
                        truth: state.truth.clone(),
                        readings: state.readings.clone(),
                        last_fired_ms: state.last_fired_ms,
                        fires_hour,
                        notional_hour,
                    },
                }
            })
            .collect()
    }
}

#[cfg(test)]
#[path = "rules_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "rules_snipe_tests.rs"]
mod snipe_tests;
