// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk's no-code rules ([`hl_engines::rules`]): the book is kept in `kerf-rules.json`
//! (shared by both networks), evaluated on every tick against what the desk knows of each watched
//! market, and its actions carried out through the desk's own engines - an alert, a Smart Maker,
//! a close, the market's cancel, a pause - so every check of those paths applies (the HIP-3
//! Guard, stale data, the $10 minimum, reduce-only exits). The markets the enabled rules watch are
//! followed like the selected one. CANCEL ALL, FLATTEN ALL and the dead man's switch pause every
//! rule. Pushed as `{"t":"rules"}` when something changed, at most twice a second.

use super::*;
use hl_engines::ref_move::RefVenue;
use hl_engines::rules::{
    Action as RuleAction, ActionResult, Facts, Fire, Firing, MagnetFact, NewsFact, PrintFact, Rule,
    RuleBook, SavedRules, Side as RuleSide, LOG_KEPT, MAX_ACTIONS, MAX_RULES, MAX_RULE_COINS,
    MAX_TRIGGERS,
};

pub(super) const RULES_FILE: &str = "kerf-rules.json";
const RULES_SCHEMA: u32 = 1;
const PUSH_EVERY_MS: u64 = 500;

pub(super) struct RulesDesk {
    pub(super) book: RuleBook,
    dir: Option<std::path::PathBuf>,
    last_push_ms: u64,
    pushed_once: bool,
    /// the Shield's word and its leaders' lines as the page last heard them
    shield_said: String,
    pub(super) note: Option<String>,
    /// what the desk knew of each watched market at the last tick: the other triggers of a rule that
    /// reads a leading market are judged on it when a quote arrives between two ticks
    facts: HashMap<String, Facts>,
    /// when the quote that fired the rules being carried out reached the desk
    pub(super) react_from: Option<Instant>,
    /// the closes the rules sent whose outcome the log does not have yet
    closes: Vec<RuleClose>,
}

/// A position a rule is closing: the line of the log it belongs to, and what does the closing.
struct RuleClose {
    t_ms: u64,
    rule_id: String,
    /// the action's place in the fire
    index: usize,
    coin: String,
    by: CloseBy,
}

enum CloseBy {
    /// an order at market, by its request, and its size
    Order(u64, Decimal),
    /// a Smart Maker, by its number
    Maker(u32),
}

