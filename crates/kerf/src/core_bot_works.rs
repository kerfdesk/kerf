// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a bot asks KERF to carry out for it: `smart_maker` (one order that rests at the best price and follows it) and
//! `slice` (a large order in two-minute pieces). The engines are the desk's own. A work is the bot's from its first order
//! to its last fill: every order it sends is written down as the bot's before it leaves, so the bot's position, money,
//! receipts and exits need no rule of their own, after a restart either.
//!
//! The limits of the token see a work as one order of its whole size: what has not filled yet counts as if it would.

use super::bot_wall_desk::{Fills, Wanted};
use super::bots_desk::number;
use super::*;
use crate::bot_memory::Order;
use crate::bot_wall::{Ask, Limits};
use crate::bots::BotGrant;
use hl_engines::passive_twap::SliceMode;
use serde_json::{json, Value};

/// The leg number of the entry a work has in the ledger of the limits: no engine has it.
const RESERVE_LEG: u8 = 0xFE;
/// A work that ended is kept this long for `kerfIntent` and for the same request sent again.
const KEEP_MS: u64 = 24 * 60 * 60 * 1_000;
const MAX_KEPT: usize = 500;
/// The works of one bot at a time.
const MAX_OPEN: usize = 20;
/// After its deadline a work that takes has this long to fill; then it is over.
const TAKE_MS: u64 = 10_000;
const LOOK_EVERY_MS: u64 = 250;

type Reply = tokio::sync::oneshot::Sender<Result<Value, String>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    SmartMaker,
    Slice,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::SmartMaker => "smart_maker",
            Kind::Slice => "slice",
        }
    }

    fn keys(self) -> &'static [&'static str] {
        match self {
            Kind::SmartMaker => &[
                "limit_px",
                "deadline_s",
                "on_deadline",
                "sl_pct",
                "tp_pct",
                "reduce_only",
            ],
            Kind::Slice => &["duration_s", "min_px", "max_px", "end"],
        }
    }
}

const COMMON: [&str; 8] = [
    "type",
    "intent",
    "client_id",
    "coin",
    "a",
    "side",
    "size",
    "usd",
];

struct Work {
    bot: u32,
    id: u32,
    kind: Kind,
    client_id: String,
    body: Value,
    coin: String,
    is_buy: bool,
    reduce_only: bool,
    total: Decimal,
    mid: Option<f64>,
    limit_px: Option<Decimal>,
    /// the limits it was last judged by: smaller ones are judged when they come, a price that only moved is not
    limits: Limits,
    max_order_usd: f64,
    /// why the desk ended it, when a limit of now did
    ended_by: Option<String>,
    deadline_ms: Option<u64>,
    take: bool,
    taking: bool,
    started_ms: u64,
    filled: Decimal,
    notional: f64,
    maker_usd: f64,
    fee: f64,
    kerf_fee: f64,
    fills: u32,
    state: String,
    reason: String,
    held: bool,
    ended_ms: Option<u64>,
}

#[derive(Default)]
pub(crate) struct Works {
    all: Vec<Work>,
    /// the engines' orders of works: the limits count the work, not them
    pub(super) cloids: crate::noted::NotedSet<Cloid>,
    looked_ms: u64,
}

impl Works {
    pub(super) fn holds(&self, cloid: &Cloid) -> bool {
        self.cloids.contains(cloid)
    }

    /// The entry in the ledger of the limits that stands for a whole work.
    pub(super) fn reserves(&self, cloid: &Cloid) -> bool {
        self.all.iter().any(|w| reserve(w.id) == *cloid)
    }

    /// The next tick looks at the works, however soon after the last look it comes.
    pub(super) fn look_now(&mut self) {
        self.looked_ms = 0;
    }

    /// Whether PAUSE BOTS, or a limit of its bot, holds this engine.
    pub(super) fn held(&self, id: u32) -> bool {
        self.all.iter().any(|w| w.id == id && w.held)
    }
}

fn err(text: impl Into<String>) -> Value {
    json!({ "status": "err", "response": text.into() })
}

fn reserve(id: u32) -> Cloid {
    make_cloid(id, RESERVE_LEG, 0)
}

fn positive(action: &Value, key: &str) -> Result<Option<Decimal>, String> {
    match action.get(key) {
        None | Some(Value::Null) => Ok(None),
        found => number(found, key).and_then(|n| {
            if n > Decimal::ZERO {
                Ok(Some(n))
            } else {
                Err(format!("{key} is a number above zero"))
            }
        }),
    }
}

