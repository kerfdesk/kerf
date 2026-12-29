// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Proposals: a source that may only ask (an MCP agent today; KERF Script strategies and plugins
//! later) puts an order in the desk's queue, and a person at the desk page confirms or rejects it.
//! Nothing here reaches the exchange by itself:
//!
//! * a proposal enters the queue through [`McpProposalOp::Propose`] (the MCP tool) with the full
//!   order, an estimate of its cost and its source. It waits for [`DEFAULT_TTL_S`] seconds (5 to 300);
//! * it leaves the queue only through a desk-page route ([`ProposalOp::Confirm`] /
//!   [`ProposalOp::Reject`], behind the browser session: an MCP token, an automation-API token or a
//!   webhook cannot reach them), by its time running out, by PAUSE BOTS, CANCEL ALL or FLATTEN ALL,
//!   or - PAPER only, switch off by default - by the core's own auto-confirm;
//! * a confirm builds the very request the order form sends for that method and runs it through
//!   the same path as a click (`on_api`: stale data, the Tilt Guard, the $10 minimum, spot guards,
//!   margin), so a guard that refuses a manual order refuses the proposal too;
//! * LIVE never auto-confirms: the auto-confirm checks the desk's mode at the moment of confirming
//!   and the mode of a core never changes (a switch starts another core);
//! * the kill switches hold the queue: CANCEL ALL and FLATTEN ALL cancel what waits and, on a desk
//!   where an agent may propose, put the bots on PAUSE BOTS until the person resumes; while a
//!   FLATTEN ALL run is closing positions nothing is confirmed;
//! * a theme or a layout an agent proposes rides the same bus but is not an order and is kept apart
//!   from them (`core_proposals_look.rs`): it counts toward the queue's length and nothing else of
//!   the limits, the hourly sum or the Agent Scorecard;
//! * every step is a line in the MCP audit file and in the desk's execution log; finished proposals
//!   are kept in `kerf-proposals-log.json` and the limits in `kerf-proposals.json`, next to the config;
//!   what waits is kept in a small file of its own (`kerf-proposals-pending-*.json`) while it
//!   waits, so a desk that was killed leaves a trace: the next start finishes each leftover as
//!   cancelled, never back into the queue and never sent.

use super::*;
use crate::mcp::AuditRow;

pub const PROPOSALS_FILE: &str = "kerf-proposals.json";
pub const PROPOSALS_LOG_FILE: &str = "kerf-proposals-log.json";
const SCHEMA: u32 = 1;

pub const DEFAULT_TTL_S: u64 = 45;
pub const MIN_TTL_S: u64 = 5;
pub const MAX_TTL_S: u64 = 300;
/// What the person reads of the agent's reason, in characters.
pub const REASON_MAX_CHARS: usize = 280;
/// What the person reads of an agent's name, in characters.
pub const CLIENT_MAX_CHARS: usize = 40;
/// Finished proposals kept in memory and in the file.
const FINISHED_KEPT: usize = 300;
/// Finished proposals the state push carries.
const STATE_FINISHED: usize = 20;
/// Fills kept on a proposal, one by one (the totals go on counting past it).
const FILLS_LISTED: usize = 40;
/// The finished proposals are written to the file this long after the first change (a decision, a
/// fill): the core does no disk work on the path of a confirm.
const SAVE_EVERY_MS: u64 = 2_000;
const HOUR_MS: u64 = 3_600_000;

// Codes a refusal begins with (`<code>: <words>`), for the page and the agent to tell apart.
pub const NO_SUCH_PROPOSAL: &str = "not_found";
pub const NOT_PENDING: &str = "not_pending";
pub const EXPIRED: &str = "expired";
pub const DOUBLE_CONFIRM: &str = "double_confirm_required";
pub const REFUSED: &str = "refused";
pub const LIMIT_PER_PROPOSAL: &str = "limit_per_proposal";
pub const LIMIT_PER_HOUR: &str = "limit_per_hour";
pub const LIMIT_PENDING: &str = "limit_pending";
pub const LIMIT_ONE_PER_MARKET: &str = "limit_one_per_market";
pub const BAD_PROPOSAL: &str = "bad_proposal";
/// the firewall of the bot named for AI agents refused it (the rule's name follows)
pub const AGENT_LIMITS: &str = "agent_limits";
pub const NO_POSITION: &str = "no_position";
pub const AUTO_REFUSED: &str = "auto_confirm_refused";
/// A confirm of a theme or a layout: there is nothing to confirm.
pub const NOT_AN_ORDER: &str = "not_an_order";
/// A FLATTEN ALL (or FORCE FLATTEN) run is closing positions: nothing is confirmed meanwhile.
pub const FLATTENING: &str = "flattening";
/// Why a proposal that was waiting when a desk died is finished as cancelled at the next start.
pub const ORPHAN_REASON: &str = "cancelled: the desk stopped before it was decided";
/// The file that holds what waits (one per core of a process): `<prefix><pid>-<core>.json`.
const PENDING_PREFIX: &str = "kerf-proposals-pending-";

/// Who may propose: an MCP agent, a KERF Script strategy started in Propose mode (the name it was
/// given is the agent), and - not built yet - a plugin. All three come in by the same queue.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProposalSource {
    Mcp,
    Script,
    Plugin,
}

impl ProposalSource {
    fn word(self) -> &'static str {
        match self {
            ProposalSource::Mcp => "mcp",
            ProposalSource::Script => "script",
            ProposalSource::Plugin => "plugin",
        }
    }
}

/// A source with the name it gave itself (an MCP client's `clientInfo.name`): untrusted text.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Origin {
    pub source: ProposalSource,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProposalMethod {
    /// The order form's Smart Maker (a passive order that follows the touch).
    SmartMaker,
    /// A post-only limit order at a price (the 1-click path).
    Limit,
    /// CHASE EXIT: a reduce-only Smart Maker that closes part or all of a position.
    ChaseExit,
}

impl ProposalMethod {
    fn word(self) -> &'static str {
        match self {
            ProposalMethod::SmartMaker => "smart_maker",
            ProposalMethod::Limit => "limit",
            ProposalMethod::ChaseExit => "chase_exit",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProposalStatus {
    /// waiting for a person
    Pending,
    /// confirmed, and the desk started the order or the task (fills follow)
    Executed,
    Rejected,
    /// nobody decided before the time ran out
    Expired,
    /// PAUSE BOTS, CANCEL ALL, FLATTEN ALL or the desk stopping took it out of the queue
    Cancelled,
    /// confirmed, and a guard of the desk refused to start it
    Failed,
}

impl ProposalStatus {
    fn word(self) -> &'static str {
        match self {
            ProposalStatus::Pending => "pending",
            ProposalStatus::Executed => "executed",
            ProposalStatus::Rejected => "rejected",
            ProposalStatus::Expired => "expired",
            ProposalStatus::Cancelled => "cancelled",
            ProposalStatus::Failed => "failed",
        }
    }
}

/// Who confirmed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecidedBy {
    /// a person, through a desk-page route
    Desk,
    /// the core, PAPER only, with `auto_confirm_paper` on
    AutoPaper,
}

impl DecidedBy {
    fn word(self) -> &'static str {
        match self {
            DecidedBy::Desk => "desk",
            DecidedBy::AutoPaper => "auto_paper",
        }
    }
}

/// The limits, changed from the desk page only.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ProposalSettings {
    /// the largest proposal, in USD (a `chase_exit` is exempt: it only reduces a position); 0 = no limit (every limit here is
    /// the person's choice, owner 19.12: a person still confirms each proposal unless they turned that off)
    pub max_usd_per_proposal: f64,
    /// the most that may be proposed (and not rejected) within a rolling hour, in USD (`chase_exit`s are not counted); 0 = no limit
    pub max_usd_per_hour: f64,
    /// the most proposals waiting at once; 0 = no limit
    pub max_pending: u32,
    /// a proposal above this size needs a second confirmation; none: half the limit per proposal (no limit per proposal: no second press)
    pub double_confirm_usd: Option<f64>,
    /// PAPER only: the core confirms a proposal at once (never in LIVE)
    pub auto_confirm_paper: bool,
    /// how long a proposal waits when the agent names no time, in seconds
    pub ttl_default_s: u64,
    /// the bot whose limits judge every proposal before it is queued, as if it were that bot's order (its largest order,
    /// position and total, price, hours and orders a minute): one firewall for bots and AI agents. None: the limits above only
    pub agent_bot: Option<u32>,
}

impl Default for ProposalSettings {
    fn default() -> Self {
        ProposalSettings {
            max_usd_per_proposal: 100.0,
            max_usd_per_hour: 500.0,
            max_pending: 10,
            double_confirm_usd: None,
            auto_confirm_paper: false,
            ttl_default_s: DEFAULT_TTL_S,
            agent_bot: None,
        }
    }
}

impl ProposalSettings {
    /// The size above which a confirm needs a second press.
    pub fn double_confirm_at(&self) -> f64 {
        match (self.double_confirm_usd, self.max_usd_per_proposal > 0.0) {
            (Some(at), _) => at,
            (None, true) => self.max_usd_per_proposal * 0.5,
            (None, false) => f64::INFINITY,
        }
    }

    fn per_proposal(&self, usd: f64) -> Result<(), String> {
        if self.max_usd_per_proposal <= 0.0 || usd <= self.max_usd_per_proposal + 1e-9 {
            return Ok(());
        }
        Err(refuse(
            LIMIT_PER_PROPOSAL,
            format!(
                "this proposal is {}, above the {} limit per proposal (Automation -> AI assistant)",
                usd_words(usd),
                usd_words(self.max_usd_per_proposal)
            ),
        ))
    }

    /// `used`: what the last hour holds without this one.
    fn per_hour(&self, used: f64, usd: f64) -> Result<(), String> {
        if self.max_usd_per_hour <= 0.0 || used + usd <= self.max_usd_per_hour + 1e-9 {
            return Ok(());
        }
        Err(refuse(
            LIMIT_PER_HOUR,
            format!(
                "{} was proposed in the last hour; this {} would make {}, above the {} hourly limit",
                usd_words(used),
                usd_words(usd),
                usd_words(used + usd),
                usd_words(self.max_usd_per_hour)
            ),
        ))
    }

    fn needs_double_confirm(&self, usd: f64) -> bool {
        usd > self.double_confirm_at() + 1e-9
    }

    /// A change from the page: a JSON object with any of the six names; anything else is refused
    /// by name. `"double_confirm_usd": null` goes back to half the limit per proposal. A limit that is
    /// `null` or 0 is no limit. Nothing changes unless the whole change is valid.
    pub fn apply(&mut self, patch: &Value) -> Result<(), String> {
        let map = patch
            .as_object()
            .ok_or("the settings change is a JSON object")?;
        let mut next = self.clone();
        let none = |value: &Value| value.is_null() || value.as_f64() == Some(0.0);
        for (key, value) in map {
            let number = |lo: f64, hi: f64| -> Result<f64, String> {
                value
                    .as_f64()
                    .filter(|n| n.is_finite() && (lo..=hi).contains(n))
                    .ok_or_else(|| format!("{key} is a number from {lo} to {hi}"))
            };
            match key.as_str() {
                // null or 0: no limit
                "max_usd_per_proposal" if none(value) => next.max_usd_per_proposal = 0.0,
                "max_usd_per_hour" if none(value) => next.max_usd_per_hour = 0.0,
                "max_pending" if none(value) => next.max_pending = 0,
                "max_usd_per_proposal" => next.max_usd_per_proposal = number(10.0, 100_000.0)?,
                "max_usd_per_hour" => next.max_usd_per_hour = number(10.0, 1_000_000.0)?,
                "max_pending" => {
                    next.max_pending = value
                        .as_u64()
                        .filter(|n| (1..=50).contains(n))
                        .ok_or("max_pending is a whole number from 1 to 50, or empty for no limit")?
                        as u32;
                }
                "agent_bot" => {
                    next.agent_bot = if value.is_null() {
                        None
                    } else {
                        Some(value.as_u64().filter(|n| *n > 0 && *n <= u32::MAX as u64).ok_or("agent_bot is a bot's id, or null")? as u32)
                    };
                }
                "double_confirm_usd" => {
                    next.double_confirm_usd = if value.is_null() {
                        None
                    } else {
                        Some(number(1.0, 1_000_000.0)?)
                    };
                }
                "auto_confirm_paper" => {
                    next.auto_confirm_paper = value
                        .as_bool()
                        .ok_or("auto_confirm_paper is true or false")?;
                }
                "ttl_default_s" => {
                    next.ttl_default_s = value
                        .as_u64()
                        .filter(|n| (MIN_TTL_S..=MAX_TTL_S).contains(n))
                        .ok_or_else(|| {
                            format!("ttl_default_s is a whole number of seconds from {MIN_TTL_S} to {MAX_TTL_S}")
                        })?;
                }
                other => {
                    return Err(format!(
                        "unknown setting '{other}' (the settings are: max_usd_per_proposal, max_usd_per_hour, max_pending, double_confirm_usd, auto_confirm_paper, ttl_default_s)"
                    ))
                }
            }
        }
        if next.max_usd_per_hour > 0.0
            && next.max_usd_per_proposal > 0.0
            && next.max_usd_per_hour < next.max_usd_per_proposal
        {
            return Err("the limit per hour cannot be smaller than the limit per proposal".into());
        }
        *self = next;
        Ok(())
    }
}

