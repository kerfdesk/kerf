// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Reference prices of the selected market on other venues (`hl_core::reference`), when the desk
//! was started with `--allow-reference-feeds`: read-only quotes shown beside Hyperliquid's own,
//! with the basis in bps. Nothing trades on them.

use super::*;
use hl_core::pulse::{perp_symbols, PerpTick, PulseEvent, PulseFeed, Venue as PerpVenue};
use hl_core::reference::{
    no_reference_reason, symbols_for, FeedStatus, RefEvent, RefFeed, RefQuote, RefSymbol, Source,
};
use hl_engines::ref_move::RefVenue;
use hl_engines::shield::ShieldLeader;

/// A quote older than this is shown as stale.
const STALE_MS: u64 = 10_000;
/// A leading market that could not be followed is tried again after this.
const LEADER_RETRY_MS: u64 = 10_000;

/// What a feed of a leading market says (the market a rule reads, not the selected one).
pub enum LeaderEvent {
    /// the best bid and ask: Binance's USD-M perp (with the exchange's event time) or
    /// Coinbase's pair
    Quote {
        venue: RefVenue,
        coin: String,
        bid: f64,
        ask: f64,
        /// the venue's own time of the quote, when its stream carries one
        event_ms: Option<u64>,
    },
    /// a message of a perp's stream (Bybit, OKX): what changed, the bid and ask among it
    Perp {
        venue: RefVenue,
        coin: String,
        tick: PerpTick,
    },
    Status {
        venue: RefVenue,
        coin: String,
        status: FeedStatus,
    },
}

struct LeaderFeed {
    /// dropping a feed closes its connection
    _spot: Option<RefFeed>,
    _perp: Option<PulseFeed>,
    bid: Option<f64>,
    ask: Option<f64>,
    /// when the last quote reached the desk
    last_ms: u64,
    /// the last quote carried the venue's own event time (`E` of Binance's futures `bookTicker`)
    event_time: bool,
    status: Option<FeedStatus>,
}

/// The leading markets the enabled rules read, one feed per venue: `reference_move` is judged on
/// these (`Core::on_leader`), not on the selected market's.
#[derive(Default)]
pub(super) struct LeaderDesk {
    feeds: std::collections::BTreeMap<(RefVenue, String), LeaderFeed>,
    retry: HashMap<(RefVenue, String), u64>,
    quotes: u64,
    error: Option<String>,
    /// when the USDT/USD divergence of a leader was last said
    quote_gap_said_ms: u64,
}

impl LeaderDesk {
    /// What the Rules tab shows of the feeds the rules read: each with the host it is really
    /// connected to, the clock its quotes are judged by, whether it is the fallback stream, and
    /// the line the page prints (`Leader BTC: fstream.binance.com · event time E · live`).
    pub(super) fn view(&self, now: u64) -> Value {
        let feeds: Vec<Value> = self
            .shield_leaders(now)
            .into_iter()
            .map(|leader| {
                let age = self
                    .feeds
                    .get(&(leader.venue, leader.coin.clone()))
                    .filter(|feed| feed.last_ms > 0)
                    .map(|feed| now.saturating_sub(feed.last_ms));
                let mut feed = serde_json::to_value(&leader).unwrap_or(Value::Null);
                feed["age_ms"] = json!(age);
                feed
            })
            .collect();
        json!({ "feeds": feeds, "quotes": self.quotes, "error": self.error })
    }

