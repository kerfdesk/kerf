// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The Anti-Snipe Shield's one status, computed in the core and only printed by the page.
//!
//! The page used to work the word out by itself from the presets, and it lied: after CANCEL ALL or
//! FLATTEN ALL the rule book is paused and nothing fires, yet the chip kept saying `Shield ON`; a
//! preset row said ARMED while the chip said DRY; and a leader read from the fallback stream looked
//! the same as one read from `fstream.binance.com`. Here every fact that decides whether the
//! shield can act is looked at in one place, in this order (the first that holds wins):
//!
//! 1. `no_feeds`: the read-only market feeds are off, so no leader is read;
//! 2. `off`: no Anti-Snipe rule is enabled;
//! 3. `paused`: the rule book is paused (CANCEL ALL, FLATTEN ALL, the dead man's switch, a rule, a
//!    person);
//! 4. `dry`: no enabled Anti-Snipe rule is armed for a live desk (on a live desk it only alerts);
//! 5. `degraded`: a leader an enabled rule reads is not live, or is read from the fallback stream
//!    (no event time of the venue: local arrival time and a 250 ms stutter guard);
//! 6. `on`: everything above is in order.
//!
//! An Anti-Snipe rule is an enabled rule with a `reference_move` trigger and a `cancel_makers` or a
//! `pause_smart_maker` action: the presets of Setup are such rules, and so is one made by hand.
//! Pure: no clock, no network.

use serde::Serialize;

use crate::ref_move::RefVenue;
use crate::rules::{Action, Rule, Trigger};

/// One leader feed as the desk shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ShieldLeader {
    /// the venue's name: "Binance", "Coinbase", "Bybit", "OKX"
    #[serde(serialize_with = "venue_name")]
    pub venue: RefVenue,
    pub coin: String,
    /// "live" | "connecting" | "waiting" | "absent" | "blocked" | "down"
    pub state: String,
    /// the host actually connected; `None` while not connected
    pub host: Option<String>,
    /// "event": the venue's own event time (`E` of Binance's futures `bookTicker`); "local": the
    /// quote's arrival here
    pub time: Option<&'static str>,
    /// the spot twin is read because the futures stream refused this address
    pub fallback: bool,
    /// why it is not live, or why the fallback
    pub reason: Option<String>,
    /// ready to print
    pub line: String,
}

fn venue_name<S: serde::Serializer>(venue: &RefVenue, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(venue.name())
}

impl ShieldLeader {
    /// A leader with its line made up from the rest.
    pub fn new(
        venue: RefVenue,
        coin: &str,
        state: &str,
        host: Option<String>,
        time: Option<&'static str>,
        fallback: bool,
        reason: Option<String>,
    ) -> ShieldLeader {
        let line = leader_line(
            venue,
            coin,
            state,
            host.as_deref(),
            time,
            fallback,
            reason.as_deref(),
        );
        ShieldLeader {
            venue,
            coin: coin.to_string(),
            state: state.to_string(),
            host,
            time,
            fallback,
            reason,
            line,
        }
    }

    /// A leader the desk does not follow yet.
    pub fn connecting(venue: RefVenue, coin: &str) -> ShieldLeader {
        ShieldLeader::new(venue, coin, "connecting", None, None, false, None)
    }

    pub fn live(&self) -> bool {
        self.state == "live"
    }
}

/// The line of one leader: `Leader BTC: fstream.binance.com · event time E · live`,
/// `Leader BTC fallback: stream.binance.com · local time · live`, and without a host
/// `Leader BTC: Binance · down - <reason>`.
pub fn leader_line(
    venue: RefVenue,
    coin: &str,
    state: &str,
    host: Option<&str>,
    time: Option<&str>,
    fallback: bool,
    reason: Option<&str>,
) -> String {
    let why = match reason {
        Some(reason) if state != "live" && !reason.is_empty() => format!(" - {reason}"),
        _ => String::new(),
    };
    match host {
        Some(host) => {
            let clock = match time {
                Some("event") => " · event time E",
                Some(_) => " · local time",
                None => "",
            };
            format!(
                "Leader {coin}{}: {host}{clock} · {state}{why}",
                if fallback { " fallback" } else { "" }
            )
        }
        None => format!("Leader {coin}: {} · {state}{why}", venue.name()),
    }
}

