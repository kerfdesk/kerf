// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Panels button of TRADING, next to the layout's (v1.3.1): what is on the desk, with a tick to hide each panel; what is in a window of
// its own, with "put back"; every other panel, one press to add it; Put every window back, Reset this layout, Open my windows at start. A panel is hidden here or by
// the cross of its head, and it comes back from here: nothing a person hides is lost.

import { useEffect, useRef } from "react";
import { applyDeskLayout } from "../../deskRun";
import { cx } from "../../format";
import { openGallery } from "../../deskGuide";
import { galleryGroups, galleryLine } from "../../panelGallery";
import { modesShell } from "../../deskShell";
import { useLabs } from "../../labs";
import { toastError } from "../../toast";
import { addPanel, applyWorkspace, hiddenHere, hiddenPanels, hidePanel, poppedPanels, savedLayouts, showHidden, workspaceCell } from "../../workspace";
import { deskLayoutOfName, maxOpen, panelIds, panelName, panelsOfKind, panelTitle, type PanelKind } from "../../workspaceTree";
import { usePopover, walkMenu } from "../header/usePopover";
import { useInsideWindow } from "../../placeMenu";
import { SANDBOX_POP_TITLE } from "../../popout";
import { useStore } from "../../store";
import { Caret, KIT_BOX, KIT_BTN, KIT_MENU, KIT_ROW, KIT_TILE, KitGroup, KitIcon, KitTrack } from "./menuKit";
import { PanelIcon } from "./panelIcons";
import { PopOutIcon } from "./PanelHead";
import { offerWords } from "../../popMemory";
import { bringBack, dismissOffer, openAtStartPref, openOffered, popOutPanel, putEveryWindowBack, windowsOffer } from "./popWatch";

/** Puts the layout on screen back as it was applied: the desk's own layout, the saved one of that name, or Standard for an arrangement with no name. */
export function resetThisLayout(): Promise<void> | void {
  const { name } = workspaceCell.get();
  const built = deskLayoutOfName(name);
  if (built) return applyDeskLayout(built);
  if (name !== null && savedLayouts.get().items.some((item) => item.name === name)) return applyWorkspace(name);
  return applyDeskLayout("standard");
}

