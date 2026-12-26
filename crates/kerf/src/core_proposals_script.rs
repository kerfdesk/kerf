// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! KERF Script strategies as a source of proposals (`source: "script"`, agent `script:<name>`).
//!
//! A strategy started in Propose mode never places an order: each signal that would have placed one
//! asks the queue instead, through [`ScriptProposalOp::Propose`], and that is the very function an MCP
//! agent's `propose_order` runs (`proposals_propose`): the limits per proposal and per hour, the queue
//! length, one waiting proposal per source and market, the time to live, PAUSE BOTS / CANCEL ALL /
//! FLATTEN ALL, the audit rows, the Agent Scorecard and the PAPER-only auto-confirm are the bus's, not
//! a copy of it. A person confirms or rejects on the desk page; nothing here can.
//!
//! What a strategy may ask of the queue is exactly three things and no more:
//!
//! * `Propose`: one proposal, a Smart Maker entry or a Chase Exit of the whole position. The core
//!   sets the source itself; the strategy's own name is the agent;
//! * `Status`: what became of one of ITS proposals (and whether the task it started still works), so
//!   the strategy follows what really happened and never believes in an order that was refused;
//! * `Withdraw`: take back a proposal of its own that still waits (the strategy was stopped, or it
//!   no longer wants it). It can only make a waiting proposal `cancelled`; it can never decide one.
//!
//! There is no confirm and no reject here, and the request is not reachable from MCP, the
//! automation API or a webhook (the extension guard of the core refuses it, and a test scans the
//! files that face them).

use super::*;

/// How much a strategy asks for.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ScriptSize {
    /// an entry of this many USD
    Usd(f64),
    /// an exit of the whole position, valued at the mid now (what a person's CHASE EXIT of 100% closes)
    WholePosition,
}

/// One proposal of a strategy, before the queue has looked at it.
#[derive(Debug, Clone)]
pub struct ScriptAsk {
    /// the strategy's name: what the queue, the audit and the Agent Scorecard call the agent
    pub name: String,
    pub coin: String,
    pub is_buy: bool,
    pub size: ScriptSize,
    /// `SmartMaker` (an entry) or `ChaseExit` (the way out): the bus has no other passive method a
    /// strategy uses, and no market order at all
    pub method: ProposalMethod,
    /// the script's `stop_loss_pct`, as a share of the mid now: it becomes the exchange stop the
    /// Smart Maker carries (the bus's stop is a price; the percentage is turned into one here)
    pub stop_pct: Option<f64>,
    /// a Smart Maker entry's urgency (none: passive; never `now`)
    pub urgency: Option<hl_engines::urgency::Urgency>,
    /// the signal and its numbers, in the strategy's words (cleaned like any source's text)
    pub reason: String,
    /// how long it waits for a person; none: the desk's default
    pub ttl_s: Option<u64>,
}

/// The only three things a strategy may ask of the proposal queue.
#[derive(Debug)]
pub enum ScriptProposalOp {
    Propose(ScriptAsk),
    /// what became of one of the strategy's own proposals
    Status {
        name: String,
        id: String,
    },
    /// take back one of its own proposals that still waits
    Withdraw {
        name: String,
        id: String,
        why: String,
    },
}

/// The name a strategy is filed under in the queue: cleaned and bounded like an MCP client's.
fn script_client(name: &str) -> String {
    let cleaned = clean_text(name, CLIENT_MAX_CHARS);
    if cleaned.is_empty() {
        "unknown".into()
    } else {
        cleaned
    }
}

/// A price at six significant digits (a stop the person reads, not a float's tail).
fn six_digits(price: f64) -> f64 {
    format!("{price:.5e}").parse().unwrap_or(price)
}

