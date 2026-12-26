// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Where the desk's market contexts come from.
//!
//! **The one source of truth** for mark, oracle, mid, funding, open interest, volume and
//! previous-day price of every perp on every dex, and for how fresh they are, is one documented
//! WebSocket stream, `pac` (a snapshot, then every few seconds what changed; merged into whole
//! contexts by `hl_core::ws::PacMirror`). The desk follows nothing else for them. When no frame of
//! it comes for a minute the contexts are read over REST (`metaAndAssetCtxs`, once a minute) until
//! it speaks again: that is the documented fallback.
//!
//! **What `pac` does not carry**: the `premium` and the impact prices (`impactPxs`). They come from
//!
//! * the per-market stream (`activeAssetCtx`, about once a second) of a market the desk follows or
//!   the radar watches closely,
//! * the REST reads of `metaAndAssetCtxs` (the discovery, the metadata refresh every ten minutes,
//!   the silent-stream fallback), and
//! * an OPTIONAL enrichment: the per-dex `assetCtxs` stream (every ~20 s), which Hyperliquid's
//!   WebSocket documentation does not list but still serves. From its frames the desk takes ONLY the
//!   premium and the impact prices (`on_asset_ctxs`): never a mark, a mid or a funding rate (a frame
//!   of it can be older than the `pac` state), never freshness (`last_dex_ctx_ms`, the radar's
//!   context age), and nothing waits for it. The stale-data guard does not know it exists. If it is
//!   removed or never answers, the desk says so once in the log (`asset_ctxs_tick`) and goes on:
//!   a premium then shows for the markets of the first two sources only. The socket is not
//!   disturbed by it: a refusal frame (`error` channel) is read as no event, nothing reconnects or
//!   subscribes again because of it.
//!
//! A context made from `pac` keeps the premium and the impact prices of their last read for
//! [`EXTRAS_KEEP_MS`] (`ctx_extras_ms`, stamped by each of the three sources) and shows none after
//! that: a premium of ten minutes ago is not the premium, and every reader of those two fields
//! (the radar's funding and thin-book tables, the carry's top of book) already takes "none" for an
//! answer. A market's data is as fresh as the frame it came in: a `{}` entry of a diff says
//! "unchanged", and the market counts as read.

use super::*;

/// A premium or an impact price read this long ago is not carried into the next context.
pub(super) const EXTRAS_KEEP_MS: u64 = 90_000;
/// A context the per-market stream delivered this recently is newer than any frame of `pac`.
const LIVE_CTX_MS: u64 = 5_000;
/// The optional `assetCtxs` stream is given this long, from its subscription, to say anything.
pub(super) const ASSET_CTXS_WAIT_MS: u64 = 30_000;

impl Core {
    /// The optional `assetCtxs` stream was just asked for (or asked for again, after a reconnect):
    /// it is awaited, without anything waiting for it. Only a core with sockets asks.
    pub(super) fn expect_asset_ctxs(&mut self, now: u64) {
        if !self.offline && !self.radar_dexs.is_empty() && self.asset_ctxs_wait_ms.is_none() {
            self.asset_ctxs_wait_ms = Some(now);
        }
    }

    /// Once a second: when the optional stream has said nothing for [`ASSET_CTXS_WAIT_MS`] after
    /// it was asked for (removed, refused with an error frame, or never acknowledged), say so once.
    /// Nothing else follows: no new subscription, no reconnection, no flag of stale data.
    pub(super) fn asset_ctxs_tick(&mut self, now: u64) {
        let Some(from) = self.asset_ctxs_wait_ms else {
            return;
        };
        if now.saturating_sub(from) < ASSET_CTXS_WAIT_MS {
            return;
        }
        self.asset_ctxs_wait_ms = None;
        self.asset_ctxs_missing = true;
        tracing::warn!(
            "market contexts: the assetCtxs stream (optional, not in Hyperliquid's WebSocket documentation) has not answered: premium and impact prices now come only from followed markets and REST reads; mark, funding and freshness are unaffected (pac)"
        );
    }

