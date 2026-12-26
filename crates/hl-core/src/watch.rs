// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Another account's fills over WebSocket: the `userFills` stream of an address that is not the
//! desk's own, as Top traders follows a few of the best accounts live.
//!
//! What Hyperliquid documents (docs/api-spec.md 3.31 quotes it): `{"type": "userFills", "user":
//! "<address>"}` is a plain public subscription, the address is the only argument (no signature, no
//! key), the first message after the acknowledgement is a snapshot tagged `isSnapshot: true` and
//! every later one holds the fills just made. Each fill says the position the account held on that
//! market just before it (`startPosition`), its `dir` ("Open Long", "Close Short", "Long > Short",
//! ...), size, price and a unique trade id. The exchange lets one IP address hold ten unique users
//! across all user-specific subscriptions and ten connections; whoever subscribes has to keep count
//! (see `kerf`'s `ip_slots`).
//!
//! This module only decodes frames and carries them from the connection task to the desk: a
//! [`WatchQueue`] that is bounded, drops the oldest on overflow and counts what it dropped, so that
//! a storm of fills from the accounts being watched can never become back-pressure on anything the
//! desk needs. The queue is lossy by design: the desk's own positions are read by polling as well,
//! and what the stream missed, the next read finds.

use crate::signing::Address;
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};

/// The most trade ids kept of one snapshot (the exchange sends the newest 2,000 fills).
pub const SNAPSHOT_TIDS_MAX: usize = 2_000;
/// Fills the data lane of the queue holds, in all, before it drops the oldest.
pub const QUEUE_FILLS: usize = 4_000;
/// Connection events, acknowledgements and refusals the control lane holds.
pub const QUEUE_CONTROL: usize = 256;

/// One fill of a watched account, as the stream says it.
#[derive(Debug, Clone, PartialEq)]
pub struct WatchFill {
    pub coin: String,
    pub px: f64,
    pub sz: f64,
    /// `side` "B"
    pub buy: bool,
    /// the exchange's time of the fill, ms
    pub time: u64,
    /// the signed size the account held on this market just before the fill
    pub start_position: f64,
    /// "Open Long", "Close Short", "Long > Short", ...: what the exchange shows for the fill
    pub dir: String,
    pub closed_pnl: f64,
    pub tid: u64,
    /// the fill was a liquidation (the account's or one it made)
    pub liquidation: bool,
}

impl WatchFill {
    /// The signed change this fill made to the position.
    pub fn signed(&self) -> f64 {
        if self.buy {
            self.sz
        } else {
            -self.sz
        }
    }

    /// The position just after the fill.
    pub fn end_position(&self) -> f64 {
        self.start_position + self.signed()
    }
}

/// What the connection hands the desk.
#[derive(Debug, Clone, PartialEq)]
pub enum WatchFrame {
    /// Fills made just now (`isSnapshot` false or absent).
    Fills {
        user: Address,
        fills: Vec<WatchFill>,
        /// when the frame was read, wall clock ms
        recv_ms: u64,
    },
    /// The snapshot that follows an acknowledgement (and every reconnect): only the trade ids are
    /// kept, to recognise a fill that comes again; it is never news.
    Snapshot {
        user: Address,
        tids: Vec<u64>,
        recv_ms: u64,
    },
    /// The exchange accepted a `userFills` subscription (`user` as it names it).
    Ack {
        user: Option<Address>,
    },
    /// The exchange answered a subscription with an error (the limit of unique users, an invalid
    /// subscription). `user` is the address the message names, when it names one.
    Refused {
        user: Option<Address>,
        message: String,
    },
    /// Added by the host: the connection came up / went away.
    Connected,
    Disconnected(String),
}

impl WatchFrame {
    /// How much room the frame takes in the data lane; control frames take none.
    fn cost(&self) -> usize {
        match self {
            WatchFrame::Fills { fills, .. } => fills.len().max(1),
            WatchFrame::Snapshot { tids, .. } => 1 + tids.len() / 32,
            _ => 0,
        }
    }

    fn is_data(&self) -> bool {
        matches!(self, WatchFrame::Fills { .. } | WatchFrame::Snapshot { .. })
    }
}

/// A coin that is a spot pair (`@107`, `PURR/USDC`) is not a position of a perp account.
pub fn is_spot_coin(coin: &str) -> bool {
    coin.starts_with('@') || coin.contains('/')
}

fn number(value: &Value) -> Option<f64> {
    match value {
        Value::String(s) => s.parse::<f64>().ok(),
        Value::Number(n) => n.as_f64(),
        _ => None,
    }
    .filter(|v| v.is_finite())
}

