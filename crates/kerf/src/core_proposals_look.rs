// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Look proposals: an AI agent proposes a THEME or a LAYOUT for the desk, and a person applies it.
//!
//! They ride the proposal bus (the queue, the time to live, the limits on how many wait, the kill
//! switches, the audit rows, the execution log) but they are not orders and are kept apart from
//! them, by type: a look proposal has no market, no size and no fill, so there is nothing for the
//! dollar limits, the hourly sum or the Agent Scorecard to add up, and nothing here is read by them.
//!
//! * the payload goes through the very validation a person's own write goes through, at the tool
//!   call: a theme through `theme::validate` (what `POST /api/theme` and the theme file use; a
//!   proposal is stricter in one way: a key the desk does not know is a refusal, where a file only
//!   leaves it out), a layout through `layouts::check_import` (what the page's import refuses). A
//!   payload that is refused makes no proposal;
//! * text an agent writes (the reason, the name of a theme, an author, the title of a layout) is
//!   plain words: no `<` or `>`, nothing that is drawn as markup, control and invisible characters
//!   dropped like any agent's text;
//! * a theme's background picture is the file name the theme file takes today (a plain image file
//!   in the config folder, which must exist and look like its extension): never a URL, never a path;
//! * a proposal waits for a person like an order does and leaves the queue the same ways (apply,
//!   reject, time, PAUSE BOTS, CANCEL ALL, FLATTEN ALL, the desk stopping), but there is no
//!   auto-confirm for it: only the desk page's routes apply one, and they are behind the browser
//!   session. Applying a theme writes `kerf-theme.toml` through `theme::save` (the previous file
//!   kept as `.bak`, as Setup does); applying a layout saves a NEW saved layout through
//!   `layouts::save_new`, never over another;
//! * every step is a line in the MCP audit file and in the execution log, with who proposed and who
//!   applied.

use super::*;

/// A refusal of the payload or of the words an agent wrote.
pub const BAD_LOOK: &str = "bad_look";
/// The refusal of a theme the validator does not take (`POST /api/theme` answers the same code).
pub const THEME_INVALID: &str = "theme_invalid";
/// One look proposal of each kind waits for each source at a time.
pub const LIMIT_ONE_PER_KIND: &str = "limit_one_per_kind";
/// The name a layout is to be saved under is taken: a layout is never replaced by a proposal.
pub const LOOK_NAME_TAKEN: &str = "name_taken";
pub const LOOK_NOT_APPLIED: &str = "not_applied";
/// Finished look proposals kept in memory and in the file.
pub(super) const LOOK_FINISHED_KEPT: usize = 100;
/// The swatches a theme's notice shows.
const SWATCHES: usize = 6;
/// The tokens a notice shows first, when the theme names them.
const MAIN_TOKENS: [&str; 6] = ["canvas", "elevated", "fg", "accent", "bid", "ask"];
/// A theme is at most as large as a theme file.
const THEME_MAX_BYTES: usize = crate::theme::MAX_FILE_BYTES as usize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LookKind {
    Theme,
    Layout,
}

impl LookKind {
    pub fn word(self) -> &'static str {
        match self {
            LookKind::Theme => "theme",
            LookKind::Layout => "layout",
        }
    }

    fn prefix(self) -> &'static str {
        match self {
            LookKind::Theme => "th-",
            LookKind::Layout => "ly-",
        }
    }

    /// The MCP tool that makes this kind of proposal (the audit's `tool`).
    pub fn tool(self) -> &'static str {
        match self {
            LookKind::Theme => "propose_theme",
            LookKind::Layout => "propose_layout",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LookStatus {
    Pending,
    /// a person applied it: the theme file was written, or the layout saved
    Applied,
    Rejected,
    Expired,
    /// PAUSE BOTS, CANCEL ALL, FLATTEN ALL or the desk stopping took it out of the queue
    Cancelled,
    /// a person applied it and the desk's own checks refused it (the theme's picture was gone, the
    /// theme file no longer valid): nothing was written
    Refused,
}

impl LookStatus {
    pub fn word(self) -> &'static str {
        match self {
            LookStatus::Pending => "pending",
            LookStatus::Applied => "applied",
            LookStatus::Rejected => "rejected",
            LookStatus::Expired => "expired",
            LookStatus::Cancelled => "cancelled",
            LookStatus::Refused => "refused",
        }
    }
}