/// What the order became once it was confirmed.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Execution {
    /// the desk's number of the task (Smart Maker, CHASE EXIT); none for a limit order
    pub task_id: Option<u32>,
    /// the task as the Execution Log names it (`chase#7`)
    pub task_label: Option<String>,
    /// the owner the fills of this order carry in the log and the journal (`engine#7`; its
    /// exchange stop's are `stop#7`)
    pub fill_owner: Option<String>,
    /// the client order id of a limit order
    pub cloid: Option<String>,
    pub started_ms: u64,
}

/// The markouts measured for the fills of a proposal at one horizon, added up: the dollars, and
/// the notional of the fills they were measured on (volume-weighted bps are `usd / notional`).
/// Positive is the price moving the fill's way (the journal's and the Execution Scorecard's sign).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct MarkSum {
    pub n: u32,
    pub usd: f64,
    pub notional: f64,
}

/// What the fills of the order or task came to so far. The fields after `list` are the Agent
/// Scorecard's (added in 1.2.3, so a file written before has them all at zero).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct FillTotals {
    pub count: u32,
    pub maker_count: u32,
    pub sz: f64,
    pub usd: f64,
    pub avg_px: Option<f64>,
    pub fee_usd: f64,
    pub builder_fee_usd: f64,
    pub first_ms: Option<u64>,
    pub last_ms: Option<u64>,
    /// the first fills one by one
    pub list: Vec<FillNote>,
    /// fills on the proposal's own side: the entry (for a CHASE EXIT its closing fills)
    pub in_sz: f64,
    pub in_usd: f64,
    /// fills on the other side: the proposal's own exchange stop
    pub out_sz: f64,
    pub out_usd: f64,
    /// what the fills realized (the exchange's closed P&L; PAPER: the session's own), fees not in it
    pub realized_usd: f64,
    /// closing fills for which no realized P&L was reported
    pub realized_missing: u32,
    pub m5: MarkSum,
    pub m30: MarkSum,
    /// the entry fills' price against the mid when it was proposed, as a COST (positive: worse), and the notional it was measured on
    pub slip_mid_usd: f64,
    pub slip_mid_notional: f64,
    /// the same against the limit price a `limit` proposal named
    pub slip_limit_usd: f64,
    pub slip_limit_notional: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct FillNote {
    pub tid: u64,
    pub t_ms: u64,
    pub owner: String,
    pub side: String,
    pub px: f64,
    pub sz: f64,
    pub usd: f64,
    pub fee_usd: f64,
    pub maker: bool,
    /// what this fill realized (a closing fill), none when the exchange did not say
    pub realized_usd: Option<f64>,
    pub m5_bps: Option<f64>,
    pub m5_usd: Option<f64>,
    pub m30_bps: Option<f64>,
    pub m30_usd: Option<f64>,
}

/// What the market did after a proposal that was NOT executed (rejected, expired, cancelled): the
/// mid is looked at again 30 s and 5 min after the decision, so the Agent Scorecard can say what the
/// proposed size would have been worth, marked to market, without fees and without slippage.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Shadow {
    /// the mid at the decision: where the shadow position would have been opened
    pub base_mid: Option<f64>,
    pub px_30s: Option<f64>,
    pub px_5m: Option<f64>,
    /// the horizon was looked at, or given up for want of a price: a `None` price is then final
    pub done_30s: bool,
    pub done_5m: bool,
}

impl Shadow {
    /// The shadow of a decision at a mid. Without one nothing can ever be measured.
    fn at(base_mid: Option<f64>) -> Shadow {
        let base_mid = base_mid.filter(|m| m.is_finite() && *m > 0.0);
        Shadow {
            base_mid,
            done_30s: base_mid.is_none(),
            done_5m: base_mid.is_none(),
            ..Shadow::default()
        }
    }

    fn open(&self) -> bool {
        !(self.done_30s && self.done_5m)
    }
}

/// The two horizons of a shadow, after the decision.
const SHADOW_30S_MS: u64 = 30_000;
const SHADOW_5M_MS: u64 = 300_000;
/// A horizon first looked at later than this after it fell due is not measured (the price then is
/// not the price at the horizon: the market was stale, or the desk was not running).
const SHADOW_LATE_MS: u64 = 10_000;
/// Fills of one proposal whose markouts are joined back to it (the rest still count in the totals).
const MARKOUT_FILLS_KEPT: u32 = 200;
/// Refusals by a limit kept, newest first (the Agent Scorecard counts them per agent).
const REFUSALS_KEPT: usize = 500;

/// A proposal an agent made that a limit of the desk refused: it never entered the queue, so it has
/// no row of its own, but the Agent Scorecard counts it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Refusal {
    /// tells one refusal from another that came in the same millisecond
    pub id: String,
    pub t_ms: u64,
    pub source: ProposalSource,
    pub client: String,
    /// `limit_per_proposal`, `limit_per_hour`, `limit_pending` or `limit_one_per_market`
    pub code: String,
    pub mode: String,
    pub network: String,
}

/// One proposal, as the queue, the state, the routes and the file hold it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Proposal {
    pub id: String,
    pub source: ProposalSource,
    /// the name the source gave itself, cleaned and cut short
    pub client: String,
    pub coin: String,
    pub name: String,
    /// `buy` or `sell`
    pub side: String,
    pub size_usd: f64,
    pub method: ProposalMethod,
    pub limit_px: Option<f64>,
    pub stop_px: Option<f64>,
    /// a Smart Maker's urgency, when the source asked for one other than passive
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub urgency: Option<hl_engines::urgency::Urgency>,
    /// the source's words, cleaned: shown to a person, never trusted
    #[serde(default)]
    pub reason: String,
    pub ttl_s: u64,
    pub created_ms: u64,
    pub expires_ms: u64,
    #[serde(default)]
    pub needs_double_confirm: bool,
    pub status: ProposalStatus,
    #[serde(default)]
    pub status_reason: Option<String>,
    pub decided_ms: Option<u64>,
    pub decided_by: Option<DecidedBy>,
    pub mid_at_proposal: Option<f64>,
    pub mid_at_decision: Option<f64>,
    pub time_to_decision_ms: Option<u64>,
    #[serde(default)]
    pub estimate: Value,
    /// `paper` or `live`, and the network, as the desk was when it was proposed
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub network: String,
    #[serde(default)]
    pub execution: Option<Execution>,
    #[serde(default)]
    pub fills: FillTotals,
    /// set when it was rejected, expired or cancelled; none for the others and for a proposal
    /// recorded before the Agent Scorecard existed
    #[serde(default)]
    pub shadow: Option<Shadow>,
}

impl Proposal {
    fn is_buy(&self) -> bool {
        self.side == "buy"
    }
}

/// What an MCP tool hands the core.
#[derive(Debug, Clone)]
pub struct ProposeParams {
    pub origin: Origin,
    pub coin: String,
    pub is_buy: bool,
    pub size_usd: f64,
    pub method: ProposalMethod,
    pub limit_px: Option<f64>,
    pub stop_px: Option<f64>,
    pub reason: String,
    /// how long it waits for a person, in seconds; none: the desk's default (`ttl_default_s`)
    pub ttl_s: Option<u64>,
    /// a Smart Maker's urgency (none: passive); never `now` - a proposal does not start as a
    /// market order
    pub urgency: Option<hl_engines::urgency::Urgency>,
}

/// The two things an MCP client may ask of the queue: to add to it, and to read what became of
/// its own proposals. Nothing else of the queue is reachable from there.
#[derive(Debug)]
pub enum McpProposalOp {
    Propose(ProposeParams),
    /// A theme or a layout, which a person applies (`core_proposals_look.rs`).
    ProposeLook(LookParams),
    Mine {
        origin: Origin,
        id: Option<String>,
        limit: usize,
    },
    /// The Agent Scorecard row of this caller alone (never another agent's).
    Scorecard {
        origin: Origin,
        range: String,
        mode: Option<String>,
    },
}

/// What the desk page does with the queue (never reachable from MCP, the automation API or a
/// webhook: the routes that send these are behind the browser session).
#[derive(Debug)]
pub enum ProposalOp {
    View {
        finished: usize,
    },
    /// The Agent Scorecard of every agent, for one mode and range (`GET /api/proposals/scorecard`).
    Scorecard {
        range: String,
        mode: Option<String>,
    },
    Confirm {
        id: String,
        double: bool,
    },
    Reject {
        id: String,
    },
    /// What a theme or layout proposal that waits holds, for the page to show or to read (the state
    /// push carries a description only).
    LookRead {
        id: String,
    },
    /// A person applies a theme or layout proposal. A layout comes with the name and the layout the
    /// page read from it with its own import.
    LookApply {
        id: String,
        layout: Option<(String, Value)>,
    },
    /// A person takes back the theme a proposal wrote.
    LookUndo {
        id: String,
    },
    /// the limits: `None` reads them, a JSON object changes them (see [`ProposalSettings::apply`])
    Settings(Option<Value>),
    /// Tests: the clock the queue sees runs `ms` ahead of the machine's.
    #[cfg(test)]
    Clock(u64),
}

#[derive(Serialize, Deserialize, Default)]
struct LogFile {
    proposals: Vec<Proposal>,
    /// what the limits refused (added with the Agent Scorecard; a file without it has none)
    #[serde(default)]
    refusals: Vec<Refusal>,
    /// the decided theme and layout proposals (a file from before has none)
    #[serde(default)]
    looks: Vec<LookProposal>,
}

/// Which process a desk runs in: a pending file of another process (or of an earlier run of this
/// one, which has another start time) belongs to a desk that died.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct ProcessId {
    pub pid: u32,
    pub started_ms: u64,
}

impl ProcessId {
    pub(super) fn this() -> ProcessId {
        static THIS: std::sync::OnceLock<ProcessId> = std::sync::OnceLock::new();
        *THIS.get_or_init(|| ProcessId {
            pid: std::process::id(),
            started_ms: now_ms(),
        })
    }
}

/// What waits, as one core keeps it on disk while it waits.
#[derive(Serialize, Deserialize, Default)]
struct PendingFile {
    pid: u32,
    started_ms: u64,
    pending: Vec<Proposal>,
    /// theme and layout proposals that wait (their payloads are not kept: a leftover is cancelled)
    #[serde(default)]
    look: Vec<LookProposal>,
}

