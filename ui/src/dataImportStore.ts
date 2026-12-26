// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The imported files of the running page: the list the desk keeps, the import itself (the file's raw
// bytes to `POST /api/import`) and the removal, and the source a backtest asks for. What a file may be
// and how it reads is in dataImport.ts.

import { DEFAULT_IMPORT_LIMITS, fileProblem, formatOfName, pickedDataset, type DataSource } from "./dataImport";
import { createCell } from "./prefs";
import { get, post, postFile } from "./store";
import { toast } from "./toast";
import type { Dataset, ImportLimits, ImportList } from "./types";

export interface Datasets {
  /** the desk has answered at least once */
  loaded: boolean;
  items: Dataset[];
  limits: ImportLimits;
}

export const datasetsCell = createCell<Datasets>({ loaded: false, items: [], limits: DEFAULT_IMPORT_LIMITS });

/** The source of the Backtester: a market of the desk, or an imported file (the one picked). */
export const backtestSource = createCell<{ source: DataSource; dataset: string | null }>({ source: "market", dataset: null });

/** Reads the list of imported files. */
export async function loadDatasets(): Promise<void> {
  const answer = await get<ImportList>("/api/import");
  datasetsCell.set({ loaded: true, items: answer.datasets, limits: answer.limits });
}

/**
 * Sends a file to the desk as it is. Rejects with the reason: the page's own check of the name and the
 * size first, then the desk's words (a file it cannot read says which column is missing).
 */
export async function importFile(file: File): Promise<Dataset> {
  const limits = datasetsCell.get().limits;
  const problem = fileProblem(file, limits);
  if (problem) throw new Error(problem);
  const format = formatOfName(file.name) ?? "csv";
  const query = new URLSearchParams({ name: file.name, format });
  const answer = await postFile<{ dataset: Dataset }>(`/api/import?${query.toString()}`, file);
  await loadDatasets();
  toast(`${answer.dataset.name} imported: ${answer.dataset.bars.toLocaleString("en-US")} bars${answer.dataset.skipped_rows > 0 ? `, ${answer.dataset.skipped_rows} rows skipped` : ""}`, "ok");
  return answer.dataset;
}

/** Removes an imported file; the list follows the desk's answer. */
export async function removeDataset(id: string): Promise<void> {
  const answer = await post<{ datasets: Dataset[] }>("/api/import/remove", { id });
  datasetsCell.set({ ...datasetsCell.get(), loaded: true, items: answer.datasets });
  const now = backtestSource.get();
  if (now.dataset === id) backtestSource.set({ ...now, dataset: pickedDataset(answer.datasets, null) });
}