    /// Every leader feed the desk follows, as the Shield's status reads it. A leader whose feed
    /// could not be started is `down` with the reason.
    pub(super) fn shield_leaders(&self, now: u64) -> Vec<ShieldLeader> {
        let mut leaders: Vec<ShieldLeader> = self
            .feeds
            .iter()
            .map(|((venue, coin), feed)| {
                // a feed that said it dropped, or was refused, is not live on the strength of
                // the last quote it sent before that
                let gone = matches!(
                    feed.status,
                    Some(FeedStatus::Down { .. } | FeedStatus::Blocked { .. })
                );
                let stale =
                    gone || feed.last_ms == 0 || now.saturating_sub(feed.last_ms) > STALE_MS;
                let (state, reason, host) = feed_state(feed.status.as_ref(), stale);
                let fallback = match &feed.status {
                    Some(FeedStatus::Connected { fallback, .. }) => fallback.clone(),
                    _ => None,
                };
                // the clock: what the last quote carried; before the first one, what the host sends
                let time = host.as_deref().map(|host| {
                    let event = if feed.last_ms > 0 {
                        feed.event_time
                    } else {
                        host == hl_core::reference::binance_futures_host()
                    };
                    if event {
                        "event"
                    } else {
                        "local"
                    }
                });
                let reason = match (&fallback, &host) {
                    (Some(why), Some(host)) => Some(format!(
                        "{why}: reading {host} (spot) by local arrival time, 250 ms stutter guard"
                    )),
                    _ => reason,
                };
                ShieldLeader::new(*venue, coin, state, host, time, fallback.is_some(), reason)
            })
            .collect();
        for (venue, coin) in self.retry.keys() {
            if !self.feeds.contains_key(&(*venue, coin.clone())) {
                leaders.push(ShieldLeader::new(
                    *venue,
                    coin,
                    "down",
                    None,
                    None,
                    false,
                    self.error.clone(),
                ));
            }
        }
        leaders.sort_by(|a, b| (a.venue, &a.coin).cmp(&(b.venue, &b.coin)));
        leaders
    }

    /// Test hook: a feed that is followed, with no connection behind it.
    #[cfg(test)]
    pub(super) fn follow_for_test(&mut self, venue: RefVenue, coin: &str) {
        self.feeds.insert(
            (venue, coin.to_string()),
            LeaderFeed {
                _spot: None,
                _perp: None,
                bid: None,
                ask: None,
                last_ms: 0,
                event_time: false,
                status: None,
            },
        );
    }
}

#[derive(Default)]
pub(super) struct RefDesk {
    /// what the switch said when the desk last looked
    gate_seen: bool,
    coin: String,
    symbols: Vec<RefSymbol>,
    feeds: Vec<RefFeed>,
    quotes: HashMap<Source, (RefQuote, u64)>,
    status: HashMap<Source, FeedStatus>,
    error: Option<String>,
}

impl Core {
    /// Every tick: the reference feeds follow the switch (`hl_core::endpoints`), in place. Switched
    /// on, they start for the selected market; switched off, the connections are dropped at once
    /// (a dropped feed closes its socket), the quotes go, and what shows them says so.
    pub(super) fn reference_sync(&mut self) {
        self.reference_sync_as(hl_core::endpoints::reference_feeds_allowed());
    }

    /// [`Core::reference_sync`] with the switch's state given (the tests never open the gate of
    /// their process).
    fn reference_sync_as(&mut self, allowed: bool) {
        if allowed {
            self.reference_follow();
            self.pulse_follow();
        } else {
            // (clearing what is already empty costs nothing: no allocation, no lock)
            self.reference_stop();
            self.pulse_stop();
        }
        if allowed != self.reference.gate_seen {
            self.reference.gate_seen = allowed;
            tracing::info!(
                "reference feeds {}",
                if allowed { "on (read-only)" } else { "off" }
            );
            // what the page shows of them: the hello's zero-trust block, the rules' news switch
            self.push_hello();
            self.rules_push(now_ms(), true);
            self.state_dirty = true;
        }
    }

    /// Drops every reference feed and what it brought.
    fn reference_stop(&mut self) {
        let desk = &mut self.reference;
        desk.feeds.clear();
        desk.quotes.clear();
        desk.status.clear();
        desk.symbols.clear();
        desk.error = None;
        desk.coin.clear();
    }