export function PanelsMenu() {
  const pop = usePopover();
  const box = useRef<HTMLDivElement>(null);
  useInsideWindow(pop.open, box);
  const labs = useLabs();
  // on the desk of modes the panels that are pages of Review carry those pages' names (Results, Replay)
  const modes = modesShell();
  const state = workspaceCell.use();
  const { ws } = state;
  const popped = poppedPanels.use();
  const hiddenAll = hiddenPanels.use();
  const atStart = openAtStartPref.use() === "on";
  const offer = windowsOffer.use();
  useEffect(() => {
    if (pop.open) box.current?.querySelector<HTMLElement>("[data-menu-item]")?.focus();
  }, [pop.open]);
  // every hook stands above this line: a desk that has no panel for a moment draws no menu, and the next draw has the same hooks
  const sandbox = useStore((store) => store.hello?.sandbox === true);
  if (ws.root === null) return null;
  const ids = panelIds(ws);
  const here = ids.filter((id) => !popped.includes(id));
  const out = ids.filter((id) => popped.includes(id));
  // the last panel that is on the desk stays, whatever is in windows
  const lone = here.length <= 1;
  // what a person hid on this layout stays in the list of the desk, without its tick: a press shows it again
  const hidden = hiddenHere(state, hiddenAll).filter((entry) => panelsOfKind(ws, entry.kind).length < maxOpen(entry.kind));
  const more: PanelKind[] = galleryGroups(labs)
    .flatMap((group) => group.kinds)
    .filter((kind, index, all) => all.indexOf(kind) === index && panelsOfKind(ws, kind).length < maxOpen(kind) && !hidden.some((entry) => entry.kind === kind));
  const run = (what: () => unknown) => () => {
    pop.setOpen(false);
    Promise.resolve()
      .then(what)
      .catch((error) => toastError("Not applied", error));
  };
  const kindOf = (id: string): PanelKind => ws.panels[id].kind;
  return (
    <div ref={pop.root} className="relative shrink-0">
      <button
        ref={pop.trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={pop.open}
        data-desk-panels-menu
        aria-label={out.length > 0 ? `Panels: ${out.length} in a window of ${out.length === 1 ? "its" : "their"} own` : "Panels"}
        title="Panels: what is on the desk, what is in a window of its own, and every panel you can add"
        className={cx(KIT_BTN, "h-8 gap-2 px-2.5 text-value", pop.open && "border-ink-550 bg-ink-650")}
        onClick={pop.toggle}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="shrink-0 text-fg-dim" fill="none" stroke="currentColor" strokeWidth="1.3">
          <rect x="1.5" y="3.5" width="8" height="8" rx="1.5" />
          <path d="M4.5 3.5v-1a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-2" />
        </svg>
        {/* a narrow strip keeps the picture and the count */}
        <span className="font-semibold text-fg-strong max-[1100px]:hidden">Panels</span>
        {out.length > 0 && (
          <span className="num rounded-[5px] bg-ink-600 px-1 text-caption text-fg" data-desk-panels-out title={`${out.length} in a window of ${out.length === 1 ? "its" : "their"} own`}>
            {out.length}
          </span>
        )}
        <Caret className="shrink-0 text-fg-faint" />
      </button>
      {pop.open && (
        <div
          ref={box}
          role="menu"
          aria-label="Panels"
          data-overlay
          data-desk-menu="panels"
          className={cx(KIT_MENU, "absolute right-0 top-full z-50 mt-2 w-[384px] max-w-[calc(100vw-16px)] overflow-y-auto whitespace-normal")}
          onKeyDown={(event) => walkMenu(event, box.current)}
        >
          <KitGroup first title="On your desk" hint="switch off to hide" data="desk">
            <div className={KIT_BOX}>
              {here.map((id) => {
                const title = panelTitle(ws, id, labs, modes);
                return (
                  <div key={id} className={KIT_ROW} data-panels-row={id}>
                    <KitIcon>
                      <PanelIcon kind={kindOf(id)} />
                    </KitIcon>
                    <span className="grp-name min-w-0 flex-1 truncate">{title}</span>
                    <button
                      type="button"
                      role="menuitem"
                      data-menu-item
                      data-panels-pop={id}
                      disabled={sandbox}
                      aria-label={`Open ${title} in a window of its own`}
                      title={sandbox ? SANDBOX_POP_TITLE : `Open ${title} in a window of its own: move it to another monitor`}
                      className={cx(KIT_BTN, "btn-icon")}
                      // the menu stays open: several panels are hidden, added or moved to windows in one visit
                      onClick={() => popOutPanel(id)}
                    >
                      <PopOutIcon />
                    </button>
                    <button
                      type="button"
                      role="switch"
                      aria-checked="true"
                      data-menu-item
                      data-panels-here={id}
                      disabled={lone}
                      aria-label={`${title}: on the desk`}
                      title={lone ? "The last panel stays: a desk is never empty" : `Hide this panel: ${title} leaves the desk and stays in this list`}
                      className="target-sm flex h-8 shrink-0 cursor-pointer items-center rounded-full px-0.5 focus-visible:-outline-offset-2 disabled:cursor-not-allowed disabled:opacity-45"
                      onClick={() => hidePanel(id, title)}
                    >
                      <KitTrack on />
                    </button>
                  </div>
                );
              })}
              {out.map((id) => {
                const title = panelTitle(ws, id, labs, modes);
                return (
                  <div key={id} className={KIT_ROW} data-panels-row={id}>
                    <KitIcon>
                      <PanelIcon kind={kindOf(id)} />
                    </KitIcon>
                    <span className="min-w-0 flex-1">
                      <span className="grp-name truncate">{title}</span>
                      <span className="grp-hint truncate">in a window of its own</span>
                    </span>
                    <button type="button" role="menuitem" data-menu-item data-panels-out={id} title={`Close the window of ${title} and show it on the desk again, where it was`} className={KIT_BTN} onClick={() => bringBack(id)}>
                      Put back
                    </button>
                  </div>
                );
              })}
              {hidden.map((entry) => (
                <div key={entry.id} className={KIT_ROW} data-panels-row={entry.id}>
                  <KitIcon pale>
                    <PanelIcon kind={entry.kind} />
                  </KitIcon>
                  <span className="min-w-0 flex-1">
                    <span className="grp-name truncate text-fg-dim">{entry.title}</span>
                    <span className="grp-hint truncate">hidden</span>
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked="false"
                    data-menu-item
                    data-panels-hidden={entry.id}
                    aria-label={`${entry.title}: hidden`}
                    title={`Show ${entry.title} on the desk again`}
                    className="target-sm flex h-8 shrink-0 cursor-pointer items-center rounded-full px-0.5 focus-visible:-outline-offset-2"
                    onClick={() => showHidden(entry.id)}
                  >
                    <KitTrack on={false} />
                  </button>
                </div>
              ))}
            </div>
          </KitGroup>
          {more.length > 0 && (
            <KitGroup title="Add a panel" data="add">
              <div className="grid grid-cols-2 gap-2">
                {more.map((kind) => {
                  const title = panelName(kind, labs, modes);
                  return (
                    <button
                      key={kind}
                      type="button"
                      role="menuitem"
                      data-menu-item
                      data-panels-add={kind}
                      title={`Add ${title} to the desk: ${galleryLine(kind, labs)}`}
                      className={cx(KIT_TILE, "h-10 min-w-0 focus-visible:-outline-offset-2")}
                      onClick={() => addPanel(kind)}
                    >
                      <KitIcon>
                        <PanelIcon kind={kind} />
                      </KitIcon>
                      <span className="grp-name min-w-0 flex-1 truncate">{title}</span>
                      <span aria-hidden="true" className="shrink-0 pr-1 text-title leading-none text-bid">
                        +
                      </span>
                    </button>
                  );
                })}
              </div>
              {/* the gallery: every panel with a line on what it is for, found by meaning, dragged onto the screen */}
              <button type="button" role="menuitem" data-menu-item data-desk-add-panel title="Every panel with a line on what it is for: search by meaning, or drag a card onto the desk" className={cx(KIT_BTN, "mt-2 w-full")} onClick={run(() => openGallery(null))}>
                Panel gallery…
              </button>
            </KitGroup>
          )}
          <KitGroup title="Windows" data="windows">
            <div className={KIT_BOX}>
              <button
                type="button"
                role="switch"
                aria-checked={atStart}
                data-menu-item
                data-panels-at-start
                title="When the desk starts, the windows that were open are opened again, each on its monitor, where it stood. A desk in a browser asks first (a browser opens no window without a press)"
                className={cx(KIT_ROW, "target-sm focus-visible:-outline-offset-2")}
                // the menu stays open: a choice, not a command
                onClick={() => openAtStartPref.set(atStart ? "off" : "on")}
              >
                <span className="min-w-0 flex-1">
                  <span className="grp-name truncate">Open my windows at start</span>
                  <span className="grp-hint truncate">each on its monitor</span>
                </span>
                <KitTrack on={atStart} />
              </button>
              {/* a start of the desk in a browser could not open the windows that were open: one press does */}
              {offer && (
                <div className={KIT_ROW} data-panels-offer>
                  <span className="grp-name min-w-0 flex-1 truncate">{offerWords(offer.length)}</span>
                  <button type="button" role="menuitem" data-menu-item data-panels-open-offered title="Open the windows that were open when the desk was last seen, each where it stood" className={KIT_BTN} onClick={run(openOffered)}>
                    Open
                  </button>
                  <button type="button" role="menuitem" data-menu-item data-panels-dismiss-offered title="Leave the panels on the desk" className={KIT_BTN} onClick={() => dismissOffer()}>
                    Not now
                  </button>
                </div>
              )}
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <button type="button" role="menuitem" data-menu-item data-panels-all-back disabled={out.length === 0} title={out.length === 0 ? "No panel is in a window of its own" : "Close every window a panel was opened in: each is in its place on the desk again"} className={KIT_BTN} onClick={run(putEveryWindowBack)}>
                Put every window back
              </button>
              <button type="button" role="menuitem" data-menu-item data-panels-reset title="The layout as it was before you moved, hid or added panels" className={KIT_BTN} onClick={run(resetThisLayout)}>
                Reset this layout
              </button>
            </div>
          </KitGroup>
        </div>
      )}
    </div>
  );
}