/// The digits of a price in threes: `60250.5` is `60,250.5`.
fn apart(px: &str) -> String {
    let (whole, rest) = px.split_at(px.find('.').unwrap_or(px.len()));
    let mut out = String::new();
    for (i, digit) in whole.chars().enumerate() {
        if i > 0 && (whole.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out + rest
}

impl RulesDesk {
    pub(super) fn in_memory() -> RulesDesk {
        RulesDesk {
            book: RuleBook::default(),
            dir: None,
            last_push_ms: 0,
            pushed_once: false,
            shield_said: String::new(),
            note: None,
            facts: HashMap::new(),
            react_from: None,
            closes: Vec::new(),
        }
    }

    /// A quote of a leading market: the rules that read it are judged now.
    /// `event_ms`: the venue's own time of the quote, when its stream carries one (Binance's
    /// futures `bookTicker`); the window of a `reference_move` trigger is then counted on it.
    pub(super) fn react(
        &mut self,
        venue: RefVenue,
        coin: &str,
        mid: f64,
        now: u64,
        event_ms: Option<u64>,
        live: bool,
    ) -> Vec<Firing> {
        let facts = &self.facts;
        self.book.on_reference_at(
            venue,
            coin,
            mid,
            now,
            event_ms,
            |market| facts.get(market),
            live,
        )
    }

    /// The rules of the config folder `dir`; a broken file or rule is left out and said once.
    pub(super) fn open(dir: std::path::PathBuf) -> RulesDesk {
        let path = dir.join(RULES_FILE);
        let (saved, mut notes) =
            match crate::schema::read_json::<SavedRules>(&path, RULES_SCHEMA, |_, data| Ok(data)) {
                crate::schema::Loaded::Missing => (SavedRules::default(), Vec::new()),
                crate::schema::Loaded::Read(saved) => (saved, Vec::new()),
                crate::schema::Loaded::SetAside(why) => (SavedRules::default(), vec![why]),
            };
        let (book, left_out) = RuleBook::restore(saved);
        notes.extend(left_out);
        RulesDesk {
            book,
            dir: Some(dir),
            last_push_ms: 0,
            pushed_once: false,
            shield_said: String::new(),
            note: (!notes.is_empty()).then(|| notes.join("; ")),
            facts: HashMap::new(),
            react_from: None,
            closes: Vec::new(),
        }
    }

    fn save(&self) -> Result<(), String> {
        let Some(dir) = &self.dir else {
            return Ok(());
        };
        crate::schema::write_json(&dir.join(RULES_FILE), RULES_SCHEMA, &self.book.saved())
            .map_err(|e| format!("the rules could not be saved: {e}"))
    }
}

impl Core {
    /// The markets the enabled rules watch (followed like the selected one).
    pub(super) fn rule_coins(&self) -> Vec<String> {
        if self.ui_muted {
            return Vec::new();
        }
        self.rule_book
            .book
            .coins()
            .into_iter()
            .filter(|c| self.universe.get(c).is_some())
            .collect()
    }

    /// What the desk knows of one market for the rules.
    fn rule_facts(&self, coin: &str, now: u64) -> Option<Facts> {
        let market = self.universe.get(coin)?;
        let mid = self.mid_of(coin);
        let book = self.books.get(coin);
        let mut facts = Facts {
            mid,
            spread_bps: book.and_then(|b| b.spread_bps()),
            news_allowed: hl_core::endpoints::reference_feeds_allowed(),
            ..Facts::default()
        };
        if let Some(micro) = self.micro_signals(coin, now) {
            facts.obi = micro.obi;
            facts.vpin = micro.vpin;
        }
        for event in self.micro_absorptions(coin) {
            facts.absorbed(event.side, event.at_ms);
        }
        facts.xray = self.xray.xray.enabled() && !market.is_spot();
        if facts.xray {
            facts.prints_from_usd = self.xray.xray.config().min_print_usd;
            facts.prints = self
                .xray
                .xray
                .rows(hl_engines::xray::TAPE_CAP)
                .filter(|r| {
                    r.coin == coin
                        && now.saturating_sub(r.seen_ms) <= hl_engines::rules::PRINT_WINDOW_MS
                })
                .map(|r| PrintFact {
                    at_ms: r.seen_ms,
                    usd: r.usd,
                    buy: r.buy,
                    intent: r.intent,
                })
                .collect();
            if let Some(m) = mid {
                facts.magnets = self
                    .xray
                    .xray
                    .magnets(coin, m, now)
                    .into_iter()
                    .map(|z| MagnetFact {
                        longs: z.side == "long",
                        usd: z.notional_usd,
                        distance_bps: z.distance_bps,
                    })
                    .collect();
            }
        }
        if !market.is_spot() {
            facts.funding_bps_per_hour = self
                .ctxs
                .get(coin)
                .map(|c| c.funding)
                .or_else(|| market.ctx.map(|c| c.funding))
                .filter(|f| f.is_finite())
                .map(|f| f * 10_000.0);
        }
        if self.account_known() {
            let position = self.positions_view().into_iter().find(|p| p.coin == coin);
            facts.position = Some(
                position
                    .as_ref()
                    .and_then(|p| p.szi.parse::<f64>().ok())
                    .unwrap_or(0.0),
            );
            facts.upnl = position.and_then(|p| p.upnl);
        }
        facts.news = self
            .news_items()
            .map(|n| NewsFact {
                at_ms: n.t_ms,
                text: n.headline.to_lowercase(),
                coins: n.coins.clone(),
            })
            .collect();
        Some(facts)
    }

    /// Whether the account's positions are known (paper always; live once read).
    fn account_known(&self) -> bool {
        match self.exec_mode {
            ExecMode::Paper => true,
            ExecMode::Live => self.account_value.is_some(),
        }
    }

    /// Once a tick: every rule evaluated, what fires carried out, the view pushed when it changed.
    pub(super) fn rules_tick(&mut self, now: u64) {
        self.rule_makers_over();
        if self.rule_book.book.rules().is_empty() {
            self.rule_book.facts.clear();
            self.rules_push(now, false);
            return;
        }
        let coins: Vec<String> = self
            .rule_book
            .book
            .rules()
            .iter()
            .map(|r| r.coin.clone())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let facts: HashMap<String, Facts> = coins
            .iter()
            .filter_map(|c| Some((c.clone(), self.rule_facts(c, now)?)))
            .collect();
        let live = self.exec_mode == ExecMode::Live;
        let firings = self
            .rule_book
            .book
            .evaluate(|coin| facts.get(coin), live, now);
        for firing in firings {
            self.carry_out(firing, now);
        }
        self.rule_book.facts = facts;
        if self.rule_book.book.take_changed() {
            if let Err(error) = self.rule_book.save() {
                self.rule_book.note = Some(error);
            }
            self.rules_push(now, false);
        }
        // the Shield's word changes without any rule changing (a leader went quiet, the feeds
        // were switched): the page hears it at once
        let word = self.shield_word(now);
        if word != self.rule_book.shield_said {
            self.rule_book.shield_said = word;
            self.state_dirty = true;
            self.rules_push(now, true);
        }
    }

    /// The Anti-Snipe Shield's one status ([`hl_engines::shield`]): the chip, the preset rows
    /// and the Feeds card of the page print this and work nothing out themselves.
    pub(super) fn shield_view(&self, now: u64) -> hl_engines::shield::ShieldView {
        let leaders = self.leaders.shield_leaders(now);
        hl_engines::shield::shield_view(&hl_engines::shield::ShieldFacts {
            feeds_allowed: self.rule_book.book.reference_allowed(),
            rules: self.rule_book.book.rules(),
            paused: self.rule_book.book.is_paused(),
            paused_reason: self.rule_book.book.paused_reason(),
            desk_live: self.exec_mode == ExecMode::Live,
            leaders: &leaders,
        })
    }

    /// What of the Shield the page shows, as one string: a change of it is pushed at once.
    fn shield_word(&self, now: u64) -> String {
        let view = self.shield_view(now);
        let mut word = format!("{}|{}", view.label, view.reason);
        for leader in &view.leaders {
            word.push('|');
            word.push_str(&leader.line);
        }
        word
    }

    pub(super) fn carry_out(&mut self, firing: hl_engines::rules::Firing, now: u64) {
        let paper = self.exec_mode == ExecMode::Paper;
        let mut results: Vec<ActionResult> = Vec::new();
        let mut closes: Vec<RuleClose> = Vec::new();
        for planned in firing.actions {
            let kind = planned.action.kind();
            if let Some(why) = planned.skip {
                let text = format!(
                    "rule {}: {} skipped - {why}",
                    firing.name,
                    planned.action.label()
                );
                self.alert(AlertLevel::Info, &firing.coin, text);
                results.push(ActionResult {
                    kind,
                    ok: false,
                    detail: why,
                });
                continue;
            }
            let outcome: Result<String, String> = match planned.action.clone() {
                RuleAction::Alert { text } => {
                    let line = format!(
                        "rule {}: {}{}",
                        firing.name,
                        firing.why,
                        text.map(|t| format!(" - {t}")).unwrap_or_default()
                    );
                    self.alert(AlertLevel::Critical, &firing.coin, line);
                    Ok("alerted".into())
                }
                RuleAction::SmartMaker {
                    side,
                    usd,
                    offset_ticks,
                    stop_pct,
                    reduce_only,
                } => {
                    let params = ChaseParams {
                        coin: firing.coin.clone(),
                        is_buy: side == RuleSide::Buy,
                        usd: Some(usd),
                        size: None,
                        offset_ticks,
                        max_chase_bps: default_max_chase(),
                        slice_usd: None,
                        reduce_only,
                        min_requote_ms: None,
                        shield_enabled: None,
                        exchange_stop: stop_pct.map(|pct| hl_engines::bracket::BracketConfig {
                            stop_pct: Some(pct),
                            ..Default::default()
                        }),
                        stealth: false,
                        split: false,
                        zero_overfill: false,
                        toxicity: None,
                        urgency: None,
                        join_best: false,
                        from_bot: false,
                        limit_px: None,
                    };
                    self.on_api(ApiRequest::ChaseStart(params))
                        .map(|v| format!("Smart Maker #{} started", v["id"]))
                }
                RuleAction::ClosePosition { fraction, maker } => {
                    let held = self.held_now(&firing.coin).abs();
                    self.on_api(ApiRequest::ClosePosition {
                        coin: firing.coin.clone(),
                        fraction,
                        maker,
                    })
                    .map(|answer| {
                        // what became of it is written over these words when it is known
                        let name = self.display_name(&firing.coin);
                        let share =
                            format!("{:.0}% of {} {name}", fraction * 100.0, px::wire(held));
                        let (by, words) = match answer["id"].as_u64() {
                            Some(id) => (
                                CloseBy::Maker(id as u32),
                                format!("Smart Maker #{id} is closing {share}"),
                            ),
                            None => {
                                let size = answer["size"].as_str().and_then(|s| s.parse().ok());
                                (
                                    // the close is the last request it sent
                                    CloseBy::Order(self.next_manual_req, size.unwrap_or(held)),
                                    format!("closing {share} at market"),
                                )
                            }
                        };
                        closes.push(RuleClose {
                            t_ms: now,
                            rule_id: firing.rule_id.clone(),
                            index: results.len(),
                            coin: firing.coin.clone(),
                            by,
                        });
                        words
                    })
                }
                RuleAction::CancelOrders {} => self
                    .on_api(ApiRequest::CancelMarket {
                        coin: firing.coin.clone(),
                    })
                    .map(|_| "the market's orders canceled".into()),
                RuleAction::PauseRules {} => {
                    self.rule_book
                        .book
                        .pause(true, Some(format!("paused by rule {}", firing.name)));
                    Ok("all rules paused".into())
                }
                RuleAction::CancelMakers { scope } => self
                    .snipe_cancel_makers(scope, &firing.coin, &firing.leaders, &firing.name, now)
                    .map(|done| self.with_reaction(done)),
                RuleAction::PauseSmartMaker { seconds } => self
                    .snipe_pause(seconds, &firing.name, now)
                    .map(|done| self.with_reaction(done)),
            };
            let (ok, detail) = match outcome {
                Ok(detail) => (true, detail),
                Err(error) => {
                    self.alert(
                        AlertLevel::Info,
                        &firing.coin,
                        format!(
                            "rule {}: {} refused - {error}",
                            firing.name,
                            planned.action.label()
                        ),
                    );
                    (false, error)
                }
            };
            results.push(ActionResult { kind, ok, detail });
        }
        self.log_exec(
            "rule",
            "rule",
            &firing.coin,
            format!("rule {} fired: {}", firing.name, firing.why),
            results
                .iter()
                .map(|r| format!("{} {}", r.kind, if r.ok { "ok" } else { "skipped" }))
                .collect::<Vec<_>>()
                .join(", "),
            results.iter().all(|r| r.ok),
            Timing::default(),
        );
        self.rule_book.book.record(Fire {
            t_ms: now,
            rule_id: firing.rule_id,
            name: firing.name,
            coin: firing.coin,
            why: firing.why,
            paper,
            actions: results,
        });
        self.rule_book.closes.append(&mut closes);
    }

    /// What was closed and at what price, in the words of the log.
    fn closed_words(&self, coin: &str, filled: Decimal, px: Decimal) -> String {
        format!(
            "closed {} {} at {} (${:.2})",
            px::wire(filled),
            self.display_name(coin),
            apart(&px::wire(px)),
            to_f64(filled) * to_f64(px),
        )
    }

    /// The answer of an order at market that a rule closed with: its fire says what it did.
    pub(super) fn rule_close_answered(&mut self, req_id: u64, result: &ExecResult) {
        let Some(at) = self
            .rule_book
            .closes
            .iter()
            .position(|c| matches!(c.by, CloseBy::Order(req, _) if req == req_id))
        else {
            return;
        };
        let close = self.rule_book.closes.remove(at);
        let CloseBy::Order(_, asked) = close.by else {
            return;
        };
        let (ok, words) = match result {
            ExecResult::Filled {
                total_sz, avg_px, ..
            } => {
                let words = self.closed_words(&close.coin, *total_sz, *avg_px);
                if *total_sz < asked {
                    let left = px::wire(asked - *total_sz);
                    (false, format!("{words}, {left} more did not fill"))
                } else {
                    (true, words)
                }
            }
            // no answer is not a refusal: it may have closed
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                message,
            } => (false, format!("no answer, look at the position: {message}")),
            ExecResult::Rejected { message, .. } => (false, format!("not closed: {message}")),
            _ => return,
        };
        self.rule_book
            .book
            .amend(close.t_ms, &close.rule_id, close.index, ok, words);
    }

    /// The Smart Makers that rules closed with, once each is over.
    fn rule_makers_over(&mut self) {
        let waiting = std::mem::take(&mut self.rule_book.closes);
        for close in waiting {
            let CloseBy::Maker(id) = close.by else {
                self.rule_book.closes.push(close);
                continue;
            };
            // taken off the list by the person before the desk looked: nothing to add
            let Some(chase) = self.chases.get(&id) else {
                continue;
            };
            if !chase.is_terminal() {
                self.rule_book.closes.push(close);
                continue;
            }
            let (filled, total) = (chase.filled(), chase.total_sz());
            let usd = chase.savings().filled_usd;
            let (ok, words) = if filled.is_zero() {
                (
                    false,
                    format!("Smart Maker #{id} ended: nothing was closed"),
                )
            } else {
                let px = px::from_f64(usd / to_f64(filled)).round_sf(6);
                let words = self.closed_words(&close.coin, filled, px.unwrap_or_default());
                if filled < total {
                    let left = px::wire(total - filled);
                    (false, format!("{words}, {left} more did not fill"))
                } else {
                    (true, words)
                }
            };
            self.rule_book
                .book
                .amend(close.t_ms, &close.rule_id, close.index, ok, words);
        }
    }

    /// What the desk took from the leader's quote to the action, for the log line of the action
    /// (and kept for the numbers of the Rules tab).
    fn with_reaction(&mut self, done: String) -> String {
        let Some(from) = self.rule_book.react_from else {
            return done;
        };
        let us = from.elapsed().as_micros() as u64;
        self.anti_snipe.last_reaction_us = Some(us);
        format!("{done} ({:.2} ms after the quote)", us as f64 / 1_000.0)
    }

    /// PAUSE ALL RULES by the desk itself (CANCEL ALL, FLATTEN ALL, the dead man's switch).
    pub(super) fn pause_rules_for(&mut self, reason: &str) {
        if self.rule_book.book.rules().is_empty() || self.rule_book.book.is_paused() {
            return;
        }
        self.rule_book
            .book
            .pause(true, Some(format!("{reason} paused the rules")));
        if let Err(error) = self.rule_book.save() {
            self.rule_book.note = Some(error);
        }
        self.rules_push(now_ms(), true);
    }

    pub(super) fn rules_view(&self, now: u64) -> Value {
        json!({
            "t": "rules",
            "schema_version": RULES_SCHEMA,
            "paused": self.rule_book.book.is_paused(),
            "paused_reason": self.rule_book.book.paused_reason(),
            "live": self.exec_mode == ExecMode::Live,
            "news_allowed": hl_core::endpoints::reference_feeds_allowed(),
            "reference_allowed": hl_core::endpoints::reference_feeds_allowed(),
            "leaders": self.leaders.view(now),
            "shield": self.shield_view(now),
            "hold": self.anti_snipe.view(now),
            "limits": {
                "rules": MAX_RULES,
                "triggers": MAX_TRIGGERS,
                "actions": MAX_ACTIONS,
                "coins": MAX_RULE_COINS,
                "log": LOG_KEPT,
            },
            "rules": self
                .rule_book
                .book
                .views_on(now, self.exec_mode == ExecMode::Live),
            "log": self.rule_book.book.log().collect::<Vec<_>>(),
            "note": self.rule_book.note,
        })
    }

    pub(super) fn rules_push(&mut self, now: u64, force: bool) {
        if self.ui_muted || !self.page_attached() {
            return;
        }
        if !force
            && self.rule_book.pushed_once
            && now.saturating_sub(self.rule_book.last_push_ms) < self.crash.gap(PUSH_EVERY_MS)
        {
            return;
        }
        if !force && self.rule_book.pushed_once && self.rule_book.book.rules().is_empty() {
            return;
        }
        self.rule_book.last_push_ms = now;
        self.rule_book.pushed_once = true;
        let view = self.rules_view(now);
        self.push(view);
    }

    fn rules_changed(&mut self) -> Result<Value, String> {
        self.rule_book.save()?;
        self.resync_subscriptions();
        let now = now_ms();
        self.rules_tick(now);
        self.rules_push(now, true);
        Ok(self.rules_view(now))
    }

    pub(super) fn rules_save(&mut self, rule: Rule) -> Result<Value, String> {
        if self.universe.get(rule.coin.trim()).is_none() {
            return Err(format!("there is no market {}", rule.coin.trim()));
        }
        // a leading market has to have a counterpart on the venues (a HIP-3 market or a spot pair has none)
        for leader in rule.leaders() {
            if let Some(why) = hl_core::reference::no_reference_reason(&leader) {
                return Err(format!("{leader} cannot lead a rule: {why}"));
            }
        }
        self.rule_book.book.save(rule)?;
        self.rules_changed()
    }

    pub(super) fn rules_remove(&mut self, id: &str) -> Result<Value, String> {
        self.rule_book.book.remove(id)?;
        self.rules_changed()
    }

    pub(super) fn rules_enable(&mut self, id: &str, enabled: bool) -> Result<Value, String> {
        self.rule_book.book.enable(id, enabled)?;
        self.rules_changed()
    }

    pub(super) fn rules_pause(&mut self, paused: bool) -> Result<Value, String> {
        self.rule_book
            .book
            .pause(paused, paused.then(|| "paused by hand".to_string()));
        self.rules_changed()
    }
}

#[cfg(test)]
#[path = "core_rules_tests.rs"]
mod tests;
