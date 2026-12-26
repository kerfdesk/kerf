// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Price alerts: a level drawn on the chart (or set by hand) that raises an alert once the price
//! reaches it. The price is the one the exchange's triggers follow - the mark of a perp, the book
//! mid of a spot pair - so an alert fires where a stop at that level would. A level can be a
//! horizontal price, a sloped line between two points of the chart (a trend line, a channel's
//! edge; its level moves with time) or a zone between two prices (a box: fires when the price
//! enters it, or leaves it). Each fires once and stays listed as fired until it is removed. They
//! are kept in the standing file, and the desk follows their markets while any of them waits.

use super::*;

/// The alerts' section of the standing store.
pub(super) const SECTION: &str = "price_alerts";
/// Alerts kept at once (fired ones included).
const MAX_ALERTS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlertWay {
    /// fires once the price is at or above the level
    Up,
    /// fires once the price is at or below the level
    Down,
}

/// How far a sloped line reaches beyond its two points.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LineExtend {
    /// between its two points only: the alert waits for the first and ends after the second
    None,
    /// on to the right of its second point (a trend line as drawn on a chart)
    #[default]
    Right,
    /// both ways
    Both,
}

/// A sloped line through two points of the chart: `(t1, p1)` and `(t2, p2)`, times in ms.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct AlertLine {
    pub t1: u64,
    pub p1: f64,
    pub t2: u64,
    pub p2: f64,
    #[serde(default)]
    pub extend: LineExtend,
}

impl AlertLine {
    fn checked(self) -> Result<AlertLine, String> {
        let prices = [self.p1, self.p2];
        if !prices.iter().all(|p| p.is_finite() && *p > 0.0) {
            return Err("a line needs two prices above zero".into());
        }
        if self.t1 == self.t2 {
            return Err("a line needs two points at different times".into());
        }
        // left to right
        Ok(if self.t1 < self.t2 {
            self
        } else {
            AlertLine {
                t1: self.t2,
                p1: self.p2,
                t2: self.t1,
                p2: self.p1,
                extend: self.extend,
            }
        })
    }

    /// The line's price at `t`, when the line reaches that time.
    pub fn level(&self, t: u64) -> Option<f64> {
        let reaches = match self.extend {
            LineExtend::None => t >= self.t1 && t <= self.t2,
            LineExtend::Right => t >= self.t1,
            LineExtend::Both => true,
        };
        if !reaches {
            return None;
        }
        let slope = (self.p2 - self.p1) / (self.t2 - self.t1) as f64;
        let level = self.p1 + slope * (t as f64 - self.t1 as f64);
        (level.is_finite() && level > 0.0).then_some(level)
    }
}

/// When a zone alert fires.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ZoneOn {
    /// the price comes inside the zone
    #[default]
    Enter,
    /// the price leaves it (either way)
    Exit,
}

/// A zone between two prices (a box drawn on the chart).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct AlertZone {
    pub lo: f64,
    pub hi: f64,
    #[serde(default)]
    pub on: ZoneOn,
}

impl AlertZone {
    fn checked(self) -> Result<AlertZone, String> {
        let (lo, hi) = (self.lo.min(self.hi), self.lo.max(self.hi));
        if !(lo.is_finite() && hi.is_finite() && lo > 0.0 && hi > lo) {
            return Err("a zone needs two different prices above zero".into());
        }
        Ok(AlertZone {
            lo,
            hi,
            on: self.on,
        })
    }