    /// A frame of the optional `assetCtxs` stream: the contexts of one dex in its universe order.
    /// ONLY the premium and the impact prices are taken (and stamped for [`EXTRAS_KEEP_MS`]): the
    /// frame can be older than the `pac` state, so its mark, mid and funding are never read, and it
    /// makes nothing fresher - `last_dex_ctx_ms` is not touched, nor the radar's context age. A
    /// market whose context the per-market stream delivered a moment ago has its own.
    pub(super) fn on_asset_ctxs(&mut self, dex: &str, ctxs: &[Option<AssetCtx>], now: u64) {
        self.asset_ctxs_wait_ms = None;
        self.asset_ctxs_seen = true;
        if std::mem::replace(&mut self.asset_ctxs_missing, false) {
            tracing::info!("market contexts: the assetCtxs stream answers again: premium and impact prices are read from it");
        }
        let Some(layout) = self.dex_layouts.get(dex) else {
            return;
        };
        for (coin, ctx) in layout.iter().zip(ctxs) {
            let Some(ctx) = ctx else { continue };
            if self
                .ctx_rx
                .get(coin)
                .is_some_and(|at| now.saturating_sub(*at) < LIVE_CTX_MS)
            {
                continue;
            }
            if let Some(held) = self.universe.get_mut(coin).and_then(|m| m.ctx.as_mut()) {
                held.premium = ctx.premium;
                held.impact_bid = ctx.impact_bid;
                held.impact_ask = ctx.impact_ask;
            }
            self.ctx_extras_ms.insert(coin.clone(), now);
            self.radar
                .on_extras(coin, ctx.premium, ctx.impact_bid, ctx.impact_ask, now);
        }
    }

    /// No frame of the `pac` stream for a minute: the contexts are read over REST (`refresh_ctxs`,
    /// once a minute) until it speaks again. Said once in the log, not every minute.
    pub(super) fn note_pac_silent(&mut self) {
        if !std::mem::replace(&mut self.pac_silent_noted, true) {
            self.pac_seen = false;
            tracing::warn!(
                "market contexts: no frame of the pac stream for a minute: reading them over REST (metaAndAssetCtxs) once a minute until it speaks again"
            );
        }
    }

    /// A `pac` frame, merged: the contexts of the dexes it named, in each dex's universe order.
    /// Every market of such a dex counts as read now, a market with `{}` in the diff included.
    pub(super) fn on_pac_ctxs(
        &mut self,
        dexes: Vec<(String, Vec<Option<AssetCtx>>)>,
        snapshot: bool,
        now: u64,
    ) {
        self.pac_silent_noted = false;
        if snapshot || !self.pac_seen {
            self.pac_seen = true;
            tracing::info!(
                "market contexts: the pac stream answered ({} perp dex(es) in its {})",
                dexes.len(),
                if snapshot { "snapshot" } else { "first frame" }
            );
        }
        for (dex, ctxs) in dexes {
            let Some(layout) = self.dex_layouts.get(&dex) else {
                continue;
            };
            for (coin, ctx) in layout.iter().zip(ctxs) {
                let Some(mut ctx) = ctx else { continue };
                // a market followed closely has a context a second old: not overwritten by a
                // frame of the bulk stream, which can be older
                if self
                    .ctx_rx
                    .get(coin)
                    .is_some_and(|at| now.saturating_sub(*at) < LIVE_CTX_MS)
                {
                    continue;
                }
                let held = self.universe.get(coin).and_then(|m| m.ctx);
                let extras_fresh = self
                    .ctx_extras_ms
                    .get(coin)
                    .is_some_and(|at| now.saturating_sub(*at) <= EXTRAS_KEEP_MS);
                if let Some(held) = held.filter(|_| extras_fresh) {
                    ctx.premium = held.premium;
                    ctx.impact_bid = held.impact_bid;
                    ctx.impact_ask = held.impact_ask;
                }
                if let Some(market) = self.universe.get_mut(coin) {
                    market.ctx = Some(ctx);
                }
                note_mark(&mut self.mark_ms, coin, now);
                self.radar.on_ctx(coin, &ctx, false, now);
            }
        }
        self.last_dex_ctx_ms = now;
        self.markets_dirty = true;
    }
}
