// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The Agent Scorecard: what each agent that proposes orders (an MCP client today; KERF Script
//! strategies and plugins later, the same bus) did for the desk, per mode and range.
//!
//! Where the numbers come from. A proposal keeps its own record (`core_proposals.rs`): how it was
//! decided and how long that took, the fills of its order or task with fees, markouts, what they
//! realized and how far they were from the mid it was proposed at, and - for one that was not
//! executed - the mid 30 s and 5 min after the decision. This module adds those records up. It
//! reads no journal: the journal is per network, mode and account and rotates, the record travels
//! with the proposal, so PAPER and LIVE are separated by the proposal's own `mode` and `network`
//! and never added together.
//!
//! Signs and units follow the Execution Scorecard and the audit (`tca.rs`): P&L is positive when
//! it made money; fees and slippage are COSTS (positive: paid or lost); markouts are positive when
//! the price moved the fill's way (the journal's convention; the audit shows the same number as an
//! adverse cost, its negative). bps are against the notional the number was measured on. A number
//! that cannot be known is `null`, never a made-up zero, and carries a `why`.
//!
//! What is attributed to an agent: the fills of the task or order its confirmed proposal started,
//! and of that task's exchange stop. A close by a CHASE EXIT proposal of the same agent is that
//! agent's own: its fills and realized P&L are already in the agent's numbers, and the part of
//! the position it closed is reported as `closed_by_own_exit_usd`. A close made by anything else (a
//! person's click, a rule, another agent's proposal) is not attributed: the part of the position
//! still open is marked to market and labelled open, and a part that left the position some other
//! way is reported as such (`closed_elsewhere_usd`), not guessed. Attribution by task id holds for the session the proposal ran in: after a restart the
//! record keeps what it had counted and gets no new fills.

use super::*;
use std::collections::BTreeMap;

/// The ranges the card is asked for.
pub const RANGES: [&str; 4] = ["session", "24h", "7d", "all"];
const DAY_MS: u64 = 86_400_000;
/// A size below this is nothing (floating-point dust of sizes added and taken apart).
const DUST: f64 = 1e-9;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Window {
    /// proposals made since this desk started
    Session,
    Day,
    Week,
    All,
}

impl Window {
    pub fn parse(text: &str) -> Result<Window, String> {
        match text {
            "session" => Ok(Window::Session),
            "24h" => Ok(Window::Day),
            "7d" => Ok(Window::Week),
            "all" => Ok(Window::All),
            _ => Err("range is session, 24h, 7d or all".into()),
        }
    }

    pub fn word(self) -> &'static str {
        match self {
            Window::Session => "session",
            Window::Day => "24h",
            Window::Week => "7d",
            Window::All => "all",
        }
    }

    fn since(self, now: u64, session_start_ms: u64) -> u64 {
        match self {
            Window::Session => session_start_ms,
            Window::Day => now.saturating_sub(DAY_MS),
            Window::Week => now.saturating_sub(7 * DAY_MS),
            Window::All => 0,
        }
    }
}

/// What the maths needs to know about the desk, so it can be tested on a hand-made history.
pub struct Facts<'a> {
    /// the queue's clock
    pub now: u64,
    pub session_start_ms: u64,
    /// `paper` or `live`: only the proposals made in this mode (and on this network) are counted
    pub mode: &'a str,
    pub network: &'a str,
    /// the desk is running in `mode`, so its positions and prices can mark an open part
    pub marks_possible: bool,
    /// the signed position on a market now; none for a market whose position is not a number
    /// the desk has (a spot pair): then the open part is not capped by it
    pub position: &'a dyn Fn(&str) -> Option<f64>,
    /// the market's mid now, only while its data can be trusted
    pub mid: &'a dyn Fn(&str) -> Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Counts {
    /// proposals that entered the queue (the ones a limit refused are `refused_limits`)
    pub proposed: u32,
    pub pending: u32,
    /// confirmed by a person at the desk (the ones a guard then refused are in `failed` too)
    pub confirmed_desk: u32,
    /// confirmed by the PAPER auto-confirm
    pub confirmed_auto: u32,
    pub executed: u32,
    /// confirmed, and a guard of the desk refused to start it
    pub failed: u32,
    pub rejected: u32,
    pub expired: u32,
    pub cancelled: u32,
    pub refused_limits: u32,
}

