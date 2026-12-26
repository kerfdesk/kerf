// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Layout button of TRADING (owner 21.12, v130/design/live-layout.png): "▦ Layout Standard ▾" at the right of the market's line (MarketStrip.tsx),
// naming the layout on screen. Its menu (v1.3.1, owner 23.12: what is pressed is seen): Choose a layout, a card for each layout of the desk, for
// Classic and for each saved one, with a small picture of its tree; the one on screen has a green frame and "On now", the others a "Use" button;
// Save layout as and the manager as two buttons. Screen: the density as three segments and the focus mode with its key and a switch. The foot
// says that Ctrl K finds all of it too. Panels are the Panels button's, beside this one (Add a panel, the gallery).

import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { useDensity } from "../../density";
import { applyDeskLayout, enterClassicDesk, setDeskDensity } from "../../deskRun";
import { deskFocus } from "../../deskShell";
import { cx } from "../../format";
import { keyOf } from "../../hotkeyCatalog";
import { useBindings } from "../../hotkeyBindings";
import { schemaBoxes, schemaTone } from "../../layoutSchema";
import { toastError } from "../../toast";
import { applyWorkspace, openLayoutsManager, saveWorkspaceAs, savedLayouts, workspaceCell } from "../../workspace";
import { DESK_LAYOUT_IDS, deskLayoutOfName, deskWorkspace, freeFromClassic, viewportClass, type DeskLayoutId, type Workspace } from "../../workspaceTree";
import { usePopover, walkMenu } from "../header/usePopover";
import { useInsideWindow } from "../../placeMenu";
import { Caret, KIT_BOX, KIT_BTN, KIT_MENU, KIT_ROW, KIT_TILE, KitGroup, KitTrack } from "../workspace/menuKit";
import { PanelsMenu } from "../workspace/PanelsMenu";

export const LAYOUT_LABELS: Record<DeskLayoutId, { label: string; hint: string }> = {
  standard: { label: "Standard", hint: "Chart, book and order; positions and orders below" },
  clean: { label: "Clean", hint: "Only the chart and Order; the rest is in Panels" },
  scalper: { label: "Scalper", hint: "A large DOM ladder, the tape under it, 1-click size at hand" },
  orderflow: { label: "Orderflow", hint: "Chart with CVD, Footprint and volume profile; DOM and X-Ray beside it" },
};

const TONE_CLASS: Record<ReturnType<typeof schemaTone>, string> = {
  chart: "fill-ink-600",
  book: "fill-bid/45",
  ticket: "fill-lime/80",
  strip: "fill-ink-700",
  other: "fill-ink-500",
};

/** The picture of a layout: its boxes in 56 x 36. */
function Schema(props: { ws: Workspace }) {
  const boxes = useMemo(() => schemaBoxes(props.ws, 52, 32, 2), [props.ws]);
  return (
    <svg width="56" height="36" viewBox="0 0 56 36" aria-hidden="true" className="shrink-0 rounded-[4px] bg-ink-900" data-layout-schema>
      {boxes.map((box, index) => (
        <rect key={index} x={box.x + 2} y={box.y + 2} width={box.w} height={box.h} rx="1.5" className={TONE_CLASS[schemaTone(box.kind)]} />
      ))}
    </svg>
  );
}

/** A layout to choose: its picture, its name and a line on it; the one on screen has a green frame and says "On now", the others a "Use" button. */
function Card(props: { onClick: () => void; title: string; hint?: string; lead?: ReactNode; on: boolean; data?: Record<string, string> }) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={props.on}
      data-menu-item
      // the one on screen is green (`grp-on`: the look's own "on now"; said again as utilities, which a tile's own frame does not override)
      className={cx(KIT_TILE, "min-h-[52px] gap-3 px-2.5 py-2 focus-visible:-outline-offset-2", props.on && "grp-on border-bid bg-bid/[0.12] hover:border-bid hover:bg-bid/[0.12]")}
      onClick={props.onClick}
      {...props.data}
    >
      {props.lead}
      <span className="min-w-0 flex-1">
        <span className="grp-name truncate font-semibold">{props.title}</span>
        {props.hint && <span className="grp-hint">{props.hint}</span>}
      </span>
      {props.on ? (
        <span className="tag-on" data-layout-on>
          On now
        </span>
      ) : (
        <span className={cx(KIT_BTN, "pointer-events-none")} aria-hidden="true">
          Use
        </span>
      )}
    </button>
  );
}

