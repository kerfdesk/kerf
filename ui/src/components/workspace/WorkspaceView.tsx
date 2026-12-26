// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The screen of a workspace: every stack of panels drawn at its own rectangle (one flat list, so a panel
// keeps its place in the page while the tree around it changes), the dividers between them, a panel
// dragged by its header or its tab with the places it can land drawn while it goes, and the maximised
// panel over the rest. The rectangles come from workspaceLayout.ts; what a drag or a resize does to
// the tree is workspaceTree.ts. A divider that is dragged moves the rectangles it touches straight in
// the DOM and commits the sizes when it is let go, so a resize never renders a panel.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { cx } from "../../format";
import { dropProbe, focusedPanel, hiddenNotice, hideByCross, poppedPanels, setWorkspace, stackAreas, undoHide, workspaceCell } from "../../workspace";
import { PANEL_MIN, boundaryRange, foldable, layoutOf, panelFits, panelMins, previewRect, screenEdge, screenPreview, setLeanGap, shareAt, stackAt, zoneOf, type DividerBox, type FixedOf, type Geometry, type Rect } from "../../workspaceLayout";
import { useDesk } from "../../deskShell";
import { stripCanFold, stripFoldedPx, useStripFolded } from "../../stripFold";
import {
  activate,
  closePanel,
  evenPair,
  findNode,
  movePanel,
  panelCount,
  panelIds,
  panelTitle,
  PANEL_HINTS,
  liftSizes,
  setBoundary,
  setSizes,
  shownTree,
  stackById,
  stackOf,
  stacks,
  toggleMaximise,
  type Drop,
  type PanelKind,
  type StackNode,
  type Workspace,
} from "../../workspaceTree";
import { useStore } from "../../store";
import { useThemeVersion } from "../../theme/useTheme.ts";
import { panelHintFor, useLabs } from "../../labs";
import { SANDBOX_POP_TITLE } from "../../popout";
import { PanelBoundary } from "../PanelBoundary";
import { helpOfKind } from "../../helpCards";
import { HelpDot } from "../HelpDot";
import { AddToGroup } from "../desk/PanelGallery";
import { PanelKindContext } from "../../panelKind";
import { PanelBody } from "./panels";
import { HEAD_CONTROLS, PANEL_HEAD_PX, PanelHead, PanelHeadSlotContext, type PanelHeadSlot, type PanelWindowActions } from "./PanelHead";
import { offerWords } from "../../popMemory";
import { bringBack, dismissOffer, openOffered, popOutPanel, putEveryWindowBack, releaseMissing, restoreWindows, windowsOffer } from "./popWatch";

/** A panel being dragged: where the pointer is in the screen, and where it would land. */
interface PanelDrag {
  panelId: string;
  x: number;
  y: number;
  drop: Drop | null;
  preview: Rect | null;
}

const DRAG_START_PX = 5;

const NONE_AWAY: readonly string[] = [];

const ZONE_WORDS: Record<string, string> = { center: "Join as a tab", left: "Split to the left", right: "Split to the right", top: "Split above", bottom: "Split below" };

/** The body of a panel that is in a window of its own. */
function PopPlaceholder(props: { id: string; title: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center" data-ws-popped={props.id}>
      <span className="text-read text-fg-dim">
        <span className="font-semibold text-fg">{props.title}</span> is in a window of its own.
      </span>
      <span className="text-read text-fg-faint">Closing that window brings it back here.</span>
      <button type="button" className="btn px-2 text-read" data-ws-bring-back={props.id} onClick={() => bringBack(props.id)} title={`Close the window of ${props.title} and show it here again`}>
        Popped out - bring back
      </button>
    </div>
  );
}

/** The body of a panel whose frame is too small for what it shows: it says so, and how to give it room, instead of drawing a cut screen. */
function TooSmall(props: { id: string; kind: PanelKind; title: string }) {
  const want = PANEL_MIN[props.kind];
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1 overflow-hidden px-2 text-center" data-ws-too-small={props.id}>
      <span className="text-read text-fg-dim">
        <span className="font-semibold text-fg">{props.title}</span> needs more room
      </span>
      <button type="button" className="btn btn-sm px-2 text-read" title={`${props.title} needs about ${want.w} x ${want.h} px to draw: drag a divider, or maximise the panel (double-click its header)`} onClick={() => setWorkspace(toggleMaximise(workspaceCell.get().ws, props.id))}>
        Maximise
      </button>
    </div>
  );
}