/// What applying did, kept with the proposal (a small record: never the payload).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct LookApplied {
    /// a layout: the name it was saved under
    pub saved_as: Option<String>,
    /// a theme: the file that was there is kept as `kerf-theme.toml.bak`
    pub backed_up: bool,
    /// a theme: the file changed (it did not when the person already had this very theme)
    pub changed: bool,
    /// when the person took it back (a theme, one step to the earlier one)
    pub undone_ms: Option<u64>,
}

/// What it takes to put a theme back: the text of the file the proposal wrote, and whether there
/// was a file before it. Kept in memory only.
#[derive(Debug, Clone)]
pub(super) struct LookUndo {
    written: String,
    had_file: bool,
}

/// One theme or layout an agent proposed.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LookProposal {
    pub id: String,
    pub kind: LookKind,
    pub source: ProposalSource,
    /// the name the source gave itself, cleaned and cut short
    pub client: String,
    /// the theme's name, or the title the layout was given: plain words
    pub title: String,
    /// the source's words, cleaned: shown to a person, never trusted
    #[serde(default)]
    pub reason: String,
    pub ttl_s: u64,
    pub created_ms: u64,
    pub expires_ms: u64,
    pub status: LookStatus,
    #[serde(default)]
    pub status_reason: Option<String>,
    pub decided_ms: Option<u64>,
    pub decided_by: Option<DecidedBy>,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub network: String,
    /// a small description for the notice (swatches, the panels): what the state push carries
    #[serde(default)]
    pub summary: Value,
    #[serde(default)]
    pub applied: Option<LookApplied>,
    /// the validated payload while it waits: a theme as the validator read it (the wire form), a
    /// layout object. Never in the state push, never in a file, dropped when it is decided.
    #[serde(skip)]
    pub(super) payload: Value,
    #[serde(skip)]
    pub(super) undo: Option<LookUndo>,
}

/// What an MCP tool hands the core.
#[derive(Debug, Clone)]
pub struct LookParams {
    pub origin: Origin,
    pub kind: LookKind,
    /// a layout's title (the layout's own name in a layouts file); none for a theme, which has its own
    pub name: Option<String>,
    /// a theme as the theme file holds it (JSON), or the layout object
    pub payload: Value,
    pub reason: String,
    pub ttl_s: Option<u64>,
}

/// Text an agent writes that a person reads on the desk: plain words, so no markup characters.
/// Returns what is shown (control and invisible characters dropped, cut to `max`).
fn plain_words(field: &str, text: &str, max: usize) -> Result<String, String> {
    if text.contains(['<', '>']) {
        return Err(refuse(
            BAD_LOOK,
            format!("{field} is plain words: it may not hold < or >"),
        ));
    }
    Ok(clean_text(text, max))
}

fn hex_of(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(str::to_string)
}

/// The notice's small description of a theme: its name and author, the colours that tell most at a
/// glance, and how much else it changes. Read from the theme as the validator wrote it.
fn theme_summary(theme: &Value) -> Value {
    let colors = theme.get("colors").and_then(Value::as_object);
    let mut swatches: Vec<Value> = Vec::new();
    if let Some(colors) = colors {
        for token in MAIN_TOKENS {
            if let Some(hex) = hex_of(colors.get(token)) {
                swatches.push(json!({ "token": token, "color": hex }));
            }
        }
        // a theme that names none of the main ones: its first colours, in the order of the file
        if swatches.is_empty() {
            for (token, hex) in colors.iter().take(SWATCHES) {
                if let Some(hex) = hex.as_str() {
                    swatches.push(json!({ "token": token, "color": hex }));
                }
            }
        }
    }
    swatches.truncate(SWATCHES);
    let count = |key: &str| {
        theme
            .get(key)
            .and_then(Value::as_object)
            .map_or(0, serde_json::Map::len)
    };
    json!({
        "swatches": swatches,
        "colors": count("colors"),
        "chart_colors": count("chart"),
        "author": theme.get("author"),
        "fonts": theme.get("fonts").is_some(),
        "shape": theme.get("shape").is_some(),
        "borders": theme.get("borders").is_some(),
        "panel_opacity": theme.get("panels").is_some(),
        "background_image": theme.get("background").and_then(|b| b.get("image")).is_some(),
        "effects": theme.get("effects").is_some(),
    })
}

