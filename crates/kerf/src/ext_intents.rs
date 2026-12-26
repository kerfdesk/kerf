// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! `POST /api/ext/v1/intents` and its companions: one coherent way for a local program to say
//! what it wants done, instead of driving an engine's settings.
//!
//! * `intent` is `smart_maker`, `chase_exit`, `scaled_ladder` or `twap`. Each one starts the
//!   desk's own engine and takes the path of the button on the page: certified fee path with the
//!   account's VIP tier, rate guard, stale-data guard, HIP-3 Guard, Tilt Guard, the extension
//!   order cap and Allowed Markets, the $10 minimum. The core owns nonces, exchange limits,
//!   reconnects and the local book.
//! * `client_id` is the bot's own id for the intent and makes it idempotent like `signal_id`: the
//!   same body again is the task it started (`deduplicated: true`), a different body under the
//!   same id is `client_id_conflict`.
//! * `GET /intents/{id}` (the id the desk returned, or the `client_id`) says what happened: state,
//!   filled size, average price, fees, and the engine's last words. `DELETE` cancels.
//! * A parameter that does not apply to an intent is refused (`unsupported_parameter`), never
//!   ignored: a safety limit that is silently dropped is worse than none.
//! * `POST /pause` and `/resume` are PAUSE BOTS and RESUME BOTS (see `core_intents.rs`).
//!
//! The same routes are what the page's BOTS chip uses through the desk's own session
//! (`/api/bots/*`, behind the browser sign-in, not the tokens).

use super::*;
use crate::core::{ExtRef, IntentTag};
use axum::extract::Path;

/// The intents, in the words of the `intent` field.
const INTENTS: [&str; 4] = ["smart_maker", "chase_exit", "scaled_ladder", "twap"];

const COMMON: [&str; 8] = [
    "intent",
    "client_id",
    "coin",
    "side",
    "size_usd",
    "size",
    "source",
    "reduce_only",
];

/// What each intent takes besides [`COMMON`].
fn extras(intent: &str) -> &'static [&'static str] {
    match intent {
        "smart_maker" => &[
            "anti_snipe",
            "max_slippage_bps",
            "sl_pct",
            "tp_pct",
            "offset_ticks",
            "slice_usd",
            "stealth",
            "zero_overfill",
            "urgency",
        ],
        "chase_exit" => &["max_slippage_bps", "fraction"],
        "scaled_ladder" => &[
            "levels",
            "range",
            "distribution",
            "skew",
            "sl_pct",
            "tp_pct",
        ],
        _ => &[
            "duration_min",
            "slices",
            "randomize",
            "price_guard",
            "max_spread_bps",
            "anti_snipe",
            "max_slippage_bps",
            "sl_pct",
            "tp_pct",
            "offset_ticks",
        ],
    }
}

fn every_key() -> impl Iterator<Item = &'static str> {
    COMMON
        .iter()
        .copied()
        .chain(INTENTS.iter().flat_map(|i| extras(i).iter().copied()))
}

const HINT: &str = "e.g. {\"intent\": \"smart_maker\", \"client_id\": \"bot-42\", \"coin\": \"BTC\", \"side\": \"buy\", \"size_usd\": 250, \"anti_snipe\": true, \"max_slippage_bps\": 25, \"sl_pct\": 1.5}";

fn unsupported(name: &str, intent: &str, why: &str) -> Response {
    error(
        StatusCode::BAD_REQUEST,
        "unsupported_parameter",
        format!("{name} does not apply to {intent}: {why}"),
        HINT,
    )
}

fn present<'a>(raw: &'a Value, name: &str) -> Option<&'a Value> {
    raw.get(name).filter(|v| !v.is_null())
}

fn number(raw: &Value, name: &str) -> Result<Option<f64>, Response> {
    match present(raw, name) {
        None => Ok(None),
        Some(v) => match v.as_f64().filter(|n| n.is_finite() && *n > 0.0) {
            Some(n) => Ok(Some(n)),
            None => Err(bad_request(
                format!("{name} must be a positive number"),
                HINT,
            )),
        },
    }
}

fn flag(raw: &Value, name: &str) -> Result<Option<bool>, Response> {
    match present(raw, name) {
        None => Ok(None),
        Some(v) => v
            .as_bool()
            .map(Some)
            .ok_or_else(|| bad_request(format!("{name} must be true or false"), HINT)),
    }
}

