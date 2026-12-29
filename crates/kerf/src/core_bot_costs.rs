// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a bot's execution costs it, order by order: the exchange knows only what traded, the desk
//! knows what each order was meant to do. An order's cost is its implementation shortfall against
//! the mid when the request reached the desk (`m0`):
//! `s·(p̄ − m0)/m0·q_filled + s·(m_end − m0)/m0·q_left + fees`, where `q_left` is what did not fill and
//! `m_end` the mid when the order ended. A work of `kerfIntent` is one order of its whole size.

use super::*;

/// Orders kept after they ended.
pub(super) const KEEP: usize = 20_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Way {
    RawTaker,
    RawMaker,
    SmartMaker,
    Slice,
}

impl Way {
    pub(super) fn name(self) -> &'static str {
        match self {
            Way::RawTaker => "raw_taker",
            Way::RawMaker => "raw_maker",
            Way::SmartMaker => "smart_maker",
            Way::Slice => "slice",
        }
    }

    /// A bot's own order by its `t`: an IOC, a market trigger or a limit.
    pub(super) fn of(kind: &Value) -> Way {
        match kind["limit"]["tif"].as_str() {
            Some("Alo" | "Gtc") => Way::RawMaker,
            _ => Way::RawTaker,
        }
    }
}

#[derive(Debug, Clone)]
pub(super) struct Order {
    cloid: Cloid,
    bot: u32,
    coin: String,
    way: Way,
    is_buy: bool,
    sz: f64,
    m0: Option<f64>,
    t0: u64,
    filled_sz: f64,
    filled_usd: f64,
    maker_usd: f64,
    fee: f64,
    kerf: f64,
    fills: u64,
    /// a post-only order the exchange refused because it would have taken
    alo_refused: bool,
    m_end: Option<f64>,
    /// what the cost table expected the order to cost, bps of what it meant
    est_bps: Option<f64>,
}

impl Order {
    /// What the filled part cost, in bps of it: fees and price.
    fn fact_bps(&self) -> Option<f64> {
        let price = self.price_usd()?;
        (self.filled_usd > 0.0).then(|| (self.fee + price) / self.filled_usd * 1e4)
    }

    fn side(&self) -> f64 {
        if self.is_buy {
            1.0
        } else {
            -1.0
        }
    }

    /// What the order meant to trade, in dollars at `m0`.
    fn meant_usd(&self) -> f64 {
        self.m0.map_or(0.0, |m| m * self.sz)
    }

    /// The price part of what filled, in dollars: positive is a cost.
    fn price_usd(&self) -> Option<f64> {
        let m0 = self.m0.filter(|m| *m > 0.0)?;
        (self.filled_sz > 0.0).then(|| {
            let avg = self.filled_usd / self.filled_sz;
            self.side() * (avg - m0) / m0 * self.filled_sz * m0
        })
    }

    /// What the part that did not fill missed, in dollars: the price moved away from it.
    fn missed_usd(&self) -> Option<f64> {
        let m0 = self.m0.filter(|m| *m > 0.0)?;
        let left = (self.sz - self.filled_sz).max(0.0);
        if left <= 0.0 || self.alo_refused {
            return Some(0.0);
        }
        let end = self.m_end?;
        Some(self.side() * (end - m0) / m0 * left * m0)
    }

    fn size_bucket(&self) -> &'static str {
        match self.meant_usd() {
            x if x < 100.0 => "<100",
            x if x < 1_000.0 => "100-1k",
            x if x < 10_000.0 => "1k-10k",
            _ => "10k+",
        }
    }

    fn key(&self, by: &str) -> String {
        match by {
            "way" => self.way.name().into(),
            "coin" => self.coin.clone(),
            "hour" => format!("{:02}", (self.t0 / 3_600_000) % 24),
            "size" => self.size_bucket().into(),
            _ => "all".into(),
        }
    }
}

/// An order as it is sent: who, where, how, which side, how much, the mid when it was asked for.
pub(super) struct New<'a> {
    pub(super) bot: u32,
    pub(super) coin: &'a str,
    pub(super) way: Way,
    pub(super) is_buy: bool,
    pub(super) sz: f64,
    pub(super) m0: Option<f64>,
    pub(super) now: u64,
    pub(super) est_bps: Option<f64>,
}

