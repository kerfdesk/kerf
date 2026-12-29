// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Funding payments of an account, as Hyperliquid reports them.
//!
//! Three sources carry the same payment:
//!
//! - `{"type": "userFunding", "user", "startTime", "endTime"}` on `/info`: rows of
//!   `{time, hash, delta: {type: "funding", coin, usdc, szi, fundingRate, nSamples}}`, oldest
//!   first, every perp dex in one answer (HIP-3 coins carry their dex prefix; a `dex` field in the
//!   request is ignored). Both times are inclusive. One answer holds at most 500 rows and every
//!   coin of an hour shares one timestamp, so an account with many positions has page boundaries
//!   inside a timestamp: [`FundingPages`] pages inclusively and drops what it already returned.
//! - the `userFundings` stream: `{isSnapshot, user, fundings: [{time, coin, usdc, szi,
//!   fundingRate, nSamples}]}`. The snapshot after a (re)subscription holds the 100 newest rows
//!   only, so it speeds a recovery up but never proves it complete.
//! - `cumFunding` of a position in `clearinghouseState`: `{allTime, sinceOpen, sinceChange}`.
//!
//! Signs: `usdc` is the account's cash flow (negative: paid, as a long does at a positive rate);
//! `cumFunding` counts what the position paid, so it has the opposite sign. `szi` is the whole
//! position of the account on that coin when the payment was settled. The settlement time is a
//! few tens of milliseconds past the hour, not the hour itself, and `hash` is all zeros: the
//! stable identity of a payment is its time and coin.

use rust_decimal::Decimal;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::str::FromStr;

/// The most rows one `userFunding` answer holds.
pub const USER_FUNDING_PAGE: usize = 500;

/// One funding payment of one position.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FundingPayment {
    /// the exchange's settlement time, milliseconds
    pub time: u64,
    pub coin: String,
    /// the account's cash flow: negative when it paid
    pub usdc: Decimal,
    /// the signed position the payment was settled on
    pub szi: Decimal,
    /// the hourly rate it was settled at
    pub funding_rate: Decimal,
}

/// What tells one payment from every other: an account has one position per coin, and it is
/// paid once per settlement.
pub type FundingKey = (u64, String);

fn number(value: &Value) -> Option<Decimal> {
    // the documented example carries a stray space inside the string (`" -3.625312"`)
    let number = Decimal::from_str(value.as_str()?.trim()).ok()?;
    crate::px::possible(number).then_some(number)
}

impl FundingPayment {
    /// A row of `userFunding` (`{time, hash, delta}`) or of the `userFundings` stream (flat).
    /// `None` for a ledger row of another kind and for a row that cannot be read.
    pub fn from_wire(row: &Value) -> Option<FundingPayment> {
        let fields = match row.get("delta") {
            Some(delta) => {
                if delta["type"] != "funding" {
                    return None;
                }
                delta
            }
            None => row,
        };
        Some(FundingPayment {
            time: row["time"].as_u64()?,
            coin: fields["coin"]
                .as_str()
                .filter(|c| !c.is_empty())?
                .to_string(),
            usdc: number(&fields["usdc"])?,
            szi: number(&fields["szi"])?,
            funding_rate: number(&fields["fundingRate"]).unwrap_or_default(),
        })
    }

    pub fn key(&self) -> FundingKey {
        (self.time, self.coin.clone())
    }
}

/// The funding rows of a `userFunding` answer or of a `fundings` array, in the order given.
pub fn parse_fundings(rows: &Value) -> Vec<FundingPayment> {
    rows.as_array()
        .map(|rows| rows.iter().filter_map(FundingPayment::from_wire).collect())
        .unwrap_or_default()
}

/// `cumFunding` of a position: what it paid in funding (negative: it received).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CumFunding {
    pub all_time: Decimal,
    /// since the position was opened from flat
    pub since_open: Decimal,
    /// since its size last changed
    pub since_change: Decimal,
}

impl CumFunding {
    /// From the `position` object of an `assetPositions` entry.
    pub fn from_position(position: &Value) -> Option<CumFunding> {
        let cum = position.get("cumFunding")?;
        Some(CumFunding {
            all_time: number(&cum["allTime"])?,
            since_open: number(&cum["sinceOpen"])?,
            since_change: number(&cum["sinceChange"])?,
        })
    }

    /// The cash the position has brought since it opened, in the sign of
    /// [`FundingPayment::usdc`].
    pub fn received_since_open(&self) -> Decimal {
        -self.since_open
    }
}

