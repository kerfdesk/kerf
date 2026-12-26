// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The stop of an entry a strategy sent (`script_runner.rs`). A strategy works with nobody looking on, so its stop goes
//! to the exchange with the fill itself, as the stop of a Smart Maker does, and never as a second request a while later
//! (audit of 1.3.0, finding 22). When the exchange refuses it because the price has already gone past it, there is
//! nothing left to wait for: the position is closed and said so.

use super::*;

/// A strategy is told of a refused stop once the retries have not helped for this long.
const REFUSED_SAID_MS: u64 = 3_000;

/// The leg byte of a strategy's IOC under the id of its stop.
pub(super) const STRATEGY_LEG: u8 = 11;
/// A stop whose entry has not filled is kept this long: the fill may come late (a re-sync after a gap).
const KEEP_UNFILLED_MS: u64 = 10 * 60_000;

/// Whether the exchange refused a trigger because the price is past it.
fn past_the_price(message: &str) -> bool {
    message.contains("TP/SL price")
}

impl Core {
    /// An IOC of a strategy with the stop and target of its script: they are placed on what fills, from its first fill.
    pub(super) fn strategy_entry(
        &mut self,
        order: &CopyOrderParams,
        stop: BracketConfig,
        now: u64,
    ) -> Result<Value, String> {
        let mid = self
            .mid_of(&order.coin)
            .ok_or("no price for this market yet")?;
        if stop.stop_pct.is_some() || stop.stop_px.is_some() {
            stop.validate(order.is_buy, mid)?;
        } else {
            stop.validate_take_profit(order.is_buy, mid)?;
        }
        let spec = self
            .market_spec(&order.coin)
            .ok_or_else(|| format!("unknown market {}", order.coin))?;
        let id = self.next_engine_id;
        self.next_engine_id += 1;
        let mut stop = Bracket::new(id, spec, order.is_buy, stop);
        stop.set_unattended();
        self.brackets.insert(id, stop);
        self.unfilled_stops
            .retain(|_, at| now.saturating_sub(*at) < KEEP_UNFILLED_MS);
        self.unfilled_stops.insert(id, now);
        let sent = self.copy_order_of(order, id, now, false);
        let nothing = sent
            .as_ref()
            .map_or(true, |v| v["sent"].as_array().is_none_or(Vec::is_empty));
        if nothing {
            self.brackets.remove(&id);
            self.unfilled_stops.remove(&id);
        }
        let mut answer = sent?;
        if !nothing {
            answer["stop"] = json!(id);
        }
        Ok(answer)
    }

    /// A stop kept for a fill that has not come yet.
    pub(super) fn stop_awaits_fill(&self, id: u32, now: u64) -> bool {
        self.unfilled_stops
            .get(&id)
            .is_some_and(|at| now.saturating_sub(*at) < KEEP_UNFILLED_MS)
    }

    /// What became of the stop of a strategy's entry (`ApiRequest::StrategyStop`). The first look says whose the stop
    /// of a Smart Maker or a Scaled Entry is: from then on it closes the position when it is refused past the price.
    pub(super) fn strategy_stop_view(&mut self, id: u32, now: u64) -> Value {
        if let Some(stop) = self.brackets.get_mut(&id).filter(|b| !b.unattended()) {
            stop.set_unattended();
            self.close_past_refused_stop(id, now);
        }
        let Some(stop) = self.brackets.get(&id) else {
            return json!({ "known": false });
        };
        json!({ "known": true, "armed": stop.sl_armed(), "refused": stop.refused_for(REFUSED_SAID_MS, now),
            "closing": stop.closing() })
    }

    /// The exchange has answered the placement of a stop. Refused with the price past it, a stop nobody looks after
    /// closes what it was to protect, and its task sends nothing more.
    pub(super) fn close_past_refused_stop(&mut self, id: u32, now: u64) {
        let Some(stop) = self.brackets.get(&id) else {
            return;
        };
        let Some((trigger, why)) = stop.refused_now().filter(|_| stop.unattended()) else {
            return;
        };
        let (coin, is_long) = (stop.coin().to_string(), stop.is_long());
        let gone_past = self.mid_of(&coin).is_some_and(|mid| {
            if is_long {
                mid <= trigger
            } else {
                mid >= trigger
            }
        });
        if !gone_past && !past_the_price(&why) {
            return;
        }
        let held = self.held_now(&coin);
        let on_its_side = if is_long { held } else { -held };
        // the fill may be ahead of the account's snapshot: the order only reduces, whatever its size
        let size = if on_its_side > Decimal::ZERO {
            stop.position().min(on_its_side)
        } else {
            stop.position()
        };
        if size <= Decimal::ZERO {
            return;
        }
        let shown = (trigger * 1e8).round() / 1e8;
        self.stop_task_of(
            id,
            &coin,
            "its exchange stop was refused, the price is past it: the task stops",
            now,
        );
        let sent = self.send_ioc(Owner::Manual, &coin, !is_long, size, true);
        let name = self.display_name(&coin);
        let text = match &sent {
            Ok(()) => format!("the exchange refused the stop at {shown} on {name}, the price is already past it: closing the position"),
            Err(error) => format!("the exchange refused the stop at {shown} on {name}, the price is already past it, and the position could not be closed ({error})"),
        };
        if let Some(stop) = self.brackets.get_mut(&id) {
            stop.set_closing(text.clone());
        }
        self.log_exec(
            "stop",
            "stop",
            &coin,
            text.clone(),
            if sent.is_ok() { "sent" } else { "failed" }.into(),
            sent.is_ok(),
            Timing::default(),
        );
        self.stop_alarm(id, &coin, text, now);
    }
}