fn word(action: &Value, key: &str, words: [&str; 2]) -> Result<bool, String> {
    match action.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::String(w)) if w == words[0] => Ok(false),
        Some(Value::String(w)) if w == words[1] => Ok(true),
        _ => Err(format!("{key} is `{}` or `{}`", words[0], words[1])),
    }
}

impl Core {
    /// `{"type":"kerfIntent","intent":"smart_maker"|"slice","client_id":...}`.
    pub(super) fn bot_work(
        &mut self,
        grant: &BotGrant,
        action: &Value,
        cap_usd: f64,
        reply: Reply,
        now: u64,
    ) {
        let answer = match self.bot_work_start(grant, action, cap_usd, now) {
            Ok(view) => {
                json!({ "status": "ok", "response": { "type": "kerfIntent", "data": view } })
            }
            Err(e) => err(e),
        };
        let _ = reply.send(Ok(answer));
    }

    fn bot_work_start(
        &mut self,
        grant: &BotGrant,
        action: &Value,
        cap_usd: f64,
        now: u64,
    ) -> Result<Value, String> {
        let mut body = action.clone();
        if let Some(fields) = body.as_object_mut() {
            fields.remove("kerfWaitedMs");
            fields.remove("expiresAfter");
        }
        let kind = match body["intent"].as_str() {
            Some("smart_maker") => Kind::SmartMaker,
            Some("slice") => Kind::Slice,
            _ => return Err("intent is `smart_maker` or `slice`".into()),
        };
        let known = |k: &str| COMMON.contains(&k) || kind.keys().contains(&k);
        if let Some(k) = body
            .as_object()
            .and_then(|f| f.keys().find(|k| !known(k.as_str())))
        {
            return Err(format!(
                "{} has no parameter `{k}`: nothing was started",
                kind.name()
            ));
        }
        let client_id = body["client_id"]
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty() && id.len() <= 64)
            .ok_or("client_id is a text of your own, up to 64 characters: the same one again is the same work")?
            .to_string();
        if let Some(w) = self
            .bots
            .works
            .all
            .iter()
            .find(|w| w.bot == grant.id && w.client_id == client_id)
        {
            if w.body != body {
                return Err(format!(
                    "client_id {client_id} was used for a different intent"
                ));
            }
            let mut view = self.bot_work_view(w);
            view["deduplicated"] = json!(true);
            return Ok(view);
        }
        let open = |w: &&Work| w.bot == grant.id && w.ended_ms.is_none();
        if self.bots.works.all.iter().filter(open).count() >= MAX_OPEN {
            return Err(format!(
                "{MAX_OPEN} intents of this bot are at work already"
            ));
        }

        let market = match (body["a"].as_u64(), body["coin"].as_str()) {
            (Some(a), None) => self
                .universe
                .markets
                .iter()
                .find(|m| u64::from(m.asset_id) == a),
            (None, Some(coin)) => self.universe.get(coin),
            _ => return Err("name the market once: `coin` or its asset number `a`".into()),
        }
        .ok_or("no such market")?;
        let (coin, spot, sz_decimals) = (market.coin.clone(), market.is_spot(), market.sz_decimals);
        if !grant.coin_allowed(&coin) {
            self.bots.wall.refuse(grant.id, "markets");
            return Err(format!(
                "limit markets: {coin} is not in the markets of this bot"
            ));
        }
        let is_buy = match body["side"].as_str() {
            Some("buy") => true,
            Some("sell") => false,
            _ => return Err("side is `buy` or `sell`".into()),
        };
        let reduce_only = match body.get("reduce_only") {
            None | Some(Value::Null) => false,
            Some(v) => v.as_bool().ok_or("reduce_only is true or false")?,
        };
        if spot && reduce_only {
            return Err("a spot order cannot be reduce-only".into());
        }
        if !reduce_only && self.bot_removed(grant.id) {
            return Err(super::bots_desk::REMOVED.into());
        }
        if !reduce_only && self.bots.quitting {
            return Err("KERF is closing: nothing new is sent".into());
        }
        if let Some(why) = self.bot_market_refusal(grant, &coin, reduce_only) {
            return Err(why);
        }
        if !reduce_only && (self.ext_flags.is_paused() || grant.kept.pause_all) {
            return Err(format!(
                "{BOTS_PAUSED}: PAUSE BOTS holds the bots, no new order until RESUME BOTS"
            ));
        }
        self.bot_warm(&coin, now);
        self.require_fresh(&coin, now)?;
        let mid = self.mid_of(&coin).ok_or("no price of this market yet")?;
        let total = match (positive(&body, "size")?, positive(&body, "usd")?) {
            (Some(size), None) => px::round_sz(size, sz_decimals),
            (None, Some(usd)) => hl_engines::size_for_usd(to_f64(usd), mid, sz_decimals),
            _ => return Err("give the size once: `size` (coins) or `usd`".into()),
        };
        if total <= Decimal::ZERO {
            return Err(format!(
                "Order has zero size: {coin} is traded with {sz_decimals} digits after the point, and nothing is left of this size"
            ));
        }
        if !reduce_only {
            let usd = self.market_usd(&coin, to_f64(total), Written::market(is_buy, Some(mid)));
            self.bot_order_cap(grant, cap_usd, usd, "intent")?;
        }
        if reduce_only {
            if let Some(text) =
                self.bot_reduce_refusal(grant, &coin, is_buy, total, Fills::AtOnce, now)
            {
                self.bots.wall.refuse(grant.id, "reduce_only");
                return Err(format!("limit reduce_only: {text}"));
            }
        } else {
            let rests = json!({ "limit": { "tif": "Alo" } });
            let wanted = Wanted {
                coin: &coin,
                spot,
                is_buy,
                sz: total,
                px: px::from_f64(mid),
                kind: &rests,
            };
            self.bot_wall_check(grant, &wanted, now)?;
        }