/// The notice's small description of a layout before the page has read it itself.
fn layout_summary(layout: &Value) -> Value {
    let panels = crate::layouts::panel_kinds(layout);
    let page = layout
        .get("tab")
        .and_then(Value::as_str)
        .filter(|tab| ["radar", "pairs", "smart", "guard"].contains(tab));
    json!({
        "panels": panels,
        "classic": panels.is_empty(),
        "tab": page,
        "bytes": layout.to_string().len(),
    })
}

fn look_words(p: &LookProposal) -> String {
    format!(
        "{} proposal {} {:?} ({})",
        p.kind.word(),
        p.id,
        p.title,
        p.label_for_log()
    )
}

impl LookProposal {
    fn label_for_log(&self) -> String {
        format!("by {}:{}", self.source.word(), self.client)
    }
}

/// What an agent may read of a look proposal of its own: where it stands, not how to move it.
pub(super) fn look_agent_view(p: &LookProposal, now: u64) -> Value {
    json!({
        "id": p.id,
        "kind": p.kind.word(),
        "status": p.status.word(),
        "status_reason": p.status_reason,
        "title": p.title,
        "created_ms": p.created_ms,
        "expires_ms": p.expires_ms,
        "expires_in_s": (p.status == LookStatus::Pending)
            .then(|| p.expires_ms.saturating_sub(now).div_ceil(1_000)),
        "decided_ms": p.decided_ms,
        "decided_by": p.decided_by.map(DecidedBy::word),
        "saved_as": p.applied.as_ref().and_then(|a| a.saved_as.clone()),
        "undone": p.applied.as_ref().is_some_and(|a| a.undone_ms.is_some()),
    })
}

impl ProposalDesk {
    /// How many wait, of every kind: the queue's length limit counts orders and looks together.
    pub(super) fn waiting(&self) -> usize {
        self.pending.len() + self.look_pending.len()
    }
}

