// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The tools of the MCP server (`crate::mcp`). Each one reads what the desk already has: the
//! core's view of a market, the recording, X-Ray, the Execution Journal, the positions. None of
//! them can place, change or cancel an order; `run_script_backtest` only runs a script over
//! history. `estimate_cost` and `explain_fill` read the one calculation of execution cost
//! (`hl_core::cost`): what an order would cost now, and what a fill of the journal did cost. `propose_order` is the one that asks for something: it puts a proposal in the desk's
//! queue, where it waits for a person to confirm it on the desk's own page (no tool, token or
//! route of MCP can do that), `get_proposals` reads what became of an agent's own and
//! `get_agent_scorecard` reads that agent's own row of the Agent Scorecard (never another's).
//! `propose_theme` and `propose_layout` ask for a look of the desk the same way: the proposal is
//! checked at the call as a person's own theme file or layout import would be, waits in the same
//! queue, and a person previews and applies it on the desk's own page; neither carries an order.

use serde_json::{json, Map, Value};

use crate::api::Shared;
use crate::core::{
    ApiRequest, LookKind, LookParams, McpProposalOp, Origin, ProposalMethod, ProposalSource,
    ProposeParams,
};
use crate::mcp::{Caller, ToolSpec};
use hl_core::candles::Interval;
use hl_core::now_ms;

pub static TOOLS: [ToolSpec; 13] = [
    ToolSpec {
        name: "get_market_microstructure",
        title: "Market microstructure",
        description: "The live order book of one Hyperliquid market as KERF computes it: mid, spread, the top levels with their size, \
the weighted book imbalance (OBI, -1 all asks .. +1 all bids, levels weighted by distance from the mid), VPIN (how one-sided the \
aggressive flow is over the last buckets of volume, 0..1), the latest absorptions (aggressive volume held at the best bid or ask), \
mark, oracle, funding and open interest. A market the desk does not follow yet is followed for 10 minutes from the first call: \
VPIN then needs about a minute of trades.",
        schema: schema_microstructure,
        backtest: false,
        proposals: false,
        creates: false,
        look: false,
    },
    ToolSpec {
        name: "get_orderflow_profile",
        title: "Order flow profile",
        description: "The order flow KERF recorded for one market over the last minutes: aggressive buying and selling, the cumulative \
delta by minute, the volume profile (point of control, 70% value area, the heaviest levels with their delta) and the open interest \
profile (new longs, new shorts, longs closing, shorts closing by price). Computed only from the desk's own recording: where it was \
not recording there is no data, and the coverage says so.",
        schema: schema_orderflow,
        backtest: false,
        proposals: false,
        creates: false,
        look: false,
    },
    ToolSpec {
        name: "get_whale_activity",
        title: "Whale activity (X-Ray)",
        description: "The large taker orders X-Ray saw with the account behind each and what it did with its position (OPEN, ADD or \
CLOSE LONG / SHORT, FLIP, LIQUIDATION; 'est.' until the account was read again), the large accounts found with their positions and \
liquidation prices, and the liquidation zones of the positions read. Only the accounts X-Ray read: not the whole market.",
        schema: schema_whales,
        backtest: false,
        proposals: false,
        creates: false,
        look: false,
    },
    ToolSpec {
        name: "analyze_trade_journal",
        title: "Trade journal analytics",
        description: "The Execution Journal of this desk over a range: realized P&L, fees and builder fees, win rate, profit factor, \
expectancy, drawdown, the equity curve, the P&L by day and by market, and the execution quality (maker share, markouts).",
        schema: schema_journal,
        backtest: false,
        proposals: false,
        creates: false,
        look: false,
    },
    ToolSpec {
        name: "get_portfolio_risk",
        title: "Portfolio risk",
        description: "The account's risk now: equity, margin in use, every position with its size, notional, entry, mark, unrealized \
P&L, liquidation price and distance, its exchange stop and take-profit, what works orders on it, and a stress test of every mark \
moved by -20% to +20%.",
        schema: schema_risk,
        backtest: false,
        proposals: false,
        creates: false,
        look: false,
    },
    ToolSpec {
        name: "estimate_cost",
        title: "Estimate an order's cost",
        description: "What an order of a dollar amount on a market would cost right now, from the desk's own cost calculation over the live book, three ways side by side: taker (crosses now: the taker fee and the walk through the book, no KERF fee), limit (the person's own resting limit or Smart Maker: the maker fee, no KERF fee) and algo (a post-only order of a KERF algorithm such as Passive TWAP: the maker fee and KERF's fee at the account's tier). Each way has its fees, KERF's part of them, its price against the mid, and the total in dollars, in basis points and per $1M traded. A resting order may never fill: its estimate is the cost of the fill when it comes. The answer's outlook says what is expected of the same size sent as a taker order, as a Smart Maker of the urgency given and as a Passive TWAP: the middle cost (half of such orders cost less), its quartiles, the time within which half are done and the chance of a complete fill the way it was meant - estimates from the queue model, not promises. Funding is not included. It reads; it does not trade.",
        schema: schema_estimate,
        backtest: false,
        proposals: false,
        creates: false,
        look: false,
    },
    ToolSpec {
        name: "explain_fill",
        title: "Explain a fill",
        description: "One fill of this desk's Execution Journal taken apart by the desk's own cost calculation: its fees and whose they are (the exchange's, KERF's), its price against the mid when its order was sent and when its ticket was opened, the overrun of a stop past its trigger, the markouts 1 s, 5 s and 30 s after it, and what the same fill would have paid in fees as a taker. The answer has the numbers and a few lines of plain words. A number that cannot be known is null. It reads; it does not trade.",
        schema: schema_explain,
        backtest: false,
        proposals: false,
        creates: false,
        look: false,
    },
    ToolSpec {
        name: "run_script_backtest",
        title: "Backtest a KERF Script",
        description: "Runs a KERF Script strategy over a market's Hyperliquid candles (and the recorded flow where the desk has it) and \
answers the backtest: trades, net P&L after fees and funding, win rate, profit factor, drawdown and the script's errors. History \
only: it never places an order.",
        schema: schema_backtest,
        backtest: true,
        proposals: false,
        creates: false,
        look: false,
    },
    ToolSpec {
        name: "propose_order",
        title: "Propose an order",
        description: "Proposes one order to the person at the desk. It does NOT place it: the proposal waits in the desk's queue, the \
person confirms or rejects it with one key on the desk's own page, and only a confirmed one is sent, through the same engines and \
guards as an order typed by hand. It expires after ttl_seconds (5 to 300; the desk's own default, 45 s unless the person changed it) if nobody decides, and is cancelled by PAUSE \
BOTS, CANCEL ALL and FLATTEN ALL. The desk's limits apply (by default $100 a proposal, $500 an hour, 10 waiting, one waiting per \
market for you): a refusal names the limit. Methods: smart_maker (a passive order that follows the touch; stop_price attaches an \
exchange stop; urgency normal or urgent lets it take what is left through the spread after 60 s or 15 s, passive never takes), limit (a post-only order at limit_price) and chase_exit (a reduce-only passive close of part or all of a position: \
side is the closing side, size_usd the part). The answer has the proposal id, its status (pending), when it expires and an estimate \
of its fee and slippage. reason is shown to the person: plain words, at most 280 characters. Read get_proposals for what became of it.",
        schema: schema_propose,
        backtest: false,
        proposals: true,
        creates: true,
        look: false,
    },
    ToolSpec {
        name: "get_proposals",
        title: "My proposals",
        description: "The status of the proposals this agent made: pending, executed (the desk started the order, with its task id and \
the fills so far), rejected, expired (nobody decided in time), cancelled (PAUSE BOTS, CANCEL ALL or FLATTEN ALL) or failed (the \
desk's own guards refused it when the person confirmed). A theme or layout proposal (kind theme or layout) is pending, applied \
(a layout also says the name it was saved as), rejected, expired, cancelled or refused (the desk's own checks refused it when the \
person applied it, with the reason). Status only: an agent cannot confirm, reject, apply or change a proposal.",
        schema: schema_proposals,
        backtest: false,
        proposals: true,
        creates: false,
        look: false,
    },
    ToolSpec {
        name: "get_agent_scorecard",
        title: "My scorecard",
        description: "How this agent's proposals did, from the desk's own records: how many were proposed, confirmed (by a person or by the \
PAPER auto-confirm), rejected, expired, cancelled or refused by a limit; how long decisions took; for the executed ones the volume, the \
P&L after fees (realized, with what is still open marked to market and kept apart), the fees, the markouts 5 s and 30 s after each fill, \
the slippage against the price at the proposal and the fill ratio; and for the ones that were not executed what the proposed size would \
have been worth 30 s and 5 min after the decision (no fees, no slippage). Only this agent's own row, for one mode (PAPER and LIVE are never \
added together) and range. A number that cannot be known is null. It reads; it does not trade.",
        schema: schema_scorecard,
        backtest: false,
        proposals: true,
        creates: false,
        look: false,
    },
    ToolSpec {
        name: "propose_theme",
        title: "Propose a theme",
        description: "Proposes a look for the desk (a theme) to the person at the desk. It does NOT change the look: the proposal waits in \
the desk's queue, the person previews it on the page (a preview saves nothing) and applies it or rejects it, and only an applied \
one is written, to kerf-theme.toml, through the same save as Setup > Appearance (the theme that was there is kept as \
kerf-theme.toml.bak and one click puts it back). theme has the structure of the theme file: name, author, colors and chart (token \
name -> #rgb, #rrggbb or #rrggbbaa), fonts (numbers, labels, headings: family, size_px, weight), shape, borders, panels (opacity), \
background (a plain image file name that already sits in the config folder, with dim and blur_px: never a URL or a path) and \
effects. The desk checks it as it checks a theme file and refuses at this call what a file would refuse, and also a key it does not \
know (a file only leaves it out): the refusal names the key and why, and no proposal is made. Text is plain words: no < or >. It \
expires after ttl_seconds (5 to 300; the desk's own default, 45 s unless the person changed it) if nobody decides, and is cancelled \
by PAUSE BOTS, CANCEL ALL and FLATTEN ALL. One theme waits for you at a time; all the proposals waiting together are held to the \
desk's limit. A theme is not an order: it never counts toward the dollar limits or your scorecard. reason is shown to the person: \
plain words, at most 280 characters. Read get_proposals for what became of it.",
        schema: schema_propose_theme,
        backtest: false,
        proposals: true,
        creates: true,
        look: true,
    },
    ToolSpec {
        name: "propose_layout",
        title: "Propose a layout",
        description: "Proposes an arrangement of the desk (a layout: the panels and where they stand, the tab, the charts, the look \
settings of a saved layout) to the person at the desk. It does NOT change the screen: the proposal waits in the desk's queue and the \
person sees the panels it holds, applies it or rejects it; an applied one is saved as a NEW saved layout named after you and the \
title you gave (never over another layout) and the person switches to it. layout is the layout member of one entry of a KERF layouts \
export file (v is 1 or 2; a version 2 layout holds a workspace of panels), name is its short title (at most 40 characters). The \
desk checks it as the page's import checks a layouts file and refuses at this call what the import refuses (no version, a newer \
format, a workspace with more than 120 parts or 10 levels, more than 128 KiB): the refusal says why and no proposal is made. What \
an import leaves out (a panel of a kind this desk does not have) is left out when it is applied, and script code is never taken. \
Text is plain words: no < or >. It expires after ttl_seconds (5 to 300; the desk's own default, 45 s unless the person changed it) \
and is cancelled by PAUSE BOTS, CANCEL ALL and FLATTEN ALL. One layout waits for you at a time. A layout is not an order and never \
counts toward the dollar limits or your scorecard. reason is shown to the person: plain words, at most 280 characters. Read \
get_proposals for what became of it.",
        schema: schema_propose_layout,
        backtest: false,
        proposals: true,
        creates: true,
        look: true,
    },
];

