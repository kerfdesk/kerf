// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The dialogs of the workspace: Save As, the layouts manager (apply, rename, duplicate, export, delete,
// import) and the factory reset. They open from the Layouts menu and from the functions the rest of the
// page calls (`saveWorkspaceAs`, `openLayoutsManager`, `resetWorkspace`, see workspace.ts). Every
// request goes to the desk's core (`/api/layouts/...`), and its refusals are shown in its own words.
// All of them are the desk's shared dialog (`Modal`, `ConfirmDialog` of components/ui.tsx): Esc and a click on the veil close
// one, the body scrolls on its own when it is taller than the window, and nothing in it is a scroller of its own.

import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { explainError } from "../../errors";
import { cx } from "../../format";
import { applyImportedTheme, applyNamed, currentLayout, currentTheme, drawingsOf, duplicateSaved, exportFile, exportPick, importDrawings, importLayouts, loadLayouts, openExport, pendingImport, readImportFile, removeSaved, renameSaved, saveCurrent, screenEntry } from "../../layoutStore";
import { drawingCount, planImport, themeSummary, type FileLayout, type ImportPlan, type ImportRead } from "../../layoutFile";
import { cleanName, findSaved, layoutSummary, MAX_NAME_CHARS, nameProblem, renameProblem, saveProblem } from "../../layouts";
import type { ThemeFile } from "../../types";
import { factoryReset, reservedProblem, resetWorkspace, saveWorkspaceAs, savedLayouts, shownName, workspaceCell, workspaceDialog } from "../../workspace";
import { panelCount } from "../../workspaceTree";
import { toastError } from "../../toast";
import { Check } from "../Check";
import { ConfirmButton, ConfirmDialog, EmptyState, ErrorLine, Modal } from "../ui";

const when = (ms: number) => new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

// Save As

function SaveAsDialog(props: { onClose: () => void }) {
  const list = savedLayouts.use();
  const { name: current } = workspaceCell.use();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    void loadLayouts();
  }, []);
  const clean = cleanName(name);
  const problem = clean === "" ? null : (nameProblem(name) ?? reservedProblem(name) ?? saveProblem(name, currentLayout(), list.items));
  const exists = clean !== "" ? findSaved(list.items, name) : undefined;

  const save = async () => {
    const refused = nameProblem(name) ?? reservedProblem(name) ?? saveProblem(name, currentLayout(), list.items);
    if (refused) {
      setError(refused);
      return;
    }
    if (exists) {
      setAsking(exists.name);
      return;
    }
    setBusy(true);
    try {
      await saveCurrent(name);
      props.onClose();
    } catch (e) {
      toastError("Layout not saved", e);
      setError(explainError(e));
      setBusy(false);
    }
  };

  // a replacement asks first: the question is the whole dialog while it is open, and the name stays typed behind it
  if (asking) {
    return (
      <ConfirmDialog
        title="Replace layout"
        confirmLabel="Replace"
        onClose={() => setAsking(null)}
        onConfirm={async () => {
          try {
            await saveCurrent(asking);
            props.onClose();
          } catch (e) {
            toastError("Layout not saved", e);
            throw e;
          }
        }}
      >
        <p>
          The layout <span className="font-semibold text-fg">{asking}</span> is saved already. Replace it with the screen as it is now.
        </p>
      </ConfirmDialog>
    );
  }

  return (
    <Modal
      title="Save layout as"
      width={440}
      data={{ "ws-dialog": "save" }}
      initialFocus={field}
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" form="ws-save-form" className="btn btn-strong" data-ws-save disabled={busy || clean === "" || Boolean(problem)} title={problem ?? (exists ? "Replaces the saved layout of this name (asks first)" : "Save the screen under this name")}>
            {exists ? "Replace" : "Save"}
          </button>
        </>
      }
    >
      <form
        id="ws-save-form"
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="block">
          <span className="label mb-1 block">Name</span>
          <input
            ref={field}
            className={cx("field text-read", problem && "field-bad")}
            value={name}
            maxLength={80}
            placeholder={current ? `${current} copy` : "My workspace"}
            aria-label="Layout name"
            data-ws-save-name
            title={`1 to ${MAX_NAME_CHARS} characters. The same name (letter case aside) replaces that layout.`}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setName(event.target.value);
              setError("");
            }}
          />
        </label>
        <p className="text-read text-fg-faint">Saves the screen as it is: the panels and where they are, the charts, the bottom panel, the market list, the order book and the market. There is no limit on how many layouts you keep.</p>
        {(error || problem) && (error ? <ErrorLine message={error} /> : <div className="text-read text-ask">{problem}</div>)}
        {exists && !problem && <div className="text-read text-amber">A layout called {exists.name} is saved: saving asks before it is replaced.</div>}
      </form>
    </Modal>
  );
}