impl Core {
    /// An agent proposes a theme or a layout. Refused, with the validator's reason, when the payload
    /// would be refused to a person writing it, when the queue is full or the agent already has one
    /// of this kind waiting; nothing is made then.
    pub(super) fn looks_propose(&mut self, p: LookParams, now: u64) -> Result<Value, String> {
        // PAUSE BOTS holds every bot-like source, this one included
        if self.ext_flags.is_paused() {
            let why = self
                .ext_flags
                .pause_note()
                .map(|n| format!(" Why it is on: {}", n.text))
                .unwrap_or_default();
            return Err(refuse(
                BOTS_PAUSED,
                format!("PAUSE BOTS is on, so no proposal is taken until RESUME BOTS.{why}"),
            ));
        }
        let reason = plain_words("reason", &p.reason, REASON_MAX_CHARS)?;
        let kind = p.kind;
        let (title, payload, summary) = match kind {
            LookKind::Theme => self.look_checked_theme(&p.payload)?,
            LookKind::Layout => Self::look_checked_layout(p.name.as_deref(), &p.payload, &reason)?,
        };
        let origin_name = clean_text(&p.origin.name, CLIENT_MAX_CHARS);
        let client = if origin_name.is_empty() {
            "unknown".to_string()
        } else {
            origin_name
        };
        let source = ProposalSource::Mcp;
        // one of a kind for the agents together: an agent names itself, so its name is no key
        let waits = self
            .proposals
            .look_pending
            .iter()
            .find(|q| q.source == source && q.kind == kind);
        if let Some(waits) = waits {
            let whose = if waits.client == client {
                client.clone()
            } else {
                "an agent".to_string()
            };
            return Err(refuse(
                LIMIT_ONE_PER_KIND,
                format!(
                    "{whose} already has a {} proposal waiting: one per kind for agents, whatever the name, until a person decides it or it expires",
                    kind.word()
                ),
            ));
        }
        let settings = self.proposals.settings.clone();
        if self.proposals.waiting() >= settings.max_pending as usize {
            return Err(refuse(
                LIMIT_PENDING,
                format!(
                    "{} proposals are waiting, the limit is {}: a person has to decide some first",
                    self.proposals.waiting(),
                    settings.max_pending
                ),
            ));
        }
        let ttl_s = p
            .ttl_s
            .unwrap_or(settings.ttl_default_s)
            .clamp(MIN_TTL_S, MAX_TTL_S);
        let mut id = format!("{}{}", kind.prefix(), hl_core::random_hex(4));
        while self.proposals.id_taken(&id) {
            id = format!("{}{}", kind.prefix(), hl_core::random_hex(4));
        }
        let proposal = LookProposal {
            id: id.clone(),
            kind,
            source,
            client,
            title,
            reason,
            ttl_s,
            created_ms: now,
            expires_ms: now + ttl_s * 1_000,
            status: LookStatus::Pending,
            status_reason: None,
            decided_ms: None,
            decided_by: None,
            mode: self.mode_word().into(),
            network: self.network.to_string(),
            summary,
            applied: None,
            payload,
            undo: None,
        };
        let mut answer = look_agent_view(&proposal, now);
        answer["proposal_id"] = json!(id);
        answer["note"] = json!(format!(
            "proposed, not applied: a person looks at it at the desk and applies or rejects it; it expires if nobody does. Read get_proposals to see what became of it. A {} proposal never touches an order.",
            kind.word()
        ));
        self.look_record("created", "core", &proposal, None);
        self.proposals.look_pending.push(proposal);
        self.proposals.seq += 1;
        self.state_dirty = true;
        self.proposals.save_pending();
        Ok(answer)
    }

    /// A theme, as the theme file's validator reads it: its title, the payload to keep (the theme as
    /// the validator wrote it) and the notice's description.
    fn look_checked_theme(&self, theme: &Value) -> Result<(String, Value, Value), String> {
        let size = theme.to_string().len();
        if size > THEME_MAX_BYTES {
            return Err(refuse(
                THEME_INVALID,
                format!("this theme is {size} bytes; a theme is at most {THEME_MAX_BYTES}"),
            ));
        }
        let parsed = crate::theme::validate(self.theme.dir(), theme)
            .map_err(|problems| refuse(THEME_INVALID, crate::theme::problem_words(&problems)))?;
        // a file leaves out what it does not know and says so; a proposal is refused for it, so the
        // agent is told what it got wrong and the person never looks at half of what was meant
        if let Some(problem) = parsed.problems.first() {
            let words = if problem.key.is_empty() {
                problem.why.clone()
            } else {
                format!("{}: {}", problem.key, problem.why)
            };
            return Err(refuse(
                THEME_INVALID,
                format!("{words} (a proposed theme holds only what the desk reads)"),
            ));
        }
        let theme = &parsed.theme;
        for (field, text) in [("name", &theme.name), ("author", &theme.author)] {
            if let Some(text) = text {
                plain_words(field, text, 60)?;
            }
        }
        let payload = serde_json::to_value(theme).map_err(|e| refuse(THEME_INVALID, e))?;
        let title = theme
            .name
            .clone()
            .unwrap_or_else(|| "Unnamed theme".to_string());
        let summary = theme_summary(&payload);
        Ok((title, payload, summary))
    }

    /// A layout as the page's import takes an entry of a layouts file.
    fn look_checked_layout(
        name: Option<&str>,
        layout: &Value,
        reason: &str,
    ) -> Result<(String, Value, Value), String> {
        let title = match name {
            Some(name) => plain_words("name", name, crate::layouts::MAX_NAME_CHARS)?,
            None => String::new(),
        };
        crate::layouts::check_import(name, layout).map_err(|why| refuse(BAD_LOOK, why))?;
        let title = if title.trim().is_empty() {
            let from_reason: String = reason.chars().take(30).collect();
            if from_reason.trim().is_empty() {
                "Layout".to_string()
            } else {
                from_reason.trim().to_string()
            }
        } else {
            title
        };
        let payload = crate::layouts::without_scripts(layout);
        let summary = layout_summary(&payload);
        Ok((title, payload, summary))
    }