fn schema_microstructure() -> Value {
    json!({
        "type": "object",
        "properties": {
            "coin": { "type": "string", "description": "the market as Hyperliquid names it: BTC, ETH, HYPE, xyz:NVDA, kPEPE, HYPE/USDC" },
            "levels": { "type": "integer", "minimum": 1, "maximum": 20, "default": 10, "description": "book levels a side" }
        },
        "required": ["coin"],
        "additionalProperties": false
    })
}

fn schema_orderflow() -> Value {
    json!({
        "type": "object",
        "properties": {
            "coin": { "type": "string" },
            "minutes": { "type": "integer", "minimum": 5, "maximum": 1440, "default": 60 },
            "bucket": { "type": "number", "exclusiveMinimum": 0, "description": "price step of the profiles (default about 5 bps of the price)" }
        },
        "required": ["coin"],
        "additionalProperties": false
    })
}

fn schema_whales() -> Value {
    json!({
        "type": "object",
        "properties": {
            "coin": { "type": "string", "description": "a market (default: the one selected in the desk)" },
            "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 },
            "min_usd": { "type": "number", "minimum": 0, "description": "only orders at least this large" }
        },
        "additionalProperties": false
    })
}

fn schema_journal() -> Value {
    json!({
        "type": "object",
        "properties": {
            "range": { "type": "string", "enum": ["session", "today", "7d", "30d", "all"], "default": "30d" },
            "coin": { "type": "string", "description": "also answer this market's row of the per-market table" }
        },
        "additionalProperties": false
    })
}