/// The pages of one read of `userFunding` over `[start, end]`. A full page is followed by the
/// next one, asked from that page's newest time again: the start is inclusive, so the rows of
/// that millisecond come back and are told apart by coin. A short page ends the read, complete.
#[derive(Debug)]
pub struct FundingPages {
    /// `startTime` of the page to ask for next; `None` once done
    next: Option<u64>,
    end_ms: u64,
    /// the newest time returned so far and the coins returned for it
    edge_ms: u64,
    edge: HashSet<String>,
    pages: usize,
    max_pages: usize,
    complete: bool,
    truncated: bool,
    through_ms: Option<u64>,
}

impl FundingPages {
    /// At most `max_pages` requests; what is left after them is for the next read.
    pub fn new(start_ms: u64, end_ms: u64, max_pages: usize) -> Self {
        FundingPages {
            next: (start_ms <= end_ms && max_pages > 0).then_some(start_ms),
            end_ms,
            edge_ms: 0,
            edge: HashSet::new(),
            pages: 0,
            max_pages,
            complete: start_ms > end_ms,
            truncated: false,
            through_ms: None,
        }
    }

    /// The body of the next `/info` request, `None` once the read is over.
    pub fn request(&self, user: &str) -> Option<Value> {
        self.next.map(|start| {
            json!({ "type": "userFunding", "user": user, "startTime": start, "endTime": self.end_ms })
        })
    }

    /// The answer to the last request. Returns its rows that no earlier page returned.
    pub fn take(&mut self, mut page: Vec<FundingPayment>) -> Vec<FundingPayment> {
        let Some(start) = self.next.take() else {
            return Vec::new();
        };
        self.pages += 1;
        let full = page.len() >= USER_FUNDING_PAGE;
        page.sort_by_key(|p| p.time);
        let newest = page.last().map(|p| p.time);
        let mut fresh = Vec::new();
        for payment in page {
            if payment.time < self.edge_ms || payment.time > self.end_ms {
                continue;
            }
            if payment.time > self.edge_ms {
                self.edge_ms = payment.time;
                self.edge.clear();
            }
            if self.edge.insert(payment.coin.clone()) {
                fresh.push(payment);
            }
        }
        match newest {
            _ if !full => {
                self.complete = true;
                self.through_ms = Some(self.end_ms);
            }
            Some(newest) if newest > start => {
                // rows of `newest` may continue on the next page
                self.through_ms = Some(newest - 1);
                if self.pages < self.max_pages {
                    self.next = Some(newest);
                }
            }
            _ => {
                // A full page of one millisecond, asked from that millisecond: the rows behind
                // it cannot be asked for. The read goes on past it and says so.
                self.truncated = true;
                self.through_ms = Some(start);
                if self.pages < self.max_pages {
                    self.next = Some(start + 1);
                }
            }
        }
        fresh
    }

    /// The last request could not be answered: the read ends where it is.
    pub fn fail(&mut self) {
        self.next = None;
    }

    pub fn is_done(&self) -> bool {
        self.next.is_none()
    }

    /// Every payment of the range was returned.
    pub fn is_complete(&self) -> bool {
        self.complete
    }

    /// More than a page of rows shared one timestamp: some of them were never returned.
    pub fn is_truncated(&self) -> bool {
        self.truncated
    }

    /// Every payment up to and including this time was returned (`None`: nothing is known yet).
    pub fn through_ms(&self) -> Option<u64> {
        self.through_ms
    }