    /// What the page reads to show or to apply a proposal that waits: the payload itself, which the
    /// state push does not carry.
    pub(super) fn looks_read(&mut self, id: &str, now: u64) -> Result<Value, String> {
        let at = self.look_waiting_at(id, now)?;
        let p = &self.proposals.look_pending[at];
        Ok(json!({
            "id": p.id,
            "kind": p.kind.word(),
            "title": p.title,
            "reason": p.reason,
            "client": p.client,
            "payload": p.payload,
            "expires_in_ms": p.expires_ms.saturating_sub(now),
        }))
    }

    /// The place of a waiting look proposal, or why there is none: one whose time ran out is
    /// finished as expired at this look.
    fn look_waiting_at(&mut self, id: &str, now: u64) -> Result<usize, String> {
        let Some(at) = self.proposals.look_pending.iter().position(|p| p.id == id) else {
            return Err(
                match self.proposals.look_finished.iter().find(|p| p.id == id) {
                    Some(done) => refuse(
                        if done.status == LookStatus::Expired {
                            EXPIRED
                        } else {
                            NOT_PENDING
                        },
                        format!(
                            "proposal {id} is {} already{}: nothing was changed now",
                            done.status.word(),
                            done.status_reason
                                .as_deref()
                                .map(|r| format!(" ({r})"))
                                .unwrap_or_default()
                        ),
                    ),
                    None => refuse(
                        NO_SUCH_PROPOSAL,
                        format!("no proposal {id} (the desk keeps the last {LOOK_FINISHED_KEPT} decided)"),
                    ),
                },
            );
        };
        if now >= self.proposals.look_pending[at].expires_ms {
            let late = self.proposals.look_pending.remove(at);
            self.proposals.save_pending();
            let ttl = late.ttl_s;
            self.look_finish(
                late,
                LookStatus::Expired,
                Some(format!("not decided within {ttl} s")),
                None,
                "core",
                now,
            );
            return Err(refuse(
                EXPIRED,
                format!("proposal {id} ran out of time ({ttl} s): nothing was changed"),
            ));
        }
        Ok(at)
    }

    /// A person applies a proposal: a theme is written through the save path of Setup; a layout is
    /// saved as a new one under the name and in the form the page sends (the page has read the
    /// layout with its own import and takes out what an import takes out).
    pub(super) fn looks_apply(
        &mut self,
        id: &str,
        layout: Option<(String, Value)>,
        now: u64,
    ) -> Result<Value, String> {
        let at = self.look_waiting_at(id, now)?;
        let kind = self.proposals.look_pending[at].kind;
        match kind {
            LookKind::Theme => self.looks_apply_theme(at, now),
            LookKind::Layout => {
                let Some((name, layout)) = layout else {
                    return Err(refuse(
                        "bad_request",
                        "applying a layout sends the name and the layout the page read",
                    ));
                };
                self.looks_apply_layout(at, &name, &layout, now)
            }
        }
    }

