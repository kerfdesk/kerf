// The Layouts menu in the main tab bar: save the page as it is under a name, apply a saved layout,
// replace or remove one, apply one of the layouts that come with the desk, and open the layouts manager
// (rename, duplicate, export, import) and the factory reset. The layouts are kept by the core next to
// the config, so the desk's window, a browser and a pop-out share them.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cx } from "../format";
import { useBindings } from "../hotkeyBindings";
import { layoutsButtonTitle } from "../keyTitles";
import { isLabsPreset, useLabs } from "../labs";
import { hotkeyLetter } from "../hotkeys";
import { applyNamed, applyPreset, closeLayoutsMenu, layoutsMenu, loadLayouts, openExport, pendingImport, readImportFile, removeSaved, saveCurrent, savedLayouts, toggleLayoutsMenu, currentLayout } from "../layoutStore";
import { findSaved, nameProblem, PRESETS, saveProblem } from "../layouts";
import { toastError } from "../toast";
import { applyWorkspace, BUILT_IN, openLayoutsManager, reservedProblem, resetWorkspace, shownName, workspaceCell } from "../workspace";
import { ConfirmDialog, ErrorLine } from "./ui";
import { Caret, MENU_ITEM, MENU_PANEL, menuKey } from "./workspace/menuKit";

/** Runs a request of a confirmation: a refusal is a toast with the core's words, and stays in the dialog too. */
/**
 * What a row of the menu says beside the name: a line short enough to be read whole in the menu's 340 px. The long description
 * (what the workspace has and what it leaves out) is the row's tooltip.
 */
const MENU_BRIEF: Record<string, string> = {
  Classic: "The fixed page with its four tabs",
  Clean: "Chart, order entry, your positions",
  Scalper: "DOM ladder, tape, 1-click size",
  Orderflow: "Footprint, VPVR, CVD, X-Ray",
  Execution: "Smart Maker, one chart, the DOM ladder",
  Pairs: "Pairs / Spread, the order book",
  Review: "Analytics in a taller bottom panel",
};

function guarded(what: string, run: () => Promise<unknown>): () => Promise<unknown> {
  return async () => {
    try {
      await run();
    } catch (error) {
      toastError(what, error);
      throw error;
    }
  };
}