fn schema_propose() -> Value {
    json!({
        "type": "object",
        "properties": {
            "coin": { "type": "string", "description": "the market as Hyperliquid names it: BTC, ETH, HYPE, xyz:NVDA, kPEPE, HYPE/USDC" },
            "side": { "type": "string", "enum": ["buy", "sell"], "description": "for chase_exit the closing side: sell closes a long, buy closes a short" },
            "size_usd": { "type": "number", "exclusiveMinimum": 0, "description": "notional in USD, at least 10 and within the desk's limit per proposal; for chase_exit the part of the position to close (capped to the position, and not held to the dollar limits)" },
            "method": { "type": "string", "enum": ["smart_maker", "limit", "chase_exit"], "default": "smart_maker" },
            "limit_price": { "type": "number", "exclusiveMinimum": 0, "description": "only for method limit: the price of the post-only order (it must not cross the book)" },
            "stop_price": { "type": "number", "exclusiveMinimum": 0, "description": "only for method smart_maker on a perp: an exchange stop for what it fills" },
            "urgency": { "type": "string", "enum": ["passive", "normal", "urgent"], "default": "passive", "description": "only for method smart_maker: passive rests until it is filled or cancelled and never takes; normal works up to 60 s, urgent up to 15 s, then what is left is taken through the spread at the taker fee" },
            "reason": { "type": "string", "maxLength": 280, "description": "why, in plain words: the person reads it before confirming" },
            "ttl_seconds": { "type": "integer", "minimum": 5, "maximum": 300, "description": "how long the proposal waits for a person; left out: the desk's default" }
        },
        "required": ["coin", "side", "size_usd"],
        "additionalProperties": false
    })
}

/// The colours of a theme: a token name -> a colour in quotes.
fn schema_theme_colors(what: &str) -> Value {
    json!({
        "type": "object",
        "description": what,
        "propertyNames": { "pattern": "^[a-z][a-z0-9-]{0,39}$" },
        "additionalProperties": { "type": "string", "pattern": "^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$" },
        "maxProperties": 128
    })
}

fn schema_theme_font(what: &str) -> Value {
    json!({
        "type": "object",
        "description": what,
        "properties": {
            "family": { "description": "a font name or a short list (1 to 4) such as [\"JetBrains Mono\", \"monospace\"]: letters, digits, spaces and hyphens", "oneOf": [{ "type": "string", "maxLength": 200 }, { "type": "array", "items": { "type": "string", "maxLength": 40 }, "minItems": 1, "maxItems": 4 }] },
            "size_px": { "type": "number", "minimum": 9, "maximum": 20 },
            "weight": { "type": "integer", "enum": [300, 400, 500, 600, 700, 800] }
        },
        "additionalProperties": false
    })
}

fn schema_propose_theme() -> Value {
    json!({
        "type": "object",
        "properties": {
            "theme": {
                "type": "object",
                "description": "the theme, as the theme file holds it (see the tool's description); only these keys",
                "properties": {
                    "name": { "type": "string", "maxLength": 60 },
                    "author": { "type": "string", "maxLength": 60 },
                    "colors": schema_theme_colors("interface colours by token name, \"#rrggbb\""),
                    "chart": schema_theme_colors("chart colours by name, \"#rrggbb\""),
                    "fonts": {
                        "type": "object",
                        "properties": {
                            "numbers": schema_theme_font("prices and sizes"),
                            "labels": schema_theme_font("labels and buttons"),
                            "headings": schema_theme_font("headings")
                        },
                        "additionalProperties": false
                    },
                    "shape": {
                        "type": "object",
                        "properties": {
                            "radius_card_px": { "type": "number", "minimum": 0, "maximum": 16 },
                            "radius_control_px": { "type": "number", "minimum": 0, "maximum": 16 },
                            "gap_px": { "type": "number", "minimum": 0, "maximum": 16 }
                        },
                        "additionalProperties": false
                    },
                    "borders": {
                        "type": "object",
                        "properties": {
                            "width_px": { "type": "number", "minimum": 0, "maximum": 3 },
                            "color": { "type": "string", "pattern": "^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$" },
                            "gradient": { "type": "array", "items": { "type": "string" }, "minItems": 2, "maxItems": 2 }
                        },
                        "additionalProperties": false
                    },
                    "panels": {
                        "type": "object",
                        "properties": { "opacity": { "type": "number", "minimum": 0.5, "maximum": 1 } },
                        "additionalProperties": false
                    },
                    "background": {
                        "type": "object",
                        "properties": {
                            "image": { "type": "string", "maxLength": 100, "description": "the file name of a png, jpg or webp that is in the config folder already: no folder, no URL" },
                            "dim": { "type": "number", "minimum": 0, "maximum": 0.95 },
                            "blur_px": { "type": "number", "minimum": 0, "maximum": 24 }
                        },
                        "additionalProperties": false
                    },
                    "effects": {
                        "type": "object",
                        "properties": { "animations": { "type": "boolean" }, "price_flash": { "type": "boolean" } },
                        "additionalProperties": false
                    }
                },
                "additionalProperties": false
            },
            "reason": { "type": "string", "maxLength": 280, "description": "why, in plain words: the person reads it before deciding" },
            "ttl_seconds": { "type": "integer", "minimum": 5, "maximum": 300, "description": "how long the proposal waits for a person; left out: the desk's default" }
        },
        "required": ["theme"],
        "additionalProperties": false
    })
}

fn schema_propose_layout() -> Value {
    json!({
        "type": "object",
        "properties": {
            "layout": { "type": "object", "description": "the layout member of one entry of a KERF layouts export file: {\"v\": 2, \"tab\": ..., \"charts\": ..., \"workspace\": ...}; at most 128 KiB", "required": ["v"] },
            "name": { "type": "string", "maxLength": 40, "description": "a short title for it, plain words; the saved layout is named after you and this title" },
            "reason": { "type": "string", "maxLength": 280, "description": "why, in plain words: the person reads it before deciding" },
            "ttl_seconds": { "type": "integer", "minimum": 5, "maximum": 300, "description": "how long the proposal waits for a person; left out: the desk's default" }
        },
        "required": ["layout"],
        "additionalProperties": false
    })
}

fn schema_proposals() -> Value {
    json!({
        "type": "object",
        "properties": {
            "id": { "type": "string", "description": "one proposal of this agent (default: the newest ones)" },
            "limit": { "type": "integer", "minimum": 1, "maximum": 50, "default": 10 }
        },
        "additionalProperties": false
    })
}

fn schema_scorecard() -> Value {
    json!({
        "type": "object",
        "properties": {
            "range": { "type": "string", "enum": ["session", "24h", "7d", "all"], "default": "7d", "description": "the proposals made in this desk's session, the last 24 hours, 7 days, or all the desk still holds (the last 300 finished)" },
            "mode": { "type": "string", "enum": ["paper", "live"], "description": "default: the mode this desk runs in; PAPER and LIVE are never added together" }
        },
        "additionalProperties": false
    })
}