pub(super) struct ProposalDesk {
    settings: ProposalSettings,
    pending: Vec<Proposal>,
    /// newest first
    finished: VecDeque<Proposal>,
    /// refused by a limit, newest first (bounded)
    refusals: VecDeque<Refusal>,
    /// the theme and layout proposals that wait, and the ones decided (newest first): kept apart from
    /// the orders so nothing that adds orders up can reach them
    look_pending: Vec<LookProposal>,
    look_finished: VecDeque<LookProposal>,
    dir: Option<std::path::PathBuf>,
    /// engine id -> proposal, for the fills of this session's tasks (ids start again every session)
    by_task: HashMap<u32, String>,
    by_cloid: HashMap<String, String>,
    /// trade id -> proposal, so a markout that arrives later finds the proposal its fill was
    /// counted on (this session only, like `by_task`)
    by_tid: HashMap<u64, String>,
    unsaved_since: Option<u64>,
    /// something in the files could not be read (and was set aside)
    note: Option<String>,
    /// counts every change, so a page can tell a new proposal from the same ones
    seq: u64,
    /// tests: how far ahead of the machine the queue's clock runs
    skew_ms: u64,
    /// the process this desk runs in, and a tag of this core: the name of its pending file
    me: ProcessId,
    core_tag: String,
    /// the ids the pending file holds now (none: there is no file)
    pending_saved: Option<Vec<String>>,
    /// proposals found waiting in the file of a desk that died: the core finishes them as
    /// cancelled at start (`Core::proposals_recover`) and then removes their files
    orphans: Vec<Proposal>,
    look_orphans: Vec<LookProposal>,
    orphan_files: Vec<std::path::PathBuf>,
    /// tests: how many times the pending file was written or removed
    #[cfg(test)]
    pending_writes: u32,
}

impl ProposalDesk {
    /// Kept in memory only (tests, a desk without a config folder).
    pub(super) fn in_memory() -> Self {
        ProposalDesk {
            settings: ProposalSettings::default(),
            pending: Vec::new(),
            finished: VecDeque::new(),
            refusals: VecDeque::new(),
            look_pending: Vec::new(),
            look_finished: VecDeque::new(),
            dir: None,
            by_task: HashMap::new(),
            by_cloid: HashMap::new(),
            by_tid: HashMap::new(),
            unsaved_since: None,
            note: None,
            seq: 0,
            skew_ms: 0,
            me: ProcessId::this(),
            core_tag: hl_core::random_hex(4),
            pending_saved: None,
            orphans: Vec::new(),
            look_orphans: Vec::new(),
            orphan_files: Vec::new(),
            #[cfg(test)]
            pending_writes: 0,
        }
    }

    /// The limits and the finished proposals of the config folder `dir`.
    pub(super) fn open(dir: std::path::PathBuf) -> Self {
        Self::open_in(dir, ProcessId::this())
    }

    /// `open` for a desk running as `me` (tests play another process to leave a dead desk's file).
    pub(super) fn open_in(dir: std::path::PathBuf, me: ProcessId) -> Self {
        use crate::schema::{read_json, Loaded};
        let mut desk = ProposalDesk::in_memory();
        desk.me = me;
        let mut notes = Vec::new();
        match read_json::<ProposalSettings>(&dir.join(PROPOSALS_FILE), SCHEMA, |_, data| Ok(data)) {
            Loaded::Read(settings) => desk.settings = settings,
            Loaded::Missing => {}
            Loaded::SetAside(why) => notes.push(why),
        }
        match read_json::<LogFile>(&dir.join(PROPOSALS_LOG_FILE), SCHEMA, |_, data| Ok(data)) {
            Loaded::Read(file) => {
                let mut kept = file.proposals;
                kept.sort_by_key(|p| std::cmp::Reverse(p.created_ms));
                // whatever was still waiting when a desk died did not happen
                for p in &mut kept {
                    if p.status == ProposalStatus::Pending {
                        p.status = ProposalStatus::Cancelled;
                        p.status_reason = Some(ORPHAN_REASON.into());
                        // the moment of that decision is not known: nothing to measure after it
                        p.shadow = Some(Shadow::at(None));
                    }
                }
                kept.truncate(FINISHED_KEPT);
                desk.finished = kept.into();
                let mut refusals = file.refusals;
                refusals.sort_by_key(|r| std::cmp::Reverse(r.t_ms));
                refusals.truncate(REFUSALS_KEPT);
                desk.refusals = refusals.into();
                let mut looks = file.looks;
                looks.sort_by_key(|p| std::cmp::Reverse(p.created_ms));
                for p in &mut looks {
                    if p.status == LookStatus::Pending {
                        p.status = LookStatus::Cancelled;
                        p.status_reason = Some(ORPHAN_REASON.into());
                    }
                }
                looks.truncate(LOOK_FINISHED_KEPT);
                desk.look_finished = looks.into();
            }
            Loaded::Missing => {}
            Loaded::SetAside(why) => notes.push(why),
        }
        // the files of the desks that died with proposals waiting (another process, or an earlier
        // run of this one); a core of this very process keeps its own file and is left alone
        let mut files: Vec<std::path::PathBuf> = std::fs::read_dir(&dir)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.path())
                    .filter(|path| {
                        path.file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|n| n.starts_with(PENDING_PREFIX) && n.ends_with(".json"))
                    })
                    .collect()
            })
            .unwrap_or_default();
        files.sort();
        for path in files {
            match read_json::<PendingFile>(&path, SCHEMA, |_, data| Ok(data)) {
                Loaded::Read(file) => {
                    if file.pid == me.pid && file.started_ms == me.started_ms {
                        continue;
                    }
                    desk.orphans.extend(file.pending);
                    desk.look_orphans.extend(file.look);
                    desk.orphan_files.push(path);
                }
                Loaded::Missing => {}
                Loaded::SetAside(why) => notes.push(why),
            }
        }
        desk.orphans.sort_by_key(|p| p.created_ms);
        desk.look_orphans.sort_by_key(|p| p.created_ms);
        desk.note = (!notes.is_empty()).then(|| notes.join("; "));
        desk.dir = Some(dir);
        desk
    }

    /// What waits is written to this core's pending file whenever the queue changed (a proposal
    /// came in, or left): atomically, and only then - an unchanged queue costs nothing. An empty
    /// queue removes the file. A desk that is killed leaves the file: the next start finishes what
    /// it holds as cancelled.
    fn save_pending(&mut self) {
        let Some(dir) = &self.dir else {
            return;
        };
        let ids: Vec<String> = self
            .pending
            .iter()
            .map(|p| p.id.clone())
            .chain(self.look_pending.iter().map(|p| p.id.clone()))
            .collect();
        let held = self.pending_saved.as_deref().unwrap_or(&[]);
        if held == ids.as_slice() {
            return;
        }
        let path = dir.join(format!(
            "{PENDING_PREFIX}{}-{}.json",
            self.me.pid, self.core_tag
        ));
        #[cfg(test)]
        {
            self.pending_writes += 1;
        }
        if ids.is_empty() {
            let _ = std::fs::remove_file(&path);
            self.pending_saved = None;
            return;
        }
        let file = PendingFile {
            pid: self.me.pid,
            started_ms: self.me.started_ms,
            pending: self.pending.clone(),
            look: self.look_pending.clone(),
        };
        match crate::schema::write_json(&path, SCHEMA, &file) {
            Ok(()) => self.pending_saved = Some(ids),
            Err(error) => tracing::warn!("the waiting proposals could not be saved: {error}"),
        }
    }

    fn clock(&self, now: u64) -> u64 {
        now.saturating_add(self.skew_ms)
    }

    /// What was proposed within the rolling hour and not rejected. A close (`chase_exit`) is not
    /// counted: it only reduces a position and is not held to the hourly limit.
    fn hour_usd(&self, now: u64) -> f64 {
        let since = now.saturating_sub(HOUR_MS);
        self.pending
            .iter()
            .chain(self.finished.iter())
            .filter(|p| {
                p.created_ms >= since
                    && p.status != ProposalStatus::Rejected
                    && p.method != ProposalMethod::ChaseExit
            })
            .map(|p| p.size_usd)
            .sum()
    }

    /// The cards that wait ask for a second press by the size set now, not by the one of when they came.
    fn recount_double_confirm(&mut self) {
        for p in &mut self.pending {
            p.needs_double_confirm = self.settings.needs_double_confirm(p.size_usd);
        }
    }

    fn save_settings(&self) -> Result<(), String> {
        let Some(dir) = &self.dir else {
            return Ok(());
        };
        crate::schema::write_json(&dir.join(PROPOSALS_FILE), SCHEMA, &self.settings)
            .map_err(|e| format!("the proposal limits could not be saved: {e}"))
    }

    /// The finished proposals, written next to what the file already holds (another core of this
    /// process may have written since this one started: what is here wins, nothing else is lost).
    fn save_log(&mut self) {
        self.unsaved_since = None;
        let Some(dir) = &self.dir else {
            return;
        };
        let path = dir.join(PROPOSALS_LOG_FILE);
        let (mut all, held_refusals, held_looks): (
            HashMap<String, Proposal>,
            Vec<Refusal>,
            Vec<LookProposal>,
        ) = match crate::schema::read_json::<LogFile>(&path, SCHEMA, |_, data| Ok(data)) {
            crate::schema::Loaded::Read(file) => (
                file.proposals
                    .into_iter()
                    .map(|p| (p.id.clone(), p))
                    .collect(),
                file.refusals,
                file.looks,
            ),
            _ => (HashMap::new(), Vec::new(), Vec::new()),
        };
        for p in &self.finished {
            all.insert(p.id.clone(), p.clone());
        }
        let mut proposals: Vec<Proposal> = all.into_values().collect();
        proposals.sort_by_key(|p| std::cmp::Reverse(p.created_ms));
        proposals.truncate(FINISHED_KEPT);
        // the refusals the same way: what the file holds, and what is here, each once
        let mut refusals: Vec<Refusal> = held_refusals;
        for r in &self.refusals {
            if !refusals.iter().any(|held| held.id == r.id) {
                refusals.push(r.clone());
            }
        }
        refusals.sort_by_key(|r| std::cmp::Reverse(r.t_ms));
        refusals.truncate(REFUSALS_KEPT);
        // the decided looks the same way: what the file holds and what is here, each once
        let mut looks: Vec<LookProposal> = self.look_finished.iter().cloned().collect();
        for held in held_looks {
            if !looks.iter().any(|l| l.id == held.id) {
                looks.push(held);
            }
        }
        looks.sort_by_key(|p| std::cmp::Reverse(p.created_ms));
        looks.truncate(LOOK_FINISHED_KEPT);
        if let Err(error) = crate::schema::write_json(
            &path,
            SCHEMA,
            &LogFile {
                proposals,
                refusals,
                looks,
            },
        ) {
            tracing::warn!("the proposal log could not be saved: {error}");
        }
    }
}

/// The text of a source, made safe to show: control characters and the invisible formatting ones
/// (bidirectional overrides, zero-width marks) dropped, runs of white space made one space, at
/// most `max` characters.
pub fn clean_text(text: &str, max: usize) -> String {
    let mut out = String::new();
    let mut count = 0usize;
    let mut cut = false;
    let mut pending_space = false;
    for c in text.chars() {
        if c.is_whitespace() || (c.is_control() && matches!(c, '\n' | '\r' | '\t')) {
            pending_space = !out.is_empty();
            continue;
        }
        if c.is_control() || is_format_char(c) {
            continue;
        }
        let needed = 1 + usize::from(pending_space);
        if count + needed > max {
            cut = true;
            break;
        }
        if pending_space {
            out.push(' ');
            count += 1;
            pending_space = false;
        }
        out.push(c);
        count += 1;
    }
    if cut {
        // the cut is said, inside the bound
        while count >= max.max(1) {
            if out.pop().is_none() {
                break;
            }
            count -= 1;
        }
        out.push('…');
    }
    out
}

fn is_format_char(c: char) -> bool {
    matches!(c as u32,
        0x00AD | 0x061C | 0x180E
        | 0x200B..=0x200F
        | 0x202A..=0x202E
        | 0x2060..=0x206F
        | 0xFEFF
        | 0xFFF9..=0xFFFB
        | 0xE0000..=0xE007F)
}