// the factory reset

function ResetDialog(props: { onClose: () => void }) {
  return (
    <ConfirmDialog
      title="Reset to factory"
      confirmLabel="Reset to CLASSIC"
      danger
      onClose={props.onClose}
      onConfirm={async () => {
        await factoryReset();
      }}
    >
      <p>
        The workspace goes back to <span className="font-semibold text-fg">CLASSIC</span>, the fixed page the desk always had: four tabs, the market column and the bottom panel. The panels you arranged are forgotten.
      </p>
      <p>Your saved layouts are kept. The charts' own choices (studies, drawings) are not touched.</p>
    </ConfirmDialog>
  );
}

// the export of layouts as a file

/** The question before a layouts file is made: what goes into it, and the two things that are in it only when asked for. */
function ExportDialog(props: { onClose: () => void }) {
  const list = savedLayouts.use();
  const start = useRef(exportPick.get());
  const [screenOn, setScreenOn] = useState(start.current.screen);
  const [names, setNames] = useState<string[]>(start.current.names);
  const [withDrawings, setWithDrawings] = useState(false);
  const [withTheme, setWithTheme] = useState(false);
  const [theme, setTheme] = useState<ThemeFile | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const screen = useMemo(() => screenEntry(), []);
  useEffect(() => {
    void loadLayouts();
    let live = true;
    void currentTheme().then((found) => live && setTheme(found));
    return () => {
      live = false;
    };
  }, []);
  const chosen: FileLayout[] = [...(screenOn ? [screen] : []), ...list.items.filter((item) => names.includes(item.name)).map((item) => ({ name: item.name, layout: item.layout }))];
  const drawings = useMemo(() => drawingsOf(chosen), [chosen.length, screenOn, names.join("\n")]);
  const markets = Object.keys(drawings).length;
  const toggle = (name: string) => setNames((now) => (now.includes(name) ? now.filter((n) => n !== name) : [...now, name]));
  const go = async () => {
    setBusy(true);
    setError("");
    try {
      const done = await exportFile(chosen, { drawings: withDrawings, theme: withTheme && theme !== null });
      if (done.left.length > 0) setError(`Left out: ${done.left.join("; ")}`);
      if (done.count > 0 && done.left.length === 0) props.onClose();
    } catch (e) {
      toastError("Layouts not exported", e);
      setError(explainError(e));
    }
    setBusy(false);
  };
  return (
    <Modal
      title="Export layouts"
      width={520}
      data={{ "ws-dialog": "export" }}
      busy={busy}
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-strong" data-export-go disabled={busy || chosen.length === 0} onClick={() => void go()}>
            {chosen.length === 1 ? "Export 1 layout" : `Export ${chosen.length} layouts`}
          </button>
        </>
      }
    >
      <div className="space-y-2.5 text-read">
        <p className="text-fg-dim" data-export-promise>
          A layouts file holds the arrangement: the panels and where they are, the charts and their timeframes, the studies, the panel links, the bottom panel, the order book and the market. It never holds an account, an address, a key, a balance or the code of a script (a script goes by its name).
        </p>
        <div>
          <div className="label mb-1">What goes into the file</div>
          <div className="max-h-[180px] space-y-0.5 overflow-y-auto rounded-ctl border border-line bg-ink-900 px-2 py-1.5">
            <Check className="text-fg" textClass="truncate" rowData={{ "export-pick": "screen" }} checked={screenOn} onChange={setScreenOn}>
              <span className="font-semibold text-fg-strong">{screen.name}</span> <span className="text-fg-faint">the screen as it is now</span>
            </Check>
            {list.items.map((item) => (
              <Check key={item.name} className="text-fg" textClass="truncate" rowData={{ "export-pick": item.name }} checked={names.includes(item.name)} onChange={() => toggle(item.name)}>
                <span title={item.name}>{item.name}</span>
              </Check>
            ))}
            {list.items.length === 0 && <div className="text-read text-fg-faint">{list.loaded ? "No saved layouts." : "Loading the saved layouts…"}</div>}
          </div>
        </div>
        <div className="space-y-1.5">
          <Check top className="text-fg" rowData={{ "export-drawings": true }} checked={withDrawings} onChange={setWithDrawings}>
            Include my drawings
            <span className="block text-read text-fg-faint">
              {markets > 0 ? `${drawingCount(drawings)} on ${markets} market${markets === 1 ? "" : "s"} these layouts name.` : "No drawings on the markets these layouts name."} Drawings are price levels and the text of notes. R:R boxes stay out: they carry the risk they are sized by.
            </span>
          </Check>
          {theme && (
            <Check top className="text-fg" rowData={{ "export-theme": true }} checked={withTheme} onChange={setWithTheme}>
              Include the theme
              <span className="block text-read text-fg-faint">{themeSummary(theme)}. A background image does not travel: it is a file of your config folder.</span>
            </Check>
          )}
        </div>
        {error && <ErrorLine message={error} />}
      </div>
    </Modal>
  );
}