fn whole(raw: &Value, name: &str, low: i64, high: i64) -> Result<Option<i64>, Response> {
    match present(raw, name) {
        None => Ok(None),
        Some(v) => match v.as_i64().filter(|n| (low..=high).contains(n)) {
            Some(n) => Ok(Some(n)),
            None => Err(bad_request(
                format!("{name} must be a whole number between {low} and {high}"),
                HINT,
            )),
        },
    }
}

fn text<'a>(raw: &'a Value, name: &str) -> Result<Option<&'a str>, Response> {
    match present(raw, name) {
        None => Ok(None),
        Some(v) => v
            .as_str()
            .map(Some)
            .ok_or_else(|| bad_request(format!("{name} must be text"), HINT)),
    }
}

/// An intent that passed every check, ready for the desk.
struct Parsed {
    intent: &'static str,
    client_id: String,
    source: Option<String>,
    coin: String,
    label: String,
    /// the notional known before the desk looks (for the extension cap's early answer)
    notional: Option<f64>,
    /// a chase exit sized by an amount: the position decides the share
    exit_size: Option<ExitSize>,
    side: Option<bool>,
    request: ApiRequest,
}

#[derive(Clone, Copy)]
enum ExitSize {
    Size(f64),
    Usd(f64),
}

/// A stable hash of an intent's content (everything but its `client_id`).
fn intent_fingerprint(raw: &Value) -> u64 {
    let mut content = raw.clone();
    if let Some(object) = content.as_object_mut() {
        object.remove("client_id");
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    content.to_string().hash(&mut hasher);
    hasher.finish()
}

fn exchange_stop(
    raw: &Value,
    intent: &str,
    reduce_only: bool,
) -> Result<Option<BracketConfig>, Response> {
    let (sl, tp) = (number(raw, "sl_pct")?, number(raw, "tp_pct")?);
    if reduce_only && (sl.is_some() || tp.is_some()) {
        return Err(bad_request(
            "sl_pct and tp_pct protect a position being built; this order only reduces one",
            HINT,
        ));
    }
    if sl.is_some_and(|s| s >= 50.0) {
        return Err(bad_request(
            "sl_pct must be below 50",
            "the stop distance is in percent of the entry price",
        ));
    }
    if tp.is_some() && sl.is_none() {
        return Err(bad_request(
            format!(
                "tp_pct needs sl_pct: on {intent} the take-profit is part of the exchange stop"
            ),
            HINT,
        ));
    }
    Ok(sl.map(|sl| BracketConfig {
        stop_pct: Some(sl),
        stop_px: None,
        tp_pct: tp,
        tp_px: None,
        tp_ladder: Vec::new(),
    }))
}

/// Every check that needs no desk: shape, ranges, what applies to which intent.
fn parse(raw: &Value) -> Result<Parsed, Response> {
    let Some(object) = raw.as_object() else {
        return Err(bad_request("the body must be a JSON object", HINT));
    };
    let Some(name) = text(raw, "intent")? else {
        return Err(bad_request("intent is required", HINT));
    };
    let Some(intent) = INTENTS.iter().find(|i| **i == name).copied() else {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "unknown_intent",
            format!("unknown intent {name}"),
            "intent is one of smart_maker, chase_exit, scaled_ladder, twap",
        ));
    };
    for key in object.keys() {
        if !every_key().any(|k| k == key.as_str()) {
            return Err(bad_request(format!("unknown field {key}"), HINT));
        }
        if !COMMON.contains(&key.as_str()) && !extras(intent).contains(&key.as_str()) {
            return Err(unsupported(
                key,
                intent,
                &format!(
                    "it takes {}",
                    COMMON
                        .iter()
                        .chain(extras(intent))
                        .copied()
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            ));
        }
    }
    let Some(client_id) = text(raw, "client_id")? else {
        return Err(bad_request(
            "client_id is required: the bot's own id for this intent, so a retry never trades twice",
            HINT,
        ));
    };
    if client_id.is_empty()
        || client_id.len() > 128
        || !client_id
            .chars()
            .all(|c| c.is_ascii_graphic() && c != '"' && c != '\\')
    {
        return Err(bad_request(
            "client_id must be 1-128 visible ASCII characters",
            "use the bot's own id, e.g. \"rebalance-BTC-2026-12-01T10:00\"",
        ));
    }
    let source = match text(raw, "source")? {
        None => None,
        Some(source) => Some(clean_source(source).ok_or_else(|| {
            bad_request(
                "source must be 1-32 letters, digits or ._:-",
                "e.g. \"my-bot\" - it is shown in the execution log",
            )
        })?),
    };
    let coin = text(raw, "coin")?
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .ok_or_else(|| bad_request("coin is required", HINT))?
        .to_string();
    let side = match text(raw, "side")? {
        None => None,
        Some("buy") => Some(true),
        Some("sell") => Some(false),
        Some(_) => return Err(bad_request("side is \"buy\" or \"sell\"", HINT)),
    };
    let (size_usd, size) = (number(raw, "size_usd")?, number(raw, "size")?);
    let reduce_only = flag(raw, "reduce_only")?.unwrap_or(false);
    let anti_snipe = flag(raw, "anti_snipe")?;
    let slippage = number(raw, "max_slippage_bps")?;
    if slippage.is_some_and(|s| s > 10_000.0) {
        return Err(bad_request(
            "max_slippage_bps must be at most 10000",
            "it is how far from where it started an order may follow the touch",
        ));
    }
    let shown_side = |is_buy: bool| if is_buy { "BUY" } else { "SELL" };
    let tagged = |text: String| format!("{text} · intent {client_id}");
    let required_side =
        || side.ok_or_else(|| bad_request("side is required: \"buy\" or \"sell\"", HINT));
    let one_size = || -> Result<(Option<f64>, Option<f64>), Response> {
        match (size_usd, size) {
            (Some(_), Some(_)) => Err(bad_request("give size_usd or size, not both", HINT)),
            (None, None) => Err(bad_request(
                "give size_usd (notional in dollars) or size (in contracts or shares)",
                HINT,
            )),
            both => Ok(both),
        }
    };
    let shown_size = |usd: Option<f64>, size: Option<f64>| match (usd, size) {
        (Some(usd), _) => format!("${usd:.2}"),
        (_, Some(size)) => format!("{size}"),
        _ => String::new(),
    };
    match intent {
        "smart_maker" => {
            let is_buy = required_side()?;
            let (usd, size) = one_size()?;
            let stop = exchange_stop(raw, intent, reduce_only)?;
            let offset = whole(raw, "offset_ticks", -5, 20)?.unwrap_or(0);
            let urgency = match text(raw, "urgency")? {
                None => None,
                Some(word) => Some(hl_engines::urgency::Urgency::parse(word).ok_or_else(|| {
                    bad_request("urgency is passive, normal, urgent or now", HINT)
                })?),
            };
            let label = tagged(format!(
                "Smart Maker {} {} {coin}",
                shown_side(is_buy),
                shown_size(usd, size)
            ));
            Ok(Parsed {
                intent,
                client_id: client_id.to_string(),
                source,
                coin: coin.clone(),
                label,
                notional: usd,
                exit_size: None,
                side,
                request: ApiRequest::ChaseStart(ChaseParams {
                    coin,
                    is_buy,
                    usd,
                    size,
                    offset_ticks: offset as i32,
                    max_chase_bps: slippage.unwrap_or(50.0),
                    slice_usd: number(raw, "slice_usd")?,
                    reduce_only,
                    min_requote_ms: None,
                    shield_enabled: anti_snipe,
                    exchange_stop: stop,
                    stealth: flag(raw, "stealth")?.unwrap_or(false),
                    split: false,
                    zero_overfill: flag(raw, "zero_overfill")?.unwrap_or(false),
                    toxicity: None,
                    urgency,
                    join_best: false,
                    from_bot: false,
                    limit_px: None,
                }),
            })
        }
        "chase_exit" => {
            if anti_snipe.is_some() {
                return Err(unsupported(
                    "anti_snipe",
                    intent,
                    "an exit always runs with the shield at its default",
                ));
            }
            if present(raw, "reduce_only").is_some() && !reduce_only {
                return Err(unsupported(
                    "reduce_only",
                    intent,
                    "an exit is always reduce-only",
                ));
            }
            let fraction = number(raw, "fraction")?;
            if fraction.is_some_and(|f| f > 1.0) {
                return Err(bad_request(
                    "fraction must be in (0, 1]",
                    "1 closes the whole position, 0.5 half of it",
                ));
            }
            let sized = [fraction.is_some(), size_usd.is_some(), size.is_some()]
                .iter()
                .filter(|given| **given)
                .count();
            if sized > 1 {
                return Err(bad_request(
                    "give one of fraction, size_usd or size (none: the whole position)",
                    HINT,
                ));
            }
            let exit_size = match (size_usd, size) {
                (Some(usd), _) => Some(ExitSize::Usd(usd)),
                (_, Some(size)) => Some(ExitSize::Size(size)),
                _ => None,
            };
            let share = fraction.unwrap_or(1.0);
            let what = match (fraction, exit_size) {
                (Some(f), _) => format!("{:.0}% of the position", f * 100.0),
                (_, Some(ExitSize::Usd(usd))) => format!("${usd:.2}"),
                (_, Some(ExitSize::Size(size))) => format!("{size}"),
                _ => "the whole position".to_string(),
            };
            let label = tagged(format!("CHASE EXIT {what} {coin}"));
            Ok(Parsed {
                intent,
                client_id: client_id.to_string(),
                source,
                coin: coin.clone(),
                label,
                notional: None,
                exit_size,
                side,
                request: ApiRequest::ChaseExit(crate::core::ChaseExitParams {
                    coin,
                    fraction: share,
                    max_chase_bps: slippage,
                }),
            })
        }
        "scaled_ladder" => {
            for (name, given) in [
                ("anti_snipe", anti_snipe.is_some()),
                ("max_slippage_bps", slippage.is_some()),
                ("size", size.is_some()),
                ("reduce_only", reduce_only),
            ] {
                if given {
                    return Err(unsupported(
                        name,
                        intent,
                        match name {
                            "size" => "a ladder is sized in dollars: use size_usd",
                            "reduce_only" => "its levels open a position",
                            _ => {
                                "its levels are limit orders at fixed prices, the range bounds them"
                            }
                        },
                    ));
                }
            }
            let is_buy = required_side()?;
            let usd = size_usd.ok_or_else(|| {
                bad_request(
                    "size_usd is required: the total of the ladder in dollars",
                    HINT,
                )
            })?;
            let orders = whole(
                raw,
                "levels",
                i64::from(hl_engines::ladder::MIN_ORDERS),
                i64::from(hl_engines::ladder::MAX_ORDERS),
            )?
            .unwrap_or(6);
            let (mut start_bps, mut end_bps, mut start_px, mut end_px) = (10.0, 80.0, None, None);
            if let Some(range) = present(raw, "range") {
                let Some(map) = range.as_object() else {
                    return Err(bad_request(
                        "range is an object: {\"start_bps\": 10, \"end_bps\": 80} or {\"start_px\": 95000, \"end_px\": 94000}",
                        HINT,
                    ));
                };
                if let Some(key) = map
                    .keys()
                    .find(|k| !["start_bps", "end_bps", "start_px", "end_px"].contains(&k.as_str()))
                {
                    return Err(bad_request(format!("unknown field range.{key}"), HINT));
                }
                let bps = (number(range, "start_bps")?, number(range, "end_bps")?);
                let px = (number(range, "start_px")?, number(range, "end_px")?);
                match (bps, px) {
                    ((Some(a), Some(b)), (None, None)) => {
                        start_bps = a;
                        end_bps = b;
                    }
                    ((None, None), (Some(a), Some(b))) => {
                        start_px = Some(a);
                        end_px = Some(b);
                    }
                    _ => {
                        return Err(bad_request(
                            "range takes start_bps and end_bps (distance from the touch) or start_px and end_px (prices), both of one pair",
                            HINT,
                        ))
                    }
                }
            }
            let profile: Profile = match text(raw, "distribution")? {
                None => Profile::Flat,
                Some(word) => serde_json::from_value(json!(word)).map_err(|_| {
                    bad_request(
                        format!("unknown distribution {word}"),
                        "distribution is flat, linear, exponential or front_loaded",
                    )
                })?,
            };
            let skew = match present(raw, "skew") {
                None => 3.0,
                Some(v) => v
                    .as_f64()
                    .filter(|s| (1.0..=20.0).contains(s))
                    .ok_or_else(|| bad_request("skew must be a number between 1 and 20", HINT))?,
            };
            let (sl, tp) = (number(raw, "sl_pct")?, number(raw, "tp_pct")?);
            if sl.is_some_and(|s| s >= 50.0) {
                return Err(bad_request(
                    "sl_pct must be below 50",
                    "the stop distance is in percent of the entry price",
                ));
            }
            let label = tagged(format!(
                "Scaled Ladder {} {coin} x {orders} levels, ${usd:.2}",
                shown_side(is_buy)
            ));
            Ok(Parsed {
                intent,
                client_id: client_id.to_string(),
                source,
                coin: coin.clone(),
                label,
                notional: Some(usd),
                exit_size: None,
                side,
                request: ApiRequest::LadderStart(LadderParams {
                    coin,
                    is_buy,
                    total_usd: usd,
                    orders: orders as u32,
                    start_bps,
                    end_bps,
                    start_px,
                    end_px,
                    profile,
                    skew,
                    tp_bps: tp.map(|p| p * 100.0),
                    exchange_stop: sl.map(|sl| BracketConfig {
                        stop_pct: Some(sl),
                        stop_px: None,
                        tp_pct: None,
                        tp_px: None,
                        tp_ladder: Vec::new(),
                    }),
                    max_total_usd: None,
                    risk_usd: None,
                    limit: false,
                }),
            })
        }
        _ => {
            if reduce_only {
                return Err(unsupported(
                    "reduce_only",
                    intent,
                    "a TWAP has no reduce-only mode; close a position with chase_exit",
                ));
            }
            let is_buy = required_side()?;
            let (usd, size) = one_size()?;
            let duration_min = number(raw, "duration_min")?.ok_or_else(|| {
                bad_request(
                    "duration_min is required: how long the order is worked, between 1 and 1440 minutes",
                    HINT,
                )
            })?;
            if !(1.0..=1_440.0).contains(&duration_min) {
                return Err(bad_request(
                    "duration_min must be between 1 and 1440 (a minute to 24 hours)",
                    HINT,
                ));
            }
            let slice_interval_s = match whole(
                raw,
                "slices",
                1,
                hl_engines::passive_twap::MAX_SLICES as i64,
            )? {
                None => None,
                Some(slices) => {
                    let each = duration_min * 60.0 / slices as f64;
                    if each < hl_engines::passive_twap::MIN_SLICE_INTERVAL_MS as f64 / 1000.0 {
                        return Err(bad_request(
                            format!("{slices} slices in {duration_min} min is {each:.1} s each: a slice is at least 5 s"),
                            "fewer slices, or a longer duration",
                        ));
                    }
                    Some(each)
                }
            };
            let stop = exchange_stop(raw, intent, false)?;
            let label = tagged(format!(
                "Passive TWAP {} {} {coin} over {duration_min} min",
                shown_side(is_buy),
                shown_size(usd, size)
            ));
            Ok(Parsed {
                intent,
                client_id: client_id.to_string(),
                source,
                coin: coin.clone(),
                label,
                notional: usd,
                exit_size: None,
                side,
                request: ApiRequest::TwapStart(TwapParams {
                    far_px: None,
                    leave_rest: false,
                    coin,
                    is_buy,
                    usd,
                    size,
                    duration_min,
                    slice_interval_s,
                    randomize: flag(raw, "randomize")?.unwrap_or(true),
                    price_guard: number(raw, "price_guard")?,
                    mode: SliceMode::default(),
                    max_spread_bps: number(raw, "max_spread_bps")?,
                    split: false,
                    offset_ticks: whole(raw, "offset_ticks", -5, 20)?.unwrap_or(0) as i32,
                    max_chase_bps: slippage.unwrap_or(50.0),
                    shield_enabled: anti_snipe,
                    exchange_stop: stop,
                    adaptive: None,
                }),
            })
        }
    }
}