/// A refusal: `<code>: <words>`.
fn refuse(code: &str, words: impl std::fmt::Display) -> String {
    format!("{code}: {words}")
}

/// The name an agent is filed under and finds its own proposals by.
fn client_name(origin: &Origin) -> String {
    let name = clean_text(&origin.name, CLIENT_MAX_CHARS);
    if name.is_empty() {
        "unknown".into()
    } else {
        name
    }
}

fn usd_words(usd: f64) -> String {
    format!("${usd:.2}")
}

impl Core {
    /// The time the queue goes by: the machine's, ahead by a test's skew.
    fn proposals_now(&self, now: u64) -> u64 {
        self.proposals.clock(now)
    }

    fn mode_word(&self) -> &'static str {
        if self.exec_mode == ExecMode::Paper {
            "paper"
        } else {
            "live"
        }
    }

    /// The MCP side of the queue.
    pub(super) fn proposals_mcp(&mut self, op: McpProposalOp, now: u64) -> Result<Value, String> {
        let now = self.proposals_now(now);
        match op {
            McpProposalOp::Propose(mut params) => {
                // whatever the caller wrote, a request that came in by MCP is an MCP agent's: a
                // strategy has a request of its own (`ScriptProposalOp`) and nothing else claims it
                params.origin.source = ProposalSource::Mcp;
                let origin = params.origin.clone();
                let answer = self.proposals_propose(params, now);
                if let Err(why) = &answer {
                    self.proposals_note_refusal(&origin, why, now);
                }
                answer
            }
            McpProposalOp::ProposeLook(mut params) => {
                // whatever the caller wrote, a request that came in by MCP is an MCP agent's
                params.origin.source = ProposalSource::Mcp;
                self.looks_propose(params, now)
            }
            McpProposalOp::Scorecard {
                origin,
                range,
                mode,
            } => self.agent_scorecard_of(&origin, &range, mode.as_deref(), now),
            McpProposalOp::Mine { origin, id, limit } => {
                let client = client_name(&origin);
                // what waits, oldest first, then what was decided, newest first: orders and the
                // themes and layouts together, each row with its `kind`
                let mine = |p_source: ProposalSource, p_client: &str, p_id: &str| {
                    p_source == origin.source
                        && p_client == client
                        && id.as_deref().is_none_or(|wanted| wanted == p_id)
                };
                let mut waiting: Vec<(u64, Value)> = self
                    .proposals
                    .pending
                    .iter()
                    .filter(|p| mine(p.source, &p.client, &p.id))
                    .map(|p| (p.created_ms, agent_view(p, now)))
                    .chain(
                        self.proposals
                            .look_pending
                            .iter()
                            .filter(|p| mine(p.source, &p.client, &p.id))
                            .map(|p| (p.created_ms, look_agent_view(p, now))),
                    )
                    .collect();
                waiting.sort_by_key(|(created, _)| *created);
                let mut decided: Vec<(u64, Value)> = self
                    .proposals
                    .finished
                    .iter()
                    .filter(|p| mine(p.source, &p.client, &p.id))
                    .map(|p| (p.created_ms, agent_view(p, now)))
                    .chain(
                        self.proposals
                            .look_finished
                            .iter()
                            .filter(|p| mine(p.source, &p.client, &p.id))
                            .map(|p| (p.created_ms, look_agent_view(p, now))),
                    )
                    .collect();
                decided.sort_by_key(|(created, _)| std::cmp::Reverse(*created));
                let rows: Vec<Value> = waiting
                    .into_iter()
                    .chain(decided)
                    .take(limit)
                    .map(|(_, row)| row)
                    .collect();
                Ok(json!({
                    "proposals": rows,
                    "note": "status only: an agent cannot confirm or reject; a person does at the desk",
                }))
            }
        }
    }

    /// The desk page's side of the queue.
    pub(super) fn proposals_desk_op(&mut self, op: ProposalOp, now: u64) -> Result<Value, String> {
        let now = self.proposals_now(now);
        match op {
            ProposalOp::View { finished } => Ok(self.proposals_view_of(now, finished)),
            ProposalOp::Scorecard { range, mode } => {
                self.agent_scorecard_view(&range, mode.as_deref(), now)
            }
            ProposalOp::Confirm { id, double } => {
                self.proposals_confirm(&id, double, DecidedBy::Desk, now)
            }
            ProposalOp::Reject { id } => self.proposals_reject(&id, now),
            ProposalOp::LookRead { id } => self.looks_read(&id, now),
            ProposalOp::LookApply { id, layout } => self.looks_apply(&id, layout, now),
            ProposalOp::LookUndo { id } => self.looks_undo(&id, now),
            ProposalOp::Settings(None) => Ok(self.proposals_view_of(now, 0)["settings"].clone()),
            ProposalOp::Settings(Some(patch)) => {
                let mut next = self.proposals.settings.clone();
                next.apply(&patch)?;
                let changed = next != self.proposals.settings;
                self.proposals.settings = next;
                self.proposals.recount_double_confirm();
                self.proposals.save_settings()?;
                if changed {
                    self.proposal_log_line(
                        "settings",
                        "the proposal limits were changed from the desk",
                        patch.to_string(),
                        true,
                    );
                }
                self.proposals.seq += 1;
                self.state_dirty = true;
                Ok(self.proposals_view_of(now, 0)["settings"].clone())
            }
            #[cfg(test)]
            ProposalOp::Clock(ms) => {
                self.proposals.skew_ms = ms;
                Ok(json!({ "skew_ms": ms }))
            }
        }
    }

    /// The firewall of the bot named for AI agents, on a proposal: the same check a bot's order meets before it is signed,
    /// with the rule's name in the refusal. A proposal is a resting order at its limit price, or at the mid.
    #[allow(clippy::too_many_arguments)]
    fn proposal_agent_wall(
        &mut self,
        bot: u32,
        coin: &str,
        is_buy: bool,
        usd: f64,
        limit_px: Option<f64>,
        mid: Option<f64>,
        now: u64,
    ) -> Result<(), String> {
        let grant = self
            .bots
            .watch
            .roster
            .lock()
            .ok()
            .and_then(|all| all.iter().find(|g| g.id == bot).cloned());
        let Some(grant) = grant else {
            return Err(refuse(
                AGENT_LIMITS,
                format!("the bot #{bot} whose limits AI agents trade under is gone: name another in Automation -> AI assistant, or none"),
            ));
        };
        if grant.max_order_usd > 0.0 && usd > grant.max_order_usd + 1e-9 {
            return Err(refuse(
                AGENT_LIMITS,
                format!(
                    "limit max_order: {} is above the {} of {}'s token",
                    usd_words(usd),
                    usd_words(grant.max_order_usd),
                    grant.name
                ),
            ));
        }
        if !grant.coins.is_empty() && !grant.coins.iter().any(|c| c == coin) {
            return Err(refuse(
                AGENT_LIMITS,
                format!("limit markets: {}'s token does not name {coin}", grant.name),
            ));
        }
        // its price as a bot's order would have it: the limit, the mid, the mark; with none the size cannot be told
        let px = limit_px
            .or(mid)
            .filter(|x| *x > 0.0)
            .unwrap_or_else(|| self.bot_mark(coin));
        if px <= 0.0 {
            return Err(refuse(AGENT_LIMITS, format!("limit max_position: the desk has no price of {coin} yet, so it cannot tell what the proposal is worth")));
        }
        let to_dec = |x: f64| {
            rust_decimal::Decimal::from_f64_retain(x).filter(|x| hl_core::px::possible(*x))
        };
        let (Some(sz), Some(px)) = (to_dec(usd / px), to_dec(px)) else {
            return Err(refuse(
                AGENT_LIMITS,
                format!("the size or the price is more than a market can have, so the limits of {}'s token cannot be checked", grant.name),
            ));
        };
        let kind = json!({ "limit": { "tif": "Alo" } });
        let wanted = super::bot_wall_desk::Wanted {
            coin,
            spot: coin.contains('/') || coin.starts_with('@'),
            is_buy,
            sz,
            px,
            kind: &kind,
        };
        self.bot_wall_check(&grant, &wanted, now)
            .map_err(|words| refuse(AGENT_LIMITS, words))
    }

    /// The dollar limits and the agents' firewall once more, for a card about to be confirmed: it may have waited for
    /// minutes. A close is exempt from them here as it is when it is proposed.
    fn proposal_fits_now(&mut self, at: usize, now: u64) -> Result<(), String> {
        let p = &self.proposals.pending[at];
        if p.method == ProposalMethod::ChaseExit {
            return Ok(());
        }
        let (coin, is_buy, usd, limit_px) = (p.coin.clone(), p.is_buy(), p.size_usd, p.limit_px);
        self.proposals.settings.per_proposal(usd)?;
        if let Some(bot) = self.proposals.settings.agent_bot {
            let mid = self.mid_of(&coin);
            self.proposal_agent_wall(bot, &coin, is_buy, usd, limit_px, mid, now)?;
        }
        // a card lives for five minutes at most, so it is always in the hour's sum itself
        let others = self.proposals.hour_usd(now) - usd;
        self.proposals.settings.per_hour(others, usd)
    }

    /// A proposal asked for: checked against the desk's state and the limits, put in the queue,
    /// and - PAPER with `auto_confirm_paper` on - confirmed at once.
    fn proposals_propose(&mut self, p: ProposeParams, now: u64) -> Result<Value, String> {
        // PAUSE BOTS holds every bot-like source, this one included
        if self.ext_flags.is_paused() {
            let why = self
                .ext_flags
                .pause_note()
                .map(|n| format!(" Why it is on: {}", n.text))
                .unwrap_or_default();
            return Err(refuse(
                BOTS_PAUSED,
                format!("PAUSE BOTS is on, so no proposal is taken until RESUME BOTS.{why}"),
            ));
        }
        // nothing is confirmed while a FLATTEN ALL run is closing positions: a proposal that
        // would be confirmed at once is not even taken (one that waits is refused its confirm)
        if self.flatten.is_some()
            && self.proposals.settings.auto_confirm_paper
            && self.exec_mode == ExecMode::Paper
        {
            return Err(self.flattening_refusal());
        }
        let Some(market) = self.universe.get(&p.coin).cloned() else {
            return Err(refuse(
                "unknown_market",
                format!("there is no market {} on {}", p.coin, self.network),
            ));
        };
        let coin = market.coin.clone();
        let mut usd = p.size_usd;
        if !usd.is_finite() || usd <= 0.0 {
            return Err(refuse(BAD_PROPOSAL, "size_usd is a number above zero"));
        }
        if usd < hl_engines::MIN_ORDER_NOTIONAL {
            return Err(refuse(
                "below_minimum",
                format!(
                    "{} is under the {} minimum order of Hyperliquid",
                    usd_words(usd),
                    usd_words(hl_engines::MIN_ORDER_NOTIONAL)
                ),
            ));
        }
        let mid = self.mid_of(&coin);
        match p.method {
            ProposalMethod::Limit => {
                let px = p.limit_px.filter(|px| px.is_finite() && *px > 0.0);
                let Some(px) = px else {
                    return Err(refuse(
                        BAD_PROPOSAL,
                        "method limit needs limit_price, a price above zero",
                    ));
                };
                if p.stop_px.is_some() {
                    return Err(refuse(
                        BAD_PROPOSAL,
                        "a stop comes only with method smart_maker: a limit order carries none",
                    ));
                }
                if p.urgency.is_some() {
                    return Err(refuse(
                        BAD_PROPOSAL,
                        "urgency is only for method smart_maker: a limit order rests at its price",
                    ));
                }
                if let Some(book) = self.books.get(&coin) {
                    let crosses = if p.is_buy {
                        book.best_ask().is_some_and(|ask| px >= to_f64(ask.px))
                    } else {
                        book.best_bid().is_some_and(|bid| px <= to_f64(bid.px))
                    };
                    if crosses {
                        return Err(refuse(
                            BAD_PROPOSAL,
                            format!("a post-only {} at {px} would cross the book: a limit order rests at its price, it does not take", if p.is_buy { "buy" } else { "sell" }),
                        ));
                    }
                }
            }
            ProposalMethod::SmartMaker | ProposalMethod::ChaseExit => {
                if p.limit_px.is_some() {
                    return Err(refuse(
                        BAD_PROPOSAL,
                        "limit_price is only for method limit: a Smart Maker follows the touch itself",
                    ));
                }
                if p.method == ProposalMethod::ChaseExit && p.urgency.is_some() {
                    return Err(refuse(
                        BAD_PROPOSAL,
                        "urgency is only for method smart_maker: a chase_exit never goes to market",
                    ));
                }
                if p.urgency == Some(hl_engines::urgency::Urgency::Now) {
                    return Err(refuse(
                        BAD_PROPOSAL,
                        "urgency now is a market order, which a proposal cannot ask for: use passive, normal or urgent",
                    ));
                }
                if p.method == ProposalMethod::ChaseExit && p.stop_px.is_some() {
                    return Err(refuse(
                        BAD_PROPOSAL,
                        "a stop protects a position being built; a chase_exit only reduces one",
                    ));
                }
                if let Some(stop) = p.stop_px {
                    if market.is_spot() {
                        return Err(refuse(
                            BAD_PROPOSAL,
                            "a spot market has no exchange stop: leave stop_price out",
                        ));
                    }
                    if !(stop.is_finite() && stop > 0.0) {
                        return Err(refuse(BAD_PROPOSAL, "stop_price is a price above zero"));
                    }
                    if let Some(why) = self.far_from_market(&market.coin, "stop", stop) {
                        return Err(refuse(BAD_PROPOSAL, why));
                    }
                    if let Some(mid) = mid {
                        let config = BracketConfig {
                            stop_px: Some(stop),
                            ..BracketConfig::default()
                        };
                        config
                            .validate(p.is_buy, mid)
                            .map_err(|why| refuse(BAD_PROPOSAL, why))?;
                    }
                }
            }
        }
        if p.method == ProposalMethod::ChaseExit {
            if market.is_spot() {
                return Err(refuse(
                    BAD_PROPOSAL,
                    "chase_exit closes a perp position: a spot pair is sold with a smart_maker",
                ));
            }
            let position = self.held_now(&coin);
            if position.is_zero() {
                return Err(refuse(
                    NO_POSITION,
                    format!("there is no position on {coin} to close"),
                ));
            }
            if p.is_buy != (position < Decimal::ZERO) {
                return Err(refuse(
                    NO_POSITION,
                    format!(
                        "the position on {coin} is {}: a chase_exit on it is a {}",
                        if position > Decimal::ZERO {
                            "long"
                        } else {
                            "short"
                        },
                        if position > Decimal::ZERO {
                            "sell"
                        } else {
                            "buy"
                        },
                    ),
                ));
            }
            // A close can only reduce what is held, so it is never held to the dollar limits (a limit
            // must not strand a position). What it asks for is capped to the position, so the number
            // a person reads is what the confirm can close at most: the part of the position this
            // size is of, never more (the confirm sizes the reduce-only order from the position it
            // finds then, `proposal_request_of`).
            // Without a price there is no cap, and the card would say the size the agent named,
            // whatever is held: nothing is proposed until the market has a price.
            let Some(mid) = mid.filter(|m| *m > 0.0) else {
                return Err(refuse(
                    "no_price",
                    format!(
                        "the desk has no price of {coin} yet, so it cannot tell what part of the position {} is: propose it again when the market has a price",
                        usd_words(usd)
                    ),
                ));
            };
            let held = round_to(to_f64(position.abs()) * mid, 2);
            if usd > held {
                usd = held;
            }
            if usd < hl_engines::MIN_ORDER_NOTIONAL {
                return Err(refuse(
                    "below_minimum",
                    format!(
                        "the position on {coin} is worth {} now, under the {} minimum of a passive close on Hyperliquid: close it at market",
                        usd_words(held),
                        usd_words(hl_engines::MIN_ORDER_NOTIONAL)
                    ),
                ));
            }
        }
        // the start-up check of a LIVE desk: nothing new from a bot before it is done
        let request = self.proposal_request_of(
            &coin, p.is_buy, usd, p.method, p.limit_px, p.stop_px, p.urgency, mid,
        );
        if let Some(why) = request.as_ref().and_then(|r| self.ext_startup_refusal(r)) {
            return Err(why);
        }

        // the dollar limits, each one named with its value; a chase_exit only reduces a position and is
        // exempt from both (it still obeys the queue length, the time to live, the kill-switch hold and
        // the double confirm, and a person still confirms it in LIVE)
        let reduces = p.method == ProposalMethod::ChaseExit;
        let settings = self.proposals.settings.clone();
        if !reduces {
            settings.per_proposal(usd)?;
        }
        let origin = Origin {
            source: p.origin.source,
            name: clean_text(&p.origin.name, CLIENT_MAX_CHARS),
        };
        let client = client_name(&origin);
        // An agent names itself (`clientInfo.name` of its `initialize`), so its name is no key: under
        // another name it would have a second card on the market. The agents share the one place
        // of a market; a strategy has the name the person gave it, and that name is its own.
        let named_by_itself = origin.source != ProposalSource::Script;
        let waits = self.proposals.pending.iter().find(|q| {
            q.source == origin.source && q.coin == coin && (named_by_itself || q.client == client)
        });
        if let Some(waits) = waits {
            let whose = if waits.client == client {
                client.clone()
            } else {
                "an agent".to_string()
            };
            return Err(refuse(
                LIMIT_ONE_PER_MARKET,
                format!(
                    "{whose} already has a proposal waiting on {}: one per market for agents, whatever the name, until a person decides it or it expires",
                    self.display_name(&coin)
                ),
            ));
        }
        if settings.max_pending > 0 && self.proposals.waiting() >= settings.max_pending as usize {
            return Err(refuse(
                LIMIT_PENDING,
                format!(
                    "{} proposals are waiting, the limit is {}: a person has to decide some first",
                    self.proposals.waiting(),
                    settings.max_pending
                ),
            ));
        }
        if let (Some(bot), false) = (settings.agent_bot, reduces) {
            self.proposal_agent_wall(bot, &coin, p.is_buy, usd, p.limit_px, mid, now)?;
        }
        if !reduces {
            settings.per_hour(self.proposals.hour_usd(now), usd)?;
        }

        // the market is followed for the estimate, and for the person's confirm that follows
        if !self.fine_subs.contains(&coin) || self.mcp_follow.contains_key(&coin) {
            self.mcp_follow_market(&coin, now_ms());
        }
        let estimate =
            self.proposal_estimate(&coin, p.is_buy, usd, p.method, p.limit_px, p.urgency);
        let ttl_s = p
            .ttl_s
            .unwrap_or(settings.ttl_default_s)
            .clamp(MIN_TTL_S, MAX_TTL_S);
        let mut id = format!("pr-{}", hl_core::random_hex(4));
        while self
            .proposals
            .pending
            .iter()
            .chain(self.proposals.finished.iter())
            .any(|q| q.id == id)
        {
            id = format!("pr-{}", hl_core::random_hex(4));
        }
        let proposal = Proposal {
            id: id.clone(),
            source: origin.source,
            client: client.clone(),
            name: self.display_name(&coin),
            coin,
            side: if p.is_buy { "buy" } else { "sell" }.into(),
            size_usd: usd,
            method: p.method,
            limit_px: p.limit_px,
            stop_px: p.stop_px,
            urgency: p.urgency,
            reason: clean_text(&p.reason, REASON_MAX_CHARS),
            ttl_s,
            created_ms: now,
            expires_ms: now + ttl_s * 1_000,
            needs_double_confirm: settings.needs_double_confirm(usd),
            status: ProposalStatus::Pending,
            status_reason: None,
            decided_ms: None,
            decided_by: None,
            mid_at_proposal: mid,
            mid_at_decision: None,
            time_to_decision_ms: None,
            estimate,
            mode: self.mode_word().into(),
            network: self.network.to_string(),
            execution: None,
            fills: FillTotals::default(),
            shadow: None,
        };
        let mut answer = agent_view(&proposal, now);
        answer["proposal_id"] = json!(id);
        answer["estimate"] = proposal.estimate.clone();
        answer["needs_double_confirm"] = json!(proposal.needs_double_confirm);
        answer["note"] = json!("proposed, not placed: a person confirms it at the desk, it expires if nobody does. Read get_proposals to see what became of it.");
        self.proposal_record("created", "core", &proposal, None);
        self.proposals.pending.push(proposal);
        self.proposals.seq += 1;
        self.state_dirty = true;
        // PAPER only, and only on the setting: the mode is read here, at the moment of confirming
        let auto = settings.auto_confirm_paper && self.exec_mode == ExecMode::Paper;
        if !auto {
            // what the agent was told is waiting is on disk before it hears it
            self.proposals.save_pending();
        }
        if auto {
            self.proposals_confirm(&id, true, DecidedBy::AutoPaper, now)?;
            let done = self
                .proposals
                .finished
                .iter()
                .find(|q| q.id == id)
                .map(|q| agent_view(q, now))
                .unwrap_or(Value::Null);
            answer["status"] = done["status"].clone();
            answer["decided_by"] = done["decided_by"].clone();
            answer["task_id"] = done["task_id"].clone();
            answer["note"] = json!("proposed and confirmed by the desk's PAPER auto-confirm: the paper order is working. Read get_proposals for its fills.");
        }
        Ok(answer)
    }

    /// The request the order form sends for a method (`None` when it cannot be built yet: a
    /// CHASE EXIT of a position that is gone).
    #[allow(clippy::too_many_arguments)]
    fn proposal_request_of(
        &self,
        coin: &str,
        is_buy: bool,
        usd: f64,
        method: ProposalMethod,
        limit_px: Option<f64>,
        stop_px: Option<f64>,
        urgency: Option<hl_engines::urgency::Urgency>,
        mid: Option<f64>,
    ) -> Option<ApiRequest> {
        match method {
            ProposalMethod::SmartMaker => Some(ApiRequest::ChaseStart(ChaseParams {
                coin: coin.to_string(),
                is_buy,
                usd: Some(usd),
                size: None,
                offset_ticks: 0,
                max_chase_bps: default_max_chase(),
                slice_usd: None,
                reduce_only: false,
                min_requote_ms: None,
                shield_enabled: None,
                exchange_stop: stop_px.map(|px| BracketConfig {
                    stop_px: Some(px),
                    ..BracketConfig::default()
                }),
                stealth: false,
                split: false,
                zero_overfill: false,
                toxicity: None,
                urgency,
                join_best: false,
                from_bot: false,
                limit_px: None,
            })),
            ProposalMethod::Limit => Some(ApiRequest::OneClickOrder {
                coin: coin.to_string(),
                is_buy,
                px: limit_px?,
                usd,
                reduce_only: false,
            }),
            ProposalMethod::ChaseExit => {
                let position = self.held_now(coin);
                let mid = mid.filter(|m| *m > 0.0)?;
                let notional = to_f64(position.abs()) * mid;
                if position.is_zero() || notional <= 0.0 {
                    return None;
                }
                let fraction = (usd / notional).clamp(0.0, 1.0);
                Some(ApiRequest::ChaseExit(ChaseExitParams {
                    coin: coin.to_string(),
                    // the whole position when the ask is within a hair of it (a rounding of the
                    // mid must not leave a sliver open)
                    fraction: if fraction > 0.995 { 1.0 } else { fraction },
                    max_chase_bps: None,
                }))
            }
        }
    }

    /// What the order would cost, from the book as it is now: the fee of its method (maker: the
    /// maker rate and the builder fee), what a market order of the same size would slip, and the
    /// two against each other. The numbers are the order form's (`book_impact`).
    fn proposal_estimate(
        &self,
        coin: &str,
        is_buy: bool,
        usd: f64,
        method: ProposalMethod,
        limit_px: Option<f64>,
        urgency: Option<hl_engines::urgency::Urgency>,
    ) -> Value {
        let (Some(market), Some(book)) = (self.universe.get(coin), self.books.get(coin)) else {
            return json!({
                "available": false,
                "note": "the desk has no order book for this market yet: it follows it from now, so the estimate is missing",
            });
        };
        let Some(mid) = book.mid() else {
            return json!({ "available": false, "note": "the book of this market has one side only" });
        };
        let impact = book_impact(
            book,
            is_buy,
            px::from_f64(usd / mid),
            market.sz_decimals,
            market.fees.taker,
            market.fees.maker,
            self.free_stamp(coin),
        );
        let Some(impact) = impact else {
            return json!({ "available": false, "note": "the order is below one lot" });
        };
        // a person confirms a proposal and it becomes their own order: a limit, their Smart Maker
        // or their passive close, and none of them carries KERF's fee
        let kerf_bps = impact.builder_fee_bps;
        // a Smart Maker of normal urgency or more takes what is left at market: it is counted as the
        // taker order it may turn into, so the card never promises the maker's fee for it
        let takes = method == ProposalMethod::SmartMaker
            && urgency.and_then(|u| u.plan().take_after_ms).is_some();
        let (fee_bps, slippage_bps) = if takes {
            (impact.taker_fee_bps, impact.impact_bps)
        } else {
            // a maker order rests at its price: it slips nothing, and it may not fill
            (impact.maker_fee_bps + kerf_bps, 0.0)
        };
        let expected_px = match method {
            ProposalMethod::Limit => limit_px.unwrap_or(impact.maker_px),
            _ => impact.maker_px,
        };
        json!({
            "available": true,
            "mid": mid,
            "touch_px": impact.touch_px,
            "expected_px": expected_px,
            "fee_bps": round_to(fee_bps, 3),
            "fee_usd": round_to(usd * fee_bps / 10_000.0, 4),
            "slippage_bps": round_to(slippage_bps, 3),
            "market_slippage_bps": round_to(impact.impact_bps, 3),
            "market_cost_bps": round_to(impact.taker_cost_bps, 3),
            "maker_cost_bps": round_to(impact.maker_cost_bps, 3),
            "savings_vs_market_usd": round_to(impact.est_savings_usd, 4),
            "half_spread_bps": round_to(impact.half_spread_bps, 3),
            "book_complete": impact.book_complete,
            "kerf_fee_bps": round_to(kerf_bps, 3),
            "basis": if takes {
                "an order that turns into a taker order: the taker fee, no KERF fee and the slippage of the whole size at market now; it costs less if it fills as a maker first"
            } else {
                "a passive order: the maker fee and no KERF fee, no slippage, no promise of a fill; market_* is what an order at market of this size would cost now"
            },
        })
    }

    /// A person's (or, in PAPER with the setting on, the core's) yes.
    pub(super) fn proposals_confirm(
        &mut self,
        id: &str,
        double: bool,
        by: DecidedBy,
        now: u64,
    ) -> Result<Value, String> {
        if self.proposals.look_pending.iter().any(|p| p.id == id) {
            return Err(refuse(
                NOT_AN_ORDER,
                format!(
                    "{id} is a theme or a layout: a person applies it, there is nothing to confirm"
                ),
            ));
        }
        let Some(at) = self.proposals.pending.iter().position(|p| p.id == id) else {
            return Err(match self.proposals.finished.iter().find(|p| p.id == id) {
                Some(done) => refuse(
                    if done.status == ProposalStatus::Expired {
                        EXPIRED
                    } else {
                        NOT_PENDING
                    },
                    format!(
                        "proposal {id} is {} already{}: nothing was sent now",
                        done.status.word(),
                        done.status_reason
                            .as_deref()
                            .map(|r| format!(" ({r})"))
                            .unwrap_or_default()
                    ),
                ),
                None => refuse(
                    NO_SUCH_PROPOSAL,
                    format!("no proposal {id} (the desk keeps the last {FINISHED_KEPT})"),
                ),
            });
        };
        if now >= self.proposals.pending[at].expires_ms {
            let late = self.proposals.pending.remove(at);
            self.proposals.save_pending();
            let ttl = late.ttl_s;
            self.proposals_finish(
                late,
                ProposalStatus::Expired,
                Some(format!("not decided within {ttl} s")),
                None,
                "core",
                now,
            );
            return Err(refuse(
                EXPIRED,
                format!("proposal {id} ran out of time ({ttl} s): nothing was sent"),
            ));
        }
        // a FLATTEN ALL run is closing positions: nothing new is opened until it is over (the
        // proposal stays waiting, and expires if the run takes longer than its time)
        if self.flatten.is_some() {
            return Err(self.flattening_refusal());
        }
        // LIVE never confirms by itself: only a person at the desk. This is the one place the
        // core decides, and it reads the desk's mode now.
        if by == DecidedBy::AutoPaper && self.exec_mode != ExecMode::Paper {
            return Err(refuse(
                AUTO_REFUSED,
                "only a person confirms in LIVE: the auto-confirm is for PAPER",
            ));
        }
        let (needs_double, size_usd) = {
            let p = &self.proposals.pending[at];
            (p.needs_double_confirm, p.size_usd)
        };
        if by == DecidedBy::Desk && needs_double && !double {
            return Err(refuse(
                DOUBLE_CONFIRM,
                format!(
                    "{} is above the {} double-confirm size: confirm it twice (send {{\"double\": true}})",
                    usd_words(size_usd),
                    usd_words(self.proposals.settings.double_confirm_at())
                ),
            ));
        }
        if self.ext_flags.is_paused() {
            // it cannot be waiting under PAUSE BOTS; one that was, goes with the pause
            self.proposals_clear("PAUSE BOTS", now);
            return Err(refuse(
                BOTS_PAUSED,
                "PAUSE BOTS is on: the queue was cleared and nothing was sent",
            ));
        }
        // the limits of now, not those of when it was proposed: over one of them the card stays, for the person to
        // reject it or to raise the limit
        self.proposal_fits_now(at, now)?;
        // from here it is decided: at most once, whatever the desk makes of it. It leaves the
        // pending file before the order is sent, so a desk killed meanwhile never reads it back as
        // "cancelled" when it may have been sent
        let proposal = self.proposals.pending.remove(at);
        self.proposals.save_pending();
        let mid = self.mid_of(&proposal.coin);
        let request = self.proposal_request_of(
            &proposal.coin,
            proposal.is_buy(),
            proposal.size_usd,
            proposal.method,
            proposal.limit_px,
            proposal.stop_px,
            proposal.urgency,
            mid,
        );
        // the card said which way a close goes: a position that has turned since is another close
        let held = self.held_now(&proposal.coin);
        let turned = proposal.method == ProposalMethod::ChaseExit
            && !held.is_zero()
            && proposal.is_buy() != (held < Decimal::ZERO);
        let started = match request {
            _ if turned => Err(format!(
                "the card was a {} that closes a {} and the position on {} is {} now: nothing was sent, a new proposal says the right side",
                if proposal.is_buy() { "BUY" } else { "SELL" },
                if proposal.is_buy() { "short" } else { "long" },
                proposal.name,
                px::wire(held),
            )),
            None => Err(format!(
                "there is no position on {} to close any more",
                proposal.name
            )),
            Some(request) => match self.request_refusal(&request) {
                Some(why) => Err(why),
                None => {
                    let order = self.on_api(request);
                    order.map_err(|why| self.shown(why))
                }
            },
        };
        match started {
            Err(why) => {
                self.proposals_finish(
                    proposal,
                    ProposalStatus::Failed,
                    Some(why.clone()),
                    Some(by),
                    by.word(),
                    now,
                );
                Err(refuse(REFUSED, why))
            }
            Ok(answer) => {
                let (task_id, cloid) = match proposal.method {
                    ProposalMethod::Limit => (
                        None,
                        Some(make_cloid(0, ONE_CLICK_LEG, self.next_manual_req).to_hex()),
                    ),
                    _ => (
                        answer["id"].as_u64().and_then(|n| u32::try_from(n).ok()),
                        None,
                    ),
                };
                let execution = Execution {
                    task_id,
                    task_label: task_id.map(|n| Owner::Chase(n).label()),
                    fill_owner: task_id.map(|n| format!("engine#{n}")),
                    cloid: cloid.clone(),
                    started_ms: now,
                };
                if let Some(n) = task_id {
                    self.proposals.by_task.insert(n, proposal.id.clone());
                }
                if let Some(c) = cloid {
                    self.proposals.by_cloid.insert(c, proposal.id.clone());
                }
                let mut done = proposal;
                done.execution = Some(execution);
                let view = self.proposals_finish(
                    done,
                    ProposalStatus::Executed,
                    None,
                    Some(by),
                    by.word(),
                    now,
                );
                Ok(view)
            }
        }
    }

    fn proposals_reject(&mut self, id: &str, now: u64) -> Result<Value, String> {
        let Some(at) = self.proposals.pending.iter().position(|p| p.id == id) else {
            if let Some(done) = self.looks_reject(id, now) {
                return done;
            }
            if let Some(done) = self.proposals.look_finished.iter().find(|p| p.id == id) {
                return Err(refuse(
                    NOT_PENDING,
                    format!("proposal {id} is {} already", done.status.word()),
                ));
            }
            return Err(match self.proposals.finished.iter().find(|p| p.id == id) {
                Some(done) => refuse(
                    NOT_PENDING,
                    format!("proposal {id} is {} already", done.status.word()),
                ),
                None => refuse(NO_SUCH_PROPOSAL, format!("no proposal {id}")),
            });
        };
        let proposal = self.proposals.pending.remove(at);
        self.proposals.save_pending();
        Ok(self.proposals_finish(
            proposal,
            ProposalStatus::Rejected,
            Some("rejected at the desk".into()),
            Some(DecidedBy::Desk),
            "desk",
            now,
        ))
    }

    /// A proposal leaves the queue for good: its end is stamped, kept, written and said.
    fn proposals_finish(
        &mut self,
        mut p: Proposal,
        status: ProposalStatus,
        reason: Option<String>,
        by: Option<DecidedBy>,
        who: &'static str,
        now: u64,
    ) -> Value {
        p.status = status;
        p.status_reason = reason.clone();
        p.decided_ms = Some(now);
        p.decided_by = by;
        p.mid_at_decision = self.mid_of(&p.coin);
        p.time_to_decision_ms = Some(now.saturating_sub(p.created_ms));
        // what was not executed is looked at again 30 s and 5 min on (Agent Scorecard)
        if matches!(
            status,
            ProposalStatus::Rejected | ProposalStatus::Expired | ProposalStatus::Cancelled
        ) {
            p.shadow = Some(Shadow::at(p.mid_at_decision));
        }
        let event = match status {
            ProposalStatus::Executed => "executed",
            ProposalStatus::Rejected => "rejected",
            ProposalStatus::Expired => "expired",
            ProposalStatus::Cancelled => "cancelled",
            ProposalStatus::Failed => "failed",
            ProposalStatus::Pending => "created",
        };
        // one line of the desk's log for every end of a proposal: which one, how it ended, who
        // decided (a person through the page's own routes, the PAPER auto-confirm, or nobody: its
        // time ran out or the core took it back), in which mode and after how long
        tracing::info!(
            "proposal {} {event}: decided by {}, {} mode, {} s after it was made{}",
            p.id,
            match by {
                Some(DecidedBy::Desk) => "a person (a confirm or reject route of the desk's page)",
                Some(DecidedBy::AutoPaper) => "the PAPER auto-confirm",
                None => "nobody (the core)",
            },
            if self.exec_mode == ExecMode::Paper {
                "PAPER"
            } else {
                "LIVE"
            },
            now.saturating_sub(p.created_ms) / 1_000,
            reason
                .as_deref()
                .map(|why| format!(": {why}"))
                .unwrap_or_default()
        );
        if let (Some(by), ProposalStatus::Executed | ProposalStatus::Failed) = (by, status) {
            // the yes itself (the proposal was still waiting, and nothing had been started), then
            // what the desk made of it in a row of its own
            let mut asked = p.clone();
            asked.status = ProposalStatus::Pending;
            asked.execution = None;
            self.proposal_record("confirmed", by.word(), &asked, None);
        }
        self.proposal_record(
            event,
            who,
            &p,
            (status == ProposalStatus::Failed
                || status == ProposalStatus::Cancelled
                || status == ProposalStatus::Expired)
                .then(|| reason.clone().unwrap_or_default()),
        );
        let view = self.proposal_json(&p, now);
        self.proposals.finished.push_front(p);
        while self.proposals.finished.len() > FINISHED_KEPT {
            if let Some(old) = self.proposals.finished.pop_back() {
                self.proposals.by_task.retain(|_, id| *id != old.id);
                self.proposals.by_cloid.retain(|_, id| *id != old.id);
                self.proposals.by_tid.retain(|_, id| *id != old.id);
            }
        }
        self.proposals.seq += 1;
        self.proposals.unsaved_since.get_or_insert(now_ms());
        self.state_dirty = true;
        view
    }

    /// Every proposal waiting is cancelled: PAUSE BOTS, CANCEL ALL, FLATTEN ALL, a desk stopping.
    pub(super) fn proposals_clear(&mut self, action: &str, now: u64) {
        if self.proposals.pending.is_empty() && self.proposals.look_pending.is_empty() {
            return;
        }
        let waiting = std::mem::take(&mut self.proposals.pending);
        let looks_waiting = std::mem::take(&mut self.proposals.look_pending);
        self.proposals.save_pending();
        self.proposals.look_pending = looks_waiting;
        self.looks_clear(action, now);
        for p in waiting {
            self.proposals_finish(
                p,
                ProposalStatus::Cancelled,
                Some(format!("cancelled by {action}")),
                None,
                "core",
                now,
            );
        }
    }

    /// Why nothing is confirmed now: a FLATTEN ALL run is closing positions.
    fn flattening_refusal(&self) -> String {
        let run = self.flatten.as_ref().map_or("FLATTEN ALL", |f| f.reason);
        refuse(
            FLATTENING,
            format!("the desk is flattening ({run} is still closing positions): nothing is confirmed until it is over, a few seconds"),
        )
    }

    /// A desk that died left proposals waiting in its pending file: each is finished as
    /// cancelled, with its audit row, never back into the queue and never sent; their files go
    /// once the log that holds them is written.
    pub(super) fn proposals_recover(&mut self, now: u64) {
        let orphans = std::mem::take(&mut self.proposals.orphans);
        self.looks_recover(now);
        let files = std::mem::take(&mut self.proposals.orphan_files);
        for p in orphans {
            self.proposals_finish(
                p,
                ProposalStatus::Cancelled,
                Some(ORPHAN_REASON.into()),
                None,
                "core",
                now,
            );
        }
        if !files.is_empty() {
            self.proposals.save_log();
            for file in files {
                let _ = std::fs::remove_file(file);
            }
        }
    }

    /// The proposals whose time ran out leave the queue.
    pub(super) fn proposals_expire(&mut self, now: u64) {
        self.looks_expire(now);
        if !self.proposals.pending.iter().any(|p| p.expires_ms <= now) {
            return;
        }
        let (late, kept): (Vec<Proposal>, Vec<Proposal>) = self
            .proposals
            .pending
            .drain(..)
            .partition(|p| p.expires_ms <= now);
        self.proposals.pending = kept;
        self.proposals.save_pending();
        for p in late {
            let ttl = p.ttl_s;
            self.proposals_finish(
                p,
                ProposalStatus::Expired,
                Some(format!("not decided within {ttl} s")),
                None,
                "core",
                now,
            );
        }
    }

    /// Every tick: PAUSE BOTS empties the queue, a proposal past its time leaves it, and the file
    /// catches up with the fills that came in.
    pub(super) fn proposals_tick(&mut self, now: u64) {
        let now = self.proposals_now(now);
        if !self.proposals.pending.is_empty() || !self.proposals.look_pending.is_empty() {
            if self.ext_flags.is_paused() {
                self.proposals_clear("PAUSE BOTS", now);
            }
            self.proposals_expire(now);
        }
        self.proposals_shadow_tick(now);
        if self
            .proposals
            .unsaved_since
            .is_some_and(|since| now >= since + SAVE_EVERY_MS)
        {
            self.proposals.save_log();
        }
    }

    /// The core is stopping: what waits is cancelled, and the log is written.
    pub(super) fn proposals_stop(&mut self, now: u64) {
        self.proposals_clear("the desk stopping", now);
        self.proposals.save_log();
    }

    /// A fill of the account: counted on the proposal whose order or task it belongs to (the
    /// entry's, and its exchange stop's). `realized` is what the fill realized, as the journal is
    /// given it (the exchange's closed P&L; PAPER: the session's own), none when it was not said.
    pub(super) fn proposal_on_fill(&mut self, fill: &Fill, owner: &str, realized: Option<f64>) {
        if self.proposals.by_task.is_empty() && self.proposals.by_cloid.is_empty() {
            return;
        }
        let by_cloid = fill
            .cloid
            .as_ref()
            .and_then(|c| self.proposals.by_cloid.get(&c.to_hex()))
            .cloned();
        let id = by_cloid.or_else(|| {
            let task = owner
                .strip_prefix("engine#")
                .or_else(|| owner.strip_prefix("stop#"))?
                .parse::<u32>()
                .ok()?;
            self.proposals.by_task.get(&task).cloned()
        });
        let Some(id) = id else {
            return;
        };
        let Some(p) = self.proposals.finished.iter_mut().find(|p| p.id == id) else {
            return;
        };
        let (px, sz) = (to_f64(fill.px), to_f64(fill.sz));
        let at = if fill.time_ms > 0 {
            fill.time_ms
        } else {
            now_ms()
        };
        // the proposal's own side is the entry (a CHASE EXIT's closing fills); the other side is
        // what its exchange stop did
        let own_side = fill.is_buy == p.is_buy();
        let (mid, limit) = (p.mid_at_proposal, p.limit_px);
        let closing = !own_side || p.method == ProposalMethod::ChaseExit;
        let totals = &mut p.fills;
        totals.count += 1;
        totals.maker_count += u32::from(!fill.crossed);
        totals.sz += sz;
        totals.usd += px * sz;
        totals.avg_px = (totals.sz > 0.0).then(|| totals.usd / totals.sz);
        totals.fee_usd += fill.fee.unwrap_or(0.0);
        totals.builder_fee_usd += fill.builder_fee.unwrap_or(0.0);
        totals.first_ms = Some(totals.first_ms.map_or(at, |t| t.min(at)));
        totals.last_ms = Some(totals.last_ms.map_or(at, |t| t.max(at)));
        if own_side {
            totals.in_sz += sz;
            totals.in_usd += px * sz;
            // a cost against a reference price: a buy above it, a sell below it, is positive
            let cost = |reference: f64| {
                (if fill.is_buy {
                    px - reference
                } else {
                    reference - px
                }) * sz
            };
            if let Some(mid) = mid.filter(|m| m.is_finite() && *m > 0.0) {
                totals.slip_mid_usd += cost(mid);
                totals.slip_mid_notional += px * sz;
            }
            if let Some(limit) = limit.filter(|l| l.is_finite() && *l > 0.0) {
                totals.slip_limit_usd += cost(limit);
                totals.slip_limit_notional += px * sz;
            }
        } else {
            totals.out_sz += sz;
            totals.out_usd += px * sz;
        }
        match realized.filter(|r| r.is_finite()) {
            Some(r) => totals.realized_usd += r,
            None if closing => totals.realized_missing += 1,
            None => {}
        }
        if totals.list.len() < FILLS_LISTED {
            totals.list.push(FillNote {
                tid: fill.tid,
                t_ms: at,
                owner: owner.to_string(),
                side: if fill.is_buy { "buy" } else { "sell" }.into(),
                px,
                sz,
                usd: px * sz,
                fee_usd: fill.fee.unwrap_or(0.0),
                maker: !fill.crossed,
                realized_usd: realized.filter(|r| r.is_finite()),
                ..FillNote::default()
            });
        }
        // the markouts of this fill arrive 5 and 30 s on: remember whose it is
        if totals.count <= MARKOUT_FILLS_KEPT {
            self.proposals.by_tid.insert(fill.tid, id);
        }
        self.proposals.unsaved_since.get_or_insert(now_ms());
        self.proposals.seq += 1;
        self.state_dirty = true;
    }

    /// A markout of a fill (+5 s or +30 s) joins the proposal the fill was counted on.
    pub(super) fn proposal_on_markout(&mut self, result: &MarkoutResult) {
        let Some(id) = self.proposals.by_tid.get(&result.id).cloned() else {
            return;
        };
        let Some(p) = self.proposals.finished.iter_mut().find(|p| p.id == id) else {
            return;
        };
        // the Agent Scorecard judges a proposal by +5 s and +30 s; the +1 s markout is the journal's
        if result.horizon_s == 1 {
            return;
        }
        let five = result.horizon_s == 5;
        let sum = if five {
            &mut p.fills.m5
        } else {
            &mut p.fills.m30
        };
        sum.n += 1;
        sum.usd += result.usd;
        sum.notional += result.notional;
        if let Some(note) = p.fills.list.iter_mut().find(|n| n.tid == result.id) {
            if five {
                note.m5_bps = Some(result.bps);
                note.m5_usd = Some(result.usd);
            } else {
                note.m30_bps = Some(result.bps);
                note.m30_usd = Some(result.usd);
            }
        }
        self.proposals.unsaved_since.get_or_insert(now_ms());
        self.state_dirty = true;
    }

    /// A proposal an agent made and a limit of the desk refused is counted for the Agent
    /// Scorecard (the other refusals - an unknown market, a bad price - are the agent's own slips).
    fn proposals_note_refusal(&mut self, origin: &Origin, why: &str, now: u64) {
        let Some(code) = [
            LIMIT_PER_PROPOSAL,
            LIMIT_PER_HOUR,
            LIMIT_PENDING,
            LIMIT_ONE_PER_MARKET,
        ]
        .into_iter()
        .find(|code| why.starts_with(&format!("{code}: "))) else {
            return;
        };
        let refusal = Refusal {
            id: format!("rf-{}", hl_core::random_hex(4)),
            t_ms: now,
            source: origin.source,
            client: client_name(origin),
            code: code.to_string(),
            mode: self.mode_word().into(),
            network: self.network.to_string(),
        };
        self.proposals.refusals.push_front(refusal);
        self.proposals.refusals.truncate(REFUSALS_KEPT);
        self.proposals.unsaved_since.get_or_insert(now_ms());
    }

    /// The mid a shadow is measured at: the market's own book while its data can be trusted,
    /// otherwise the exchange-wide mids stream while it is current (never the mid of a frozen
    /// book), otherwise none.
    fn shadow_price(&self, coin: &str) -> Option<f64> {
        let real_now = now_ms();
        if self.staleness(coin, real_now).is_none() {
            if let Some(mid) = self.books.get(coin).and_then(|b| b.mid()) {
                return Some(mid);
            }
        }
        self.stream_mids
            .get(coin)
            .filter(|(_, at)| real_now.saturating_sub(*at) <= STALE_BOOK_MS)
            .map(|(mid, _)| *mid)
    }

    /// The horizons that fell due: the mid is read for the market (at most once a tick for each
    /// proposal with an open horizon), or the horizon is given up when it is late or has no price.
    /// Work is bounded by the proposals held (300) and happens only while a horizon is open.
    pub(super) fn proposals_shadow_tick(&mut self, now: u64) {
        let due: Vec<(String, String, bool, bool)> = self
            .proposals
            .finished
            .iter()
            .filter_map(|p| {
                let shadow = p.shadow.as_ref().filter(|s| s.open())?;
                let decided = p.decided_ms?;
                let d30 = !shadow.done_30s && now >= decided + SHADOW_30S_MS;
                let d5m = !shadow.done_5m && now >= decided + SHADOW_5M_MS;
                (d30 || d5m).then(|| (p.id.clone(), p.coin.clone(), d30, d5m))
            })
            .collect();
        if due.is_empty() {
            return;
        }
        let prices: HashMap<String, Option<f64>> = due
            .iter()
            .map(|(_, coin, _, _)| (coin.clone(), self.shadow_price(coin)))
            .collect();
        for (id, coin, d30, d5m) in due {
            let price = prices.get(&coin).copied().flatten();
            let Some(p) = self.proposals.finished.iter_mut().find(|p| p.id == id) else {
                continue;
            };
            let decided = p.decided_ms.unwrap_or(now);
            let Some(shadow) = p.shadow.as_mut() else {
                continue;
            };
            for (due_now, horizon, done, slot) in [
                (d30, SHADOW_30S_MS, &mut shadow.done_30s, &mut shadow.px_30s),
                (d5m, SHADOW_5M_MS, &mut shadow.done_5m, &mut shadow.px_5m),
            ] {
                if !due_now {
                    continue;
                }
                if now > decided + horizon + SHADOW_LATE_MS {
                    // too late to be the price at the horizon: unknown for good
                    *done = true;
                } else if let Some(price) = price {
                    *slot = Some(price);
                    *done = true;
                }
            }
            self.proposals.unsaved_since.get_or_insert(now_ms());
            self.proposals.seq += 1;
            self.state_dirty = true;
        }
    }

    /// One proposal as a page reads it: the record, and what is true of it now.
    fn proposal_json(&self, p: &Proposal, now: u64) -> Value {
        let mut v = serde_json::to_value(p).unwrap_or(Value::Null);
        v["label"] = json!(format!("{}:{}", p.source.word(), p.client));
        v["expires_in_ms"] =
            json!((p.status == ProposalStatus::Pending).then(|| p.expires_ms.saturating_sub(now)));
        let mut warnings: Vec<String> = Vec::new();
        if p.status == ProposalStatus::Pending {
            if p.method == ProposalMethod::Limit && !self.one_click {
                warnings.push("1-click trading is locked: unlock it in the order book header, or the desk refuses this limit order at the confirm".into());
            }
            if let Some(why) = self.staleness(&p.coin, now_ms()) {
                warnings.push(format!("market data is stale ({why}): the desk refuses a new order until it is live again"));
            }
            if self.reduce_only.contains(&p.coin) {
                warnings.push("HIP-3 Guard has this market in reduce-only mode".into());
            }
        }
        v["warnings"] = json!(warnings);
        if p.status == ProposalStatus::Pending {
            v["way"] = self.proposal_way(p, now_ms());
        }
        v
    }

    /// The order a pending proposal asks for, as the ticket would estimate it now: how it would
    /// be sent, what it would cost (the middle outcome, in dollars and in bps), how long it
    /// would take and the chance of a complete fill as a maker - with what a taker order of the
    /// size would cost beside it. The same numbers as the ticket's line (`core_estimate`), made
    /// again at every push, so the person decides on the market as it is and not as it was when
    /// the agent asked. `null` for a plain limit (it rests where the agent said, which the queue
    /// model does not price) and while the desk has no book of the market.
    fn proposal_way(&self, p: &Proposal, now: u64) -> Value {
        if p.method == ProposalMethod::Limit {
            return Value::Null;
        }
        let Some(mid) = self.books.get(&p.coin).and_then(|book| book.mid()) else {
            return Value::Null;
        };
        let urgency = p.urgency.unwrap_or_default();
        let ways = self.ways_for(
            &p.coin,
            p.side == "buy",
            px::from_f64(p.size_usd / mid),
            urgency,
            false,
            estimate_desk::TWAP_DEFAULT_S,
            now,
        );
        match ways {
            Some((ways, _)) => json!({
                "way": ways.smart_maker.way,
                "urgency": urgency,
                "usd": ways.smart_maker.usd,
                "bps": ways.smart_maker.bps,
                "median_s": ways.smart_maker.median_s,
                "chance": ways.smart_maker.chance,
                "within_s": ways.smart_maker.within_s,
                "taker_usd": ways.taker.usd,
            }),
            None => Value::Null,
        }
    }

    /// The queue as the state push carries it.
    pub(super) fn proposals_view(&self, now: u64) -> Value {
        let mut view = self.proposals_view_of(self.proposals_now(now), STATE_FINISHED);
        // the fill-by-fill lists are for `GET /api/proposals`: the push, four times a second,
        // carries the totals only
        if let Some(rows) = view["finished"].as_array_mut() {
            for row in rows {
                row["fills"]["list"] = json!([]);
            }
        }
        view
    }

    fn proposals_view_of(&self, now: u64, finished: usize) -> Value {
        let settings = &self.proposals.settings;
        json!({
            "pending": self.proposals.pending.iter().map(|p| self.proposal_json(p, now)).collect::<Vec<_>>(),
            "finished": self.proposals.finished.iter().take(finished).map(|p| self.proposal_json(p, now)).collect::<Vec<_>>(),
            "finished_total": self.proposals.finished.len(),
            "looks": self.looks_view(now, finished),
            "seq": self.proposals.seq,
            "mode": self.mode_word(),
            "auto_confirm_active": settings.auto_confirm_paper && self.exec_mode == ExecMode::Paper,
            "bots_paused": self.ext_flags.is_paused(),
            "settings": {
                "max_usd_per_proposal": settings.max_usd_per_proposal,
                "max_usd_per_hour": settings.max_usd_per_hour,
                "max_pending": settings.max_pending,
                "double_confirm_usd": settings.double_confirm_at(),
                "double_confirm_is_default": settings.double_confirm_usd.is_none(),
                "auto_confirm_paper": settings.auto_confirm_paper,
                "ttl_default_s": settings.ttl_default_s,
            },
            "used": {
                "hour_usd": round_to(self.proposals.hour_usd(now), 2),
                "pending": self.proposals.pending.len(),
                "look_pending": self.proposals.look_pending.len(),
            },
            "ttl": { "default_s": settings.ttl_default_s, "min_s": MIN_TTL_S, "max_s": MAX_TTL_S },
            "note": self.proposals.note,
        })
    }

    /// A line of the proposal's story in the MCP audit file and in the desk's execution log.
    /// The file is the config folder's (a desk without one writes none).
    fn proposal_record(
        &mut self,
        event: &'static str,
        who: &str,
        p: &Proposal,
        error: Option<String>,
    ) {
        let args = json!({
            "id": p.id,
            "coin": p.coin,
            "side": p.side,
            "size_usd": p.size_usd,
            "method": p.method.word(),
            "status": p.status.word(),
            "task_id": p.execution.as_ref().and_then(|e| e.task_id),
            "cloid": p.execution.as_ref().and_then(|e| e.cloid.clone()),
        })
        .to_string();
        let ok = error.is_none() || event == "expired" || event == "cancelled";
        if self.cfg.path.is_absolute() {
            // an MCP agent is named as it named itself; another source says what it is, so a
            // strategy named like an MCP client is not taken for that client
            let (client, tool) = match p.source {
                ProposalSource::Mcp => (p.client.clone(), "propose_order"),
                other => (format!("{}:{}", other.word(), p.client), "script_proposal"),
            };
            crate::mcp::write_audit_row(
                &self.cfg.dir(),
                &AuditRow {
                    t_ms: now_ms(),
                    client,
                    transport: who.to_string(),
                    method: format!("proposal/{event}"),
                    tool: Some(tool.into()),
                    args,
                    ok,
                    error: error.clone(),
                    ms: 0.0,
                    bytes: 0,
                },
            );
        }
        let side = p.side.to_uppercase();
        let what = format!(
            "{} {side} {} {} ({}, {})",
            p.id,
            usd_words(p.size_usd),
            p.name,
            p.method.word(),
            p.label_for_log()
        );
        let (detail, result) = match event {
            "created" => (
                format!("proposal {what}: waiting for a person"),
                "pending".to_string(),
            ),
            "confirmed" => (
                format!("proposal {what}: confirmed by {who}"),
                "confirmed".to_string(),
            ),
            "executed" => (
                format!("proposal {what}: started"),
                match &p.execution {
                    Some(e) => e
                        .task_label
                        .clone()
                        .or_else(|| e.cloid.clone())
                        .map(|t| format!("started {t}"))
                        .unwrap_or_else(|| "started".into()),
                    None => "started".into(),
                },
            ),
            "failed" => (
                format!("proposal {what}: refused by the desk"),
                error.clone().unwrap_or_default(),
            ),
            "rejected" => (
                format!("proposal {what}: rejected at the desk"),
                "rejected".into(),
            ),
            "expired" => (
                format!("proposal {what}: ran out of time"),
                "expired".into(),
            ),
            _ => (
                format!("proposal {what}: cancelled"),
                p.status_reason
                    .clone()
                    .unwrap_or_else(|| "cancelled".into()),
            ),
        };
        self.log_exec(
            "proposal",
            "proposal",
            &p.coin,
            detail,
            result,
            event != "failed",
            Timing::default(),
        );
    }

    /// A line that is not about one proposal (the limits changed).
    fn proposal_log_line(&mut self, event: &str, detail: &str, args: String, ok: bool) {
        if self.cfg.path.is_absolute() {
            crate::mcp::write_audit_row(
                &self.cfg.dir(),
                &AuditRow {
                    t_ms: now_ms(),
                    client: "desk".into(),
                    transport: "desk".into(),
                    method: format!("proposal/{event}"),
                    tool: None,
                    args,
                    ok,
                    error: None,
                    ms: 0.0,
                    bytes: 0,
                },
            );
        }
        self.log_exec(
            "proposal",
            "proposal",
            "",
            detail.to_string(),
            "ok".into(),
            ok,
            Timing::default(),
        );
    }
}