/// What the status is worked out from.
pub struct ShieldFacts<'a> {
    /// the read-only market feeds are on
    pub feeds_allowed: bool,
    pub rules: &'a [Rule],
    pub paused: bool,
    pub paused_reason: Option<&'a str>,
    /// the desk trades for real (the words of `dry` differ on a paper desk)
    pub desk_live: bool,
    /// every leader feed the desk follows
    pub leaders: &'a [ShieldLeader],
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ShieldView {
    /// "no_feeds" | "off" | "paused" | "dry" | "degraded" | "on"
    pub state: &'static str,
    /// the chip, word for word
    pub label: String,
    /// one sentence for the tooltip
    pub reason: String,
    /// enabled Anti-Snipe rules
    pub rules_on: usize,
    /// of them armed for a live desk
    pub rules_armed: usize,
    /// who paused the rules; `None` when they are not paused
    pub paused_by: Option<String>,
    /// "fallback" | "feed_down"
    pub degraded: Option<&'static str>,
    /// the leader feeds the enabled Anti-Snipe rules read
    pub leaders: Vec<ShieldLeader>,
}

/// Whether a rule is one of the Shield's: enabled, reads a leading market, pulls or holds makers.
pub fn is_anti_snipe(rule: &Rule) -> bool {
    rule.enabled
        && rule.triggers.iter().any(|t| t.leader().is_some())
        && rule.actions.iter().any(|a| {
            matches!(
                a,
                Action::CancelMakers { .. } | Action::PauseSmartMaker { .. }
            )
        })
}

/// Who paused the rules, from the reason the book keeps ("CANCEL ALL paused the rules").
pub fn paused_by(reason: Option<&str>) -> String {
    let reason = reason.unwrap_or_default().trim();
    if let Some(who) = reason.strip_suffix(" paused the rules") {
        return who.to_string();
    }
    if reason == "paused by hand" {
        return "the person".to_string();
    }
    if let Some(rule) = reason.strip_prefix("paused by rule ") {
        return format!("rule {rule}");
    }
    if reason.is_empty() {
        "the desk".to_string()
    } else {
        reason.to_string()
    }
}

const WHAT_IT_DOES: &str = "When a leader moves fast, the desk cancels its resting makers and holds the Smart Maker for a few seconds; stops and positions are never touched.";

