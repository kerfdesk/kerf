// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a bot of the desk asks through the Hyperliquid-shaped door (`hl_compat.rs`): the `order`,
//! `cancel` and `cancelByCloid` actions of the official SDK, answered in the exchange's own words.
//!
//! * Every order of a bot goes out under a KERF cloid of its own (`0xED6E` · `BOT_LEG` · session ·
//!   engine 0 · bot id and a number), whatever cloid the bot gave: a lost answer is then settled
//!   by the same re-sync as any other order of the desk (`api-spec` 3.9), and the desk counts
//!   such an order as the person's own (engine 0), so no re-sync cancels it as an orphan; the journal,
//!   the order strip and the rows of open orders write it as the bot's (`bot#<id>`).
//!   The bot's cloid is kept beside it and shown back.
//! * The answer waits for the exchange's (PAPER: the simulator's). When it is lost, or does not come
//!   in 30 s, the status is `unknown: ... check orderStatus by cloid`; the desk never says "not
//!   placed" for an order it cannot tell about and never sends it again by itself. The exchange is
//!   asked what became of it (`core_bot_doubt.rs`).
//! * A bot touches its own orders only: a cancel of an order of the person or of another bot is
//!   refused.
//! * The rules of the grant (markets, the most one order may be worth) and the desk's own gates
//!   (PAUSE BOTS, fresh prices, HIP-3 Guard reduce-only, Tilt Guard) come
//!   before anything is sent.

use super::*;
use crate::bot_memory::Kind;
use crate::bots::{BotGrant, BotMode};
use rust_decimal::prelude::ToPrimitive;
use std::str::FromStr;

/// The leg byte of a bot's cloid.
pub(crate) const BOT_LEG: u8 = 10;

/// How long a list of markets serves a bot the budget holds back (the prices with it are the desk's).
const CTXS_KEPT_MS: u64 = 10 * 60_000;

/// The share of the address's 1200 a minute that the reads of bots may spend (percent).
pub(super) const BOT_READ_SHARE_PCT: u32 = 60;
/// Starts the error text of a read the budget held back: `retry_ms|used|cap|bot_share`.
pub(crate) const BUDGET_MARK: &str = "budget:";
/// How long the desk waits for an answer before it says it does not know.
const UNKNOWN_AFTER_MS: u64 = 30_000;
/// How long an order of a bot waits inside the desk for the book of a market the desk did not
/// follow (a bot written for the SDK does not ask again by itself, and many stop at their first
/// refusal). Five seconds, as a basket waits for its books: with two, the first order of a bot on a
/// desk that had just started, or on a loaded machine, was refused for want of a book that came a
/// moment later.
pub(crate) const BOOK_WAIT_MS: u64 = 5_000;
/// A fill told this long after it happened is marked as one.
const LATE_FILL_MS: u64 = 5_000;
/// ...and for a whole one, when the levels it shows end before the order is filled: a jump of the price leaves one or two
/// of them until the next book, twice a second.
const WHOLE_BOOK_WAIT_MS: u64 = 500;
/// The most actions that wait for a book at once; past it an order is answered at once.
const MAX_PARKED: usize = 64;
/// The funding payments kept for `userFunding` and the snapshot of `userFundings`.
pub(super) const MAX_FUNDINGS: usize = 500;
/// The channel of KERF's own words to a bot (`{"type":"kerfEvents"}` on its socket): the receipt
/// of each fill, the report of each exit, a gap in a stream.
pub(crate) const KERF_EVENTS: &str = "kerfEvents";
/// How many of a bot's own events the page's journal keeps.
pub(crate) const EVENTS_KEPT: usize = 200;
/// How many times one cancel is sent before the bot is told it did not go through.
const CANCEL_TRIES: u32 = 4;
/// The waits between the tries of a cancel the exchange refused while the order still rests.
const CANCEL_RETRY_MS: [u64; 3] = [150, 400, 1_000];
/// The rounds of cancels of a `kerfExit`, and how long it may take in all.
const EXIT_ROUNDS: u32 = 5;
const EXIT_LIMIT_MS: u64 = 20_000;
/// The closing orders one `kerfExit` may send for one market.
pub(super) const EXIT_CLOSES: u32 = 3;
/// The leg byte of the reduce-only order that closes what a bot left (`send_ioc_capped_req`).
const CLOSE_LEG: u8 = 9;

/// The client id of the closing order an exit sent with this request.
pub(super) fn close_cloid(req_id: u64) -> Cloid {
    make_cloid(0, CLOSE_LEG, req_id)
}

/// The hash of a row no transaction of the chain stands behind (PAPER; Hyperliquid writes its
/// funding rows with the same).
pub(crate) const NO_HASH: &str =
    "0x0000000000000000000000000000000000000000000000000000000000000000";

/// What Hyperliquid writes on a fill beside its price and size, kept with the journal's row: the
/// `userFills` a bot reads are these, not zeros.
#[derive(Debug, Clone, Default)]
pub(crate) struct HlFill {
    /// the signed position on the market just before the fill
    pub start_position: f64,
    /// `Open Long`, `Close Short`, `Long > Short`, ... (`Buy` / `Sell` on spot)
    pub dir: String,
    /// what the fill realized, fees not in it (as the exchange counts it)
    pub closed_pnl: f64,
    pub hash: String,
    /// the fee in `fee_token`, the builder's part included
    pub fee: String,
    pub fee_token: String,
    pub builder_fee: Option<f64>,
    pub cloid: Option<Cloid>,
}

/// The same facts as the exchange wrote them on the fill being routed (live).
#[derive(Debug, Clone, Default)]
pub(crate) struct HlIncoming {
    pub start_position: Option<f64>,
    pub dir: Option<String>,
    pub hash: Option<String>,
    pub fee_token: Option<String>,
}

/// The `dir` of a fill as Hyperliquid words it, from the position before it.
pub(crate) fn hl_dir(spot: bool, start: f64, is_buy: bool, sz: f64) -> String {
    if spot {
        return if is_buy { "Buy" } else { "Sell" }.into();
    }
    let eps = start.abs().max(sz) * 1e-9;
    let text = if start.abs() <= eps || (start > 0.0) == is_buy {
        if is_buy {
            "Open Long"
        } else {
            "Open Short"
        }
    } else if sz <= start.abs() + eps {
        if start > 0.0 {
            "Close Long"
        } else {
            "Close Short"
        }
    } else if start > 0.0 {
        "Long > Short"
    } else {
        "Short > Long"
    };
    text.into()
}

/// A number as Hyperliquid writes its floats: never without a decimal point (`0.0`, `111.0`).
pub(crate) fn hl_num(x: f64, places: usize) -> String {
    if !x.is_finite() {
        return "0.0".into();
    }
    let text = format!("{x:.places$}");
    let text = text.trim_end_matches('0');
    let text = if text.ends_with('.') {
        format!("{text}0")
    } else {
        text.to_string()
    };
    if text == "-0.0" {
        "0.0".into()
    } else {
        text
    }
}

/// An order action that waits for the book of its market.
pub(super) struct Parked {
    grant: BotGrant,
    action: Value,
    cap_usd: f64,
    reply: Reply,
    pub(super) until_ms: u64,
}

/// The stop and target of an entry that has not filled yet (PAPER's `normalTpsl`): they are
/// placed when the entry fills, never before it.
struct Held {
    bot: u32,
    children: Vec<(ExecCmd, Option<Cloid>)>,
    entry_sz: Decimal,
    filled: Decimal,
    /// when the simulator said the entry rests or filled
    answered_ms: Option<u64>,
}

#[derive(Debug, Clone)]
enum Slot {
    /// `info` is the order as the `orderUpdates` feed shows it
    Order {
        user_cloid: Option<Cloid>,
        info: Value,
        sent: Sent,
    },
    /// `tries`: how many times this cancel has been sent
    Cancel {
        info: Value,
        target: CancelTarget,
        tries: u32,
    },
    /// A cancel or a closing order of a `kerfExit` (`close`: the market and the side it trades)
    Exit {
        exit: u64,
        bot: u32,
        close: Option<(String, bool)>,
    },
    /// The entry of a `normalTpsl` group in PAPER: the `children` slots after it are answered
    /// with it, and its stop and target wait in `BotDesk::held` under `cloid`.
    Entry {
        user_cloid: Option<Cloid>,
        info: Value,
        cloid: Cloid,
        children: usize,
    },
    /// A `normalTpsl` group sent whole (LIVE): one answer for every leg, the entry first.
    Tpsl {
        legs: Vec<(Option<Cloid>, Value, Sent)>,
    },
    /// The cancel of an order nothing is left for to close (`core_bot_leftovers.rs`)
    Leftover { bot: Option<u32> },
}

/// What an order went out as: KERF's client id for it, and whether it only closes.
#[derive(Debug, Clone, Copy)]
pub(super) struct Sent {
    pub(super) cloid: Cloid,
    pub(super) reduce_only: bool,
}

impl Sent {
    fn of(cmd: &ExecCmd) -> Option<Sent> {
        match cmd {
            ExecCmd::Place {
                cloid, reduce_only, ..
            }
            | ExecCmd::PlaceTrigger {
                cloid, reduce_only, ..
            }
            | ExecCmd::ModifyTrigger {
                cloid, reduce_only, ..
            }
            | ExecCmd::Modify {
                cloid, reduce_only, ..
            } => Some(Sent {
                cloid: *cloid,
                reduce_only: *reduce_only,
            }),
            _ => None,
        }
    }
}

/// The order a cancel is after.
#[derive(Debug, Clone)]
struct CancelTarget {
    coin: String,
    asset: u32,
    oid: u64,
}

/// A cancel the exchange refused while its order still rests: sent again at `due_ms`.
struct Recancel {
    due_ms: u64,
    group: u64,
    slot: usize,
    info: Value,
    target: CancelTarget,
    tries: u32,
}

/// A `kerfExit` at work: the bot's orders are canceled until none rests, then (when asked) what
/// the bot's own fills left open is closed reduce-only. Answered when the exchange confirmed it.
pub(super) struct Exit {
    pub(super) bot: u32,
    reply: Option<Reply>,
    /// empty: every market
    pub(super) coins: Vec<String>,
    flatten: bool,
    /// the orders that can only close (a stop, a target) stay
    pub(super) keep_closing: bool,
    started_ms: u64,
    rounds: u32,
    canceled: usize,
    pub(super) closes: HashMap<String, u32>,
    pub(super) closed: Vec<(String, Decimal)>,
    waiting: HashSet<u64>,
    pub(super) next_ms: u64,
    pub(super) notes: Vec<String>,
    /// LIVE: the exchange is being asked what rests and what is held
    pub(super) asking: bool,
    /// LIVE: the exchange said that no order of the bot is left
    pub(super) checked: bool,
    /// the positions the exchange named, by market
    pub(super) held: Option<HashMap<String, Decimal>>,
    /// LIVE: closing orders the exchange refused as ones that would increase the position (market, a buy): what
    /// that means for the bot's count is said by the exchange's own word of the account (`bot_exit_read`)
    pub(super) refused: Vec<(String, bool)>,
}

impl Exit {
    pub(super) fn note(&mut self, text: String) {
        if self.notes.len() < 8 {
            self.notes.push(text);
        }
    }
}

struct Group {
    bot: u32,
    reply: Option<Reply>,
    kind: &'static str,
    started_ms: u64,
    slots: Vec<Option<Value>>,
    left: usize,
    /// the most tries one of its cancels took
    tries: u32,
}

pub(crate) struct BotDesk {
    pub(super) next: u64,
    next_group: u64,
    groups: HashMap<u64, Group>,
    /// req id of an order or cancel in flight -> (group, slot, what it is)
    waits: HashMap<u64, (u64, usize, Slot)>,
    /// the KERF cloid of an order of a bot -> (bot id, the cloid the bot gave)
    pub(crate) cloids: crate::noted::NotedMap<Cloid, (u32, Option<Cloid>)>,
    /// what the account says to a bot's socket: (bot, channel, the message as Hyperliquid
    /// writes it). The sockets take their own bot's, and only the channels they subscribed to.
    pub(crate) feed: tokio::sync::broadcast::Sender<(u32, &'static str, Arc<str>)>,
    /// order actions waiting for a book (`BOOK_WAIT_MS`)
    pub(super) parked: Vec<Parked>,
    /// the entry's KERF cloid -> its stop and target, not placed yet (PAPER)
    held: HashMap<Cloid, Held>,
    held_checked_ms: u64,
    /// the account's last funding payments, oldest first
    pub(super) fundings: VecDeque<hl_core::funding::FundingPayment>,
    /// cancels waiting to be sent again
    recancels: Vec<Recancel>,
    /// req id of an order in flight -> the cancels that came for it before its answer:
    /// (group, slot, asset, market)
    pub(super) after_place: HashMap<u64, Vec<(u64, usize, u32, String)>>,
    /// the desk is closing: nothing that opens is sent any more
    pub(super) quitting: bool,
    /// orders whose answer was lost, by their KERF cloid (LIVE)
    pub(super) doubts: HashMap<Cloid, super::bot_doubt_desk::BotDoubt>,
    /// closing orders of exits whose answer was lost (LIVE): they outlive their exit
    pub(super) closing: HashMap<Cloid, super::bot_doubt_desk::CloseDoubt>,
    next_exit: u64,
    pub(super) exits: HashMap<u64, Exit>,
    /// the cloids of the closing orders of exits (a bot's fills, not its own trading)
    pub(super) exit_cloids: HashSet<Cloid>,
    /// what a bot's own orders left it with, by market (signed), closes of its exits taken off
    pub(super) net: HashMap<(u32, String), Decimal>,
    /// the names of the bots that sent something here: a sandbox has no list of tokens to read them from
    pub(super) names: HashMap<u32, String>,
    /// the bots the desk said were removed (`kerfRemoved`): they are on no market any more
    pub(super) gone: HashSet<u32>,
    /// when this desk heard of a bot's last buy on a market, by this desk's clock (a read of the wallet is believed
    /// by it: `bot_wallet`)
    pub(super) bought_heard: HashMap<(u32, String), u64>,
    /// what is kept over a restart (LIVE), and whether what happened while KERF was closed is read
    pub(super) memory: crate::bot_memory::BotMemory,
    pub(super) recall: super::bot_memory_desk::Recall,
    /// the mid when an order of a bot came to the desk, by its KERF cloid
    pub(super) decided: HashMap<Cloid, f64>,
    /// what the orders carry beside a plain order, how they ended, changes of leverage that wait
    pub(super) asks: super::bot_asks_desk::Asks,
    /// the orders that can still fill, for the limits of the tokens
    pub(super) wall: crate::bot_wall::Ledger,
    /// the orders at rest, as those limits ask about them
    pub(super) rests: std::cell::RefCell<super::bot_rests_desk::Rests>,
    pub(super) watch: super::bot_wall_desk::Watch,
    pub(super) accounts: super::bot_ledger_desk::Accounts,
    /// the scheduled cancels of the bots and what they spend of the account's allowances
    pub(super) safety: super::bot_safety_desk::Safety,
    /// what KERF carries out for the bots
    pub(super) works: super::bot_works_desk::Works,
    /// what each of a bot's orders cost it, the part that did not fill included
    pub(super) costs: super::bot_costs_desk::Costs,
    /// what a bot left resting with nothing left for it to close, and the cancels of it
    pub(super) leftovers: super::bot_leftovers_desk::Leftovers,
    pub(super) oversize: super::bot_oversize_desk::Oversize,
    /// what a closed position left over the limits of its bot
    pub(super) excess: super::bot_excess_desk::Excess,
    /// KERF's own events of each bot, newest last (at most [`EVENTS_KEPT`]): the page's journal
    pub(super) events: HashMap<u32, VecDeque<Value>>,
    /// tests: how many of the next cancels the exchange refuses, and the ones it has
    #[cfg(test)]
    pub(crate) refuse_cancels: u32,
    #[cfg(test)]
    refused: Vec<u64>,
}

impl BotDesk {
    /// What waits for a book is due now (a test does not wait for the clock).
    #[cfg(test)]
    pub(super) fn parked_due_now(&mut self) -> usize {
        self.parked.iter_mut().for_each(|p| p.until_ms = 0);
        self.parked.len()
    }

    /// Order actions of bots sent and not answered, or waiting for a book.
    pub(super) fn in_flight(&self) -> usize {
        self.waits.len() + self.parked.len()
    }

    /// The requests of a bot's orders that have no answer yet.
    pub(super) fn orders_waiting(&self, bot: u32) -> HashSet<u64> {
        self.waits
            .iter()
            .filter(|(_, (_, _, what))| {
                matches!(
                    what,
                    Slot::Order { .. } | Slot::Entry { .. } | Slot::Tpsl { .. }
                )
            })
            .filter(|(_, (group, _, _))| self.groups.get(group).is_some_and(|g| g.bot == bot))
            .map(|(req_id, _)| *req_id)
            // the answer was lost, and the exchange has not said what became of the order
            .chain(
                self.doubts
                    .values()
                    .filter(|d| d.bot == bot)
                    .map(|d| d.req_id),
            )
            .collect()
    }

    /// The bots of the orders sent and not answered that can open.
    pub(super) fn opening_in_flight(&self) -> Vec<u32> {
        let opens = |sent: &Sent| !sent.reduce_only;
        self.waits
            .values()
            .filter(|(_, _, what)| match what {
                Slot::Order { sent, .. } => opens(sent),
                Slot::Tpsl { legs } => legs.iter().any(|(_, _, sent)| opens(sent)),
                Slot::Entry { .. } => true,
                Slot::Cancel { .. } | Slot::Exit { .. } | Slot::Leftover { .. } => false,
            })
            .filter_map(|(group, _, _)| self.groups.get(group).map(|g| g.bot))
            .collect()
    }

    /// Whether an order of the bot that can open on this market was sent and has no answer. One whose market the
    /// limits' ledger does not hold counts for every market.
    pub(super) fn opens_in_flight(&self, bot: u32, coin: &str) -> bool {
        let here = |cloid: &Cloid| self.wall.coin_of(cloid).is_none_or(|c| c == coin);
        let there = |sent: &Sent| !sent.reduce_only && here(&sent.cloid);
        self.waits
            .values()
            .filter(|(group, _, _)| self.groups.get(group).is_some_and(|g| g.bot == bot))
            .any(|(_, _, what)| match what {
                Slot::Order { sent, .. } => there(sent),
                Slot::Tpsl { legs } => legs.iter().any(|(_, _, sent)| there(sent)),
                Slot::Entry { cloid, .. } => here(cloid),
                Slot::Cancel { .. } | Slot::Exit { .. } | Slot::Leftover { .. } => false,
            })
    }

    /// The closing orders of exits sent and not answered: (request, market).
    pub(super) fn closes_in_flight(&self) -> impl Iterator<Item = (u64, &str)> {
        self.waits
            .iter()
            .filter_map(|(req_id, (_, _, what))| match what {
                Slot::Exit {
                    close: Some((coin, _)),
                    ..
                } => Some((*req_id, coin.as_str())),
                _ => None,
            })
    }

    /// What was sent for the bots and has no answer.
    #[cfg(test)]
    pub(super) fn waiting(&self) -> Vec<u64> {
        self.waits.keys().copied().collect()
    }

    /// Whether an order of the bot was sent and has no answer.
    pub(super) fn orders_in_flight(&self, bot: u32) -> bool {
        self.waits.values().any(|(group, _, what)| {
            matches!(
                what,
                Slot::Order { .. } | Slot::Entry { .. } | Slot::Tpsl { .. }
            ) && self.groups.get(group).is_some_and(|g| g.bot == bot)
        })
    }

    /// The actions of a bot that wait for a book, not sent yet.
    pub(super) fn parked_of(&self, bot: u32) -> usize {
        self.parked.iter().filter(|p| p.grant.id == bot).count()
    }

