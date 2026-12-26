// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The leverage a margin estimate counts at (v1.2.3).
//!
//! Until 1.2.2 the desk answered `min(max, 10)` for a market whose leverage it had never read
//! (`Core::leverage_of`, source `"default"`): it is read only when the market is selected in the
//! header, so the order ticket, `$ Risk Sizing`, the 10-100 % buttons and the pairs counted the
//! margin of any other market at a flat 10x - the acceptance run of 1.2.2 found a carry whose
//! account was at 4x. 1.2.2 fixed that for Cash & Carry (`Core::carry_leverage`); this is the same
//! rule for every other estimate:
//!
//! * PAPER keeps its own leverage (the session's, or the default of the market);
//! * LIVE counts at the leverage the exchange named for that market (`activeAssetData`), read no
//!   longer than two minutes ago; the desk asks when an estimate first needs it, again when the
//!   reading is a minute old, and backs off while the exchange does not answer (the carry's
//!   `leverage_retry`, one ask at 3 s, 6 s, 12 s ... up to a minute, and not while the rate guard
//!   pushes back after an HTTP 429);
//! * until it is read, an estimate says so - `leverage_source: "unread"`, no margin, no
//!   `margin_ok` - instead of a number computed at 10x; a size that DEPENDS on the leverage (a share
//!   of the free margin) is not offered; a size that does not (a typed one, one from a dollar
//!   risk) is never held up by it: the exchange judges the margin of an order itself.

use super::*;

impl Core {
    /// The leverage of the account on `coin` that an estimate counts at, and whose it is: the paper
    /// session's (`"paper"`), or the account's own as Hyperliquid named it in the last two minutes
    /// (`"account"`). `Err`: why there is none yet, in the words the estimate shows.
    pub(super) fn account_leverage(
        &self,
        coin: &str,
        now: u64,
    ) -> Result<(LeverageSetting, &'static str), String> {
        if self.exec_mode != ExecMode::Live {
            return Ok((self.leverage_of(coin).0, "paper"));
        }
        let fresh = self
            .leverage
            .get(coin)
            .zip(self.leverage_known_ms.get(coin))
            .filter(|(_, at)| now.saturating_sub(**at) <= spot_desk::CARRY_LEVERAGE_MAX_AGE_MS);
        if let Some((setting, _)) = fresh {
            return Ok((*setting, "account"));
        }
        let name = self.display_name(coin);
        Err(
            match self
                .leverage_ask
                .get(coin)
                .and_then(|(_, error)| error.as_deref())
            {
                Some(error) => format!(
                    "leverage unread: Hyperliquid has not told the desk the account's leverage on {name} ({error}) - the desk asks again; the margin is not estimated at a guess"
                ),
                None => format!(
                    "leverage unread: the account's leverage on {name} is being read from Hyperliquid - the margin is estimated once it is read"
                ),
            },
        )
    }

    /// Live: an estimate that needs the account's leverage on `coin` asks for the reading when it
    /// is due (nothing in the last minute, not asked lately, not while the rate guard pushes back
    /// after a 429: [`Core::carry_leverage_wanted`], which a carry's preview uses the same way).
    pub(super) fn leverage_wanted(&mut self, coin: &str, now: u64) {
        self.carry_leverage_wanted(coin, now);
    }