fn schema_estimate() -> Value {
    json!({
        "type": "object",
        "properties": {
            "coin": { "type": "string", "description": "the market, as the desk names it (BTC, xyz:NVDA, HYPE/USDC)" },
            "is_buy": { "type": "boolean" },
            "usd": { "type": "number", "exclusiveMinimum": 0, "description": "the order's dollar amount" },
            "method": { "type": "string", "enum": ["taker", "limit", "algo"], "default": "taker", "description": "the way the answer leads with" },
            "px": { "type": "number", "exclusiveMinimum": 0, "description": "the price of the limit (default: the best price of its side)" },
            "urgency": { "type": "string", "enum": ["passive", "normal", "urgent", "now"], "default": "passive", "description": "the urgency of the Smart Maker in the outlook" },
            "twap_s": { "type": "number", "exclusiveMinimum": 0, "maximum": 86400, "default": 300, "description": "the duration of the Passive TWAP in the outlook, in seconds" }
        },
        "required": ["coin", "is_buy", "usd"],
        "additionalProperties": false
    })
}

fn schema_explain() -> Value {
    json!({
        "type": "object",
        "properties": {
            "trade_id": { "type": "integer", "minimum": 0, "description": "the fill's trade id, as the journal and its CSV name it" },
            "coin": { "type": "string", "description": "its market, when the id alone is not enough (PAPER numbers its trades from 1 at every start)" }
        },
        "required": ["trade_id"],
        "additionalProperties": false
    })
}

fn schema_risk() -> Value {
    json!({ "type": "object", "properties": {}, "additionalProperties": false })
}

fn schema_backtest() -> Value {
    json!({
        "type": "object",
        "properties": {
            "source": { "type": "string", "description": "the KERF Script (docs/kerf-script.md)" },
            "coin": { "type": "string" },
            "interval": { "type": "string", "enum": ["1m", "5m", "15m", "30m", "1h", "4h", "1d"], "default": "15m" },
            "bars": { "type": "integer", "minimum": 50, "maximum": 5000, "default": 500 },
            "inputs": { "type": "object", "additionalProperties": { "type": "number" } },
            "config": {
                "type": "object",
                "properties": {
                    "order_usd": { "type": "number" },
                    "initial_equity": { "type": "number" },
                    "slippage_bps": { "type": "number" },
                    "use_funding": { "type": "boolean" },
                    "stop_loss_pct": { "type": "number" },
                    "take_profit_pct": { "type": "number" }
                },
                "additionalProperties": false
            }
        },
        "required": ["source", "coin"],
        "additionalProperties": false
    })
}

/// The arguments a tool takes; anything else is refused by name.
fn only(args: &Value, allowed: &[&str]) -> Result<(), String> {
    if let Some(map) = args.as_object() {
        if let Some(key) = map.keys().find(|k| !allowed.contains(&k.as_str())) {
            return Err(format!(
                "unknown argument '{key}' (this tool takes: {})",
                allowed.join(", ")
            ));
        }
    }
    Ok(())
}

fn coin_arg(args: &Value, required: bool) -> Result<Option<String>, String> {
    match &args["coin"] {
        Value::Null if !required => Ok(None),
        Value::String(s) if !s.trim().is_empty() && s.len() <= 40 => Ok(Some(s.trim().to_string())),
        _ => Err("coin is a market name such as BTC, ETH or xyz:NVDA".into()),
    }
}

fn int_arg(args: &Value, key: &str, lo: u64, hi: u64, default: u64) -> Result<u64, String> {
    match &args[key] {
        Value::Null => Ok(default),
        v => v
            .as_u64()
            .filter(|n| (lo..=hi).contains(n))
            .ok_or_else(|| format!("{key} is a whole number from {lo} to {hi}")),
    }
}

fn num_arg(args: &Value, key: &str, lo: f64) -> Result<Option<f64>, String> {
    match &args[key] {
        Value::Null => Ok(None),
        v => v
            .as_f64()
            .filter(|n| n.is_finite() && *n >= lo)
            .map(Some)
            .ok_or_else(|| format!("{key} is a number of at least {lo}")),
    }
}

/// The proposal an agent's arguments describe, checked for shape only: the desk's own checks
/// (the market, the limits, the book) come when the core takes it.
fn propose_params(args: &Value, caller: &Caller) -> Result<ProposeParams, String> {
    only(
        args,
        &[
            "coin",
            "side",
            "size_usd",
            "method",
            "limit_price",
            "stop_price",
            "urgency",
            "reason",
            "ttl_seconds",
        ],
    )?;
    let coin = coin_arg(args, true)?.unwrap_or_default();
    let is_buy = match args["side"].as_str() {
        Some("buy") => true,
        Some("sell") => false,
        _ => return Err("side is buy or sell".into()),
    };
    let size_usd = num_arg(args, "size_usd", f64::MIN_POSITIVE)?.ok_or("size_usd is required")?;
    let method = match &args["method"] {
        Value::Null => ProposalMethod::SmartMaker,
        Value::String(m) if m == "smart_maker" => ProposalMethod::SmartMaker,
        Value::String(m) if m == "limit" => ProposalMethod::Limit,
        Value::String(m) if m == "chase_exit" => ProposalMethod::ChaseExit,
        _ => return Err("method is smart_maker, limit or chase_exit".into()),
    };
    let reason = match &args["reason"] {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        _ => return Err("reason is a text".into()),
    };
    Ok(ProposeParams {
        origin: Origin {
            source: ProposalSource::Mcp,
            name: caller.client.clone(),
        },
        coin,
        is_buy,
        size_usd,
        method,
        limit_px: num_arg(args, "limit_price", f64::MIN_POSITIVE)?,
        stop_px: num_arg(args, "stop_price", f64::MIN_POSITIVE)?,
        reason,
        ttl_s: match &args["ttl_seconds"] {
            Value::Null => None,
            _ => Some(int_arg(args, "ttl_seconds", 5, 300, 45)?),
        },
        urgency: match &args["urgency"] {
            Value::Null => None,
            Value::String(word) => match hl_engines::urgency::Urgency::parse(word) {
                Some(hl_engines::urgency::Urgency::Now) | None => {
                    return Err("urgency is passive, normal or urgent".into())
                }
                Some(hl_engines::urgency::Urgency::Passive) => None,
                some => some,
            },
            _ => return Err("urgency is passive, normal or urgent".into()),
        },
    })
}

/// The theme or layout an agent's arguments describe, checked for shape only: the desk's own checks
/// (the validator of the theme file, the page's import of a layout) come when the core takes it.
fn look_params(kind: LookKind, args: &Value, caller: &Caller) -> Result<LookParams, String> {
    let key = match kind {
        LookKind::Theme => "theme",
        LookKind::Layout => "layout",
    };
    let payload = match &args[key] {
        Value::Object(_) => args[key].clone(),
        _ => {
            return Err(format!(
                "{key} is an object, shaped as the {} file holds it",
                if kind == LookKind::Theme {
                    "theme"
                } else {
                    "layouts export"
                }
            ))
        }
    };
    let reason = match &args["reason"] {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        _ => return Err("reason is a text".into()),
    };
    let name = match &args["name"] {
        Value::Null => None,
        Value::String(text) if text.len() <= 400 => Some(text.clone()),
        _ => return Err("name is a short text: the title of the layout".into()),
    };
    Ok(LookParams {
        origin: Origin {
            source: ProposalSource::Mcp,
            name: caller.client.clone(),
        },
        kind,
        name,
        payload,
        reason,
        ttl_s: match &args["ttl_seconds"] {
            Value::Null => None,
            _ => Some(int_arg(args, "ttl_seconds", 5, 300, 45)?),
        },
    })
}