    fn looks_apply_theme(&mut self, at: usize, now: u64) -> Result<Value, String> {
        let dir = self.theme.dir().to_path_buf();
        let payload = self.proposals.look_pending[at].payload.clone();
        let had_file = crate::theme::path_in(&dir).exists();
        let saved = crate::theme::save(&dir, &payload);
        // a disk that did not answer says nothing about the theme: the proposal waits, and the person may press Apply again
        if let Err(crate::theme::SaveError::Io(words)) = &saved {
            return Err(refuse(
                "write_failed",
                format!("the theme was not written: {words}"),
            ));
        }
        let mut proposal = self.proposals.look_pending.remove(at);
        self.proposals.save_pending();
        match saved {
            Ok(saved) => {
                // the pages hear it now, as they do when Setup saves
                if let Some(message) = self.theme.look_now(now_ms()) {
                    self.push(message);
                }
                let changed = saved.backed_up || !had_file;
                if changed {
                    if let Some(written) = crate::theme::read_text(&dir) {
                        proposal.undo = Some(LookUndo { written, had_file });
                    }
                }
                proposal.applied = Some(LookApplied {
                    saved_as: None,
                    backed_up: saved.backed_up,
                    changed,
                    undone_ms: None,
                });
                let view = self.look_finish(
                    proposal,
                    LookStatus::Applied,
                    None,
                    Some(DecidedBy::Desk),
                    "desk",
                    now,
                );
                Ok(json!({
                    "proposal": view,
                    "changed": changed,
                    "backed_up": saved.backed_up,
                    "can_undo": changed,
                }))
            }
            Err(error) => {
                let words = match &error {
                    crate::theme::SaveError::Invalid(problems) => {
                        crate::theme::problem_words(problems)
                    }
                    crate::theme::SaveError::Io(words) => words.clone(),
                };
                self.look_finish(
                    proposal,
                    LookStatus::Refused,
                    Some(words.clone()),
                    Some(DecidedBy::Desk),
                    "desk",
                    now,
                );
                Err(refuse(
                    LOOK_NOT_APPLIED,
                    format!("the theme was not written: {words}"),
                ))
            }
        }
    }

    fn looks_apply_layout(
        &mut self,
        at: usize,
        name: &str,
        layout: &Value,
        now: u64,
    ) -> Result<Value, String> {
        if let Some(why) = crate::layouts::name_problem(name) {
            return Err(refuse(BAD_LOOK, why));
        }
        crate::layouts::check_import(Some(name), layout).map_err(|why| refuse(BAD_LOOK, why))?;
        let layout = crate::layouts::without_scripts(layout);
        let dir = self.cfg.dir();
        match crate::layouts::save_new(&dir, name, layout, now_ms()) {
            Ok(layouts) => {
                let mut proposal = self.proposals.look_pending.remove(at);
                self.proposals.save_pending();
                let saved_as = name.trim().to_string();
                proposal.applied = Some(LookApplied {
                    saved_as: Some(saved_as.clone()),
                    ..LookApplied::default()
                });
                let view = self.look_finish(
                    proposal,
                    LookStatus::Applied,
                    None,
                    Some(DecidedBy::Desk),
                    "desk",
                    now,
                );
                Ok(json!({ "proposal": view, "saved_as": saved_as, "layouts": layouts }))
            }
            // the proposal waits on: the person may choose another name (the page does)
            Err(why) if why.contains("already called") => Err(refuse(LOOK_NAME_TAKEN, why)),
            Err(why) => Err(refuse(LOOK_NOT_APPLIED, why)),
        }
    }

    /// One step back for the theme a proposal wrote: the earlier theme comes back (the file and its
    /// `.bak` change places), and only while the theme file is still the one the proposal wrote.
    pub(super) fn looks_undo(&mut self, id: &str, now: u64) -> Result<Value, String> {
        let Some(at) = self.proposals.look_finished.iter().position(|p| p.id == id) else {
            return Err(if self.proposals.look_pending.iter().any(|p| p.id == id) {
                refuse(
                    NOT_PENDING,
                    format!("proposal {id} is not applied: it waits"),
                )
            } else {
                refuse(NO_SUCH_PROPOSAL, format!("no proposal {id}"))
            });
        };
        let (kind, status, undo) = {
            let p = &self.proposals.look_finished[at];
            (p.kind, p.status, p.undo.clone())
        };
        if kind != LookKind::Theme || status != LookStatus::Applied {
            return Err(refuse(
                "not_undoable",
                "only a theme that was applied can be taken back",
            ));
        }
        if self.proposals.look_finished[at]
            .applied
            .as_ref()
            .is_some_and(|a| a.undone_ms.is_some())
        {
            return Err(refuse("not_undoable", "this theme was taken back already"));
        }
        let Some(undo) = undo else {
            return Err(refuse(
                "not_undoable",
                "there is nothing to take back: the theme file was already this theme, or the desk was restarted since",
            ));
        };
        let dir = self.theme.dir().to_path_buf();
        crate::theme::undo(&dir, &undo.written, undo.had_file)
            .map_err(|why| refuse("undo_refused", why))?;
        if let Some(message) = self.theme.look_now(now_ms()) {
            self.push(message);
        }
        let done = {
            let p = &mut self.proposals.look_finished[at];
            if let Some(applied) = p.applied.as_mut() {
                applied.undone_ms = Some(now);
            }
            p.undo = None;
            p.clone()
        };
        self.look_record("undone", "desk", &done, None);
        self.proposals.seq += 1;
        self.proposals.unsaved_since.get_or_insert(now_ms());
        self.state_dirty = true;
        Ok(json!({ "proposal": self.look_json(&done, now) }))
    }