impl Core {
    /// The strategy side of the queue.
    pub(in crate::core) fn proposals_script(
        &mut self,
        op: ScriptProposalOp,
        now: u64,
    ) -> Result<Value, String> {
        let now = self.proposals_now(now);
        match op {
            ScriptProposalOp::Propose(ask) => {
                let origin = Origin {
                    source: ProposalSource::Script,
                    name: ask.name.clone(),
                };
                let answer = self.script_propose(ask, &origin, now);
                if let Err(why) = &answer {
                    self.proposals_note_refusal(&origin, why, now);
                }
                answer
            }
            ScriptProposalOp::Status { name, id } => self.script_status(&name, &id, now),
            ScriptProposalOp::Withdraw { name, id, why } => {
                let client = script_client(&name);
                let waiting = self.proposals.pending.iter().position(|p| {
                    p.id == id && p.source == ProposalSource::Script && p.client == client
                });
                if let Some(at) = waiting {
                    let proposal = self.proposals.pending.remove(at);
                    self.proposals.save_pending();
                    self.proposals_finish(
                        proposal,
                        ProposalStatus::Cancelled,
                        Some(format!("withdrawn by the strategy: {why}")),
                        None,
                        "core",
                        now,
                    );
                }
                // a proposal that is not waiting any more (a person was quicker) is only reported
                self.script_status(&name, &id, now)
            }
        }
    }

    /// A proposal of a strategy: the order is worked out from the desk's own state, then it goes
    /// through `proposals_propose`, the function an agent's proposal goes through.
    fn script_propose(
        &mut self,
        ask: ScriptAsk,
        origin: &Origin,
        now: u64,
    ) -> Result<Value, String> {
        if !matches!(
            ask.method,
            ProposalMethod::SmartMaker | ProposalMethod::ChaseExit
        ) {
            return Err(refuse(
                BAD_PROPOSAL,
                "a strategy proposes a Smart Maker entry or a Chase Exit: nothing else",
            ));
        }
        let coin = ask.coin.clone();
        let mid = self.mid_of(&coin).filter(|m| m.is_finite() && *m > 0.0);
        let size_usd = match ask.size {
            ScriptSize::Usd(usd) => usd,
            ScriptSize::WholePosition => {
                let position = self.held_now(&coin);
                if position.is_zero() {
                    return Err(refuse(
                        NO_POSITION,
                        format!("there is no position on {coin} to close"),
                    ));
                }
                let Some(mid) = mid else {
                    return Err(refuse(
                        "no_price",
                        format!("the desk has no price for {coin} yet: the exit cannot be valued"),
                    ));
                };
                round_to(to_f64(position.abs()) * mid, 2)
            }
        };
        // the script's stop-loss, as the price it is at now: the Smart Maker carries it to the exchange
        let stop_px = match (ask.method, ask.stop_pct) {
            (ProposalMethod::SmartMaker, Some(pct)) => {
                if !(pct.is_finite() && pct > 0.0 && pct < 50.0) {
                    return Err(refuse(
                        BAD_PROPOSAL,
                        "the stop distance of a strategy is above 0% and below 50%",
                    ));
                }
                let Some(mid) = mid else {
                    return Err(refuse(
                        "no_price",
                        format!("the desk has no price for {coin} yet: the stop cannot be placed"),
                    ));
                };
                let factor = if ask.is_buy {
                    1.0 - pct / 100.0
                } else {
                    1.0 + pct / 100.0
                };
                Some(six_digits(mid * factor))
            }
            _ => None,
        };
        self.proposals_propose(
            ProposeParams {
                origin: origin.clone(),
                coin,
                is_buy: ask.is_buy,
                size_usd,
                method: ask.method,
                limit_px: None,
                stop_px,
                reason: ask.reason,
                ttl_s: ask.ttl_s,
                urgency: ask
                    .urgency
                    .filter(|_| ask.method == ProposalMethod::SmartMaker),
            },
            now,
        )
    }

    /// What became of a proposal of this strategy (and only of its own): the agent's view of it,
    /// plus whether the task it started still works.
    fn script_status(&self, name: &str, id: &str, now: u64) -> Result<Value, String> {
        let client = script_client(name);
        let Some(p) = self
            .proposals
            .pending
            .iter()
            .chain(self.proposals.finished.iter())
            .find(|p| p.id == id && p.source == ProposalSource::Script && p.client == client)
        else {
            return Err(refuse(
                NO_SUCH_PROPOSAL,
                format!("no proposal {id} of this strategy"),
            ));
        };
        let mut view = agent_view(p, now);
        view["task_active"] = json!(p
            .execution
            .as_ref()
            .and_then(|e| e.task_id)
            .is_some_and(|task| self.chases.get(&task).is_some_and(|c| !c.is_terminal())));
        Ok(view)
    }
}

#[cfg(test)]
#[path = "core_proposals_script_tests.rs"]
mod tests;