#[derive(Debug, Default)]
pub(super) struct Costs {
    open: HashMap<Cloid, Order>,
    done: VecDeque<Order>,
    /// requests of each bot since the desk started (orders, cancels and modifies counted one by one)
    requests: HashMap<u32, u64>,
}

#[derive(Default)]
struct Sum {
    orders: u64,
    fills: u64,
    meant: f64,
    filled: f64,
    maker: f64,
    fee: f64,
    kerf: f64,
    price: f64,
    price_on: f64,
    missed: f64,
    missed_on: f64,
    alo_refused: u64,
    canceled: u64,
    /// orders with a fill and an estimate: what they cost and what was expected, weighted by
    /// what filled
    judged_usd: f64,
    fact: f64,
    est: f64,
}

impl Sum {
    fn add(&mut self, o: &Order) {
        self.orders += 1;
        self.fills += o.fills;
        self.meant += o.meant_usd();
        self.filled += o.filled_usd;
        self.maker += o.maker_usd;
        self.fee += o.fee;
        self.kerf += o.kerf;
        if let Some(usd) = o.price_usd() {
            self.price += usd;
            self.price_on += o.filled_usd;
        }
        if let Some(usd) = o.missed_usd() {
            self.missed += usd;
            self.missed_on += o.meant_usd();
        }
        self.alo_refused += u64::from(o.alo_refused);
        if let (Some(fact), Some(est)) = (o.fact_bps(), o.est_bps) {
            self.judged_usd += o.filled_usd;
            self.fact += fact * o.filled_usd;
            self.est += est * o.filled_usd;
        }
        let left = o.sz - o.filled_sz > 1e-12;
        self.canceled += u64::from(left && !o.alo_refused && o.way != Way::RawTaker);
    }

    fn view(&self, requests: Option<u64>) -> Value {
        let bps = |usd: f64, on: f64| (on > 0.0).then(|| usd / on * 1e4);
        let fee_bps = bps(self.fee, self.filled);
        let price_bps = bps(self.price, self.price_on);
        let shortfall = self.fee + self.price + self.missed;
        json!({
            "orders": self.orders,
            "fills": self.fills,
            "meant_usd": self.meant,
            "filled_usd": self.filled,
            "fill_ratio": (self.meant > 0.0).then(|| self.filled / self.meant),
            "maker_usd": self.maker,
            "fee_usd": self.fee,
            "fee_kerf_usd": self.kerf,
            "fee_bps": fee_bps,
            "price_usd": self.price,
            "price_bps": price_bps,
            "missed_usd": self.missed,
            "missed_bps": bps(self.missed, self.missed_on),
            "shortfall_usd": shortfall,
            "shortfall_bps": bps(shortfall, self.meant),
            "alo_refused": self.alo_refused,
            "canceled": self.canceled,
            "cancels_per_fill": (self.fills > 0).then(|| self.canceled as f64 / self.fills as f64),
            "requests_per_usd": requests.filter(|_| self.filled > 0.0).map(|n| n as f64 / self.filled),
            "estimate_bps": bps(self.est / 1e4, self.judged_usd),
            "fact_minus_estimate_bps": bps((self.fact - self.est) / 1e4, self.judged_usd),
        })
    }
}

impl Costs {
    pub(super) fn sent(&mut self, cloid: Cloid, new: New) {
        let New {
            bot,
            coin,
            way,
            is_buy,
            sz,
            m0,
            now,
            est_bps,
        } = new;
        self.open.insert(
            cloid,
            Order {
                cloid,
                bot,
                coin: coin.to_string(),
                way,
                is_buy,
                sz,
                m0,
                t0: now,
                filled_sz: 0.0,
                filled_usd: 0.0,
                maker_usd: 0.0,
                fee: 0.0,
                kerf: 0.0,
                fills: 0,
                alo_refused: false,
                m_end: None,
                est_bps,
            },
        );
    }

    pub(super) fn filled(&mut self, cloid: &Cloid, fill: &Fill) {
        // a fill heard after its order ended (an IOC answered before its fill) joins the ended order
        let Some(o) = self.open.get_mut(cloid).or_else(|| {
            self.done
                .iter_mut()
                .rev()
                .take(1_000)
                .find(|o| o.cloid == *cloid)
        }) else {
            return;
        };
        let (px, sz) = (to_f64(fill.px), to_f64(fill.sz));
        o.filled_sz += sz;
        o.filled_usd += px * sz;
        if !fill.crossed {
            o.maker_usd += px * sz;
        }
        o.fee += fill.fee.unwrap_or(0.0);
        o.kerf += fill.builder_fee.unwrap_or(0.0);
        o.fills += 1;
    }