    /// A person rejects a look proposal that waits (`proposals_reject` tries the orders first).
    /// `None`: the id is not one of the looks.
    pub(super) fn looks_reject(&mut self, id: &str, now: u64) -> Option<Result<Value, String>> {
        let at = self
            .proposals
            .look_pending
            .iter()
            .position(|p| p.id == id)?;
        let proposal = self.proposals.look_pending.remove(at);
        self.proposals.save_pending();
        Some(Ok(self.look_finish(
            proposal,
            LookStatus::Rejected,
            Some("rejected at the desk".into()),
            Some(DecidedBy::Desk),
            "desk",
            now,
        )))
    }

    /// A look proposal leaves the queue for good: its end is stamped, kept, written and said. The
    /// payload goes with it: what is kept is the small record.
    fn look_finish(
        &mut self,
        mut p: LookProposal,
        status: LookStatus,
        reason: Option<String>,
        by: Option<DecidedBy>,
        who: &'static str,
        now: u64,
    ) -> Value {
        p.status = status;
        p.status_reason = reason.clone();
        p.decided_ms = Some(now);
        p.decided_by = by;
        p.payload = Value::Null;
        let event = status.word();
        self.look_record(
            event,
            who,
            &p,
            matches!(
                status,
                LookStatus::Refused | LookStatus::Cancelled | LookStatus::Expired
            )
            .then(|| reason.clone().unwrap_or_default()),
        );
        let view = self.look_json(&p, now);
        self.proposals.look_finished.push_front(p);
        while self.proposals.look_finished.len() > LOOK_FINISHED_KEPT {
            self.proposals.look_finished.pop_back();
        }
        self.proposals.seq += 1;
        self.proposals.unsaved_since.get_or_insert(now_ms());
        self.state_dirty = true;
        view
    }

    /// Every look proposal that waits is cancelled (PAUSE BOTS, CANCEL ALL, FLATTEN ALL, the desk
    /// stopping). `proposals_clear` calls it with the orders'.
    pub(super) fn looks_clear(&mut self, action: &str, now: u64) {
        let waiting = std::mem::take(&mut self.proposals.look_pending);
        for p in waiting {
            self.look_finish(
                p,
                LookStatus::Cancelled,
                Some(format!("cancelled by {action}")),
                None,
                "core",
                now,
            );
        }
    }

    /// The look proposals whose time ran out leave the queue.
    pub(super) fn looks_expire(&mut self, now: u64) {
        if !self
            .proposals
            .look_pending
            .iter()
            .any(|p| p.expires_ms <= now)
        {
            return;
        }
        let (late, kept): (Vec<LookProposal>, Vec<LookProposal>) = self
            .proposals
            .look_pending
            .drain(..)
            .partition(|p| p.expires_ms <= now);
        self.proposals.look_pending = kept;
        self.proposals.save_pending();
        for p in late {
            let ttl = p.ttl_s;
            self.look_finish(
                p,
                LookStatus::Expired,
                Some(format!("not decided within {ttl} s")),
                None,
                "core",
                now,
            );
        }
    }