/// Runs a tool by name.
pub async fn call(
    state: &Shared,
    name: &str,
    args: &Value,
    caller: &Caller,
) -> Result<Value, String> {
    match name {
        "get_market_microstructure" => {
            only(args, &["coin", "levels"])?;
            let coin = coin_arg(args, true)?.unwrap_or_default();
            let levels = int_arg(args, "levels", 1, 20, 10)? as usize;
            core(state, ApiRequest::McpMarket { coin, levels }).await
        }
        "get_orderflow_profile" => {
            only(args, &["coin", "minutes", "bucket"])?;
            let coin = coin_arg(args, true)?.unwrap_or_default();
            let minutes = int_arg(args, "minutes", 5, 1_440, 60)?;
            let bucket = num_arg(args, "bucket", f64::MIN_POSITIVE)?;
            orderflow(state, coin, minutes, bucket).await
        }
        "get_whale_activity" => {
            only(args, &["coin", "limit", "min_usd"])?;
            let coin = coin_arg(args, false)?;
            let limit = int_arg(args, "limit", 1, 100, 20)? as usize;
            let min_usd = num_arg(args, "min_usd", 0.0)?.unwrap_or(0.0);
            core(
                state,
                ApiRequest::McpWhales {
                    coin,
                    limit,
                    min_usd,
                },
            )
            .await
        }
        "analyze_trade_journal" => {
            only(args, &["range", "coin"])?;
            let range = match &args["range"] {
                Value::Null => "30d".to_string(),
                Value::String(s) => s.clone(),
                _ => return Err("range is session, today, 7d, 30d or all".into()),
            };
            let coin = coin_arg(args, false)?;
            journal(state, &range, coin).await
        }
        "get_portfolio_risk" => {
            only(args, &[])?;
            core(state, ApiRequest::McpRisk).await
        }
        "estimate_cost" => {
            only(
                args,
                &["coin", "is_buy", "usd", "method", "px", "urgency", "twap_s"],
            )?;
            let coin = coin_arg(args, true)?.unwrap_or_default();
            let is_buy = args["is_buy"].as_bool().ok_or("is_buy is true or false")?;
            let usd = num_arg(args, "usd", f64::MIN_POSITIVE)?
                .ok_or("usd is the order's dollar amount")?;
            let method = match &args["method"] {
                Value::Null => None,
                Value::String(word) => Some(match word.as_str() {
                    "taker" => hl_core::cost::Method::Taker,
                    "limit" => hl_core::cost::Method::Limit,
                    "algo" => hl_core::cost::Method::Algo,
                    _ => return Err("method is taker, limit or algo".into()),
                }),
                _ => return Err("method is taker, limit or algo".into()),
            };
            let limit_px = num_arg(args, "px", f64::MIN_POSITIVE)?;
            let urgency = match &args["urgency"] {
                Value::Null => None,
                Value::String(word) => Some(
                    hl_engines::urgency::Urgency::parse(word)
                        .ok_or("urgency is passive, normal, urgent or now")?,
                ),
                _ => return Err("urgency is passive, normal, urgent or now".into()),
            };
            let twap_s = num_arg(args, "twap_s", f64::MIN_POSITIVE)?;
            core(
                state,
                ApiRequest::EstimateCost {
                    coin,
                    is_buy,
                    usd,
                    method,
                    limit_px,
                    urgency,
                    twap_s,
                },
            )
            .await
        }
        "explain_fill" => {
            only(args, &["trade_id", "coin"])?;
            let tid = args["trade_id"]
                .as_u64()
                .ok_or("trade_id is the fill's trade id (a whole number)")?;
            let coin = coin_arg(args, false)?;
            crate::api::cost_api::explain_fill(state, tid, coin.as_deref()).await
        }
        "run_script_backtest" => {
            only(
                args,
                &["source", "coin", "interval", "bars", "inputs", "config"],
            )?;
            backtest(state, args).await
        }
        "propose_order" => {
            let params = propose_params(args, caller)?;
            core(
                state,
                ApiRequest::McpProposal(McpProposalOp::Propose(params)),
            )
            .await
        }
        "propose_theme" => {
            only(args, &["theme", "reason", "ttl_seconds"])?;
            let params = look_params(LookKind::Theme, args, caller)?;
            core(
                state,
                ApiRequest::McpProposal(McpProposalOp::ProposeLook(params)),
            )
            .await
        }
        "propose_layout" => {
            only(args, &["layout", "name", "reason", "ttl_seconds"])?;
            let params = look_params(LookKind::Layout, args, caller)?;
            core(
                state,
                ApiRequest::McpProposal(McpProposalOp::ProposeLook(params)),
            )
            .await
        }
        "get_proposals" => {
            only(args, &["id", "limit"])?;
            let id = match &args["id"] {
                Value::Null => None,
                Value::String(id) if !id.trim().is_empty() && id.len() <= 40 => {
                    Some(id.trim().to_string())
                }
                _ => return Err("id is a proposal id such as pr-1a2b3c4d".into()),
            };
            let limit = int_arg(args, "limit", 1, 50, 10)? as usize;
            core(
                state,
                ApiRequest::McpProposal(McpProposalOp::Mine {
                    origin: Origin {
                        source: ProposalSource::Mcp,
                        name: caller.client.clone(),
                    },
                    id,
                    limit,
                }),
            )
            .await
        }
        "get_agent_scorecard" => {
            only(args, &["range", "mode"])?;
            let text = |key: &str| -> Result<Option<String>, String> {
                match &args[key] {
                    Value::Null => Ok(None),
                    Value::String(s) if s.len() <= 12 => Ok(Some(s.clone())),
                    _ => Err(format!("{key} is a short text")),
                }
            };
            core(
                state,
                ApiRequest::McpProposal(McpProposalOp::Scorecard {
                    origin: Origin {
                        source: ProposalSource::Mcp,
                        name: caller.client.clone(),
                    },
                    range: text("range")?.unwrap_or_else(|| "7d".into()),
                    mode: text("mode")?,
                }),
            )
            .await
        }
        other => Err(format!("there is no tool {other:?}")),
    }
}

async fn core(state: &Shared, request: ApiRequest) -> Result<Value, String> {
    state.core.read().await.request(request).await
}

/// A round price step of about 5 bps of `px`, not under the tick.
pub fn profile_bucket(px: f64, tick: f64) -> f64 {
    if !(px.is_finite() && px > 0.0) {
        return tick.max(f64::MIN_POSITIVE);
    }
    let raw = px * 0.000_5;
    let power = 10f64.powf(raw.log10().floor());
    let step = [1.0, 2.0, 2.5, 5.0, 10.0]
        .iter()
        .map(|m| m * power)
        .find(|s| *s >= raw)
        .unwrap_or(10.0 * power);
    if tick > 0.0 {
        (step / tick).round().max(1.0) * tick
    } else {
        step
    }
}