/** What a panel shows, kept apart from the frame so that a frame that moves does not draw it again. */
/** The panels whose own top row carries their "?" (the chart's row, the book's, the strip's; the ticket's Cost estimate). */
const OWN_HELP: ReadonlySet<PanelKind> = new Set(["chart", "footprint", "dom", "positions", "order"]);

const BodyHost = memo(function BodyHost(props: { kind: PanelKind; id: string; title: string }) {
  return (
    <PanelBoundary key={`${props.kind}:${props.id}`} name={props.title}>
      <PanelKindContext.Provider value={props.kind}>
        <PanelBody kind={props.kind} id={props.id} />
      </PanelKindContext.Provider>
    </PanelBoundary>
  );
});

interface FrameActions {
  beginDrag(event: ReactPointerEvent, panelId: string): void;
}

interface FrameProps {
  ws: Workspace;
  stack: StackNode;
  rect: Rect;
  hidden: boolean;
  full: boolean;
  focused: boolean;
  popped: readonly string[];
  actions: FrameActions;
  register(id: string, element: HTMLElement | null): void;
}

/** The head of a panel of the new desk, px: its tabs on the left, "?" and the three window buttons on the right (PanelHead.tsx). */
export const LEAN_HEAD_PX = PANEL_HEAD_PX;

/**
 * The panels whose own controls are the whole head of the new desk: the chart's timeframes and tools, the book's views, the strip's tabs say what the
 * panel is, so the head writes no name beside them. In a box of several panels the head is the row of their tabs, and these keep their row under it.
 */
const OWN_HEAD: ReadonlySet<PanelKind> = new Set(["chart", "footprint", "dom", "positions"]);

/** The panels that are as tall as their room, whatever it is: a scrollbar of theirs is a grey strip beside the candles (owner 23.12). What is long in them scrolls inside itself. */
const NEVER_SCROLLS: ReadonlySet<PanelKind> = new Set(["chart", "footprint", "dom"]);

/** The slot of such a head: the panel's row fills it, and the head draws the line under it, the surface and the edge. */
const OWN_HEAD_SLOT = "flex min-w-0 flex-1 items-stretch overflow-hidden [&>*]:!h-full [&>*]:min-w-0 [&>*]:flex-1 [&>*]:!border-b-0 [&>*]:!bg-transparent [&>*]:!pl-0";

/** Under this width a head shows no extras (`data-head-extra` of a panel's controls, the "+" of the box). */
const NARROW_HEAD_PX = 440;

