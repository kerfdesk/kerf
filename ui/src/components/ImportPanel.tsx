// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The data source of a Backtester or a Bar Replay: a Hyperliquid market or an imported file. Imports a
// CSV or Parquet file (the picker or a drop), lists the files the desk keeps with a way to remove each,
// and shows the accepted columns. The sandbox reads CSV in the page and says Parquet is for the desk.

import { useEffect, useState, type DragEvent } from "react";
import { COLUMN_HELP, PARQUET_NOTE, datasetLine, datasetPreview, datasetTitle, pickedDataset, sizeText, type DataSource } from "../dataImport";
import { datasetsCell, importFile, loadDatasets, removeDataset } from "../dataImportStore";
import { cx } from "../format";
import { toastError } from "../toast";
import { EmptyState, ErrorLine } from "./ui";

export function ImportPanel(props: {
  source: DataSource;
  onSource: (source: DataSource) => void;
  dataset: string | null;
  /** a file is picked from the list or was just imported: the source is that file from now on */
  onDataset: (id: string) => void;
  /** what the market choice is called: the chart's market */
  marketLabel?: string;
  /** the switch is for a running replay: it reloads the bars */
  busy?: boolean;
  /** put the controls in one row (the Bar Replay's bar) */
  inline?: boolean;
}) {
  const list = datasetsCell.use();
  const [error, setError] = useState("");
  const [help, setHelp] = useState(false);
  const [over, setOver] = useState(false);
  const [sending, setSending] = useState(false);
  const [preview, setPreview] = useState(false);
  useEffect(() => {
    if (!list.loaded) loadDatasets().catch((e: Error) => setError(e.message));
    // read once when the first panel opens; the cell is shared
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const picked = pickedDataset(list.items, props.dataset);
  // the file the source is now: what the desk made of it can be looked at before a run
  const shown = props.source === "file" ? list.items.find((dataset) => dataset.id === picked) : undefined;

  const send = async (files: FileList | File[] | null) => {
    const file = files?.[0];
    if (!file) return;
    setError("");
    setSending(true);
    try {
      const made = await importFile(file);
      props.onDataset(made.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  };
  // the picker is made when the button is pressed and not kept in the page: nothing else on the screen has a file field to trip over
  const pick = () => {
    const field = document.createElement("input");
    field.type = "file";
    field.accept = ".csv,.txt,.parquet,.pq";
    field.onchange = () => void send(field.files);
    field.click();
  };
  const drop = (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    void send(event.dataTransfer.files);
  };

  return (
    <div
      className={cx("space-y-1.5 rounded-ctl border p-1.5", over ? "border-fg-faint bg-ink-800" : "inset")}
      data-import-panel
      data-import-source={props.source}
      onDragOver={(event) => {
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={drop}
    >
      <div className={cx("flex flex-wrap items-center gap-x-2 gap-y-1", props.inline && "text-read")}>
        <span className="label">Data</span>
        <span className="seg-group seg-group-sm grid-flow-col" role="group" aria-label="Data source">
          <button type="button" aria-pressed={props.source === "market"} className={cx("seg px-1.5", props.source === "market" && "seg-on")} data-source="market" disabled={props.busy} title={`Bars of ${props.marketLabel ?? "the chart's market"} from Hyperliquid`} onClick={() => props.onSource("market")}>
            Hyperliquid market
          </button>
          <button type="button" aria-pressed={props.source === "file"} className={cx("seg px-1.5", props.source === "file" && "seg-on")} data-source="file" disabled={props.busy} title="Bars of a CSV or Parquet file you import: the desk reads it, nothing is sent to an exchange" onClick={() => props.onSource("file")}>
            Imported file
          </button>
        </span>
        <button type="button" className="btn btn-sm px-1.5 text-read" disabled={sending} data-import-button title="Pick a CSV or Parquet file of bars, or drop one here" onClick={pick}>
          {sending ? "Importing…" : "Import CSV / Parquet"}
        </button>
        {shown && (
          <button type="button" aria-expanded={preview} className="btn btn-sm btn-ghost px-1.5 text-read" data-import-preview-toggle title="What the desk made of this file: the span it covers, its bars, the column each field came from and the rows it skipped" onClick={() => setPreview(!preview)}>
            Preview
          </button>
        )}
        <button type="button" aria-expanded={help} className="btn btn-sm btn-ghost px-1.5 text-read" title="The columns a file of bars may have, and the limits" onClick={() => setHelp(!help)}>
          Accepted columns
        </button>
      </div>
      {props.source === "file" &&
        (list.items.length === 0 ? (
          <div data-import-empty>
            <EmptyState name="no-imports" className="!min-h-0 !py-2" title="No file is imported yet" hint="Pick one or drop it here." />
          </div>
        ) : (
          <ul className="max-h-[96px] space-y-0.5 overflow-y-auto" data-import-list>
            {list.items.map((dataset) => (
              <li key={dataset.id} className="flex items-center gap-1.5" data-dataset={dataset.id}>
                <button
                  type="button"
                  aria-pressed={dataset.id === picked}
                  className={cx("min-w-0 flex-1 truncate rounded-ctl border px-1.5 py-0.5 text-left text-read", dataset.id === picked ? "border-ink-600 bg-ink-700 text-fg-strong" : "border-transparent text-fg-dim hover:text-fg")}
                  title={datasetTitle(dataset)}
                  disabled={props.busy}
                  onClick={() => props.onDataset(dataset.id)}
                >
                  {datasetLine(dataset)}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost shrink-0 px-1.5 text-read hover:text-ask"
                  title={`Remove ${dataset.name} from the desk`}
                  aria-label={`Remove ${dataset.name}`}
                  onClick={() => removeDataset(dataset.id).catch((e) => toastError(`${dataset.name} not removed`, e))}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        ))}
      {shown && preview && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-read leading-snug" data-import-preview>
          {datasetPreview(shown).map((row) => (
            <div key={row.label} className="contents">
              <dt className="text-fg-dim">{row.label}</dt>
              <dd className="num min-w-0 break-words text-fg-dim">{row.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {help && (
        <div className="space-y-0.5 text-read leading-snug text-fg-dim" data-import-help>
          {COLUMN_HELP.map((line) => (
            <div key={line}>{line}</div>
          ))}
          <div className="text-fg-dim">{PARQUET_NOTE}</div>
          <div className="text-fg-dim">The most is {sizeText(list.limits.max_bytes)}, {list.limits.max_bars.toLocaleString("en-US")} bars a file, {list.limits.max_datasets} files.</div>
        </div>
      )}
      <ErrorLine message={error} />
    </div>
  );
}