/// The point of control and the 70% value area of a profile `[level, buy, sell]`.
pub fn value_area(profile: &[(f64, f64, f64)], bucket: f64) -> Option<(f64, f64, f64)> {
    let volumes: Vec<f64> = profile.iter().map(|(_, b, s)| b + s).collect();
    let total: f64 = volumes.iter().sum();
    if profile.is_empty() || total <= 0.0 {
        return None;
    }
    let poc = volumes
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.total_cmp(b.1))
        .map(|(i, _)| i)?;
    let (mut lo, mut hi, mut inside) = (poc, poc, volumes[poc]);
    while inside < total * 0.7 && (lo > 0 || hi + 1 < volumes.len()) {
        let below = if lo > 0 { volumes[lo - 1] } else { -1.0 };
        let above = if hi + 1 < volumes.len() {
            volumes[hi + 1]
        } else {
            -1.0
        };
        if above >= below {
            hi += 1;
            inside += above;
        } else {
            lo -= 1;
            inside += below;
        }
    }
    Some((
        profile[poc].0 + bucket / 2.0,
        profile[lo].0,
        profile[hi].0 + bucket,
    ))
}

async fn orderflow(
    state: &Shared,
    coin: String,
    minutes: u64,
    bucket: Option<f64>,
) -> Result<Value, String> {
    let market = core(
        state,
        ApiRequest::McpMarket {
            coin: coin.clone(),
            levels: 1,
        },
    )
    .await?;
    let (dir, live) = crate::api::record_place(state).await?;
    let mid = market["mid"].as_f64().unwrap_or(f64::NAN);
    let tick = market["tick"].as_f64().unwrap_or(0.0);
    let bucket = bucket.unwrap_or_else(|| profile_bucket(mid, tick));
    let to = now_ms();
    let from = to.saturating_sub(minutes * 60_000);
    let name = coin.clone();
    let (flow, oi) = tokio::task::spawn_blocking(move || {
        (
            crate::recorder::read_flow(&dir, &name, from, to, 60_000, bucket, live),
            crate::recorder::read_oi_profile(&dir, &name, from, to, bucket, live),
        )
    })
    .await
    .map_err(|_| "the recording could not be read".to_string())?;
    let flow = flow.map_err(|e| format!("the recording could not be read: {e}"))?;
    let (buy, sell, buy_usd, sell_usd, trades) =
        flow.bars
            .iter()
            .fold((0.0, 0.0, 0.0, 0.0, 0u64), |(b, s, bu, su, n), bar| {
                (
                    b + bar.buy,
                    s + bar.sell,
                    bu + bar.buy_usd,
                    su + bar.sell_usd,
                    n + bar.trades,
                )
            });
    let mut cvd = 0.0;
    let cvd_by_minute: Vec<Value> = flow
        .bars
        .iter()
        .map(|bar| {
            cvd += bar.buy - bar.sell;
            json!([bar.t_ms, round(cvd, 6)])
        })
        .collect();
    let covered: u64 = flow
        .coverage
        .intervals
        .iter()
        .map(|(a, b)| b.min(&to).saturating_sub(*a.max(&from)))
        .sum();
    let mut heavy: Vec<&(f64, f64, f64)> = flow.profile.iter().collect();
    heavy.sort_by(|a, b| (b.1 + b.2).total_cmp(&(a.1 + a.2)));
    let levels: Vec<Value> = heavy
        .iter()
        .take(12)
        .map(|(level, b, s)| {
            json!({ "level": level, "buy": round(*b, 6), "sell": round(*s, 6), "delta": round(b - s, 6) })
        })
        .collect();
    let area = value_area(&flow.profile, bucket);
    let oi = match oi {
        Ok(read) => {
            let t = &read.totals;
            let mut by_net: Vec<&crate::recorder::OiLevel> = read.levels.iter().collect();
            by_net.sort_by(|a, b| {
                let net = |l: &crate::recorder::OiLevel| {
                    (l.new_longs - l.longs_closing).abs() + (l.new_shorts - l.shorts_closing).abs()
                };
                net(b).total_cmp(&net(a))
            });
            json!({
                "new_longs": round(t.new_longs, 6),
                "new_shorts": round(t.new_shorts, 6),
                "longs_closing": round(t.longs_closing, 6),
                "shorts_closing": round(t.shorts_closing, 6),
                "net_longs": round(t.new_longs - t.longs_closing, 6),
                "net_shorts": round(t.new_shorts - t.shorts_closing, 6),
                "unplaced_oi": round(read.unplaced_oi, 6),
                "intervals": read.intervals,
                "skipped_intervals": read.skipped,
                "levels": by_net.iter().take(8).map(|l| json!({
                    "level": l.level,
                    "new_longs": round(l.new_longs, 6),
                    "new_shorts": round(l.new_shorts, 6),
                    "longs_closing": round(l.longs_closing, 6),
                    "shorts_closing": round(l.shorts_closing, 6),
                })).collect::<Vec<_>>(),
                "units": "coins",
            })
        }
        Err(e) => json!({ "error": e.to_string() }),
    };
    Ok(json!({
        "coin": coin,
        "from_ms": from,
        "to_ms": to,
        "bucket": bucket,
        "mid": market["mid"],
        "totals": {
            "buy": round(buy, 6),
            "sell": round(sell, 6),
            "delta": round(buy - sell, 6),
            "buy_usd": round(buy_usd, 2),
            "sell_usd": round(sell_usd, 2),
            "delta_usd": round(buy_usd - sell_usd, 2),
            "trades": trades,
            "units": "coins and USD",
        },
        "cvd_by_minute": cvd_by_minute,
        "volume_profile": {
            "poc": area.map(|a| a.0),
            "value_area_low": area.map(|a| a.1),
            "value_area_high": area.map(|a| a.2),
            "heaviest_levels": levels,
        },
        "open_interest_profile": oi,
        "coverage": {
            "recorded_share": if to > from { round(covered as f64 / (to - from) as f64, 3) } else { 0.0 },
            "intervals": flow.coverage.intervals,
            "first_record_ms": flow.coverage.first_ms,
            "dropped_records": flow.dropped,
            "truncated": flow.truncated,
        },
        "note": "from this desk's own recording of Hyperliquid's trades and open interest; where it was not recording there is no data",
    }))
}

async fn journal(state: &Shared, range: &str, coin: Option<String>) -> Result<Value, String> {
    let (info, data, range, from_ms) = crate::api::read_journal(state, Some(range)).await?;
    let report = crate::analytics::analytics(&data, from_ms, now_ms());
    let summary = data.summary(range, from_ms, info["dropped"].as_u64().unwrap_or(0));
    let mut answer = json!({
        "range": range.as_str(),
        "network": info["network"],
        "mode": info["mode"],
        "analytics": serde_json::to_value(report).map_err(|e| e.to_string())?,
        "by_market": serde_json::to_value(&summary).map_err(|e| e.to_string())?,
        "skipped_lines": data.skipped_lines,
    });
    if let Some(coin) = coin {
        let row = answer["by_market"]["rows"]
            .as_array()
            .and_then(|rows| rows.iter().find(|r| r["coin"] == coin.as_str()))
            .cloned();
        answer["market"] = row.unwrap_or_else(
            || json!({ "coin": coin, "note": "no fills of this market in the range" }),
        );
    }
    Ok(answer)
}