    /// The bot whose order, cancel or exit waits for this request's answer, or whose order the desk takes off.
    pub(super) fn bot_of_req(&self, req_id: u64) -> Option<u32> {
        match self.waits.get(&req_id)? {
            // these answer to no group
            (_, _, Slot::Exit { bot, .. }) => Some(*bot),
            (_, _, Slot::Leftover { bot }) => *bot,
            (group, _, _) => self.groups.get(group).map(|g| g.bot),
        }
    }

    /// An order of a bot (not a cancel, not an exit) waits for this request's answer.
    pub(super) fn is_order_in_flight(&self, req_id: u64) -> bool {
        matches!(self.waits.get(&req_id), Some((_, _, Slot::Order { .. })))
    }
}

impl BotDesk {
    /// A bot's request to the exchange, not a person's click.
    pub(super) fn waits_for(&self, req_id: u64) -> bool {
        self.waits.contains_key(&req_id)
    }
}

impl Default for BotDesk {
    fn default() -> Self {
        BotDesk {
            next: 0,
            next_group: 0,
            groups: HashMap::new(),
            waits: HashMap::new(),
            cloids: Default::default(),
            feed: crate::bots::feed().clone(),
            parked: Vec::new(),
            held: HashMap::new(),
            held_checked_ms: 0,
            fundings: VecDeque::new(),
            recancels: Vec::new(),
            after_place: HashMap::new(),
            quitting: false,
            doubts: HashMap::new(),
            closing: HashMap::new(),
            next_exit: 0,
            exits: HashMap::new(),
            exit_cloids: HashSet::new(),
            net: HashMap::new(),
            names: HashMap::new(),
            gone: HashSet::new(),
            bought_heard: HashMap::new(),
            memory: Default::default(),
            recall: Default::default(),
            decided: HashMap::new(),
            asks: Default::default(),
            wall: Default::default(),
            rests: Default::default(),
            watch: super::bot_wall_desk::Watch::new(),
            accounts: Default::default(),
            safety: Default::default(),
            works: Default::default(),
            costs: Default::default(),
            leftovers: Default::default(),
            oversize: Default::default(),
            excess: Default::default(),
            events: HashMap::new(),
            #[cfg(test)]
            refuse_cancels: 0,
            #[cfg(test)]
            refused: Vec::new(),
        }
    }
}

/// An order of the command as the `orderUpdates` feed shows it.
fn order_info(cmd: &ExecCmd, user_cloid: Option<Cloid>) -> Value {
    let (coin, is_buy, px, sz) = match cmd {
        ExecCmd::Place {
            coin,
            is_buy,
            px,
            sz,
            ..
        }
        | ExecCmd::Modify {
            coin,
            is_buy,
            px,
            sz,
            ..
        } => (coin, is_buy, px, sz),
        ExecCmd::PlaceTrigger {
            coin,
            is_buy,
            limit_px,
            sz,
            ..
        }
        | ExecCmd::ModifyTrigger {
            coin,
            is_buy,
            limit_px,
            sz,
            ..
        } => (coin, is_buy, limit_px, sz),
        _ => return json!({}),
    };
    let mut v = json!({
        "coin": coin,
        "side": if *is_buy { "B" } else { "A" },
        "limitPx": hl_core::px::wire(*px),
        "sz": hl_core::px::wire(*sz),
        "origSz": hl_core::px::wire(*sz),
        "timestamp": now_ms(),
    });
    if let Some(c) = user_cloid {
        v["cloid"] = json!(c.to_hex());
    }
    if let Some(sent) = Sent::of(cmd) {
        v[SENT_AS] = json!(sent.cloid.to_hex());
    }
    v
}

/// The KERF cloid of an order in the desk's own row of it: it finds what the order was sent as, and no bot sees it.
pub(super) const SENT_AS: &str = "kerfSentAs";

/// What kind of order a command places.
pub(super) fn kind_of(cmd: &ExecCmd, limit_trigger: bool) -> Option<Kind> {
    match cmd {
        ExecCmd::Place {
            tif, reduce_only, ..
        }
        | ExecCmd::Modify {
            tif, reduce_only, ..
        } => Some(Kind {
            tif: Some(
                match tif {
                    Tif::Alo => "Alo",
                    Tif::Ioc => "Ioc",
                    Tif::Gtc => "Gtc",
                }
                .into(),
            ),
            reduce: *reduce_only,
            trigger: None,
        }),
        ExecCmd::PlaceTrigger {
            tpsl,
            trigger_px,
            reduce_only,
            ..
        } => Some(Kind {
            tif: None,
            reduce: *reduce_only,
            trigger: Some((
                *tpsl == hl_core::actions::Tpsl::Tp,
                hl_core::px::wire(*trigger_px),
                limit_trigger,
            )),
        }),
        _ => None,
    }
}

/// The type of an order as Hyperliquid words it.
pub(super) fn order_type(trigger: Option<(bool, bool)>) -> &'static str {
    match trigger {
        None => "Limit",
        Some((true, true)) => "Take Profit Limit",
        Some((true, false)) => "Take Profit Market",
        Some((false, true)) => "Stop Limit",
        Some((false, false)) => "Stop Market",
    }
}

/// `triggerCondition` as Hyperliquid words it: a target of a sell and a stop of a buy fire above their price.
pub(super) fn trigger_condition(is_buy: bool, target: bool, px: &str) -> String {
    let way = if is_buy == target { "below" } else { "above" };
    format!("Price {way} {px}")
}

/// One status of an `order` answer, as Hyperliquid writes it.
fn order_status(user_cloid: Option<Cloid>, result: &ExecResult) -> Value {
    match result {
        ExecResult::Resting { oid } => {
            let mut resting = json!({ "oid": oid });
            if let Some(c) = user_cloid {
                resting["cloid"] = json!(c.to_hex());
            }
            json!({ "resting": resting })
        }
        ExecResult::Filled {
            oid,
            total_sz,
            avg_px,
        } => {
            let mut filled = json!({
                "totalSz": hl_core::px::wire(*total_sz),
                "avgPx": hl_core::px::wire(*avg_px),
                "oid": oid,
            });
            if let Some(c) = user_cloid {
                filled["cloid"] = json!(c.to_hex());
            }
            json!({ "filled": filled })
        }
        // refused on the desk (a guard, an account not verified yet): nothing was sent
        ExecResult::Rejected {
            kind: hl_engines::RejectKind::Blocked,
            message,
        } => status_not_sent(message.clone()),
        ExecResult::Rejected { message, .. } => status_error(message.clone()),
        ExecResult::Canceled => status_error("canceled"),
        ExecResult::Batch(_) => status_error("the exchange answered in a way the desk cannot map"),
    }
}

/// A funding payment as the `userFundings` stream writes it.
fn funding_row(p: &hl_core::funding::FundingPayment) -> Value {
    json!({
        "time": p.time,
        "coin": p.coin,
        "usdc": p.usdc.to_string(),
        "szi": p.szi.to_string(),
        "fundingRate": p.funding_rate.to_string(),
        "nSamples": Value::Null,
    })
}

pub(super) fn err(text: impl Into<String>) -> Value {
    json!({ "status": "err", "response": text.into() })
}

pub(super) fn status_error(text: impl Into<String>) -> Value {
    json!({ "error": text.into() })
}

/// The exchange's words for a modify of an order that is gone. The desk answers them itself when it knows the order
/// is gone: the ordinary race of a bot that re-quotes, in the exchange's shape, and no refusal of the desk's.
const MODIFY_GONE: &str = "Cannot modify canceled or filled order";

/// The status of an order the desk itself refused before anything was sent: a limit, a guard, an order it cannot
/// read. Written as an error, with the mark the bots' door reads and takes off ([`crate::core::NOT_SENT`]): without
/// it the door could tell the desk's own no from the exchange's only by how the words begin, and "KERF is closing"
/// or a guard's refusal was written in the bot's journal as "rejected by the exchange".
pub(super) fn status_not_sent(text: impl Into<String>) -> Value {
    json!({ "error": text.into(), crate::core::NOT_SENT: true })
}

/// The largest price, size or amount a request may carry, and the most digits after its point. Both are far past any
/// market's (the exchange takes 8 digits), and a price times a size, and the sum of hundreds of such, stay inside
/// what a decimal number holds: past that its arithmetic ends the process.
const LARGEST: u64 = 10_000_000_000_000;
const MOST_DIGITS: u32 = 12;

/// A number of a request. `name` as the bot's author reads it: "the price (`p`)".
pub(super) fn number(value: Option<&Value>, name: &str) -> Result<Decimal, String> {
    let read = match value {
        Some(Value::String(s)) => Decimal::from_str(s.trim()).ok(),
        // a JSON number may be written 1e-7
        Some(Value::Number(n)) => {
            let text = n.to_string();
            Decimal::from_str(&text)
                .or_else(|_| Decimal::from_scientific(&text))
                .ok()
        }
        _ => None,
    };
    let read = read.ok_or_else(|| format!("{name} is not a number"))?;
    let read = read.normalize();
    if read.abs() > Decimal::from(LARGEST) || read.scale() > MOST_DIGITS {
        return Err(format!(
            "{name} is out of range: {LARGEST} at most, with {MOST_DIGITS} digits after the point at most"
        ));
    }
    Ok(read)
}

/// A price or a size of an order. Zero and less are refused by the desk itself, in the words the exchange begins its own
/// refusal with (`wrong`): the order is counted into the bot's limits before it is sent, and one of a size below zero
/// was counted as room for the next order of the same request.
fn above_zero(value: Option<&Value>, name: &str, wrong: &str) -> Result<Decimal, String> {
    let n = number(value, name)?;
    if n > Decimal::ZERO {
        return Ok(n);
    }
    let wrong = if n.is_zero() && wrong == BAD_SIZE {
        "Order has zero size"
    } else {
        wrong
    };
    Err(format!("{wrong}: {name} is {n}, it is above zero"))
}

const BAD_SIZE: &str = "Order has invalid size";

pub(super) fn decimal(value: &Value) -> Option<Decimal> {
    number(Some(value), "").ok()
}

/// A market's number on the exchange (`a`, `asset`). One past 32 bits is no market; cut to them it was another one.
pub(super) fn asset_of(value: Option<&Value>) -> Option<u32> {
    value
        .and_then(Value::as_u64)
        .and_then(|a| u32::try_from(a).ok())
}

/// The mark on an order of a request that waits for a book: its bot canceled it before it was sent.
const TAKEN_OUT: &str = "kerfTakenOut";

/// Why a removed bot opens nothing. What only closes passes: it takes risk off.
pub(super) const REMOVED: &str =
    "not sent: this bot was removed in the desk, it opens nothing any more";

impl Core {
    fn bot_market(&self, asset: u32) -> Option<&hl_core::hip3::Market> {
        self.universe.markets.iter().find(|m| m.asset_id == asset)
    }

    /// A request admitted in one world that reaches the desk after the person moved the bot to
    /// another: nothing of it is done.
    fn bot_world_moved(&self, grant: &BotGrant) -> Option<String> {
        let roster = self.bots.watch.roster.lock().ok()?;
        let now = roster.iter().find(|g| g.id == grant.id)?;
        (now.world_epoch != grant.world_epoch || now.mode != grant.mode).then(|| {
            format!(
                "not done: {} was moved to {:?} while this request was on its way; send it again",
                grant.name, now.mode
            )
        })
    }

    /// Why nothing of a request is done here: the desk or the bot is in another world than the one it was let in for.
    pub(super) fn bot_elsewhere(&self, grant: &BotGrant) -> Option<String> {
        let gate = self.bot_gate(grant).err();
        gate.or_else(|| self.bot_world_moved(grant))
    }

    /// LIVE run-in (`chaos.rs`): the fills of a bot in LIVE so far, while it is in its run-in.
    pub(super) fn bot_run_in(&self, grant: &BotGrant) -> Option<usize> {
        if !grant.run_in || grant.mode != BotMode::Live || self.exec_mode != ExecMode::Live {
            return None;
        }
        let fills = self
            .fill_journal
            .iter()
            .filter(|f| self.bot_of_fill(f) == Some(grant.id))
            .count()
            + self.bot_past_receipts(grant.id).len();
        (fills < crate::chaos::RUN_IN_FILLS).then_some(fills)
    }

    /// The largest order of a bot in its run-in (0: no such limit).
    pub(super) fn bot_run_in_cap(&self, grant: &BotGrant) -> f64 {
        self.bot_run_in(grant)
            .map_or(0.0, |_| crate::chaos::RUN_IN_MAX_ORDER_USD)
    }

    /// The most one order of the bot may be worth (`max_order_usd`, the LIVE run-in, the caller's own cap) against what
    /// it is worth on the market (`usd`, [`crate::worth`]). With a cap and no price of the market nobody can tell, and
    /// the order is refused.
    pub(super) fn bot_order_cap(
        &mut self,
        grant: &BotGrant,
        cap_usd: f64,
        usd: Option<f64>,
        what: &str,
    ) -> Result<(), String> {
        let cap = [cap_usd, grant.max_order_usd, self.bot_run_in_cap(grant)]
            .into_iter()
            .filter(|v| *v > 0.0)
            .fold(f64::INFINITY, f64::min);
        let why = match usd {
            _ if cap.is_infinite() => return Ok(()),
            Some(usd) if usd <= cap + 1e-9 => return Ok(()),
            Some(usd) => {
                format!("this {what} is worth ${usd:.2}, above the ${cap:.2} limit of this bot")
            }
            None => crate::worth::NO_PRICE.to_string(),
        };
        self.bots.wall.refuse(grant.id, "max_order");
        Err(format!(
            "limit max_order: {why}{}",
            self.bot_run_in_said(grant)
        ))
    }

    pub(super) fn bot_run_in_said(&self, grant: &BotGrant) -> String {
        self.bot_run_in(grant).map_or(String::new(), |n| {
            format!(
                " (LIVE run-in: {n} of its first {} fills; until then an order is at most ${:.0})",
                crate::chaos::RUN_IN_FILLS,
                crate::chaos::RUN_IN_MAX_ORDER_USD
            )
        })
    }

    fn bot_gate(&self, grant: &BotGrant) -> Result<(), String> {
        let tape = crate::replay_tape::active();
        match (grant.mode, &tape) {
            (BotMode::Replay, None) => {
                return Err(format!(
                    "the token of {} is a REPLAY token: its requests go to the sandbox of its tape, not to this desk",
                    grant.name
                ))
            }
            (BotMode::Replay, Some(_)) => return Ok(()),
            (_, Some(tape)) => {
                return Err(format!(
                    "this sandbox plays the tape of {}: only a REPLAY token of that tape trades here",
                    tape.coin
                ))
            }
            (_, None) => {}
        }
        match (grant.mode, self.exec_mode) {
            (BotMode::Live, ExecMode::Paper) => Err(format!(
                "the token of {} is a LIVE token and the desk is in PAPER: nothing is sent; use a PAPER token here",
                grant.name
            )),
            (BotMode::Paper, ExecMode::Live) => Err(format!(
                "the token of {} is a PAPER token and the desk is LIVE: nothing is sent; a person moves the bot to LIVE from Bots (F8)",
                grant.name
            )),
            _ => Ok(()),
        }
    }

    /// One `exchange` action of a bot. The reply is the body Hyperliquid would answer with.
    pub(super) fn bot_action(
        &mut self,
        grant: BotGrant,
        action: Value,
        cap_usd: f64,
        reply: Reply,
    ) {
        let now = now_ms();
        if let Some(e) = self.bot_elsewhere(&grant) {
            let _ = reply.send(Ok(err(e)));
            return;
        }
        self.bot_kept_seen(&grant);
        let grant = self.bot_grant_now(grant);
        self.bot_heard(grant.id, now);
        if self.bots.names.get(&grant.id) != Some(&grant.name) {
            self.bots.names.insert(grant.id, grant.name.clone());
        }
        // A market the desk has no book of yet: the desk follows it from now and the order waits
        // for the book here, up to `BOOK_WAIT_MS`, instead of being refused.
        let wanted = self.bot_books_wanted(&grant, &action, now);
        if !wanted.is_empty() && self.bots.parked.len() < MAX_PARKED {
            let mut wait = WHOLE_BOOK_WAIT_MS;
            for coin in &wanted {
                if !self.books.contains_key(coin) || self.require_fresh(coin, now).is_err() {
                    wait = BOOK_WAIT_MS;
                }
                self.bot_warm(coin, now);
            }
            self.bots.parked.push(Parked {
                grant,
                action,
                cap_usd,
                reply,
                until_ms: now + wait,
            });
            return;
        }
        self.bot_run(grant, action, cap_usd, reply, now);
    }