    pub fn pages(&self) -> usize {
        self.pages
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dec(text: &str) -> Decimal {
        Decimal::from_str(text).unwrap()
    }

    fn payment(time: u64, coin: &str) -> FundingPayment {
        FundingPayment {
            time,
            coin: coin.to_string(),
            usdc: dec("0.01"),
            szi: dec("-1"),
            funding_rate: dec("0.0000125"),
        }
    }

    /// Serves `rows` the way the exchange does: oldest first, both ends inclusive, 500 at most.
    fn serve(rows: &[FundingPayment], request: &Value) -> Vec<FundingPayment> {
        let (start, end) = (
            request["startTime"].as_u64().unwrap(),
            request["endTime"].as_u64().unwrap(),
        );
        rows.iter()
            .filter(|p| p.time >= start && p.time <= end)
            .take(USER_FUNDING_PAGE)
            .cloned()
            .collect()
    }

    fn read_all(
        rows: &[FundingPayment],
        start: u64,
        end: u64,
    ) -> (Vec<FundingPayment>, FundingPages) {
        let mut pages = FundingPages::new(start, end, 64);
        let mut got = Vec::new();
        while let Some(request) = pages.request("0xabc") {
            got.extend(pages.take(serve(rows, &request)));
        }
        (got, pages)
    }

    /// Rows captured from mainnet for a public vault address (`userFunding`, three of them).
    #[test]
    fn parses_user_funding_rows() {
        let raw: Value = serde_json::from_str(
            r#"[
              {"time":1795741200049,"hash":"0x0000000000000000000000000000000000000000000000000000000000000000","delta":{"type":"funding","coin":"BTC","usdc":"0.014248","szi":"-0.06695","fundingRate":"0.0000035065","nSamples":null}},
              {"time":1795845600024,"hash":"0x0000000000000000000000000000000000000000000000000000000000000000","delta":{"type":"funding","coin":"xyz:TQQQ","usdc":"1.925861","szi":"216.0","fundingRate":"-0.0001841659","nSamples":null}},
              {"time":1795748400071,"hash":"0x0000000000000000000000000000000000000000000000000000000000000000","delta":{"type":"funding","coin":"NEAR","usdc":"-0.003311","szi":"87.9","fundingRate":"0.0000125","nSamples":null}},
              {"time":1795748400071,"hash":"0x01","delta":{"type":"deposit","usdc":"100.0"}},
              {"time":1795748400071,"hash":"0x02","delta":{"type":"funding","coin":"ETH","usdc":"oops","szi":"1"}}
            ]"#,
        )
        .unwrap();
        let rows = parse_fundings(&raw);
        assert_eq!(
            rows.len(),
            3,
            "the deposit and the unreadable row are left out"
        );
        assert_eq!(
            rows[0],
            FundingPayment {
                time: 1_795_741_200_049,
                coin: "BTC".into(),
                usdc: dec("0.014248"),
                szi: dec("-0.06695"),
                funding_rate: dec("0.0000035065"),
            }
        );
        // a short receives a positive rate; a long receives a negative one
        assert!(rows[0].szi < Decimal::ZERO && rows[0].usdc > Decimal::ZERO);
        assert_eq!(rows[1].coin, "xyz:TQQQ");
        assert!(rows[1].funding_rate < Decimal::ZERO && rows[1].usdc > Decimal::ZERO);
        assert!(rows[2].szi > Decimal::ZERO && rows[2].usdc < Decimal::ZERO);
        assert_eq!(rows[2].key(), (1_795_748_400_071, "NEAR".to_string()));
        // the documented example has a space inside the amount
        let documented = json!({ "delta": { "coin": "ETH", "fundingRate": "0.0000417", "szi": "49.1477", "type": "funding", "usdc": " -3.625312", "nSamples": null }, "hash": "0xa1", "time": 1_681_222_254_710u64 });
        assert_eq!(
            FundingPayment::from_wire(&documented).map(|p| p.usdc),
            Some(dec("-3.625312"))
        );
        assert!(parse_fundings(&json!({ "error": "x" })).is_empty());
    }

    /// `cumFunding` as mainnet reports it, next to the last payment of the same position: the
    /// payment of -0.013575 shows as +0.013575 paid since the size last changed.
    #[test]
    fn cum_funding_counts_what_was_paid() {
        let position: Value = serde_json::from_str(
            r#"{"coin":"BTC","szi":"-0.04772","leverage":{"type":"cross","value":20},"entryPx":"59878.4","positionValue":"2854.75356","unrealizedPnl":"2.645917","returnOnEquity":"0.0185197556","liquidationPx":"65031765.5660702363","marginUsed":"142.737678","maxLeverage":50,"cumFunding":{"allTime":"-612218.7370129999","sinceOpen":"-4.138694","sinceChange":"0.013575"}}"#,
        )
        .unwrap();
        let cum = CumFunding::from_position(&position).unwrap();
        assert_eq!(
            (cum.since_open, cum.since_change),
            (dec("-4.138694"), dec("0.013575"))
        );
        assert_eq!(cum.all_time, dec("-612218.7370129999"));
        assert_eq!(cum.received_since_open(), dec("4.138694"));
        assert_eq!(CumFunding::from_position(&json!({ "coin": "BTC" })), None);
        assert_eq!(
            CumFunding::from_position(
                &json!({ "cumFunding": { "allTime": "1", "sinceOpen": null, "sinceChange": "0" } })
            ),
            None
        );
    }