/// The Shield's status.
pub fn shield_view(facts: &ShieldFacts) -> ShieldView {
    let snipe: Vec<&Rule> = facts.rules.iter().filter(|r| is_anti_snipe(r)).collect();
    let rules_on = snipe.len();
    let rules_armed = snipe.iter().filter(|r| r.live).count();

    // the leaders these rules read, each once, in the order venue then market
    let mut keys: Vec<(RefVenue, String)> = Vec::new();
    for rule in &snipe {
        for (venue, coin) in rule.triggers.iter().filter_map(Trigger::leader) {
            let feeds: &[RefVenue] = if venue == RefVenue::Any {
                &RefVenue::FEEDS
            } else {
                std::slice::from_ref(&venue)
            };
            for feed in feeds {
                if !keys.iter().any(|(v, c)| v == feed && c == coin) {
                    keys.push((*feed, coin.to_string()));
                }
            }
        }
    }
    keys.sort();
    let leader_of = |venue: RefVenue, coin: &str| -> ShieldLeader {
        facts
            .leaders
            .iter()
            .find(|l| l.venue == venue && l.coin == coin)
            .cloned()
            .unwrap_or_else(|| ShieldLeader::connecting(venue, coin))
    };
    let leaders: Vec<ShieldLeader> = if facts.feeds_allowed {
        keys.iter().map(|(v, c)| leader_of(*v, c)).collect()
    } else {
        Vec::new()
    };

    // what is wrong with the feeds, the worst first: a leader that is not live, then a fallback
    let mut down: Option<String> = None;
    let mut fallback: Option<String> = None;
    for rule in &snipe {
        for (venue, coin) in rule.triggers.iter().filter_map(Trigger::leader) {
            if venue == RefVenue::Any {
                // whichever venue moves first: blind only when none of them is live
                let read: Vec<ShieldLeader> = RefVenue::FEEDS
                    .iter()
                    .map(|feed| leader_of(*feed, coin))
                    .collect();
                let live: Vec<&ShieldLeader> = read.iter().filter(|l| l.live()).collect();
                if live.is_empty() {
                    down.get_or_insert_with(|| {
                        format!("no venue quotes {coin} now: a rule that reads it cannot fire")
                    });
                } else if live.iter().all(|l| l.fallback) {
                    fallback.get_or_insert_with(|| fallback_words(live[0]));
                }
                continue;
            }
            let leader = leader_of(venue, coin);
            if !leader.live() {
                down.get_or_insert_with(|| {
                    format!(
                        "{} {coin} is {}{}: a rule that reads it cannot fire",
                        venue.name(),
                        leader.state,
                        leader
                            .reason
                            .as_deref()
                            .filter(|r| !r.is_empty())
                            .map(|r| format!(" ({r})"))
                            .unwrap_or_default()
                    )
                });
            } else if leader.fallback {
                fallback.get_or_insert_with(|| fallback_words(&leader));
            }
        }
    }

    let view = |state: &'static str,
                label: &str,
                reason: String,
                paused_by: Option<String>,
                degraded: Option<&'static str>| ShieldView {
        state,
        label: label.to_string(),
        reason,
        rules_on,
        rules_armed,
        paused_by,
        degraded,
        leaders: leaders.clone(),
    };

    if !facts.feeds_allowed {
        return view(
            "no_feeds",
            "Shield BOOK ONLY",
            "Anti-Snipe Shield: the book only. Its rules read the public quotes of the leading venues, and the read-only market feeds are off, so no rule can fire.".to_string(),
            None,
            None,
        );
    }
    if rules_on == 0 {
        return view(
            "off",
            "Shield OFF",
            "Anti-Snipe Shield: the feeds are on, but no Anti-Snipe rule is switched on."
                .to_string(),
            None,
            None,
        );
    }
    if facts.paused {
        let who = paused_by(facts.paused_reason);
        return view(
            "paused",
            "Shield PAUSED",
            format!("Anti-Snipe Shield: PAUSED by {who} - the rules do not fire. Click to resume."),
            Some(who),
            None,
        );
    }
    if rules_armed == 0 {
        let reason = if facts.desk_live {
            "Anti-Snipe Shield: watching, but no rule is armed for a live desk: on this live desk the rules only alert what they would have done. Switch on \"Armed for a live desk\"."
        } else {
            "Anti-Snipe Shield: watching and acting on this paper desk, but no rule is armed for a live desk: there the rules would only alert. Switch on \"Armed for a live desk\"."
        };
        return view(
            "dry",
            "Shield DRY (alerts only)",
            reason.to_string(),
            None,
            None,
        );
    }
    if let Some(why) = down {
        return view(
            "degraded",
            "Shield DEGRADED (feed down)",
            format!("Anti-Snipe Shield: degraded. {why}."),
            None,
            Some("feed_down"),
        );
    }
    if let Some(why) = fallback {
        return view(
            "degraded",
            "Shield DEGRADED (fallback)",
            format!("Anti-Snipe Shield: degraded. {why}."),
            None,
            Some("fallback"),
        );
    }
    let armed = if rules_armed == rules_on {
        "on and armed for live".to_string()
    } else {
        format!("on, {rules_armed} of {rules_on} rules armed for live")
    };
    view(
        "on",
        "Shield ON",
        format!("Anti-Snipe Shield: {armed}. {WHAT_IT_DOES}"),
        None,
        None,
    )
}