    /// What the page's header says of the selected market's leverage: the source as it is, except
    /// that LIVE, before the exchange has named it, it is `"unread"` (the value shown is the
    /// market's default, a guess that no estimate is counted at). The selected market is kept
    /// read (`on_tick`), so a reading in the header is never more than a minute or so old.
    pub(super) fn leverage_source_shown(&self, source: &'static str) -> &'static str {
        if self.exec_mode == ExecMode::Live && source == "default" {
            "unread"
        } else {
            source
        }
    }

    /// The ticket counts its margin at the selected market's leverage: keep it read - while a page
    /// is showing it, and never ahead of what the start still owes the exchange (the read of
    /// every dex's open orders in a heavy minute) or when the address's minute has no room: a
    /// read of the leverage weighs 20, and costs nothing that cannot wait.
    pub(super) fn keep_selected_leverage_read(&mut self, now: u64) {
        if self.exec_mode != ExecMode::Live
            || self.selected.is_empty()
            || !self.page_attached()
            || self.poll.full_resync_owed
            || !self.ip_room_for(20)
        {
            return;
        }
        let coin = self.selected.clone();
        self.leverage_wanted(&coin, now);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hl_engines::risk::SizeBy;

    fn live(coin: &str) -> Core {
        let (mut core, _rx, _ui) = super::super::offline_core(4);
        core.exec_mode = ExecMode::Live;
        core.withdrawable = Some(1_000.0);
        core.on_ws(WsEvent::Book(super::super::synthetic_book(coin, 24.6, 3)));
        core
    }

    /// The exchange named the account's leverage on `coin`, `age_ms` ago.
    fn named(core: &mut Core, coin: &str, value: u32, age_ms: u64) {
        core.leverage
            .insert(coin.into(), LeverageSetting { value, cross: true });
        core.leverage_known_ms
            .insert(coin.into(), now_ms().saturating_sub(age_ms));
    }

    fn plan_of(core: &Core, coin: &str, leverage: Option<f64>) -> Value {
        core.order_plan(&OrderPlanParams {
            coin: coin.into(),
            is_buy: true,
            size_by: SizeBy::NotionalUsd(1_000.0),
            entry_px: Some(24.6),
            stop_px: Some(23.0),
            tp_px: None,
            maker: true,
            slippage_bps: None,
            leverage,
        })
        .unwrap()
    }

    /// LIVE: the leverage is the account's as the exchange named it, no older than two minutes.
    #[test]
    fn live_the_leverage_is_the_exchanges_until_it_is_old_and_never_a_default() {
        let mut core = live("SOAK2");
        let unread = core.account_leverage("SOAK2", now_ms()).unwrap_err();
        assert!(unread.starts_with("leverage unread: "), "{unread}");
        assert_eq!(
            core.leverage_of("SOAK2").1,
            "default",
            "what the header used to show"
        );
        assert_eq!(core.leverage_source_shown("default"), "unread");
        named(&mut core, "SOAK2", 3, 1_000);
        let (setting, source) = core.account_leverage("SOAK2", now_ms()).unwrap();
        assert_eq!((setting.value, source), (3, "account"));
        assert_eq!(core.leverage_source_shown("account"), "account");
        // two minutes old: read again before it is counted at
        named(
            &mut core,
            "SOAK2",
            3,
            spot_desk::CARRY_LEVERAGE_MAX_AGE_MS + 1_000,
        );
        assert!(core.account_leverage("SOAK2", now_ms()).is_err());
        // a read that failed says why
        core.leverage_ask
            .insert("SOAK2".into(), (now_ms(), Some("HTTP 503".into())));
        let failed = core.account_leverage("SOAK2", now_ms()).unwrap_err();
        assert!(
            failed.contains("HTTP 503") && failed.contains("asks again"),
            "{failed}"
        );
        // PAPER keeps its own
        core.exec_mode = ExecMode::Paper;
        let (_, source) = core.account_leverage("SOAK2", now_ms()).unwrap();
        assert_eq!(source, "paper");
        assert_eq!(core.leverage_source_shown("default"), "default");
    }

    /// The order plan: before the read it says "leverage unread" - no margin, no `margin_ok`, no
    /// warning counted at a guess - and the size and the risk are the same; after it, the margin
    /// is at the account's 3x; a leverage typed in the form is the person's.
    #[test]
    fn the_order_plan_says_unread_then_counts_at_the_accounts_leverage() {
        let mut core = live("SOAK2");
        let before = plan_of(&core, "SOAK2", None);
        assert_eq!(before["leverage_source"], "unread", "{before}");
        for field in ["leverage", "required_margin_usd", "margin_ok"] {
            assert!(before[field].is_null(), "{field}: {before}");
        }
        assert!(before["leverage_unread"]
            .as_str()
            .unwrap()
            .starts_with("leverage unread: "));
        assert!(
            before["warnings"].as_array().unwrap().iter().all(|w| !w
                .as_str()
                .unwrap()
                .contains("margin at")
                && !w.as_str().unwrap().contains("liquidation at")),
            "{before}"
        );
        named(&mut core, "SOAK2", 3, 0);
        let after = plan_of(&core, "SOAK2", None);
        assert_eq!(after["leverage_source"], "account");
        assert_eq!(after["leverage"], 3.0);
        let notional = after["notional_usd"].as_f64().unwrap();
        assert!(
            (after["required_margin_usd"].as_f64().unwrap() - notional / 3.0).abs() < 1e-6,
            "{after}"
        );
        assert_eq!(after["margin_ok"], true);
        // what does not depend on the leverage did not move
        for field in ["size", "notional_usd", "est_max_loss_usd", "fees_usd"] {
            assert_eq!(before[field], after[field], "{field}");
        }
        // typed in the form: the person's, with the margin counted at it, read or not
        let unread = live("SOAK2");
        let typed = plan_of(&unread, "SOAK2", Some(5.0));
        assert_eq!(
            (
                typed["leverage_source"].as_str(),
                typed["leverage"].as_f64()
            ),
            (Some("typed"), Some(5.0))
        );
        assert!((typed["required_margin_usd"].as_f64().unwrap() - notional / 5.0).abs() < 1e-6);
        // the size the person typed is not held up by it: the plan has it either way
        assert_eq!(before["size"], typed["size"]);
    }

    /// The 10-100 % buttons size from the free margin at the leverage: not offered until it is
    /// read, then the share of the free margin at 3x - the same as the arithmetic of the button.
    #[test]
    fn the_size_buttons_wait_for_the_leverage_and_then_count_at_it() {
        let mut core = live("SOAK2");
        let before = core.size_pct("SOAK2", 100.0, None, None).unwrap();
        assert!(
            before["usd"].is_null() && before["leverage"].is_null(),
            "{before}"
        );
        assert_eq!(before["leverage_source"], "unread");
        assert!(
            before["note"].as_str().unwrap().contains("leverage unread"),
            "{before}"
        );
        named(&mut core, "SOAK2", 3, 0);
        let after = core.size_pct("SOAK2", 100.0, None, None).unwrap();
        let want = tasks::usd_from_margin(1_000.0, 100.0, &[(3, 1.0)]).unwrap();
        assert!(
            (after["usd"].as_f64().unwrap() - want).abs() < 1e-9,
            "{after}"
        );
        assert_eq!(
            (
                after["leverage"].as_u64(),
                after["leverage_source"].as_str()
            ),
            (Some(3), Some("account"))
        );
        assert!(
            after["note"].as_str().unwrap().contains("at 3x cross"),
            "{after}"
        );
        // a pair: both legs are needed
        let mut pair = live("SOAK2");
        named(&mut pair, "SOAK2", 3, 0);
        let half = pair
            .size_pct("SOAK2", 50.0, Some("SOAK0"), Some(1.0))
            .unwrap();
        assert!(half["usd"].is_null(), "leg B unread: {half}");
        named(&mut pair, "SOAK0", 5, 0);
        let both = pair
            .size_pct("SOAK2", 50.0, Some("SOAK0"), Some(1.0))
            .unwrap();
        let want = tasks::usd_from_margin(1_000.0, 50.0, &[(3, 1.0), (5, 1.0)]).unwrap();
        assert!(
            (both["usd"].as_f64().unwrap() - want).abs() < 1e-9,
            "{both}"
        );
        // PAPER: its own leverage, as before
        let (mut paper, _rx, _ui) = super::super::offline_core(4);
        paper.exec_mode = ExecMode::Paper;
        let sized = paper.size_pct("SOAK2", 100.0, None, None).unwrap();
        assert_eq!(sized["leverage_source"], "paper");
        assert!(sized["usd"].as_f64().unwrap() > 0.0);
    }

    /// `$ Risk Sizing` (which a signal of the automation API sized by risk uses): the size is the
    /// loss at the stop over the distance - it does not depend on the leverage, so it is the same
    /// before the read and after it, and nothing is refused; only the margin waits for the read.
    #[test]
    fn risk_sizing_gives_its_size_at_once_and_its_margin_once_the_leverage_is_read() {
        let mut core = live("SOAK2");
        let params = |leverage| RiskParams {
            coin: "SOAK2".into(),
            is_buy: true,
            risk_usd: 50.0,
            stop_pct: 2.0,
            leverage,
            maker: true,
            leg_b: None,
            beta: None,
        };
        let before = core.risk_size(&params(None)).unwrap();
        assert_eq!(before["leverage_source"], "unread", "{before}");
        assert!(
            before["margin_usd"].is_null() && before["leverage"].is_null(),
            "{before}"
        );
        assert!(before["size"].as_str().unwrap().parse::<f64>().unwrap() > 0.0);
        named(&mut core, "SOAK2", 3, 0);
        let after = core.risk_size(&params(None)).unwrap();
        assert_eq!(
            after["size"], before["size"],
            "the size does not depend on the leverage"
        );
        assert_eq!(
            (
                after["leverage"].as_f64(),
                after["leverage_source"].as_str()
            ),
            (Some(3.0), Some("account"))
        );
        let notional = after["notional_usd"].as_f64().unwrap();
        assert!(
            (after["margin_usd"].as_f64().unwrap() - notional / 3.0).abs() < 1e-6,
            "{after}"
        );
        // typed
        let typed = live("SOAK2").risk_size(&params(Some(4.0))).unwrap();
        assert_eq!(
            (
                typed["leverage"].as_f64(),
                typed["leverage_source"].as_str()
            ),
            (Some(4.0), Some("typed"))
        );
        // a pair
        let mut pair = live("SOAK2");
        let legs = RiskParams {
            leg_b: Some("SOAK0".into()),
            beta: Some(1.0),
            ..params(None)
        };
        let unread = pair.risk_size(&legs).unwrap();
        assert!(unread["margin_usd"].is_null(), "{unread}");
        assert_eq!(unread["leverage_source"], "unread");
        named(&mut pair, "SOAK2", 3, 0);
        named(&mut pair, "SOAK0", 6, 0);
        let both = pair.risk_size(&legs).unwrap();
        assert_eq!(both["usd_per_leg"], unread["usd_per_leg"]);
        let per_leg = both["usd_per_leg"].as_f64().unwrap();
        let notional_b = both["notional_b_usd"].as_f64().unwrap();
        assert!(
            (both["margin_usd"].as_f64().unwrap() - (per_leg / 3.0 + notional_b / 6.0)).abs()
                < 1e-6,
            "{both}"
        );
    }

    /// The header's leverage block: LIVE before the exchange has named it, `unread`.
    #[test]
    fn the_headers_leverage_says_unread_before_it_is_read() {
        let mut core = live("SOAK2");
        core.selected = "SOAK2".into();
        let state = {
            let mut listener = core.ui.subscribe();
            core.push_state(now_ms());
            let mut state = Value::Null;
            while let Ok(message) = listener.try_recv() {
                let value: Value = serde_json::from_str(&message).unwrap();
                if value["t"] == "state" {
                    state = value;
                }
            }
            state
        };
        assert_eq!(
            state["selected"]["leverage"]["source"], "unread",
            "{}",
            state["selected"]
        );
        assert!(
            state["selected"]["leverage"]["value"].is_number(),
            "the selector still shows a value"
        );
    }
}
