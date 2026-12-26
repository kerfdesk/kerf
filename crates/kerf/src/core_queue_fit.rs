// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk's own fit of the queue model (`hl_engines::queue_fit`).
//!
//! Every Smart Maker order the desk finishes leaves a sample in the journal (`{"k":"queue"}`):
//! what the model read when the order came to rest, and how the order went. The model the desk
//! works with - the forecasts of its orders, the estimate of the ticket - is the tapes' one
//! corrected by those samples, fitted again after every finished order and once at the start,
//! when the journal's samples of the last thirty days are read away from the trading thread.
//! `GET /api/queue/fit` shows it: the model, how much of the say the desk's own orders have, and
//! the forecasts against what happened in ten buckets (the Review page's chart).

use super::*;
use hl_engines::queue_fit::{
    refit, said_against_done, Fit, Sample, SAMPLES_MAX, SAMPLE_AGE_MS, TAPES_WORTH_ORDERS,
};
use hl_engines::queue_model::Model;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum History {
    #[default]
    None,
    Asked,
    Done,
}

pub(super) struct QueueDesk {
    /// when each forecast was made, and the sample: the oldest first
    samples: VecDeque<(u64, Sample)>,
    fit: Fit,
    history: History,
}

impl Default for QueueDesk {
    fn default() -> Self {
        QueueDesk {
            samples: VecDeque::new(),
            fit: Fit::tapes(&Model::FITTED),
            history: History::None,
        }
    }
}

impl Core {
    /// The queue model this desk works with now.
    pub(super) fn queue_model(&self) -> Model {
        self.queue.fit.model
    }

    /// The fit the model comes from: how many of the desk's orders it read, and their say.
    pub(super) fn queue_fit(&self) -> &Fit {
        &self.queue.fit
    }