/// The sentence of a leader read from the fallback stream.
fn fallback_words(leader: &ShieldLeader) -> String {
    let name = format!("{} {}", leader.venue.name(), leader.coin);
    match leader.reason.as_deref().filter(|r| !r.is_empty()) {
        // the leader's own reason already names the stream, the clock and the guard
        Some(reason) => format!(
            "{name} runs on the fallback stream ({reason}), without the venue's event time E: the rules still fire, a little later"
        ),
        None => {
            let host = leader.host.as_deref().unwrap_or("the spot stream");
            format!(
                "{name} is read from {host} by local arrival time with a 250 ms stutter guard, without the venue's event time E: the rules still fire, a little later"
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ref_move::MoveDirection;
    use crate::rules::{MakerScope, Match};

    fn preset(venue: RefVenue, coin: &str, live: bool) -> Rule {
        Rule {
            id: String::new(),
            name: format!("{coin} shock"),
            enabled: true,
            coin: "BTC".into(),
            match_: Match::All,
            triggers: vec![Trigger::ReferenceMove {
                venue,
                coin: coin.into(),
                bps: 15.0,
                window_ms: 2_000,
                direction: MoveDirection::Either,
            }],
            actions: vec![
                Action::CancelMakers {
                    scope: MakerScope::All,
                },
                Action::PauseSmartMaker { seconds: 10 },
            ],
            cooldown_s: 10,
            max_fires_per_hour: 20,
            max_notional_usd: None,
            live,
        }
    }

    fn direct(coin: &str) -> ShieldLeader {
        ShieldLeader::new(
            RefVenue::Binance,
            coin,
            "live",
            Some("fstream.binance.com".into()),
            Some("event"),
            false,
            None,
        )
    }

    fn twin(coin: &str) -> ShieldLeader {
        ShieldLeader::new(
            RefVenue::Binance,
            coin,
            "live",
            Some("stream.binance.com".into()),
            Some("local"),
            true,
            Some(
                "fstream.binance.com answered HTTP 451: reading stream.binance.com (spot) by local arrival time, 250 ms stutter guard"
                    .into(),
            ),
        )
    }

    fn coinbase(coin: &str, state: &str) -> ShieldLeader {
        ShieldLeader::new(
            RefVenue::Coinbase,
            coin,
            state,
            (state == "live").then(|| "ws-feed.exchange.coinbase.com".to_string()),
            (state == "live").then_some("local"),
            false,
            (state != "live").then(|| "Connection reset - retrying in 4 s".to_string()),
        )
    }

    fn status(
        feeds: bool,
        rules: &[Rule],
        paused: Option<&str>,
        desk_live: bool,
        leaders: &[ShieldLeader],
    ) -> ShieldView {
        shield_view(&ShieldFacts {
            feeds_allowed: feeds,
            rules,
            paused: paused.is_some(),
            paused_reason: paused,
            desk_live,
            leaders,
        })
    }

    #[test]
    fn the_lines_are_the_ones_the_page_prints() {
        assert_eq!(
            direct("BTC").line,
            "Leader BTC: fstream.binance.com · event time E · live"
        );
        assert_eq!(
            twin("BTC").line,
            "Leader BTC fallback: stream.binance.com · local time · live"
        );
        assert_eq!(
            coinbase("BTC", "live").line,
            "Leader BTC: ws-feed.exchange.coinbase.com · local time · live"
        );
        assert_eq!(
            ShieldLeader::connecting(RefVenue::Binance, "ETH").line,
            "Leader ETH: Binance · connecting"
        );
        assert_eq!(
            coinbase("BTC", "down").line,
            "Leader BTC: Coinbase · down - Connection reset - retrying in 4 s"
        );
        // the wire names the venue as the feeds list does
        let wire = serde_json::to_value(direct("BTC")).unwrap();
        assert_eq!(wire["venue"], "Binance");
        assert_eq!(wire["time"], "event");
        assert_eq!(wire["fallback"], false);
        assert_eq!(wire["host"], "fstream.binance.com");
    }

    /// Every combination of the facts gives exactly one of the six states, in the order of the
    /// module's list: nothing but "feeds on, a rule on, not paused, armed, leaders direct and live"
    /// can say ON.
    #[test]
    fn only_one_combination_says_on() {
        let leaders_of = |kind: u8| -> Vec<ShieldLeader> {
            match kind {
                0 => vec![direct("BTC")],
                1 => vec![twin("BTC")],
                2 => vec![],
                _ => vec![ShieldLeader::new(
                    RefVenue::Binance,
                    "BTC",
                    "down",
                    None,
                    None,
                    false,
                    Some("Connection reset - retrying in 4 s".into()),
                )],
            }
        };
        let mut seen = std::collections::BTreeSet::new();
        for feeds in [false, true] {
            for rule_on in [false, true] {
                for armed in [false, true] {
                    for paused in [false, true] {
                        for desk_live in [false, true] {
                            for kind in 0..4u8 {
                                let mut rule = preset(RefVenue::Binance, "BTC", armed);
                                rule.enabled = rule_on;
                                let view = status(
                                    feeds,
                                    &[rule],
                                    paused.then_some("CANCEL ALL paused the rules"),
                                    desk_live,
                                    &leaders_of(kind),
                                );
                                let want = if !feeds {
                                    "no_feeds"
                                } else if !rule_on {
                                    "off"
                                } else if paused {
                                    "paused"
                                } else if !armed {
                                    "dry"
                                } else if kind != 0 {
                                    "degraded"
                                } else {
                                    "on"
                                };
                                assert_eq!(
                                    view.state, want,
                                    "feeds {feeds} rule {rule_on} armed {armed} paused {paused} live {desk_live} leaders {kind}"
                                );
                                assert_eq!(view.label == "Shield ON", want == "on");
                                assert_eq!(view.paused_by.is_some(), want == "paused");
                                assert_eq!(view.degraded.is_some(), want == "degraded");
                                assert!(view.reason.starts_with("Anti-Snipe Shield: "));
                                seen.insert(view.label.clone());
                            }
                        }
                    }
                }
            }
        }
        assert_eq!(
            seen.into_iter().collect::<Vec<_>>(),
            vec![
                "Shield BOOK ONLY",
                "Shield DEGRADED (fallback)",
                "Shield DEGRADED (feed down)",
                "Shield DRY (alerts only)",
                "Shield OFF",
                "Shield ON",
                "Shield PAUSED",
            ]
        );
    }

    #[test]
    fn a_pause_names_who_paused_and_wins_over_everything_but_no_feeds_and_off() {
        let rules = [preset(RefVenue::Binance, "BTC", true)];
        for (reason, who) in [
            ("CANCEL ALL paused the rules", "CANCEL ALL"),
            ("FLATTEN ALL paused the rules", "FLATTEN ALL"),
            (
                "the dead man's switch paused the rules",
                "the dead man's switch",
            ),
            ("paused by hand", "the person"),
            ("paused by rule Stop the day", "rule Stop the day"),
        ] {
            let view = status(true, &rules, Some(reason), true, &[direct("BTC")]);
            assert_eq!(view.state, "paused");
            assert_eq!(view.label, "Shield PAUSED");
            assert_eq!(view.paused_by.as_deref(), Some(who));
            assert_eq!(
                view.reason,
                format!(
                    "Anti-Snipe Shield: PAUSED by {who} - the rules do not fire. Click to resume."
                )
            );
        }
        // resumed: ON again at once
        assert_eq!(
            status(true, &rules, None, true, &[direct("BTC")]).label,
            "Shield ON"
        );
    }

    #[test]
    fn the_fallback_stream_and_a_dead_leader_are_said_with_their_reason() {
        let rules = [preset(RefVenue::Binance, "BTC", true)];
        let view = status(true, &rules, None, true, &[twin("BTC")]);
        assert_eq!(view.label, "Shield DEGRADED (fallback)");
        assert_eq!(view.degraded, Some("fallback"));
        assert_eq!(
            view.reason,
            "Anti-Snipe Shield: degraded. Binance BTC runs on the fallback stream (fstream.binance.com answered HTTP 451: reading stream.binance.com (spot) by local arrival time, 250 ms stutter guard), without the venue's event time E: the rules still fire, a little later."
        );
        // said once: the stream, the clock and the guard are not repeated
        assert_eq!(view.reason.matches("250 ms stutter guard").count(), 1);
        // a fallback leader that gives no reason is still said whole
        let mut bare = twin("BTC");
        bare.reason = None;
        let view = status(true, &rules, None, true, &[bare]);
        assert_eq!(
            view.reason,
            "Anti-Snipe Shield: degraded. Binance BTC is read from stream.binance.com by local arrival time with a 250 ms stutter guard, without the venue's event time E: the rules still fire, a little later."
        );
        assert_eq!(
            view.leaders[0].line,
            "Leader BTC fallback: stream.binance.com · local time · live"
        );

        // a leader that is not live is worse than a fallback, and wins
        let rules = [
            preset(RefVenue::Binance, "BTC", true),
            preset(RefVenue::Coinbase, "BTC", true),
        ];
        let view = status(
            true,
            &rules,
            None,
            true,
            &[twin("BTC"), coinbase("BTC", "down")],
        );
        assert_eq!(view.label, "Shield DEGRADED (feed down)");
        assert_eq!(view.degraded, Some("feed_down"));
        assert!(
            view.reason
                .contains("Coinbase BTC is down (Connection reset - retrying in 4 s)"),
            "{}",
            view.reason
        );
        assert_eq!(view.leaders.len(), 2);

        // Coinbase quotes carry no event time: local time is its normal mode, not a degradation
        let rules = [preset(RefVenue::Coinbase, "BTC", true)];
        let view = status(true, &rules, None, true, &[coinbase("BTC", "live")]);
        assert_eq!(view.label, "Shield ON");
        assert_eq!(view.leaders[0].time, Some("local"));

        // a leader the desk does not follow yet is not live
        let view = status(true, &rules, None, true, &[]);
        assert_eq!(view.label, "Shield DEGRADED (feed down)");
        assert_eq!(view.leaders[0].line, "Leader BTC: Coinbase · connecting");
    }

    #[test]
    fn any_venue_is_blind_only_when_no_venue_is_live() {
        let rules = [preset(RefVenue::Any, "BTC", true)];
        let view = status(true, &rules, None, true, &[direct("BTC")]);
        assert_eq!(view.label, "Shield ON");
        // every venue it may read is listed, the ones not followed as connecting
        assert_eq!(view.leaders.len(), 4);
        // only the fallback is live
        let view = status(true, &rules, None, true, &[twin("BTC")]);
        assert_eq!(view.label, "Shield DEGRADED (fallback)");
        // the fallback and a direct venue: the direct one carries it
        let view = status(
            true,
            &rules,
            None,
            true,
            &[twin("BTC"), coinbase("BTC", "live")],
        );
        assert_eq!(view.label, "Shield ON");
        // none
        let view = status(true, &rules, None, true, &[coinbase("BTC", "down")]);
        assert_eq!(view.label, "Shield DEGRADED (feed down)");
        assert!(view.reason.contains("no venue quotes BTC now"));
    }

    #[test]
    fn counts_and_what_a_shield_rule_is() {
        let mut alert_only = preset(RefVenue::Binance, "BTC", true);
        alert_only.actions = vec![Action::Alert { text: None }];
        let mut no_leader = preset(RefVenue::Binance, "BTC", true);
        no_leader.triggers.clear();
        let mut off = preset(RefVenue::Binance, "ETH", true);
        off.enabled = false;
        // none of these is a Shield rule
        let none = [alert_only.clone(), no_leader.clone(), off.clone()];
        let view = status(true, &none, None, true, &[direct("BTC")]);
        assert_eq!((view.state, view.rules_on, view.rules_armed), ("off", 0, 0));
        assert!(view.leaders.is_empty());

        // one armed of two: ON, and the sentence says how many
        let two = [
            preset(RefVenue::Binance, "BTC", true),
            preset(RefVenue::Binance, "ETH", false),
            alert_only,
        ];
        let view = status(true, &two, None, true, &[direct("BTC"), direct("ETH")]);
        assert_eq!((view.state, view.rules_on, view.rules_armed), ("on", 2, 1));
        assert!(view.reason.contains("1 of 2 rules armed for live"));
        assert_eq!(
            view.leaders
                .iter()
                .map(|l| l.line.as_str())
                .collect::<Vec<_>>(),
            vec![
                "Leader BTC: fstream.binance.com · event time E · live",
                "Leader ETH: fstream.binance.com · event time E · live",
            ]
        );

        // DRY says what it means on each desk
        let dry = [preset(RefVenue::Binance, "BTC", false)];
        let live = status(true, &dry, None, true, &[direct("BTC")]);
        assert_eq!(live.label, "Shield DRY (alerts only)");
        assert!(live
            .reason
            .contains("on this live desk the rules only alert"));
        let paper = status(true, &dry, None, false, &[direct("BTC")]);
        assert_eq!(paper.label, "Shield DRY (alerts only)");
        assert!(paper.reason.contains("acting on this paper desk"));
        // with the feeds off nothing is listed
        assert!(status(false, &dry, None, true, &[direct("BTC")])
            .leaders
            .is_empty());
    }
}