/// How long decisions took, in ms.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Spread {
    pub n: u32,
    pub median_ms: Option<u64>,
    pub p90_ms: Option<u64>,
}

impl Spread {
    fn of(mut values: Vec<u64>) -> Spread {
        values.sort_unstable();
        let n = values.len();
        if n == 0 {
            return Spread::default();
        }
        let median = if n % 2 == 1 {
            values[n / 2]
        } else {
            (values[n / 2 - 1] + values[n / 2]) / 2
        };
        // nearest rank
        let rank = ((n as f64) * 0.9).ceil() as usize;
        Spread {
            n: n as u32,
            median_ms: Some(median),
            p90_ms: Some(values[rank.clamp(1, n) - 1]),
        }
    }
}

/// A measure added up over fills: dollars and volume-weighted bps, on the notional it covers.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Measure {
    /// what it was measured on: fills for a markout, proposals for a slippage
    pub n: u32,
    pub usd: Option<f64>,
    pub bps: Option<f64>,
    pub notional: f64,
}

impl Measure {
    fn of(n: u32, usd: f64, notional: f64) -> Measure {
        if notional > 0.0 && usd.is_finite() {
            Measure {
                n,
                usd: Some(usd),
                bps: Some(usd / notional * 10_000.0),
                notional,
            }
        } else {
            Measure::default()
        }
    }
}