    /// The markets of an order action that cannot be traded yet for want of live prices.
    fn bot_books_wanted(&self, grant: &BotGrant, action: &Value, now: u64) -> Vec<String> {
        let wires: Vec<&Value> = match action.get("type").and_then(Value::as_str) {
            Some("order") => action
                .get("orders")
                .and_then(Value::as_array)
                .map(|a| a.iter().collect())
                .unwrap_or_default(),
            Some("modify") => action.get("order").into_iter().collect(),
            Some("batchModify") => action
                .get("modifies")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|m| m.get("order")).collect())
                .unwrap_or_default(),
            _ => Vec::new(),
        };
        let mut coins: Vec<String> = Vec::new();
        for wire in wires {
            if wire.get("r").and_then(Value::as_bool).unwrap_or(false) || wire[TAKEN_OUT] == true {
                continue;
            }
            let Some(market) = asset_of(wire.get("a")).and_then(|a| self.bot_market(a)) else {
                continue;
            };
            if !grant.coin_allowed(&market.coin) || coins.contains(&market.coin) {
                continue;
            }
            // (a book the desk has just dropped leaves its time behind: for five seconds the market reads as live
            // with no book, and an order there was refused for want of one)
            if !self.books.contains_key(&market.coin)
                || self
                    .require_fresh(&market.coin, now)
                    .is_err_and(|e| e.contains("stale"))
                || self.bot_book_short(&grant.limits, &market.coin, wire)
            {
                coins.push(market.coin.clone());
            }
        }
        coins
    }

    /// What waits for a book goes on when the book is there, or after `BOOK_WAIT_MS` as it is.
    fn bot_unpark(&mut self, now: u64) {
        for mut parked in std::mem::take(&mut self.bots.parked) {
            if let Some(e) = self.bot_elsewhere(&parked.grant) {
                // the bot or the desk went to another world while the order waited for its book
                let _ = parked.reply.send(Ok(err(e)));
                continue;
            }
            parked.grant = self.bot_grant_now(parked.grant);
            let waits = now < parked.until_ms
                && !self
                    .bot_books_wanted(&parked.grant, &parked.action, now)
                    .is_empty();
            if waits {
                self.bots.parked.push(parked);
            } else {
                self.bot_run(
                    parked.grant,
                    parked.action,
                    parked.cap_usd,
                    parked.reply,
                    now,
                );
            }
        }
    }

    /// The bots' part of the desk's tick.
    pub(super) fn bot_tick(&mut self, now: u64) {
        #[cfg(test)]
        for req_id in std::mem::take(&mut self.bots.refused) {
            self.bot_answer(req_id, &ExecResult::rejected("429 Too Many Requests"));
        }
        self.bot_expire(now);
        self.bot_doubts_tick(now);
        self.bot_recall_tick(now);
        self.bot_leverage_tick(now);
        self.bot_watch(now);
        self.bot_safety_tick(now);
        self.bot_works_tick(now);
        self.bot_leftovers_tick(now);
        self.bot_oversize_tick(now);
        self.bot_excess_tick(now);
        if !self.bots.parked.is_empty() {
            self.bot_unpark(now);
        }
        if !self.bots.held.is_empty() {
            self.bot_held(now);
        }
        if !self.bots.recancels.is_empty() {
            self.bot_recancel(now);
        }
        if !self.bots.exits.is_empty() {
            let ids: Vec<u64> = self.bots.exits.keys().copied().collect();
            for id in ids {
                self.bot_exit_step(id, now);
            }
        }
    }

    fn bot_run(&mut self, grant: BotGrant, action: Value, cap_usd: f64, reply: Reply, now: u64) {
        let kind = action
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        // a cancel is carried out however late it comes: it only takes risk off
        let late = action
            .get("expiresAfter")
            .and_then(Value::as_u64)
            .is_some_and(|at| at < now);
        if late
            && matches!(
                kind.as_str(),
                "order" | "modify" | "batchModify" | "updateLeverage" | "kerfIntent"
            )
        {
            let _ = reply.send(Ok(err(
                "not sent: the request came after its expiresAfter (check the clock of the bot's machine)",
            )));
            return;
        }
        // A person's stop, resume and removal are no requests of the bot: the budget of the address the bot has
        // spent does not refuse them (in PAPER a bot past its budget could not be stopped: nine clicks in ten came
        // back with "Too many cumulative requests sent").
        let by_person = matches!(kind.as_str(), "kerfStop" | "kerfResume" | "kerfRemoved");
        if !by_person {
            self.bot_count_request(grant.id, &action);
            if let Some(text) = self.bot_paper_budget(&kind, now) {
                let _ = reply.send(Ok(err(text)));
                return;
            }
        }
        match kind.as_str() {
            "kerfIntent" => self.bot_work(&grant, &action, cap_usd, reply, now),
            "kerfIntentCancel" => self.bot_work_cancel(grant.id, &action, reply),
            "scheduleCancel" => self.bot_schedule(&grant, &action, reply, now),
            "order" => self.bot_orders(&grant, &action, cap_usd, reply, now),
            "cancel" | "cancelByCloid" => self.bot_cancels(&grant, &kind, &action, reply, now),
            "kerfExit" => self.bot_exit(&grant, &action, reply, now),
            // a person's stop and resume from the desk (the door refuses them from a bot)
            "kerfStop" => {
                self.bots.watch.by_person.insert(grant.id);
                self.bots.memory.note_person(grant.id, true);
                // the desk's own stop says whose it is (the sample bot's run that ended); a person's names nobody
                let by = action["by"].as_str().unwrap_or("a person");
                self.bot_event(grant.id, &json!({ "event": "stopped", "by": by, "flatten": action["flatten"], "keep_reduce_only": action["keep_reduce_only"] }));
                let exit = json!({ "type": "kerfExit", "flatten": action["flatten"].as_bool().unwrap_or(false), "keep_reduce_only": action["keep_reduce_only"].as_bool().unwrap_or(false) });
                self.bot_exit(&grant, &exit, reply, now)
            }
            "kerfResume" => {
                let answer = self.bot_resume(grant.id);
                let _ = reply.send(answer);
            }
            // a person removed the bot (the door refuses this from a bot): its orders that open are taken off, what
            // only closes stays with the position, and both are the account's from now
            "kerfRemoved" => {
                self.bots.gone.insert(grant.id);
                self.bots.watch.guests.remove(&grant.id);
                // On a desk what the bot held stays, the account's, for the person to close. A sandbox has no
                // person, and its account is every bot's of its world: what a removed bot left there nobody could
                // close, and it kept the other bots off that market for as long as the sandbox ran. It is closed.
                let exit = if self.bots.watch.sandbox {
                    json!({ "type": "kerfExit", "flatten": true })
                } else {
                    json!({ "type": "kerfExit", "keep_reduce_only": true })
                };
                self.bot_exit(&grant, &exit, reply, now)
            }
            "modify" | "batchModify" => {
                self.bot_modifies(&grant, &kind, &action, cap_usd, reply, now)
            }
            "updateLeverage" => self.bot_leverage(grant, action, reply, None, now),
            other => {
                let text = match other {
                    "noop" => "not done: KERF signs with nonces of its own, so a noop stops no order of yours - cancel it by its cloid (a cancel that comes before the order's answer waits for it)".to_string(),
                    "approveBuilderFee" => "not sent: a builder's fee is approved by the account's main wallet, and KERF has no key of it".to_string(),
                    "setReferrer" => "not sent: the referrer is set once, by the owner of the account".to_string(),
                    _ => format!("KERF does not pass `{other}` from a bot: it is not an order action"),
                };
                let _ = reply.send(Ok(err(text)));
            }
        }
    }

    fn bot_group(
        &mut self,
        bot: u32,
        reply: Reply,
        kind: &'static str,
        count: usize,
        now: u64,
    ) -> u64 {
        self.bots.next_group += 1;
        let id = self.bots.next_group;
        self.bots.groups.insert(
            id,
            Group {
                bot,
                reply: Some(reply),
                kind,
                started_ms: now,
                slots: vec![None; count],
                left: count,
                tries: 1,
            },
        );
        id
    }

    fn bot_fill_slot(&mut self, group: u64, slot: usize, value: Value) {
        // what the desk itself refused is counted with the bot's refusals; a limit and the pause count themselves
        // where they refuse (`limit <rule>: ...`, `bots_paused: ...`)
        if value[crate::core::NOT_SENT] == true {
            let counted = value["error"].as_str().is_some_and(|why| {
                why.starts_with("limit ") || why.starts_with(crate::core::BOTS_PAUSED)
            });
            let unfilled = self
                .bots
                .groups
                .get(&group)
                .filter(|g| g.slots[slot].is_none())
                .map(|g| g.bot);
            if let (false, Some(bot)) = (counted, unfilled) {
                self.bots.wall.refuse(bot, "desk");
            }
        }
        let Some(g) = self.bots.groups.get_mut(&group) else {
            return;
        };
        if g.slots[slot].is_none() {
            g.slots[slot] = Some(value);
            g.left -= 1;
        }
        if g.left == 0 {
            if let Some(g) = self.bots.groups.remove(&group) {
                let statuses: Vec<Value> = g.slots.into_iter().flatten().collect();
                if g.kind == "cancel" {
                    let done = statuses
                        .iter()
                        .filter(|s| s.as_str() == Some("success"))
                        .count();
                    self.bot_event(
                        g.bot,
                        &json!({ "event": "exit_report", "kind": "cancel",
                            "confirmed": done == statuses.len(), "orders": statuses.len(),
                            "orders_canceled": done, "attempts": g.tries,
                            "ms": now_ms().saturating_sub(g.started_ms) }),
                    );
                }
                if let Some(reply) = g.reply {
                    let _ = reply.send(Ok(json!({
                        "status": "ok",
                        "response": { "type": g.kind, "data": { "statuses": statuses } }
                    })));
                }
            }
        }
    }

    fn bot_orders(
        &mut self,
        grant: &BotGrant,
        action: &Value,
        cap_usd: f64,
        reply: Reply,
        now: u64,
    ) {
        let orders = action
            .get("orders")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if orders.is_empty() {
            let _ = reply.send(Ok(err("no orders in the action")));
            return;
        }
        let grouping = match action.get("grouping") {
            None | Some(Value::Null) => "na".to_string(),
            Some(Value::String(word)) => word.clone(),
            // `{"p": rate}`: read with the builder's code and the expiry
            Some(Value::Object(fields)) if fields.contains_key("p") => "na".to_string(),
            Some(other) => other.to_string(),
        };
        if let Err(e) = self.bot_read_extras(grant, action) {
            let _ = reply.send(Ok(err(e)));
            return;
        }
        let group = self.bot_group(grant.id, reply, "order", orders.len(), now);
        if grouping == "normalTpsl" {
            self.bot_tpsl(grant, &orders, cap_usd, group, now);
            return;
        }
        for (slot, wire) in orders.iter().enumerate() {
            let prepared = if grouping != "na" {
                Err(format!(
                    "grouping `{grouping}` is not passed yet: use `normalTpsl` (an entry with its stop and target), or place the stop and the target after the entry's fill"
                ))
            } else {
                self.bot_prepare(grant, wire, cap_usd, now)
            };
            match prepared {
                Err(e) => self.bot_fill_slot(group, slot, status_not_sent(e)),
                Ok((cmd, user_cloid)) => {
                    let req = cmd.req_id();
                    let info = order_info(&cmd, user_cloid);
                    if let Some(sent) = Sent::of(&cmd) {
                        let what = Slot::Order {
                            user_cloid,
                            info,
                            sent,
                        };
                        self.bots.waits.insert(req, (group, slot, what));
                    }
                    self.exec(Owner::Manual, cmd);
                }
            }
        }
    }

    /// `grouping: normalTpsl` - an entry and its stop and target. LIVE: Hyperliquid's own group,
    /// sent whole in one action after the gates, so the exchange holds the children until the
    /// entry fills. PAPER: the children wait in the desk and are placed when the entry fills (for
    /// what filled, when the entry ends half filled; not at all when nothing filled). Neither
    /// mode ever has a stop or a target live before its entry.
    fn bot_tpsl(&mut self, grant: &BotGrant, orders: &[Value], cap_usd: f64, group: u64, now: u64) {
        let before = self.bots.next;
        let (entry, entry_user, children) = match self.bot_tpsl_prepare(grant, orders, cap_usd, now)
        {
            Ok(parts) => parts,
            Err(e) => {
                self.bot_wall_unsent(grant.id, before);
                for slot in 0..orders.len() {
                    self.bot_fill_slot(group, slot, status_not_sent(e.clone()));
                }
                return;
            }
        };
        let ExecCmd::Place {
            req_id,
            ref coin,
            asset,
            is_buy,
            px,
            sz,
            tif,
            reduce_only,
            cloid,
        } = entry
        else {
            return;
        };
        let info = order_info(&entry, entry_user);
        if self.exec_mode == ExecMode::Paper {
            self.bots.held.insert(
                cloid,
                Held {
                    bot: grant.id,
                    children: children.clone(),
                    entry_sz: sz,
                    filled: Decimal::ZERO,
                    answered_ms: None,
                },
            );
            self.bots.waits.insert(
                req_id,
                (
                    group,
                    0,
                    Slot::Entry {
                        user_cloid: entry_user,
                        info,
                        cloid,
                        children: children.len(),
                    },
                ),
            );
            self.exec(Owner::Manual, entry);
            return;
        }
        let sent = Sent { cloid, reduce_only };
        let mut legs = vec![(entry_user, info, sent)];
        let mut wires = Vec::with_capacity(children.len());
        for (child, user) in &children {
            if let Some(sent) = Sent::of(child) {
                legs.push((*user, order_info(child, *user), sent));
            }
            if let ExecCmd::PlaceTrigger {
                is_buy,
                trigger_px,
                limit_px,
                sz,
                tpsl,
                cloid,
                ..
            } = child
            {
                wires.push(hl_engines::TpslChild {
                    is_buy: *is_buy,
                    trigger_px: *trigger_px,
                    limit_px: *limit_px,
                    sz: *sz,
                    tpsl: *tpsl,
                    cloid: *cloid,
                });
            }
        }
        let whole = ExecCmd::PlaceTpsl {
            req_id,
            coin: coin.clone(),
            asset,
            entry: hl_engines::BatchOrder {
                is_buy,
                px,
                sz,
                tif,
                reduce_only,
                cloid,
            },
            children: wires,
        };
        self.bots
            .waits
            .insert(req_id, (group, 0, Slot::Tpsl { legs }));
        self.exec(Owner::Manual, whole);
    }

    /// The legs of a `normalTpsl` group, each through the same checks as a single order: the
    /// entry first, then one or two reduce-only triggers on its market, against its side and no
    /// larger than it.
    #[allow(clippy::type_complexity)]
    fn bot_tpsl_prepare(
        &mut self,
        grant: &BotGrant,
        orders: &[Value],
        cap_usd: f64,
        now: u64,
    ) -> Result<(ExecCmd, Option<Cloid>, Vec<(ExecCmd, Option<Cloid>)>), String> {
        if !(2..=3).contains(&orders.len()) {
            return Err(
                "a normalTpsl group is an entry and one or two orders of its stop and target"
                    .into(),
            );
        }
        if orders[0].pointer("/t/limit").is_none()
            || orders[0].get("r").and_then(Value::as_bool) == Some(true)
        {
            return Err("the first order of a normalTpsl group is its entry: a limit order, not reduce-only".into());
        }
        for wire in &orders[1..] {
            if wire.pointer("/t/trigger").is_none()
                || wire.get("r").and_then(Value::as_bool) != Some(true)
            {
                return Err("the orders after the entry of a normalTpsl group are its stop and target: reduce-only triggers".into());
            }
        }
        let (entry, entry_user) = self.bot_prepare(grant, &orders[0], cap_usd, now)?;
        let ExecCmd::Place {
            coin, is_buy, sz, ..
        } = &entry
        else {
            return Err("the entry of a normalTpsl group is a limit order".into());
        };
        let mut children = Vec::new();
        for wire in &orders[1..] {
            let (child, user) = self.bot_prepare(grant, wire, cap_usd, now)?;
            let ExecCmd::PlaceTrigger {
                coin: child_coin,
                is_buy: child_buy,
                sz: child_sz,
                ..
            } = &child
            else {
                return Err("the stop and target of a normalTpsl group are triggers".into());
            };
            if child_coin != coin || child_buy == is_buy {
                return Err(
                    "the stop and target close the entry: the same market, the other side".into(),
                );
            }
            if child_sz > sz {
                return Err(
                    "a stop or target of a normalTpsl group is no larger than its entry".into(),
                );
            }
            children.push((child, user));
        }
        Ok((entry, entry_user, children))
    }

    /// PAPER: the stops and targets that wait for their entries. An entry filled whole arms them
    /// at once; an entry gone from the book half filled arms them for what filled; an entry gone
    /// with nothing filled takes them with it.
    fn bot_held(&mut self, now: u64) {
        let mut due: Vec<Cloid> = self
            .bots
            .held
            .iter()
            .filter(|(_, h)| h.filled >= h.entry_sz)
            .map(|(c, _)| *c)
            .collect();
        if now.saturating_sub(self.bots.held_checked_ms) >= 500 {
            self.bots.held_checked_ms = now;
            let ended: Vec<Cloid> = self
                .bots
                .held
                .iter()
                .filter(|(_, h)| {
                    h.filled < h.entry_sz
                        && h.answered_ms
                            .is_some_and(|at| now.saturating_sub(at) >= 1_000)
                })
                .map(|(c, _)| *c)
                .collect();
            if !ended.is_empty() {
                let gone = |c: &Cloid| self.cloid_rests(c).is_none();
                due.extend(ended.into_iter().filter(gone));
            }
        }
        for entry in due {
            self.bot_arm(entry, now);
        }
    }

    fn bot_arm(&mut self, entry: Cloid, now: u64) {
        let Some(held) = self.bots.held.remove(&entry) else {
            return;
        };
        if held.filled <= Decimal::ZERO {
            for (child, user) in &held.children {
                self.bot_say(held.bot, order_info(child, *user), "canceled");
            }
            return;
        }
        self.bots.next_group += 1;
        let group = self.bots.next_group;
        self.bots.groups.insert(
            group,
            Group {
                bot: held.bot,
                reply: None,
                kind: "order",
                started_ms: now,
                slots: vec![None; held.children.len()],
                left: held.children.len(),
                tries: 1,
            },
        );
        for (slot, (mut child, user)) in held.children.into_iter().enumerate() {
            let fresh = self.next_manual_req();
            if let ExecCmd::PlaceTrigger { req_id, sz, .. } = &mut child {
                *req_id = fresh;
                if *sz > held.filled {
                    *sz = held.filled;
                }
            }
            let info = order_info(&child, user);
            let Some(sent) = Sent::of(&child) else {
                continue;
            };
            self.bots.waits.insert(
                fresh,
                (
                    group,
                    slot,
                    Slot::Order {
                        user_cloid: user,
                        info,
                        sent,
                    },
                ),
            );
            self.exec(Owner::Manual, child);
        }
    }

    /// The desk follows the market a bot trades for a minute after each order (as for a script).
    pub(super) fn bot_warm(&mut self, coin: &str, now: u64) {
        let known = self.warm.contains_key(coin);
        if !known && self.warm.len() >= tasks::MAX_WARM {
            return;
        }
        self.warm.insert(coin.to_string(), now + 60_000);
        if !known {
            self.resync_subscriptions();
        }
    }

    /// One order wire of the SDK's `order` action, checked and turned into the desk's command.
    pub(super) fn bot_prepare(
        &mut self,
        grant: &BotGrant,
        wire: &Value,
        cap_usd: f64,
        now: u64,
    ) -> Result<(ExecCmd, Option<Cloid>), String> {
        if wire[TAKEN_OUT] == true {
            return Err("canceled by its cloid before it was sent".into());
        }
        let asset = asset_of(wire.get("a")).ok_or("the order has no asset (`a`)")?;
        let (coin, spot) = {
            let market = self
                .bot_market(asset)
                .ok_or_else(|| format!("unknown asset {asset}"))?;
            (market.coin.clone(), market.is_spot())
        };
        if !grant.coin_allowed(&coin) {
            self.bots.wall.refuse(grant.id, "markets");
            return Err(format!(
                "limit markets: {coin} is not in the markets of this bot ({})",
                grant.coins.join(", ")
            ));
        }
        let is_buy = wire
            .get("b")
            .and_then(Value::as_bool)
            .ok_or("the order has no side (`b`)")?;
        let px = above_zero(wire.get("p"), "the price (`p`)", "Order has invalid price")?;
        let sz = above_zero(wire.get("s"), "the size (`s`)", BAD_SIZE)?;
        // left out, it was taken as "no": an order meant to close a position could open one
        let reduce_only = wire
            .get("r")
            .and_then(Value::as_bool)
            .ok_or("the order does not say whether it only reduces (`r`: true or false)")?;
        let t = wire.get("t").ok_or("the order has no type (`t`)")?;
        let trigger_px = match t.get("trigger") {
            Some(trigger) => Some(above_zero(
                trigger.get("triggerPx"),
                "the trigger's price (`triggerPx`)",
                "Invalid TP/SL price",
            )?),
            None => None,
        };
        if let Some(px) = trigger_px {
            // (the desk's own no, in the words a person gets)
            let what = match t.pointer("/trigger/tpsl").and_then(Value::as_str) {
                Some("tp") => "take-profit",
                _ => "stop",
            };
            if let Some(why) = self.far_from_market(&coin, what, to_f64(px)) {
                return Err(why);
            }
        }
        if !reduce_only && self.bot_removed(grant.id) {
            return Err(REMOVED.into());
        }
        if let Some(why) = self.bot_market_refusal(grant, &coin, reduce_only) {
            self.bots.wall.refuse(grant.id, "markets");
            return Err(why);
        }
        if reduce_only {
            if let Some(e) = self.bot_exit_refusal(now) {
                self.bots.wall.refuse(grant.id, "rate");
                return Err(format!("limit rate: {e}"));
            }
        }
        if self.bots.quitting && !reduce_only {
            return Err("KERF is closing: nothing new is sent".into());
        }
        // (`pause_all`: the desk's hold, said by the door to a world that is another process)
        if (self.ext_flags.is_paused() || grant.kept.pause_all) && !reduce_only {
            // the desk's own no, counted with the bot's other refusals: the journal named it the exchange's
            self.bots.wall.refuse(grant.id, "pause");
            return Err(format!(
                "{BOTS_PAUSED}: PAUSE BOTS holds the bots, no new order until RESUME BOTS"
            ));
        }
        if spot && reduce_only {
            return Err("a spot order cannot be reduce-only".into());
        }
        // the Tilt Guard lets it through to close: it goes out reduce-only
        let mut closes = false;
        if !reduce_only {
            if self.reduce_only.contains(&coin) {
                return Err("HIP-3 Guard has this market in reduce-only mode".into());
            }
            // a bot may trade a market the desk does not look at: the desk follows it from now
            let followed = self.books.contains_key(&coin);
            self.bot_warm(&coin, now);
            self.require_fresh(&coin, now).map_err(|e| {
                if !followed && e.contains("stale") {
                    format!("{e}; the desk follows this market for the bot from now: ask again in a second")
                } else {
                    e
                }
            })?;
            // a reduce-only order cannot add exposure: the cap never holds an exit back

            let written = Written {
                is_buy,
                px: Some(to_f64(px)),
                // an order that waits is no plain limit, whatever its trigger says
                trigger: t.get("trigger").map(|_| trigger_px.map_or(0.0, to_f64)),
            };
            let usd = self.market_usd(&coin, to_f64(sz), written);
            self.bot_order_cap(grant, cap_usd, usd, "order")?;
            closes = self.tilt_gate(&coin, is_buy, sz.to_f64(), usd, now)?;
        }
        let market = coin.clone();
        let wanted = super::bot_wall_desk::Wanted {
            coin: &market,
            spot,
            is_buy,
            sz,
            px,
            kind: t,
        };
        let fills = self.bot_fills(&wanted);
        if !reduce_only {
            self.bot_wall_check(grant, &wanted, now)?;
        } else if !spot {
            if let Some(text) = self.bot_reduce_refusal(grant, &coin, is_buy, sz, fills, now) {
                self.bots.wall.refuse(grant.id, "reduce_only");
                return Err(format!("limit reduce_only: {text}"));
            }
            self.bot_exit_far(grant, &wanted, now);
        }
        let reduce_only = reduce_only || closes;
        let user_cloid = wire
            .get("c")
            .and_then(Value::as_str)
            .map(|c| Cloid::from_hex(c).ok_or("the cloid (`c`) is not 0x and 32 hex digits"))
            .transpose()?;
        self.bots.next += 1;
        let cloid = make_cloid(0, BOT_LEG, (u64::from(grant.id) << 48) | self.bots.next);
        self.bots.cloids.insert(cloid, (grant.id, user_cloid));
        if let Some(mid) = self.books.get(&coin).and_then(|b| b.mid()) {
            self.bots.decided.insert(cloid, mid);
        }
        let req_id = self.next_manual_req();
        let cmd = if let Some(limit) = t.get("limit") {
            let tif = match limit.get("tif").and_then(Value::as_str) {
                Some("Alo") => Tif::Alo,
                Some("Ioc") => Tif::Ioc,
                Some("Gtc") => Tif::Gtc,
                other => return Err(format!("unknown tif {other:?}")),
            };
            ExecCmd::Place {
                req_id,
                coin,
                asset,
                is_buy,
                px,
                sz,
                tif,
                reduce_only,
                cloid,
            }
        } else if let Some(trigger) = t.get("trigger") {
            let trigger_px = trigger_px.ok_or("the trigger has no triggerPx")?;
            let tpsl = match trigger.get("tpsl").and_then(Value::as_str) {
                Some("tp") => hl_core::actions::Tpsl::Tp,
                Some("sl") => hl_core::actions::Tpsl::Sl,
                _ => return Err("the trigger's tpsl is `tp` or `sl`".into()),
            };
            self.bot_note_trigger(cloid, tpsl, trigger_px);
            ExecCmd::PlaceTrigger {
                req_id,
                coin,
                asset,
                is_buy,
                trigger_px,
                limit_px: px,
                sz,
                tpsl,
                reduce_only,
                cloid,
            }
        } else {
            return Err("the order type (`t`) is `limit` or `trigger`".into());
        };
        let limit_trigger = t.pointer("/trigger/isMarket").and_then(Value::as_bool) == Some(false);
        self.bot_keep_extra(cloid, limit_trigger);
        self.bot_keep_sent(cloid, &order_info(&cmd, user_cloid));
        self.bot_note_order(grant.id, cloid, user_cloid, &cmd, reduce_only, now)?;
        if !reduce_only {
            self.bot_wall_sent(grant.id, cloid, req_id, &wanted, now);
        } else if !spot {
            self.bot_wall_reduces(grant.id, cloid, req_id, &wanted, fills);
        }
        Ok((cmd, user_cloid))
    }

    /// `modify` and `batchModify`: Hyperliquid's own atomic replace, so the order keeps its
    /// place in the queue rules of the exchange and there is no gap with a double position.
    fn bot_modifies(
        &mut self,
        grant: &BotGrant,
        kind: &str,
        action: &Value,
        cap_usd: f64,
        reply: Reply,
        now: u64,
    ) {
        let items: Vec<Value> = if kind == "modify" {
            vec![action.clone()]
        } else {
            action
                .get("modifies")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        };
        if items.is_empty() {
            let _ = reply.send(Ok(err("no modifies in the action")));
            return;
        }
        let group_kind = if kind == "modify" {
            "modify"
        } else {
            "batchModify"
        };
        self.bots.asks.common = super::bot_asks_desk::Extra {
            expires_after: action.get("expiresAfter").and_then(Value::as_u64),
            ..Default::default()
        };
        let group = self.bot_group(grant.id, reply, group_kind, items.len(), now);
        let live = self.bot_orders_named(grant.id, items.iter().filter_map(|i| i.get("oid")));
        for (slot, item) in items.iter().enumerate() {
            let prepared = self.bot_modify_one(grant, item, &live, cap_usd, now);
            match prepared {
                Err(e) if e == MODIFY_GONE => self.bot_fill_slot(group, slot, status_error(e)),
                Err(e) => self.bot_fill_slot(group, slot, status_not_sent(e)),
                Ok((cmd, user_cloid)) => {
                    let req = cmd.req_id();
                    let info = order_info(&cmd, user_cloid);
                    if let Some(sent) = Sent::of(&cmd) {
                        let what = Slot::Order {
                            user_cloid,
                            info,
                            sent,
                        };
                        self.bots.waits.insert(req, (group, slot, what));
                    }
                    // the desk leaves an order alone while its bot is changing it
                    if let ExecCmd::Modify { oid, .. } = &cmd {
                        self.bots.oversize.theirs.insert(req, *oid);
                    }
                    self.exec(Owner::Manual, cmd);
                }
            }
        }
    }

    fn bot_modify_one(
        &mut self,
        grant: &BotGrant,
        item: &Value,
        live: &[OrderView],
        cap_usd: f64,
        now: u64,
    ) -> Result<(ExecCmd, Option<Cloid>), String> {
        let wire = item.get("order").ok_or("the modify has no `order`")?;
        if wire.pointer("/t/limit").is_none() {
            return Err(
                "only a limit order can be modified; cancel a trigger and place it again".into(),
            );
        }
        let which = item.get("oid").ok_or("the modify has no `oid`")?;
        let found = if let Some(oid) = which.as_u64() {
            let oid = self.bot_oid_now(oid, live);
            live.iter().find(|o| o.oid == oid)
        } else if let Some(text) = which.as_str() {
            let wanted = Cloid::from_hex(text).ok_or("the oid is a number or a 0x cloid")?;
            live.iter().find(|o| {
                o.cloid.is_some_and(|c| {
                    c == wanted
                        || self
                            .bots
                            .cloids
                            .get(&c)
                            .is_some_and(|(id, mine)| *id == grant.id && *mine == Some(wanted))
                })
            })
        } else {
            return Err("the oid is a number or a 0x cloid".into());
        };
        let old = found.ok_or(MODIFY_GONE)?;
        let owned = old.cloid.and_then(|c| self.bot_owner(&c)) == Some(grant.id);
        if !owned {
            return Err("that order is not this bot's: a bot modifies its own orders only".into());
        }
        if old.cloid.is_some_and(|c| self.bots.held.contains_key(&c)) {
            return Err("this entry holds its stop and target (normalTpsl): cancel it and place the group again".into());
        }
        let (oid, old_coin, old_buy) = (old.oid, old.coin.clone(), old.is_buy);
        // a moved order keeps the builder's code it was placed with
        self.bots.asks.common.builder = self.bot_builder_of(old.cloid).cloned();
        let before = self.bots.next;
        let (cmd, user_cloid) = self.bot_prepare(grant, wire, cap_usd, now)?;
        let ExecCmd::Place {
            req_id,
            coin,
            asset,
            is_buy,
            px,
            sz,
            tif,
            reduce_only,
            cloid,
        } = cmd
        else {
            return Err("only a limit order can be modified".into());
        };
        if old_coin != coin || old_buy != is_buy {
            self.bot_wall_unsent(grant.id, before);
            return Err("a modify keeps the market and the side of the order".into());
        }
        Ok((
            ExecCmd::Modify {
                req_id,
                coin,
                asset,
                oid,
                is_buy,
                px,
                sz,
                reduce_only,
                tif,
                cloid,
            },
            user_cloid,
        ))
    }

    fn bot_cancels(
        &mut self,
        grant: &BotGrant,
        kind: &str,
        action: &Value,
        reply: Reply,
        now: u64,
    ) {
        let cancels = action
            .get("cancels")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if cancels.is_empty() {
            let _ = reply.send(Ok(err("no cancels in the action")));
            return;
        }
        // a cancel of an order that rests always goes, whatever is left of the minute's weight; near its end one that
        // is on its way is not sent twice
        let scarce = self.bot_exit_refusal(now).is_some();
        self.bots
            .wall
            .flow
            .pulse(grant.id, "cancel", "", None, None, now);
        let group = self.bot_group(grant.id, reply, "cancel", cancels.len(), now);
        let name = if kind == "cancel" { "o" } else { "cloid" };
        let live = self.bot_orders_named(grant.id, cancels.iter().filter_map(|c| c.get(name)));
        for (slot, item) in cancels.iter().enumerate() {
            let asset = asset_of(item.get(if kind == "cancel" { "a" } else { "asset" }));
            let found = asset.and_then(|asset| {
                let coin = self.bot_market(asset)?.coin.clone();
                let order = if kind == "cancel" {
                    let oid = item.get("o").and_then(Value::as_u64)?;
                    let oid = self.bot_oid_now(oid, &live);
                    live.iter().find(|o| o.coin == coin && o.oid == oid)
                } else {
                    let wanted = Cloid::from_hex(item.get("cloid").and_then(Value::as_str)?)?;
                    live.iter().find(|o| {
                        o.coin == coin
                            && o.cloid.is_some_and(|c| {
                                c == wanted
                                    || self.bots.cloids.get(&c).is_some_and(|(id, mine)| {
                                        *id == grant.id && *mine == Some(wanted)
                                    })
                            })
                    })
                }?;
                Some((asset, coin, order.oid, order.cloid))
            });
            let mine = found.as_ref().is_some_and(|(_, _, _, cloid)| {
                cloid.and_then(|c| self.bot_owner(&c)) == Some(grant.id)
            });
            let on_its_way = |oid: u64| {
                self.bots.waits.values().any(
                    |(_, _, what)| matches!(what, Slot::Cancel { target, .. } if target.oid == oid),
                )
            };
            match found {
                Some((_, _, oid, _)) if mine && scarce && on_its_way(oid) => {
                    self.bots.wall.refuse(grant.id, "rate");
                    self.bot_fill_slot(
                        group,
                        slot,
                        status_error("limit rate: a cancel of this order is on its way already"),
                    )
                }
                Some((asset, coin, oid, _)) if mine => {
                    let req_id = self.next_manual_req();
                    let info = live
                        .iter()
                        .find(|o| o.oid == oid)
                        .map(|o| self.bot_order_json(o))
                        .unwrap_or_else(|| json!({ "coin": coin, "oid": oid }));
                    let target = CancelTarget {
                        coin: coin.clone(),
                        asset,
                        oid,
                    };
                    self.bots.waits.insert(
                        req_id,
                        (
                            group,
                            slot,
                            Slot::Cancel {
                                info,
                                target,
                                tries: 1,
                            },
                        ),
                    );
                    self.bot_cancel_out(ExecCmd::Cancel {
                        req_id,
                        coin,
                        asset,
                        oid,
                    });
                }
                Some(_) => self.bot_fill_slot(
                    group,
                    slot,
                    status_not_sent(
                        "that order is not this bot's: a bot cancels its own orders only",
                    ),
                ),
                None => {
                    // The order may be on its way: its answer has not come yet. The cancel waits
                    // for that answer and goes out the moment the order rests.
                    let flying = (kind == "cancelByCloid")
                        .then(|| item.get("cloid").and_then(Value::as_str))
                        .flatten()
                        .and_then(Cloid::from_hex)
                        .zip(asset)
                        .and_then(|(wanted, asset)| {
                            let coin = self.bot_market(asset)?.coin.clone();
                            let req = self.bots.waits.iter().find_map(|(req, (g, _, what))| {
                                let theirs = match what {
                                    Slot::Order { user_cloid, .. }
                                    | Slot::Entry { user_cloid, .. } => *user_cloid,
                                    // (LIVE: the entry of the group; its stop and target wait on the exchange)
                                    Slot::Tpsl { legs } => legs.first().and_then(|(own, ..)| *own),
                                    _ => None,
                                };
                                let mine =
                                    self.bots.groups.get(g).is_some_and(|x| x.bot == grant.id);
                                (mine && theirs == Some(wanted)).then_some(*req)
                            });
                            let req = req.or_else(|| self.bot_doubt_req(grant.id, wanted))?;
                            Some((req, asset, coin))
                        });
                    match flying {
                        Some((req, asset, coin)) => self
                            .bots
                            .after_place
                            .entry(req)
                            .or_default()
                            .push((group, slot, asset, coin)),
                        None => {
                            let said = self.bot_cancel_unsent(grant.id, kind, item);
                            self.bot_fill_slot(group, slot, said);
                        }
                    }
                }
            }
        }
    }

    /// A cancel of an order that has not reached the book: one that waits here for a book, a stop or a target that
    /// waits for its entry. All of them were "never placed" to the bot, and went out after it had heard that.
    fn bot_cancel_unsent(&mut self, bot: u32, kind: &str, item: &Value) -> Value {
        let never = || status_error("Order was never placed, already canceled, or filled.");
        let named = item.get("cloid").and_then(Value::as_str);
        let (Some(wanted), Some(asset)) = (
            named.and_then(Cloid::from_hex),
            asset_of(item.get("asset")).filter(|_| kind == "cancelByCloid"),
        ) else {
            return never();
        };
        let is_it = |wire: &Value| {
            let cloid = wire.get("c").and_then(Value::as_str);
            asset_of(wire.get("a")) == Some(asset)
                && cloid.and_then(Cloid::from_hex) == Some(wanted)
                && wire[TAKEN_OUT] != true
        };
        for parked in &mut self.bots.parked {
            if parked.grant.id != bot {
                continue;
            }
            let list = |action: &Value, key: &str| action[key].as_array().map_or(0, Vec::len);
            for n in 0..list(&parked.action, "orders") {
                let wire = &mut parked.action["orders"][n];
                if is_it(wire) {
                    wire[TAKEN_OUT] = json!(true);
                    return json!("success");
                }
            }
            // a change that waits: the order it is to change rests as it is, under the id it has
            let changes = list(&parked.action, "modifies");
            for n in 0..=changes {
                let wire = match n == changes {
                    true => parked.action.get_mut("order"),
                    false => parked.action["modifies"][n].get_mut("order"),
                };
                if let Some(wire) = wire.filter(|wire| is_it(wire)) {
                    wire[TAKEN_OUT] = json!(true);
                    return status_error("the change to this order waited for the prices of its market and is taken out: the order it was to change is as it was, cancel it by its own id");
                }
            }
        }
        let coin = self.bot_market(asset).map(|m| m.coin.clone());
        let mut taken = None;
        for held in self.bots.held.values_mut().filter(|h| h.bot == bot) {
            let named = |(cmd, own): &(ExecCmd, Option<Cloid>)| {
                *own == Some(wanted) && coin.as_deref() == Some(cmd.coin())
            };
            if let Some(n) = held.children.iter().position(named) {
                taken = Some(held.children.remove(n));
                break;
            }
        }
        // (with nothing left to place the entry is an order as any other)
        self.bots.held.retain(|_, h| !h.children.is_empty());
        if let Some((child, own)) = taken {
            self.bot_say(bot, order_info(&child, own), "canceled");
            return json!("success");
        }
        let trigger = |(cloid, (owner, own)): (&Cloid, &(u32, Option<Cloid>))| {
            *owner == bot && *own == Some(wanted) && self.bots.safety.triggers.contains_key(cloid)
        };
        let ended = self.bot_ended_status(bot, Some(&json!(wanted.to_hex())));
        if self.exec_mode == ExecMode::Live
            && ended.is_none()
            && self.bots.cloids.iter().any(trigger)
        {
            return status_error("not canceled: the desk does not see this stop or target resting, and has not heard that it ended. One sent with its entry (normalTpsl) waits on the exchange until the entry fills: cancel the entry, or cancel this one again when openOrders shows it");
        }
        never()
    }

    /// A cancel of a bot's order goes out.
    fn bot_cancel_out(&mut self, cmd: ExecCmd) {
        // tests: the exchange under load refuses the next cancels while their orders still rest
        #[cfg(test)]
        if self.bots.refuse_cancels > 0 {
            self.bots.refuse_cancels -= 1;
            self.bots.refused.push(cmd.req_id());
            return;
        }
        self.exec(Owner::Manual, cmd);
    }

    /// The cancel of an order of a bot that nothing is left for to close; its answer goes to
    /// [`Core::bot_leftover_answer`]. Returns its request.
    pub(super) fn bot_cancel_leftover(&mut self, order: &OrderView, asset: u32) -> u64 {
        let req_id = self.next_manual_req();
        let bot = order.cloid.and_then(|c| self.bot_owner(&c));
        self.bots
            .waits
            .insert(req_id, (0, 0, Slot::Leftover { bot }));
        self.bot_cancel_out(ExecCmd::Cancel {
            req_id,
            coin: order.coin.clone(),
            asset,
            oid: order.oid,
        });
        req_id
    }

    /// A request of the desk's own that is waited for no more.
    pub(super) fn bot_wait_drop(&mut self, req_id: u64) {
        self.bots.waits.remove(&req_id);
    }

    /// Whether an answer to this request is still waited for.
    pub(super) fn bot_waits_for(&self, req_id: u64) -> bool {
        self.bots.waits.contains_key(&req_id)
    }

    /// Whether a cancel of this order by its bot is on its way, or is to go out again.
    pub(super) fn bot_cancel_waits(&self, oid: u64) -> bool {
        let flying = |what: &Slot| matches!(what, Slot::Cancel { target, .. } if target.oid == oid);
        self.bots.waits.values().any(|(_, _, what)| flying(what))
            || self.bots.recancels.iter().any(|r| r.target.oid == oid)
    }

    /// The desk itself replaces an order of a bot with a smaller one (`core_bot_oversize.rs`). It is answered as the
    /// bot's own modify is - its limits, its account, its streams, an answer that is lost - and the answer goes to
    /// nobody. Returns its request.
    pub(super) fn bot_resize_out(
        &mut self,
        bot: u32,
        cmd: ExecCmd,
        user_cloid: Option<Cloid>,
        now: u64,
    ) -> u64 {
        let req_id = cmd.req_id();
        let info = order_info(&cmd, user_cloid);
        let (reply, _) = oneshot::channel();
        let group = self.bot_group(bot, reply, "modify", 1, now);
        if let Some(sent) = Sent::of(&cmd) {
            let what = Slot::Order {
                user_cloid,
                info,
                sent,
            };
            self.bots.waits.insert(req_id, (group, 0, what));
        }
        self.exec(Owner::Manual, cmd);
        req_id
    }

    /// Sends again the cancels whose time has come.
    fn bot_recancel(&mut self, now: u64) {
        let (due, later): (Vec<Recancel>, Vec<Recancel>) = std::mem::take(&mut self.bots.recancels)
            .into_iter()
            .partition(|r| r.due_ms <= now);
        self.bots.recancels = later;
        for r in due {
            if !self.bots.groups.contains_key(&r.group) {
                continue;
            }
            let req_id = self.next_manual_req();
            let cmd = ExecCmd::Cancel {
                req_id,
                coin: r.target.coin.clone(),
                asset: r.target.asset,
                oid: r.target.oid,
            };
            self.bots.waits.insert(
                req_id,
                (
                    r.group,
                    r.slot,
                    Slot::Cancel {
                        info: r.info,
                        target: r.target,
                        tries: r.tries + 1,
                    },
                ),
            );
            self.bot_cancel_out(cmd);
        }
    }

    /// The cancels that came for an order before its answer: they go out now that it rests.
    pub(super) fn bot_after_place(&mut self, req_id: u64, info: &Value, result: &ExecResult) {
        let Some(chasers) = self.bots.after_place.remove(&req_id) else {
            return;
        };
        for (group, slot, asset, coin) in chasers {
            match result {
                ExecResult::Resting { oid } => {
                    let req = self.next_manual_req();
                    let mut shown = info.clone();
                    shown["oid"] = json!(oid);
                    let target = CancelTarget {
                        coin: coin.clone(),
                        asset,
                        oid: *oid,
                    };
                    self.bots.waits.insert(
                        req,
                        (
                            group,
                            slot,
                            Slot::Cancel {
                                info: shown,
                                target,
                                tries: 1,
                            },
                        ),
                    );
                    self.bot_cancel_out(ExecCmd::Cancel {
                        req_id: req,
                        coin,
                        asset,
                        oid: *oid,
                    });
                }
                _ => self.bot_fill_slot(
                    group,
                    slot,
                    status_error("Order was never placed, already canceled, or filled."),
                ),
            }
        }
    }

    /// One of KERF's own events, to the sockets of one bot that asked for `kerfEvents`.
    pub(super) fn bot_event(&mut self, bot: u32, event: &Value) {
        let kept = self.bots.events.entry(bot).or_default();
        let mut row = event.clone();
        row["at_ms"] = json!(now_ms());
        kept.push_back(row);
        while kept.len() > EVENTS_KEPT {
            kept.pop_front();
        }
        if self.bots.feed.receiver_count() == 0 {
            return;
        }
        let text = json!({ "channel": KERF_EVENTS, "data": event }).to_string();
        let _ = self.bots.feed.send((bot, KERF_EVENTS, Arc::from(text)));
    }

    /// The bot a fill belongs to: the one whose order (or whose exit) it filled.
    pub(super) fn bot_of_fill(&self, f: &FillRecord) -> Option<u32> {
        f.hl.cloid.and_then(|c| self.bot_owner(&c))
    }

    /// The receipt of a fill: what the bot decided at, what it got, what it paid, and where the
    /// price went after (the markouts come later: the receipt is sent again with them, `final`
    /// when the 30 s one is in). Slippage is signed as a cost, markouts as a gain.
    fn bot_receipt(&self, f: &FillRecord) -> Value {
        let decided = f.hl.cloid.and_then(|c| self.bots.decided.get(&c)).copied();
        let sign = if f.is_buy { 1.0 } else { -1.0 };
        let against = decided.or(f.mid_at_send);
        let slippage = against
            .filter(|mid| *mid > 0.0)
            .map(|mid| (f.px - mid) / mid * 1e4 * sign);
        let builder = f.builder_fee.unwrap_or(0.0);
        let foreign = self.bot_builder_of(f.hl.cloid).map(|(b, _)| b.clone());
        let (kerf, theirs) = match &foreign {
            Some(_) => (0.0, builder),
            None => (builder, 0.0),
        };
        let bps = |usd: f64| (f.notional > 0.0).then(|| usd / f.notional * 1e4);
        json!({
            "event": "fill_receipt",
            "tid": f.tid,
            "oid": f.oid,
            // the bot's own cloid or null; the desk's is told apart
            "cloid": f.hl.cloid
                .and_then(|c| self.bots.cloids.get(&c))
                .and_then(|(_, own)| own.map(|c| c.to_hex())),
            "kerfCloid": f.hl.cloid.map(|c| c.to_hex()),
            "exit": f.hl.cloid.is_some_and(|c| self.bots.exit_cloids.contains(&c)),
            "coin": f.coin,
            "side": if f.is_buy { "B" } else { "A" },
            "px": f.px,
            "sz": f.sz,
            "time": f.t_ms,
            "liquidity": if f.crossed { "taker" } else { "maker" },
            "decision_px": decided,
            "mid_at_send": f.mid_at_send,
            "slippage_bps": slippage,
            "fee_usd": f.fee,
            "fee_hl_usd": f.fee.map(|fee| fee - builder),
            "fee_kerf_usd": kerf,
            // another builder's code on the bot's order: its part of the fee, and whose it is
            "fee_builder_usd": theirs,
            "builder": foreign,
            // the priority rate the bot asked for, bps of the notional (paid in HYPE, not in the fee)
            "priority_bps": self.bot_priority_bps(f.hl.cloid),
            "waited_ms": self.bot_waited_ms(f.hl.cloid),
            "fee_bps": f.fee.and_then(bps),
            "markout_5s_bps": f.m5_bps,
            "markout_30s_bps": f.m30_bps,
            "final": f.m30_bps.is_some(),
        })
    }

    /// A markout of a fill has been measured: the bot gets its receipt again, with it.
    pub(super) fn bot_on_markout(&mut self, tid: u64, horizon_s: u64) {
        if horizon_s != 5 && horizon_s != 30 {
            return;
        }
        let found = self
            .fill_journal
            .iter()
            .rev()
            .find(|f| f.tid == tid)
            .and_then(|f| Some((self.bot_of_fill(f)?, self.bot_receipt(f))));
        if let Some((bot, receipt)) = found {
            self.bot_event(bot, &receipt);
        }
    }

    /// What a bot's fills of this session cost it: by maker and taker, and in all.
    fn bot_costs(&self, bot: u32) -> Value {
        #[derive(Default)]
        struct Sum {
            fills: u64,
            usd: f64,
            fee: f64,
            kerf: f64,
            builder: f64,
            slip: f64,
            slip_on: f64,
            m30: f64,
            m30_on: f64,
        }
        let mut sums: [Sum; 3] = Default::default();
        for f in self
            .fill_journal
            .iter()
            .filter(|f| self.bot_of_fill(f) == Some(bot))
        {
            let receipt = self.bot_receipt(f);
            for at in [0, if f.crossed { 2 } else { 1 }] {
                let s = &mut sums[at];
                s.fills += 1;
                s.usd += f.notional;
                s.fee += f.fee.unwrap_or(0.0);
                s.kerf += receipt["fee_kerf_usd"].as_f64().unwrap_or(0.0);
                s.builder += receipt["fee_builder_usd"].as_f64().unwrap_or(0.0);
                if let Some(bps) = receipt["slippage_bps"].as_f64() {
                    s.slip += bps * f.notional;
                    s.slip_on += f.notional;
                }
                if let Some(bps) = f.m30_bps {
                    s.m30 += bps * f.notional;
                    s.m30_on += f.notional;
                }
            }
        }
        let show = |s: &Sum| {
            let over = |x: f64, on: f64| (on > 0.0).then(|| x / on);
            let fee_bps = over(s.fee * 1e4, s.usd);
            let m30 = over(s.m30, s.m30_on);
            json!({ "fills": s.fills, "volume_usd": s.usd, "fee_usd": s.fee, "fee_kerf_usd": s.kerf, "fee_builder_usd": s.builder,
                "fee_bps": fee_bps, "slippage_bps": over(s.slip, s.slip_on),
                "markout_30s_bps": m30, "measured_usd": s.m30_on,
                "cost_after_30s_bps": fee_bps.zip(m30).map(|(fee, m)| fee - m) })
        };
        json!({ "all": show(&sums[0]), "maker": show(&sums[1]), "taker": show(&sums[2]) })
    }

    /// `kerfExit`: `{"type":"kerfExit","coins":["BTC"],"flatten":true}`. Every resting order of the
    /// bot (on those markets, or on all) is canceled; orders still on their way are waited for and
    /// canceled when they land; with `flatten`, what the bot's own fills left open is closed with
    /// reduce-only IOC orders, never more than the account's position. The answer comes when the
    /// exchange has confirmed it (or says what is left). The tokens of a spot pair are not sold:
    /// an exit with `flatten` that finds them names them and is not confirmed.
    pub(super) fn bot_exit(&mut self, grant: &BotGrant, action: &Value, reply: Reply, now: u64) {
        let coins: Vec<String> = action
            .get("coins")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    // in the exchange's spelling: `XYZ:XYZ100` is the market `xyz:XYZ100`
                    .map(|c| crate::bots::exact_coin(c, &self.universe).unwrap_or(c.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        if let Some(coin) = coins.iter().find(|c| !grant.coin_allowed(c)) {
            self.bots.wall.refuse(grant.id, "markets");
            let _ = reply.send(Ok(err(format!(
                "limit markets: {coin} is not in the markets of this bot ({})",
                grant.coins.join(", ")
            ))));
            return;
        }
        let flatten = action
            .get("flatten")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        // `keep_reduce_only`: what protects the position stays with it
        let keep_closing = !flatten && action["keep_reduce_only"] == true;
        self.bot_works_stop(grant.id, &coins, keep_closing, now);
        let inside = |coin: &str| {
            coins.is_empty() || coins.iter().any(|c| crate::bots::same_market(c, coin))
        };
        // what has not been sent yet is not sent: orders waiting for a book, stops and targets
        // waiting for their entry
        let (dropped, kept): (Vec<Parked>, Vec<Parked>) = std::mem::take(&mut self.bots.parked)
            .into_iter()
            .partition(|p| p.grant.id == grant.id);
        self.bots.parked = kept;
        for parked in dropped {
            let _ = parked
                .reply
                .send(Ok(err("the bot asked to exit: this action was not sent")));
        }
        self.bots.held.retain(|_, held| {
            keep_closing
                || held.bot != grant.id
                || !held.children.iter().any(|(cmd, _)| match cmd {
                    ExecCmd::Place { coin, .. } | ExecCmd::PlaceTrigger { coin, .. } => {
                        inside(coin)
                    }
                    _ => true,
                })
        });
        self.bot_exit_begin(grant.id, Some(reply), coins, flatten, keep_closing, now);
    }

    /// What an action waits for no more is said to its bot: it was not sent.
    pub(super) fn bot_parked_drop(&mut self, why: &str) {
        for parked in std::mem::take(&mut self.bots.parked) {
            let _ = parked.reply.send(Ok(err(why)));
        }
    }

    /// Takes a bot's orders off (all but those that only close, with `keep_closing`), round by round until the
    /// exchange says that none is left, and closes what it holds with `flatten`.
    pub(super) fn bot_exit_begin(
        &mut self,
        bot: u32,
        reply: Option<Reply>,
        coins: Vec<String>,
        flatten: bool,
        keep_closing: bool,
        now: u64,
    ) {
        // an order whose answer was lost is taken off when it turns out to rest
        self.bot_doubts_take_off(Some(bot), &coins, keep_closing);
        self.bots.next_exit += 1;
        let id = self.bots.next_exit;
        self.bots.exits.insert(
            id,
            Exit {
                bot,
                reply,
                coins,
                flatten,
                keep_closing,
                started_ms: now,
                rounds: 0,
                canceled: 0,
                closes: HashMap::new(),
                closed: Vec::new(),
                waiting: HashSet::new(),
                next_ms: 0,
                notes: Vec::new(),
                asking: false,
                checked: false,
                held: None,
                refused: Vec::new(),
            },
        );
        self.bot_exit_step(id, now);
    }

    /// The resting orders of a bot on the markets of an exit.
    pub(super) fn bot_exit_orders(&self, bot: u32, coins: &[String]) -> Vec<OrderView> {
        let mut orders = self.bot_orders_of(bot);
        let here = |coin: &str| coins.iter().any(|c| crate::bots::same_market(c, coin));
        orders.retain(|o| coins.is_empty() || here(&o.coin));
        orders
    }

    /// What the bot's own fills left open on the markets of an exit: (market, signed size), never
    /// more than the account holds on that side.
    pub(super) fn bot_exit_open(
        &self,
        bot: u32,
        coins: &[String],
        told: Option<&HashMap<String, Decimal>>,
    ) -> Vec<(String, Decimal)> {
        let mut open: Vec<(String, Decimal)> = self
            .bots
            .net
            .iter()
            .filter(|((b, coin), _)| {
                *b == bot
                    && (coins.is_empty() || coins.iter().any(|c| crate::bots::same_market(c, coin)))
            })
            .filter_map(|((_, coin), net)| {
                let held = told
                    .and_then(|told| told.get(coin).copied())
                    .unwrap_or_else(|| self.position_of(coin));
                let part = if net.is_sign_positive() {
                    (*net).min(held.max(Decimal::ZERO))
                } else {
                    (*net).max(held.min(Decimal::ZERO))
                };
                (!part.is_zero()).then(|| (coin.clone(), part))
            })
            .collect();
        open.sort();
        open
    }

    /// What an exit still has to close: (market, signed size). On a perp that is the bot's own ledger - its fills, and
    /// what the exchange answered "filled" and no fill has shown yet - whatever a read of the account says: the node that
    /// answers may be behind. Every close is reduce-only, so it cannot take more than there is. The exchange's
    /// refusal ("would increase position") ends the closing of that market, and the account the exchange then names
    /// says whether nothing was left there (`bot_close_refused`).
    fn bot_exit_left(
        &self,
        bot: u32,
        coins: &[String],
        told: Option<&HashMap<String, Decimal>>,
    ) -> Vec<(String, Decimal)> {
        let mut open = self.bot_exit_open(bot, coins, told);
        if self.exec_mode != ExecMode::Live {
            return open;
        }
        let perp = |coin: &str| !self.universe.get(coin).is_some_and(|m| m.is_spot());
        open.retain(|(coin, _)| !perp(coin));
        let mut mine: HashSet<String> = self
            .bots
            .wall
            .coins(bot)
            .into_iter()
            .map(String::from)
            .collect();
        mine.extend(
            self.bots
                .net
                .keys()
                .filter(|(b, _)| *b == bot)
                .map(|(_, coin)| coin.clone()),
        );
        for coin in mine {
            let inside =
                coins.is_empty() || coins.iter().any(|c| crate::bots::same_market(c, &coin));
            let ledger = self.bot_ledger(bot, &coin);
            if inside && perp(&coin) && !ledger.is_zero() {
                open.push((coin, ledger));
            }
        }
        open.sort();
        open
    }

    /// The bot's position by its own fills and by the answers whose fills are still to come.
    pub(super) fn bot_ledger(&self, bot: u32, coin: &str) -> Decimal {
        self.bot_v(bot, coin) + self.bots.wall.coming(bot, coin, true)
            - self.bots.wall.coming(bot, coin, false)
    }

    pub(super) fn bot_exit_step(&mut self, id: u64, now: u64) {
        let Some(exit) = self.bots.exits.get(&id) else {
            return;
        };
        let late = now.saturating_sub(exit.started_ms) >= EXIT_LIMIT_MS;
        if !exit.waiting.is_empty() || exit.asking || now < exit.next_ms {
            if late {
                self.bot_exit_finish(id, now);
            }
            return;
        }
        let (bot, coins, flatten, rounds) =
            (exit.bot, exit.coins.clone(), exit.flatten, exit.rounds);
        let keep_closing = exit.keep_closing;
        let mut resting = self.bot_exit_orders(bot, &coins);
        resting.retain(|o| !(keep_closing && o.reduce_only));
        if !resting.is_empty() {
            if late || rounds >= EXIT_ROUNDS {
                self.bot_exit_finish(id, now);
                return;
            }
            let mut sent = HashSet::new();
            for order in resting {
                let Some(asset) = self.universe.get(&order.coin).map(|m| m.asset_id) else {
                    continue;
                };
                let req_id = self.next_manual_req();
                self.bots.waits.insert(
                    req_id,
                    (
                        0,
                        0,
                        Slot::Exit {
                            exit: id,
                            bot,
                            close: None,
                        },
                    ),
                );
                sent.insert(req_id);
                self.bot_cancel_out(ExecCmd::Cancel {
                    req_id,
                    coin: order.coin,
                    asset,
                    oid: order.oid,
                });
            }
            if let Some(exit) = self.bots.exits.get_mut(&id) {
                exit.rounds += 1;
                exit.waiting = sent;
            }
            return;
        }
        // an order of the bot is still on its way: it is canceled when it lands
        let flying = self.bots.orders_in_flight(bot)
            || self.bots.doubts.values().any(|d| d.bot == bot)
            // so is a closing order: nothing is sold beside it before the exchange says what became of it
            || (flatten && self.bot_closing(bot, &coins));
        if (flying || self.bot_works_open(bot, &coins, keep_closing)) && !late {
            return;
        }
        if flatten && !late {
            let mut sent = Vec::new();
            let told = self.bots.exits.get(&id).and_then(|e| e.held.clone());
            for (coin, open) in self.bot_exit_left(bot, &coins, told.as_ref()) {
                let tried = self
                    .bots
                    .exits
                    .get(&id)
                    .and_then(|e| e.closes.get(&coin))
                    .copied();
                if tried.unwrap_or(0) >= EXIT_CLOSES {
                    continue;
                }
                let is_buy = open.is_sign_negative();
                match self.send_ioc_capped_req(
                    Owner::Manual,
                    &coin,
                    is_buy,
                    open.abs(),
                    true,
                    FLATTEN_SLIPPAGE_BPS,
                    None,
                ) {
                    Ok(req_id) => {
                        // the bot reads the closing fill among its own
                        let cloid = close_cloid(req_id);
                        self.bots.cloids.insert(cloid, (bot, None));
                        self.bots.exit_cloids.insert(cloid);
                        self.bot_note_close(bot, cloid, &coin, now);
                        self.bots.waits.insert(
                            req_id,
                            (
                                0,
                                0,
                                Slot::Exit {
                                    exit: id,
                                    bot,
                                    close: Some((coin.clone(), is_buy)),
                                },
                            ),
                        );
                        sent.push((coin, req_id));
                    }
                    Err(e) => {
                        if let Some(exit) = self.bots.exits.get_mut(&id) {
                            exit.notes.push(format!("{coin}: {e}"));
                            exit.closes.insert(coin, EXIT_CLOSES);
                        }
                    }
                }
            }
            if !sent.is_empty() {
                if let Some(exit) = self.bots.exits.get_mut(&id) {
                    for (coin, req_id) in sent {
                        *exit.closes.entry(coin).or_insert(0) += 1;
                        exit.waiting.insert(req_id);
                    }
                    // what the exchange said is of before these orders
                    exit.checked = false;
                    exit.held = None;
                }
                return;
            }
        }
        // the desk knows of nothing left: the exchange is asked before that is said
        if !late && self.bot_exit_ask(id, now) {
            return;
        }
        self.bot_exit_finish(id, now);
    }

    /// The answer of the exchange to a cancel or a closing order of an exit.
    fn bot_exit_answer(
        &mut self,
        id: u64,
        req_id: u64,
        close: Option<(String, bool)>,
        result: &ExecResult,
    ) {
        let now = now_ms();
        let cancel = close.is_none();
        let mut spoken = false;
        if let Some((coin, is_buy)) = close {
            // it is counted whether its exit still waits or has given up on it
            spoken = self.bot_close_answer(id, req_id, coin, is_buy, result);
        }
        if let Some(exit) = self.bots.exits.get_mut(&id) {
            exit.waiting.remove(&req_id);
            match result {
                ExecResult::Canceled | ExecResult::Resting { .. } if cancel => exit.canceled += 1,
                ExecResult::Rejected { message, .. } if !spoken => exit.note(message.clone()),
                _ => {}
            }
            if exit.waiting.is_empty() {
                // the next look comes after the lists of orders and positions have taken this in
                exit.next_ms = now + CANCEL_RETRY_MS[(exit.rounds as usize).clamp(1, 3) - 1];
            }
        }
    }

    fn bot_exit_finish(&mut self, id: u64, now: u64) {
        let Some(mut exit) = self.bots.exits.remove(&id) else {
            return;
        };
        // a closing order with no answer yet is still waited for: what it sells is the bot's
        self.bots.waits.retain(
            |_, (_, _, what)| !matches!(what, Slot::Exit { exit, close: None, .. } if *exit == id),
        );
        let orders = self
            .bot_exit_orders(exit.bot, &exit.coins)
            .iter()
            .filter(|o| !(exit.keep_closing && o.reduce_only))
            .count();
        let open = self.bot_exit_left(exit.bot, &exit.coins, exit.held.as_ref());
        let checked = exit.checked || !self.bot_asks_exchange();
        let closing = exit.flatten && self.bot_closing(exit.bot, &exit.coins);
        // the tokens of a spot pair are not a position: nothing closes them reduce-only, and an exit does not sell them
        let spot = match exit.flatten {
            true => self.bot_spot_left(exit.bot, &exit.coins),
            false => Vec::new(),
        };
        let confirmed = orders == 0
            && (!exit.flatten || open.is_empty())
            && !closing
            && spot.is_empty()
            && checked;
        let pairs = |rows: &[(String, Decimal)]| -> Vec<Value> {
            rows.iter()
                .map(|(coin, sz)| json!({ "coin": coin, "szi": sz.normalize().to_string() }))
                .collect()
        };
        let report = json!({
            "event": "exit_report",
            "kind": "exit",
            "confirmed": confirmed,
            // the exchange itself was asked what is left (PAPER: the simulator is the exchange)
            "checked": checked,
            "flatten": exit.flatten,
            // what only closes was left resting: this exit took off the orders that open, and no more
            "keep_reduce_only": exit.keep_closing,
            "orders_canceled": exit.canceled,
            "attempts": exit.rounds,
            "closes": exit.closes.values().sum::<u32>(),
            "closed": pairs(&exit.closed),
            "left": { "orders": orders, "positions": pairs(&open), "spot": pairs(&spot) },
            "ms": now.saturating_sub(exit.started_ms),
            "notes": exit.notes,
        });
        self.bot_event(exit.bot, &report);
        if let Some(reply) = exit.reply.take() {
            let answer = if confirmed {
                json!({ "status": "ok", "response": { "type": "kerfExit", "data": report } })
            } else {
                let mut why = Vec::new();
                if orders > 0 || !open.is_empty() {
                    why.push(format!(
                        "{orders} order(s) still rest, {} position(s) of the bot still open",
                        open.len()
                    ));
                }
                if closing {
                    why.push("a closing order got no answer, and the exchange has not said what became of it: no second one is sent until it does".to_string());
                }
                if !spot.is_empty() {
                    let names: Vec<String> = spot
                        .iter()
                        .map(|(coin, _)| self.display_name(coin))
                        .collect();
                    let held: Vec<String> = spot
                        .iter()
                        .zip(&names)
                        .map(|((_, sz), name)| format!("{} of {name}", sz.normalize()))
                        .collect();
                    why.push(format!(
                        "the bot still holds spot tokens ({}): {}",
                        held.join(", "),
                        crate::bot_held::sell_spot(&names)
                    ));
                }
                if why.is_empty() {
                    why.push(
                        "the exchange did not say what is left of the bot, ask again".to_string(),
                    );
                }
                let why = format!("the exit is not confirmed: {}", why.join("; "));
                json!({ "status": "err",
                    "response": why,
                    "exit_report": report })
            };
            let _ = reply.send(Ok(answer));
        }
    }

    /// A fill row as Hyperliquid writes it, from the journal's row of the fill.
    fn bot_fill_row(&self, f: &FillRecord) -> Value {
        let mut row = json!({
            "coin": f.coin,
            "px": hl_num(f.px, 8),
            "sz": hl_num(f.sz, 8),
            "side": if f.is_buy { "B" } else { "A" },
            "time": f.t_ms,
            "startPosition": hl_num(f.hl.start_position, 8),
            "dir": f.hl.dir,
            "closedPnl": hl_num(f.hl.closed_pnl, 6),
            "hash": if f.hl.hash.is_empty() { NO_HASH } else { f.hl.hash.as_str() },
            "oid": f.oid,
            "crossed": f.crossed,
            "fee": if f.hl.fee.is_empty() { hl_num(f.fee.unwrap_or(0.0), 6) } else { f.hl.fee.clone() },
            "tid": f.tid,
            "feeToken": if f.hl.fee_token.is_empty() { "USDC" } else { f.hl.fee_token.as_str() },
            "twapId": Value::Null,
        });
        if let Some(builder) = f.hl.builder_fee.filter(|b| *b > 0.0) {
            row["builderFee"] = json!(hl_num(builder, 6));
        }
        if let Some(c) = self.bot_cloid_shown(f.hl.cloid) {
            row["cloid"] = json!(c);
        }
        row
    }

    /// A fill of the account, just written to the journal. When a bot sent its order, the row
    /// goes to that bot's `userFills` and `userEvents` feeds; when it is the entry of a PAPER
    /// `normalTpsl` group, the fill counts toward arming its stop and target.
    pub(super) fn bot_on_fill(&mut self, fill: &Fill) {
        self.bot_fill_heard(fill);
        // what the bots' closing orders may close there has changed: counted again now, not at the next look
        self.bot_oversize_fill(fill);
        self.bot_excess_look(now_ms());
    }

    fn bot_fill_heard(&mut self, fill: &Fill) {
        let Some(cloid) = fill.cloid else {
            self.bot_foreign_fill(fill);
            return;
        };
        if let Some(held) = self.bots.held.get_mut(&cloid) {
            held.filled += fill.sz;
        }
        let Some(bot) = self.bot_owner(&cloid) else {
            self.bot_foreign_fill(fill);
            return;
        };
        if fill.is_buy {
            let heard = (bot, fill.coin.clone());
            self.bots.bought_heard.insert(heard, now_ms());
        }
        // a fill the read after a start has counted is not counted twice
        let new = self.bot_note_fill(bot, fill);
        if new {
            // what the fill closed of the bot's own position, less its fee: asked before the fill changes that position
            let signed = if fill.is_buy { fill.sz } else { -fill.sz };
            let pnl = self
                .bots
                .accounts
                .book
                .closes(bot, &fill.coin, signed, fill.px)
                .map(|closed| ((closed - fill.fee.unwrap_or(0.0)) * 1e6).round() / 1e6);
            self.bot_account_fill(bot, fill);
            self.bots.wall.flow.pulse_with(
                bot,
                "fill",
                &fill.coin,
                Some(fill.is_buy),
                None,
                crate::bot_flow::Detail {
                    px: Some(fill.px.normalize().to_string()),
                    sz: Some(fill.sz.normalize().to_string()),
                    maker: Some(!fill.crossed),
                    pnl,
                },
                now_ms(),
            );
        }
        // the closing order of an exit is taken off the bot's net when it is answered
        if new && !self.bots.exit_cloids.contains(&cloid) {
            let signed = if fill.is_buy { fill.sz } else { -fill.sz };
            self.bot_net_add(bot, &fill.coin, signed);
        }
        self.bots.wall.filled(&cloid, fill.sz);
        self.bots.costs.filled(&cloid, fill);
        self.bot_work_fill(&cloid, fill);
        if self.bots.feed.receiver_count() == 0 {
            return;
        }
        let Some((row, receipt, happened)) = self
            .fill_journal
            .back()
            .filter(|f| f.tid == fill.tid)
            .map(|f| (self.bot_fill_row(f), self.bot_receipt(f), f.t_ms))
        else {
            return;
        };
        // whether the exchange would take the bot's orders off if this machine stopped now
        let mut receipt = receipt;
        receipt["insurance"] = self.bot_insurance_view();
        self.bot_event(bot, &receipt);
        // a push carries no `isSnapshot`; the socket writes the `user` the bot subscribed with
        let mut fills =
            json!({ "channel": "userFills", "data": { "user": "", "fills": [row.clone()] } });
        // heard by a read after a break of the desk's connection, not when it happened
        if now_ms().saturating_sub(happened) > LATE_FILL_MS {
            fills["kerf"] = json!({ "backfill": true });
        }
        let events = json!({ "channel": "user", "data": { "fills": [row] } });
        let _ = self
            .bots
            .feed
            .send((bot, "userFills", Arc::from(fills.to_string())));
        let _ = self
            .bots
            .feed
            .send((bot, "user", Arc::from(events.to_string())));
    }

    /// A funding payment of the account (the stream, a page of `userFunding`, the paper
    /// exchange): kept, and the part of each bot told to its `userFundings`.
    pub(super) fn bot_funding(&mut self, payment: &hl_core::funding::FundingPayment) {
        if self.bots.fundings.len() >= MAX_FUNDINGS {
            self.bots.fundings.pop_front();
        }
        // the pages of a read come oldest first, the stream after them: kept in time order
        let at = self
            .bots
            .fundings
            .iter()
            .rposition(|p| p.time <= payment.time)
            .map_or(0, |i| i + 1);
        self.bots.fundings.insert(at, payment.clone());
        for (bot, part) in self.bot_funding_parts(payment) {
            let text = json!({ "channel": "userFundings", "data": {
                "user": "", "fundings": [funding_row(&part)] } })
            .to_string();
            let _ = self.bots.feed.send((bot, "userFundings", Arc::from(text)));
        }
    }

    /// PAPER: the simulator has done with a request, its answer is on its way. A reduce-only order it cut to the
    /// position is told with the size it stands with, and one it refused is told by its own word, which names why.
    pub(super) fn bot_paper_done(
        &mut self,
        req_id: u64,
        result: &ExecResult,
        cut: Option<Decimal>,
        finals: &[crate::paper::PaperFinal],
    ) {
        let cut = cut.filter(|_| !matches!(result, ExecResult::Rejected { .. }));
        if let (Some(sz), Some((_, _, Slot::Order { info, .. } | Slot::Entry { info, .. }))) =
            (cut, self.bots.waits.get_mut(&req_id))
        {
            let sz = json!(hl_core::px::wire(sz));
            info["origSz"] = sz.clone();
            info["sz"] = sz;
        }
        for last in finals.iter().filter(|last| last.oid == 0) {
            self.bot_refusal_kept(&last.cloid);
        }
    }

    /// What the `orderUpdates` feed says about the answer to an order: a refusal the exchange's own word has told, or
    /// is about to tell, is not told again.
    fn bot_order_update(
        &mut self,
        bot: Option<u32>,
        cloid: &Cloid,
        info: &Value,
        result: &ExecResult,
    ) {
        if matches!(result, ExecResult::Rejected { .. }) && !self.bot_refusal_first(cloid) {
            return;
        }
        self.bot_update(bot, info, result, false);
    }

    /// What the `orderUpdates` feed says about an answer.
    fn bot_update(&mut self, bot: Option<u32>, info: &Value, result: &ExecResult, cancel: bool) {
        let status = match (cancel, result) {
            (false, ExecResult::Resting { .. }) => "open",
            (false, ExecResult::Filled { .. }) => "filled",
            (false, ExecResult::Rejected { .. }) => "rejected",
            (true, ExecResult::Canceled | ExecResult::Resting { .. }) => "canceled",
            _ => return,
        };
        let Some(bot) = bot else {
            return;
        };
        let mut order = info.clone();
        if let ExecResult::Resting { oid } | ExecResult::Filled { oid, .. } = result {
            if order.get("oid").is_none() {
                order["oid"] = json!(oid);
            }
        }
        if let ExecResult::Filled { total_sz, .. } = result {
            if let Some(all) = decimal(&order["origSz"]) {
                order["sz"] = json!(hl_core::px::wire((all - *total_sz).max(Decimal::ZERO)));
            }
        }
        self.bot_say(bot, order, status);
    }

    /// An answer of the exchange (or the simulator) to something a bot sent.
    pub(super) fn bot_answer(&mut self, req_id: u64, result: &ExecResult) {
        let lost = self.bot_answer_lost(result);
        self.bot_resize_answer(req_id, result, lost);
        self.bot_wall_answer(req_id, result);
        let Some((group, slot, what)) = self.bots.waits.remove(&req_id) else {
            self.bot_doubt_answer(req_id, result);
            return;
        };
        let why = match result {
            ExecResult::Rejected { message, .. } => message.as_str(),
            _ => "",
        };
        let bot = self.bots.groups.get(&group).map(|g| g.bot);
        match what {
            Slot::Order { info, sent, .. } if lost => {
                self.bot_doubt(req_id, vec![(info, sent)]);
                self.bot_fill_slot(group, slot, super::bot_doubt_desk::unknown_status(why));
            }
            Slot::Tpsl { legs } if lost => {
                for at in 0..legs.len() {
                    let said = super::bot_doubt_desk::unknown_status(why);
                    self.bot_fill_slot(group, slot + at, said);
                }
                let legs = legs.into_iter().map(|(_, info, sent)| (info, sent));
                self.bot_doubt(req_id, legs.collect());
            }
            Slot::Order {
                user_cloid,
                info,
                sent,
            } => {
                self.bot_order_update(bot, &sent.cloid, &info, result);
                self.bot_fill_slot(group, slot, order_status(user_cloid, result));
                self.bot_after_place(req_id, &info, result);
            }
            Slot::Exit { exit, close, .. } => self.bot_exit_answer(exit, req_id, close, result),
            Slot::Leftover { .. } => self.bot_leftover_answer(req_id, result),
            Slot::Cancel {
                info,
                mut target,
                tries,
            } => {
                if let Some(g) = self.bots.groups.get_mut(&group) {
                    g.tries = g.tries.max(tries);
                }
                // Refused while the order still rests (the exchange under load, a transport
                // error): the cancel goes again. An order that is gone is not asked for twice.
                // One the desk replaced with a smaller one in that moment rests under its new id.
                let refused = matches!(result, ExecResult::Rejected { .. });
                let rests =
                    self.bot_orders_named(bot.unwrap_or_default(), [json!(target.oid)].iter());
                target.oid = self.bot_oid_now(target.oid, &rests);
                if refused && tries < CANCEL_TRIES && rests.iter().any(|o| o.oid == target.oid) {
                    let wait = CANCEL_RETRY_MS[(tries as usize - 1).min(CANCEL_RETRY_MS.len() - 1)];
                    self.bots.recancels.push(Recancel {
                        due_ms: now_ms() + wait,
                        group,
                        slot,
                        info,
                        target,
                        tries,
                    });
                    return;
                }
                self.bot_update(bot, &info, result, true);
                let value = match result {
                    ExecResult::Canceled | ExecResult::Resting { .. } => json!("success"),
                    _ if lost => status_error(format!(
                        "unknown: the exchange's answer to the cancel was lost ({why}) - check orderStatus by cloid"
                    )),
                    ExecResult::Rejected { message, .. } => status_error(message.clone()),
                    _ => status_error("the exchange answered in a way the desk cannot map"),
                };
                self.bot_fill_slot(group, slot, value);
            }
            Slot::Entry {
                user_cloid,
                info,
                cloid,
                children,
            } => {
                self.bot_order_update(bot, &cloid, &info, result);
                let word = match result {
                    ExecResult::Resting { .. } => Some("waitingForFill"),
                    ExecResult::Filled { .. } => Some("waitingForTrigger"),
                    _ => None,
                };
                match word {
                    Some(_) => {
                        if let Some(held) = self.bots.held.get_mut(&cloid) {
                            held.answered_ms = Some(now_ms());
                        }
                    }
                    None => {
                        self.bots.held.remove(&cloid);
                    }
                }
                self.bot_fill_slot(group, slot, order_status(user_cloid, result));
                self.bot_after_place(req_id, &info, result);
                for at in 1..=children {
                    let value = match word {
                        Some(word) => json!(word),
                        None => status_error(
                            "the entry was not placed: its stop and target are not placed either",
                        ),
                    };
                    self.bot_fill_slot(group, slot + at, value);
                }
            }
            Slot::Tpsl { legs } => {
                let entry = legs.first().map(|(_, info, _)| info.clone());
                let results: Vec<ExecResult> = match result {
                    ExecResult::Batch(each) => each.clone(),
                    one => vec![one.clone(); legs.len()],
                };
                let entry_filled = matches!(results.first(), Some(ExecResult::Filled { .. }));
                for (at, (user_cloid, info, sent)) in legs.into_iter().enumerate() {
                    let one = results.get(at).cloned().unwrap_or_else(|| {
                        ExecResult::rejected("the exchange gave no status for this order")
                    });
                    let value = if at == 0 {
                        self.bot_order_update(bot, &sent.cloid, &info, &one);
                        order_status(user_cloid, &one)
                    } else if matches!(one, ExecResult::Resting { .. }) {
                        json!(if entry_filled {
                            "waitingForTrigger"
                        } else {
                            "waitingForFill"
                        })
                    } else {
                        if matches!(one, ExecResult::Rejected { .. }) {
                            self.bots.safety.triggers.remove(&sent.cloid);
                        }
                        order_status(user_cloid, &one)
                    };
                    self.bot_fill_slot(group, slot + at, value);
                }
                if let (Some(info), Some(one)) = (entry, results.first()) {
                    self.bot_after_place(req_id, &info, one);
                }
            }
        }
    }

    /// What no answer came for in 30 s is `unknown`: never "not placed", never sent again.
    pub(super) fn bot_expire(&mut self, now: u64) {
        let late: Vec<u64> = self
            .bots
            .groups
            .iter()
            .filter(|(_, g)| now.saturating_sub(g.started_ms) >= UNKNOWN_AFTER_MS)
            .map(|(id, _)| *id)
            .collect();
        for group in late {
            let slots: Vec<(u64, usize)> = self
                .bots
                .waits
                .iter()
                .filter(|(_, (g, _, _))| *g == group)
                .map(|(req, (_, slot, _))| (*req, *slot))
                .collect();
            for (req, slot) in slots {
                let what = self.bots.waits.remove(&req).map(|(_, _, what)| what);
                // a group of a stop and a target is one request with an answer for each of its orders
                let told = match &what {
                    Some(Slot::Tpsl { legs }) => legs.len(),
                    Some(Slot::Entry { children, .. }) => 1 + children,
                    _ => 1,
                };
                if let Some(Slot::Entry { cloid, .. }) = &what {
                    // whether it rests or filled the desk's own book says from now: its children wait for no answer
                    if let Some(held) = self.bots.held.get_mut(cloid) {
                        held.answered_ms = Some(now);
                    }
                }
                let legs = match what {
                    Some(Slot::Order { info, sent, .. }) => vec![(info, sent)],
                    Some(Slot::Tpsl { legs }) => legs
                        .into_iter()
                        .map(|(_, info, sent)| (info, sent))
                        .collect(),
                    _ => Vec::new(),
                };
                let mut chasers = Vec::new();
                if self.exec_mode == ExecMode::Live && !legs.is_empty() {
                    // the exchange is asked: the order stays in the limits, and a cancel that waits for it goes out
                    // if it rests, however late (it is answered now)
                    self.bot_doubt(req, legs);
                    if let Some(all) = self.bots.after_place.get(&req) {
                        chasers = all.clone();
                    }
                } else {
                    // (PAPER: the simulator does answer, and the order counts in the limits until it has. After a jump
                    // of the clock it was set free with its answer unread, and the next one had its room)
                    chasers = self.bots.after_place.remove(&req).unwrap_or(chasers);
                }
                for (g, s, _, _) in chasers {
                    self.bot_fill_slot(
                        g,
                        s,
                        status_error("unknown: the order this cancel is for was not answered in 30 s - check orderStatus by cloid"),
                    );
                }
                for at in slot..slot + told {
                    self.bot_fill_slot(
                        group,
                        at,
                        status_error("unknown: no answer in 30 s - check orderStatus by cloid; KERF does not send it again"),
                    );
                }
            }
        }
    }
}

/// What `/info` of the SDK asks about the account: the desk answers it from its own state, for any
/// `user` the bot names (the bot's account is the desk's account). The rest of `/info` is public
/// data and goes to Hyperliquid through the desk's own client.
const OWN_QUERIES: &[&str] = &[
    "clearinghouseState",
    "spotClearinghouseState",
    "openOrders",
    "frontendOpenOrders",
    "orderStatus",
    "userFills",
    "userFillsByTime",
    "userFunding",
    "userRateLimit",
];

pub(super) fn num(x: f64) -> String {
    if x.is_finite() {
        let text = format!("{x:.8}");
        let text = text.trim_end_matches('0').trim_end_matches('.');
        if text.is_empty() || text == "-" {
            "0".into()
        } else {
            text.to_string()
        }
    } else {
        "0".into()
    }
}

impl Core {
    /// What the bot sees as the account's own cloid on an order: the one it gave, when it gave one.
    pub(super) fn bot_cloid_shown(&self, cloid: Option<Cloid>) -> Option<String> {
        let c = cloid?;
        Some(match self.bots.cloids.get(&c) {
            Some((_, Some(user))) => user.to_hex(),
            _ => c.to_hex(),
        })
    }

    pub(super) fn bot_order_json(&self, o: &OrderView) -> Value {
        let mut v = json!({
            "coin": o.coin,
            "side": if o.is_buy { "B" } else { "A" },
            "limitPx": o.px,
            "sz": o.sz,
            "oid": o.oid,
            "timestamp": o.t_ms,
            "origSz": o.orig_sz,
            "reduceOnly": o.reduce_only,
            "isTrigger": o.trigger_px.is_some(),
            "triggerPx": o.trigger_px.clone().unwrap_or_else(|| "0.0".into()),
            "triggerCondition": o.trigger_px.as_deref().map_or_else(
                || "N/A".into(),
                |px| trigger_condition(o.is_buy, o.tpsl.as_deref() == Some("tp"), px),
            ),
            "orderType": self.bot_order_type(o),
            "tif": self.bot_tif(o),
            "children": [],
            "isPositionTpsl": false,
        });
        v["cloid"] = json!(self.bot_cloid_shown(o.cloid));
        v
    }

    /// A resting order's `tif`: a trigger has none; an order whose kind the desk does not remember rests as a Gtc does.
    fn bot_tif(&self, o: &OrderView) -> Option<String> {
        if o.trigger_px.is_some() {
            return None;
        }
        self.bot_kind(o.cloid)
            .and_then(|kind| kind.tif.clone())
            .or_else(|| Some("Gtc".into()))
    }

    /// An order as the questions about it tell it (`orderStatus`, `historicalOrders`): the fields Hyperliquid has there
    /// and the streams have not, from what the desk wrote down of the order `sent`.
    pub(super) fn bot_order_whole(
        &self,
        mut order: Value,
        sent: Option<Cloid>,
        status: &str,
    ) -> Value {
        let kind = self.bot_kind(sent).cloned();
        let trigger = kind.as_ref().and_then(|k| k.trigger.clone());
        // a trigger that fired is a trigger no more: it went on as an order of its own
        let fired = trigger.is_some() && matches!(status, "triggered" | "filled");
        let is_buy = order["side"] == "B";
        let (condition, trigger_px) = match &trigger {
            Some(_) if fired => ("Triggered".to_string(), "0.0".to_string()),
            Some((target, px, _)) => (trigger_condition(is_buy, *target, px), px.clone()),
            None => ("N/A".into(), "0.0".into()),
        };
        let reduce = kind.as_ref().is_some_and(|k| k.reduce);
        let tif = match &trigger {
            Some(_) => fired.then(|| "Gtc".to_string()),
            // a trigger told by its own row, whose sending is not known here: it has none, as on the exchange
            None if order["isTrigger"] == true => None,
            None => kind.and_then(|k| k.tif).or_else(|| Some("Gtc".into())),
        };
        let whole = json!({
            "triggerCondition": condition,
            "isTrigger": trigger.is_some() && !fired,
            "triggerPx": trigger_px,
            "children": [],
            "isPositionTpsl": false,
            "reduceOnly": reduce,
            "orderType": order_type(trigger.map(|(target, _, limit)| (target, limit))),
            "tif": tif,
            "cloid": null,
        });
        if let (Some(fields), Some(whole)) = (order.as_object_mut(), whole.as_object()) {
            for (key, value) in whole {
                if fields.get(key).is_none_or(Value::is_null) {
                    fields.insert(key.clone(), value.clone());
                }
            }
        }
        order
    }

    pub(super) fn bot_account_value(&self) -> f64 {
        match self.exec_mode {
            ExecMode::Live => self.account_value.unwrap_or(0.0),
            ExecMode::Paper => {
                let pnl: f64 = self.positions_view().iter().filter_map(|p| p.upnl).sum();
                PAPER_ACCOUNT_USD + pnl
            }
        }
    }

    /// What a bot is told of the account: its own positions, orders, fills and funding.
    pub(super) fn bot_own_info(&self, grant: &BotGrant, kind: &str, body: &Value) -> Value {
        let now = now_ms();
        let bot = grant.id;
        let own = |c: Option<Cloid>| c.and_then(|c| self.bot_owner(&c)) == Some(bot);
        match kind {
            "clearinghouseState" => {
                let mut positions = self.bot_positions(bot);
                let capital = grant.limits.capital_usd;
                let whole = if capital > 0.0 {
                    // a market without a price counts by what its position was opened at, or by what is counted of it:
                    // one of them made the result of every other one nothing
                    let of = |(coin, row): (&str, &crate::bot_ledger::Row)| {
                        let day = row.day_pnl(self.bot_mark(coin));
                        let day = day.or_else(|| row.day_pnl(row.entry?));
                        row.earned + day.unwrap_or(0.0)
                    };
                    let rows = self.bots.accounts.book.rows(bot);
                    capital + rows.map(of).sum::<f64>()
                } else {
                    self.bot_account_value()
                };
                // each dex of HIP-3 is an account of its own: what stands there is told by a question that names it
                let named = dex_of(body);
                let there = |p: &PositionView| p.margin_used.unwrap_or(0.0) + p.upnl.unwrap_or(0.0);
                let value = match named {
                    None => whole,
                    Some("") => {
                        // a bot with a capital of its own has no other money on those dexes
                        let there_all = if capital > 0.0 {
                            positions.clone()
                        } else {
                            self.positions_view()
                        };
                        let away: f64 = there_all
                            .iter()
                            .filter(|p| p.coin.contains(':'))
                            .map(there)
                            .sum();
                        whole - away
                    }
                    Some(dex) => positions
                        .iter()
                        .filter(|p| on_dex(&p.coin, Some(dex)))
                        .map(there)
                        .sum(),
                };
                positions.retain(|p| on_dex(&p.coin, named));
                let ntl: f64 = positions
                    .iter()
                    .filter_map(|p| p.notional)
                    .map(f64::abs)
                    .sum();
                let used: f64 = positions.iter().filter_map(|p| p.margin_used).sum();
                // (24.12.2026, checked on 26 accounts of the exchange) the raw USD is the account without its positions at
                // their marks, and an isolated position is an account of its own inside it
                let signed = |p: &PositionView| {
                    let ntl = p.notional.unwrap_or(0.0).abs();
                    if p.szi.starts_with('-') {
                        -ntl
                    } else {
                        ntl
                    }
                };
                let isolated: Vec<&PositionView> = positions
                    .iter()
                    .filter(|p| p.cross == Some(false))
                    .collect();
                let summary = |value: f64, less: &[&PositionView]| {
                    let raw = value - positions.iter().map(signed).sum::<f64>()
                        + less.iter().map(|p| signed(p)).sum::<f64>();
                    let there: f64 = less.iter().filter_map(|p| p.notional).map(f64::abs).sum();
                    let margin: f64 = less.iter().filter_map(|p| p.margin_used).sum();
                    json!({
                        "accountValue": num(value),
                        "totalNtlPos": num((ntl - there).max(0.0)),
                        "totalRawUsd": num(raw),
                        "totalMarginUsed": num((used - margin).max(0.0)),
                    })
                };
                let apart: f64 = isolated.iter().filter_map(|p| p.margin_used).sum();
                let (whole_account, cross_account) =
                    (summary(value, &[]), summary(value - apart, &isolated));
                let most = |p: &PositionView| {
                    let listed = self.universe.get(&p.coin).map(|m| m.max_leverage);
                    listed.filter(|m| *m > 0).or(p.leverage).unwrap_or(1).max(1)
                };
                let maintenance: f64 = positions
                    .iter()
                    .filter(|p| p.cross != Some(false))
                    .map(|p| p.notional.unwrap_or(0.0).abs() / (2.0 * f64::from(most(p))))
                    .sum();
                let assets: Vec<Value> = positions
                    .iter()
                    .map(|p| {
                        json!({ "type": "oneWay", "position": {
                            "coin": p.coin,
                            "szi": p.szi,
                            "entryPx": num(p.entry_px),
                            "positionValue": num(p.notional.unwrap_or(0.0).abs()),
                            "unrealizedPnl": num(p.upnl.unwrap_or(0.0)),
                            "returnOnEquity": num(self.bot_return_on_equity(p)),
                            "liquidationPx": p.liquidation_px.map(num),
                            "marginUsed": num(p.margin_used.unwrap_or(0.0)),
                            "maxLeverage": most(p),
                            "leverage": if p.cross == Some(false) {
                                json!({ "type": "isolated", "value": p.leverage.unwrap_or(1),
                                    "rawUsd": num(p.margin_used.unwrap_or(0.0) - signed(p)) })
                            } else {
                                json!({ "type": "cross", "value": p.leverage.unwrap_or(1) })
                            },
                            "cumFunding": self.bot_cum_funding(bot, &p.coin),
                        }})
                    })
                    .collect();
                json!({
                    "marginSummary": whole_account,
                    "crossMarginSummary": cross_account,
                    "crossMaintenanceMarginUsed": num(maintenance),
                    "withdrawable": num((value - used).max(0.0)),
                    "assetPositions": assets,
                    "time": now,
                })
            }
            "spotClearinghouseState" => self.bot_spot_state(),
            "openOrders" | "frontendOpenOrders" => Value::Array(
                self.bot_orders_of(bot)
                    .iter()
                    .map(|o| self.bot_order_json(o))
                    .filter(|o| on_dex(o["coin"].as_str().unwrap_or(""), dex_of(body)))
                    .collect(),
            ),
            "orderStatus" => {
                let wanted = body.get("oid");
                let rest = self.bot_orders_of(bot);
                // an order the desk made smaller answers to the id it had before as well
                let by_id = wanted
                    .and_then(Value::as_u64)
                    .map(|oid| self.bot_oid_now(oid, &rest));
                let open = rest.into_iter().find(|o| match wanted {
                    Some(Value::Number(_)) => by_id == Some(o.oid),
                    Some(Value::String(s)) => Cloid::from_hex(s).is_some_and(|w| {
                        o.cloid.is_some_and(|c| {
                            c == w || self.bots.cloids.get(&c).is_some_and(|(_, u)| *u == Some(w))
                        })
                    }),
                    _ => false,
                });
                match open {
                    Some(o) => json!({ "status": "order", "order": {
                        "order": self.bot_order_json(&o), "status": "open", "statusTimestamp": o.t_ms } }),
                    None => {
                        // how it ended, when the desk heard it: a canceled order was placed
                        if let Some(ended) = self.bot_ended_status(bot, wanted) {
                            return ended;
                        }
                        let filled = match wanted {
                            Some(Value::Number(n)) => self.fill_journal.iter().find(|f| {
                                Some(f.oid) == n.as_u64() && f.oid != 0 && own(f.hl.cloid)
                            }),
                            // by the cloid the bot gave: an order that filled is not "unknown"
                            Some(Value::String(s)) => Cloid::from_hex(s).and_then(|w| {
                                self.fill_journal.iter().rev().find(|f| {
                                    own(f.hl.cloid)
                                        && f.hl.cloid.is_some_and(|c| {
                                            c == w
                                                || self
                                                    .bots
                                                    .cloids
                                                    .get(&c)
                                                    .is_some_and(|(_, u)| *u == Some(w))
                                        })
                                })
                            }),
                            _ => None,
                        };
                        match filled {
                            Some(f) => {
                                let whole = match f.oid {
                                    0 => f.sz,
                                    oid => self.bot_filled_whole(bot, oid),
                                };
                                let order = json!({ "coin": f.coin, "side": if f.is_buy { "B" } else { "A" },
                                    "limitPx": num(f.px), "sz": "0.0", "oid": f.oid, "timestamp": f.t_ms,
                                    "origSz": num(whole), "cloid": self.bot_cloid_shown(f.hl.cloid) });
                                json!({ "status": "order", "order": {
                                    "order": self.bot_order_whole(order, f.hl.cloid, "filled"),
                                    "status": "filled", "statusTimestamp": f.t_ms } })
                            }
                            None => self
                                .bot_past_status(bot, wanted)
                                .unwrap_or_else(|| json!({ "status": "unknownOid" })),
                        }
                    }
                }
            }
            // `userFills` is newest first, `userFillsByTime` oldest first (as Hyperliquid answers)
            "userFills" | "userFillsByTime" => {
                let start = body.get("startTime").and_then(Value::as_u64).unwrap_or(0);
                let end = body
                    .get("endTime")
                    .and_then(Value::as_u64)
                    .unwrap_or(u64::MAX);
                let mut rows = self.bot_past_rows(bot, start, end);
                rows.extend(
                    self.fill_journal
                        .iter()
                        .filter(|f| f.t_ms >= start && f.t_ms <= end && own(f.hl.cloid))
                        .map(|f| self.bot_fill_row(f)),
                );
                if kind == "userFills" {
                    rows.reverse();
                }
                Value::Array(rows)
            }
            // the bot's part of the account's funding payments, as the desk's funding history holds them
            "userFunding" => {
                let start = body.get("startTime").and_then(Value::as_u64).unwrap_or(0);
                let end = body
                    .get("endTime")
                    .and_then(Value::as_u64)
                    .unwrap_or(u64::MAX);
                Value::Array(
                    self.bots
                        .accounts
                        .fundings
                        .iter()
                        .filter(|(b, p)| *b == bot && p.time >= start && p.time <= end)
                        .map(|(_, p)| p)
                        .map(|p| {
                            let mut delta = funding_row(p);
                            delta["type"] = json!("funding");
                            if let Some(fields) = delta.as_object_mut() {
                                fields.remove("time");
                            }
                            json!({ "time": p.time, "hash": NO_HASH, "delta": delta })
                        })
                        .collect(),
                )
            }
            _ => {
                let (traded, used, cap) = match self.exec_mode {
                    ExecMode::Paper => self.bot_paper_requests(),
                    ExecMode::Live => (
                        self.limiter.cum_vlm().unwrap_or(0.0),
                        self.rate_used.unwrap_or(0),
                        self.rate_cap.unwrap_or(0),
                    ),
                };
                json!({ "cumVlm": num(traded), "nRequestsUsed": used, "nRequestsCap": cap, "nRequestsSurplus": 0 })
            }
        }
    }

    /// What the position made on the margin it was opened with.
    fn bot_return_on_equity(&self, p: &PositionView) -> f64 {
        let size: f64 = p.szi.parse().unwrap_or(0.0);
        let margin = size.abs() * p.entry_px / f64::from(p.leverage.unwrap_or(1).max(1));
        if margin > 0.0 {
            p.upnl.unwrap_or(0.0) / margin
        } else {
            0.0
        }
    }

    /// The funding of the bot's position as Hyperliquid counts it: what was paid is positive, what came in negative.
    /// The desk counts it since the bot last stood flat, and all of what it holds of the bot's payments there.
    fn bot_cum_funding(&self, bot: u32, coin: &str) -> Value {
        let since = |t: u64| -> f64 {
            let paid = self.bots.accounts.fundings.iter();
            let paid = paid.filter(|(b, p)| *b == bot && p.coin == coin && p.time >= t);
            // (0.0 - x: no "-0" of nothing paid)
            0.0 - paid.map(|(_, p)| to_f64(p.usdc)).sum::<f64>()
        };
        let row = self.bots.accounts.book.row(bot, coin);
        let (opened, changed) = row.map_or((0, 0), |r| (r.opened_ms(), r.changed_ms()));
        json!({ "allTime": num(since(0)), "sinceOpen": num(since(opened)), "sinceChange": num(since(changed)) })
    }

    /// An earlier `metaAndAssetCtxs` with what the desk hears now: prices, funding, open interest, volume, the premium and
    /// the impact prices of every market (the last two as the desk keeps them from the stream; null when it has none, as the
    /// exchange says null). `None` when the stream is silent or a listed market is not in it.
    pub(super) fn bot_live_ctxs(&self, mut answer: Value, now: u64) -> Option<Value> {
        if now.saturating_sub(self.last_dex_ctx_ms) > STALE_SILENT_MS {
            return None;
        }
        let names: Vec<(String, bool)> = answer[0]["universe"]
            .as_array()?
            .iter()
            .filter_map(|m| Some((m["name"].as_str()?.to_string(), m["isDelisted"] == true)))
            .collect();
        let rows = answer.get_mut(1)?.as_array_mut()?;
        if rows.len() != names.len() {
            return None;
        }
        for ((name, delisted), row) in names.iter().zip(rows) {
            if *delisted {
                continue;
            }
            // a market of the desk the stream has said nothing of yet keeps the copy's row; one the desk does not know: no answer
            let Some(ctx) = self.universe.get(name)?.ctx else {
                continue;
            };
            let fields = row.as_object_mut()?;
            for (field, value) in [
                ("markPx", json!(num(ctx.mark_px))),
                ("oraclePx", json!(num(ctx.oracle_px))),
                ("midPx", json!(ctx.mid_px.map(num))),
                ("funding", json!(num(ctx.funding))),
                ("openInterest", json!(num(ctx.open_interest))),
                ("dayNtlVlm", json!(num(ctx.day_ntl_vlm))),
                ("prevDayPx", json!(num(ctx.prev_day_px))),
                ("premium", json!(ctx.premium.map(num))),
                (
                    "impactPxs",
                    match (ctx.impact_bid, ctx.impact_ask) {
                        (Some(bid), Some(ask)) => json!([num(bid), num(ask)]),
                        _ => Value::Null,
                    },
                ),
            ] {
                fields.insert(field.into(), value);
            }
        }
        Some(answer)
    }

    /// An `info` request of a bot: its own account from the desk's state, the rest from Hyperliquid.
    pub(super) fn bot_info(&mut self, grant: BotGrant, mut body: Value, reply: Reply) {
        let kind = body
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if let Err(e) = self.bot_gate(&grant) {
            let _ = reply.send(Err(e));
            return;
        }
        self.bot_kept_seen(&grant);
        // what the gateway reads for a socket is no word of the bot
        let by_gateway = body
            .as_object_mut()
            .is_some_and(|fields| fields.remove("kerfGateway").is_some());
        if !by_gateway {
            self.bot_heard(grant.id, now_ms());
        }
        if kind == "kerfHeld" {
            let _ = reply.send(self.bot_held_view(grant.id, now_ms()));
            return;
        }
        if kind == "kerfIntent" || kind == "kerfIntents" {
            let view = self.bot_works_info(grant.id, &kind, &body);
            let _ = reply.send(Ok(view));
            return;
        }
        if kind == "kerfBudget" {
            let view = self.bot_budget_view(&grant, now_ms());
            let _ = reply.send(Ok(view));
            return;
        }
        if kind == "kerfLimits" {
            let view = self.bot_limits_view(&grant, now_ms());
            let _ = reply.send(Ok(view));
            return;
        }
        // the page's view of a bot: its limits and what it holds, when it was last heard, what it paid
        if kind == "kerfState" {
            let now = now_ms();
            let mut view = self.bot_limits_view(&grant, now);
            view["heard_ms"] = json!(self.bot_last_heard(grant.id));
            view["now_ms"] = json!(now);
            let orders = self.bot_exit_orders(grant.id, &[]);
            view["open_orders"] = json!(orders.len());
            // its fills in LIVE while its first orders are held to $50; null once they are not
            view["run_in_fills"] = json!(self.bot_run_in(&grant));
            // what keeps it in this world, in the words a refused move says
            view["held"] = self.bot_held_view(grant.id, now).unwrap_or(Value::Null);
            // what the bot has resting, for the Orders in flight view
            view["orders"] = json!(orders
                .iter()
                .filter(|o| o.trigger_px.is_none())
                .take(200)
                .map(|o| json!({ "oid": o.oid, "coin": o.coin, "buy": o.is_buy, "px": o.px, "sz": o.sz, "t_ms": o.t_ms }))
                .collect::<Vec<_>>());
            view["paused"] = json!(self.ext_flags.is_paused());
            // the session's cost in all, with its maker and taker parts inside (the Bots screen reads costs.maker and costs.taker)
            let costs = self.bot_costs(grant.id);
            let mut all = costs["all"].clone();
            all["maker"] = costs["maker"].clone();
            all["taker"] = costs["taker"].clone();
            view["costs"] = all;
            view["flow"] = json!(self.bots.wall.flow.pulses(grant.id));
            view["spark"] = json!(self.bots.wall.flow.spark(grant.id, now));
            view["events"] = json!(self
                .bots
                .events
                .get(&grant.id)
                .map(|e| e.iter().rev().take(50).collect::<Vec<_>>())
                .unwrap_or_default());
            let _ = reply.send(Ok(view));
            return;
        }
        let own = matches!(kind.as_str(), "kerfReceipts" | "kerfCosts" | "kerfCost")
            || OWN_QUERIES.contains(&kind.as_str());
        // (RC7) the page's own reads of KERF's records (the Bots screen's receipts and costs) are what the desk holds now: they
        // do not wait for the account's orders to be read, or every poll of a second window stood 10 s in that queue
        let page_read = by_gateway && kind.starts_with("kerf");
        if own && !page_read && !self.bot_ready() {
            self.bot_early(bot_memory_desk::Early::Info { grant, body }, reply);
            return;
        }
        // KERF's own reads: the receipts of the bot's fills (newest first) and what they cost
        if kind == "kerfReceipts" {
            let limit = body
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(100)
                .min(2_000) as usize;
            let rows: Vec<Value> = self
                .fill_journal
                .iter()
                .rev()
                .filter(|f| self.bot_of_fill(f) == Some(grant.id))
                .map(|f| self.bot_receipt(f))
                .chain(self.bot_past_receipts(grant.id))
                .take(limit)
                .collect();
            let _ = reply.send(Ok(Value::Array(rows)));
            return;
        }
        if kind == "kerfCost" {
            let answer = self
                .bot_cost_table(&grant, &body, now_ms())
                .unwrap_or_else(|e| json!({ "status": "err", "response": e }));
            let _ = reply.send(Ok(answer));
            return;
        }
        if kind == "kerfCosts" {
            if body["format"] == "csv" {
                let _ = reply.send(Ok(json!({ "csv": self.bots.costs.csv(grant.id) })));
                return;
            }
            let by = body["by"].as_str();
            if let Some(by) = by.filter(|b| !matches!(*b, "way" | "coin" | "hour" | "size")) {
                let _ = reply.send(Ok(json!({ "status": "err", "response": format!("by is way, coin, hour or size, not {by}") })));
                return;
            }
            let mut costs = self.bot_costs(grant.id);
            costs["day"] = self.bot_day(grant.id);
            let orders = self.bots.costs.view(grant.id, by);
            costs["line"] = json!(super::bot_costs_desk::line(
                &orders["orders"],
                costs["all"]["markout_30s_bps"].as_f64()
            ));
            for key in ["orders", "open", "by", "rows"] {
                if !orders[key].is_null() {
                    costs[key] = orders[key].clone();
                }
            }
            let _ = reply.send(Ok(costs));
            return;
        }
        if OWN_QUERIES.contains(&kind.as_str()) {
            let reply = if kind == "orderStatus" {
                match self.bot_doubt_ask(&grant, &body, reply, now_ms()) {
                    Some(reply) => reply,
                    None => return,
                }
            } else {
                reply
            };
            let answer = self.bot_own_info(&grant, &kind, &body);
            let reply = if answer["status"] == "unknownOid" {
                self.bot_ask_order(grant.id, &body, reply)
            } else {
                Some(reply)
            };
            if let Some(reply) = reply {
                let _ = reply.send(Ok(answer));
            }
            return;
        }
        if Core::bot_names_account(&kind, &body) {
            self.bot_account_info(grant.id, &kind, body, reply);
            return;
        }
        // REPLAY: the market is the tape's
        if let Some(tape) = crate::replay_tape::active() {
            use crate::replay_tape::Answer;
            match tape.info(&kind, &body, now_ms()) {
                Answer::Now(answer) => {
                    let _ = reply.send(Ok(answer));
                    return;
                }
                Answer::No(why) => {
                    let _ = reply.send(Err(format!("{}{why}", crate::core::NOT_SERVED)));
                    return;
                }
                Answer::Before(earlier) => {
                    let client = self.client.clone();
                    tokio::spawn(async move {
                        let rows = client
                            .info::<Value>(earlier)
                            .await
                            .map_err(|e| e.to_string());
                        let _ = reply.send(rows.map(|rows| tape.candles_with(rows, &body)));
                    });
                    return;
                }
                Answer::Pass => {}
            }
        }
        // What changes slowly is answered from the desk's copy, with no weight on the address: the
        // lists of markets and dexes (a library loading its markets asks them all at its start) for
        // ten minutes, the prices with them only while the copy is a second old at most.
        if let Some(answer) = self.bot_kept(&kind, &body) {
            let _ = reply.send(Ok(answer));
            return;
        }
        // (owner 20.12, RC7 «A») the book and the prices from the desk's shared socket, in the REST format, with no weight
        // (only when the desk reads the exchange itself: against a mock exchange the socket is not its market)
        let ws_url =
            (self.client.host_key() == self.network.api_url()).then(|| self.network.ws_url());
        // A market the desk has not read of the exchange is asked by REST only: on the socket the exchange cuts the
        // connection, which is every bot's, on a name it does not have.
        let coin = match kind.as_str() {
            "candleSnapshot" => body["req"]["coin"].as_str(),
            _ => body["coin"].as_str(),
        };
        let ws_url = ws_url
            .filter(|_| kind == "allMids" || coin.is_some_and(|c| self.universe.get(c).is_some()));
        if matches!(kind.as_str(), "l2Book" | "allMids") {
            if let Some(answer) =
                ws_url.and_then(|url| crate::bot_stream::answer(url, &body, now_ms()))
            {
                crate::bot_stream::note(
                    grant.id,
                    crate::bot_stream::Route::Stream,
                    &kind,
                    now_ms(),
                );
                let _ = reply.send(Ok(answer));
                return;
            }
        }
        // (RC7 «A») the funding history from the desk's copy while no hour was paid since it was read
        let funding_sent = (kind == "fundingHistory").then(now_ms);
        if kind == "fundingHistory" {
            let host = self.client.host_key();
            if let Some(rows) = super::bot_funding::cached(&host, &body, now_ms()) {
                crate::bot_stream::note(
                    grant.id,
                    crate::bot_stream::Route::Stream,
                    &kind,
                    now_ms(),
                );
                let _ = reply.send(Ok(rows));
                return;
            }
        }
        // (owner 20.12) candles from the desk's copy of the bots' candles: from the exchange only the missing tail, counted
        // before it goes; one read of a market and interval at a time
        if kind == "candleSnapshot" {
            let host = self.client.host_key();
            // (RC7 «A») the tail of the history from the socket's candle stream, when it is whole since the last read
            let live = ws_url.and_then(|url| crate::bot_stream::candles(url, &body, now_ms()));
            match super::bot_candles::plan(&host, &body, now_ms(), live) {
                Some(super::bot_candles::Plan::Cached(rows)) => {
                    crate::bot_stream::note(
                        grant.id,
                        crate::bot_stream::Route::Stream,
                        &kind,
                        now_ms(),
                    );
                    let _ = reply.send(Ok(rows));
                    return;
                }
                Some(super::bot_candles::Plan::Fetch { weight, .. }) => {
                    // (owner 21.12) the same read on its way (a library that gave up waiting asks again): this one waits
                    // for it and is answered from the copy it fills, not counted in the bots' share a second time
                    if super::bot_candles::in_flight(&host, &body) {
                        crate::bot_stream::note(
                            grant.id,
                            crate::bot_stream::Route::Stream,
                            &kind,
                            now_ms(),
                        );
                        let client = self.client.clone();
                        tokio::spawn(async move {
                            let (answer, _) =
                                super::bot_candles::fetch_and_answer(client, host, body).await;
                            let _ = reply.send(answer);
                        });
                        return;
                    }
                    // (RC7 «B») a read endpoint of the person's, while its minute has room: no weight on the address
                    if let Some(endpoint) =
                        crate::read_endpoints::pick(&kind, &body, weight, now_ms())
                    {
                        let client = self.client.clone();
                        let bot = grant.id;
                        tokio::spawn(async move {
                            let (answer, _) = super::bot_candles::fetch_and_answer_via(
                                client,
                                host,
                                body,
                                Some((endpoint, bot)),
                            )
                            .await;
                            let _ = reply.send(answer);
                        });
                        return;
                    }
                    let limit = self.bot_read_limit(grant.id, weight, now_ms());
                    if let Some(retry_ms) = self.client.read_room(weight, limit) {
                        let _ = reply.send(Err(self.bot_budget_mark(grant.id, retry_ms, limit)));
                        return;
                    }
                    let spent = self
                        .bots
                        .asks
                        .note_bot_weight(now_ms(), grant.id, weight, &kind);
                    crate::bot_stream::note(
                        grant.id,
                        crate::bot_stream::Route::Rest,
                        &kind,
                        now_ms(),
                    );
                    let client = self.client.clone();
                    tokio::spawn(async move {
                        let (answer, cost) =
                            super::bot_candles::fetch_and_answer(client, host, body).await;
                        // (owner 20.12, broker (a)) the bot's share holds what the read cost
                        if let Some(cost) = cost {
                            spent.store(cost, std::sync::atomic::Ordering::Relaxed);
                        }
                        let _ = reply.send(answer);
                    });
                    return;
                }
                None => {}
            }
        }
        // The same read already on its way for another bot (or this one): its answer serves both.
        let host = self.client.host_key();
        let Some(reply) = shared_read::join(&host, &body, reply) else {
            return;
        };
        // A bot's reads draw on the address's allowance, which the pages and the exits share: they
        // may spend this share of it; past it the bot is told when to come back, not banned.
        let weight = hl_core::client::ip_weight::weight_of("/info", &body);
        // (RC7 «B») after the socket, a read endpoint of the person's while its minute has room and it answers this kind;
        // one that fails sends the read on to Hyperliquid (through the address's own door) and is not asked it for a while
        if let Some(endpoint) = crate::read_endpoints::pick(&kind, &body, weight, now_ms()) {
            let client = self.client.clone();
            let bot = grant.id;
            tokio::spawn(async move {
                let answer = match endpoint.info(&body).await {
                    Ok(answer) => {
                        crate::bot_stream::note(
                            bot,
                            crate::bot_stream::Route::Endpoint,
                            &kind,
                            hl_core::now_ms(),
                        );
                        Ok(answer)
                    }
                    Err(why) => {
                        endpoint.failed(&kind, &why, hl_core::now_ms());
                        crate::bot_stream::note(
                            bot,
                            crate::bot_stream::Route::Rest,
                            &kind,
                            hl_core::now_ms(),
                        );
                        client
                            .info::<Value>(body.clone())
                            .await
                            .map_err(|e| e.to_string())
                    }
                };
                shared_read::answer(&host, &body, reply, answer);
            });
            return;
        }
        let share = hl_core::client::ip_weight::cap() * BOT_READ_SHARE_PCT / 100;
        if self.client.read_room(weight, share).is_some() {
            // past the share: what the desk knows itself comes before the bot's start is spent on it
            // (the lists of markets were served from the copy above)
            let last = match kind.as_str() {
                "metaAndAssetCtxs" => self
                    .client
                    .kept(&body, CTXS_KEPT_MS)
                    .and_then(|answer| self.bot_live_ctxs(answer, now_ms())),
                _ => None,
            };
            if let Some(answer) = last {
                shared_read::answer(&host, &body, reply, Ok(answer));
                return;
            }
        }
        let limit = self.bot_read_limit(grant.id, weight, now_ms());
        // the same read already on its way (the desk's own, at its start) costs nothing more: no budget to ask
        let free = self.client.on_its_way(&body);
        if let Some(retry_ms) = self.client.read_room(weight, limit).filter(|_| !free) {
            let mark = self.bot_budget_mark(grant.id, retry_ms, limit);
            shared_read::answer(&host, &body, reply, Err(mark));
            return;
        }
        let spent = (!free).then(|| {
            self.bots
                .asks
                .note_bot_weight(now_ms(), grant.id, weight, &kind)
        });
        if !free {
            crate::bot_stream::note(grant.id, crate::bot_stream::Route::Rest, &kind, now_ms());
        }
        let client = self.client.clone();
        tokio::spawn(async move {
            let answer = client
                .info::<Value>(body.clone())
                .await
                .map_err(|e| e.to_string());
            if let Some(spent) = &spent {
                super::bot_asks_desk::settle_bot_weight(spent, &body, &answer);
            }
            if let (Some(sent), Ok(rows)) = (funding_sent, &answer) {
                super::bot_funding::keep(&host, &body, sent, rows);
            }
            shared_read::answer(&host, &body, reply, answer);
        });
    }

    /// The desk's copy of a read that changes slowly, when it may serve a bot ([`shared_read`]).
    fn bot_kept(&self, kind: &str, body: &Value) -> Option<Value> {
        match kind {
            "meta" | "spotMeta" | "perpDexs" => {
                self.client.kept(body, CTXS_KEPT_MS).or_else(|| {
                    // the list of markets is the first half of the copy with their prices
                    let with = if kind == "meta" {
                        "metaAndAssetCtxs"
                    } else if kind == "spotMeta" {
                        "spotMetaAndAssetCtxs"
                    } else {
                        return None;
                    };
                    let mut asked = body.clone();
                    asked["type"] = json!(with);
                    let both = self.client.kept(&asked, CTXS_KEPT_MS)?;
                    both.get(0).filter(|m| m.is_object()).cloned()
                })
            }
            "exchangeStatus" => self.client.kept(body, 60_000),
            // the list of markets from the copy, what moves (prices, funding, open interest, volume, premium, impact
            // prices) from the exchange's own stream when its last frame is the current one: no read of the exchange for
            // a library loading its markets or asking its tickers every few seconds (CCXT's fetch_ticker is this read)
            "metaAndAssetCtxs" => self.client.kept(body, FRESH_KEPT_MS).or_else(|| {
                let now = now_ms();
                if now.saturating_sub(self.last_dex_ctx_ms) > STREAM_FRESH_MS {
                    return None;
                }
                let copy = self.client.kept(body, CTXS_KEPT_MS)?;
                self.bot_live_ctxs(copy, now)
            }),
            "spotMetaAndAssetCtxs" | "allMids" => self.client.kept(body, FRESH_KEPT_MS),
            _ => None,
        }
    }
}

/// How old a copy of the prices (`metaAndAssetCtxs`, `spotMetaAndAssetCtxs`, `allMids`) may be to serve a bot.
const FRESH_KEPT_MS: u64 = 1_000;
/// The contexts' stream (`pac`) of the exchange pushes about every five seconds: its last frame within this is the
/// current one (its diffs leave out what did not move, frames come 5-10 s apart), as fresh as a bot on the exchange's own socket has it (RC7, 20.12; the owner's rule was a copy of 1 s).
const STREAM_FRESH_MS: u64 = 15_000;

/// One read of a kind the desk keeps ([`hl_core::client::kept`]) on its way for several bots: the
/// first goes out, the rest wait for its answer. Ten bots loading their markets at the start of
/// the desk cost the address one read of each list.
mod shared_read {
    use super::Reply;
    use serde_json::Value;
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock, PoisonError};

    fn waiting() -> &'static Mutex<HashMap<String, Vec<Reply>>> {
        static WAITING: OnceLock<Mutex<HashMap<String, Vec<Reply>>>> = OnceLock::new();
        WAITING.get_or_init(Default::default)
    }

    /// The same read the desk keeps a copy of, told apart: host, kind and dex.
    fn key(host: &str, body: &Value) -> Option<String> {
        let kind = body.get("type")?.as_str()?;
        if !hl_core::client::kept::KINDS.contains(&kind) {
            return None;
        }
        let dex = body.get("dex").and_then(Value::as_str).unwrap_or("");
        Some(format!("{host}|{kind}|{dex}"))
    }

    /// `None`: the same read is on its way, the reply waits for it. Back: this read goes out.
    pub(super) fn join(host: &str, body: &Value, reply: Reply) -> Option<Reply> {
        let Some(key) = key(host, body) else {
            return Some(reply);
        };
        let mut all = waiting().lock().unwrap_or_else(PoisonError::into_inner);
        match all.get_mut(&key) {
            Some(others) => {
                others.push(reply);
                None
            }
            None => {
                all.insert(key, Vec::new());
                Some(reply)
            }
        }
    }

    /// The answer to this read and to every one that waited for it.
    pub(super) fn answer(host: &str, body: &Value, reply: Reply, answer: Result<Value, String>) {
        let others = key(host, body)
            .and_then(|key| {
                waiting()
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .remove(&key)
            })
            .unwrap_or_default();
        for other in others {
            let _ = other.send(answer.clone());
        }
        let _ = reply.send(answer);
    }
}

/// The dex a question names, as Hyperliquid reads it: none is the main one (`""`); `None` for `ALL_DEXES`.
fn dex_of(body: &Value) -> Option<&str> {
    let dex = body.get("dex").and_then(Value::as_str).unwrap_or("");
    (dex != "ALL_DEXES").then_some(dex)
}

/// Is the market of this dex? The main one has the spot pairs too.
fn on_dex(coin: &str, dex: Option<&str>) -> bool {
    dex.is_none_or(|dex| coin.split_once(':').map_or("", |(d, _)| d) == dex)
}

/// What PAPER pretends to hold for a bot's `clearinghouseState` (the desk's tasks use the same).
const PAPER_ACCOUNT_USD: f64 = 100_000.0;

#[cfg(test)]
#[path = "core_bot_limits_tests.rs"]
mod limits_tests;