function StackFrame(props: FrameProps) {
  const { ws, stack, rect } = props;
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const active = stack.active;
  const kind = ws.panels[active].kind;
  const labs = useLabs();
  // v1.3.1: on the new desk every panel has its head all the time (v1.3 showed it only while the panels were being arranged)
  const lean = useDesk().shell === "modes";
  const title = panelTitle(ws, active, labs, lean);
  const lone = panelCount(ws) <= 1;
  const maximised = ws.maximised === active;
  const popped = props.popped.includes(active);
  const ref = useCallback((element: HTMLElement | null) => props.register(stack.id, element), [props.register, stack.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const tooSmall = !popped && !props.full && !(kind === "positions" && rect.h <= stripFoldedPx(lean) + 1) && !panelFits(kind, rect.w, rect.h);
  // the panel's own controls go into the head of the frame (<PanelHeadContent>): where they land, and whether the panel has any
  const [slotNode, setSlotNode] = useState<HTMLElement | null>(null);
  const [claims, setClaims] = useState(0);
  const claim = useCallback((on: boolean) => setClaims((count) => Math.max(0, count + (on ? 1 : -1))), []);
  const slot = useMemo<PanelHeadSlot>(() => ({ node: slotNode, claim }), [slotNode, claim]);
  const own = lean && OWN_HEAD.has(kind);
  // one panel in the box, drawn whole, with a row of its own: that row is the head (a further chart is a cell with none, a panel in a window has no body here)
  const bare = own && claims > 0 && stack.panels.length < 2;
  const slotNow = lean && !(own && stack.panels.length > 1) ? slot : null;

  // a narrow head keeps the name, the panel's switch and the window buttons: what is said elsewhere too (a market's name, "+") gives way
  const narrow = rect.w < NARROW_HEAD_PX;

  const act = (change: Workspace) => setWorkspace(change);
  const maximise = () => act(toggleMaximise(workspaceCell.get().ws, active));
  // a press in the panel's own row, off its controls, is a press on the head: it moves the panel, and twice it fills the screen. (The row is drawn in the
  // head and written in the panel: React hands its events to the body)
  const inOwnRow = (event: React.MouseEvent): boolean => {
    const target = event.target as HTMLElement;
    return bare && slotNode !== null && slotNode.contains(target) && !target.closest(HEAD_CONTROLS);
  };

  const windowActions: PanelWindowActions = {
    title,
    pop: {
      out: popped,
      onPress: () => (popped ? bringBack(active) : popOutPanel(active)),
      // the website's demo has no second window: the button stays in its place and its tooltip says why
      unavailable: sandbox ? SANDBOX_POP_TITLE : undefined,
    },
    maximise: {
      on: maximised,
      onPress: maximise,
      hint: maximised ? `Restore ${title} to its place (Esc, when the execution hotkeys are off, or double-click the header)` : `Maximise ${title}: it fills the workspace (double-click the header)`,
    },
    hide: {
      word: lean ? "Hide" : "Close",
      onPress: () => (lean ? hideByCross(active, title) : act(closePanel(workspaceCell.get().ws, active))),
      unavailable: lone ? (lean ? "The last panel stays: a desk is never empty" : "The last panel stays: a workspace is never empty") : undefined,
      hint: lean ? undefined : `Close ${title} (Add Panel brings it back)`,
    },
  };

  return (
    <section
      ref={ref}
      className={cx("panel absolute flex flex-col overflow-hidden", props.focused && !lean && "border-ink-600")}
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h, display: props.hidden ? "none" : undefined, zIndex: props.full ? 25 : 1 }}
      data-ws-frame={stack.id}
      data-ws-lean={lean ? "" : undefined}
      data-ws-head={lean ? (bare ? "own" : "frame") : undefined}
      data-ws-focused={props.focused ? "" : undefined}
      data-panel-kind={kind}
      data-panel-id={active}
      data-ws-maximised={props.full ? "" : undefined}
      aria-label={title}
      onPointerDownCapture={() => focusedPanel.set(active)}
      onFocusCapture={() => focusedPanel.set(active)}
    >
      <PanelHead
        {...windowActions}
        dense={!lean}
        bare={bare}
        hint="Drag the header to move the panel; double-click it to maximise"
        tabs={stack.panels.map((id) => {
          const label = panelTitle(ws, id, labs, lean);
          return {
            id,
            label,
            title: `${label}: ${panelHintFor(ws.panels[id].kind, PANEL_HINTS[ws.panels[id].kind], labs)}${stack.panels.length > 1 ? " (drag the tab to move it to another panel)" : ""}`,
            mark: props.popped.includes(id) ? (
              <span className="shrink-0 text-fg-faint" aria-hidden="true">
                ↗
              </span>
            ) : undefined,
          };
        })}
        active={active}
        onTab={(id) => act(activate(workspaceCell.get().ws, id))}
        onTabGrab={props.actions.beginDrag}
        onGrab={(event) => props.actions.beginDrag(event, active)}
        onDouble={maximise}
        help={lean && !bare && (claims > 0 || !OWN_HELP.has(kind)) ? <HelpDot id={helpOfKind(kind, labs, lean)} /> : undefined}
      >
        {/* "+" adds a tab to a group of tabs; one panel in a frame has its name alone (the Panels menu adds a panel, a head dropped on a panel makes a group) */}
        {lean && !narrow && stack.panels.length > 1 && <AddToGroup near={active} className="mx-1 self-center" />}
        {lean && <div ref={setSlotNode} className={bare ? OWN_HEAD_SLOT : cx("flex min-w-0 shrink items-center gap-2 overflow-hidden pl-1", narrow && "[&_[data-head-extra]]:hidden")} data-panel-head-slot />}
      </PanelHead>
      <div
        className={cx("relative min-h-0 flex-1", lean && NEVER_SCROLLS.has(kind) ? "overflow-hidden" : "overflow-auto")}
        data-ws-body
        data-ws-body-kind={kind}
        onPointerDown={(event) => {
          if (inOwnRow(event)) props.actions.beginDrag(event, active);
        }}
        onDoubleClick={(event) => {
          if (inOwnRow(event)) maximise();
        }}
      >
        <PanelHeadSlotContext.Provider value={slotNow}>
          {popped ? <PopPlaceholder id={active} title={title} /> : tooSmall ? <TooSmall id={active} kind={kind} title={title} /> : <BodyHost kind={kind} id={active} title={title} />}
        </PanelHeadSlotContext.Provider>
      </div>
      {/* The frame once more, over all the panel paints. The stylesheet draws it as this section's outline (src/index.css, `[data-ws-lean]`), and a browser
          paints an outline under the section's own layers: the head and a body that scrolls covered its top edge and its top corners. This line takes the
          outline as it is (its colour with the focus or a theme's border, its style, its width) and stands on the same pixels, one inside its own edge. */}
      {lean && <span aria-hidden="true" className="pointer-events-none absolute inset-0 z-20 rounded-card" style={{ outline: "inherit", outlineOffset: -1 }} data-ws-frame-line />}
    </section>
  );
}