    /// Once: the journal's samples are read away from the trading thread
    /// (`CoreMsg::QueueHistory` brings them).
    pub(super) fn queue_history_ask(&mut self, now: u64) {
        if self.queue.history != History::None {
            return;
        }
        let Some(path) = self.journal.as_ref().map(|j| j.path().to_path_buf()) else {
            self.queue.history = History::Done;
            return;
        };
        // a core that runs outside a runtime (a test that drives it by hand) reads nothing
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            self.queue.history = History::Done;
            return;
        };
        self.queue.history = History::Asked;
        let tx = self.tx.clone();
        let from_ms = now.saturating_sub(SAMPLE_AGE_MS);
        runtime.spawn_blocking(move || {
            let data = crate::journal::read(&path, crate::journal::JOURNAL_LIMIT);
            let rows: Vec<(u64, Sample)> = data
                .queue
                .iter()
                .filter(|row| row.t_ms >= from_ms)
                .map(|row| (row.t_ms, row.sample))
                .collect();
            let _ = tx.send(CoreMsg::QueueHistory(rows));
        });
    }

    /// The journal's samples are in: they go before the ones of this session.
    pub(super) fn queue_history_in(&mut self, mut rows: Vec<(u64, Sample)>, now: u64) {
        self.queue.history = History::Done;
        // a sample of this session is in the file too by now: once
        let first_own = self.queue.samples.front().map(|(at, _)| *at);
        rows.retain(|(at, _)| first_own.is_none_or(|own| *at < own));
        rows.sort_by_key(|(at, _)| *at);
        for row in rows.into_iter().rev() {
            self.queue.samples.push_front(row);
        }
        self.queue_refit(now);
    }

    /// A Smart Maker order finished: its sample goes into the journal and into the fit.
    pub(super) fn queue_sample_in(
        &mut self,
        id: u32,
        coin: &str,
        at: u64,
        sample: Sample,
        now: u64,
    ) {
        let name = self.display_name(coin);
        let est = self.estimates.of_task(id);
        if let Some(journal) = self.journal.as_mut() {
            journal.append_queue(crate::journal::JournalQueue {
                t_ms: at,
                coin: coin.to_string(),
                name,
                est,
                sample,
            });
        }
        self.queue.samples.push_back((at, sample));
        self.queue_refit(now);
    }

    fn queue_refit(&mut self, now: u64) {
        let from_ms = now.saturating_sub(SAMPLE_AGE_MS);
        while self
            .queue
            .samples
            .front()
            .is_some_and(|(at, _)| *at < from_ms)
            || self.queue.samples.len() > SAMPLES_MAX
        {
            self.queue.samples.pop_front();
        }
        let samples: Vec<Sample> = self.queue.samples.iter().map(|(_, s)| *s).collect();
        let before = self.queue.fit.model;
        self.queue.fit = refit(&Model::FITTED, &samples);
        if self.queue.fit.model != before {
            self.state_dirty = true;
        }
    }

    /// `GET /api/queue/fit`.
    pub(super) fn queue_fit_view(&self) -> Value {
        let samples: Vec<Sample> = self.queue.samples.iter().map(|(_, s)| *s).collect();
        let fit = &self.queue.fit;
        json!({
            "model": fit.model,
            "tapes": Model::FITTED,
            "orders": fit.orders,
            "outcomes": fit.outcomes,
            "shift": fit.shift,
            "scale": fit.scale,
            "own_share": fit.own_share,
            "tapes_worth_orders": TAPES_WORTH_ORDERS,
            "samples": samples.len(),
            "since_ms": self.queue.samples.front().map(|(at, _)| *at),
            "complete": self.queue.history == History::Done,
            "calibration": said_against_done(&samples),
            "note": "model is the queue model this desk works with: the one fitted on recorded tapes (tapes), corrected by the desk's own Smart Maker orders of the last 30 days - logit(p) = shift + scale * logit(p of tapes). own_share is how much of the say those orders have. calibration: what the desk said of its orders (the chance of a complete fill as a maker within 10, 30 and 60 s) against what happened, in ten buckets of the forecast; an order canceled or sent to take before a horizon passed is left out of that horizon.",
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(expected_s: f64, filled_s: Option<f64>) -> Sample {
        let model = Model::FITTED;
        Sample {
            expected_s,
            behind_bps: 0.0,
            vol_bps: Some(0.7),
            event_rate: Some(5.0),
            said: [10.0, 30.0, 60.0].map(|h| model.chance(h, expected_s, 0.0, Some(0.7))),
            filled_s,
            worked_s: filled_s.unwrap_or(120.0),
        }
    }

    /// A desk without orders of its own works with the tapes' model; its orders move the model
    /// as they finish, each is written to the journal, and the journal's samples of an earlier
    /// session are read back in front of this session's.
    #[test]
    fn the_desks_orders_move_its_queue_model_and_are_kept_in_the_journal() {
        let dir = std::env::temp_dir().join(format!("kerf-queue-fit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("journal.jsonl");
        let (mut core, _rx, _ui) = offline_core(4);
        core.journal = Some(crate::journal::Journal::open(
            path.clone(),
            crate::journal::JOURNAL_LIMIT,
        ));
        assert_eq!(core.queue_model(), Model::FITTED);
        let view = core.queue_fit_view();
        assert_eq!(
            (&view["orders"], &view["own_share"]),
            (&json!(0), &json!(0.0))
        );
        // forty orders that the tapes gave an even chance and that never filled
        let now = now_ms();
        for i in 0..40u32 {
            core.queue_sample_in(
                i + 1,
                "BTC",
                now - 1_000 + u64::from(i),
                sample(4.0, None),
                now,
            );
        }
        let fitted = core.queue_model();
        assert!(fitted.a < Model::FITTED.a, "{fitted:?}");
        let said = Model::FITTED.chance(30.0, 4.0, 0.0, Some(0.7));
        assert!(fitted.chance(30.0, 4.0, 0.0, Some(0.7)) < said - 0.1);
        let view = core.queue_fit_view();
        assert_eq!(view["orders"], 40);
        assert_eq!(view["calibration"][1]["horizon_s"], 30);
        assert_eq!(view["calibration"][1]["forecasts"], 40);
        let bucket = ((said * 10.0).floor() as usize).min(9);
        assert_eq!(view["calibration"][1]["buckets"][bucket]["filled"], 0.0);
        // the ticket's estimate reads the same model
        drop(core);
        let data = crate::journal::read(&path, crate::journal::JOURNAL_LIMIT);
        assert_eq!(data.queue.len(), 40);
        assert_eq!(data.queue[0].sample, sample(4.0, None));
        assert_eq!(data.skipped_lines, 0);

        // the next session: the journal's samples come in front of its own, each once
        let (mut core, _rx, _ui) = offline_core(4);
        core.queue_sample_in(1, "BTC", now + 5_000, sample(4.0, Some(3.0)), now + 6_000);
        let rows: Vec<(u64, Sample)> = data.queue.iter().map(|q| (q.t_ms, q.sample)).collect();
        let mut with_own = rows.clone();
        with_own.push((now + 5_000, sample(4.0, Some(3.0))));
        core.queue_history_in(with_own, now + 7_000);
        assert_eq!(core.queue.samples.len(), 41);
        assert!(core.queue.samples.iter().map(|(at, _)| *at).is_sorted());
        assert_eq!(core.queue_fit_view()["complete"], true);
        // a sample older than thirty days is let go
        core.queue_history_in(vec![(now - SAMPLE_AGE_MS - 1, sample(4.0, None))], now);
        assert_eq!(core.queue.samples.len(), 41);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