fn parse_fill(raw: &Value) -> Option<WatchFill> {
    let coin = raw.get("coin")?.as_str()?;
    if coin.is_empty() || is_spot_coin(coin) {
        return None;
    }
    let (px, sz) = (number(raw.get("px")?)?, number(raw.get("sz")?)?);
    if px <= 0.0 || sz <= 0.0 {
        return None;
    }
    let buy = match raw.get("side")?.as_str()? {
        "B" => true,
        "A" => false,
        _ => return None,
    };
    Some(WatchFill {
        coin: coin.to_string(),
        px,
        sz,
        buy,
        time: raw.get("time")?.as_u64()?,
        start_position: number(raw.get("startPosition")?)?,
        dir: raw
            .get("dir")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .chars()
            .take(40)
            .collect(),
        closed_pnl: raw.get("closedPnl").and_then(number).unwrap_or(0.0),
        tid: raw.get("tid")?.as_u64()?,
        liquidation: raw.get("liquidation").is_some_and(|l| !l.is_null()),
    })
}

/// The first `0x` + 40 hex digits in a text (an error message names the address it is about).
fn address_in(text: &str) -> Option<Address> {
    let at = text.to_ascii_lowercase().find("0x")?;
    let candidate: String = text[at..].chars().take(42).collect();
    Address::from_hex(&candidate).ok()
}

/// Decodes one text frame of a connection that only watches other accounts' fills; `None` for what
/// it does not use (a pong, an acknowledgement of an unsubscribe, any other channel).
pub fn parse_watch_frame(text: &str, recv_ms: u64) -> Option<WatchFrame> {
    let value: Value = serde_json::from_str(text).ok()?;
    let channel = value.get("channel")?.as_str()?;
    let data = value.get("data").unwrap_or(&Value::Null);
    match channel {
        "userFills" => {
            let user = Address::from_hex(data.get("user")?.as_str()?).ok()?;
            let rows = data.get("fills")?.as_array()?;
            if data
                .get("isSnapshot")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                let tids = rows
                    .iter()
                    .filter_map(|f| f.get("tid")?.as_u64())
                    .take(SNAPSHOT_TIDS_MAX)
                    .collect();
                return Some(WatchFrame::Snapshot {
                    user,
                    tids,
                    recv_ms,
                });
            }
            // a row that cannot be read does not hide the others
            let fills: Vec<WatchFill> = rows.iter().filter_map(parse_fill).collect();
            (!fills.is_empty()).then_some(WatchFrame::Fills {
                user,
                fills,
                recv_ms,
            })
        }
        "subscriptionResponse" => {
            let sub = data.get("subscription")?;
            if data.get("method")?.as_str()? != "subscribe"
                || sub.get("type")?.as_str()? != "userFills"
            {
                return None;
            }
            Some(WatchFrame::Ack {
                user: sub
                    .get("user")
                    .and_then(Value::as_str)
                    .and_then(|u| Address::from_hex(u).ok()),
            })
        }
        "error" => {
            let message: String = match data {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            }
            .chars()
            .take(240)
            .collect();
            let user = address_in(&message);
            // asking twice for what is held is no refusal: the place is the desk's already
            if message.to_ascii_lowercase().contains("already subscribed") {
                return Some(WatchFrame::Ack { user });
            }
            Some(WatchFrame::Refused { user, message })
        }
        _ => None,
    }
}

#[derive(Default)]
struct Lanes {
    data: VecDeque<WatchFrame>,
    /// the cost of what the data lane holds
    held: usize,
    control: VecDeque<WatchFrame>,
}

/// The way from the connection task to the desk: bounded, drop-oldest, counting.
///
/// `push` never blocks and never fails; a full data lane loses its oldest frames (counted in
/// [`WatchQueue::dropped_fills`]), a full control lane too (counted apart). `push` also says
/// whether the desk has to be told there is something to take: once per emptying, so that a flood
/// of any size is one message to the desk, not one per fill.
pub struct WatchQueue {
    lanes: Mutex<Lanes>,
    cap_fills: usize,
    cap_control: usize,
    wake: AtomicBool,
    pushed_fills: AtomicU64,
    dropped_fills: AtomicU64,
    dropped_control: AtomicU64,
}

impl Default for WatchQueue {
    fn default() -> Self {
        WatchQueue::with_caps(QUEUE_FILLS, QUEUE_CONTROL)
    }
}

impl WatchQueue {
    pub fn with_caps(cap_fills: usize, cap_control: usize) -> Self {
        WatchQueue {
            lanes: Mutex::new(Lanes::default()),
            cap_fills: cap_fills.max(1),
            cap_control: cap_control.max(1),
            wake: AtomicBool::new(false),
            pushed_fills: AtomicU64::new(0),
            dropped_fills: AtomicU64::new(0),
            dropped_control: AtomicU64::new(0),
        }
    }

