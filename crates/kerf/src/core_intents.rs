// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The tasks a local program started through the automation API, as the desk keeps track of
//! them: what each one has filled, at what price, for what fees, in which state, and what its
//! engine last said. A bot states what it wants (an intent) and reads what happened; the desk
//! owns nonces, limits, reconnects and the book.
//!
//! * Every task that reaches the desk through `ApiRequest::Ext` is noted here (`/signals`,
//!   `tasks/*` and `intents` alike), so the BOTS chip on the page lists all of them.
//! * An intent adds its names (`client_id`, an intent id) and its idempotency: the same
//!   `client_id` with the same body is the same task, never a second one.
//! * PAUSE BOTS holds those tasks: their quotes are pulled and nothing new starts, while
//!   positions and exchange stops stay. It is a hold of its own, apart from the stale-data guard
//!   and the HIP-3 Guard: neither can release it.
//! * Events for a stream client are published once a second (a state change) and at every fill.
//!
//! Nothing here sits on the order path: fills are added up after the engines have seen them, and
//! the state is looked at once a second.

use super::*;
use std::sync::atomic::{AtomicBool, AtomicU64};

/// A refusal that names the intent: the same `client_id` came with a different body.
pub(crate) const CLIENT_ID_CONFLICT: &str = "client_id_conflict";
/// A refusal while PAUSE BOTS holds the API.
pub(crate) const BOTS_PAUSED: &str = "bots_paused";
/// The mark on a status of a bot's answer that the desk itself refused: nothing was sent. The bots' door reads it
/// for the journal and takes it off before the bot sees the answer (`hl_compat.rs`).
pub(crate) const NOT_SENT: &str = "kerfNotSent";
/// RESUME BOTS asked for with a token while the kill switch holds the bots: a person lets them go on, not a token.
pub(crate) const PERSON_ONLY: &str = "person_only";
/// The reason of a hold that CANCEL ALL or FLATTEN ALL set (or took over).
const KILL_SWITCH: &str = "kill_switch";
/// The reason of a PAUSE BOTS somebody asked for.
const REQUESTED_WORDS: &str =
    "PAUSE BOTS was asked for (the BOTS chip of the desk's page, or POST /pause)";
/// No task with that name or number.
pub(crate) const NO_SUCH_INTENT: &str = "no such intent";
/// A finished task stays listed (and its `client_id` stays taken) this long.
const KEEP_FINISHED_MS: u64 = 600_000;
/// Tasks kept at most: working ones always, finished ones until this many.
const KEEP_TASKS: usize = 256;
/// Engine events a task's view carries.
const LAST_WORDS: usize = 6;

/// (v1.2.2) Why PAUSE BOTS is on: said wherever the hold is said (`GET /intents`, `GET /state`,
/// the refusal of a new intent, the page's BOTS chip). `code`: `requested` (the page's button or
/// `POST /pause`), `startup_check` (the desk went LIVE onto an account that held something),
/// `kill_switch` (CANCEL ALL / FLATTEN ALL), `agent_gone` (Hyperliquid refused the agent).
#[derive(Debug, Clone, PartialEq)]
pub struct PauseNote {
    pub code: &'static str,
    pub text: String,
    pub since_ms: u64,
}

/// What the API layer and the core share besides the event stream: the switches the page's BOTS
/// chip needs and the numbering of intents. One per process; every core of it reads the same.
#[derive(Debug, Default)]
pub struct ExtFlags {
    /// the automation API is on (kerf.toml, Setup, or `--api`)
    pub api_on: AtomicBool,
    /// PAUSE BOTS
    pub paused: AtomicBool,
    /// an agent may propose orders: MCP is on and its Read-only switch is off (`McpRuntime` keeps
    /// this current), so the kill switches hold the proposal bus the way they hold the API
    pub agents_propose: AtomicBool,
    /// why it is on (kept here, beside the flag: the hold outlives a core, and so does its reason)
    why: std::sync::Mutex<Option<PauseNote>>,
    /// CANCEL ALL or FLATTEN ALL was pressed while this hold is on: it set the hold, or found it on. Such a hold is
    /// lifted by a person (RESUME BOTS on the desk's page), not with a token. Off again once the hold is lifted
    kill: AtomicBool,
    /// where a hold a person set is kept over a restart (None: it is not kept)
    file: std::sync::Mutex<Option<std::path::PathBuf>>,
    intents: AtomicU64,
    /// what each `client_id` has started. Here and not in a desk's own book: a switch (LIVE, the network, the account)
    /// opens a desk with an empty one, and a busy minute pushes ended tasks out of it ([`KEEP_TASKS`])
    clients: std::sync::Mutex<HashMap<String, Client>>,
}

#[derive(Debug)]
struct Client {
    fingerprint: u64,
    /// the desk it runs at, by its panic epoch: no two cores share one, and it is gone with its core
    desk: std::sync::Weak<AtomicU64>,
    started: Started,
    /// when it ended, or when its desk was found gone
    ended_ms: Option<u64>,
}

/// What an intent has started under its `client_id`.
#[derive(Debug, Clone)]
pub(crate) struct Started {
    pub(crate) intent_id: String,
    first_ms: u64,
    /// what it came to, once it has ended
    last: Option<Value>,
}

impl Started {
    /// The answer to the same intent asked again: its task as the desk has it `now`, or what it came to.
    pub(crate) fn answer(self, now: Result<Value, String>) -> Result<Value, String> {
        let mut view = match (now, self.last) {
            (Ok(view), _) | (Err(_), Some(view)) => view,
            (Err(why), None) if why != NO_SUCH_INTENT => return Err(why),
            _ => {
                return Err(format!(
                    "{}: this client_id started {} at the desk that was open before, and nothing is started twice",
                    crate::ext_api::DESK_CHANGED,
                    self.intent_id
                ))
            }
        };
        view["deduplicated"] = json!(true);
        view["first_seen_ms"] = json!(self.first_ms);
        Ok(view)
    }
}