        // the settings of the intent
        let (request, limit_px, deadline_ms, take) = match kind {
            Kind::SmartMaker => {
                let limit_px = positive(&body, "limit_px")?;
                let deadline = positive(&body, "deadline_s")?.map(to_f64);
                if deadline.is_some_and(|s| !(1.0..=86_400.0).contains(&s)) {
                    return Err("deadline_s is between 1 and 86400".into());
                }
                let take = word(&body, "on_deadline", ["cancel", "take"])?;
                if take && deadline.is_none() {
                    return Err("on_deadline `take` needs deadline_s".into());
                }
                let pct = |k: &str| positive(&body, k).map(|p| p.map(to_f64));
                let (stop_pct, tp_pct) = (pct("sl_pct")?, pct("tp_pct")?);
                let stop = (stop_pct.is_some() || tp_pct.is_some()).then(|| BracketConfig {
                    stop_pct,
                    stop_px: None,
                    tp_pct,
                    tp_px: None,
                    tp_ladder: Vec::new(),
                });
                let params = ChaseParams {
                    coin: coin.clone(),
                    is_buy,
                    usd: None,
                    size: Some(to_f64(total)),
                    offset_ticks: 0,
                    max_chase_bps: default_max_chase(),
                    slice_usd: None,
                    reduce_only,
                    min_requote_ms: None,
                    shield_enabled: Some(false),
                    exchange_stop: stop,
                    stealth: false,
                    split: false,
                    zero_overfill: false,
                    toxicity: None,
                    urgency: None,
                    join_best: false,
                    from_bot: true,
                    limit_px,
                };
                let until = deadline.map(|s| now + (s * 1_000.0) as u64);
                (ApiRequest::ChaseStart(params), limit_px, until, take)
            }
            Kind::Slice => {
                let duration = positive(&body, "duration_s")?.ok_or("slice needs duration_s")?;
                let (low, high) = (positive(&body, "min_px")?, positive(&body, "max_px")?);
                if matches!((low, high), (Some(l), Some(h)) if l >= h) {
                    return Err("min_px is below max_px".into());
                }
                let (near, far) = if is_buy { (high, low) } else { (low, high) };
                let params = TwapParams {
                    coin: coin.clone(),
                    is_buy,
                    usd: None,
                    size: Some(to_f64(total)),
                    duration_min: to_f64(duration) / 60.0,
                    slice_interval_s: None,
                    randomize: false,
                    price_guard: near.map(to_f64),
                    mode: SliceMode::Carry,
                    max_spread_bps: None,
                    split: false,
                    offset_ticks: 0,
                    max_chase_bps: default_max_chase(),
                    shield_enabled: None,
                    exchange_stop: None,
                    adaptive: None,
                    far_px: far,
                    leave_rest: word(&body, "end", ["take", "cancel"])?,
                };
                (ApiRequest::TwapStart(params), near, None, false)
            }
        };
        if !self
            .bots
            .memory
            .note_request(grant.id, &format!("intent:{client_id}"), now)
        {
            return Err(format!("client_id {client_id} was started before KERF was restarted, and that work ended with it: look at your fills and use a new id"));
        }