// the layouts manager

function Row(props: { name: string; layout: Record<string, unknown>; savedMs: number; onError: (message: string) => void; onClose: () => void; /** the dialog's Esc asks this first: a rename in progress is let go of, and the dialog stays */ escape: { current: (() => boolean) | null } }) {
  const { name } = props;
  const list = savedLayouts.use();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const renamingNow = renaming !== null;
  useEffect(() => {
    if (!renamingNow) return;
    const { escape, onError } = props;
    escape.current = () => {
      setRenaming(null);
      onError("");
      return true;
    };
    return () => {
      escape.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renamingNow]);
  const summary = layoutSummary(props.layout);
  const run = async (what: string, action: () => Promise<unknown>) => {
    setBusy(true);
    props.onError("");
    try {
      await action();
    } catch (e) {
      props.onError(explainError(e));
      toastError(what, e);
    } finally {
      setBusy(false);
    }
  };
  const submitRename = async () => {
    const to = renaming ?? "";
    if (cleanName(to) === name) {
      setRenaming(null);
      return;
    }
    const refused = renameProblem(name, to, list.items);
    if (refused) {
      props.onError(refused);
      return;
    }
    await run("Layout not renamed", async () => {
      await renameSaved(name, to);
      setRenaming(null);
    });
  };
  return (
    <div className="flex items-center gap-3 border-b border-line px-4 py-2" data-manager-row={name}>
      <div className="min-w-0 flex-1">
        {renaming === null ? (
          <div className="truncate text-read font-semibold text-fg-strong" title={name}>
            {name}
          </div>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submitRename();
            }}
          >
            <input
              className="field field-sm text-read"
              autoFocus
              value={renaming}
              maxLength={80}
              aria-label={`New name of ${name}`}
              data-manager-rename-input
              data-esc-own
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setRenaming(event.target.value);
                props.onError("");
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  event.nativeEvent.stopImmediatePropagation();
                  setRenaming(null);
                  props.onError("");
                }
              }}
            />
          </form>
        )}
        <div className="truncate text-read text-fg-dim" title={`${summary} · saved ${new Date(props.savedMs).toLocaleString("en-US")}`}>
          {summary} · saved {when(props.savedMs)}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {renaming === null ? (
          <>
            <button
              type="button"
              className="btn btn-sm btn-strong px-2 text-read"
              disabled={busy}
              data-manager-apply
              title={`Apply "${name}": the screen becomes this layout`}
              onClick={() => {
                props.onClose();
                void applyNamed(name);
              }}
            >
              Apply
            </button>
            <button type="button" className="btn btn-sm px-2 text-read" disabled={busy} data-manager-rename title={`Give "${name}" another name`} onClick={() => setRenaming(name)}>
              Rename
            </button>
            <button type="button" className="btn btn-sm px-2 text-read" disabled={busy} data-manager-duplicate title={`Save a copy of "${name}"`} onClick={() => void run("Layout not copied", () => duplicateSaved(name))}>
              Duplicate
            </button>
            <button type="button" className="btn btn-sm px-2 text-read" disabled={busy} data-manager-export title={`Export "${name}" as a layouts file: the arrangement only, never an account or a balance`} onClick={() => openExport({ screen: false, names: [name], back: true })}>
              Export
            </button>
            <ConfirmButton className="btn-sm px-2 text-read" confirmLabel="Delete it?" title={`Delete "${name}": asks once more`} disabled={busy} onConfirm={() => removeSaved(name)} onError={props.onError}>
              Delete
            </ConfirmButton>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-sm btn-strong px-2 text-read" disabled={busy} data-manager-rename-save onClick={() => void submitRename()}>
              Rename
            </button>
            <button type="button" className="btn btn-sm px-2 text-read" onClick={() => setRenaming(null)}>
              Cancel
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** What importing a file would do, said before it does it: which layouts are new, which replace one that is saved. */
function ImportReview(props: {
  fileName: string;
  read: ImportRead;
  plan: ImportPlan | null;
  busy: boolean;
  withDrawings: boolean;
  withTheme: boolean;
  onDrawings: (on: boolean) => void;
  onTheme: (on: boolean) => void;
  onImport: () => void;
  onCancel: () => void;
}) {
  const { read, plan } = props;
  if (!read.ok) {
    return (
      <div className="space-y-1.5 border-b border-line bg-ink-900 px-4 py-2" data-manager-import-error>
        <ErrorLine message={`${props.fileName}: ${read.error}`} />
        <button type="button" className="btn btn-sm px-2 text-read" onClick={props.onCancel}>
          Dismiss
        </button>
      </div>
    );
  }
  const replaced = plan?.items.filter((item) => item.replaces !== null) ?? [];
  return (
    <div className="space-y-1.5 border-b border-line bg-ink-900 px-4 py-2" data-manager-import-review>
      <div className="text-read text-fg">
        <span className="font-semibold">{props.fileName}</span> holds {read.items.length} layout{read.items.length === 1 ? "" : "s"} that can be imported:
      </div>
      <ul className="space-y-0.5 text-read">
        {plan?.items.map((item) => (
          <li key={item.name} className="flex items-baseline gap-2" data-import-item={item.name}>
            <span className="min-w-0 flex-1 truncate text-fg">{item.name}</span>
            {item.replaces !== null ? <span className="shrink-0 text-amber">replaces the saved layout {item.replaces}</span> : <span className="shrink-0 text-fg-dim">new</span>}
          </li>
        ))}
      </ul>
      {read.skipped.length > 0 && (
        <ul className="space-y-0.5 text-read text-amber" data-import-skipped>
          {read.skipped.map((line) => (
            <li key={line}>left out: {line}</li>
          ))}
        </ul>
      )}
      {read.notes.length > 0 && (
        <ul className="space-y-0.5 text-read text-amber" data-import-notes>
          {read.notes.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      {read.drawings && (
        <Check top className="text-read text-fg" rowData={{ "import-drawings": true }} checked={props.withDrawings} onChange={props.onDrawings}>
          Also add the drawings of the file: {drawingCount(read.drawings)} on {Object.keys(read.drawings).length} market{Object.keys(read.drawings).length === 1 ? "" : "s"} ({Object.keys(read.drawings).slice(0, 6).join(", ")}). They are added to yours; nothing of yours is removed.
          {read.drawingNotes.map((line) => (
            <span key={line} className="block text-amber">
              {line}
            </span>
          ))}
        </Check>
      )}
      {read.theme && (
        <Check top className="text-read text-fg" rowData={{ "import-theme": true }} checked={props.withTheme} onChange={props.onTheme}>
          Also apply the theme of the file: {themeSummary(read.theme)}. It replaces your theme file; the one you have now is kept as kerf-theme.toml.bak.
          {read.themeNotes.map((line) => (
            <span key={line} className="block text-amber">
              {line}
            </span>
          ))}
        </Check>
      )}
      {plan?.problem && <div className="text-read text-ask">{plan.problem}</div>}
      {replaced.length > 0 && !plan?.problem && <div className="text-read text-amber">Importing replaces {replaced.length === 1 ? "one saved layout" : `${replaced.length} saved layouts`} of the same name.</div>}
      <div className="flex gap-2">
        <button type="button" className={cx("btn btn-sm px-2 text-read", replaced.length > 0 ? "btn-ask" : "btn-strong")} disabled={props.busy || Boolean(plan?.problem)} data-manager-import-confirm onClick={props.onImport}>
          {replaced.length > 0 ? `Replace ${replaced.length} and import ${read.items.length}` : `Import ${read.items.length}`}
        </button>
        <button type="button" className="btn btn-sm px-2 text-read" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function Manager(props: { onClose: () => void }) {
  const list = savedLayouts.use();
  const escape = useRef<(() => boolean) | null>(null);
  const current = workspaceCell.use();
  const { ws, dirty } = current;
  // the name the workspace bar shows: a built-in screen that nobody named goes by its own name, and "changed" is said of a named one only
  const name = shownName(current);
  const changed = dirty && current.name !== null;
  const [error, setError] = useState("");
  const [review, setReview] = useState<{ fileName: string; read: ImportRead } | null>(null);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const [withDrawings, setWithDrawings] = useState(false);
  const [withTheme, setWithTheme] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const waiting = pendingImport.use();
  useEffect(() => {
    void loadLayouts();
  }, []);
  // a file picked from the Layouts menu arrives here already read
  useEffect(() => {
    if (!waiting) return;
    setReview(waiting);
    setWithDrawings(false);
    setWithTheme(false);
    pendingImport.set(null);
  }, [waiting]);

  const plan = review?.read.ok ? planImport(review.read.items, list.items) : null;
  const take = async (file: File | undefined) => {
    if (!file) return;
    setError("");
    setWithDrawings(false);
    setWithTheme(false);
    setReview({ fileName: file.name, read: await readImportFile(file) });
  };
  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    void take(event.dataTransfer?.files?.[0]);
  };

  return (
    <Modal
      title="Layouts"
      width={720}
      data={{ "ws-dialog": "manager" }}
      bodyClassName="!p-0"
      onClose={() => {
        // Esc in a rename field lets go of the rename; the dialog stays
        if (escape.current?.()) return;
        props.onClose();
      }}
      footer={
        <>
          <span className="mr-auto min-w-0 truncate text-read text-fg-faint">Or drop a layouts file on the list.</span>
          <button type="button" className="btn" data-manager-export-all disabled={list.items.length === 0} onClick={() => openExport({ screen: false, names: list.items.map((item) => item.name), back: true })} title="Export every saved layout as one layouts file (the arrangement only)">
            Export all
          </button>
          <button type="button" className="btn btn-strong" data-manager-import onClick={() => picker.current?.click()} title="Pick a layouts file (JSON) exported by KERF; you are asked before a layout of the same name is replaced">
            Import…
          </button>
          <input
            ref={picker}
            type="file"
            accept=".json,application/json"
            className="hidden"
            aria-label="Layouts file"
            data-manager-file
            onChange={(event) => {
              void take(event.target.files?.[0]);
              event.target.value = "";
            }}
          />
        </>
      }
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-4 py-2.5 text-read" data-manager-current>
        <span className="label">This workspace</span>
        <span className="num min-w-0 truncate font-semibold text-fg-strong">
          {name ?? "Custom"}
          {name && changed && <span className="font-normal text-fg-faint"> · changed</span>}
        </span>
        <span className="num text-read text-fg-faint">{panelCount(ws) > 0 ? `${panelCount(ws)} panels` : "the fixed page"}</span>
        <span className="flex-1" />
        <button type="button" className="btn btn-sm px-2 text-read" data-manager-save-as onClick={saveWorkspaceAs} title="Save the screen as it is under a name of your own">
          Save As…
        </button>
        <button type="button" className="btn btn-sm px-2 text-read" data-manager-reset onClick={resetWorkspace} title="Back to CLASSIC, the fixed page (asks first); saved layouts stay">
          Reset to factory…
        </button>
      </div>
      {review && (
        <ImportReview
          fileName={review.fileName}
          read={review.read}
          plan={plan}
          busy={busy}
          withDrawings={withDrawings}
          withTheme={withTheme}
          onDrawings={setWithDrawings}
          onTheme={setWithTheme}
          onCancel={() => setReview(null)}
          onImport={() => {
            if (!plan || !review?.read.ok) return;
            const { drawings, theme } = review.read;
            setBusy(true);
            void importLayouts(plan.items)
              .then(async (done) => {
                // what the person ticked after reading what it is: the drawings are added, the theme is applied
                if (withDrawings && drawings) importDrawings(drawings);
                if (withTheme && theme) await applyImportedTheme(theme).catch((e: unknown) => toastError("Theme not applied", e));
                return done;
              })
              .then((done) => {
                setBusy(false);
                if (done.refused.length === 0) setReview(null);
                else setError(done.refused.join("; "));
              });
          }}
        />
      )}
      {error && (
        <div className="px-4 pt-3">
          <ErrorLine message={error} />
        </div>
      )}
      <div
        className={cx("min-h-[120px]", over && "bg-ink-800")}
        data-manager-drop
        onDragOver={(event) => {
          event.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
      >
        <div className="label px-4 py-2">Saved · {list.items.length}</div>
        {list.items.length === 0 && (
          <EmptyState
            name="layouts"
            title={list.loaded ? "No saved layouts yet" : "Loading the saved layouts"}
            hint={list.loaded ? "Save As… keeps the screen under a name. Drop a layouts file here, or use Import…, to add layouts." : undefined}
          />
        )}
        {list.items.map((item) => (
          <Row key={item.name} name={item.name} layout={item.layout} savedMs={item.saved_ms} onError={setError} onClose={props.onClose} escape={escape} />
        ))}
      </div>
    </Modal>
  );
}

/** The dialog that is open now, if any. */
export function WorkspaceDialogs() {
  const open = workspaceDialog.use();
  const close = () => workspaceDialog.set(null);
  if (open === "save") return <SaveAsDialog onClose={close} />;
  if (open === "manager") return <Manager onClose={close} />;
  if (open === "export") return <ExportDialog onClose={() => workspaceDialog.set(exportPick.get().back ? "manager" : null)} />;
  if (open === "reset") return <ResetDialog onClose={close} />;
  return null;
}