    /// Follows the selected market on the reference venues (nothing while the feeds are off).
    pub(super) fn reference_follow(&mut self) {
        if !hl_core::endpoints::reference_feeds_allowed() || self.offline {
            return;
        }
        if self.reference.coin == self.selected {
            return;
        }
        let desk = &mut self.reference;
        desk.feeds.clear();
        desk.quotes.clear();
        desk.status.clear();
        desk.error = None;
        desk.coin = self.selected.clone();
        desk.symbols = symbols_for(&self.selected);
        for symbol in desk.symbols.clone() {
            let tx = self.tx.clone();
            match hl_core::reference::spawn(symbol, move |event| {
                let _ = tx.send(CoreMsg::Reference(event));
            }) {
                Ok(feed) => self.reference.feeds.push(feed),
                Err(error) => self.reference.error = Some(error.to_string()),
            }
        }
    }

    pub(super) fn on_reference(&mut self, event: RefEvent) {
        let (source, symbol) = match &event {
            RefEvent::Quote(quote) => (quote.source, quote.symbol.as_str()),
            RefEvent::Status { source, symbol, .. } => (*source, symbol.as_str()),
        };
        // a late event of the market followed before belongs to nobody
        if !self
            .reference
            .symbols
            .iter()
            .any(|s| s.source == source && s.symbol == symbol)
        {
            return;
        }
        match event {
            RefEvent::Quote(quote) => {
                self.l2
                    .on_reference_quote(&quote.symbol, quote.bid, quote.ask, now_ms());
                self.reference
                    .quotes
                    .insert(quote.source, (quote, now_ms()));
            }
            RefEvent::Status { status, .. } => {
                self.reference.status.insert(source, status);
            }
        }
    }

    /// The reference quotes of the selected market, in Hyperliquid's units, against its mid.
    pub(super) fn reference_view(&self, now: u64) -> Value {
        if !hl_core::endpoints::reference_feeds_allowed() {
            return json!({ "allowed": false });
        }
        self.reference_quotes(now)
    }

    fn reference_quotes(&self, now: u64) -> Value {
        let desk = &self.reference;
        let mid = self.mid_of(&desk.coin);
        let quotes: Vec<Value> = desk
            .symbols
            .iter()
            .map(|symbol| {
                let quote = desk.quotes.get(&symbol.source);
                let (bid, ask) = quote.map_or((None, None), |(q, _)| {
                    (Some(q.bid * symbol.scale), Some(q.ask * symbol.scale))
                });
                let ref_mid = bid.zip(ask).map(|(b, a)| (b + a) / 2.0);
                let basis_bps = mid
                    .zip(ref_mid)
                    .filter(|(_, r)| *r > 0.0)
                    .map(|(m, r)| (m / r - 1.0) * 10_000.0);
                let age_ms = quote.map(|(_, at)| now.saturating_sub(*at));
                let stale = age_ms.is_none_or(|age| age > STALE_MS);
                let (state, reason, host) = feed_state(desk.status.get(&symbol.source), stale);
                json!({
                    "source": symbol.source,
                    "venue": symbol.source.name(),
                    "symbol": symbol.symbol,
                    "scale": symbol.scale,
                    "perp": symbol.perp,
                    "bid": bid,
                    "ask": ask,
                    "mid": ref_mid,
                    "basis_bps": basis_bps,
                    "age_ms": age_ms,
                    "stale": stale,
                    "state": state,
                    "reason": reason,
                    "host": host,
                })
            })
            .collect();
        json!({
            "allowed": true,
            "coin": desk.coin,
            "quotes": quotes,
            "none_reason": (!desk.coin.is_empty()).then(|| no_reference_reason(&desk.coin)).flatten(),
            "error": desk.error,
            "note": "read-only public market data: no key, no order",
        })
    }
}

impl Core {
    /// Every tick: the feeds of the leading markets the enabled rules read follow the switch and
    /// the rules, in place. Off, they are dropped at once and the rule book forgets their quotes.
    pub(super) fn leaders_sync(&mut self) {
        self.leaders_sync_as(hl_core::endpoints::reference_feeds_allowed());
    }

