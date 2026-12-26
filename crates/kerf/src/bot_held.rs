// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a bot still has in the world it trades in. A move to another world, a change of its markets and Chaos ask for it
//! and are refused while anything is left; the Bots page shows the same words.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// How the tokens of these spot pairs are sold: KERF does not do it for the bot.
pub fn sell_spot(pairs: &[String]) -> String {
    let pairs = pairs.join(", ");
    format!("KERF does not sell a bot's spot tokens: let the bot sell them, or sell them yourself with Sell in the order form of {pairs}")
}

/// Everything a bot still has in the world it trades in, on every dex (the core's `kerfHeld`).
#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Held {
    /// resting orders
    pub orders: usize,
    /// those of them that can open: a clean quit takes them off, the others stay
    #[serde(default)]
    pub opening: usize,
    /// orders with no answer yet
    pub sending: usize,
    /// the markets of its positions
    pub positions: Vec<String>,
    /// spot pairs it holds the tokens of, worth an order or more
    pub spot: Vec<String>,
    /// its works, by name: one whose quote is pulled has no order on the book
    pub works: Vec<String>,
}

impl Held {
    /// What is left, in words; none: nothing.
    pub fn words(&self) -> Option<String> {
        let many = |n: usize, one: &str, more: &str| match n {
            0 => None,
            1 => Some(format!("1 {one}")),
            n => Some(format!("{n} {more}")),
        };
        let named = |all: &[String], one: &str, more: &str| {
            many(all.len(), one, more).map(|text| format!("{text} ({})", all.join(", ")))
        };
        let parts: Vec<String> = [
            many(self.orders, "resting order", "resting orders"),
            many(
                self.sending,
                "order on its way (its answer has not come yet)",
                "orders on their way (their answers have not come yet)",
            ),
            named(&self.positions, "position", "positions"),
            named(&self.spot, "spot holding", "spot holdings"),
            named(&self.works, "kerfIntent at work", "kerfIntents at work"),
        ]
        .into_iter()
        .flatten()
        .collect();
        (!parts.is_empty()).then(|| parts.join(", "))
    }

    /// What ends it, by the words of the page's own buttons. Stop and close closes positions; the tokens of a spot pair
    /// it does not sell.
    pub fn way_out(&self) -> String {
        let press = if !self.positions.is_empty() {
            "press Stop and close on its card in Bots (F8)"
        } else if self.orders > 0 || !self.works.is_empty() {
            "press Stop, cancel all on its card in Bots (F8)"
        } else if self.spot.is_empty() {
            "try again in a few seconds"
        } else {
            return sell_spot(&self.spot);
        };
        match self.spot.is_empty() {
            true => press.to_string(),
            // a stopped bot sells nothing: the tokens first
            false => format!("{}, then {press}", sell_spot(&self.spot)),
        }
    }

    /// The refusal of a change that needs an empty world, or none.
    pub fn refusal(&self, bot: &str, change: &str) -> Option<String> {
        let left = self.words()?;
        Some(format!(
            "{bot} still holds {left} where it trades now: {}. {change} with nothing left behind",
            self.way_out()
        ))
    }

    /// The answer to `kerfHeld`: the counts, and the words the page shows (`left`: null when nothing is left).
    pub fn view(&self) -> Value {
        let mut view = serde_json::to_value(self).unwrap_or_default();
        view["left"] = json!(self.words());
        view["way_out"] = json!(self.way_out());
        view
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_names_what_is_left_and_what_to_press() {
        assert_eq!(Held::default().words(), None);
        assert_eq!(Held::default().refusal("mm", "Chaos changes"), None);
        let held = Held {
            orders: 2,
            positions: vec!["xyz:GOLD".into()],
            works: vec!["smart_maker on ETH (client_id mm-1)".into()],
            ..Default::default()
        };
        assert_eq!(
            held.refusal("mm", "A bot moves to another world").unwrap(),
            "mm still holds 2 resting orders, 1 position (xyz:GOLD), 1 kerfIntent at work (smart_maker on ETH (client_id mm-1)) \
             where it trades now: press Stop and close on its card in Bots (F8). A bot moves to another world with nothing left behind"
        );
        // a work whose quote is pulled, an order whose answer has not come, tokens of a spot pair: each holds the bot
        let one = |held: Held| (held.words().unwrap(), held.way_out());
        let work = Held {
            works: vec!["slice on SOL (client_id s)".into()],
            ..Default::default()
        };
        assert!(one(work).1.contains("Stop, cancel all"));
        let sending = Held {
            sending: 1,
            ..Default::default()
        };
        assert_eq!(one(sending).1, "try again in a few seconds");
        let spot = Held {
            spot: vec!["HYPE/USDC".into()],
            ..Default::default()
        };
        let (left, out) = one(spot);
        assert_eq!(left, "1 spot holding (HYPE/USDC)");
        // Stop and close does not sell the tokens: nobody is sent there for them
        assert!(
            out.contains("sell them yourself with Sell in the order form of HYPE/USDC")
                && !out.contains("Stop and close"),
            "{out}"
        );
        let both = Held {
            positions: vec!["ETH".into()],
            spot: vec!["HYPE/USDC".into()],
            ..Default::default()
        };
        let out = both.way_out();
        assert!(
            out.contains("HYPE/USDC")
                && out.ends_with("press Stop and close on its card in Bots (F8)"),
            "{out}"
        );
        assert_eq!(Held::default().view()["left"], Value::Null);
    }
}