    /// Returns the order that is no longer kept for it.
    pub(super) fn ended(
        &mut self,
        cloid: &Cloid,
        alo_refused: bool,
        mid: Option<f64>,
    ) -> Option<Cloid> {
        let mut o = self.open.remove(cloid)?;
        o.alo_refused = alo_refused;
        o.m_end = mid.or(o.m0);
        self.done.push_back(o);
        if self.done.len() <= KEEP {
            return None;
        }
        self.done.pop_front().map(|o| o.cloid)
    }

    /// How a way's estimates came out against this bot's orders: how many, and the mean of what
    /// they cost minus what was expected, bps.
    pub(super) fn calib(&self, bot: u32, way: Way) -> (u64, Option<f64>) {
        let (mut n, mut sum) = (0u64, 0.0);
        for o in self.done.iter().filter(|o| o.bot == bot && o.way == way) {
            if let (Some(fact), Some(est)) = (o.fact_bps(), o.est_bps) {
                n += 1;
                sum += fact - est;
            }
        }
        (n, (n > 0).then(|| sum / n as f64))
    }

    pub(super) fn coin_of(&self, cloid: &Cloid) -> Option<String> {
        self.open.get(cloid).map(|o| o.coin.clone())
    }

    pub(super) fn request(&mut self, bot: u32, n: u64) {
        *self.requests.entry(bot).or_default() += n;
    }

    /// A bot's ended orders, all of them and cut `by` way, coin, hour (UTC) or size.
    pub(super) fn view(&self, bot: u32, by: Option<&str>) -> Value {
        let mine = || self.done.iter().filter(|o| o.bot == bot);
        let requests = self.requests.get(&bot).copied();
        let mut all = Sum::default();
        mine().for_each(|o| all.add(o));
        let mut out = json!({
            "orders": all.view(requests),
            "open": self.open.values().filter(|o| o.bot == bot).count(),
        });
        if let Some(by) = by {
            let mut groups: BTreeMap<String, Sum> = BTreeMap::new();
            mine().for_each(|o| groups.entry(o.key(by)).or_default().add(o));
            out["by"] = json!(by);
            out["rows"] = Value::Array(
                groups
                    .iter()
                    .map(|(k, s)| {
                        let mut row = s.view(None);
                        row["key"] = json!(k);
                        row
                    })
                    .collect(),
            );
        }
        out
    }

    /// The same as rows of a CSV, one per ended order.
    pub(super) fn csv(&self, bot: u32) -> String {
        let mut out = String::from("t0_ms,coin,way,side,size,meant_usd,filled_usd,maker_usd,fee_usd,fee_kerf_usd,price_usd,missed_usd,alo_refused\n");
        for o in self.done.iter().filter(|o| o.bot == bot) {
            out.push_str(&format!(
                "{},{},{},{},{},{:.4},{:.4},{:.4},{:.6},{:.6},{},{},{}\n",
                o.t0,
                o.coin,
                o.way.name(),
                if o.is_buy { "buy" } else { "sell" },
                o.sz,
                o.meant_usd(),
                o.filled_usd,
                o.maker_usd,
                o.fee,
                o.kerf,
                o.price_usd().map_or(String::new(), |x| format!("{x:.6}")),
                o.missed_usd().map_or(String::new(), |x| format!("{x:.6}")),
                o.alo_refused,
            ));
        }
        out
    }
}

/// One line for a person: what the bot pays on what it traded, and of what.
pub(super) fn line(orders: &Value, markout_bps: Option<f64>) -> String {
    let Some(fee) = orders["fee_bps"].as_f64() else {
        return "nothing has traded yet".into();
    };
    let price = orders["price_bps"].as_f64().unwrap_or(0.0);
    let mut text = format!(
        "pays {:.1} bps on what it traded: fees {fee:.1} + price {price:.1}",
        fee + price - markout_bps.unwrap_or(0.0)
    );
    if let Some(m) = markout_bps {
        text.push_str(&format!(" + markout {:.1}", -m));
    }
    if let Some(missed) = orders["missed_bps"].as_f64().filter(|m| m.abs() >= 0.05) {
        text.push_str(&format!("; what did not fill missed {missed:.1} bps"));
    }
    text
}