/// The file of a PAUSE BOTS a person set, or CANCEL ALL / FLATTEN ALL: there while the hold is on.
pub const PAUSE_FILE: &str = "kerf-pause-bots.json";
const PAUSE_SCHEMA: u32 = 1;

#[derive(serde::Serialize, serde::Deserialize)]
struct KeptPause {
    code: String,
    text: String,
    since_ms: u64,
    /// the kill switch was pressed on this hold (absent in a file an earlier KERF wrote: the code says it there)
    #[serde(default)]
    kill: bool,
}

impl ExtFlags {
    pub fn is_paused(&self) -> bool {
        self.paused.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn is_api_on(&self) -> bool {
        self.api_on.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// An agent may propose orders (MCP on, Read-only off).
    pub fn agents_may_propose(&self) -> bool {
        self.agents_propose
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Why PAUSE BOTS is on (None: it is off, or it was switched on by a KERF before 1.2.2).
    pub fn pause_note(&self) -> Option<PauseNote> {
        if !self.is_paused() {
            return None;
        }
        self.why.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn set_pause_note(&self, note: Option<PauseNote>) {
        *self.why.lock().unwrap_or_else(|e| e.into_inner()) = note;
    }

    /// Keeps the hold in this folder from now on, and puts back the one an earlier run left there. A file that cannot be
    /// read is a hold too: the bots wait for a person, not the person for the bots.
    pub fn keep_in(&self, dir: &std::path::Path) {
        use crate::schema::{read_json, Loaded};
        let path = dir.join(PAUSE_FILE);
        let kept = match read_json::<KeptPause>(&path, PAUSE_SCHEMA, |_, data| Ok(data)) {
            Loaded::Missing => None,
            Loaded::Read(kept) => Some(kept),
            Loaded::SetAside(why) => {
                tracing::warn!("PAUSE BOTS of the last run: {why}");
                // what set it is not known any more: it is let go as the kill switch's is, by a person
                Some(KeptPause {
                    code: "requested".into(),
                    text: "PAUSE BOTS was on when KERF last ran".into(),
                    since_ms: now_ms(),
                    kill: true,
                })
            }
        };
        *self.file.lock().unwrap_or_else(|e| e.into_inner()) = Some(path);
        if let Some(kept) = kept {
            let note = PauseNote {
                code: if kept.code == KILL_SWITCH {
                    KILL_SWITCH
                } else {
                    "requested"
                },
                text: kept.text,
                since_ms: kept.since_ms,
            };
            self.paused.store(true, std::sync::atomic::Ordering::SeqCst);
            self.kill.store(
                kept.kill || note.code == KILL_SWITCH,
                std::sync::atomic::Ordering::SeqCst,
            );
            self.keep(Some(&note));
            self.set_pause_note(Some(note));
        }
    }

    /// CANCEL ALL or FLATTEN ALL was pressed with the hold on: one it has just set, or one that was on already (PAUSE
    /// BOTS, `POST /pause`, the start-up check). Whoever had set it, it is let go as the kill switch's is from here on.
    /// The reason the hold was given is not touched.
    pub(super) fn kill_pressed(&self) {
        if self.is_paused() {
            self.kill.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    /// The kill switch was pressed on the hold that is on: a person lifts it, not a token.
    pub fn held_by_kill(&self) -> bool {
        self.is_paused() && self.kill.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// The hold that is on now is a person's (PAUSE BOTS, CANCEL ALL, FLATTEN ALL): it is there after a restart too.
    pub(super) fn keep_asked(&self, now: u64) {
        let note = self.pause_note().unwrap_or(PauseNote {
            code: "requested",
            text: REQUESTED_WORDS.to_string(),
            since_ms: now,
        });
        self.keep(Some(&note));
    }

    /// Writes the hold down, or takes the file away with it.
    fn keep(&self, note: Option<&PauseNote>) {
        let file = self.file.lock().unwrap_or_else(|e| e.into_inner());
        let Some(path) = file.as_ref() else {
            return;
        };
        let done = match note {
            Some(note) => {
                let kept = KeptPause {
                    code: note.code.into(),
                    text: note.text.clone(),
                    since_ms: note.since_ms,
                    kill: self.kill.load(std::sync::atomic::Ordering::SeqCst),
                };
                crate::schema::write_json(path, PAUSE_SCHEMA, &kept)
            }
            None => match std::fs::remove_file(path) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
                _ => Ok(()),
            },
        };
        if let Err(e) = done {
            tracing::warn!("PAUSE BOTS could not be kept over a restart: {e}");
        }
    }

    /// The hold as `GET /intents`, `GET /state` and the page read it: null while the bots run.
    pub fn pause_view(&self) -> Value {
        if !self.is_paused() {
            return Value::Null;
        }
        match self.pause_note() {
            Some(note) => {
                json!({ "reason": note.code, "text": note.text, "since_ms": note.since_ms })
            }
            None => json!({ "reason": "requested", "text": REQUESTED_WORDS, "since_ms": null }),
        }
    }

    fn next_intent(&self) -> u64 {
        self.intents
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
    }

    fn clients(&self) -> std::sync::MutexGuard<'_, HashMap<String, Client>> {
        self.clients.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// What this `client_id` started, at whatever desk; refused when it was for another intent. Ten minutes after the
    /// end of its task an id is free again. A task goes on at a desk in the background; one whose desk is gone has no
    /// end to be seen: its minutes begin when that is noticed.
    pub(crate) fn started_by(&self, tag: &IntentTag, now: u64) -> Result<Option<Started>, String> {
        let mut clients = self.clients();
        clients.retain(|_, client| {
            if client.ended_ms.is_none() && client.desk.strong_count() == 0 {
                client.ended_ms = Some(now);
            }
            client
                .ended_ms
                .is_none_or(|at| now.saturating_sub(at) <= KEEP_FINISHED_MS)
        });
        let Some(client) = clients.get(&tag.client_id) else {
            return Ok(None);
        };
        if client.fingerprint != tag.fingerprint {
            return Err(format!(
                "{CLIENT_ID_CONFLICT}: client_id {} was used in the last 10 minutes for a different intent",
                tag.client_id
            ));
        }
        Ok(Some(client.started.clone()))
    }

    fn client_started(
        &self,
        tag: &IntentTag,
        intent_id: &str,
        first_ms: u64,
        desk: &Arc<AtomicU64>,
    ) {
        let client = Client {
            fingerprint: tag.fingerprint,
            desk: Arc::downgrade(desk),
            started: Started {
                intent_id: intent_id.to_string(),
                first_ms,
                last: None,
            },
            ended_ms: None,
        };
        self.clients().insert(tag.client_id.clone(), client);
    }

    fn client_ended(&self, tag: &IntentTag, view: &Value, now: u64) {
        if let Some(client) = self.clients().get_mut(&tag.client_id) {
            client.started.last = Some(view.clone());
            client.ended_ms = Some(now);
        }
    }
}

/// The names an intent carries: what it is, the bot's own id for it, and a hash of its body.
#[derive(Debug, Clone)]
pub struct IntentTag {
    pub intent: &'static str,
    pub client_id: String,
    pub fingerprint: u64,
    /// what a chase exit closes: its share is of the position held when it starts
    pub exit: Option<crate::ext_api::intents::ExitAsk>,
}

/// Which task an API call means.
#[derive(Debug, Clone)]
pub enum ExtRef {
    /// an intent id (`int-3`) or the bot's `client_id`
    Intent(String),
    /// an intent id and nothing else: a program may have another's `int-3` for its own `client_id`
    Number(String),
    /// the desk's number of a task (what the BOTS chip lists)
    Task(u32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ExtKind {
    SmartMaker,
    ChaseExit,
    Ladder,
    Twap,
    Split,
    Pair,
}

impl ExtKind {
    fn name(self) -> &'static str {
        match self {
            ExtKind::SmartMaker => "smart_maker",
            ExtKind::ChaseExit => "chase_exit",
            ExtKind::Ladder => "scaled_ladder",
            ExtKind::Twap => "twap",
            ExtKind::Split => "split",
            ExtKind::Pair => "pair",
        }
    }
}

/// What a task has filled so far, in the units of the exchange.
#[derive(Debug, Default, Clone)]
struct Totals {
    sz: f64,
    notional: f64,
    /// everything charged, builder fee included (the exchange's `fee`)
    fee: f64,
    builder_fee: f64,
    fills: u32,
    maker_fills: u32,
    /// exchange stop-loss / take-profit fills, a ladder's take-profits, and every fill of a
    /// Chase Exit (it only closes): the way out
    exit_sz: f64,
    exit_notional: f64,
    exit_fills: u32,
}

pub(super) struct ExtTask {
    id: u32,
    kind: ExtKind,
    coin: String,
    is_buy: bool,
    label: String,
    source: Option<String>,
    tag: Option<IntentTag>,
    intent_id: Option<String>,
    started_ms: u64,
    totals: Totals,
    /// the state last published
    state: &'static str,
    /// held by PAUSE BOTS
    held: bool,
    /// said instead of the engine's own reason (a ladder pulled by the pause)
    note: Option<String>,
    finished_ms: Option<u64>,
    /// the view when it ended: the engine may be gone by the time anyone asks
    last: Option<Value>,
}

#[derive(Default)]
pub(super) struct ExtBook {
    pub(super) tasks: Vec<ExtTask>,
    /// the `bots` message the page has (to push only what changed)
    pub(super) pushed: Option<String>,
}

impl ExtBook {
    /// Whether PAUSE BOTS holds the task with this engine id.
    pub(super) fn holds(&self, id: u32) -> bool {
        self.tasks.iter().any(|t| t.id == id && t.held)
    }

    pub(super) fn held_ids(&self) -> HashSet<u32> {
        self.tasks.iter().filter(|t| t.held).map(|t| t.id).collect()
    }

    fn find(&self, target: &ExtRef) -> Option<usize> {
        match target {
            ExtRef::Task(id) => self.tasks.iter().rposition(|t| t.id == *id),
            ExtRef::Number(number) => self
                .tasks
                .iter()
                .rposition(|t| t.intent_id.as_deref() == Some(number.as_str())),
            ExtRef::Intent(name) => self.tasks.iter().rposition(|t| {
                t.intent_id.as_deref() == Some(name.as_str())
                    || t.tag.as_ref().is_some_and(|g| g.client_id == *name)
            }),
        }
    }
}

/// What an engine says about itself right now, whatever the engine.
struct EngineNow {
    phase: String,
    terminal: bool,
    /// done | canceled | failed, once it is over
    outcome: Option<&'static str>,
    progress: f64,
    total_sz: Option<String>,
    filled_sz: Option<String>,
    size_usd: Option<f64>,
    reason: String,
    words: Vec<Value>,
    reduce_only: bool,
}

fn outcome_word(outcome: Option<hl_engines::maker_chase::ChaseOutcome>) -> Option<&'static str> {
    use hl_engines::maker_chase::ChaseOutcome;
    outcome.map(|o| match o {
        ChaseOutcome::Done => "done",
        ChaseOutcome::Canceled => "canceled",
        ChaseOutcome::Failed => "failed",
    })
}

fn words(events: &[hl_engines::EngineEvent]) -> Vec<Value> {
    events
        .iter()
        .rev()
        .take(LAST_WORDS)
        .rev()
        .map(|e| json!({ "t_ms": e.t_ms, "kind": e.kind, "text": e.text }))
        .collect()
}

/// Rounded for a bot: a price or an amount in USD with the digits that mean something.
fn round_to(value: f64, digits: i32) -> f64 {
    let scale = 10f64.powi(digits);
    (value * scale).round() / scale
}

impl Core {
    fn ext_is_spot(&self, coin: &str) -> bool {
        self.universe.get(coin).is_some_and(|m| m.is_spot())
    }

    /// A task that reached the desk through the automation API and started: noted by its engine
    /// id. Only what has an engine is kept (a guard watch or a cancel-all starts none).
    pub(super) fn ext_started(
        &mut self,
        exit: bool,
        label: &str,
        source: &Option<String>,
        started: &Value,
        now: u64,
    ) {
        let Some(id) = started["id"].as_u64().and_then(|id| u32::try_from(id).ok()) else {
            return;
        };
        let (kind, coin) = if let Some(c) = self.routers.get(&id) {
            (
                ExtKind::Split,
                c.coins().first().map(|c| c.to_string()).unwrap_or_default(),
            )
        } else if let Some(t) = self.twaps.get(&id) {
            (ExtKind::Twap, t.coin().to_string())
        } else if let Some(l) = self.ladders.get(&id) {
            (ExtKind::Ladder, l.coin().to_string())
        } else if let Some(p) = self.pairs.get(&id) {
            (ExtKind::Pair, p.coins()[0].to_string())
        } else if let Some(c) = self.chases.get(&id) {
            let kind = if exit || self.chase_exits.contains(&id) {
                ExtKind::ChaseExit
            } else {
                ExtKind::SmartMaker
            };
            (kind, c.coin().to_string())
        } else {
            return;
        };
        let is_buy = self.ext_engine_side(kind, id);
        self.ext_book.tasks.retain(|t| t.id != id);
        self.ext_book.tasks.push(ExtTask {
            id,
            kind,
            coin,
            is_buy,
            label: label.to_string(),
            source: source.clone(),
            tag: None,
            intent_id: None,
            started_ms: now,
            totals: Totals::default(),
            state: "accepted",
            held: false,
            note: None,
            finished_ms: None,
            last: None,
        });
        self.ext_trim(now);
        self.state_dirty = true;
    }

    fn ext_engine_side(&self, kind: ExtKind, id: u32) -> bool {
        match kind {
            ExtKind::SmartMaker | ExtKind::ChaseExit => {
                self.chases.get(&id).is_some_and(|c| c.snapshot().is_buy)
            }
            ExtKind::Twap => self.twaps.get(&id).is_some_and(|t| t.snapshot().is_buy),
            ExtKind::Split => self.routers.get(&id).is_some_and(|r| r.snapshot().is_buy),
            ExtKind::Ladder => self.ladders.get(&id).is_some_and(|l| l.snapshot().is_buy),
            // a pair buys its first leg when the spread is long
            ExtKind::Pair => self
                .pairs
                .get(&id)
                .is_some_and(|p| p.snapshot().config.long_spread),
            // (the snapshot of a pair is a heavy one: asked once, when the task starts)
        }
    }

    /// Finished tasks leave after a while, and the book stays bounded.
    fn ext_trim(&mut self, now: u64) {
        self.ext_book.tasks.retain(|t| {
            t.finished_ms
                .is_none_or(|at| now.saturating_sub(at) <= KEEP_FINISHED_MS)
        });
        while self.ext_book.tasks.len() > KEEP_TASKS {
            match self
                .ext_book
                .tasks
                .iter()
                .position(|t| t.finished_ms.is_some())
            {
                Some(oldest) => {
                    self.ext_book.tasks.remove(oldest);
                }
                None => break,
            }
        }
    }

    /// While PAUSE BOTS holds the API: why a request that opens something is refused. What
    /// closes, cancels or protects (flatten, cancel all, a close, a guard watch) goes through.
    pub(super) fn ext_pause_refusal(&self, request: &ApiRequest) -> Option<String> {
        if !self.ext_flags.is_paused()
            || crate::api::reduces_risk(request)
            || matches!(request, ApiRequest::GuardWatch { .. })
        {
            return None;
        }
        Some(format!(
            "{BOTS_PAUSED}: PAUSE BOTS holds the automation API, nothing new starts until RESUME BOTS.{}",
            self.ext_pause_why()
        ))
    }

    /// The reason of the hold, as the tail of a refusal (empty when none is known).
    fn ext_pause_why(&self) -> String {
        self.ext_flags
            .pause_note()
            .map(|note| format!(" Why it is on: {}", note.text))
            .unwrap_or_default()
    }

    /// PAUSE BOTS switched on by the desk itself, with its reason (a hold that is already on
    /// keeps the reason it has). The kill switch is a person's: its hold is kept over a restart.
    pub(super) fn ext_pause_because(
        &mut self,
        code: &'static str,
        text: String,
        now: u64,
    ) -> Value {
        if !self.ext_flags.is_paused() {
            self.ext_flags.set_pause_note(Some(PauseNote {
                code,
                text,
                since_ms: now,
            }));
        }
        self.ext_hold(true, now)
    }

    /// `ApiRequest::ExtIntent`: the path of `Ext` (cap, then the desk's own checks), with the
    /// intent's names kept. The same `client_id` again is the task it started, if the body is
    /// the same.
    pub(super) fn ext_intent(
        &mut self,
        tag: IntentTag,
        label: String,
        cap_usd: f64,
        mut inner: Box<ApiRequest>,
        source: Option<String>,
    ) -> Result<Value, String> {
        if let Some(started) = self.ext_flags.started_by(&tag, now_ms())? {
            let now = self.ext_one(&ExtRef::Number(started.intent_id.clone()));
            return started.answer(now);
        }
        // an intent is a new order of the bot, an exit included
        if self.ext_flags.is_paused() {
            return Err(format!(
                "{BOTS_PAUSED}: PAUSE BOTS holds the automation API, no new intent starts until RESUME BOTS.{}",
                self.ext_pause_why()
            ));
        }
        if let (Some(exit), ApiRequest::ChaseExit(params)) = (&tag.exit, inner.as_mut()) {
            let position = self.ext_position(&params.coin)?;
            params.fraction = exit.share(&position, &params.coin, params.fraction)?;
        }
        if let Some(refusal) = self.request_refusal(&inner) {
            return Err(refusal);
        }
        let exit = matches!(inner.as_ref(), ApiRequest::ChaseExit(_));
        let started = self.on_api(ApiRequest::Ext {
            label,
            cap_usd,
            inner,
            source,
        })?;
        let id = started["id"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .ok_or("the desk started nothing")?;
        let Some(at) = self.ext_book.tasks.iter().rposition(|t| t.id == id) else {
            return Err("the desk started the task but lost track of it".into());
        };
        let intent_id = format!("int-{}", self.ext_flags.next_intent());
        let task = &mut self.ext_book.tasks[at];
        if exit {
            task.kind = ExtKind::ChaseExit;
        }
        self.ext_flags
            .client_started(&tag, &intent_id, task.started_ms, &self.panic.epoch);
        task.intent_id = Some(intent_id);
        task.tag = Some(tag);
        let view = self.ext_view(at, true);
        let mut event =
            json!({ "task": view["task_id"], "size": view["size"], "size_usd": view["size_usd"] });
        event["label"] = json!(self.ext_book.tasks[at].label);
        self.ext_intent_event(at, "accepted", event);
        Ok(view)
    }

    /// An event of one intent on the stream: `intent` topic, `data.event` says which.
    fn ext_intent_event(&self, at: usize, event: &str, mut data: Value) {
        let task = &self.ext_book.tasks[at];
        let Some(tag) = &task.tag else {
            return;
        };
        data["event"] = json!(event);
        data["intent_id"] = json!(task.intent_id);
        data["client_id"] = json!(tag.client_id);
        data["intent"] = json!(tag.intent);
        data["task_id"] = json!(task.id);
        data["coin"] = json!(self.shown(task.coin.clone()));
        data["side"] = json!(if task.is_buy { "buy" } else { "sell" });
        self.ext_event("intent", data);
    }

    /// What the engine of a task says now (`None`: the engine is gone).
    fn ext_engine(&self, task: &ExtTask) -> Option<EngineNow> {
        let spot = self.ext_is_spot(&task.coin);
        match task.kind {
            ExtKind::SmartMaker | ExtKind::ChaseExit => {
                let chase = self.chases.get(&task.id)?;
                let mut s = chase.snapshot();
                if spot {
                    self.show_events(&mut s.events, &mut s.reason);
                }
                Some(EngineNow {
                    phase: s.phase.to_string(),
                    terminal: chase.is_terminal(),
                    outcome: outcome_word(s.outcome),
                    progress: s.progress,
                    total_sz: Some(s.total_sz),
                    filled_sz: Some(s.filled_sz),
                    size_usd: None,
                    reason: s.reason,
                    words: words(&s.events),
                    reduce_only: s.reduce_only,
                })
            }
            ExtKind::Twap => {
                let twap = self.twaps.get(&task.id)?;
                let mut s = twap.snapshot();
                if spot {
                    self.show_events(&mut s.events, &mut s.reason);
                }
                Some(EngineNow {
                    phase: s.phase.to_string(),
                    terminal: twap.is_terminal(),
                    outcome: outcome_word(s.outcome),
                    progress: s.progress,
                    total_sz: Some(s.total_sz),
                    filled_sz: Some(s.filled_sz),
                    size_usd: None,
                    reason: s.reason,
                    words: words(&s.events),
                    reduce_only: false,
                })
            }
            ExtKind::Split => {
                let router = self.routers.get(&task.id)?;
                let mut s = router.snapshot();
                if spot {
                    self.show_events(&mut s.events, &mut s.reason);
                }
                Some(EngineNow {
                    phase: s.phase.to_string(),
                    terminal: router.is_terminal(),
                    outcome: outcome_word(s.outcome),
                    progress: s.progress,
                    total_sz: Some(s.total_sz),
                    filled_sz: Some(s.filled_sz),
                    size_usd: None,
                    reason: s.reason,
                    words: words(&s.events),
                    reduce_only: false,
                })
            }
            ExtKind::Ladder => {
                let ladder = self.ladders.get(&task.id)?;
                let s = ladder.snapshot();
                let outcome = match s.phase {
                    "done" => Some("done"),
                    "pulled" => Some("canceled"),
                    "failed" => Some("failed"),
                    _ => None,
                };
                Some(EngineNow {
                    phase: s.phase.to_string(),
                    terminal: ladder.is_terminal(),
                    outcome,
                    progress: if s.total_usd > 0.0 {
                        (s.filled_usd / s.total_usd).clamp(0.0, 1.0)
                    } else {
                        0.0
                    },
                    total_sz: None,
                    filled_sz: Some(s.filled_sz),
                    size_usd: Some(round_to(s.total_usd, 2)),
                    reason: s.reason,
                    words: words(&s.events),
                    reduce_only: false,
                })
            }
            ExtKind::Pair => {
                let pair = self.pairs.get(&task.id)?;
                Some(EngineNow {
                    phase: format!("{:?}", pair.state()).to_lowercase(),
                    terminal: pair.is_terminal(),
                    outcome: pair.is_terminal().then_some("done"),
                    progress: 0.0,
                    total_sz: None,
                    filled_sz: None,
                    size_usd: None,
                    reason: String::new(),
                    words: Vec::new(),
                    reduce_only: false,
                })
            }
        }
    }

    /// The state a bot reads: working | paused | done | canceled | failed.
    fn ext_state_of(task: &ExtTask, engine: Option<&EngineNow>) -> &'static str {
        match engine {
            Some(e) if e.terminal => e.outcome.unwrap_or("done"),
            Some(e) if task.held || e.phase == "paused" => "paused",
            Some(_) => "working",
            None => "done",
        }
    }

    /// One task as a bot reads it. `detail`: with the engine's last words.
    fn ext_view(&self, at: usize, detail: bool) -> Value {
        let task = &self.ext_book.tasks[at];
        if task.finished_ms.is_some() {
            if let Some(last) = &task.last {
                let mut last = last.clone();
                if !detail {
                    if let Some(object) = last.as_object_mut() {
                        object.remove("last_words");
                    }
                }
                return last;
            }
        }
        let engine = self.ext_engine(task);
        let state = Self::ext_state_of(task, engine.as_ref());
        let t = &task.totals;
        let avg_px = (t.sz > 0.0).then(|| t.notional / t.sz);
        let exit_px = (t.exit_sz > 0.0).then(|| t.exit_notional / t.exit_sz);
        // a task PAUSE BOTS holds says why the hold is on, not only that it stands still
        let held_why = (task.held && state == "paused")
            .then(|| self.ext_flags.pause_note())
            .flatten()
            .map(|note| format!("held by PAUSE BOTS: {}", note.text));
        let reason = task
            .note
            .clone()
            .or(held_why)
            .or_else(|| engine.as_ref().map(|e| e.reason.clone()))
            .unwrap_or_default();
        let mut view = json!({
            "task_id": task.id,
            "intent_id": task.intent_id,
            "client_id": task.tag.as_ref().map(|g| g.client_id.clone()),
            "intent": task.tag.as_ref().map(|g| g.intent).unwrap_or(task.kind.name()),
            "kind": task.kind.name(),
            "coin": self.shown(task.coin.clone()),
            "side": if task.is_buy { "buy" } else { "sell" },
            "state": state,
            "phase": engine.as_ref().map(|e| e.phase.clone()),
            "progress": engine.as_ref().map(|e| round_to(e.progress, 4)).unwrap_or(0.0),
            "size": engine.as_ref().and_then(|e| e.total_sz.clone()),
            "size_usd": engine.as_ref().and_then(|e| e.size_usd),
            "filled_sz": engine.as_ref().and_then(|e| e.filled_sz.clone()),
            "filled_usd": round_to(t.notional, 2),
            "avg_px": avg_px,
            "fees": {
                "total_usd": round_to(t.fee, 6),
                "exchange_usd": round_to(t.fee - t.builder_fee, 6),
                "builder_usd": round_to(t.builder_fee, 6),
                "fills": t.fills,
                "maker_fills": t.maker_fills,
            },
            "exits": {
                "fills": t.exit_fills,
                "sz": round_to(t.exit_sz, 8),
                "avg_px": exit_px,
            },
            "reduce_only": engine.as_ref().is_some_and(|e| e.reduce_only) || task.kind == ExtKind::ChaseExit,
            "reason": reason,
            "label": task.label,
            "source": task.source,
            "started_ms": task.started_ms,
            "finished_ms": task.finished_ms,
        });
        if detail {
            view["last_words"] =
                json!(engine.as_ref().map(|e| e.words.clone()).unwrap_or_default());
        }
        view
    }

    /// A fill of the account: added to the task that owns the order, and published as an
    /// `intent` event when the task is an intent.
    pub(super) fn ext_fill(&mut self, fill: &Fill) {
        if self.ext_book.tasks.is_empty() {
            return;
        }
        let Some((engine_id, leg, _)) = fill.cloid.as_ref().and_then(parse_cloid) else {
            return;
        };
        // another session's order can carry the same number
        if fill.cloid.as_ref().and_then(cloid_session) != Some(hl_engines::current_cloid_session())
        {
            return;
        }
        let key = match self.task_of_engine(engine_id) {
            Some(Owner::Twap(id)) | Some(Owner::Router(id)) => id,
            _ => engine_id,
        };
        let Some(at) = self.ext_book.tasks.iter().rposition(|t| t.id == key) else {
            return;
        };
        let (px, sz) = (to_f64(fill.px), to_f64(fill.sz));
        let stop_leg = leg == bracket::LEG_SL || leg == bracket::LEG_TP;
        let task = &mut self.ext_book.tasks[at];
        // A Chase Exit is reduce-only: every fill of it closes. It is what the task was asked to
        // do, so it counts as filled, and it is an exit, so `exits` says it too. Until 1.2.2
        // `exits` of a `chase_exit` intent stayed at zero whatever filled.
        let closing = task.kind == ExtKind::ChaseExit;
        let exit = stop_leg || (task.kind == ExtKind::Ladder && leg == hl_engines::ladder::LEG_TP);
        let totals = &mut task.totals;
        if exit || closing {
            totals.exit_sz += sz;
            totals.exit_notional += px * sz;
            totals.exit_fills += 1;
        }
        if !exit {
            totals.sz += sz;
            totals.notional += px * sz;
            totals.fills += 1;
            if !fill.crossed {
                totals.maker_fills += 1;
            }
        }
        let exit = exit || closing;
        totals.fee += fill.fee.unwrap_or(0.0);
        totals.builder_fee += fill.builder_fee.unwrap_or(0.0);
        let (filled, notional) = (totals.sz, totals.notional);
        self.ext_intent_event(
            at,
            "fill",
            json!({
                "px": px,
                "sz": sz,
                "notional": round_to(px * sz, 2),
                "liquidity": if fill.crossed { "taker" } else { "maker" },
                "exit": exit,
                "fee": fill.fee,
                "builder_fee": fill.builder_fee,
                "filled_sz": filled,
                "avg_px": (filled > 0.0).then(|| notional / filled),
                "trade_id": fill.tid,
            }),
        );
    }

    /// Once a second: a state that changed is published, and a task that ended keeps its last
    /// view. Runs before the finished engines are let go.
    pub(super) fn ext_tick(&mut self, now: u64) {
        if self.ext_book.tasks.is_empty() {
            return;
        }
        for at in 0..self.ext_book.tasks.len() {
            if self.ext_book.tasks[at].finished_ms.is_some() {
                continue;
            }
            let engine = self.ext_engine(&self.ext_book.tasks[at]);
            let state = Self::ext_state_of(&self.ext_book.tasks[at], engine.as_ref());
            if state == self.ext_book.tasks[at].state {
                continue;
            }
            self.ext_book.tasks[at].state = state;
            let over = matches!(state, "done" | "canceled" | "failed");
            if over {
                self.ext_book.tasks[at].finished_ms = Some(now);
                // the view of the moment it ended, kept for whoever asks later
                let mut view = self.ext_view(at, true);
                view["state"] = json!(state);
                view["finished_ms"] = json!(now);
                self.ext_book.tasks[at].last = Some(view.clone());
                if let Some(tag) = &self.ext_book.tasks[at].tag {
                    self.ext_flags.client_ended(tag, &view, now);
                }
                self.ext_intent_event(
                    at,
                    "done",
                    json!({
                        "state": state,
                        "reason": view["reason"],
                        "filled_sz": view["filled_sz"],
                        "filled_usd": view["filled_usd"],
                        "avg_px": view["avg_px"],
                        "fees": view["fees"],
                    }),
                );
            } else {
                self.ext_intent_event(at, state, json!({ "phase": engine.map(|e| e.phase) }));
            }
            self.state_dirty = true;
        }
        self.ext_trim(now);
    }

    /// PAUSE BOTS / RESUME BOTS. A hold of its own: the tasks of the API stop quoting and pull
    /// their resting orders; positions and exchange stops stay. A ladder cannot be put back once
    /// its entries are pulled, so the pause ends it (its take-profits keep working).
    pub(super) fn ext_pause(&mut self, paused: bool, now: u64) -> Value {
        let view = self.ext_hold(paused, now);
        // a person asked: the hold is there after a restart too, whatever had set it first
        if paused {
            self.ext_flags.keep_asked(now);
        }
        view
    }

    /// RESUME BOTS asked for with a token (`POST /api/ext/v1/resume`). A hold somebody asked for, or one the desk set
    /// at its start, is lifted as before. A hold on which CANCEL ALL or FLATTEN ALL was pressed is not, whoever set it
    /// and whoever pressed: the kill switch is pressed to stop what trades by itself, and the program that was stopped
    /// does not start itself again. A person lets it go on, with RESUME BOTS on the desk's page.
    pub(super) fn ext_resume_by_token(&mut self, now: u64) -> Result<Value, String> {
        if self.ext_flags.held_by_kill() {
            let why = self
                .ext_flags
                .pause_note()
                .map(|note| note.text)
                .unwrap_or_default();
            return Err(format!(
                "{PERSON_ONLY}: CANCEL ALL or FLATTEN ALL was pressed while the bots are held, and after it a token does not let them go on. Why the hold is on: {why}"
            ));
        }
        Ok(self.ext_pause(false, now))
    }

    fn ext_hold(&mut self, paused: bool, now: u64) -> Value {
        let was = self.ext_flags.is_paused();
        self.ext_flags
            .paused
            .store(paused, std::sync::atomic::Ordering::SeqCst);
        if !paused {
            self.ext_flags.set_pause_note(None);
            self.ext_flags
                .kill
                .store(false, std::sync::atomic::Ordering::SeqCst);
        } else if !was && self.ext_flags.pause_note().is_none() {
            // not switched on by the desk itself (`ext_pause_because`): somebody asked for it
            self.ext_flags.set_pause_note(Some(PauseNote {
                code: "requested",
                text: REQUESTED_WORDS.to_string(),
                since_ms: now,
            }));
        }
        if !paused {
            self.ext_flags.keep(None);
        }
        if paused {
            self.bot_pause_pull(now);
        }
        let pause = self.ext_flags.pause_view();
        let why = pause["text"].as_str().unwrap_or_default().to_string();
        let (mut held, mut pulled) = (0usize, 0usize);
        for at in 0..self.ext_book.tasks.len() {
            let (id, kind, ended) = {
                let task = &self.ext_book.tasks[at];
                (task.id, task.kind, task.finished_ms.is_some())
            };
            if ended {
                continue;
            }
            if self.ext_book.tasks[at].held == paused {
                held += usize::from(paused);
                continue;
            }
            self.ext_book.tasks[at].held = paused;
            match kind {
                ExtKind::SmartMaker | ExtKind::ChaseExit => {
                    let coin = self.ext_book.tasks[at].coin.clone();
                    let hold = paused || self.market_held(&coin);
                    let commands = self
                        .chases
                        .get_mut(&id)
                        .map(|c| c.set_paused(hold, now))
                        .unwrap_or_default();
                    self.run_cmds(Owner::Chase(id), commands);
                }
                ExtKind::Twap | ExtKind::Split => {
                    let owner = if kind == ExtKind::Twap {
                        Owner::Twap(id)
                    } else {
                        Owner::Router(id)
                    };
                    let coins: Vec<String> = self
                        .task_ref(owner)
                        .map(|t| t.venues().into_iter().map(|(_, c)| c.to_string()).collect())
                        .unwrap_or_default();
                    for coin in coins {
                        let hold = paused || self.market_held(&coin);
                        let commands = self
                            .task_mut(owner)
                            .map(|t| t.set_paused(&coin, hold, now))
                            .unwrap_or_default();
                        self.run_cmds(owner, commands);
                    }
                }
                ExtKind::Pair => {
                    let hold = self
                        .pairs
                        .get(&id)
                        .is_some_and(|p| paused || self.pair_held(id, p));
                    let commands = self
                        .pairs
                        .get_mut(&id)
                        .map(|p| p.set_paused(hold, now))
                        .unwrap_or_default();
                    self.run_cmds(Owner::Pair(id), commands);
                }
                ExtKind::Ladder => {
                    if paused {
                        let commands = self
                            .ladders
                            .get_mut(&id)
                            .map(|l| l.pull(now))
                            .unwrap_or_default();
                        self.run_cmds(Owner::Ladder(id), commands);
                        self.ext_book.tasks[at].note = Some(
                            "pulled by PAUSE BOTS: place the ladder again after RESUME".into(),
                        );
                        pulled += 1;
                    }
                }
            }
            held += usize::from(paused);
        }
        if was != paused {
            self.log_exec(
                "ext",
                "ext",
                "",
                if paused {
                    format!("PAUSE BOTS: the automation API's tasks stop quoting, no new intent starts. Why: {why}")
                } else {
                    "RESUME BOTS: the automation API's tasks quote again".into()
                },
                format!("{held} task(s) held, {pulled} ladder(s) pulled"),
                true,
                Timing::default(),
            );
            self.ext_event(
                "bots",
                json!({ "paused": paused, "held": held, "pulled_ladders": pulled, "pause": pause }),
            );
            self.alert(
                AlertLevel::Info,
                "",
                if paused {
                    format!("PAUSE BOTS: {held} automation task(s) held, new intents refused. Why: {why}")
                } else {
                    "RESUME BOTS: the automation API takes intents again".to_string()
                },
            );
        }
        self.state_dirty = true;
        json!({ "paused": paused, "held": held, "pulled_ladders": pulled, "pause": pause })
    }

    /// Cancel one task of the API: its resting orders go, positions and exchange stops stay.
    pub(super) fn ext_cancel(&mut self, target: &ExtRef) -> Result<Value, String> {
        let at = self.ext_book.find(target).ok_or(NO_SUCH_INTENT)?;
        let (id, kind, ended) = {
            let task = &self.ext_book.tasks[at];
            (task.id, task.kind, task.finished_ms.is_some())
        };
        if !ended {
            let started = match kind {
                ExtKind::SmartMaker | ExtKind::ChaseExit | ExtKind::Split => {
                    self.on_api(ApiRequest::ChaseCancel { id })
                }
                ExtKind::Twap => self.on_api(ApiRequest::TwapCancel { id }),
                ExtKind::Ladder => self.on_api(ApiRequest::LadderCancel { id }),
                ExtKind::Pair => Err(
                    "a pair is closed from the desk (CLOSE on its card): the API cancels Smart Maker, TWAP and ladder tasks"
                        .into(),
                ),
            };
            started?;
            self.log_exec(
                "ext",
                "ext",
                &self.ext_book.tasks[at].coin.clone(),
                format!("cancel {} (extension API)", self.ext_book.tasks[at].label),
                "cancel requested".into(),
                true,
                Timing::default(),
            );
            self.state_dirty = true;
        }
        let mut view = self.ext_view(at, true);
        view["cancel_requested"] = json!(!ended);
        Ok(view)
    }

    /// The signed position on a market and its mid (an exit sized in USD or in size). The size is the one a close works
    /// with: LIVE, a fill is in it seconds before the account's read is. One not read yet is not told as none.
    pub(super) fn ext_position(&self, coin: &str) -> Result<Value, String> {
        if self.position_unread(coin) {
            return Err(self.no_position(coin));
        }
        Ok(json!({
            "coin": coin,
            "size": to_f64(self.held_now(coin)),
            "mid": self.mid_of(coin),
        }))
    }

    /// One task by name or number (`GET /intents/{id}`).
    pub(super) fn ext_one(&self, target: &ExtRef) -> Result<Value, String> {
        let at = self.ext_book.find(target).ok_or(NO_SUCH_INTENT)?;
        Ok(self.ext_view(at, true))
    }

    /// Every task of the API, newest first; `intents_only`: only those that came as intents.
    pub(super) fn ext_list(&self, intents_only: bool) -> Value {
        let rows: Vec<Value> = (0..self.ext_book.tasks.len())
            .rev()
            .filter(|at| !intents_only || self.ext_book.tasks[*at].tag.is_some())
            .map(|at| self.ext_view(at, false))
            .collect();
        json!({
            "paused": self.ext_flags.is_paused(),
            "pause": self.ext_flags.pause_view(),
            "startup": self.startup,
            "intents": rows,
        })
    }

    /// What the page's BOTS chip reads, as a `bots` push: sent when it changed (and to a page
    /// that just attached), never while the page has nothing to show for it.
    pub(super) fn ext_bots_push(&mut self, force: bool) {
        if !self.page_attached() {
            return;
        }
        let view = self.ext_bots_view();
        let nothing = view["tasks"].as_array().is_some_and(|t| t.is_empty())
            && view["paused"] == false
            && view["api_on"] == false;
        let text = view.to_string();
        let unchanged = self.ext_book.pushed.as_deref() == Some(text.as_str());
        if !force && ((nothing && self.ext_book.pushed.is_none()) || unchanged) {
            return;
        }
        let mut message = view;
        message["t"] = json!("bots");
        self.push(message);
        self.ext_book.pushed = Some(text);
    }

    /// What the page's BOTS chip and `GET /state` show: the hold, and a row per task.
    pub(super) fn ext_bots_view(&self) -> Value {
        let rows: Vec<Value> = (0..self.ext_book.tasks.len())
            .rev()
            .map(|at| self.ext_view(at, false))
            .collect();
        let working = rows
            .iter()
            .filter(|r| matches!(r["state"].as_str(), Some("working" | "paused")))
            .count();
        json!({
            "api_on": self.ext_flags.is_api_on(),
            "paused": self.ext_flags.is_paused(),
            "pause": self.ext_flags.pause_view(),
            "headless": crate::window::is_headless(),
            "working": working,
            "tasks": rows,
        })
    }
}