    /// [`Core::leaders_sync`] with the switch's state given (the tests never open the process gate).
    pub(super) fn leaders_sync_as(&mut self, allowed: bool) {
        self.rule_book.book.set_reference_allowed(allowed);
        if !allowed {
            self.leaders.feeds.clear();
            self.leaders.retry.clear();
            return;
        }
        if self.rule_book.book.rules().is_empty() && self.leaders.feeds.is_empty() {
            return;
        }
        let wanted = self.rule_book.book.leaders_wanted();
        self.leaders.feeds.retain(|key, _| wanted.contains(key));
        self.leaders.retry.retain(|key, _| wanted.contains(key));
        if self.offline {
            return;
        }
        let now = now_ms();
        for (venue, coin) in wanted {
            let key = (venue, coin);
            if self.leaders.feeds.contains_key(&key)
                || self
                    .leaders
                    .retry
                    .get(&key)
                    .is_some_and(|until| *until > now)
            {
                continue;
            }
            match self.spawn_leader(key.0, &key.1) {
                Ok(feed) => {
                    self.leaders.error = None;
                    self.leaders.feeds.insert(key, feed);
                }
                Err(error) => {
                    self.leaders.error = Some(format!("{} {}: {error}", key.1, key.0.name()));
                    self.leaders.retry.insert(key, now + LEADER_RETRY_MS);
                }
            }
        }
    }

    fn spawn_leader(&self, venue: RefVenue, coin: &str) -> Result<LeaderFeed, String> {
        let tx = self.tx.clone();
        let name = coin.to_string();
        let mut feed = LeaderFeed {
            _spot: None,
            _perp: None,
            bid: None,
            ask: None,
            last_ms: 0,
            event_time: false,
            status: None,
        };
        match venue {
            RefVenue::Binance | RefVenue::Coinbase => {
                let source = if venue == RefVenue::Binance {
                    Source::Binance
                } else {
                    Source::Coinbase
                };
                // Binance: the USD-M perp's bookTicker, whose quotes carry the exchange's event
                // time; Coinbase: the spot pair
                let symbol = hl_core::reference::leader_symbol(coin, source).ok_or_else(|| {
                    no_reference_reason(coin)
                        .unwrap_or("no reference symbol for this name")
                        .to_string()
                })?;
                feed._spot = Some(
                    hl_core::reference::spawn(symbol, move |event| {
                        let message = match event {
                            RefEvent::Quote(quote) => LeaderEvent::Quote {
                                venue,
                                coin: name.clone(),
                                bid: quote.bid,
                                ask: quote.ask,
                                event_ms: quote.event_ms,
                            },
                            RefEvent::Status { status, .. } => LeaderEvent::Status {
                                venue,
                                coin: name.clone(),
                                status,
                            },
                        };
                        let _ = tx.send(CoreMsg::Leader(message));
                    })
                    .map_err(|e| e.to_string())?,
                );
            }
            RefVenue::Bybit | RefVenue::Okx => {
                let want = if venue == RefVenue::Bybit {
                    PerpVenue::Bybit
                } else {
                    PerpVenue::Okx
                };
                let symbol = perp_symbols(coin)
                    .into_iter()
                    .find(|s| s.venue == want)
                    .ok_or_else(|| {
                        no_reference_reason(coin)
                            .unwrap_or("no reference symbol for this name")
                            .to_string()
                    })?;
                feed._perp = Some(
                    hl_core::pulse::spawn(symbol, move |event| {
                        let message = match event {
                            PulseEvent::Tick { tick, .. } => LeaderEvent::Perp {
                                venue,
                                coin: name.clone(),
                                tick,
                            },
                            PulseEvent::Status { status, .. } => LeaderEvent::Status {
                                venue,
                                coin: name.clone(),
                                status,
                            },
                        };
                        let _ = tx.send(CoreMsg::Leader(message));
                    })
                    .map_err(|e| e.to_string())?,
                );
            }
            RefVenue::Any => return Err("a feed has a venue of its own".into()),
        }
        Ok(feed)
    }

