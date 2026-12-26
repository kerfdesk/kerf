// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The L2 Replay Lab's routes: the recording of a market's L2 book and tape (start, stop, the list
//! of recordings, delete, open the folder) and the replay of a recording on a worker thread, with
//! progress, that can be cancelled.
//!
//! * `GET  /api/l2/status`              the recording that is running, if one is
//! * `GET  /api/l2/recordings`          the folder: its recordings, its caps, the status
//! * `POST /api/l2/record/start`        `{ coin?, minutes? }`
//! * `POST /api/l2/record/stop`
//! * `POST /api/l2/recordings/delete`   `{ name }`
//! * `POST /api/l2/open-folder`
//! * `POST /api/l2/replay/start`        `{ name, params?, compare_latency? }` -> `{ id }`
//! * `GET  /api/l2/replay?id=`          the state, the progress and, when done, the results
//! * `POST /api/l2/replay/cancel`       `{ id }`
//!
//! A replay reads a file in the recordings folder and talks to nobody.

use super::*;
use crate::l2rec::{self, L2Op};
use crate::l2run::{self, Replay};
use hl_engines::l2lab::Params;
use std::sync::atomic::AtomicU64;
use std::sync::Mutex;

/// Replays that run at once, at most.
const MAX_RUNNING: usize = 2;
/// Replays kept (the newest); older finished ones go.
const KEPT: usize = 8;
/// The latencies of "compare latency", in ms.
const COMPARE_MS: [u64; 3] = [0, 50, 200];

fn recordings_dir(state: &Shared) -> Result<std::path::PathBuf, String> {
    state
        .cfg
        .read()
        .map(|cfg| cfg.dir().join(l2rec::SUBDIR))
        .map_err(|_| "config lock poisoned".to_string())
}

async fn core_op(state: &Shared, op: L2Op) -> Result<Value, String> {
    state.core.read().await.request(ApiRequest::L2(op)).await
}

pub(super) async fn status(State(state): State<Shared>) -> Response {
    reply(core_op(&state, L2Op::Status).await)
}

/// The folder as the page shows it.
async fn folder(state: &Shared) -> Result<Value, String> {
    let dir = recordings_dir(state)?;
    let status = core_op(state, L2Op::Status).await.unwrap_or(Value::Null);
    let busy = (status["on"] == true || status["finishing"] == true)
        .then(|| status["file"].as_str().map(str::to_string))
        .flatten();
    let shown = dir.clone();
    let (recordings, samples, held) = tokio::task::spawn_blocking(move || {
        (
            l2rec::list(&shown),
            l2rec::samples(l2rec::samples_dir().as_deref(), &shown),
            l2rec::folder_bytes(&shown),
        )
    })
    .await
    .map_err(|_| "the recordings could not be read".to_string())?;
    // the person's own first; a sample that comes with KERF says so (it is not in the folder)
    let recordings: Vec<Value> = recordings
        .iter()
        .map(|info| (info, false))
        .chain(samples.iter().map(|info| (info, true)))
        .map(|(info, sample)| {
            let mut v = serde_json::to_value(info).unwrap_or(Value::Null);
            v["active"] = json!(!sample && busy.as_deref() == Some(info.name.as_str()));
            v["sample"] = json!(sample);
            v
        })
        .collect();
    Ok(json!({
        "dir": dir.display().to_string(),
        "recordings": recordings,
        "folder_bytes": held,
        "folder_cap_bytes": l2rec::MAX_FOLDER_BYTES,
        "max_recording_bytes": l2rec::MAX_RECORDING_BYTES,
        "default_minutes": l2rec::DEFAULT_MINUTES,
        "max_minutes": l2rec::MAX_MINUTES,
        "reference_feeds": hl_core::endpoints::reference_feeds_allowed(),
        "status": status,
    }))
}

pub(super) async fn recordings(State(state): State<Shared>) -> Response {
    reply(folder(&state).await)
}

#[derive(Deserialize, Default)]
pub(super) struct RecordStart {
    #[serde(default)]
    coin: Option<String>,
    #[serde(default)]
    minutes: Option<u64>,
}