        // the engine sends its first order while it starts: its number is the bot's before that
        let id = self.next_engine_id;
        let mark = self.bot_mark(&coin);
        self.bots.works.all.push(Work {
            bot: grant.id,
            id,
            kind,
            client_id,
            body,
            coin: coin.clone(),
            is_buy,
            reduce_only,
            total,
            mid: Some(mid),
            limit_px,
            limits: grant.limits.clone(),
            max_order_usd: grant.max_order_usd,
            ended_by: None,
            deadline_ms,
            take,
            taking: false,
            started_ms: now,
            filled: Decimal::ZERO,
            notional: 0.0,
            maker_usd: 0.0,
            fee: 0.0,
            kerf_fee: 0.0,
            fills: 0,
            state: "working".into(),
            reason: String::new(),
            held: false,
            ended_ms: None,
        });
        if !reduce_only {
            let ask = Ask {
                bot: grant.id,
                coin: &coin,
                is_buy,
                sz: total,
                mark,
                reached: None,
            };
            // no request has this number: the entry stays until the work says it is over
            self.bots
                .wall
                .sent(reserve(id), u64::MAX - u64::from(id), &ask, now);
        }
        if let Err(e) = self.on_api(request) {
            self.bots.works.all.retain(|w| w.id != id);
            self.bots.wall.forget(&reserve(id));
            return Err(e);
        }
        let view = self
            .bots
            .works
            .all
            .iter()
            .find(|w| w.id == id)
            .map(|w| self.bot_work_view(w))
            .unwrap_or_default();
        let way = match kind {
            Kind::SmartMaker => super::bot_costs_desk::Way::SmartMaker,
            Kind::Slice => super::bot_costs_desk::Way::Slice,
        };
        let m0 = self.books.get(&coin).and_then(|b| b.mid());
        let est_bps = self.bot_estimate_bps(&coin, is_buy, total, way, now);
        let new = super::bot_costs_desk::New {
            bot: grant.id,
            coin: &coin,
            way,
            is_buy,
            sz: to_f64(total),
            m0,
            now,
            est_bps,
        };
        self.bots.costs.sent(reserve(id), new);
        self.bot_work_event(id, "accepted");
        Ok(view)
    }

    fn bot_work_view(&self, w: &Work) -> Value {
        let filled = to_f64(w.filled);
        json!({
            "id": format!("work-{}", w.id),
            "client_id": w.client_id,
            "intent": w.kind.name(),
            "coin": w.coin,
            "side": if w.is_buy { "buy" } else { "sell" },
            "reduce_only": w.reduce_only,
            "state": w.state,
            "reason": w.reason,
            "size": px::wire(w.total),
            "filled_sz": px::wire(w.filled),
            "filled_usd": w.notional,
            "avg_px": (filled > 0.0).then(|| w.notional / filled),
            "fills": w.fills,
            "maker_usd": w.maker_usd,
            "fee_usd": w.fee,
            "fee_kerf_usd": w.kerf_fee,
            "started_ms": w.started_ms,
            "deadline_ms": w.deadline_ms,
            "ended_ms": w.ended_ms,
        })
    }

    fn bot_work_event(&mut self, id: u32, what: &str) {
        let Some(w) = self.bots.works.all.iter().find(|w| w.id == id) else {
            return;
        };
        let bot = w.bot;
        let mut event = self.bot_work_view(w);
        event["event"] = json!("intent");
        event["what"] = json!(what);
        self.bot_event(bot, &event);
    }

    /// `/info {"type":"kerfIntent","id"|"client_id"}`, and `kerfIntents` for all of them, newest first.
    pub(super) fn bot_works_info(&self, bot: u32, kind: &str, body: &Value) -> Value {
        let mut own = self.bots.works.all.iter().rev().filter(|w| w.bot == bot);
        if kind == "kerfIntents" {
            return own.map(|w| self.bot_work_view(w)).collect();
        }
        own.find(|w| Self::bot_work_named(w, body))
            .map_or(json!({ "status": "unknown" }), |w| self.bot_work_view(w))
    }

    fn bot_work_named(w: &Work, body: &Value) -> bool {
        body["client_id"].as_str() == Some(w.client_id.as_str())
            || body["id"].as_str() == Some(format!("work-{}", w.id).as_str())
    }

    /// `{"type":"kerfIntentCancel","id"|"client_id"}`: what filled stays, the rest is not traded.
    pub(super) fn bot_work_cancel(&mut self, bot: u32, action: &Value, reply: Reply) {
        let found = self
            .bots
            .works
            .all
            .iter()
            .find(|w| w.bot == bot && Self::bot_work_named(w, action))
            .map(|w| (w.id, w.ended_ms.is_some()));
        let answer = match found {
            None => err("no such intent of this bot"),
            Some((_, true)) => err("this intent has already ended"),
            Some((id, false)) => {
                self.bot_work_stop(id);
                let view = self.bot_works_info(bot, "kerfIntent", action);
                json!({ "status": "ok", "response": { "type": "kerfIntent", "data": view } })
            }
        };
        let _ = reply.send(Ok(answer));
    }

    fn bot_work_stop(&mut self, id: u32) {
        let kind = self
            .bots
            .works
            .all
            .iter()
            .find(|w| w.id == id)
            .map(|w| w.kind);
        let _ = match kind {
            Some(Kind::SmartMaker) => self.on_api(ApiRequest::ChaseCancel { id }),
            Some(Kind::Slice) => self.on_api(ApiRequest::TwapCancel { id }),
            None => return,
        };
    }

    /// The works of a bot end before its orders are taken off: an engine would put them back.
    /// `keep_closing`: the ones that only close, and the stops of the others, go on.
    pub(super) fn bot_works_stop(
        &mut self,
        bot: u32,
        coins: &[String],
        keep_closing: bool,
        now: u64,
    ) {
        let ids: Vec<(u32, bool)> = self
            .bots
            .works
            .all
            .iter()
            .filter(|w| {
                w.bot == bot
                    && (coins.is_empty() || coins.iter().any(|c| c.eq_ignore_ascii_case(&w.coin)))
            })
            .filter(|w| !(keep_closing && w.reduce_only))
            .map(|w| (w.id, w.ended_ms.is_none()))
            .collect();
        for (id, open) in ids {
            if open {
                self.bot_work_stop(id);
            }
            if !keep_closing {
                let commands = self
                    .brackets
                    .get_mut(&id)
                    .map(|b| b.disarm(now))
                    .unwrap_or_default();
                self.run_cmds(Owner::Bracket(id), commands);
            }
        }
    }

    /// The bot's works that are not over, in words: "smart_maker on ETH (client_id mm-1)".
    pub(super) fn bot_works_named(&self, bot: u32) -> Vec<String> {
        self.bots
            .works
            .all
            .iter()
            .filter(|w| w.bot == bot)
            .filter(|w| self.bot_work_engine(w).is_some_and(|(_, _, over)| !over))
            .map(|w| {
                format!(
                    "{} on {} (client_id {})",
                    w.kind.name(),
                    self.display_name(&w.coin),
                    w.client_id
                )
            })
            .collect()
    }

    /// A bot that trades in another world now has nothing at work in this one.
    fn bot_works_of_the_gone(&mut self) {
        let mode = self.bot_world();
        let gone: Vec<u32> = match self.bots.watch.roster.lock() {
            Ok(all) => all
                .iter()
                .filter(|g| g.mode != mode)
                .map(|g| g.id)
                .collect(),
            Err(_) => return,
        };
        let theirs: Vec<u32> = self
            .bots
            .works
            .all
            .iter()
            .filter(|w| w.ended_ms.is_none() && gone.contains(&w.bot))
            .map(|w| w.id)
            .collect();
        for id in theirs {
            self.bot_work_stop(id);
        }
    }

    /// Whether an engine of the bot still works there.
    pub(super) fn bot_works_open(&self, bot: u32, coins: &[String], keep_closing: bool) -> bool {
        self.bots.works.all.iter().any(|w| {
            w.bot == bot
                && (coins.is_empty() || coins.iter().any(|c| c.eq_ignore_ascii_case(&w.coin)))
                && !(keep_closing && w.reduce_only)
                && self.bot_work_engine(w).is_some_and(|(_, _, over)| !over)
        })
    }

    /// The bots with an engine at work on this market.
    pub(super) fn bot_works_on(&self, coin: &str) -> Vec<u32> {
        let works = self.bots.works.all.iter();
        works
            .filter(|w| w.coin == coin && w.ended_ms.is_none())
            .filter(|w| self.bot_work_engine(w).is_some_and(|(_, _, over)| !over))
            .map(|w| w.bot)
            .collect()
    }

    /// The markets where an engine of a bot that only closes is at work: (bot, market).
    pub(super) fn bot_works_closing(&self) -> Vec<(u32, String)> {
        let works = self.bots.works.all.iter();
        works
            .filter(|w| w.reduce_only && w.ended_ms.is_none())
            .filter(|w| self.bot_work_engine(w).is_some_and(|(_, _, over)| !over))
            .map(|w| (w.bot, w.coin.clone()))
            .collect()
    }

    /// (state, its reason, whether it is over)
    fn bot_work_engine(&self, w: &Work) -> Option<(String, String, bool)> {
        match w.kind {
            Kind::SmartMaker => {
                let chase = self.chases.get(&w.id)?;
                let s = chase.snapshot();
                Some((s.phase.to_string(), s.reason, chase.is_terminal()))
            }
            Kind::Slice => {
                let twap = self.twaps.get(&w.id)?;
                let s = twap.snapshot();
                let why = s.pause_reason.map(str::to_string).unwrap_or(s.reason);
                Some((s.phase.to_string(), why, twap.is_terminal()))
            }
        }
    }

    /// An order is about to leave: one of a work's engine (or of its stop) is the bot's from here on.
    pub(super) fn bot_work_order(&mut self, cmd: &ExecCmd) {
        if self.bots.works.all.is_empty() {
            return;
        }
        let cloids: Vec<Cloid> = match cmd {
            ExecCmd::Place { cloid, .. }
            | ExecCmd::Modify { cloid, .. }
            | ExecCmd::ModifyTrigger { cloid, .. }
            | ExecCmd::PlaceTrigger { cloid, .. } => vec![*cloid],
            ExecCmd::PlaceBatch { orders, .. } => orders.iter().map(|o| o.cloid).collect(),
            ExecCmd::PlaceTpsl {
                entry, children, ..
            } => std::iter::once(entry.cloid)
                .chain(children.iter().map(|c| c.cloid))
                .collect(),
            _ => return,
        };
        for cloid in cloids {
            if cloid_session(&cloid) != Some(hl_engines::current_cloid_session()) {
                continue;
            }
            let Some((bot, mid)) = parse_cloid(&cloid).and_then(|(engine, _, _)| {
                let w = self.bots.works.all.iter().find(|w| w.id == engine)?;
                Some((w.bot, w.mid))
            }) else {
                continue;
            };
            self.bots.works.cloids.insert(cloid);
            self.bots.cloids.insert(cloid, (bot, None));
            if let Some(mid) = mid {
                self.bots.decided.insert(cloid, mid);
            }
            if let ExecCmd::PlaceTrigger {
                tpsl, trigger_px, ..
            } = cmd
            {
                self.bot_note_trigger(cloid, *tpsl, *trigger_px);
            }
            let order = Order {
                cloid: cloid.to_hex(),
                bot,
                own: None,
                coin: cmd.coin().to_string(),
                mid,
                exit: false,
                builder: None,
                was: Vec::new(),
                kind: super::bots_desk::kind_of(cmd, false),
                t: now_ms(),
            };
            self.bot_keep_kind(cloid, order.kind.as_ref());
            // its number names it in this run; only a restart would not know it
            if let Err(e) = self.bots.memory.note_order(cloid, order) {
                tracing::warn!("the order of a bot's intent could not be written down: {e}");
            }
        }
    }

    /// A fill of a bot's order: counted to the work it came from.
    pub(super) fn bot_work_fill(&mut self, cloid: &Cloid, fill: &Fill) {
        if !self.bots.works.cloids.contains(cloid) {
            return;
        }
        let Some((engine, leg, _)) = parse_cloid(cloid) else {
            return;
        };
        // a stop or a target of the work closes: it is not a part of what was asked for
        if leg == bracket::LEG_SL || leg == bracket::LEG_TP {
            return;
        }
        let Some(w) = self.bots.works.all.iter_mut().find(|w| w.id == engine) else {
            return;
        };
        let usd = to_f64(fill.px) * to_f64(fill.sz);
        w.filled += fill.sz;
        w.notional += usd;
        w.fills += 1;
        w.fee += fill.fee.unwrap_or(0.0);
        w.kerf_fee += fill.builder_fee.unwrap_or(0.0);
        if !fill.crossed {
            w.maker_usd += usd;
        }
        self.bots.wall.filled(&reserve(engine), fill.sz);
        self.bots.costs.filled(&reserve(engine), fill);
    }

    pub(super) fn bot_works_tick(&mut self, now: u64) {
        if self.bots.works.all.is_empty()
            || now.saturating_sub(self.bots.works.looked_ms) < LOOK_EVERY_MS
        {
            return;
        }
        self.bots.works.looked_ms = now;
        self.bot_works_of_the_gone();
        let paused = self.ext_flags.is_paused();
        let open: Vec<u32> = self
            .bots
            .works
            .all
            .iter()
            .filter(|w| w.ended_ms.is_none())
            .map(|w| w.id)
            .collect();
        for id in open {
            self.bot_work_look(id, paused, now);
        }
        // an exit of the bot finds the stop of an ended work by these notes: they stay while it is at work
        let brackets = &self.brackets;
        let over =
            |w: &Work| w.ended_ms.is_some() && !brackets.get(&w.id).is_some_and(|b| b.is_active());
        let works = &mut self.bots.works;
        let mut many = works.all.len().saturating_sub(MAX_KEPT);
        works.all.retain(|w| {
            let old = w.ended_ms.is_some_and(|t| now.saturating_sub(t) >= KEEP_MS);
            let drop = (many > 0 || old) && over(w);
            many = many.saturating_sub(usize::from(drop));
            !drop
        });
    }

    fn bot_work_look(&mut self, id: u32, paused: bool, now: u64) {
        let Some(at) = self.bots.works.all.iter().position(|w| w.id == id) else {
            return;
        };
        let ruled = match self.bot_work_rule(&self.bots.works.all[at], paused, now) {
            Ok(ruled) => {
                if let (None, Some(grant)) =
                    (ruled, self.bot_grant_here(self.bots.works.all[at].bot))
                {
                    let w = &mut self.bots.works.all[at];
                    (w.limits, w.max_order_usd) = (grant.limits, grant.max_order_usd);
                }
                ruled
            }
            Err(why) => {
                self.bot_work_stop(id);
                self.bots.works.all[at].ended_by = Some(why);
                None
            }
        };
        // PAUSE BOTS pulls the quote of an order that opens; RESUME BOTS lets it go on
        let w = &mut self.bots.works.all[at];
        let hold = ruled.is_some();
        if w.held != hold {
            w.held = hold;
            let (coin, kind) = (w.coin.clone(), w.kind);
            let stop = hold || self.market_held(&coin);
            let (owner, commands) = match kind {
                Kind::SmartMaker => (
                    Owner::Chase(id),
                    self.chases
                        .get_mut(&id)
                        .map(|c| c.set_paused_because(stop, now, ruled.unwrap_or("PAUSE BOTS"))),
                ),
                Kind::Slice => (
                    Owner::Twap(id),
                    self.twaps
                        .get_mut(&id)
                        .map(|t| t.set_paused(&coin, stop, now)),
                ),
            };
            self.run_cmds(owner, commands.unwrap_or_default());
        }

        let w = &self.bots.works.all[at];
        if let Some(deadline) = w.deadline_ms.filter(|d| now >= *d) {
            // (what is held takes nothing either: it ends unfilled)
            let (take, taking, is_buy, limit) = (w.take, w.taking || hold, w.is_buy, w.limit_px);
            let bps = w.limits.max_price_bps;
            let mark = self.bot_mark(&w.coin);
            if !take || now >= deadline + TAKE_MS {
                self.bot_work_stop(id);
            } else if !taking {
                // no further than the bot's own price, nor than its token lets an order trade
                let way = if is_buy { 1.0 } else { -1.0 };
                let most =
                    (bps > 0.0 && mark > 0.0).then(|| px::from_f64(mark * (1.0 + way * bps / 1e4)));
                let bound = match (limit, most) {
                    (Some(a), Some(b)) if is_buy => Some(a.min(b)),
                    (Some(a), Some(b)) => Some(a.max(b)),
                    (a, b) => a.or(b),
                };
                if let Some(chase) = self.chases.get_mut(&id) {
                    chase.set_price_limit(bound);
                }
                // refused while the market has no fresh data: asked again at the next look
                if self.on_api(ApiRequest::ChaseTake { id }).is_ok() {
                    self.bots.works.all[at].taking = true;
                }
            }
        }

        let now_at = self.bot_work_engine(&self.bots.works.all[at]);
        let (state, reason, over) =
            now_at.unwrap_or(("done".into(), "the desk let it go".into(), true));
        let filled = if over {
            self.bot_work_filled(id)
        } else {
            Decimal::ZERO
        };
        let w = &mut self.bots.works.all[at];
        let news = w.state != state;
        (w.state, w.reason) = (state.clone(), w.ended_by.clone().unwrap_or(reason));
        if over {
            w.ended_ms = Some(now);
            self.bots.wall.over(&reserve(id), filled);
            self.bot_cost_end(&reserve(id), false);
            self.bot_work_event(id, "ended");
        } else if news {
            self.bot_work_event(id, &state);
        }
    }

    /// What the limits of now say of a work: it goes on (`Ok(None)`), it waits for as long as its bot may open nothing
    /// (`Ok(Some)`, why), or it ends (`Err`). An engine sends order after order for as long as a day, and a bot's own
    /// orders are judged as each is sent: a work of a removed bot, or one past a limit a person made smaller, went on
    /// to its end by the rights it was started with. A work that only closes always goes on.
    fn bot_work_rule(
        &self,
        w: &Work,
        paused: bool,
        now: u64,
    ) -> Result<Option<&'static str>, String> {
        if w.reduce_only || w.ended_by.is_some() {
            return Ok(None);
        }
        if self.bot_removed(w.bot) {
            return Err(super::bots_desk::REMOVED.into());
        }
        if self.bots.excess.ends_a_work(w.bot, &w.coin, w.is_buy) {
            return Err(format!(
                "limit max_position: the position on {} that this would have turned round was closed by something else, and with it done the bot would hold more than its limit",
                w.coin
            ));
        }
        let Some(grant) = self.bot_grant_here(w.bot) else {
            return Ok(paused.then_some("PAUSE BOTS"));
        };
        let limits = &grant.limits;
        if !grant.coin_allowed(&w.coin) {
            return Err(format!(
                "limit markets: {} was taken off the markets of this bot",
                w.coin
            ));
        }
        let smaller = |now: f64, then: f64| now > 0.0 && (then <= 0.0 || now < then);
        let position = smaller(limits.max_position_usd, w.limits.max_position_usd);
        let total = smaller(limits.max_total_usd, w.limits.max_total_usd);
        let order = smaller(grant.max_order_usd, w.max_order_usd);
        if position || total || order {
            let mark = self.bot_mark(&w.coin);
            let others = if total {
                self.bot_others_usd(w.bot, &w.coin).ok()
            } else {
                Some(0.0)
            };
            let (Some(others), true) = (others, mark > 0.0) else {
                return Ok(Some("no price to count its smaller limits by"));
            };
            let v = self.bot_v(w.bot, &w.coin);
            let (buys, sells) = self.bots.wall.working(w.bot, &w.coin);
            let side = if w.is_buy { v + buys } else { sells - v };
            let usd = |size: Decimal| to_f64(size) * mark;
            for (rule, asked, is, limit) in [
                ("max_position", position, usd(side), limits.max_position_usd),
                ("max_total", total, others + usd(side), limits.max_total_usd),
                (
                    "max_order",
                    order,
                    usd(w.total - w.filled),
                    grant.max_order_usd,
                ),
            ] {
                if asked && is > limit + 1e-6 {
                    return Err(format!(
                        "limit {rule}: a person made it ${limit:.2} while this intent was at work, and it comes to ${is:.2}"
                    ));
                }
            }
        }
        Ok(if paused || grant.kept.pause_all {
            Some("PAUSE BOTS")
        } else if !limits.open_at(now) {
            Some("outside the hours of its bot")
        } else if self.bot_account_refusal(&grant, &w.coin, now).is_some() {
            Some("its bot may open nothing now")
        } else if self.bot_market_refusal(&grant, &w.coin, false).is_some() {
            Some("its bot may open nothing on this market now")
        } else {
            None
        })
    }

    /// What the engine says it filled: a fill the desk has not heard of yet is in it.
    fn bot_work_filled(&self, id: u32) -> Decimal {
        let said = self
            .chases
            .get(&id)
            .map(|c| c.snapshot().filled_sz)
            .or_else(|| self.twaps.get(&id).map(|t| t.snapshot().filled_sz))
            .and_then(|sz| sz.parse().ok())
            .unwrap_or(Decimal::ZERO);
        self.bots
            .works
            .all
            .iter()
            .find(|w| w.id == id)
            .map_or(said, |w| w.filled.max(said))
    }
}