function Popover(props: { anchor: HTMLElement | null }) {
  const list = savedLayouts.use();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [asking, setAsking] = useState<{ kind: "replace" | "remove"; name: string } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);
  const current = workspaceCell.use();
  const labs = useLabs();

  useLayoutEffect(() => {
    const box = props.anchor?.getBoundingClientRect();
    if (box) setAt({ top: box.bottom + 4, right: Math.max(8, window.innerWidth - box.right) });
  }, [props.anchor]);

  // a fresh read of the saved layouts each time the menu opens; the name field is ready for typing
  useEffect(() => {
    void loadLayouts();
  }, []);
  useEffect(() => {
    if (at) field.current?.focus();
  }, [at]);

  useEffect(() => {
    // a click outside closes it; a confirmation opened from it stops its own clicks (ui.tsx)
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!root.current?.contains(target) && !props.anchor?.contains(target)) closeLayoutsMenu();
    };
    // Esc closes it wherever the keyboard is (a confirmation on top of it answers its own Esc first)
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      closeLayoutsMenu();
    };
    window.addEventListener("mousedown", outside);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("mousedown", outside);
      window.removeEventListener("keydown", key, true);
    };
  }, [props.anchor]);
  // gone, however it was closed: the keyboard goes back to the button that opened it, unless it went somewhere else
  useEffect(() => {
    const anchor = props.anchor;
    return () => {
      const now = document.activeElement;
      if (anchor?.isConnected && (!now || now === document.body)) anchor.focus({ preventScroll: true });
    };
  }, [props.anchor]);

  const problem = name.trim() === "" ? null : (reservedProblem(name) ?? saveProblem(name, currentLayout(), list.items));
  const exists = findSaved(list.items, name) !== undefined;

  const submit = async () => {
    const refused = nameProblem(name) ?? reservedProblem(name) ?? saveProblem(name, currentLayout(), list.items);
    if (refused) {
      setError(refused);
      return;
    }
    if (exists) {
      setAsking({ kind: "replace", name: findSaved(list.items, name)!.name });
      return;
    }
    try {
      await saveCurrent(name);
      setName("");
      setError("");
    } catch (e) {
      toastError("Layout not saved", e);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  if (!at) return null;
  return (
    <>
      <div
        ref={root}
        data-overlay
        data-layouts-menu
        role="menu"
        aria-label="Layouts"
        className={cx("pop-in fixed z-[55] flex w-[340px] max-w-[calc(100vw-16px)] flex-col overflow-hidden", MENU_PANEL)}
        style={{ top: at.top, right: at.right, maxHeight: `calc(100vh - ${Math.round(at.top) + 12}px)` }}
        onKeyDown={(event) => {
          if (event.altKey && !event.ctrlKey && !event.shiftKey && hotkeyLetter(event) === "l") {
            event.preventDefault();
            closeLayoutsMenu();
          } else if (!event.altKey && !event.ctrlKey && !event.metaKey) menuKey(root.current, event);
        }}
      >
        <div className="shrink-0 border-b border-line px-3 py-2">
          <div className="label mb-1.5">Save the current layout</div>
          <form
            className="flex items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <input
              ref={field}
              className={cx("field text-read", problem && "field-bad")}
              value={name}
              maxLength={80}
              placeholder="Name"
              aria-label="Layout name"
              title="1 to 40 characters. The same name (letter case aside) replaces that layout."
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setName(event.target.value);
                setError("");
              }}
            />
            <button type="submit" className="btn btn-strong shrink-0 px-2 text-read" title={problem ?? (exists ? "A layout of this name is saved: it asks before replacing it" : "Save the tab, the charts, the panels and the market as they are now")}>
              {exists ? "Replace" : "Save"}
            </button>
          </form>
          {(error || problem) && <div className="mt-1.5">{error ? <ErrorLine message={error} /> : <div className="text-read text-ask">{problem}</div>}</div>}
          <div className="mt-1 text-read text-fg-dim">The workspace and its panels, the charts, bottom panel, market list, order book and market.</div>
        </div>
        <div className="shrink-0 border-b border-line px-1 py-1.5">
          <div className="label px-2 pb-1">Workspaces</div>
          {BUILT_IN.slice(0, 4).map((entry) => {
            const on = shownName(current) === entry.name;
            return (
              <button
                key={entry.name}
                type="button"
                role="menuitem"
                data-workspace-choice={entry.name}
                aria-current={on || undefined}
                className={cx(MENU_ITEM, "items-baseline justify-between gap-3")}
                title={`${entry.name}: ${entry.hint}`}
                onClick={() => {
                  closeLayoutsMenu();
                  void applyWorkspace(entry.name);
                }}
              >
                <span className={cx("shrink-0", on ? "font-semibold text-fg-strong" : "text-fg")}>
                  {on ? "✓ " : ""}
                  {entry.name}
                </span>
                <span className="min-w-0 truncate text-read text-fg-faint">{MENU_BRIEF[entry.name] ?? entry.hint}</span>
              </button>
            );
          })}
        </div>
        <div className="flex min-h-[64px] shrink flex-col border-b border-line px-1 py-1.5">
          <div className="label shrink-0 px-2 pb-1">Saved · {list.items.length}</div>
          {list.items.length === 0 && <div className="px-2 pb-1 text-read text-fg-dim">{list.loaded ? "No saved layouts yet." : "Loading the saved layouts..."}</div>}
          <div className="min-h-0 max-h-[170px] overflow-y-auto">
            {list.items.map((item) => (
              <div key={item.name} className="group flex items-center gap-1 px-1 hover:bg-ink-700" data-layout-row={item.name}>
                <button
                  type="button"
                  role="menuitem"
                  className="min-w-0 flex-1 truncate rounded-ctl px-1 py-1 text-left text-read text-fg focus-visible:-outline-offset-2"
                  title={`Apply "${item.name}" (saved ${new Date(item.saved_ms).toLocaleString("en-US")})`}
                  onClick={() => {
                    closeLayoutsMenu();
                    void applyNamed(item.name);
                  }}
                >
                  {item.name}
                </button>
                <button type="button" role="menuitem" className="btn btn-sm btn-ghost shrink-0 px-1.5 text-read" title={`Replace "${item.name}" with the page as it is now`} onClick={() => setAsking({ kind: "replace", name: item.name })}>
                  Replace
                </button>
                <button type="button" role="menuitem" className="btn btn-sm btn-ghost shrink-0 px-1.5 text-read" title={`Remove "${item.name}"`} onClick={() => setAsking({ kind: "remove", name: item.name })}>
                  Remove
                </button>
              </div>
            ))}
          </div>
        </div>
        <div className="shrink-0 border-b border-line px-1 py-1.5">
          <div className="label px-2 pb-1">Built in</div>
          {PRESETS.filter((preset) => labs || !isLabsPreset(preset.id)).map((preset) => (
            <button
              key={preset.id}
              type="button"
              role="menuitem"
              data-layout-preset={preset.id}
              className={cx(MENU_ITEM, "items-baseline justify-between gap-3")}
              title={preset.hint}
              onClick={() => {
                closeLayoutsMenu();
                applyPreset(preset);
              }}
            >
              <span className="text-fg">{preset.name}</span>
              <span className="min-w-0 truncate text-read text-fg-faint">{MENU_BRIEF[preset.name] ?? preset.hint}</span>
            </button>
          ))}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-2 py-1.5">
          <button
            type="button"
            role="menuitem"
            className="btn btn-sm px-2 text-read"
            data-layouts-export
            title="Make a layouts file of this screen or of saved layouts, to keep or to post: the arrangement only, never an account or a balance"
            onClick={() => {
              closeLayoutsMenu();
              openExport({ screen: true, names: [] });
            }}
          >
            Export layouts...
          </button>
          <button type="button" role="menuitem" className="btn btn-sm px-2 text-read" data-layouts-import title="Read a layouts file (JSON) from KERF: you see what is in it before anything is saved" onClick={() => picker.current?.click()}>
            Import layouts...
          </button>
          <input
            ref={picker}
            type="file"
            accept=".json,application/json"
            className="hidden"
            aria-label="Layouts file"
            data-layouts-file
            tabIndex={-1}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (!file) return;
              void readImportFile(file).then((read) => {
                pendingImport.set({ fileName: file.name, read });
                closeLayoutsMenu();
                openLayoutsManager();
              });
            }}
          />
        </div>
        <div className="flex shrink-0 items-center gap-1.5 px-2 py-1.5">
          <button
            type="button"
            role="menuitem"
            className="btn btn-sm px-2 text-read"
            data-layouts-manage
            title="Rename, duplicate, delete, export and import layouts"
            onClick={() => {
              closeLayoutsMenu();
              openLayoutsManager();
            }}
          >
            Manage layouts...
          </button>
          <button
            type="button"
            role="menuitem"
            className="btn btn-sm px-2 text-read"
            data-layouts-reset
            title="Back to CLASSIC, the fixed page (asks first); saved layouts stay"
            onClick={() => {
              closeLayoutsMenu();
              resetWorkspace();
            }}
          >
            Reset to factory...
          </button>
        </div>
      </div>
      {asking?.kind === "replace" && (
        <ConfirmDialog
          title="Replace layout"
          confirmLabel="Replace"
          onClose={() => setAsking(null)}
          onConfirm={guarded("Layout not saved", async () => {
            await saveCurrent(asking.name);
            setName("");
          })}
        >
          <p>
            The layout <span className="font-semibold text-fg">{asking.name}</span> is saved already. Replace it with the page as it is now: the main tab, the charts, the bottom panel, the market list, the order book and the market on screen.
          </p>
        </ConfirmDialog>
      )}
      {asking?.kind === "remove" && (
        <ConfirmDialog title="Remove layout" confirmLabel="Remove" danger onClose={() => setAsking(null)} onConfirm={guarded("Layout not removed", () => removeSaved(asking.name))}>
          <p>
            Remove the layout <span className="font-semibold text-fg">{asking.name}</span>? The desk forgets it; the page stays as it is.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}

/** The button of the tab bar and the menu under it. */
export function LayoutsMenu() {
  const open = layoutsMenu.use();
  const button = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const bindings = useBindings();
  useEffect(() => setAnchor(button.current), []);
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        data-layouts-button
        className={cx("btn btn-sm px-2 text-read", open && "btn-strong")}
        title={layoutsButtonTitle(bindings)}
        onClick={toggleLayoutsMenu}
      >
        Layouts
        <Caret />
      </button>
      {open && createPortal(<Popover anchor={anchor} />, document.body)}
    </>
  );
}