pub(super) async fn start(State(state): State<Shared>, Json(body): Json<RecordStart>) -> Response {
    if state.stopping.load(Ordering::SeqCst) {
        return reply(Err(STOPPING.into()));
    }
    let minutes = body.minutes.unwrap_or(l2rec::DEFAULT_MINUTES);
    reply(
        core_op(
            &state,
            L2Op::Start {
                coin: body.coin.filter(|c| !c.trim().is_empty()),
                minutes,
            },
        )
        .await,
    )
}

pub(super) async fn stop(State(state): State<Shared>) -> Response {
    reply(core_op(&state, L2Op::Stop).await)
}

#[derive(Deserialize)]
pub(super) struct RecordingName {
    name: String,
}

pub(super) async fn delete(
    State(state): State<Shared>,
    Json(body): Json<RecordingName>,
) -> Response {
    let dir = match recordings_dir(&state) {
        Ok(dir) => dir,
        Err(error) => return reply(Err(error)),
    };
    let status = core_op(&state, L2Op::Status).await.unwrap_or(Value::Null);
    if (status["on"] == true || status["finishing"] == true)
        && status["file"].as_str() == Some(body.name.as_str())
    {
        return reply(Err(
            "this recording is still being written: stop it first".into()
        ));
    }
    let name = body.name;
    let done = tokio::task::spawn_blocking(move || l2rec::delete(&dir, &name))
        .await
        .unwrap_or_else(|_| Err("the recording could not be deleted".into()));
    match done {
        Ok(()) => reply(folder(&state).await),
        Err(error) => reply(Err(error)),
    }
}

pub(super) async fn open_folder(State(state): State<Shared>) -> Response {
    let dir = match recordings_dir(&state) {
        Ok(dir) => dir,
        Err(error) => return reply(Err(error)),
    };
    if let Err(error) = std::fs::create_dir_all(&dir) {
        return reply(Err(format!(
            "cannot make the folder {}: {error}",
            dir.display()
        )));
    }
    let shown = std::fs::canonicalize(&dir).unwrap_or(dir);
    reply((state.folder_opener)(&shown).map(|()| json!({ "path": shown.display().to_string() })))
}

// ---- the replays ----

#[derive(Clone, Copy, PartialEq, Eq)]
enum JobState {
    Running,
    Done,
    Cancelled,
    Failed,
}

impl JobState {
    fn word(self) -> &'static str {
        match self {
            JobState::Running => "running",
            JobState::Done => "done",
            JobState::Cancelled => "cancelled",
            JobState::Failed => "failed",
        }
    }
}

/// What a running replay and the page share without a lock.
struct Live {
    /// the progress as `f64` bits
    progress: AtomicU64,
    cancel: AtomicBool,
}

struct Job {
    id: u64,
    name: String,
    latencies: Vec<u64>,
    state: JobState,
    live: Arc<Live>,
    results: Vec<Replay>,
    error: Option<String>,
    started_ms: u64,
    finished_ms: Option<u64>,
}

struct Jobs {
    next: u64,
    list: Vec<Job>,
}

static JOBS: Mutex<Jobs> = Mutex::new(Jobs {
    next: 1,
    list: Vec::new(),
});

fn jobs() -> std::sync::MutexGuard<'static, Jobs> {
    JOBS.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[derive(Deserialize)]
struct ReplayBody {
    name: String,
    #[serde(default)]
    params: Params,
    /// the same tape at 0, 50 and 200 ms, side by side
    #[serde(default)]
    compare_latency: bool,
}

pub(super) async fn replay_start(State(state): State<Shared>, Json(body): Json<Value>) -> Response {
    let body: ReplayBody = match serde_json::from_value(body) {
        Ok(body) => body,
        Err(error) => return reply(Err(format!("not a replay request: {error}"))),
    };
    let dir = match recordings_dir(&state) {
        Ok(dir) => dir,
        Err(error) => return reply(Err(error)),
    };
    reply(spawn_replay(
        &dir,
        body.name,
        body.params,
        body.compare_latency,
    ))
}

