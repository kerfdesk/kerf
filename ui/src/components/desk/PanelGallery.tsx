// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The gallery Add a panel (owner 21.12, v130/design/live-panels.png): a window drawn as the menus are, over the screen dimmed. A search by
// meaning ("funding" finds Derivatives, "big orders" X-Ray), the panels in three groups, each a card with its icon, its name, one line on
// what it is for and OPEN (it is on screen: a click shows it) or + ADD. A click opens the panel next to the group the gallery was opened
// from; a card dragged onto the screen opens where it is dropped. Radar and Pairs are Labs panels: the foot says where to turn them on.
// The "+" after the tabs of a group of panels opens it for that group (AddToGroup).
// What is pressed is seen (v1.3.1): the window is a menu card (the panel's surface), a card is a tile on it with a border and a surface of its own, the
// search is a field as every field is.

import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { holdKeys } from "../../topKeys";
import { createPortal } from "react-dom";
import { galleryCell, openGallery } from "../../deskGuide";
import { cx } from "../../format";
import { modesShell } from "../../deskShell";
import { useLabs } from "../../labs";
import { galleryGroups, galleryLine, gallerySearch } from "../../panelGallery";
import { setupRequest } from "../../deskActions";
import { openSetupOn } from "../../setupTab";
import { addPanel, dropProbe, placePanel, showPanel, workspaceCell } from "../../workspace";
import { panelName, panelsOfKind, type PanelKind } from "../../workspaceTree";

/** The glyph of a panel in its card: a stroke drawing in 14 px, the colour of what the panel is about. */
const GLYPHS: Record<PanelKind, { tone: string; path: ReactNode }> = {
  chart: { tone: "text-bid", path: <path d="M2 10l3-3 2.5 2L12 4.5" /> },
  dom: { tone: "text-ask", path: <path d="M3 4h5M3 7h8M3 10h4" /> },
  order: { tone: "text-lime", path: <><rect x="3" y="3" width="8" height="8" rx="1.5" /><path d="M5.5 7h3" /></> },
  positions: { tone: "text-fg-dim", path: <path d="M3 4.5h8M3 7h8M3 9.5h5" /> },
  xray: { tone: "text-accent", path: <><circle cx="6.2" cy="6.2" r="3.2" /><path d="M8.6 8.6L11.5 11.5" /></> },
  footprint: { tone: "text-bid", path: <path d="M3 4h3M8 4h3M3 7h4M9 7h2M3 10h2M7 10h4" /> },
  derivs: { tone: "text-amber", path: <path d="M2.5 9.5c2-4 3.5-4 5 0s3 3.5 4-2" /> },
  pulse: { tone: "text-accent", path: <path d="M2 7h2.5l1.5-3 2 6 1.5-3H12" /> },
  markets: { tone: "text-fg-dim", path: <path d="M3 4h1M6 4h5M3 7h1M6 7h5M3 10h1M6 10h5" /> },
  guard: { tone: "text-amber", path: <path d="M7 2.5l4 1.5v3c0 2.4-1.7 4-4 4.8C4.7 11 3 9.4 3 7V4z" /> },
  rules: { tone: "text-accent", path: <path d="M3 4h3l2 3-2 3H3M8 7h3.5" /> },
  script: { tone: "text-lime", path: <path d="M5 4L2.5 7 5 10M9 4l2.5 3L9 10" /> },
  analytics: { tone: "text-accent", path: <path d="M3.5 11V8M7 11V5M10.5 11V3" /> },
  radar: { tone: "text-amber", path: <><circle cx="7" cy="7" r="4.5" /><path d="M7 7l3-2" /></> },
  pairs: { tone: "text-accent", path: <path d="M2.5 5h9M9.5 3l2 2-2 2M11.5 9h-9M4.5 7l-2 2 2 2" /> },
};

function Glyph(props: { kind: PanelKind; labs: boolean }) {
  // the Replay Lab (the script panel while Labs is off) has the play mark
  const glyph = props.kind === "script" && !props.labs ? { tone: "text-fg-strong", path: <path d="M5 3.5l5 3.5-5 3.5z" /> } : GLYPHS[props.kind];
  return (
    <span aria-hidden="true" className={cx("flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-[6px] border border-line bg-ink-800", glyph.tone)}>
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        {glyph.path}
      </svg>
    </span>
  );
}

const DRAG_START_PX = 6;

/** A card being dragged onto the screen: where the pointer is and the place it would take. */
interface CardDrag {
  kind: PanelKind;
  x: number;
  y: number;
  preview: { x: number; y: number; w: number; h: number } | null;
}