/** The button and its menu. Only on TRADING (MarketStrip). */
export function LayoutMenu() {
  const pop = usePopover();
  const box = useRef<HTMLDivElement>(null);
  useInsideWindow(pop.open, box);
  const state = workspaceCell.use();
  const saved = savedLayouts.use();
  const density = useDensity();
  const bindings = useBindings();
  const focusKey = keyOf(bindings, "focus_mode");
  const findKey = keyOf(bindings, "palette");
  const on = state.dirty ? null : deskLayoutOfName(state.name);
  const savedOn = !state.dirty && !on && saved.items.some((item) => item.name === state.name) ? state.name : null;
  const name = on ? LAYOUT_LABELS[on].label : savedOn ?? (state.ws.root === null ? "Classic" : "Custom");
  const size = typeof window === "undefined" ? "large" : viewportClass(window.innerHeight);
  useEffect(() => {
    if (pop.open) box.current?.querySelector<HTMLElement>("[data-menu-item]")?.focus();
  }, [pop.open]);
  const pick = (run: () => unknown) => () => {
    pop.setOpen(false);
    Promise.resolve(run()).catch((error) => toastError("Not applied", error));
  };
  return (
    <>
    <div ref={pop.root} className="relative shrink-0">
      <button
        ref={pop.trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={pop.open}
        aria-label={`Layout: ${name}`}
        data-desk-layout-menu
        data-desk-layout={on ?? ""}
        className={cx(KIT_BTN, "h-8 gap-2 px-2.5 text-value", pop.open && "border-ink-550 bg-ink-650")}
        onClick={pop.toggle}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="shrink-0 text-fg-dim" fill="none" stroke="currentColor" strokeWidth="1.3">
          <rect x="1.5" y="1.5" width="11" height="11" rx="2" />
          <path d="M5.5 1.5v11M5.5 7h7" />
        </svg>
        <span className="text-fg-dim max-[1100px]:hidden">Layout</span>
        <span className="max-w-[120px] truncate font-semibold text-fg-strong" data-desk-layout-name>
          {name}
        </span>
        <Caret className="shrink-0 text-fg-faint" />
      </button>
      {pop.open && (
        <div
          ref={box}
          role="menu"
          aria-label="Layout"
          data-overlay
          data-desk-menu="layout"
          className={cx(KIT_MENU, "absolute right-0 top-full z-50 mt-2 w-[400px] max-w-[calc(100vw-16px)] overflow-y-auto whitespace-normal")}
          onKeyDown={(event) => walkMenu(event, box.current)}
        >
          <KitGroup first title="Choose a layout" data="layout">
            <div className="flex flex-col gap-2">
              {DESK_LAYOUT_IDS.map((id) => (
                <Card key={id} on={on === id} title={LAYOUT_LABELS[id].label} hint={LAYOUT_LABELS[id].hint} lead={<Schema ws={deskWorkspace(id, size)} />} data={{ "data-desk-layout-item": id }} onClick={pick(() => applyDeskLayout(id))} />
              ))}
              <Card on={false} title="Classic (1.2.3)" hint="The fixed page of 1.2.3 with its four tabs" lead={<Schema ws={freeFromClassic()} />} data={{ "data-desk-layout-item": "classic" }} onClick={pick(enterClassicDesk)} />
              {saved.items.map((item) => (
                <Card key={item.name} on={savedOn === item.name} title={item.name} hint="Saved by you, kept on this machine" data={{ "data-desk-layout-saved": item.name }} onClick={pick(() => applyWorkspace(item.name))} />
              ))}
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <button type="button" role="menuitem" data-menu-item data-desk-layout-save title="Save layout as… your own, kept on this machine" className={KIT_BTN} onClick={pick(saveWorkspaceAs)}>
                Save layout as…
              </button>
              <button type="button" role="menuitem" data-menu-item data-desk-layouts-manager title="Rename, replace and remove the layouts you saved" className={KIT_BTN} onClick={pick(openLayoutsManager)}>
                Layouts manager…
              </button>
            </div>
          </KitGroup>
          <KitGroup title="Screen" data="screen">
            <div className={KIT_BOX}>
              <div className={KIT_ROW} data-desk-density-row>
                <span className="grp-name min-w-0 flex-1">Density</span>
                <div className="seg-group shrink-0 grid-flow-col" role="radiogroup" aria-label="Density">
                  {(["compact", "comfortable", "large"] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={density === value}
                      data-menu-item
                      data-desk-density={value}
                      className={cx("seg px-2.5 focus-visible:-outline-offset-2", density === value && "seg-on")}
                      onClick={pick(() => setDeskDensity(value))}
                    >
                      {value === "compact" ? "Compact" : value === "comfortable" ? "Comfortable" : "Large"}
                    </button>
                  ))}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked="false"
                data-menu-item
                data-desk-focus
                title="Chart, book and order take the whole window; the same key or Esc brings the desk back"
                className={cx(KIT_ROW, "target-sm focus-visible:-outline-offset-2")}
                onClick={pick(() => deskFocus.set(true))}
              >
                <span className="min-w-0 flex-1">
                  <span className="grp-name truncate">Focus mode</span>
                  <span className="grp-hint truncate">Chart, book and order take the whole window</span>
                </span>
                {focusKey && <kbd className="kbd shrink-0">{focusKey}</kbd>}
                <KitTrack on={false} />
              </button>
            </div>
          </KitGroup>
          <div className="mt-3 flex items-center gap-2 px-1 text-read text-fg-dim" data-desk-layout-foot>
            <kbd className="kbd">{findKey ? findKey.replace("+", " ") : "Ctrl K"}</kbd>
            finds any panel, layout or action
          </div>
        </div>
      )}
    </div>
    <PanelsMenu />
    </>
  );
}