    fn inside(&self, price: f64) -> bool {
        price >= self.lo && price <= self.hi
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct AlertParams {
    pub coin: String,
    /// the level of a horizontal alert (left out for a line or a zone)
    #[serde(default)]
    pub px: f64,
    /// left out: up when the level is above the price now, down when below
    #[serde(default)]
    pub way: Option<AlertWay>,
    #[serde(default)]
    pub note: Option<String>,
    /// a sloped line instead of a price
    #[serde(default)]
    pub line: Option<AlertLine>,
    /// a zone instead of a price
    #[serde(default)]
    pub zone: Option<AlertZone>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PriceAlert {
    pub id: u32,
    pub coin: String,
    /// the level when the alert was set (a line's moves; a zone's is its low edge)
    pub px: f64,
    pub way: AlertWay,
    pub note: String,
    pub created_ms: u64,
    #[serde(default)]
    pub fired_ms: Option<u64>,
    #[serde(default)]
    pub fired_px: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<AlertLine>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<AlertZone>,
}

impl PriceAlert {
    /// The level the price is held against at `now` (`None`: a line not reaching `now`).
    fn level(&self, now: u64) -> Option<f64> {
        match &self.line {
            Some(line) => line.level(now),
            None => Some(self.px),
        }
    }

    fn crossed(&self, price: f64, now: u64) -> bool {
        if let Some(zone) = &self.zone {
            return match zone.on {
                ZoneOn::Enter => zone.inside(price),
                ZoneOn::Exit => !zone.inside(price),
            };
        }
        match (self.way, self.level(now)) {
            (_, None) => false,
            (AlertWay::Up, Some(level)) => price >= level,
            (AlertWay::Down, Some(level)) => price <= level,
        }
    }

    /// A line whose last point has passed, drawn not to reach beyond it: it can never fire.
    fn expired(&self, now: u64) -> bool {
        self.line
            .is_some_and(|l| l.extend == LineExtend::None && now > l.t2)
    }
}

impl Core {
    /// The price an alert on `coin` watches, if there is one now.
    fn alert_price(&self, coin: &str) -> Option<f64> {
        let market = self.universe.get(coin)?;
        let price = if market.is_spot() {
            self.books.get(coin).and_then(|b| b.mid())
        } else {
            self.ctxs
                .get(coin)
                .map(|c| c.mark_px)
                .or(market.ctx.map(|c| c.mark_px))
        };
        price.filter(|p| p.is_finite() && *p > 0.0)
    }

    pub(super) fn alert_add(&mut self, params: &AlertParams, now: u64) -> Result<Value, String> {
        if self.universe.get(&params.coin).is_none() {
            return Err(format!("unknown market {}", params.coin));
        }
        if params.line.is_some() && params.zone.is_some() {
            return Err("an alert is a price, a line or a zone, not two of them".into());
        }
        let line = params.line.map(AlertLine::checked).transpose()?;
        let zone = params.zone.map(AlertZone::checked).transpose()?;
        if let Some(l) = line {
            if l.extend == LineExtend::None && now > l.t2 {
                return Err("the line ends before now: it could never fire".into());
            }
        }
        if line.is_none() && zone.is_none() && !(params.px.is_finite() && params.px > 0.0) {
            return Err("an alert needs a price above zero".into());
        }
        if self.price_alerts.len() >= MAX_ALERTS {
            return Err(format!(
                "{MAX_ALERTS} alerts are kept already: remove one first"
            ));
        }
        let price = self.alert_price(&params.coin);
        // the level to compare with now: a line's where it is now (or where it starts)
        let level = match (&line, &zone) {
            (Some(l), _) => l.level(now).unwrap_or(l.p1),
            (None, Some(z)) => z.lo,
            (None, None) => params.px,
        };
        if let (Some(z), Some(price)) = (&zone, price) {
            let already = match z.on {
                ZoneOn::Enter => z.inside(price),
                ZoneOn::Exit => !z.inside(price),
            };
            if already {
                return Err(format!(
                    "the price ({price}) is already {} {}-{}: the alert would fire at once",
                    if z.on == ZoneOn::Enter {
                        "inside"
                    } else {
                        "outside"
                    },
                    z.lo,
                    z.hi
                ));
            }
        }
        if zone.is_none() && params.way.is_none() && price.is_none() {
            return Err(
                "no price for this market yet: say whether the alert waits for a rise (up) or a fall (down)"
                    .into(),
            );
        }

        let way = match (params.way, price) {
            (Some(way), _) => way,
            (None, Some(price)) if level >= price => AlertWay::Up,
            (None, _) => AlertWay::Down,
        };
        if zone.is_none() {
            let now_level = match &line {
                Some(l) => l.level(now),
                None => Some(params.px),
            };
            if let (Some(price), Some(now_level)) = (price, now_level) {
                let already = match way {
                    AlertWay::Up => price >= now_level,
                    AlertWay::Down => price <= now_level,
                };
                if already {
                    return Err(format!(
                        "the price ({price}) is already {} {}: the alert would fire at once",
                        if way == AlertWay::Up {
                            "at or above"
                        } else {
                            "at or below"
                        },
                        round_level(now_level)
                    ));
                }
            }
        }
        let id = self.next_engine_id;
        self.next_engine_id += 1;
        let note: String = params
            .note
            .as_deref()
            .unwrap_or_default()
            .chars()
            .take(120)
            .collect();
        self.price_alerts.push(PriceAlert {
            id,
            coin: params.coin.clone(),
            px: level,
            way,
            note,
            created_ms: now,
            fired_ms: None,
            fired_px: None,
            line,
            zone,
        });
        self.save_alerts();
        self.resync_subscriptions();
        self.state_dirty = true;
        Ok(json!({ "id": id, "way": way, "level": level }))
    }

    pub(super) fn alert_remove(&mut self, id: u32) -> Result<Value, String> {
        let before = self.price_alerts.len();
        self.price_alerts.retain(|a| a.id != id);
        if self.price_alerts.len() == before {
            return Err("no such alert".into());
        }
        self.save_alerts();
        self.resync_subscriptions();
        self.state_dirty = true;
        Ok(json!({ "id": id }))
    }

    /// A new price of `coin`: the alerts it reaches fire.
    pub(super) fn alerts_on_price(&mut self, coin: &str, now: u64) {
        if !self
            .price_alerts
            .iter()
            .any(|a| a.fired_ms.is_none() && a.coin == coin)
        {
            return;
        }
        let Some(price) = self.alert_price(coin) else {
            return;
        };
        let mut fired = Vec::new();
        for alert in self
            .price_alerts
            .iter_mut()
            .filter(|a| a.fired_ms.is_none() && a.coin == coin)
        {
            if alert.crossed(price, now) {
                alert.fired_ms = Some(now);
                alert.fired_px = Some(price);
                fired.push((alert.clone(), alert.level(now)));
            }
        }
        if fired.is_empty() {
            return;
        }
        for (alert, level) in fired {
            let name = self.display_name(&alert.coin);
            let what = match (&alert.zone, &alert.line) {
                (Some(z), _) => format!(
                    "{} the zone {}-{}",
                    if z.on == ZoneOn::Enter {
                        "entered"
                    } else {
                        "left"
                    },
                    z.lo,
                    z.hi
                ),
                (None, Some(_)) => format!(
                    "crossed its line {} at {}",
                    if alert.way == AlertWay::Up {
                        "upward"
                    } else {
                        "downward"
                    },
                    round_level(level.unwrap_or(alert.px))
                ),
                (None, None) => format!(
                    "{} {}",
                    if alert.way == AlertWay::Up {
                        "rose to"
                    } else {
                        "fell to"
                    },
                    alert.px
                ),
            };
            let text = format!(
                "price alert: {name} {what} ({price}){}",
                if alert.note.is_empty() {
                    String::new()
                } else {
                    format!(" - {}", alert.note)
                }
            );
            self.alert(AlertLevel::Critical, &alert.coin, text);
        }
        self.save_alerts();
        self.resync_subscriptions();
        self.state_dirty = true;
    }

    /// Markets with an alert still waiting (a line that ended before now waits no more).
    pub(super) fn alert_coins(&self) -> Vec<String> {
        let now = now_ms();
        self.price_alerts
            .iter()
            .filter(|a| a.fired_ms.is_none() && !a.expired(now))
            .map(|a| a.coin.clone())
            .collect()
    }

    fn save_alerts(&mut self) {
        let written = if self.price_alerts.is_empty() {
            self.standing.clear(SECTION)
        } else {
            self.standing.set(SECTION, &self.price_alerts)
        };
        if let Err(error) = written {
            tracing::warn!("price alerts not saved: {error}");
        }
    }

    /// What an earlier session left, once: the alerts of markets still listed.
    pub(super) fn restore_alerts(&mut self) {
        if self.alerts_restored {
            return;
        }
        self.alerts_restored = true;
        let Some(saved) = self.standing.get::<Vec<PriceAlert>>(SECTION) else {
            return;
        };
        let known: Vec<PriceAlert> = saved
            .into_iter()
            .filter(|a| self.universe.get(&a.coin).is_some())
            .take(MAX_ALERTS)
            .collect();
        for alert in &known {
            self.next_engine_id = self.next_engine_id.max(alert.id + 1);
        }
        self.price_alerts = known;
        self.resync_subscriptions();
    }
}

/// A line's level as a person reads it: 6 significant digits.
fn round_level(level: f64) -> f64 {
    if level <= 0.0 || !level.is_finite() {
        return level;
    }
    let digits = 6 - level.log10().floor() as i32 - 1;
    let scale = 10f64.powi(digits.clamp(0, 12));
    (level * scale).round() / scale
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mark(core: &mut Core, coin: &str, px: f64) {
        core.on_ws(WsEvent::AssetCtx {
            coin: coin.to_string(),
            ctx: AssetCtx {
                mark_px: px,
                oracle_px: px,
                mid_px: Some(px),
                ..AssetCtx::default()
            },
        });
    }

    #[test]
    fn an_alert_fires_once_at_its_level() {
        let (mut core, _rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        mark(&mut core, &coin, 10.0);
        let params = |px: f64, way: Option<AlertWay>| AlertParams {
            coin: coin.clone(),
            px,
            way,
            note: Some("range high".into()),
            line: None,
            zone: None,
        };
        let up = core
            .on_api(ApiRequest::AlertAdd(params(10.5, None)))
            .unwrap();
        assert_eq!(up["way"], json!("up"));
        let down = core
            .on_api(ApiRequest::AlertAdd(params(9.5, None)))
            .unwrap();
        assert_eq!(down["way"], json!("down"));
        let error = core
            .on_api(ApiRequest::AlertAdd(params(9.8, Some(AlertWay::Up))))
            .unwrap_err();
        assert!(error.contains("would fire at once"), "{error}");
        assert!(core.alert_coins().contains(&coin), "its market is followed");
        mark(&mut core, &coin, 10.4);
        assert!(core.price_alerts.iter().all(|a| a.fired_ms.is_none()));
        mark(&mut core, &coin, 10.6);
        let up_id = up["id"].as_u64().unwrap() as u32;
        let fired = core.price_alerts.iter().find(|a| a.id == up_id).unwrap();
        assert_eq!(fired.fired_px, Some(10.6));
        assert!(core
            .alerts
            .iter()
            .any(|a| a.message.contains("rose to 10.5") && a.message.contains("range high")));
        let count = core.alerts.len();
        mark(&mut core, &coin, 10.9);
        assert_eq!(core.alerts.len(), count, "once");
        // kept in the standing store with its fired state, removed by id
        let saved = core.standing.get::<Vec<PriceAlert>>(SECTION).unwrap();
        assert_eq!(saved.len(), 2);
        core.on_api(ApiRequest::AlertRemove { id: up_id }).unwrap();
        assert_eq!(core.price_alerts.len(), 1);
        assert!(core.on_api(ApiRequest::AlertRemove { id: up_id }).is_err());
    }

    fn params(coin: &str) -> AlertParams {
        AlertParams {
            coin: coin.to_string(),
            px: 0.0,
            way: None,
            note: None,
            line: None,
            zone: None,
        }
    }

    #[test]
    fn a_sloped_line_moves_its_level_with_time() {
        let line = AlertLine {
            t1: 1_000,
            p1: 10.0,
            t2: 3_000,
            p2: 12.0,
            extend: LineExtend::Right,
        };
        assert_eq!(line.level(2_000), Some(11.0));
        assert_eq!(line.level(5_000), Some(14.0), "extended to the right");
        assert_eq!(line.level(500), None);
        let both = AlertLine {
            extend: LineExtend::Both,
            ..line
        };
        assert_eq!(both.level(0), Some(9.0));
        let segment = AlertLine {
            extend: LineExtend::None,
            ..line
        };
        assert_eq!(segment.level(3_001), None);
        // drawn right to left: the same line
        let reversed = AlertLine {
            t1: 3_000,
            p1: 12.0,
            t2: 1_000,
            p2: 10.0,
            extend: LineExtend::Right,
        }
        .checked()
        .unwrap();
        assert_eq!(reversed, line);
        assert!(AlertLine { t2: 1_000, ..line }.checked().is_err());
        assert!(AlertLine { p2: -1.0, ..line }.checked().is_err());
    }

    #[test]
    fn a_line_alert_fires_where_the_line_is_now() {
        let (mut core, _rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        mark(&mut core, &coin, 10.0);
        let now = now_ms();
        // a rising line: 10.5 an hour ago, 11.5 an hour from now (11.0 now)
        let hour = 3_600_000;
        let rising = AlertLine {
            t1: now - hour,
            p1: 10.5,
            t2: now + hour,
            p2: 11.5,
            extend: LineExtend::Right,
        };
        let added = core
            .on_api(ApiRequest::AlertAdd(AlertParams {
                line: Some(rising),
                note: Some("trend".into()),
                ..params(&coin)
            }))
            .unwrap();
        assert_eq!(added["way"], json!("up"));
        assert!((added["level"].as_f64().unwrap() - 11.0).abs() < 0.01);
        // 10.9 is under the line now: nothing; 11.1 is over it: fires
        mark(&mut core, &coin, 10.9);
        assert!(core.price_alerts.iter().all(|a| a.fired_ms.is_none()));
        mark(&mut core, &coin, 11.1);
        let fired = &core.price_alerts[0];
        assert_eq!(fired.fired_px, Some(11.1));
        assert!(core
            .alerts
            .iter()
            .any(|a| a.message.contains("crossed its line upward") && a.message.contains("trend")));
        // a line the price is already over is refused
        let error = core
            .on_api(ApiRequest::AlertAdd(AlertParams {
                line: Some(AlertLine {
                    p1: 9.0,
                    p2: 9.5,
                    ..rising
                }),
                way: Some(AlertWay::Up),
                ..params(&coin)
            }))
            .unwrap_err();
        assert!(error.contains("would fire at once"), "{error}");
        // a segment that ended before now could never fire
        let error = core
            .on_api(ApiRequest::AlertAdd(AlertParams {
                line: Some(AlertLine {
                    t1: now - 2 * hour,
                    t2: now - hour,
                    extend: LineExtend::None,
                    ..rising
                }),
                ..params(&coin)
            }))
            .unwrap_err();
        assert!(error.contains("ends before now"), "{error}");
        // kept with its line across a restart of the store
        let saved = core.standing.get::<Vec<PriceAlert>>(SECTION).unwrap();
        assert_eq!(saved[0].line, Some(rising));
    }

    #[test]
    fn a_zone_alert_fires_on_entering_or_leaving() {
        let (mut core, _rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        mark(&mut core, &coin, 10.0);
        let enter = core
            .on_api(ApiRequest::AlertAdd(AlertParams {
                zone: Some(AlertZone {
                    lo: 10.8,
                    hi: 10.5,
                    on: ZoneOn::Enter,
                }),
                ..params(&coin)
            }))
            .unwrap();
        let leave = core
            .on_api(ApiRequest::AlertAdd(AlertParams {
                zone: Some(AlertZone {
                    lo: 9.5,
                    hi: 10.2,
                    on: ZoneOn::Exit,
                }),
                ..params(&coin)
            }))
            .unwrap();
        let id = |v: &Value| v["id"].as_u64().unwrap() as u32;
        let fired = |core: &Core, id: u32| {
            core.price_alerts
                .iter()
                .find(|a| a.id == id)
                .unwrap()
                .fired_ms
                .is_some()
        };
        mark(&mut core, &coin, 10.1);
        assert!(!fired(&core, id(&enter)) && !fired(&core, id(&leave)));
        mark(&mut core, &coin, 10.6);
        assert!(fired(&core, id(&enter)), "inside 10.5-10.8");
        assert!(fired(&core, id(&leave)), "out of 9.5-10.2");
        assert!(core
            .alerts
            .iter()
            .any(|a| a.message.contains("entered the zone 10.5-10.8")));
        // already inside: refused
        let error = core
            .on_api(ApiRequest::AlertAdd(AlertParams {
                zone: Some(AlertZone {
                    lo: 10.0,
                    hi: 11.0,
                    on: ZoneOn::Enter,
                }),
                ..params(&coin)
            }))
            .unwrap_err();
        assert!(error.contains("already inside"), "{error}");
        let both = core
            .on_api(ApiRequest::AlertAdd(AlertParams {
                zone: Some(AlertZone {
                    lo: 1.0,
                    hi: 2.0,
                    on: ZoneOn::Enter,
                }),
                line: Some(AlertLine {
                    t1: 0,
                    p1: 1.0,
                    t2: 1,
                    p2: 2.0,
                    extend: LineExtend::Both,
                }),
                ..params(&coin)
            }))
            .unwrap_err();
        assert!(both.contains("not two of them"));
    }

    #[test]
    fn alerts_saved_before_lines_read_back() {
        let old = json!([{ "id": 3, "coin": "BTC", "px": 100.0, "way": "up", "note": "",
                           "created_ms": 1, "fired_ms": null, "fired_px": null }]);
        let read: Vec<PriceAlert> = serde_json::from_value(old).unwrap();
        assert!(read[0].line.is_none() && read[0].zone.is_none());
        assert!(read[0].crossed(100.0, 0) && !read[0].crossed(99.0, 0));
    }
}