impl Proposal {
    fn label_for_log(&self) -> String {
        format!("by {}:{}", self.source.word(), self.client)
    }
}

/// What an agent may read of a proposal of its own: where it stands, not how to move it.
fn agent_view(p: &Proposal, now: u64) -> Value {
    json!({
        "id": p.id,
        "kind": "order",
        "status": p.status.word(),
        "status_reason": p.status_reason,
        "coin": p.coin,
        "side": p.side,
        "size_usd": p.size_usd,
        "method": p.method.word(),
        "limit_price": p.limit_px,
        "stop_price": p.stop_px,
        "urgency": p.urgency.map(hl_engines::urgency::Urgency::name),
        "created_ms": p.created_ms,
        "expires_ms": p.expires_ms,
        "expires_in_s": (p.status == ProposalStatus::Pending)
            .then(|| p.expires_ms.saturating_sub(now).div_ceil(1_000)),
        "decided_ms": p.decided_ms,
        "decided_by": p.decided_by.map(DecidedBy::word),
        "task_id": p.execution.as_ref().and_then(|e| e.task_id),
        "fills": { "count": p.fills.count, "usd": round_to(p.fills.usd, 2) },
    })
}

fn round_to(value: f64, digits: i32) -> f64 {
    let scale = 10f64.powi(digits);
    (value * scale).round() / scale
}

#[path = "agent_scorecard.rs"]
mod scorecard;

#[path = "core_proposals_look.rs"]
mod look;
use look::{look_agent_view, LOOK_FINISHED_KEPT};
pub use look::{LookKind, LookParams, LookProposal, LookStatus};

#[path = "core_proposals_script.rs"]
mod scripted;
pub use scripted::{ScriptAsk, ScriptProposalOp, ScriptSize};

#[cfg(test)]
#[path = "core_proposals_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "mock_proposals_tests.rs"]
mod mock_tests;

#[cfg(test)]
#[path = "mock_script_proposals_tests.rs"]
mod mock_script_tests;