/** The desk when every panel of it is in a window of its own: it says so, and one button brings them all back. */
function EveryPanelAway(props: { count: number }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-center" data-ws-all-away>
      <span className="text-read text-fg-dim">{props.count === 1 ? "The panel of this desk is in a window of its own." : `All ${props.count} panels of this desk are in windows of their own.`}</span>
      <button type="button" className="btn px-3 text-read" data-ws-all-back onClick={() => putEveryWindowBack()} title="Close the windows and show their panels here again, each where it was">
        Put every window back
      </button>
    </div>
  );
}

/** "... panel hidden · Undo": for a few seconds after a panel was hidden, at the foot of the desk. Hiding a panel is not closing a position, and the words say panel. */
const HIDDEN_NOTE_MS = 8000;

function HiddenNote() {
  const notice = hiddenNotice.use();
  const { ws } = workspaceCell.use();
  // the screen went on to something else: there is nothing left to undo
  const stale = notice !== null && ws !== notice.after;
  useEffect(() => {
    if (!notice) return;
    if (stale) {
      hiddenNotice.set(null);
      return;
    }
    const timer = window.setTimeout(() => hiddenNotice.set(null), HIDDEN_NOTE_MS);
    return () => window.clearTimeout(timer);
  }, [notice, stale]);
  if (!notice || stale) return null;
  return (
    <div role="status" className={NOTE} data-ws-hidden-note>
      <span>{notice.title} panel hidden</span>
      <button type="button" className="btn btn-sm px-2 text-read" data-ws-undo title={`Put ${notice.title} back where it was`} onClick={() => undoHide()}>
        Undo
      </button>
    </div>
  );
}

/** A note at the foot of the desk: one line and its button, over the panels and under the menus. */
const NOTE = "pointer-events-auto flex items-center gap-3 whitespace-nowrap rounded-card border border-line-strong bg-elevated py-1.5 pl-3 pr-1.5 text-read text-fg shadow-[0_12px_32px_rgba(var(--k-shadow),0.55)]";

/**
 * "3 windows were open · Open": a desk in a browser cannot open a window by itself, so a start of it offers the windows that were open
 * when it was last seen and waits for a press. It stays until it is answered; the Panels menu has the same row.
 */
function WindowsOffer() {
  const offer = windowsOffer.use();
  if (!offer) return null;
  const names = offer.map((entry) => entry.title).join(", ");
  return (
    <div role="status" className={NOTE} data-ws-windows-offer={offer.length}>
      <span title={names}>{offerWords(offer.length)}</span>
      <span className="flex items-center gap-1">
        <button type="button" className="btn btn-sm px-2 text-read" data-ws-open-windows title={`Open ${names} again, each where it stood`} onClick={() => openOffered()}>
          Open
        </button>
        <button type="button" className="btn btn-ghost btn-sm px-2 text-read text-fg-dim" data-ws-dismiss-windows title="Leave the panels on the desk" onClick={() => dismissOffer()}>
          Not now
        </button>
      </span>
    </div>
  );
}

// the dividers