/// The part of the executed proposals' positions that is still open.
#[derive(Debug, Clone, Default, Serialize)]
pub struct OpenBlock {
    pub proposals: u32,
    /// what the open part cost to enter
    pub usd_at_entry: f64,
    /// its mark-to-market against the entry price, no fees: none when a price is missing
    pub mark_usd: Option<f64>,
    /// the part that left the position by an order that is not the proposal's own and not a CHASE
    /// EXIT of the same agent (a person's click, a rule, another agent), at the entry price
    pub closed_elsewhere_usd: f64,
    /// the part the same agent's own CHASE EXIT proposals closed, at the entry price: it is the
    /// agent's own close (the exit's fills and realized P&L are in the agent's P&L already)
    pub closed_by_own_exit_usd: f64,
    pub why: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Executed {
    /// proposals the desk started
    pub proposals: u32,
    pub with_fills: u32,
    /// the size asked for, and what was filled on the proposal's own side
    pub size_usd: f64,
    pub filled_usd: f64,
    pub fill_ratio: Option<f64>,
    /// every fill of the proposals' orders, entry and stop
    pub volume_usd: f64,
    /// COST: positive is paid (the builder fee is in it)
    pub fees_usd: f64,
    pub builder_fee_usd: f64,
    /// what the proposals' own closing fills realized, fees not in it
    pub realized_usd: Option<f64>,
    /// realized minus fees
    pub pnl_usd: Option<f64>,
    pub pnl_why: Option<String>,
    pub open: OpenBlock,
    /// `pnl_usd` plus the open part's mark, when both are known
    pub net_usd: Option<f64>,
    pub markout_5s: Measure,
    pub markout_30s: Measure,
    /// COST against the mid when it was proposed (positive: worse than the mid)
    pub slippage_vs_mid: Measure,
    /// COST against the limit price of the `limit` proposals
    pub slippage_vs_limit: Measure,
}

/// One horizon of the shadow of what was not executed.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Horizon {
    pub measured: u32,
    /// the horizon has not come yet
    pub waiting: u32,
    /// the market had no current price then (or the proposal was recorded before this existed)
    pub unknown: u32,
    /// had the size been filled at the mid at the decision: positive made money
    pub pnl_usd: Option<f64>,
    pub bps: Option<f64>,
    pub why: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ShadowSum {
    pub count: u32,
    pub h30s: Horizon,
    pub h5m: Horizon,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ShadowBlock {
    /// rejected, expired and cancelled together
    pub all: ShadowSum,
    /// what a person's no was worth
    pub rejected: ShadowSum,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgentCard {
    pub key: String,
    pub label: String,
    pub source: String,
    pub client: String,
    pub first_ms: Option<u64>,
    pub last_ms: Option<u64>,
    pub counts: Counts,
    pub confirm_ms: Spread,
    pub reject_ms: Spread,
    pub executed: Executed,
    pub shadow: ShadowBlock,
}

#[derive(Debug, Clone, Serialize)]
pub struct StoreInfo {
    /// finished proposals the desk holds, of every agent and mode
    pub kept: usize,
    pub limit: usize,
    pub full: bool,
    pub oldest_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Scorecard {
    pub mode: String,
    pub network: String,
    pub range: String,
    pub since_ms: u64,
    pub now_ms: u64,
    /// the store is full and the range reaches back past its oldest proposal: older ones are gone
    pub truncated: bool,
    pub store: StoreInfo,
    /// this desk runs in `mode`: open positions can be priced
    pub marks_available: bool,
    pub rows: Vec<AgentCard>,
}

/// The open part of one executed proposal.
struct Open {
    sz: f64,
    entry_px: f64,
    mark_usd: Option<f64>,
    closed_elsewhere_sz: f64,
    closed_by_own_exit_sz: f64,
}

/// The card an agent's proposals are counted under.
fn agent_key(p: &Proposal) -> String {
    format!("{}:{}", p.source.word(), p.client)
}

/// What of every executed proposal's position is still open. The position a market holds now is
/// shared among the proposals that opened it in their direction, the oldest first (an exchange
/// nets one position); what the position no longer holds left by an order that was not theirs -
/// except what the same agent's own CHASE EXIT proposals closed, which is that agent's own close.
fn allocate_opens(mine: &[&Proposal], facts: &Facts) -> HashMap<String, Open> {
    // what each agent's executed CHASE EXITs closed, per market and direction of the position (an
    // exit that sells closes a long)
    let mut exits: HashMap<(String, String, bool), f64> = HashMap::new();
    for p in mine {
        if p.status == ProposalStatus::Executed
            && p.method == ProposalMethod::ChaseExit
            && p.fills.in_sz > DUST
        {
            *exits
                .entry((agent_key(p), p.coin.clone(), !p.is_buy()))
                .or_default() += p.fills.in_sz;
        }
    }
    let mut groups: BTreeMap<(String, bool), Vec<&Proposal>> = BTreeMap::new();
    for p in mine {
        if p.status == ProposalStatus::Executed
            && p.method != ProposalMethod::ChaseExit
            && p.fills.in_sz - p.fills.out_sz > DUST
        {
            groups
                .entry((p.coin.clone(), p.is_buy()))
                .or_default()
                .push(p);
        }
    }
    let mut out = HashMap::new();
    for ((coin, buy), mut list) in groups {
        list.sort_by_key(|p| (p.decided_ms.unwrap_or(p.created_ms), p.created_ms));
        let dir = if buy { 1.0 } else { -1.0 };
        let mut available = if facts.marks_possible {
            (facts.position)(&coin).map(|held| (held * dir).max(0.0))
        } else {
            None
        };
        let mid = if facts.marks_possible {
            (facts.mid)(&coin).filter(|m| m.is_finite() && *m > 0.0)
        } else {
            None
        };
        for p in list {
            let held = p.fills.in_sz - p.fills.out_sz;
            let entry_px = p.fills.in_usd / p.fills.in_sz;
            // the agent's own exits take their part first, oldest entry first
            let own = exits
                .get_mut(&(agent_key(p), coin.clone(), buy))
                .map_or(0.0, |left| {
                    let part = held.min(*left).max(0.0);
                    *left -= part;
                    part
                });
            let net = held - own;
            let taken = match available.as_mut() {
                Some(left) => {
                    let taken = net.min(*left);
                    *left -= taken;
                    taken
                }
                None => net,
            };
            let elsewhere = (net - taken).max(0.0);
            out.insert(
                p.id.clone(),
                Open {
                    sz: if taken > DUST { taken } else { 0.0 },
                    entry_px,
                    mark_usd: mid.map(|m| dir * taken * (m - entry_px)),
                    closed_elsewhere_sz: if elsewhere > DUST { elsewhere } else { 0.0 },
                    closed_by_own_exit_sz: if own > DUST { own } else { 0.0 },
                },
            );
        }
    }
    out
}

fn horizon_of(list: &[&Proposal], price_of: impl Fn(&Shadow) -> (Option<f64>, bool)) -> Horizon {
    let mut h = Horizon::default();
    let (mut pnl, mut size) = (0.0, 0.0);
    for p in list {
        let measured = p
            .shadow
            .as_ref()
            .and_then(|s| match (s.base_mid, price_of(s)) {
                (Some(base), (Some(px), _)) => Some((base, px)),
                _ => None,
            });
        match measured {
            Some((base, px)) => {
                let sign = if p.is_buy() { 1.0 } else { -1.0 };
                pnl += sign * p.size_usd * (px / base - 1.0);
                size += p.size_usd;
                h.measured += 1;
            }
            None => match p.shadow.as_ref() {
                Some(s) if !price_of(s).1 => h.waiting += 1,
                _ => h.unknown += 1,
            },
        }
    }
    if h.measured > 0 && pnl.is_finite() {
        h.pnl_usd = Some(pnl);
        h.bps = (size > 0.0).then(|| pnl / size * 10_000.0);
    } else {
        h.why = Some(
            if list.is_empty() {
                "nothing was rejected, expired or cancelled in this range"
            } else if h.waiting > 0 && h.unknown == 0 {
                "this horizon has not come yet"
            } else {
                "the market had no current price at this horizon, or the proposal was recorded before the Scorecard measured it"
            }
            .to_string(),
        );
    }
    h
}

fn shadow_of(list: &[&Proposal]) -> ShadowSum {
    ShadowSum {
        count: list.len() as u32,
        h30s: horizon_of(list, |s| (s.px_30s, s.done_30s)),
        h5m: horizon_of(list, |s| (s.px_5m, s.done_5m)),
    }
}

fn card_of(
    label: &str,
    list: &[&Proposal],
    refused: u32,
    opens: &HashMap<String, Open>,
    facts: &Facts,
) -> AgentCard {
    let mut counts = Counts {
        proposed: list.len() as u32,
        refused_limits: refused,
        ..Counts::default()
    };
    let (mut confirm, mut reject) = (Vec::new(), Vec::new());
    let mut executed: Vec<&Proposal> = Vec::new();
    let mut not_executed: Vec<&Proposal> = Vec::new();
    for p in list {
        match p.status {
            ProposalStatus::Pending => counts.pending += 1,
            ProposalStatus::Executed => counts.executed += 1,
            ProposalStatus::Failed => counts.failed += 1,
            ProposalStatus::Rejected => counts.rejected += 1,
            ProposalStatus::Expired => counts.expired += 1,
            ProposalStatus::Cancelled => counts.cancelled += 1,
        }
        if matches!(p.status, ProposalStatus::Executed | ProposalStatus::Failed) {
            match p.decided_by {
                Some(DecidedBy::Desk) => counts.confirmed_desk += 1,
                Some(DecidedBy::AutoPaper) => counts.confirmed_auto += 1,
                None => {}
            }
            if let Some(ms) = p.time_to_decision_ms {
                confirm.push(ms);
            }
        }
        if p.status == ProposalStatus::Rejected {
            if let Some(ms) = p.time_to_decision_ms {
                reject.push(ms);
            }
        }
        if p.status == ProposalStatus::Executed {
            executed.push(p);
        }
        if matches!(
            p.status,
            ProposalStatus::Rejected | ProposalStatus::Expired | ProposalStatus::Cancelled
        ) {
            not_executed.push(p);
        }
    }
    let rejected: Vec<&Proposal> = not_executed
        .iter()
        .copied()
        .filter(|p| p.status == ProposalStatus::Rejected)
        .collect();
    let (source, client) = label.split_once(':').unwrap_or(("mcp", label));
    AgentCard {
        key: label.to_string(),
        label: label.to_string(),
        source: source.to_string(),
        client: client.to_string(),
        first_ms: list.iter().map(|p| p.created_ms).min(),
        last_ms: list.iter().map(|p| p.created_ms).max(),
        counts,
        confirm_ms: Spread::of(confirm),
        reject_ms: Spread::of(reject),
        executed: executed_of(&executed, opens, facts),
        shadow: ShadowBlock {
            all: shadow_of(&not_executed),
            rejected: shadow_of(&rejected),
        },
    }
}

fn executed_of(list: &[&Proposal], opens: &HashMap<String, Open>, facts: &Facts) -> Executed {
    let mut x = Executed {
        proposals: list.len() as u32,
        ..Executed::default()
    };
    let (mut realized, mut missing, mut fees_of_filled) = (0.0, 0u32, 0.0);
    let (mut m5, mut m30) = ((0u32, 0.0, 0.0), (0u32, 0.0, 0.0));
    let (mut slip_mid, mut slip_limit) = ((0u32, 0.0, 0.0), (0u32, 0.0, 0.0));
    let (mut open_usd, mut open_mark, mut marks_known) = (0.0, 0.0, true);
    let mut why_open: Option<String> = None;
    for p in list {
        let f = &p.fills;
        x.size_usd += p.size_usd;
        x.filled_usd += f.in_usd;
        x.volume_usd += f.usd;
        x.fees_usd += f.fee_usd;
        x.builder_fee_usd += f.builder_fee_usd;
        if f.count > 0 {
            x.with_fills += 1;
            realized += f.realized_usd;
            missing += f.realized_missing;
            fees_of_filled += f.fee_usd;
        }
        m5 = (m5.0 + f.m5.n, m5.1 + f.m5.usd, m5.2 + f.m5.notional);
        m30 = (m30.0 + f.m30.n, m30.1 + f.m30.usd, m30.2 + f.m30.notional);
        if f.slip_mid_notional > 0.0 {
            slip_mid = (
                slip_mid.0 + 1,
                slip_mid.1 + f.slip_mid_usd,
                slip_mid.2 + f.slip_mid_notional,
            );
        }
        if f.slip_limit_notional > 0.0 {
            slip_limit = (
                slip_limit.0 + 1,
                slip_limit.1 + f.slip_limit_usd,
                slip_limit.2 + f.slip_limit_notional,
            );
        }
        if let Some(open) = opens.get(&p.id) {
            if open.sz > 0.0 {
                x.open.proposals += 1;
                open_usd += open.sz * open.entry_px;
                match open.mark_usd {
                    Some(mark) => open_mark += mark,
                    None => marks_known = false,
                }
            }
            x.open.closed_elsewhere_usd += open.closed_elsewhere_sz * open.entry_px;
            x.open.closed_by_own_exit_usd += open.closed_by_own_exit_sz * open.entry_px;
        }
    }
    x.fill_ratio = (x.proposals > 0 && x.size_usd > 0.0).then(|| x.filled_usd / x.size_usd);
    if x.with_fills > 0 && missing == 0 {
        x.realized_usd = Some(realized);
        x.pnl_usd = Some(realized - fees_of_filled);
    } else {
        x.pnl_why = Some(if x.with_fills == 0 {
            "nothing of an executed proposal has been filled yet".to_string()
        } else {
            format!("the exchange did not report what {missing} closing fill(s) realized")
        });
    }
    x.markout_5s = Measure::of(m5.0, m5.1, m5.2);
    x.markout_30s = Measure::of(m30.0, m30.1, m30.2);
    x.slippage_vs_mid = Measure::of(slip_mid.0, slip_mid.1, slip_mid.2);
    x.slippage_vs_limit = Measure::of(slip_limit.0, slip_limit.1, slip_limit.2);
    x.open.usd_at_entry = open_usd;
    if x.open.proposals > 0 {
        if marks_known {
            x.open.mark_usd = Some(open_mark);
        } else {
            why_open = Some(if facts.marks_possible {
                "the market has no current price, so what is open cannot be marked".to_string()
            } else {
                format!(
                    "this desk is not running in {}: its positions cannot be priced now",
                    facts.mode
                )
            });
        }
    }
    x.open.why = why_open;
    x.net_usd = match (x.pnl_usd, x.open.proposals, x.open.mark_usd) {
        (Some(pnl), 0, _) => Some(pnl),
        (Some(pnl), _, Some(mark)) => Some(pnl + mark),
        _ => None,
    };
    x
}

/// The card of every agent for one range, from the proposals held (`all`: pending and finished,
/// whatever the mode) and what the limits refused.
pub fn build(
    all: &[&Proposal],
    refusals: &[&Refusal],
    store: StoreInfo,
    window: Window,
    facts: &Facts,
) -> Scorecard {
    let mine: Vec<&Proposal> = all
        .iter()
        .copied()
        .filter(|p| p.mode == facts.mode && p.network == facts.network)
        .collect();
    // open positions do not care about the range: an old proposal still open holds its share
    let opens = allocate_opens(&mine, facts);
    let since = window.since(facts.now, facts.session_start_ms);
    let mut groups: BTreeMap<String, Vec<&Proposal>> = BTreeMap::new();
    for p in mine.iter().filter(|p| p.created_ms >= since) {
        groups
            .entry(format!("{}:{}", p.source.word(), p.client))
            .or_default()
            .push(p);
    }
    let mut refused: BTreeMap<String, u32> = BTreeMap::new();
    for r in refusals
        .iter()
        .filter(|r| r.t_ms >= since && r.mode == facts.mode && r.network == facts.network)
    {
        *refused
            .entry(format!("{}:{}", r.source.word(), r.client))
            .or_default() += 1;
        groups
            .entry(format!("{}:{}", r.source.word(), r.client))
            .or_default();
    }
    let mut rows: Vec<AgentCard> = groups
        .iter()
        .map(|(label, list)| {
            card_of(
                label,
                list,
                refused.get(label).copied().unwrap_or(0),
                &opens,
                facts,
            )
        })
        .collect();
    rows.sort_by(|a, b| {
        b.counts
            .proposed
            .cmp(&a.counts.proposed)
            .then_with(|| a.label.cmp(&b.label))
    });
    let truncated = store.full && store.oldest_ms.is_some_and(|oldest| oldest > since);
    Scorecard {
        mode: facts.mode.to_string(),
        network: facts.network.to_string(),
        range: window.word().to_string(),
        since_ms: since,
        now_ms: facts.now,
        truncated,
        store,
        marks_available: facts.marks_possible,
        rows,
    }
}

impl Core {
    fn scorecard_mode(&self, asked: Option<&str>) -> Result<String, String> {
        match asked {
            None => Ok(self.mode_word().to_string()),
            Some(mode @ ("paper" | "live")) => Ok(mode.to_string()),
            Some(_) => Err("mode is paper or live".into()),
        }
    }

    /// The card of every agent in `mode` over `window`.
    fn agent_scorecard(&self, mode: &str, window: Window, now: u64) -> Scorecard {
        let all: Vec<&Proposal> = self
            .proposals
            .pending
            .iter()
            .chain(self.proposals.finished.iter())
            .collect();
        let refusals: Vec<&Refusal> = self.proposals.refusals.iter().collect();
        let store = StoreInfo {
            kept: self.proposals.finished.len(),
            limit: FINISHED_KEPT,
            full: self.proposals.finished.len() >= FINISHED_KEPT,
            oldest_ms: self.proposals.finished.iter().map(|p| p.created_ms).min(),
        };
        let network = self.network.to_string();
        let position = |coin: &str| -> Option<f64> {
            if self.universe.get(coin).is_none_or(|m| m.is_spot()) {
                None
            } else {
                Some(to_f64(self.position_of(coin)))
            }
        };
        let mid = |coin: &str| -> Option<f64> {
            self.staleness(coin, now_ms())
                .is_none()
                .then(|| self.mid_of(coin))
                .flatten()
        };
        build(
            &all,
            &refusals,
            store,
            window,
            &Facts {
                now,
                session_start_ms: self.started_ms,
                mode,
                network: &network,
                marks_possible: mode == self.mode_word(),
                position: &position,
                mid: &mid,
            },
        )
    }

    /// `GET /api/proposals/scorecard?range=&mode=`: every agent's card.
    pub(super) fn agent_scorecard_view(
        &self,
        range: &str,
        mode: Option<&str>,
        now: u64,
    ) -> Result<Value, String> {
        let window = Window::parse(range)?;
        let mode = self.scorecard_mode(mode)?;
        Ok(serde_json::to_value(self.agent_scorecard(&mode, window, now)).unwrap_or(Value::Null))
    }

    /// The MCP tool `get_agent_scorecard`: the caller's own card and nobody else's.
    pub(super) fn agent_scorecard_of(
        &self,
        origin: &Origin,
        range: &str,
        mode: Option<&str>,
        now: u64,
    ) -> Result<Value, String> {
        let window = Window::parse(range)?;
        let mode = self.scorecard_mode(mode)?;
        let mut card = self.agent_scorecard(&mode, window, now);
        let name = clean_text(&origin.name, CLIENT_MAX_CHARS);
        let label = format!(
            "{}:{}",
            origin.source.word(),
            if name.is_empty() { "unknown" } else { &name }
        );
        card.rows.retain(|row| row.label == label);
        let mut value = serde_json::to_value(&card).unwrap_or(Value::Null);
        value["agent"] = json!(label);
        value["note"] = json!(if card.rows.is_empty() {
            "this agent has no proposal in this range: the card fills in as proposals are decided and filled"
        } else {
            "only this agent's own numbers: another agent's are not visible here. Reading this places nothing"
        });
        Ok(value)
    }

    /// The `agents` section of `GET /api/ext/v1/scorecard`: this desk's mode, every range.
    pub(in crate::core) fn agent_scorecards_for_ext(&self, now: u64) -> Value {
        let now = self.proposals_now(now);
        let mode = self.mode_word();
        let mut ranges = serde_json::Map::new();
        for name in RANGES {
            if let Ok(window) = Window::parse(name) {
                ranges.insert(
                    name.to_string(),
                    serde_json::to_value(self.agent_scorecard(mode, window, now))
                        .unwrap_or(Value::Null),
                );
            }
        }
        json!({
            "mode": mode,
            "network": self.network.to_string(),
            "ranges": ranges,
            "notes": {
                "mode": "PAPER and LIVE are never added together: this is the mode of this desk",
                "sign": "P&L positive made money; fees and slippage are costs (positive: paid or lost); markouts positive: the price moved the fill's way",
                "shadow": "what a rejected, expired or cancelled proposal would have been worth had its size been filled at the mid at the decision, marked 30 s and 5 min later: no fees, no slippage",
                "open": "a position still open is marked to market and kept apart from the realized P&L",
                "store": "the desk keeps the last 300 finished proposals: a range may reach back past them (truncated)",
            },
        })
    }
}

#[cfg(test)]
#[path = "agent_scorecard_tests.rs"]
mod tests;
