// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The L2 Replay Lab on the page: the folder of recordings and the recording that is running, the
// form and the replay that runs on the core, and how they are kept up to date. The pure parts are
// in replayLab.ts; this file asks the desk (or the sandbox) for the rest.

import { createCell } from "./prefs";
import { DEFAULT_REPLAY_FORM, COMPARE_LATENCIES, parseMinutes, parseReplayForm, type RecordStatus, type RecordingsFolder, type ReplayForm, type ReplayJob, type RunSettings } from "./replayLab";
import { get, post } from "./store";

export interface LabState {
  /** the block is open (it is closed on every visit: nothing of it is on the default screen) */
  open: boolean;
  folder: RecordingsFolder | null;
  folderError: string;
  /** the recording that is running, as the last answer of the desk said */
  status: RecordStatus | null;
  /** the recording a replay will read */
  selected: string | null;
  form: ReplayForm;
  compare: boolean;
  minutes: string;
}

export const labCell = createCell<LabState>({ open: false, folder: null, folderError: "", status: null, selected: null, form: DEFAULT_REPLAY_FORM, compare: false, minutes: "30" });

export interface ReplayState {
  busy: boolean;
  job: ReplayJob | null;
  error: string;
  /** which of the results the card shows (the runs of "compare latency" are three) */
  shown: number;
  /** what the replay on screen was started with: kept with its result, never read again from the form */
  run: RunSettings | null;
}

export const replayCell = createCell<ReplayState>({ busy: false, job: null, error: "", shown: 0, run: null });

const patchLab = (patch: Partial<LabState>) => labCell.set({ ...labCell.get(), ...patch });
const patchReplay = (patch: Partial<ReplayState>) => replayCell.set({ ...replayCell.get(), ...patch });

export function setForm(patch: Partial<ReplayForm>): void {
  patchLab({ form: { ...labCell.get().form, ...patch } });
}

export function setOpen(open: boolean): void {
  patchLab({ open });
  if (open) void loadFolder();
}

export function selectRecording(name: string | null): void {
  patchLab({ selected: name });
}

/** The recording a replay reads: the one picked, else the newest that is whole and not being written. */
export function chosenRecording(state: LabState = labCell.get()): string | null {
  const rows = state.folder?.recordings ?? [];
  if (state.selected && rows.some((r) => r.name === state.selected)) return state.selected;
  return rows.find((r) => !r.active && r.complete)?.name ?? rows.find((r) => !r.active)?.name ?? null;
}

export async function loadFolder(): Promise<void> {
  try {
    const folder = await get<RecordingsFolder>("/api/l2/recordings");
    const state = labCell.get();
    patchLab({ folder, status: folder.status, folderError: "", selected: state.selected && folder.recordings.some((r) => r.name === state.selected) ? state.selected : null });
  } catch (error) {
    patchLab({ folderError: (error as Error).message });
  }
}

/** The recording's counters, asked again; when it ended since the last answer, the folder is read again too. */
export async function refreshStatus(): Promise<void> {
  try {
    const before = labCell.get().status;
    const status = await get<RecordStatus>("/api/l2/status");
    patchLab({ status });
    if (before && (before.on !== status.on || before.finishing !== status.finishing)) await loadFolder();
  } catch {
    // the next tick asks again
  }
}

/** Starts recording the market the desk follows; rejects with the desk's reason. */
export async function startRecording(): Promise<void> {
  const state = labCell.get();
  const max = state.folder?.max_minutes ?? 240;
  const minutes = parseMinutes(state.minutes, max);
  if (!minutes.ok) throw new Error(minutes.error);
  const status = await post<RecordStatus>("/api/l2/record/start", { minutes: minutes.minutes });
  patchLab({ status });
  await loadFolder();
}

export async function stopRecording(): Promise<void> {
  const status = await post<RecordStatus>("/api/l2/record/stop", {});
  patchLab({ status });
  await loadFolder();
}

export async function deleteRecording(name: string): Promise<void> {
  const folder = await post<RecordingsFolder>("/api/l2/recordings/delete", { name });
  patchLab({ folder, status: folder.status, selected: labCell.get().selected === name ? null : labCell.get().selected });
}

export async function openRecordingsFolder(): Promise<void> {
  await post("/api/l2/open-folder", {});
}

/** How often a running replay is asked how far it is. */
export const JOB_POLL_MS = 350;

let polling = 0;

async function follow(id: number): Promise<void> {
  const mine = ++polling;
  for (;;) {
    let job: ReplayJob;
    try {
      job = await get<ReplayJob>(`/api/l2/replay?id=${id}`);
    } catch (error) {
      if (mine === polling) patchReplay({ busy: false, error: (error as Error).message });
      return;
    }
    if (mine !== polling) return;
    patchReplay({ job, busy: job.state === "running", error: job.state === "failed" ? (job.error ?? "the replay failed") : "" });
    if (job.state !== "running") return;
    await new Promise((resolve) => setTimeout(resolve, JOB_POLL_MS));
  }
}

/** Starts a replay of the chosen recording with the form's settings; rejects with the desk's reason. */
export async function runReplay(): Promise<void> {
  const state = labCell.get();
  const name = chosenRecording(state);
  if (!name) throw new Error("there is no recording to replay: record one first");
  const parsed = parseReplayForm(state.form);
  if (!parsed.ok) throw new Error(parsed.error);
  // the settings of this run, copied now: the form may change while it runs and after it
  const run: RunSettings = { recording: name, market: state.folder?.recordings.find((r) => r.name === name)?.market ?? "", form: { ...state.form }, compare: state.compare };
  patchReplay({ busy: true, error: "", job: null, shown: 0, run });
  try {
    const started = await post<{ id: number }>("/api/l2/replay/start", { name, params: parsed.params, compare_latency: state.compare });
    // the replay can be cancelled from this moment on, before its first answer
    patchReplay({ job: { id: started.id, name, state: "running", progress: 0, latencies: [], results: [], error: null, started_ms: 0, finished_ms: null } });
    void follow(started.id);
  } catch (error) {
    patchReplay({ busy: false });
    throw error;
  }
}

export async function cancelReplay(): Promise<void> {
  const job = replayCell.get().job;
  if (!job) return;
  await post("/api/l2/replay/cancel", { id: job.id });
}

export function showResult(index: number): void {
  patchReplay({ shown: index });
}

/** What "compare latency" runs at. */
export const COMPARE_WORDS = COMPARE_LATENCIES.join(" / ");
