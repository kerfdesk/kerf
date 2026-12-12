// The screen of a workspace: every stack of panels drawn at its own rectangle (one flat list, so a panel
// keeps its place in the page while the tree around it changes), the dividers between them, a panel
// dragged by its header or its tab with the places it can land drawn while it goes, and the maximised
// panel over the rest. The rectangles come from workspaceLayout.ts; what a drag or a resize does to
// the tree is workspaceTree.ts. A divider that is dragged moves the rectangles it touches straight in
// the DOM and commits the sizes when it is let go, so a resize never renders a panel.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { cx } from "../../format";
import { focusedPanel, poppedPanels, setWorkspace, stackAreas, workspaceCell } from "../../workspace";
import { PANEL_MIN, boundaryRange, layoutOf, panelFits, panelMins, previewRect, screenEdge, screenPreview, shareAt, stackAt, zoneOf, type DividerBox, type Geometry, type Rect } from "../../workspaceLayout";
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
  setBoundary,
  setSizes,
  stackById,
  stackOf,
  stacks,
  toggleMaximise,
  type Drop,
  type PanelKind,
  type SplitNode,
  type StackNode,
  type Workspace,
} from "../../workspaceTree";
import { useStore } from "../../store";
import { useThemeVersion } from "../../theme/useTheme.ts";
import { panelHintFor, useLabs } from "../../labs";
import { SANDBOX_POP_TITLE } from "../../popout";
import { PanelBoundary } from "../PanelBoundary";
import { PanelBody } from "./panels";
import { bringBack, popOutPanel, releaseMissing } from "./popWatch";

/** A panel being dragged: where the pointer is in the screen, and where it would land. */
interface PanelDrag {
  panelId: string;
  x: number;
  y: number;
  drop: Drop | null;
  preview: Rect | null;
}

const DRAG_START_PX = 5;

const ZONE_WORDS: Record<string, string> = { center: "Join as a tab", left: "Split to the left", right: "Split to the right", top: "Split above", bottom: "Split below" };

// the buttons of a header

function Icon(props: { children: React.ReactNode }) {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      {props.children}
    </svg>
  );
}