function Gallery(props: { near: string | null; onClose: () => void }) {
  const labs = useLabs();
  const { ws } = workspaceCell.use();
  const [query, setQuery] = useState("");
  const [drag, setDrag] = useState<CardDrag | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const { onClose, near } = props;
  const titleOf = (kind: PanelKind) => panelName(kind, labs, modesShell());
  const lineOf = (kind: PanelKind) => galleryLine(kind, labs);
  const groups = useMemo(() => {
    const all = galleryGroups(labs);
    if (!query.trim()) return all;
    const found = gallerySearch(query, all.flatMap((group) => group.kinds), titleOf, lineOf);
    return all.map((group) => ({ ...group, kinds: found.filter((kind) => group.kinds.includes(kind)) })).filter((group) => group.kinds.length > 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [labs, query]);
  const none = groups.every((group) => group.kinds.length === 0);
  const closing = useRef(onClose);
  closing.current = onClose;

  useEffect(() => {
    field.current?.focus();
  }, []);
  useEffect(() => {
    // Esc closes it wherever the keyboard is in it (a drag in flight is put down first)
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closing.current();
    };
    return holdKeys(key);
  }, []);

  const choose = (kind: PanelKind) => {
    onClose();
    if (panelsOfKind(ws, kind).length > 0) {
      const id = showPanel(kind);
      if (id) flash(id);
      return;
    }
    const id = addPanel(kind, near ? { near } : {});
    if (id) flash(id);
  };

  const beginDrag = (event: ReactPointerEvent, kind: PanelKind) => {
    if (event.button !== 0) return;
    const startX = event.clientX;
    const startY = event.clientY;
    let started = false;
    const onMove = (move: PointerEvent) => {
      if (!started && Math.hypot(move.clientX - startX, move.clientY - startY) < DRAG_START_PX) return;
      started = true;
      const probe = dropProbe.current?.(move.clientX, move.clientY) ?? null;
      setDrag({ kind, x: move.clientX, y: move.clientY, preview: probe?.preview ?? null });
    };
    const onUp = (up: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (!started) return;
      const probe = dropProbe.current?.(up.clientX, up.clientY) ?? null;
      setDrag(null);
      if (!probe) return;
      onClose();
      const id = placePanel(kind, probe.drop);
      if (id) flash(id);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return createPortal(
    <>
      <div className={cx("fixed inset-0 z-[60] bg-canvas/60", drag && "pointer-events-none opacity-0")} aria-hidden="true" onMouseDown={(event) => event.detail < 2 && onClose()} />
      <div
        ref={root}
        role="dialog"
        aria-modal="true"
        aria-label="Add a panel"
        data-overlay
        data-panel-gallery
        className={cx(
          "fixed left-1/2 top-[84px] z-[61] flex max-h-[calc(100vh-108px)] w-[940px] max-w-[calc(100vw-24px)] -translate-x-1/2 flex-col rounded-card border border-ink-550 bg-panel shadow-[0_16px_40px_rgba(var(--k-shadow),0.55)]",
          drag && "pointer-events-none opacity-0",
        )}
      >
        <div className="flex items-center gap-3 px-4 pb-2 pt-4">
          <h2 className="shrink-0 text-title font-semibold text-fg-strong">Add a panel</h2>
          <label className="field-box !w-auto min-w-0 flex-1 gap-2 px-2.5">
            <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true" className="shrink-0 text-fg-dim" fill="none" stroke="currentColor" strokeWidth="1.5">
              <circle cx="6" cy="6" r="4.2" />
              <path d="M9.2 9.2L12.5 12.5" />
            </svg>
            <input
              ref={field}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  const first = groups.flatMap((group) => group.kinds)[0];
                  if (first) choose(first);
                }
              }}
              placeholder="Find by what you need: “funding”, “big orders”, “ladder”"
              aria-label="Find a panel"
              className="min-h-[26px] min-w-0 flex-1 bg-transparent text-read text-fg outline-none placeholder:text-fg-faint"
              data-gallery-search
            />
          </label>
          <button type="button" aria-label="Close" className="btn btn-ghost btn-icon shrink-0 text-fg-dim hover:text-fg" onClick={onClose} data-gallery-close>
            ×
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3">
          {none && (
            <div className="py-6 text-center text-read text-fg-dim" data-gallery-none>
              No panel matches “{query.trim()}”. Try a word like funding, book, orders or replay.
            </div>
          )}
          {groups.map((group) => (
            <section key={group.id} data-gallery-group={group.id}>
              <div className="label pb-1.5 pt-2">{group.title}</div>
              <div className="grid grid-cols-4 gap-2">
                {group.kinds.map((kind) => {
                  const open = panelsOfKind(ws, kind).length > 0;
                  const title = titleOf(kind);
                  return (
                    <button
                      key={kind}
                      type="button"
                      data-gallery-card={kind}
                      data-open={open ? "" : undefined}
                      aria-label={`${title}: ${open ? "open, show it" : "add it"}`}
                      className="flex min-h-[92px] cursor-pointer flex-col gap-2 rounded-[10px] border border-frame bg-elevated p-3 text-left transition-colors hover:border-ink-600 hover:bg-ink-750 focus-visible:border-lime/70"
                      onPointerDown={(event) => beginDrag(event, kind)}
                      onClick={() => choose(kind)}
                    >
                      <span className="flex w-full items-center gap-2.5">
                        <Glyph kind={kind} labs={labs} />
                        <span className="min-w-0 flex-1 text-value font-semibold leading-tight text-fg-strong">{title}</span>
                        {/* the sign of what a click does, as a small ordinary button (24 px): the lime one of a screen is its one main button, and here were eleven */}
                        {open ? (
                          <span className={cx(CARD_SIGN, "border-line text-fg-dim")} data-gallery-sign="open">
                            Open
                          </span>
                        ) : (
                          <span className={cx(CARD_SIGN, "border-ink-600 bg-ctl text-fg")} data-gallery-sign="add">
                            + Add
                          </span>
                        )}
                      </span>
                      <span className="text-read text-fg-dim" data-gallery-line>
                        {lineOf(kind)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
        <div className="flex items-center gap-3 border-t border-line px-4 py-2.5 text-read text-fg-dim" data-gallery-foot>
          <span className="min-w-0 flex-1">Click: opens next to the group you came from. Drag a card onto the screen to place it.</span>
          {!labs && (
            <span className="shrink-0">
              Radar and Pairs: turn on Labs in{" "}
              <button
                type="button"
                className="link-btn"
                data-gallery-labs
                onClick={() => {
                  onClose();
                  openSetupOn("workspace", "labs");
                  setupRequest.set(setupRequest.get() + 1);
                }}
              >
                Setup → Workspace
              </button>
            </span>
          )}
        </div>
      </div>
      {drag && (
        <>
          {drag.preview && (
            <div
              className="pointer-events-none fixed z-[62] rounded-[6px] border-2 border-lime/70 bg-lime/10"
              style={{ left: drag.preview.x, top: drag.preview.y, width: drag.preview.w, height: drag.preview.h }}
              data-gallery-drop
            />
          )}
          <div className="pointer-events-none fixed z-[63] rounded-ctl border border-line-strong bg-elevated px-2.5 py-1 text-read font-semibold text-fg-strong shadow-[0_8px_24px_rgba(var(--k-shadow),0.5)]" style={{ left: drag.x + 12, top: drag.y + 12 }}>
            {titleOf(drag.kind)}
          </div>
        </>
      )}
    </>,
    document.body,
  );
}

/** The sign at the right of a card's name: the height of a control of a panel (24 px), the corner of a small button. */
const CARD_SIGN = "inline-flex min-h-[var(--ctl-h-sm)] shrink-0 items-center rounded-[6px] border px-2 text-read font-medium";

/** A panel shown or added is outlined for a moment, so the eye finds it. */
function flash(id: string) {
  requestAnimationFrame(() => {
    const frame = document.querySelector<HTMLElement>(`[data-panel-id="${CSS.escape(id)}"]`);
    if (!frame) return;
    frame.setAttribute("data-panel-flash", "");
    window.setTimeout(() => frame.removeAttribute("data-panel-flash"), 900);
  });
}

/** The gallery, while it is open (mounted once by the desk). */
export function PanelGallery() {
  const open = galleryCell.use();
  if (!open) return null;
  return <Gallery near={open.near} onClose={() => galleryCell.set(null)} />;
}

/** The "+" after the tabs of a group of panels: the gallery, for this group. `near` is a panel of the group; without it, the panel the button is in. */
export function AddToGroup(props: { near?: string; className?: string }) {
  return (
    <button
      type="button"
      aria-label="Add a panel here"
      title="Add a panel next to this group"
      data-add-to-group={props.near ?? ""}
      className={cx("inline-flex h-[20px] w-[20px] shrink-0 cursor-pointer items-center justify-center self-center rounded-[5px] border border-line text-read font-semibold leading-none text-lime hover:border-line-strong", props.className)}
      onClick={(event) => {
        const near = props.near ?? (event.currentTarget.closest<HTMLElement>("[data-panel-id]")?.dataset.panelId ?? null);
        openGallery(near);
      }}
    >
      +
    </button>
  );
}