    /// Look proposals found waiting in the file of a desk that died: each is finished as cancelled.
    pub(super) fn looks_recover(&mut self, now: u64) {
        let orphans = std::mem::take(&mut self.proposals.look_orphans);
        for p in orphans {
            self.look_finish(
                p,
                LookStatus::Cancelled,
                Some(ORPHAN_REASON.into()),
                None,
                "core",
                now,
            );
        }
    }

    /// One look proposal as a page reads it (the payload is read by the route that serves it).
    pub(super) fn look_json(&self, p: &LookProposal, now: u64) -> Value {
        let mut v = serde_json::to_value(p).unwrap_or(Value::Null);
        v["label"] = json!(format!("{}:{}", p.source.word(), p.client));
        v["expires_in_ms"] =
            json!((p.status == LookStatus::Pending).then(|| p.expires_ms.saturating_sub(now)));
        v["can_undo"] = json!(p.undo.is_some());
        v
    }

    /// The look proposals as the state push carries them.
    pub(super) fn looks_view(&self, now: u64, finished: usize) -> Value {
        json!({
            "pending": self.proposals.look_pending.iter().map(|p| self.look_json(p, now)).collect::<Vec<_>>(),
            "finished": self.proposals.look_finished.iter().take(finished).map(|p| self.look_json(p, now)).collect::<Vec<_>>(),
            "finished_total": self.proposals.look_finished.len(),
        })
    }

    /// A line of a look proposal's story in the MCP audit file and in the execution log: who proposed
    /// it, and who applied it.
    fn look_record(
        &mut self,
        event: &'static str,
        who: &str,
        p: &LookProposal,
        error: Option<String>,
    ) {
        let args = json!({
            "id": p.id,
            "kind": p.kind.word(),
            "title": p.title,
            "status": p.status.word(),
        })
        .to_string();
        let ok = error.is_none() || event == "expired" || event == "cancelled";
        if self.cfg.path.is_absolute() {
            crate::mcp::write_audit_row(
                &self.cfg.dir(),
                &AuditRow {
                    t_ms: now_ms(),
                    client: p.client.clone(),
                    transport: who.to_string(),
                    method: format!("proposal/{event}"),
                    tool: Some(p.kind.tool().into()),
                    args,
                    ok,
                    error: error.clone(),
                    ms: 0.0,
                    bytes: 0,
                },
            );
        }
        let what = look_words(p);
        let (detail, result) = match event {
            "created" => (
                format!("{what}: waiting for a person"),
                "pending".to_string(),
            ),
            "applied" => (
                format!(
                    "{what}: applied by the person at the desk ({who}){}",
                    match (&p.applied, p.kind) {
                        (Some(a), LookKind::Layout) => a
                            .saved_as
                            .as_deref()
                            .map(|name| format!(", saved as the layout {name:?}"))
                            .unwrap_or_default(),
                        (Some(a), LookKind::Theme) if a.backed_up =>
                            ", the earlier theme kept as kerf-theme.toml.bak".to_string(),
                        _ => String::new(),
                    }
                ),
                "applied".into(),
            ),
            "refused" => (
                format!("{what}: not applied, the desk refused it"),
                error.clone().unwrap_or_default(),
            ),
            "rejected" => (format!("{what}: rejected at the desk"), "rejected".into()),
            "expired" => (format!("{what}: ran out of time"), "expired".into()),
            "undone" => (
                format!("{what}: taken back by the person at the desk, the earlier theme is back"),
                "undone".into(),
            ),
            _ => (
                format!("{what}: cancelled"),
                p.status_reason
                    .clone()
                    .unwrap_or_else(|| "cancelled".into()),
            ),
        };
        self.log_exec(
            "proposal",
            "proposal",
            "",
            detail,
            result,
            event != "refused",
            Timing::default(),
        );
    }
}

impl ProposalDesk {
    /// Whether an id is used by any proposal, of either kind, waiting or decided.
    fn id_taken(&self, id: &str) -> bool {
        self.pending
            .iter()
            .chain(self.finished.iter())
            .any(|q| q.id == id)
            || self
                .look_pending
                .iter()
                .chain(self.look_finished.iter())
                .any(|q| q.id == id)
    }
}

#[cfg(test)]
#[path = "core_proposals_look_tests.rs"]
mod tests;