    /// A quote of a leading market arrived. It goes to the rule book at once, and what fires is
    /// carried out before anything else is read: the reaction is the milliseconds of this call.
    pub(super) fn on_leader(&mut self, event: LeaderEvent) {
        let started = Instant::now();
        let now = now_ms();
        let (venue, coin, mid, event_ms) = match event {
            LeaderEvent::Status {
                venue,
                coin,
                status,
            } => {
                if let Some(feed) = self.leaders.feeds.get_mut(&(venue, coin)) {
                    // the clock of the stream it is on now: said by the host until its first
                    // quote says it (the futures stream carries the event time, its twin none)
                    if let FeedStatus::Connected { host, .. } = &status {
                        feed.event_time = host == hl_core::reference::binance_futures_host();
                    }
                    feed.status = Some(status);
                }
                // a leader that connected, dropped or moved to its fallback changes the Shield's
                // word: the page hears it now, not at the next change of a rule
                self.state_dirty = true;
                self.rules_push(now, true);
                return;
            }
            LeaderEvent::Quote {
                venue,
                coin,
                bid,
                ask,
                event_ms,
            } => {
                let Some(feed) = self.leaders.feeds.get_mut(&(venue, coin.clone())) else {
                    return;
                };
                (feed.bid, feed.ask) = (Some(bid), Some(ask));
                feed.last_ms = now;
                feed.event_time = event_ms.is_some();
                (venue, coin, (bid + ask) / 2.0, event_ms)
            }
            LeaderEvent::Perp { venue, coin, tick } => {
                let Some(feed) = self.leaders.feeds.get_mut(&(venue, coin.clone())) else {
                    return;
                };
                feed.bid = tick.bid.or(feed.bid);
                feed.ask = tick.ask.or(feed.ask);
                feed.last_ms = now;
                feed.event_time = false;
                let (Some(bid), Some(ask)) = (feed.bid, feed.ask) else {
                    return;
                };
                (venue, coin, (bid + ask) / 2.0, None)
            }
        };
        self.leaders.quotes += 1;
        let live = self.exec_mode == ExecMode::Live;
        // on the venue's own event time when the stream carries one (Binance's futures bookTicker)
        let firings = self.rule_book.react(venue, &coin, mid, now, event_ms, live);
        // USDT against USD: a venue that stands far from Coinbase is not read (the rules' board
        // leaves it out); the person hears why their Binance trigger went quiet, every ten minutes
        if let Some((far, gap)) = self.rule_book.book.reference_quote_gap(&coin, now) {
            if gap.abs() > hl_engines::ref_move::QUOTE_GAP_BPS
                && now.saturating_sub(self.leaders.quote_gap_said_ms) >= 600_000
            {
                self.leaders.quote_gap_said_ms = now;
                self.alert(
                    AlertLevel::Critical,
                    &coin,
                    format!(
                        "Anti-Snipe: {coin} on {} (quoted in USDT) stands {gap:+.0} bps from Coinbase (USD) - a stablecoin divergence, not a move of {coin}. USDT venues are not read by reference_move while it lasts; Coinbase is",
                        far.name()
                    ),
                );
            }
        }
        if firings.is_empty() {
            return;
        }
        self.rule_book.react_from = Some(started);
        for firing in firings {
            self.carry_out(firing, now);
        }
        self.rule_book.react_from = None;
        // what fired is on the page now, not at the next push
        self.rules_push(now, true);
    }
}