function Divider(props: { box: DividerBox; /** the share of the first of the two panels, in percent */ value: number; register(key: string, element: HTMLElement | null): void; onDown(event: ReactPointerEvent, box: DividerBox): void; onKey(event: ReactKeyboardEvent, box: DividerBox): void; onDouble(box: DividerBox): void }) {
  const { box } = props;
  const key = `${box.splitId}:${box.index}`;
  const row = box.dir === "row";
  return (
    <div
      ref={(element) => props.register(key, element)}
      role="separator"
      tabIndex={0}
      aria-orientation={row ? "vertical" : "horizontal"}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={props.value}
      aria-label={row ? "Resize the panels on either side (arrow keys; double-click evens them)" : "Resize the panels above and below (arrow keys; double-click evens them)"}
      title="Drag to resize; double-click to even the two sides"
      data-ws-divider={key}
      data-dir={box.dir}
      className={cx("group absolute z-20 outline-none", row ? "cursor-col-resize before:absolute before:-inset-x-[3px] before:inset-y-0 before:content-['']" : "cursor-row-resize before:absolute before:-inset-y-[3px] before:inset-x-0 before:content-['']")}
      style={{ left: box.rect.x, top: box.rect.y, width: box.rect.w, height: box.rect.h, touchAction: "none" }}
      onPointerDown={(event) => props.onDown(event, box)}
      onKeyDown={(event) => props.onKey(event, box)}
      onDoubleClick={() => props.onDouble(box)}
    >
      {/* under the pointer (and with the keyboard on it, and while it is dragged) the boundary shows its line and a handle in the middle of it */}
      <span className={cx("pointer-events-none absolute bg-transparent group-hover:bg-ink-600 group-focus-visible:bg-fg-faint group-data-[active]:bg-fg-faint", row ? "inset-y-0 left-1/2 w-[2px] -translate-x-1/2" : "inset-x-0 top-1/2 h-[2px] -translate-y-1/2")} />
      <span
        className={cx(
          "pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-fg-dim opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 group-data-[active]:opacity-100 motion-safe:transition-opacity motion-safe:duration-150",
          row ? "h-9 max-h-[60%] w-1" : "h-1 w-9 max-w-[60%]",
        )}
        data-ws-divider-handle
      />
    </div>
  );
}

// the screen