/// The desk's request for an intent body, as the API would make it (tests that drive the core).
#[cfg(test)]
pub(crate) fn request_of(raw: &Value) -> Result<ApiRequest, String> {
    parse(raw).map(|parsed| parsed.request).map_err(|response| {
        response
            .extensions()
            .get::<Reason>()
            .map(|r| r.0.clone())
            .unwrap_or_default()
    })
}

/// The refusal as an event on the stream: a well-formed intent the desk would not take.
fn publish_refusal(state: &Shared, parsed: &Parsed, response: &Response) {
    if state.ext.tx.receiver_count() == 0 {
        return;
    }
    let reason = response
        .extensions()
        .get::<Reason>()
        .map(|r| r.0.clone())
        .unwrap_or_default();
    let (code, message) = reason.split_once(": ").unwrap_or(("refused", ""));
    let side = parsed.side.map(|b| if b { "buy" } else { "sell" });
    let event = json!({
        "type": "intent",
        "t_ms": now_ms(),
        "data": {
            "event": "refused",
            "client_id": parsed.client_id,
            "intent": parsed.intent,
            "coin": parsed.coin,
            "side": side,
            "code": code,
            "reason": message,
        },
    });
    let _ = state.ext.tx.send(Arc::from(event.to_string()));
}

/// `POST /intents`.
pub(super) async fn create(
    State(state): State<Shared>,
    body: Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Response {
    let body = match read_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let raw = match parse_json(&body) {
        Ok(raw) => raw,
        Err(response) => return response,
    };
    let declared_source = raw["source"].as_str().and_then(clean_source);
    let mut parsed = match parse(&raw) {
        Ok(parsed) => parsed,
        Err(response) => return with_source(response, declared_source.as_deref()),
    };
    let source = parsed.source.clone();
    let response = start(&state, &raw, &mut parsed).await;
    if response.status().as_u16() >= 400 {
        publish_refusal(&state, &parsed, &response);
    }
    with_source(response, source.as_deref())
}

async fn start(state: &Shared, raw: &Value, parsed: &mut Parsed) -> Response {
    if state.stopping.load(Ordering::SeqCst) {
        return refused("KERF is shutting down: nothing new starts".into());
    }
    if let Err(response) =
        check_coins(state, &[&parsed.coin]).and_then(|()| precheck_cap(state, parsed.notional))
    {
        return response;
    }
    // An exit is sized by the position: an amount becomes a share of it, and a side that is
    // named must be the way out.
    if parsed.intent == "chase_exit" {
        let position = state
            .core
            .read()
            .await
            .request(ApiRequest::ExtPosition {
                coin: parsed.coin.clone(),
            })
            .await;
        let share = position.and_then(|p| match parsed.exit_size {
            Some(size) => exit_share(&p, size, &parsed.coin, parsed.side).map(Some),
            None => match parsed.side {
                Some(side) => exit_side(&p, &parsed.coin, side).map(|()| None),
                None => Ok(None),
            },
        });
        match share {
            Ok(Some(fraction)) => {
                if let ApiRequest::ChaseExit(params) = &mut parsed.request {
                    params.fraction = fraction;
                }
            }
            Ok(None) => {}
            Err(message) => return refused(message),
        }
    }
    warm(state, vec![parsed.coin.clone()]).await;
    let tag = IntentTag {
        intent: parsed.intent,
        client_id: parsed.client_id.clone(),
        fingerprint: intent_fingerprint(raw),
    };
    let request = ApiRequest::ExtIntent {
        tag,
        label: parsed.label.clone(),
        cap_usd: ext_cap(state),
        inner: Box::new(std::mem::replace(
            &mut parsed.request,
            ApiRequest::CancelAll,
        )),
        source: parsed.source.clone(),
    };
    match state.core.read().await.request_admitted(request).await {
        Ok(mut view) => {
            view["status"] = if view["deduplicated"] == true {
                json!("deduplicated")
            } else {
                json!("accepted")
            };
            view["deduplicated"] = json!(view["deduplicated"] == true);
            let mut response = ok(view.clone());
            if view["deduplicated"] == true {
                response.extensions_mut().insert(Reason(format!(
                    "deduplicated: client_id {} started its task already",
                    parsed.client_id
                )));
            }
            response
        }
        Err(message) => refused(message),
    }
}

/// The share of a position an exit of `size` closes, and a refusal in the desk's words when the
/// exit cannot be what was asked.
fn exit_share(
    position: &Value,
    size: ExitSize,
    coin: &str,
    side: Option<bool>,
) -> Result<f64, String> {
    let held = position["size"].as_f64().unwrap_or(0.0);
    if held == 0.0 {
        return Err("no position on this market".into());
    }
    if let Some(side) = side {
        exit_side(position, coin, side)?;
    }
    let wanted = match size {
        ExitSize::Size(size) => size,
        ExitSize::Usd(usd) => {
            let mid = position["mid"]
                .as_f64()
                .filter(|m| *m > 0.0)
                .ok_or("no price for this market yet")?;
            usd / mid
        }
    };
    Ok((wanted / held.abs()).min(1.0))
}

/// An exit that names its side must be the way out of the position.
fn exit_side(position: &Value, coin: &str, is_buy: bool) -> Result<(), String> {
    let held = position["size"].as_f64().unwrap_or(0.0);
    if held == 0.0 {
        return Err("no position on this market".into());
    }
    if (held > 0.0) == is_buy {
        return Err(format!(
            "the position on {coin} is {}: its exit is a {}, not a {}",
            if held > 0.0 { "long" } else { "short" },
            if held > 0.0 { "sell" } else { "buy" },
            if is_buy { "buy" } else { "sell" }
        ));
    }
    Ok(())
}

/// `GET /intents`: every intent of this session still kept, newest first.
pub(super) async fn list(State(state): State<Shared>) -> Response {
    answer(
        state
            .core
            .read()
            .await
            .request(ApiRequest::ExtTasks { intents_only: true })
            .await,
    )
}

/// `GET /intents/{id}`: by the id the desk returned or by the bot's `client_id`.
pub(super) async fn one(State(state): State<Shared>, Path(id): Path<String>) -> Response {
    answer(
        state
            .core
            .read()
            .await
            .request(ApiRequest::ExtTask {
                target: ExtRef::Intent(id),
            })
            .await,
    )
}

/// `DELETE /intents/{id}`: cancels what rests; positions and exchange stops stay.
pub(super) async fn cancel(State(state): State<Shared>, Path(id): Path<String>) -> Response {
    answer(
        state
            .core
            .read()
            .await
            .request(ApiRequest::ExtCancel {
                target: ExtRef::Intent(id),
            })
            .await,
    )
}

/// `POST /pause`
pub(super) async fn pause(State(state): State<Shared>) -> Response {
    answer(
        state
            .core
            .read()
            .await
            .request(ApiRequest::ExtPause { paused: true })
            .await,
    )
}

/// `POST /resume`: with a token. What the kill switch holds is refused here (`403 person_only`), see
/// `Core::ext_resume_by_token`; the page's RESUME BOTS is [`ui_resume`].
pub(super) async fn resume(State(state): State<Shared>) -> Response {
    answer(
        state
            .core
            .read()
            .await
            .request(ApiRequest::ExtResumeByToken)
            .await,
    )
}

// The page's BOTS chip, through the desk's own session (not the tokens)

/// What the desk's page asks of the bots: the same requests, in the UI envelope.
fn ui_answer(result: Result<Value, String>) -> Response {
    match result {
        Ok(data) => ui_ok(data),
        Err(message) => ui_bad(message),
    }
}

pub(super) async fn ui_pause(State(state): State<Shared>) -> Response {
    ui_answer(
        state
            .core
            .read()
            .await
            .request(ApiRequest::ExtPause { paused: true })
            .await,
    )
}

pub(super) async fn ui_resume(State(state): State<Shared>) -> Response {
    ui_answer(
        state
            .core
            .read()
            .await
            .request(ApiRequest::ExtPause { paused: false })
            .await,
    )
}

#[derive(Deserialize)]
pub(super) struct CancelBody {
    /// the desk's number of the task (what the chip lists)
    id: u32,
}

pub(super) async fn ui_cancel(
    State(state): State<Shared>,
    Json(body): Json<CancelBody>,
) -> Response {
    ui_answer(
        state
            .core
            .read()
            .await
            .request(ApiRequest::ExtCancel {
                target: ExtRef::Task(body.id),
            })
            .await,
    )
}

#[cfg(test)]
#[path = "ext_intents_tests.rs"]
mod tests;