    #[test]
    fn short_answer_ends_the_read() {
        let rows = vec![
            payment(1_000, "BTC"),
            payment(1_000, "ETH"),
            payment(4_600, "BTC"),
        ];
        let (got, pages) = read_all(&rows, 500, 9_000);
        assert_eq!(got, rows);
        assert!(pages.is_complete() && !pages.is_truncated());
        assert_eq!((pages.pages(), pages.through_ms()), (1, Some(9_000)));
        // both ends are inclusive
        let (got, _) = read_all(&rows, 1_000, 4_600);
        assert_eq!(got.len(), 3);
        let (got, _) = read_all(&rows, 1_001, 4_599);
        assert!(got.is_empty());
        // an empty range asks for nothing
        let pages = FundingPages::new(10, 5, 8);
        assert!(pages.is_done() && pages.is_complete() && pages.request("0xabc").is_none());
    }

    /// 177 positions paid every hour: 500 rows end inside the third hour (146 of its 177 rows),
    /// as the public vault's history does.
    #[test]
    fn page_boundary_inside_one_timestamp_loses_nothing() {
        let hours = 9u64;
        let rows: Vec<FundingPayment> = (0..hours)
            .flat_map(|h| {
                (0..177).map(move |c| payment(3_600_000 * (h + 1) + 24, &format!("C{c}")))
            })
            .collect();
        let (got, pages) = read_all(&rows, 0, 3_600_000 * 20);
        assert_eq!(got.len(), rows.len(), "every row once");
        let keys: HashSet<FundingKey> = got.iter().map(FundingPayment::key).collect();
        assert_eq!(keys.len(), rows.len(), "no row twice");
        assert!(pages.is_complete() && !pages.is_truncated());
        assert!(pages.pages() > rows.len() / USER_FUNDING_PAGE);
        // the request after a full page starts at that page's newest time, not one past it
        let mut pages = FundingPages::new(0, 3_600_000 * 20, 64);
        let first = pages.request("0xabc").unwrap();
        pages.take(serve(&rows, &first));
        let second = pages.request("0xabc").unwrap();
        assert_eq!(second["startTime"], 3_600_000u64 * 3 + 24);
        assert_eq!(pages.through_ms(), Some(3_600_000 * 3 + 23));
    }

    #[test]
    fn overlapping_pages_return_each_row_once() {
        // exactly one page of rows: the second request starts at the last time and gets its rows again
        let rows: Vec<FundingPayment> = (0..USER_FUNDING_PAGE as u64)
            .map(|i| payment(1_000 + i / 4, &format!("C{}", i % 4)))
            .collect();
        let (got, pages) = read_all(&rows, 0, 10_000);
        assert_eq!(got, rows);
        assert_eq!(pages.pages(), 2);
        assert!(pages.is_complete());
        // rows of the exchange in no particular order within a page are still read in time order
        let mut shuffled = rows.clone();
        shuffled.reverse();
        let mut pages = FundingPages::new(0, 10_000, 8);
        let fresh = pages.take(shuffled);
        assert_eq!(fresh.len(), rows.len());
        assert!(fresh.windows(2).all(|w| w[0].time <= w[1].time));
    }

    #[test]
    fn more_than_a_page_in_one_millisecond_is_reported() {
        let mut rows: Vec<FundingPayment> = (0..USER_FUNDING_PAGE + 40)
            .map(|c| payment(5_000, &format!("C{c}")))
            .collect();
        rows.push(payment(8_600, "LATER"));
        let (got, pages) = read_all(&rows, 0, 10_000);
        // the exchange never returns the 40 rows behind the first 500 of that millisecond
        assert_eq!(got.len(), USER_FUNDING_PAGE + 1);
        assert_eq!(got.last().map(|p| p.coin.as_str()), Some("LATER"));
        assert!(pages.is_truncated() && pages.is_complete());
    }

    #[test]
    fn page_budget_and_failure_leave_the_read_incomplete() {
        let rows: Vec<FundingPayment> = (0..1_600u64).map(|i| payment(1_000 + i, "BTC")).collect();
        let mut pages = FundingPages::new(0, 10_000, 2);
        let mut got = Vec::new();
        while let Some(request) = pages.request("0xabc") {
            got.extend(pages.take(serve(&rows, &request)));
        }
        assert!(pages.is_done() && !pages.is_complete());
        assert_eq!(got.len(), 2 * USER_FUNDING_PAGE - 1);
        // the next read starts after what this one is sure of
        assert_eq!(pages.through_ms(), Some(got.last().unwrap().time - 1));
        let mut pages = FundingPages::new(0, 10_000, 8);
        let request = pages.request("0xabc").unwrap();
        pages.take(serve(&rows, &request));
        pages.fail();
        assert!(pages.is_done() && !pages.is_complete());
        assert_eq!(pages.through_ms(), Some(1_498));
    }
}