    fn lanes(&self) -> std::sync::MutexGuard<'_, Lanes> {
        self.lanes.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Puts a frame in; `true` when the desk has to be woken for it (nothing else is waiting for
    /// the desk to take it already).
    pub fn push(&self, frame: WatchFrame) -> bool {
        {
            let mut lanes = self.lanes();
            if frame.is_data() {
                let mut frame = frame;
                if let WatchFrame::Fills { fills, .. } = &frame {
                    self.pushed_fills
                        .fetch_add(fills.len() as u64, Ordering::Relaxed);
                }
                // one frame larger than the lane keeps only its newest fills
                if let WatchFrame::Fills { fills, .. } = &mut frame {
                    if fills.len() > self.cap_fills {
                        let lost = fills.len() - self.cap_fills;
                        fills.drain(..lost);
                        self.dropped_fills.fetch_add(lost as u64, Ordering::Relaxed);
                    }
                }
                let cost = frame.cost();
                while lanes.held + cost > self.cap_fills {
                    let Some(old) = lanes.data.pop_front() else {
                        break;
                    };
                    lanes.held -= old.cost();
                    if let WatchFrame::Fills { fills, .. } = &old {
                        self.dropped_fills
                            .fetch_add(fills.len() as u64, Ordering::Relaxed);
                    }
                }
                lanes.held += cost;
                lanes.data.push_back(frame);
            } else {
                if lanes.control.len() >= self.cap_control {
                    lanes.control.pop_front();
                    self.dropped_control.fetch_add(1, Ordering::Relaxed);
                }
                lanes.control.push_back(frame);
            }
        }
        !self.wake.swap(true, Ordering::AcqRel)
    }

    /// The desk is taking now: the next `push` wakes it again.
    pub fn take_wake(&self) {
        self.wake.store(false, Ordering::Release);
    }

    /// Asks for a wake when frames are left after a drain: `true` when none is on its way.
    pub fn rewake(&self) -> bool {
        !self.wake.swap(true, Ordering::AcqRel)
    }

    /// Everything of the control lane, then data frames in their order until `max_cost` fills are
    /// reached (at least one frame when any waits).
    pub fn drain(&self, max_cost: usize) -> Vec<WatchFrame> {
        let mut lanes = self.lanes();
        let mut out: Vec<WatchFrame> = lanes.control.drain(..).collect();
        let mut taken = 0;
        while taken < max_cost {
            let Some(frame) = lanes.data.pop_front() else {
                break;
            };
            let cost = frame.cost();
            lanes.held -= cost;
            taken += cost;
            out.push(frame);
        }
        out
    }

    /// Frames waiting (both lanes).
    pub fn len(&self) -> usize {
        let lanes = self.lanes();
        lanes.data.len() + lanes.control.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// What the data lane holds, in fills.
    pub fn held_fills(&self) -> usize {
        self.lanes().held
    }

    pub fn clear(&self) {
        let mut lanes = self.lanes();
        lanes.data.clear();
        lanes.control.clear();
        lanes.held = 0;
        self.wake.store(false, Ordering::Release);
    }

    pub fn cap_fills(&self) -> usize {
        self.cap_fills
    }

    /// Fills that were pushed, dropped ones included.
    pub fn pushed_fills(&self) -> u64 {
        self.pushed_fills.load(Ordering::Relaxed)
    }

    /// Fills the lane let go of for want of room.
    pub fn dropped_fills(&self) -> u64 {
        self.dropped_fills.load(Ordering::Relaxed)
    }

    pub fn dropped_control(&self) -> u64 {
        self.dropped_control.load(Ordering::Relaxed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const A: &str = "0xabcdef0123456789abcdef0123456789abcdef01";

    fn wire_fill(tid: u64, coin: &str, side: &str, sz: &str, start: &str, dir: &str) -> Value {
        json!({
            "coin": coin, "px": "47100.0", "sz": sz, "side": side, "time": 1_795_172_040_948u64 + tid,
            "startPosition": start, "dir": dir, "closedPnl": "-1.5", "hash": "0x59", "oid": 611263252535u64,
            "crossed": true, "fee": "0.23", "tid": tid, "feeToken": "USDC", "builderFee": "0.08"
        })
    }

    fn frame(snapshot: Option<bool>, fills: Vec<Value>) -> String {
        let mut data = json!({ "user": A, "fills": fills });
        if let Some(s) = snapshot {
            data["isSnapshot"] = json!(s);
        }
        json!({ "channel": "userFills", "data": data }).to_string()
    }

    /// The documented shape: `WsUserFills` with `WsFill` rows (docs: Subscriptions, "userFills").
    #[test]
    fn a_documented_fill_reads_with_its_start_position_and_direction() {
        let text = frame(
            Some(false),
            vec![
                wire_fill(7, "BTC", "B", "0.5", "-0.2", "Short > Long"),
                wire_fill(8, "BTC", "A", "0.1", "0.3", "Close Long"),
            ],
        );
        let Some(WatchFrame::Fills {
            user,
            fills,
            recv_ms,
        }) = parse_watch_frame(&text, 42)
        else {
            panic!("not fills");
        };
        assert_eq!((user.to_hex().as_str(), recv_ms), (A, 42));
        assert_eq!(fills.len(), 2);
        assert_eq!(fills[0].start_position, -0.2);
        assert!((fills[0].end_position() - 0.3).abs() < 1e-12);
        assert!((fills[1].end_position() - 0.2).abs() < 1e-12);
        assert_eq!(fills[0].dir, "Short > Long");
        assert_eq!(fills[0].closed_pnl, -1.5);
        assert!(!fills[0].liquidation);
        // `isSnapshot` absent is a streaming message too
        assert!(matches!(
            parse_watch_frame(
                &frame(None, vec![wire_fill(1, "ETH", "B", "1", "0", "Open Long")]),
                1
            ),
            Some(WatchFrame::Fills { .. })
        ));
    }

    #[test]
    fn the_snapshot_keeps_only_trade_ids() {
        let rows: Vec<Value> = (0..2_500)
            .map(|n| wire_fill(n, "BTC", "B", "1", "0", "Open Long"))
            .collect();
        let Some(WatchFrame::Snapshot { tids, .. }) =
            parse_watch_frame(&frame(Some(true), rows), 1)
        else {
            panic!("not a snapshot");
        };
        assert_eq!(tids.len(), SNAPSHOT_TIDS_MAX);
        assert_eq!(tids[..3], [0, 1, 2]);
    }

    #[test]
    fn rows_that_are_not_perp_fills_or_do_not_read_are_left_out() {
        let mut liquidated = wire_fill(3, "ETH", "A", "2", "2", "Liquidated Cross Long");
        liquidated["liquidation"] = json!({ "markPx": "2000", "method": "market" });
        let text = frame(
            Some(false),
            vec![
                wire_fill(1, "@107", "B", "10", "0", "Buy"),
                wire_fill(2, "PURR/USDC", "A", "10", "10", "Sell"),
                json!({ "coin": "BTC", "px": "1", "sz": "oops", "side": "B", "time": 1, "tid": 9, "startPosition": "0" }),
                json!({ "coin": "BTC", "px": "1", "sz": "1", "side": "X", "time": 1, "tid": 10, "startPosition": "0" }),
                json!({ "coin": "BTC", "px": "1", "sz": "1", "side": "B", "time": 1, "tid": 11 }),
                liquidated,
                wire_fill(4, "xyz:GOLD", "B", "1", "0", "Open Long"),
            ],
        );
        let Some(WatchFrame::Fills { fills, .. }) = parse_watch_frame(&text, 1) else {
            panic!("not fills");
        };
        let kept: Vec<(&str, bool)> = fills
            .iter()
            .map(|f| (f.coin.as_str(), f.liquidation))
            .collect();
        assert_eq!(kept, [("ETH", true), ("xyz:GOLD", false)]);
        // nothing readable at all is not a frame
        assert_eq!(
            parse_watch_frame(
                &frame(Some(false), vec![wire_fill(1, "@5", "B", "1", "0", "Buy")]),
                1
            ),
            None
        );
    }

    #[test]
    fn acks_and_errors_are_told_apart_and_the_rest_ignored() {
        let ack = json!({ "channel": "subscriptionResponse", "data": { "method": "subscribe",
            "subscription": { "type": "userFills", "user": A } } })
        .to_string();
        assert_eq!(
            parse_watch_frame(&ack, 1),
            Some(WatchFrame::Ack {
                user: Address::from_hex(A).ok()
            })
        );
        let unsub = ack.replace("\"subscribe\"", "\"unsubscribe\"");
        assert_eq!(parse_watch_frame(&unsub, 1), None);
        let other = ack.replace("userFills", "orderUpdates");
        assert_eq!(parse_watch_frame(&other, 1), None);

        let refused = json!({ "channel": "error", "data": format!("Cannot track more than 10 total users: {A}") })
            .to_string();
        let Some(WatchFrame::Refused { user, message }) = parse_watch_frame(&refused, 1) else {
            panic!("not a refusal");
        };
        assert_eq!(user.map(|u| u.to_hex()).as_deref(), Some(A));
        assert!(message.contains("10 total users"));
        // asking twice for the same account is not a refusal
        let twice = json!({ "channel": "error", "data": format!("Already subscribed: {{\"type\":\"userFills\",\"user\":\"{A}\"}}") })
            .to_string();
        assert_eq!(
            parse_watch_frame(&twice, 1),
            Some(WatchFrame::Ack {
                user: Address::from_hex(A).ok()
            })
        );
        // an error that names no address is still a refusal of the oldest waiting one
        assert!(matches!(
            parse_watch_frame(r#"{"channel":"error","data":"Invalid subscription"}"#, 1),
            Some(WatchFrame::Refused { user: None, .. })
        ));
        for text in [
            r#"{"channel":"pong"}"#,
            "not json",
            r#"{"channel":"trades","data":[]}"#,
        ] {
            assert_eq!(parse_watch_frame(text, 1), None);
        }
    }

    fn fills_frame(n: usize, first_tid: u64) -> WatchFrame {
        WatchFrame::Fills {
            user: Address::from_hex(A).unwrap(),
            fills: (0..n as u64)
                .map(|i| WatchFill {
                    coin: "BTC".into(),
                    px: 1.0,
                    sz: 1.0,
                    buy: true,
                    time: 1,
                    start_position: 0.0,
                    dir: "Open Long".into(),
                    closed_pnl: 0.0,
                    tid: first_tid + i,
                    liquidation: false,
                })
                .collect(),
            recv_ms: 1,
        }
    }

    /// A flood is bounded: the oldest fills go, the count says how many, and the desk is woken
    /// once however many frames came.
    #[test]
    fn the_queue_is_bounded_drops_the_oldest_and_counts() {
        let queue = WatchQueue::with_caps(100, 4);
        let mut wakes = 0;
        for n in 0..10_000u64 {
            if queue.push(fills_frame(1, n)) {
                wakes += 1;
            }
        }
        assert_eq!(wakes, 1, "one wake for the whole flood");
        assert_eq!(queue.pushed_fills(), 10_000);
        assert_eq!(queue.dropped_fills(), 9_900);
        assert_eq!(queue.held_fills(), 100);
        let frames = queue.drain(usize::MAX);
        let tids: Vec<u64> = frames
            .iter()
            .flat_map(|f| match f {
                WatchFrame::Fills { fills, .. } => fills.iter().map(|f| f.tid).collect(),
                _ => Vec::new(),
            })
            .collect();
        assert_eq!(tids.first(), Some(&9_900));
        assert_eq!(
            tids.last(),
            Some(&9_999),
            "the newest fills are the ones kept"
        );
        assert!(queue.is_empty());
        queue.take_wake();
        assert!(
            queue.push(fills_frame(1, 0)),
            "emptied and taken: the next push wakes again"
        );
        assert!(!queue.push(fills_frame(1, 1)), "and only the first of them");
    }

    #[test]
    fn one_frame_larger_than_the_lane_keeps_its_newest_fills() {
        let queue = WatchQueue::with_caps(10, 4);
        queue.push(fills_frame(25, 100));
        assert_eq!(queue.dropped_fills(), 15);
        let frames = queue.drain(usize::MAX);
        let WatchFrame::Fills { fills, .. } = &frames[0] else {
            panic!()
        };
        assert_eq!(
            fills.iter().map(|f| f.tid).collect::<Vec<_>>(),
            (115..125).collect::<Vec<_>>()
        );
    }

    /// The control lane comes out first and a flood of fills never pushes a refusal out.
    #[test]
    fn control_frames_are_not_lost_to_a_flood_of_fills() {
        let queue = WatchQueue::with_caps(50, 4);
        queue.push(WatchFrame::Connected);
        for n in 0..1_000u64 {
            queue.push(fills_frame(1, n));
        }
        queue.push(WatchFrame::Refused {
            user: None,
            message: "no".into(),
        });
        let out = queue.drain(10);
        assert!(matches!(out[0], WatchFrame::Connected));
        assert!(matches!(out[1], WatchFrame::Refused { .. }));
        assert_eq!(
            out.len(),
            2 + 10,
            "the control lane whole, the data lane up to the cost asked"
        );
        assert_eq!(queue.dropped_control(), 0);
        for _ in 0..10 {
            queue.push(WatchFrame::Connected);
        }
        assert_eq!(
            queue.dropped_control(),
            6,
            "a control lane of its own is bounded as well"
        );
    }
}