const PopIcon = () => (
  <Icon>
    <path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M12 10v3.5H2.5V4H6" />
  </Icon>
);
const MaximiseIcon = () => (
  <Icon>
    <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />
  </Icon>
);
const RestoreIcon = () => (
  <Icon>
    <path d="M6 2.5V6H2.5M10 2.5V6h3.5M13.5 10H10v3.5M2.5 10H6v3.5" />
  </Icon>
);
const CloseIcon = () => (
  <Icon>
    <path d="m3.5 3.5 9 9m0-9-9 9" />
  </Icon>
);
const BackIcon = () => (
  <Icon>
    <path d="M6.5 3.5 2.5 8l4 4.5M3 8h10.5" />
  </Icon>
);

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
const BodyHost = memo(function BodyHost(props: { kind: PanelKind; id: string; title: string }) {
  return (
    <PanelBoundary key={`${props.kind}:${props.id}`} name={props.title}>
      <PanelBody kind={props.kind} id={props.id} />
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

function StackFrame(props: FrameProps) {
  const { ws, stack, rect } = props;
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const active = stack.active;
  const kind = ws.panels[active].kind;
  const labs = useLabs();
  const title = panelTitle(ws, active, labs);
  const lone = panelCount(ws) <= 1;
  const maximised = ws.maximised === active;
  const popped = props.popped.includes(active);
  const ref = useCallback((element: HTMLElement | null) => props.register(stack.id, element), [props.register, stack.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = (change: Workspace) => setWorkspace(change);
  const popTitle = sandbox ? SANDBOX_POP_TITLE : popped ? `Bring ${title} back from its window` : `Pop ${title} out into a window of its own`;
  const onDouble = (event: React.MouseEvent) => {
    if ((event.target as HTMLElement).closest("button[data-ws-btn]")) return;
    act(toggleMaximise(workspaceCell.get().ws, active));
  };

  return (
    <section
      ref={ref}
      className={cx("panel absolute flex flex-col overflow-hidden", props.focused && "border-ink-600")}
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h, display: props.hidden ? "none" : undefined, zIndex: props.full ? 25 : 1 }}
      data-ws-frame={stack.id}
      data-panel-kind={kind}
      data-panel-id={active}
      data-ws-maximised={props.full ? "" : undefined}
      aria-label={title}
      onPointerDownCapture={() => focusedPanel.set(active)}
      onFocusCapture={() => focusedPanel.set(active)}
    >
      <header className="flex h-7 shrink-0 select-none items-stretch gap-1 border-b border-line bg-ink-800 pl-1 pr-1" data-ws-header onDoubleClick={onDouble} title="Drag the header to move the panel; double-click it to maximise">
        <div role="tablist" aria-label={`${title} tabs`} className="flex min-w-0 flex-1 items-stretch overflow-hidden">
          {stack.panels.map((id) => {
            const label = panelTitle(ws, id, labs);
            const on = id === active;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={on}
                data-ws-tab={id}
                aria-label={label}
                title={`${label}: ${panelHintFor(ws.panels[id].kind, PANEL_HINTS[ws.panels[id].kind], labs)}${stack.panels.length > 1 ? " (drag the tab to move it to another panel)" : ""}`}
                className={cx("ws-tab", on && "ws-tab-on")}
                onPointerDown={(event) => props.actions.beginDrag(event, id)}
                onClick={() => act(activate(workspaceCell.get().ws, id))}
              >
                <span className="panel-title min-w-0 truncate text-inherit">{label}</span>
                {props.popped.includes(id) && <span className="shrink-0 text-fg-faint" aria-hidden="true">↗</span>}
              </button>
            );
          })}
          <div className="min-w-0 flex-1 cursor-grab" data-ws-grip onPointerDown={(event) => props.actions.beginDrag(event, active)} />
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            data-ws-btn="pop"
            className="ws-btn"
            disabled={sandbox}
            aria-label={popped ? `Bring ${title} back` : `Pop out ${title}`}
            title={popTitle}
            onClick={() => (popped ? bringBack(active) : popOutPanel(active))}
          >
            {popped ? <BackIcon /> : <PopIcon />}
          </button>
          <button
            type="button"
            data-ws-btn="maximise"
            className="ws-btn"
            aria-pressed={maximised}
            aria-label={maximised ? `Restore ${title}` : `Maximise ${title}`}
            title={maximised ? `Restore ${title} to its place (Esc, when the execution hotkeys are off, or double-click the header)` : `Maximise ${title}: it fills the workspace (double-click the header)`}
            onClick={() => act(toggleMaximise(workspaceCell.get().ws, active))}
          >
            {maximised ? <RestoreIcon /> : <MaximiseIcon />}
          </button>
          <button
            type="button"
            data-ws-btn="close"
            className="ws-btn"
            disabled={lone}
            aria-label={`Close ${title}`}
            title={lone ? "The last panel stays: a workspace is never empty" : `Close ${title} (Add Panel brings it back)`}
            onClick={() => act(closePanel(workspaceCell.get().ws, active))}
          >
            <CloseIcon />
          </button>
        </div>
      </header>
      <div className="relative min-h-0 flex-1 overflow-auto" data-ws-body data-ws-body-kind={kind}>
        {popped ? <PopPlaceholder id={active} title={title} /> : !props.full && !panelFits(kind, rect.w, rect.h) ? <TooSmall id={active} kind={kind} title={title} /> : <BodyHost kind={kind} id={active} title={title} />}
      </div>
    </section>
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
      <span className={cx("pointer-events-none absolute bg-transparent group-hover:bg-ink-600 group-focus-visible:bg-fg-faint group-data-[active]:bg-fg-faint", row ? "inset-y-0 left-1/2 w-[2px] -translate-x-1/2" : "inset-x-0 top-1/2 h-[2px] -translate-y-1/2")} />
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
  const fullStack = ws.maximised ? stackOf(ws, ws.maximised) : null;

  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const read = () => setSize((was) => (was.w === element.clientWidth && was.h === element.clientHeight ? was : { w: element.clientWidth, h: element.clientHeight }));
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // every panel has the least room of its kind before the shares of the tree are given out: a layout saved on a larger window still draws
  const mins = useMemo(() => panelMins(ws.panels), [ws.panels]);
  // the gap between panels is the theme's (a theme change lays the panels out again)
  const themeVersion = useThemeVersion();
  const geometry = useMemo(() => layoutOf(ws.root, size.w, size.h, undefined, mins), [ws.root, size.w, size.h, mins, themeVersion]);
  const everyStack = useMemo(() => stacks(ws), [ws]);
  // the room each stack has: a panel added by the menu goes where there is room for it
  useEffect(() => {
    stackAreas.current = Object.fromEntries(Object.entries(geometry.stacks).map(([id, rect]) => [id, { w: rect.w, h: rect.h }]));
    return () => {
      stackAreas.current = {};
    };
  }, [geometry]);

  // a panel that is gone from the workspace has no window to wait for
  useEffect(() => releaseMissing(panelIds(ws)), [ws]);
  // the focus is on a panel that is open
  useEffect(() => {
    if (focus && !ws.panels[focus]) focusedPanel.set(null);
  }, [ws, focus]);

  const latest = useRef({ ws, geometry, size, mins });
  latest.current = { ws, geometry, size, mins };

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
    if (event.button !== 0 || !box.current || latest.current.ws.maximised) return;
    const startX = event.clientX;
    const startY = event.clientY;
    let started = false;
    let frame = 0;
    let last: PanelDrag | null = null;
    const where = (clientX: number, clientY: number): PanelDrag => {
      const area = box.current?.getBoundingClientRect() ?? { left: 0, top: 0, width: 0, height: 0 };
      const x = clientX - area.left;
      const y = clientY - area.top;
      const { ws: now, geometry: shape } = latest.current;
      let drop: Drop | null = null;
      let preview: Rect | null = null;
      const edge = panelCount(now) > 1 ? screenEdge(area.width, area.height, x, y) : null;
      if (edge) {
        drop = { target: "screen", zone: edge };
        preview = screenPreview(area.width, area.height, edge);
      } else {
        const stackId = stackAt(shape, x, y);
        const under = stackId ? stackById(now, stackId) : null;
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
      const { ws: stored, geometry: shape, size: room, mins: least } = latest.current;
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
        place(layoutOf(next.root, room.w, room.h, undefined, least));
      };
      const finish = (commit: boolean) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKey, true);
        document.body.classList.remove("ws-resizing", "ws-resizing-x", "ws-resizing-y");
        delete element.dataset.active;
        if (commit && next !== now && next !== stored) setWorkspace(next);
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

  const keyResize = useCallback((event: ReactKeyboardEvent, bar: DividerBox) => {
    const shown = latest.current.geometry.splits[bar.splitId];
    const now = shown?.fitted ? setSizes(latest.current.ws, bar.splitId, shown.sizes) : latest.current.ws;
    const node = findNode(now.root, bar.splitId) as SplitNode | null;
    if (!node || node.type !== "split") return;
    const row = bar.dir === "row";
    const step = event.shiftKey ? 0.1 : 0.02;
    const grow = row ? "ArrowRight" : "ArrowDown";
    const shrink = row ? "ArrowLeft" : "ArrowUp";
    if (event.key === grow || event.key === shrink) {
      event.preventDefault();
      setWorkspace(setBoundary(now, bar.splitId, bar.index, node.sizes[bar.index] + (event.key === grow ? step : -step)));
    } else if (event.key === "Home" || event.key === "Enter") {
      event.preventDefault();
      setWorkspace(evenPair(now, bar.splitId, bar.index));
    }
  }, []);

  const evenOut = useCallback((bar: DividerBox) => setWorkspace(evenPair(latest.current.ws, bar.splitId, bar.index)), []);

  const actions = useMemo<FrameActions>(() => ({ beginDrag }), [beginDrag]);
  const ready = size.w > 0 && size.h > 0;

  return (
    <div ref={box} className="relative h-full min-h-0 w-full" data-workspace data-workspace-panels={panelCount(ws)} data-maximised={ws.maximised ?? undefined}>
      {ready &&
        everyStack.map((stack) => {
          const full = fullStack?.id === stack.id;
          const rect = full ? { x: 0, y: 0, w: size.w, h: size.h } : geometry.stacks[stack.id];
          if (!rect) return null;
          return (
            <StackFrame
              key={stack.id}
              ws={ws}
              stack={stack}
              rect={rect}
              hidden={fullStack !== null && !full}
              full={full}
              focused={focus !== null && stack.panels.includes(focus)}
              popped={popped}
              actions={actions}
              register={registerFrame}
            />
          );
        })}
      {ready && !fullStack && geometry.dividers.map((bar) => <Divider key={`${bar.splitId}:${bar.index}`} box={bar} value={Math.round((geometry.splits[bar.splitId]?.sizes[bar.index] ?? 0) * 100)} register={registerBar} onDown={beginResize} onKey={keyResize} onDouble={evenOut} />)}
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
            {panelTitle(ws, drag.panelId, labs)}
          </span>
        </div>
      )}
    </div>
  );
}