fn spawn_replay(
    dir: &std::path::Path,
    name: String,
    params: Params,
    compare: bool,
) -> Result<Value, String> {
    let params = params.checked()?;
    let path = l2rec::find(dir, l2rec::samples_dir().as_deref(), &name)?;
    let latencies: Vec<u64> = if compare {
        COMPARE_MS.to_vec()
    } else {
        vec![params.latency_ms]
    };
    let live = Arc::new(Live {
        progress: AtomicU64::new(0f64.to_bits()),
        cancel: AtomicBool::new(false),
    });
    let id = {
        let mut jobs = jobs();
        if jobs
            .list
            .iter()
            .filter(|j| j.state == JobState::Running)
            .count()
            >= MAX_RUNNING
        {
            return Err(format!(
                "{MAX_RUNNING} replays are running: wait for one to finish, or cancel it"
            ));
        }
        let id = jobs.next;
        jobs.next += 1;
        jobs.list.push(Job {
            id,
            name: name.clone(),
            latencies: latencies.clone(),
            state: JobState::Running,
            live: live.clone(),
            results: Vec::new(),
            error: None,
            started_ms: now_ms(),
            finished_ms: None,
        });
        // the newest are kept: finished ones past the limit go, oldest first
        while jobs.list.len() > KEPT {
            match jobs.list.iter().position(|j| j.state != JobState::Running) {
                Some(i) => {
                    jobs.list.remove(i);
                }
                None => break,
            }
        }
        id
    };
    std::thread::Builder::new()
        .name("kerf-l2-replay".into())
        .spawn(move || {
            let mut control = |fraction: f64| {
                live.progress.store(fraction.to_bits(), Ordering::Relaxed);
                !live.cancel.load(Ordering::Relaxed)
            };
            let outcome = l2run::run_latencies(&path, &params, &latencies, &mut control);
            let cancelled = live.cancel.load(Ordering::Relaxed);
            let mut jobs = jobs();
            if let Some(job) = jobs.list.iter_mut().find(|j| j.id == id) {
                job.finished_ms = Some(now_ms());
                match outcome {
                    Ok(results) => {
                        job.results = results;
                        job.state = JobState::Done;
                        job.live.progress.store(1f64.to_bits(), Ordering::Relaxed);
                    }
                    Err(_) if cancelled => job.state = JobState::Cancelled,
                    Err(error) => {
                        job.error = Some(error);
                        job.state = JobState::Failed;
                    }
                }
            }
        })
        .map_err(|e| format!("cannot start the replay: {e}"))?;
    Ok(json!({ "id": id }))
}

#[derive(Deserialize)]
pub(super) struct IdQuery {
    id: u64,
}

fn job_view(job: &Job) -> Value {
    json!({
        "id": job.id,
        "name": job.name,
        "state": job.state.word(),
        "progress": f64::from_bits(job.live.progress.load(Ordering::Relaxed)),
        "latencies": job.latencies,
        "results": job.results,
        "error": job.error,
        "started_ms": job.started_ms,
        "finished_ms": job.finished_ms,
    })
}

pub(super) async fn replay_get(
    axum::extract::Query(query): axum::extract::Query<IdQuery>,
) -> Response {
    let jobs = jobs();
    reply(
        jobs.list
            .iter()
            .find(|j| j.id == query.id)
            .map(job_view)
            .ok_or_else(|| format!("there is no replay {}", query.id)),
    )
}

#[derive(Deserialize)]
pub(super) struct CancelBody {
    id: u64,
}

pub(super) async fn replay_cancel(Json(body): Json<CancelBody>) -> Response {
    let jobs = jobs();
    reply(match jobs.list.iter().find(|j| j.id == body.id) {
        Some(job) => {
            job.live.cancel.store(true, Ordering::Relaxed);
            Ok(job_view(job))
        }
        None => Err(format!("there is no replay {}", body.id)),
    })
}

#[cfg(test)]
#[path = "api_l2_tests.rs"]
mod tests;
