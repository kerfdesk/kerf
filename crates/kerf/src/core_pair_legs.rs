// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A leg of a pair closed outside of it: Close in Positions, a stop set on the position, another client. The pair kept
//! the leg in its books, and its own close, its stop or FLATTEN ALL then sold a position the person had opened on that
//! market since: reduce-only keeps an order from opening a position, not from closing somebody else's.
//!
//! The proof is the trade itself. Hyperliquid writes on every fill what the account held before it (`startPosition`),
//! so what is left after it is known of that very moment. A read of the account is no proof: it may be missing, behind,
//! or from before the pair, and a pair that believed it would drop a stop that is still needed.

use super::*;
use crate::bots::BotGrant;
use hl_engines::pairs_engine::Outside;

impl Core {
    /// Tells the open pair on this market what a trade that is not its own left of its leg. `start`: what the account
    /// held before the trade, as the exchange says (live). In PAPER the session's own count says it, fill by fill: the
    /// simulator's position may already have the trades behind this one in it.
    pub(super) fn pair_leg_outside(&mut self, fill: &Fill, start: Option<Decimal>, now: u64) {
        if self.pairs.is_empty() || self.fill_of_a_pair(fill) {
            return;
        }
        // A pair at work, and pairs that failed with a leg still held: the card of such a pair closes what it counts.
        // A closed one that wrote its leg off before the stream told of the trade has nothing there: it comes last.
        let (mut at_work, mut failed, mut over) = (Vec::new(), Vec::new(), Vec::new());
        for (id, pair) in &self.pairs {
            if !pair.coins().contains(&fill.coin.as_str()) {
                continue;
            }
            if pair.awaits_word(&fill.coin) {
                over.push(*id);
            } else if !pair.is_terminal() {
                at_work.push(*id);
            } else if pair.state() == PairState::Failed
                && pair.holds_position()
                && !pair.position_on(&fill.coin).is_zero()
            {
                failed.push(*id);
            }
        }
        // The account shows one net position, and with two pairs on the market nobody can say whose part the trade took.
        // What is known is that together they hold no more than the account does. A hand closes first what a failed pair
        // left, then the leg of the newest pair at work: the oldest has its own as long as there is enough.
        at_work.sort_unstable();
        failed.sort_unstable();
        if fill.cloid.is_some_and(|c| self.bot_owner(&c).is_some()) {
            return;
        }
        // What a bot holds there is by its own count, which has this trade in it already: the pair can have no more than
        // what the account holds besides. What a removed bot left is the account's, and its count follows nobody's
        // trades any more.
        let listed = self.bot_watched();
        let of_bots: Decimal = listed
            .iter()
            .filter_map(|grant| self.bots.accounts.book.row(grant.id, &fill.coin))
            .map(|row| row.v)
            .sum();
        if !of_bots.is_zero() && !self.bot_ready() {
            return;
        }
        let signed = if fill.is_buy { fill.sz } else { -fill.sz };
        let after = match self.exec_mode {
            ExecMode::Live => start.map(|held| held + signed),
            ExecMode::Paper => {
                let session = px::from_f64(self.journal_pnl.size_of(&fill.coin)).round_dp(8);
                let spot = self.universe.get(&fill.coin).is_some_and(|m| m.is_spot());
                Some(if spot {
                    // a token may have been in the wallet before the session's first trade of it
                    session.max(self.paper.spot_token(&fill.coin).total)
                } else {
                    session
                })
            }
        };
        let Some(after) = after else {
            return;
        };
        // by the stream, as `after` is: an answer may have run ahead of it
        let leg = |core: &Self, id: &u32| {
            core.pairs
                .get(id)
                .map_or(Decimal::ZERO, |pair| pair.streamed_on(&fill.coin))
        };
        // a sale takes from the long legs only: the short ones of other pairs are theirs whatever is left
        let (reduced, others): (Vec<u32>, Vec<u32>) = at_work
            .into_iter()
            .chain(failed)
            .partition(|id| (leg(self, id) > Decimal::ZERO) != fill.is_buy);
        let mut rest = after - of_bots - others.iter().map(|id| leg(self, id)).sum::<Decimal>();
        for id in reduced {
            self.pair_leg_judge(id, fill, rest, now);
            rest -= leg(self, &id);
        }
        for id in over {
            self.pair_leg_judge(id, fill, rest, now);
        }
    }

    /// Live, right after the start: what the bots did while the desk was off is not read yet, so nobody could say what a
    /// trade by hand takes from a leg beside them. No pair is opened there until it is, some seconds later.
    pub(super) fn pair_beside_unread_bot(&self, legs: [&String; 2]) -> Result<(), String> {
        if self.bot_ready() {
            return Ok(());
        }
        let bots = self.bot_watched();
        let beside = |coin: &String| {
            let trades = |bot: &BotGrant| bot.coins.is_empty() || bot.coins.contains(coin);
            bots.iter().any(trades)
        };
        match legs.into_iter().find(|coin| beside(coin)) {
            Some(coin) => Err(format!(
                "KERF is still reading what your bots did on {coin}: start the pair again in a few seconds"
            )),
            None => Ok(()),
        }
    }

    /// `rest`: the most this pair can have on the market of the trade.
    fn pair_leg_judge(&mut self, id: u32, fill: &Fill, rest: Decimal, now: u64) {
        let Some(pair) = self.pairs.get_mut(&id) else {
            return;
        };
        let (was, closing) = (pair.state(), pair.is_closing());
        let Some(outside) = pair.closed_outside(fill, rest, now) else {
            return;
        };
        // an entry still working, or a passive close sized on what is there no more, goes at once
        let commands = pair.after_outside(now);
        let (text, aloud) = match outside {
            Outside::Over(text) => (text.clone(), Some(text)),
            // an order may fill in many trades: the log has the size of each, the alert comes once
            Outside::Reduced { text, first } => {
                let alert = if closing {
                    "a part of it was closed outside the pair while it was closing: it closes what is left"
                } else if was == PairState::Opening {
                    "the position under one of its legs was closed outside the pair while it was opening: its entry is stopped, the pair goes on with what is left and does not make it up"
                } else if was == PairState::Failed {
                    "the position under a leg this failed pair still held was closed outside it in part: its card closes what is left"
                } else {
                    "the position under one of its legs was closed outside the pair, whole or in part: the pair goes on with what is left and does not make it up"
                };
                (text, first.then(|| alert.to_string()))
            }
        };
        // A leg left without the other, the spot of a carry whose short was liquidated too: the person hears it wherever
        // the desk is open.
        let level = if !closing && self.pairs.get(&id).is_some_and(|p| p.holds_position()) {
            AlertLevel::Critical
        } else {
            AlertLevel::Info
        };
        self.log_exec(
            Owner::Pair(id).label(),
            "outside",
            &fill.coin,
            text,
            "ok".into(),
            true,
            Timing::default(),
        );
        if let Some(words) = aloud {
            self.alert(level, &fill.coin, format!("pair#{id}: {words}"));
        }
        self.state_dirty = true;
        self.run_cmds(Owner::Pair(id), commands);
    }

    /// An order of a pair of this session, not a stop that carries its number.
    fn fill_of_a_pair(&self, fill: &Fill) -> bool {
        let Some(cloid) = fill.cloid.as_ref() else {
            return false;
        };
        cloid_session(cloid) == Some(hl_engines::current_cloid_session())
            && parse_cloid(cloid).is_some_and(|(id, leg, _)| {
                self.pairs.contains_key(&id) && leg != bracket::LEG_SL && leg != bracket::LEG_TP
            })
    }
}