async fn backtest(state: &Shared, args: &Value) -> Result<Value, String> {
    let interval = match args["interval"].as_str().unwrap_or("15m") {
        "1m" => Interval::M1,
        "5m" => Interval::M5,
        "15m" => Interval::M15,
        "30m" => Interval::M30,
        "1h" => Interval::H1,
        "4h" => Interval::H4,
        "1d" => Interval::D1,
        other => {
            return Err(format!(
                "interval is 1m, 5m, 15m, 30m, 1h, 4h or 1d, not {other}"
            ))
        }
    };
    let source = args["source"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("source is the script's text")?;
    let coin = coin_arg(args, true)?.unwrap_or_default();
    let bars = int_arg(args, "bars", 50, 5_000, 500)?;
    let mut body = Map::new();
    body.insert("source".into(), json!(source));
    body.insert("coin".into(), json!(coin));
    body.insert("interval".into(), json!(interval));
    body.insert("bars".into(), json!(bars));
    if !args["inputs"].is_null() {
        body.insert("inputs".into(), args["inputs"].clone());
    }
    if !args["config"].is_null() {
        body.insert("config".into(), args["config"].clone());
    }
    let answer = crate::api::script_api::backtest_value(state, Value::Object(body)).await?;
    let mut report = answer["report"].clone();
    // the trade list is long: the totals carry the answer, the first trades show the shape
    if let Some(trades) = report.get_mut("trades").and_then(Value::as_array_mut) {
        let total = trades.len();
        trades.truncate(25);
        report["trades_shown"] = json!(trades.len());
        report["trades_total"] = json!(total);
    }
    for key in ["equity", "curve", "drawdown_curve"] {
        if let Some(series) = report.get_mut(key).and_then(Value::as_array_mut) {
            thin(series, 200);
        }
    }
    Ok(json!({
        "market": answer["output"]["market"],
        "ok": answer["output"]["ok"],
        "errors": answer["output"]["error"],
        "settings": answer["output"]["settings"],
        "report": report,
        "note": "a backtest over history: it placed no order",
    }))
}

fn round(value: f64, digits: i32) -> f64 {
    let p = 10f64.powi(digits);
    (value * p).round() / p
}

/// Keeps at most `keep` evenly spaced points of a series, the last one always.
fn thin(series: &mut Vec<Value>, keep: usize) {
    if series.len() <= keep || keep < 2 {
        return;
    }
    let n = series.len();
    let picked: Vec<Value> = (0..keep)
        .map(|i| series[i * (n - 1) / (keep - 1)].clone())
        .collect();
    *series = picked;
}

/// Cuts a tool's answer down to about `max_bytes`: the longest arrays are halved, newest or first
/// rows kept, until it fits, and the answer says it was cut.
pub fn fit(mut value: Value, max_bytes: usize) -> Value {
    let mut cut = false;
    for _ in 0..24 {
        if value.to_string().len() <= max_bytes {
            break;
        }
        if !halve_longest(&mut value) {
            break;
        }
        cut = true;
    }
    if cut {
        if let Some(map) = value.as_object_mut() {
            map.insert(
                "cut".into(),
                json!("the answer was longer than 256 KiB: the longest lists were shortened"),
            );
        }
    }
    value
}

fn longest(value: &mut Value) -> Option<&mut Vec<Value>> {
    let mut best: Option<&mut Vec<Value>> = None;
    let mut best_len = 1;
    let mut stack: Vec<&mut Value> = vec![value];
    while let Some(v) = stack.pop() {
        match v {
            Value::Array(items) => {
                if items.len() > best_len {
                    best_len = items.len();
                    best = Some(items);
                } else {
                    stack.extend(items.iter_mut());
                }
            }
            Value::Object(map) => stack.extend(map.values_mut()),
            _ => {}
        }
    }
    best
}

fn halve_longest(value: &mut Value) -> bool {
    match longest(value) {
        Some(items) => {
            let keep = items.len() / 2;
            items.truncate(keep.max(1));
            true
        }
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_steps_are_round_and_on_the_tick() {
        let near = |a: f64, b: f64| (a - b).abs() <= b.abs() * 1e-9;
        // 5 bps of 60,000 is 30: the next round step is 50
        assert!(near(profile_bucket(60_000.0, 1.0), 50.0));
        assert!(near(profile_bucket(3_000.0, 0.1), 2.0));
        assert!(near(profile_bucket(25.0, 0.001), 0.02));
        assert!(near(profile_bucket(0.0036, 0.000001), 0.000002));
        // never under the tick
        assert!(near(profile_bucket(25.0, 0.05), 0.05));
        assert!(near(profile_bucket(f64::NAN, 0.5), 0.5));
    }

    #[test]
    fn the_value_area_grows_from_the_point_of_control() {
        let profile = vec![
            (100.0, 1.0, 0.0),
            (101.0, 2.0, 2.0),
            (102.0, 10.0, 10.0),
            (103.0, 3.0, 3.0),
            (104.0, 1.0, 0.0),
        ];
        let (poc, lo, hi) = value_area(&profile, 1.0).unwrap();
        assert_eq!(poc, 102.5);
        // 20 of 32 at the POC, then the heavier neighbour (6 above against 4 below): 26 >= 70 %
        assert_eq!((lo, hi), (102.0, 104.0));
        assert!(value_area(&[], 1.0).is_none());
    }

    #[test]
    fn arguments_are_checked_by_name_and_range() {
        assert!(only(&json!({"coin": "BTC"}), &["coin"]).is_ok());
        assert!(only(&json!({"coin": "BTC", "x": 1}), &["coin"])
            .unwrap_err()
            .contains("unknown argument 'x'"));
        assert_eq!(
            coin_arg(&json!({"coin": " BTC "}), true)
                .unwrap()
                .as_deref(),
            Some("BTC")
        );
        assert!(coin_arg(&json!({}), true).is_err());
        assert_eq!(coin_arg(&json!({}), false).unwrap(), None);
        assert_eq!(int_arg(&json!({}), "limit", 1, 100, 20).unwrap(), 20);
        assert!(int_arg(&json!({"limit": 0}), "limit", 1, 100, 20).is_err());
        assert!(int_arg(&json!({"limit": 2.5}), "limit", 1, 100, 20).is_err());
        assert!(num_arg(&json!({"min_usd": -1}), "min_usd", 0.0).is_err());
    }

    #[test]
    fn long_answers_are_cut_and_say_so() {
        let rows: Vec<Value> = (0..10_000)
            .map(|i| json!({"i": i, "text": "x".repeat(40)}))
            .collect();
        let fitted = fit(json!({"rows": rows, "keep": "me"}), 64 * 1024);
        assert!(fitted.to_string().len() <= 64 * 1024);
        assert_eq!(fitted["keep"], "me");
        assert!(fitted["cut"].as_str().unwrap().contains("shortened"));
        let small = fit(json!({"a": [1, 2, 3]}), 1024);
        assert!(small.get("cut").is_none());
        let mut series: Vec<Value> = (0..1_000).map(|i| json!(i)).collect();
        thin(&mut series, 200);
        assert_eq!(series.len(), 200);
        assert_eq!(
            (series[0].clone(), series[199].clone()),
            (json!(0), json!(999))
        );
    }

    /// The lock on a "writing" MCP. Switching read-only off offers the backtest and the two
    /// proposal tools, and nothing that reaches the exchange: no tool is named for, described as,
    /// or takes the arguments of a cancel, a close or a change of settings, and the one tool that
    /// asks for an order, `propose_order`, only puts a proposal in the desk's queue: it is sent
    /// by a person's confirm on the desk's own page, which no tool, token or route of MCP reaches
    /// (see `proposals_reach_the_exchange_only_through_the_desk_page` in `mock_proposals_tests.rs`).
    /// There is no order path for an MCP client to raise a limit on, and no request of MCP or the
    /// local API can change that (a tool is code in this file, not configuration).
    #[test]
    fn no_tool_can_trade_or_change_the_desk_whatever_the_switches_say() {
        let names: Vec<&str> = TOOLS.iter().map(|t| t.name).collect();
        assert_eq!(
            names,
            [
                "get_market_microstructure",
                "get_orderflow_profile",
                "get_whale_activity",
                "analyze_trade_journal",
                "get_portfolio_risk",
                "estimate_cost",
                "explain_fill",
                "run_script_backtest",
                "propose_order",
                "get_proposals",
                "get_agent_scorecard",
                "propose_theme",
                "propose_layout",
            ],
            "a new tool: check that it cannot trade, then add it here"
        );
        let trading = [
            "order_",
            "orders",
            "cancel",
            "place",
            "modify",
            "flatten",
            "close_position",
            "leverage",
            "withdraw",
            "transfer",
            "approve",
            "set_",
            "start_",
            "stop_",
            "arm",
        ];
        for tool in &TOOLS {
            for word in trading {
                assert!(!tool.name.contains(word), "{}: {word}", tool.name);
            }
            // only reads of the desk, or (the backtest) nothing of it at all, or (propose_*) a
            // proposal that waits for a person
            assert!(
                tool.name.starts_with("get_")
                    || tool.name.starts_with("analyze_")
                    // the two reads of the cost calculation
                    || tool.name == "estimate_cost"
                    || tool.name == "explain_fill"
                    || tool.name.starts_with("propose_")
                    || tool.backtest,
                "{}",
                tool.name
            );
            let schema = (tool.schema)().to_string().to_lowercase();
            for argument in [
                "\"size\"",
                "\"notional",
                "\"side\"",
                "\"reduce_only\"",
                "\"limit_px\"",
                "\"leverage\"",
            ] {
                assert!(
                    tool.backtest || tool.name == "propose_order" || !schema.contains(argument),
                    "{} takes {argument}",
                    tool.name
                );
            }
        }
        // the one tool that creates anything is propose_order, and the proposal tools are gated
        // by read-only (a desk left on read-only offers none)
        let creating: Vec<&str> = TOOLS.iter().filter(|t| t.creates).map(|t| t.name).collect();
        assert_eq!(
            creating,
            ["propose_order", "propose_theme", "propose_layout"]
        );
        for tool in &TOOLS {
            assert_eq!(
                tool.proposals,
                tool.name == "propose_order"
                    || tool.name == "get_proposals"
                    || tool.name == "get_agent_scorecard"
                    || tool.name == "propose_theme"
                    || tool.name == "propose_layout",
                "{}",
                tool.name
            );
            // the two look tools are the only ones the "May propose themes and layouts" switch holds
            assert_eq!(
                tool.look,
                tool.name == "propose_theme" || tool.name == "propose_layout",
                "{}",
                tool.name
            );
        }
        // the only requests a tool sends to the core are reads
        let source = include_str!("mcp_tools.rs");
        let body = &source[..source.find("#[cfg(test)]").unwrap_or(source.len())];
        let mut requests: Vec<&str> = body
            .match_indices("ApiRequest::")
            .map(|(at, _)| {
                let rest = &body[at + "ApiRequest::".len()..];
                &rest[..rest
                    .find(|c: char| !c.is_alphanumeric())
                    .unwrap_or(rest.len())]
            })
            .collect();
        requests.sort_unstable();
        requests.dedup();
        // reads, and the one request that adds a proposal to the queue or reads an agent's own:
        // the requests that confirm, reject or change the queue are not named here
        // (EstimateCost prices an order over the book and sends nothing)
        assert_eq!(
            requests,
            [
                "EstimateCost",
                "McpMarket",
                "McpProposal",
                "McpRisk",
                "McpWhales"
            ]
        );
        assert!(!body.contains("ProposalOp::Confirm") && !body.contains("ProposalOp::Reject"));
        assert!(!body.contains("ApiRequest::Proposal("));
    }

    #[test]
    fn a_proposal_may_ask_for_an_urgency_but_never_for_a_market_order() {
        use hl_engines::urgency::Urgency;
        let caller = Caller {
            client: "test".into(),
            transport: "stdio".into(),
        };
        let args = |urgency: Value| {
            json!({ "coin": "BTC", "side": "buy", "size_usd": 50, "method": "smart_maker",
                "reason": "test", "urgency": urgency })
        };
        let of = |urgency: Value| propose_params(&args(urgency), &caller).map(|p| p.urgency);
        assert_eq!(of(json!("normal")), Ok(Some(Urgency::Normal)));
        assert_eq!(of(json!("urgent")), Ok(Some(Urgency::Urgent)));
        assert_eq!(of(json!("passive")), Ok(None));
        assert_eq!(of(Value::Null), Ok(None));
        for bad in [json!("now"), json!("fast"), json!(3)] {
            let refused = of(bad.clone()).unwrap_err();
            assert!(
                refused.contains("passive, normal or urgent"),
                "{bad}: {refused}"
            );
        }
        let schema = schema_propose();
        assert_eq!(
            schema["properties"]["urgency"]["enum"],
            json!(["passive", "normal", "urgent"])
        );
    }

    #[test]
    fn every_tool_has_a_closed_schema_and_says_it_does_not_trade() {
        for tool in &TOOLS {
            let schema = (tool.schema)();
            assert_eq!(schema["type"], "object", "{}", tool.name);
            assert_eq!(schema["additionalProperties"], false, "{}", tool.name);
            assert!(!tool.description.to_lowercase().contains("place an order") || tool.backtest);
        }
        assert_eq!(TOOLS.iter().filter(|t| t.backtest).count(), 1);
    }
}