export function WorkspaceView() {
  const { ws } = workspaceCell.use();
  const labs = useLabs();
  const popped = poppedPanels.use();
  const focus = focusedPanel.use();
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [drag, setDrag] = useState<PanelDrag | null>(null);
  const frames = useRef(new Map<string, HTMLElement>());
  const bars = useRef(new Map<string, HTMLElement>());

  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const read = () => setSize((was) => (was.w === element.clientWidth && was.h === element.clientHeight ? was : { w: element.clientWidth, h: element.clientHeight }));
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // the gap between panels is the theme's (a theme change lays the panels out again)
  const themeVersion = useThemeVersion();
  const lean = useDesk().shell === "modes";
  setLeanGap(lean);
  // v1.3.1: on the new desk a panel that is in a window of its own leaves its place to its neighbours. What is drawn is the tree without
  // such panels (`view`); the tree itself (`ws`) keeps them where they were, so a panel that comes back has its place and its size
  const shown = useMemo(() => shownTree(ws, lean ? popped : NONE_AWAY), [ws, lean, popped]);
  const view = shown.ws;
  const fullStack = view.maximised ? stackOf(view, view.maximised) : null;
  // every panel has the least room of its kind before the shares of the tree are given out: a layout saved on a larger window still draws
  const mins = useMemo(() => panelMins(view.panels), [view.panels]);
  // v1.3: the strip of positions and orders is its row of tabs while there is nothing in it (src/stripFold.ts)
  const stripFolded = useStripFolded();
  // ...where that does not resize the order ticket: its button stays where the pointer left it
  const canFold = useMemo(() => foldable(view.root, view.panels, "positions", "order"), [view.root, view.panels]);
  useLayoutEffect(() => stripCanFold.set(canFold.size > 0), [canFold]);
  const fixed = useMemo<FixedOf | undefined>(() => (stripFolded ? (stack) => (canFold.has(stack.id) ? stripFoldedPx(lean) : null) : undefined), [stripFolded, canFold, lean]);
  const fixedNow = useRef(fixed);
  fixedNow.current = fixed;
  const geometry = useMemo(() => layoutOf(view.root, size.w, size.h, undefined, mins, fixed), [view.root, size.w, size.h, mins, fixed, themeVersion, lean]);
  const everyStack = useMemo(() => stacks(view), [view]);
  // the room each stack has: a panel added by the menu goes where there is room for it
  useEffect(() => {
    stackAreas.current = Object.fromEntries(Object.entries(geometry.stacks).map(([id, rect]) => [id, { w: rect.w, h: rect.h }]));
    return () => {
      stackAreas.current = {};
    };
  }, [geometry]);

  // a panel that is gone from the workspace has no window to wait for
  useEffect(() => releaseMissing(panelIds(ws)), [ws]);
  // a start of the desk: the panels that were in windows when it was last seen (once per page, when the desk has said what it is and what market is open)
  const started = useStore((s) => s.hello !== null && s.hello.sandbox !== true && s.state !== null);
  useEffect(() => {
    if (started) restoreWindows();
  }, [started]);
  // the focus is on a panel that is open
  useEffect(() => {
    if (focus && !ws.panels[focus]) focusedPanel.set(null);
  }, [ws, focus]);

  const latest = useRef({ ws, view, shown, geometry, size, mins });
  latest.current = { ws, view, shown, geometry, size, mins };

  // a card of the gallery Add a panel dragged over the screen (PanelGallery.tsx): the place under the pointer, as a panel's drag finds it
  useEffect(() => {
    dropProbe.current = (clientX, clientY) => {
      const area = box.current?.getBoundingClientRect();
      if (!area || latest.current.view.maximised) return null;
      const x = clientX - area.left;
      const y = clientY - area.top;
      if (x < 0 || y < 0 || x > area.width || y > area.height) return null;
      // the box under the pointer is one that is drawn: the panel it shows is the one a drop is next to
      const { view: now, geometry: shape } = latest.current;
      const edge = screenEdge(area.width, area.height, x, y);
      let drop: Drop | null = null;
      let preview: Rect | null = null;
      if (edge) {
        drop = { target: "screen", zone: edge };
        preview = screenPreview(area.width, area.height, edge);
      } else {
        const stackId = stackAt(shape, x, y);
        const under = stackId ? stackById(now, stackId) : null;
        if (under && stackId) {
          const zone = zoneOf(shape.stacks[stackId], x, y);
          drop = { target: under.active, zone };
          preview = previewRect(shape.stacks[stackId], zone);
        }
      }
      return drop && preview ? { drop, preview: { x: preview.x + area.left, y: preview.y + area.top, w: preview.w, h: preview.h } } : null;
    };
    return () => {
      dropProbe.current = null;
    };
  }, []);

  const registerFrame = useCallback((id: string, element: HTMLElement | null) => {
    if (element) frames.current.set(id, element);
    else frames.current.delete(id);
  }, []);
  const registerBar = useCallback((key: string, element: HTMLElement | null) => {
    if (element) bars.current.set(key, element);
    else bars.current.delete(key);
  }, []);

  // a panel dragged by its header or its tab
  const beginDrag = useCallback((event: ReactPointerEvent, panelId: string) => {
    if (event.button !== 0 || !box.current || latest.current.view.maximised) return;
    const startX = event.clientX;
    const startY = event.clientY;
    let started = false;
    let frame = 0;
    let last: PanelDrag | null = null;
    const where = (clientX: number, clientY: number): PanelDrag => {
      const area = box.current?.getBoundingClientRect() ?? { left: 0, top: 0, width: 0, height: 0 };
      const x = clientX - area.left;
      const y = clientY - area.top;
      const { ws: now, view: drawn, geometry: shape } = latest.current;
      let drop: Drop | null = null;
      let preview: Rect | null = null;
      const edge = panelCount(drawn) > 1 ? screenEdge(area.width, area.height, x, y) : null;
      if (edge) {
        drop = { target: "screen", zone: edge };
        preview = screenPreview(area.width, area.height, edge);
      } else {
        const stackId = stackAt(shape, x, y);
        // the panel a box shows is the one of the tree that is drawn (its first tab may be in a window)
        const under = stackId ? stackById(drawn, stackId) : null;
        if (under && stackId) {
          const rect = shape.stacks[stackId];
          const zone = zoneOf(rect, x, y);
          drop = { target: under.active, zone };
          preview = previewRect(rect, zone);
        }
      }
      // a drop on its own place does nothing, so nothing is drawn for it
      if (drop && movePanel(now, panelId, drop) === now) {
        drop = null;
        preview = null;
      }
      return { panelId, x, y, drop, preview };
    };
    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey, true);
      cancelAnimationFrame(frame);
      document.body.classList.remove("ws-dragging");
      setDrag(null);
    };
    const onMove = (move: PointerEvent) => {
      if (!started) {
        if (Math.hypot(move.clientX - startX, move.clientY - startY) < DRAG_START_PX) return;
        started = true;
        document.body.classList.add("ws-dragging");
        window.addEventListener("keydown", onKey, true);
      }
      const clientX = move.clientX;
      const clientY = move.clientY;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        last = where(clientX, clientY);
        setDrag(last);
      });
    };
    const onUp = (up: PointerEvent) => {
      const wasStarted = started;
      cancelAnimationFrame(frame);
      const result = wasStarted ? where(up.clientX, up.clientY) : null;
      finish();
      if (!result) return;
      // the click that follows a drag (when the button goes up where it went down) is not a click on the tab
      const swallow = (click: Event) => click.stopPropagation();
      window.addEventListener("click", swallow, true);
      setTimeout(() => window.removeEventListener("click", swallow, true), 0);
      if (result.drop) {
        setWorkspace(movePanel(latest.current.ws, panelId, result.drop));
        focusedPanel.set(panelId);
      }
    };
    const onCancel = () => finish();
    const onKey = (key: KeyboardEvent) => {
      if (key.key !== "Escape") return;
      key.preventDefault();
      key.stopImmediatePropagation();
      finish();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  }, []);

  // a divider dragged: the rectangles it touches move in the DOM, the sizes are committed when it is let go
  const place = useCallback((shape: Geometry) => {
    for (const [id, rect] of Object.entries(shape.stacks)) {
      const element = frames.current.get(id);
      if (!element) continue;
      element.style.left = `${rect.x}px`;
      element.style.top = `${rect.y}px`;
      element.style.width = `${rect.w}px`;
      element.style.height = `${rect.h}px`;
    }
    for (const bar of shape.dividers) {
      const element = bars.current.get(`${bar.splitId}:${bar.index}`);
      if (!element) continue;
      element.style.left = `${bar.rect.x}px`;
      element.style.top = `${bar.rect.y}px`;
      element.style.width = `${bar.rect.w}px`;
      element.style.height = `${bar.rect.h}px`;
    }
  }, []);

  const beginResize = useCallback(
    (event: ReactPointerEvent, bar: DividerBox) => {
      if (event.button !== 0 || !box.current) return;
      event.preventDefault();
      // the divider is one of the tree that is drawn; what it comes to is written into the whole tree when it is let go (liftSizes)
      const { view: stored, shown: drawn, geometry: shape, size: room, mins: least } = latest.current;
      const split = shape.splits[bar.splitId];
      // a split the screen had to refit is dragged from the shares on screen, so the divider stays under the pointer
      const now = split?.fitted ? setSizes(stored, bar.splitId, split.sizes) : stored;
      const node = findNode(now.root, bar.splitId);
      if (!split || !node || node.type !== "split") return;
      const element = event.currentTarget as HTMLElement;
      element.setPointerCapture?.(event.pointerId);
      element.dataset.active = "";
      const row = bar.dir === "row";
      const origin = box.current.getBoundingClientRect();
      const grab = (row ? event.clientX - origin.left - bar.rect.x : event.clientY - origin.top - bar.rect.y) | 0;
      const { lo, hi } = boundaryRange(split, node, bar.index, undefined, least);
      let next = now;
      document.body.classList.add("ws-resizing", row ? "ws-resizing-x" : "ws-resizing-y");
      const onMove = (move: PointerEvent) => {
        const at = (row ? move.clientX - origin.left : move.clientY - origin.top) - grab;
        const boundary = Math.min(hi, Math.max(lo, at));
        next = setBoundary(now, bar.splitId, bar.index, shareAt(split, bar.index, boundary));
        place(layoutOf(next.root, room.w, room.h, undefined, least, fixedNow.current));
      };
      const finish = (commit: boolean) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKey, true);
        document.body.classList.remove("ws-resizing", "ws-resizing-x", "ws-resizing-y");
        delete element.dataset.active;
        const sized = findNode(next.root, bar.splitId);
        if (commit && next !== now && next !== stored && sized?.type === "split") setWorkspace(liftSizes(latest.current.ws, drawn, bar.splitId, sized.sizes));
        else place(shape);
      };
      const onUp = () => finish(true);
      const onCancel = () => finish(false);
      const onKey = (key: KeyboardEvent) => {
        if (key.key !== "Escape") return;
        key.preventDefault();
        key.stopImmediatePropagation();
        finish(false);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKey, true);
    },
    [place],
  );

  // what a key or a double click made of a split of the drawn tree, written into the whole one
  const commitSplit = useCallback((next: Workspace, splitId: string) => {
    const sized = findNode(next.root, splitId);
    if (sized?.type === "split") setWorkspace(liftSizes(latest.current.ws, latest.current.shown, splitId, sized.sizes));
  }, []);

  const keyResize = useCallback(
    (event: ReactKeyboardEvent, bar: DividerBox) => {
      const drawn = latest.current.geometry.splits[bar.splitId];
      const now = drawn?.fitted ? setSizes(latest.current.view, bar.splitId, drawn.sizes) : latest.current.view;
      const node = findNode(now.root, bar.splitId);
      if (!node || node.type !== "split") return;
      const row = bar.dir === "row";
      const step = event.shiftKey ? 0.1 : 0.02;
      const grow = row ? "ArrowRight" : "ArrowDown";
      const shrink = row ? "ArrowLeft" : "ArrowUp";
      if (event.key === grow || event.key === shrink) {
        event.preventDefault();
        commitSplit(setBoundary(now, bar.splitId, bar.index, node.sizes[bar.index] + (event.key === grow ? step : -step)), bar.splitId);
      } else if (event.key === "Home" || event.key === "Enter") {
        event.preventDefault();
        commitSplit(evenPair(now, bar.splitId, bar.index), bar.splitId);
      }
    },
    [commitSplit],
  );

  const evenOut = useCallback((bar: DividerBox) => commitSplit(evenPair(latest.current.view, bar.splitId, bar.index), bar.splitId), [commitSplit]);

  const actions = useMemo<FrameActions>(() => ({ beginDrag }), [beginDrag]);
  const ready = size.w > 0 && size.h > 0;

  return (
    // (the frames of the panels of the new desk and the air between them are the stylesheet's: src/index.css, `[data-ws-lean]`, a frame 3 px inside
    // its box.) The edge: 3 px more here, so a frame stands 6 px from the window and from the market's line, as that line stands from the window
    <div className={cx("h-full min-h-0 w-full", lean && "p-[3px]")} data-workspace-pad={lean ? "" : undefined}>
    <div ref={box} className="relative h-full min-h-0 w-full" data-workspace data-workspace-lean={lean ? "" : undefined} data-workspace-panels={panelCount(view)} data-maximised={view.maximised ?? undefined}>
      {ready &&
        everyStack.map((stack) => {
          const full = fullStack?.id === stack.id;
          const rect = full ? { x: 0, y: 0, w: size.w, h: size.h } : geometry.stacks[stack.id];
          if (!rect) return null;
          return (
            <StackFrame
              key={stack.id}
              ws={view}
              stack={stack}
              rect={rect}
              hidden={fullStack !== null && !full}
              full={full}
              focused={focus !== null && stack.panels.includes(focus)}
              popped={lean ? NONE_AWAY : popped}
              actions={actions}
              register={registerFrame}
            />
          );
        })}
      {ready && !fullStack && geometry.dividers.map((bar) => <Divider key={`${bar.splitId}:${bar.index}`} box={bar} value={Math.round((geometry.splits[bar.splitId]?.sizes[bar.index] ?? 0) * 100)} register={registerBar} onDown={beginResize} onKey={keyResize} onDouble={evenOut} />)}
      {ready && !view.root && <EveryPanelAway count={panelCount(ws)} />}
      <div className="pointer-events-none absolute inset-x-0 bottom-3 z-40 flex flex-col items-center gap-2" data-ws-notes>
        <WindowsOffer />
        <HiddenNote />
      </div>
      {drag && (
        <div className="pointer-events-none absolute inset-0 z-30" data-ws-drag-layer>
          {drag.preview && drag.drop && (
            <div
              className="absolute flex items-center justify-center rounded-card border-2 border-dashed border-fg-dim bg-fg-strong/10"
              style={{ left: drag.preview.x, top: drag.preview.y, width: drag.preview.w, height: drag.preview.h }}
              data-ws-drop={drag.drop.zone}
              data-ws-drop-target={drag.drop.target}
            >
              <span className="rounded-ctl border border-ink-600 bg-ink-800/90 px-2 py-0.5 text-caption font-semibold uppercase tracking-[0.08em] text-fg">{drag.drop.target === "screen" ? `Screen edge: ${drag.drop.zone}` : ZONE_WORDS[drag.drop.zone]}</span>
            </div>
          )}
          <span className="absolute whitespace-nowrap rounded-ctl border border-ink-600 bg-ink-700 px-2 py-0.5 text-caption font-semibold uppercase tracking-[0.08em] text-fg-strong shadow-[0_8px_24px_rgba(var(--k-shadow),0.5)]" style={{ left: drag.x + 12, top: drag.y + 12 }} data-ws-ghost>
            {panelTitle(ws, drag.panelId, labs, lean)}
          </span>
        </div>
      )}
    </div>
    </div>
  );
}