/// A feed as the desk shows it: `live` with a fresh quote whatever the feed said before (a symbol
/// reported absent that quotes after all is live), otherwise what the feed said last.
fn feed_state(
    status: Option<&FeedStatus>,
    stale: bool,
) -> (&'static str, Option<String>, Option<String>) {
    if !stale {
        let host = match status {
            Some(FeedStatus::Connected { host, .. }) => Some(host.clone()),
            _ => None,
        };
        return ("live", None, host);
    }
    match status {
        None => ("connecting", None, None),
        Some(FeedStatus::Connected { host, .. }) => ("waiting", None, Some(host.clone())),
        Some(FeedStatus::Absent { reason }) => ("absent", Some(reason.clone()), None),
        Some(FeedStatus::Blocked { reason, .. }) => ("blocked", Some(reason.clone()), None),
        Some(FeedStatus::Down { reason, retry_s }) => (
            "down",
            Some(format!("{reason} - retrying in {retry_s} s")),
            None,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A quote counts only for the symbols the desk follows; `k` markets are scaled; the basis is
    /// Hyperliquid's mid against the venue's.
    #[test]
    fn quotes_are_scaled_and_measured_against_the_mid() {
        let (mut core, _rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
        let mid = core.mid_of(&coin).unwrap();
        core.reference.coin = coin.clone();
        core.reference.symbols = vec![
            RefSymbol {
                source: Source::Binance,
                symbol: "TESTUSDT".into(),
                scale: 1_000.0,
                perp: false,
            },
            RefSymbol {
                source: Source::Coinbase,
                symbol: "TEST-USD".into(),
                scale: 1_000.0,
                perp: false,
            },
        ];
        let venue_mid = mid / 1_000.0 * (1.0 - 0.0005);
        core.on_reference(RefEvent::Quote(RefQuote {
            source: Source::Binance,
            symbol: "TESTUSDT".into(),
            bid: venue_mid - 0.000001,
            ask: venue_mid + 0.000001,
            event_ms: None,
        }));
        // another symbol of the same venue is not this market's
        core.on_reference(RefEvent::Quote(RefQuote {
            source: Source::Coinbase,
            symbol: "OTHER-USD".into(),
            bid: 1.0,
            ask: 2.0,
            event_ms: None,
        }));
        let view = core.reference_quotes(now_ms());
        let binance = &view["quotes"][0];
        assert!((binance["mid"].as_f64().unwrap() - venue_mid * 1_000.0).abs() < 1e-9);
        let basis = binance["basis_bps"].as_f64().unwrap();
        assert!(
            (basis - (1.0 / (1.0 - 0.0005) - 1.0) * 10_000.0).abs() < 1e-6,
            "{basis}"
        );
        assert_eq!(binance["stale"], false);
        assert_eq!(binance["state"], "live");
        let coinbase = &view["quotes"][1];
        assert!(
            coinbase["mid"].is_null() && coinbase["stale"] == true,
            "{view}"
        );
        assert_eq!(coinbase["state"], "connecting");
        if !hl_core::endpoints::reference_feeds_allowed() {
            assert_eq!(core.reference_view(now_ms()), json!({ "allowed": false }));
        }
    }

    /// What a feed reported shows until a quote makes it live: absent, refused by the region, down
    /// with its retry; an event of another symbol is ignored.
    #[test]
    fn feed_reports_show_until_a_quote_arrives() {
        let (mut core, _rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        core.reference.coin = coin;
        core.reference.symbols = vec![
            RefSymbol {
                source: Source::Binance,
                symbol: "HYPEUSDT".into(),
                scale: 1.0,
                perp: false,
            },
            RefSymbol {
                source: Source::Coinbase,
                symbol: "HYPE-USD".into(),
                scale: 1.0,
                perp: false,
            },
        ];
        let report = |core: &mut Core, source, symbol: &str, status| {
            core.on_reference(RefEvent::Status {
                source,
                symbol: symbol.into(),
                status,
            })
        };
        report(
            &mut core,
            Source::Binance,
            "HYPEUSDT",
            FeedStatus::Absent {
                reason: "no quote for 20 s: HYPEUSDT is not listed on Binance".into(),
            },
        );
        report(
            &mut core,
            Source::Coinbase,
            "HYPE-USD",
            FeedStatus::Blocked {
                reason: "ws-feed.exchange.coinbase.com answered HTTP 451".into(),
                retry_s: 600,
            },
        );
        report(
            &mut core,
            Source::Coinbase,
            "BTC-USD",
            FeedStatus::Connected {
                host: "elsewhere".into(),
                fallback: None,
            },
        );
        let view = core.reference_quotes(now_ms());
        assert_eq!(view["quotes"][0]["state"], "absent");
        assert!(view["quotes"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("not listed"));
        assert_eq!(view["quotes"][1]["state"], "blocked");
        report(
            &mut core,
            Source::Coinbase,
            "HYPE-USD",
            FeedStatus::Down {
                reason: "connection reset".into(),
                retry_s: 4,
            },
        );
        core.on_reference(RefEvent::Quote(RefQuote {
            source: Source::Binance,
            symbol: "HYPEUSDT".into(),
            bid: 30.0,
            ask: 30.1,
            event_ms: None,
        }));
        let view = core.reference_quotes(now_ms());
        assert_eq!(view["quotes"][0]["state"], "live");
        assert_eq!(view["quotes"][1]["state"], "down");
        assert_eq!(
            view["quotes"][1]["reason"],
            "connection reset - retrying in 4 s"
        );
        // a quote older than the stale limit falls back to the last report
        let later = now_ms() + STALE_MS + 1_000;
        assert_eq!(core.reference_quotes(later)["quotes"][0]["state"], "absent");
    }

    /// The feeds follow the switch in place: with it off (the tests never open the process gate),
    /// a desk that was following a market drops its feeds and quotes at its next tick, says so to
    /// the page once, and keeps quiet after that.
    #[test]
    fn switched_off_the_feeds_are_dropped_in_place() {
        assert!(!hl_core::endpoints::reference_feeds_allowed());
        let (mut core, _rx, _ui) = offline_core(4);
        let mut page = core.ui.subscribe();
        core.reference.coin = "HYPE".into();
        core.reference.symbols = symbols_for("HYPE");
        core.reference.status.insert(
            Source::Binance,
            FeedStatus::Connected {
                host: "stream.binance.com".into(),
                fallback: None,
            },
        );
        core.reference.gate_seen = true; // it was on when the desk last looked
        core.reference_sync();
        assert!(core.reference.coin.is_empty() && core.reference.symbols.is_empty());
        assert!(core.reference.status.is_empty() && core.reference.quotes.is_empty());
        assert!(!core.reference.gate_seen);
        assert_eq!(core.reference_view(now_ms()), json!({ "allowed": false }));
        let mut heard = Vec::new();
        while let Ok(text) = page.try_recv() {
            let message: Value = serde_json::from_str(&text).unwrap();
            heard.push(message["t"].as_str().unwrap_or_default().to_string());
        }
        assert!(heard.iter().any(|t| t == "hello"), "{heard:?}");
        // nothing more is said while it stays off
        core.reference_sync();
        assert!(page.try_recv().is_err());
        // switched on (the desk of this test has no network behind it, so no feed starts): the
        // page is told once, and again when it goes off
        core.reference_sync_as(true);
        assert!(core.reference.gate_seen);
        let mut heard = Vec::new();
        while let Ok(text) = page.try_recv() {
            let message: Value = serde_json::from_str(&text).unwrap();
            heard.push(message["t"].as_str().unwrap_or_default().to_string());
        }
        assert!(heard.iter().any(|t| t == "hello"), "{heard:?}");
        core.reference_sync_as(true);
        assert!(page.try_recv().is_err(), "said once");
        core.reference_sync_as(false);
        assert!(!core.reference.gate_seen && page.try_recv().is_ok());
    }

    #[test]
    fn a_market_without_a_counterpart_says_why() {
        let (mut core, _rx, _ui) = offline_core(4);
        core.reference.coin = "xyz:NVDA".into();
        let view = core.reference_quotes(now_ms());
        assert!(view["quotes"].as_array().unwrap().is_empty());
        assert!(view["none_reason"].as_str().unwrap().contains("HIP-3"));
    }
}
