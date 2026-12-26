// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The workspace the page is in, and what the rest of the page calls to change it: the palette's
// commands and the hotkeys use the functions at the bottom (`applyWorkspace`, `addPanel`,
// `toggleMaximise`...), the panels use the cells. The tree and every operation on it are in
// workspaceTree.ts; the arrangement of a stored layout and the saved layouts are in layoutStore.ts,
// which registers itself here as the host (what applying a workspace sets on the rest of the page is
// not known to this module). Nothing in here touches the DOM, so it is tested on its own with a
// host of its own (tests/workspace.test.mjs). Erasable TypeScript only.

import { PRESETS } from "./layouts.ts";
import { createCell } from "./prefs.ts";
import type { SavedLayout } from "./types";
import {
  CLASSIC,
  PANEL_KINDS,
  PANEL_TITLES,
  activate,
  addPanel as addPanelTo,
  closePanel,
  isClassic,
  maxOpen,
  movePanel,
  panelsOfKind,
  panelIds,
  patchPanel,
  presetOfWorkspace,
  PRESET_NAMES,
  restoreMaximised,
  toggleMaximise as toggleMaximiseIn,
  type Drop,
  type PanelKind,
  type Placement,
  type Workspace,
} from "./workspaceTree.ts";

export { PANEL_KINDS, PANEL_TITLES };
export type { PanelKind };

/** The saved layouts the core keeps, as the page last read them. */
export interface SavedLayouts {
  /** the core has answered at least once */
  loaded: boolean;
  items: SavedLayout[];
}

export const savedLayouts = createCell<SavedLayouts>({ loaded: false, items: [] });

/** The layouts menu: open or not. Its name field takes the focus when it opens. */
export const layoutsMenu = createCell<boolean>(false);

/** What the screen is now: the workspace, the built-in or saved one it came from, and whether it has been changed since. */
export interface WorkspaceState {
  ws: Workspace;
  /** the name of the workspace last applied (a built-in or a saved layout), null when it began as none */
  name: string | null;
  /** the tree was changed after it was applied */
  dirty: boolean;
}

export const FACTORY_NAME = "Classic";

/**
 * The name the screen goes by: the one it was applied under, else (a screen stored without a name, or one whose name was lost with a change
 * of a panel's own state) the built-in workspace whose tree it still is. null: neither, the screen is the person's own arrangement ("Custom").
 */
export function shownName(state: Pick<WorkspaceState, "ws" | "name">): string | null {
  if (state.name !== null) return state.name;
  const id = presetOfWorkspace(state.ws);
  return id ? PRESET_NAMES[id] : null;
}

export const workspaceCell = createCell<WorkspaceState>({ ws: CLASSIC, name: FACTORY_NAME, dirty: false });

/** The panel the user last worked in; the one a key that names no panel acts on. */
export const focusedPanel = createCell<string | null>(null);

/** The panels that are in a window of their own now: their place shows a placeholder until the window is closed or they are brought back. */
export const poppedPanels = createCell<readonly string[]>([]);

/** The dialogs of the workspace: the layouts manager, Save As, the factory reset and the export of layouts as a file. */
export type WorkspaceDialog = "manager" | "save" | "reset" | "export";
export const workspaceDialog = createCell<WorkspaceDialog | null>(null);

/** The room each stack of the screen has now, in px, kept by the workspace view for the Add Panel button. */
export const stackAreas: { current: Record<string, { w: number; h: number }> } = { current: {} };

/** Where a point of the window would put a panel dropped there, with the place drawn for it (window px); the workspace view keeps it while it is on screen. */
export const dropProbe: { current: ((clientX: number, clientY: number) => { drop: Drop; preview: { x: number; y: number; w: number; h: number } } | null) | null } = { current: null };

/** The built-in workspaces: the fixed page, the three cockpit modes as panels, and the three layouts that came before. */
export const BUILT_IN = [
  { name: "Classic", hint: "The fixed page: four tabs, the market column and the bottom panel, as it always was" },
  { name: "Clean", hint: "The chart large, the order entry and your positions. No flow strip, no reference quotes, no tape." },
  { name: "Scalper", hint: "The DOM ladder large with the tape under it and the 1-click size next to it, the order entry, a small chart." },
  { name: "Orderflow", hint: "The chart with Footprint, VPVR and CVD on, the DOM with X-Ray under it, the flow signals." },
  ...PRESETS.map((preset) => ({ name: preset.name, hint: preset.hint })),
] as const;

/** Why a layout cannot be saved under `name`: the four workspaces that come with the desk have their names to themselves. */
export function reservedProblem(name: string): string | null {
  const built = builtInName(name);
  const four = BUILT_IN.slice(0, 4).find((entry) => entry.name === built);
  return four ? `${four.name} is a workspace that comes with the desk: give the layout another name` : null;
}

/** What the page does for the workspace functions that need the rest of the page; layoutStore.ts sets it. */
export interface WorkspaceHost {
  /** applies a built-in or saved workspace by name; rejects with the reason */
  apply(name: string): Promise<void> | void;
  /** a panel was added (not just shown): the page sets what the panel needs (the Footprint panel's studies) */
  opened?(kind: PanelKind, id: string): void;
}

let host: WorkspaceHost | null = null;

export function setWorkspaceHost(next: WorkspaceHost | null): void {
  host = next;
}

/** The name of a built-in workspace in this spelling, if `name` is one (letter case aside). */
export function builtInName(name: string): string | null {
  const wanted = name.trim().toLowerCase();
  return BUILT_IN.find((entry) => entry.name.toLowerCase() === wanted)?.name ?? null;
}

/** Sets the screen, marking it changed since it was applied. `name` of an applied workspace clears that mark. */
export function setWorkspace(ws: Workspace, applied?: { name: string | null }): void {
  const now = workspaceCell.get();
  if (applied) workspaceCell.set({ ws, name: applied.name, dirty: false });
  else if (ws !== now.ws) workspaceCell.set({ ws, name: now.name, dirty: true });
}

// the API of the rest of the page (the palette's commands, the hotkeys)

/** The workspaces one can choose: the built-in ones, then the saved layouts in the order the core keeps them. */
export function listWorkspaces(): { name: string; kind: "preset" | "saved" }[] {
  return [...BUILT_IN.map((entry) => ({ name: entry.name, kind: "preset" as const })), ...savedLayouts.get().items.map((item) => ({ name: item.name, kind: "saved" as const }))];
}

/** Puts the screen as the built-in or saved workspace `name` says. */
export function applyWorkspace(name: string): Promise<void> | void {
  return host?.apply(name);
}

/** Opens the Save As dialog for the screen as it is. */
export function saveWorkspaceAs(): void {
  workspaceDialog.set("save");
}

/** The layouts manager: rename, duplicate, delete, export and import. */
export function openLayoutsManager(): void {
  workspaceDialog.set("manager");
}

/** The two-step factory reset: asks first. */
export function resetWorkspace(): void {
  workspaceDialog.set("reset");
}

/** What the factory reset does once it is confirmed: the screen back to CLASSIC; the saved layouts stay. */
export function factoryReset(): Promise<void> | void {
  return host?.apply("Classic");
}

/** The panel a key that names none acts on: the focused one while it is open, else the shown panel of the first stack. */
export function targetPanel(): string | null {
  const { ws } = workspaceCell.get();
  const focused = focusedPanel.get();
  if (focused && ws.panels[focused]) return focused;
  return panelIds(ws)[0] ?? null;
}

/** Shows a panel of this kind, opening it if need be: the kinds that may be open once are shown where they are. */
export function addPanel(kind: PanelKind, placement: Placement = {}): string | null {
  if (!(PANEL_KINDS as readonly string[]).includes(kind)) return null;
  const now = workspaceCell.get();
  const near = placement.near ?? (isClassic(now.ws) ? null : targetPanel());
  const done = addPanelTo(now.ws, kind, { areas: stackAreas.current, ...placement, near });
  if (done.ws !== now.ws) {
    // a new panel starts a workspace of its own: a classic page that took one is no longer the built-in
    workspaceCell.set({ ws: done.ws, name: isClassic(now.ws) ? null : now.name, dirty: true });
  }
  focusedPanel.set(done.id);
  if (done.added) host?.opened?.(kind, done.id);
  return done.id;
}

/** Shows the first open panel of `kind` (the gallery's OPEN): its tab is activated and a panel that fills the screen gives way. Null: none is open. */
export function showPanel(kind: PanelKind): string | null {
  const now = workspaceCell.get();
  const id = panelsOfKind(now.ws, kind)[0];
  if (!id) return null;
  const shown = now.ws.maximised && now.ws.maximised !== id ? restoreMaximised(now.ws) : now.ws;
  const next = activate(shown, id);
  if (next !== now.ws) workspaceCell.set({ ...now, ws: next, dirty: true });
  focusedPanel.set(id);
  return id;
}

/** A card of the gallery dropped on the screen: the panel opens where it was dropped (one that may be open once and is, moves there). */
export function placePanel(kind: PanelKind, drop: Drop): string | null {
  if (!(PANEL_KINDS as readonly string[]).includes(kind)) return null;
  const now = workspaceCell.get();
  if (isClassic(now.ws)) return addPanel(kind);
  const open = panelsOfKind(now.ws, kind);
  let ws = now.ws;
  let id: string;
  let added = false;
  if (open.length >= maxOpen(kind)) id = open[0];
  else {
    const done = addPanelTo(ws, kind, { areas: stackAreas.current });
    ws = done.ws;
    id = done.id;
    added = done.added;
  }
  const moved = movePanel(ws, id, drop);
  if (moved !== now.ws) workspaceCell.set({ ws: moved, name: now.name, dirty: true });
  focusedPanel.set(id);
  if (added) host?.opened?.(kind, id);
  return id;
}

/** Fills the screen with a panel (the focused one with no id), or puts the screen back when it already does. CLASSIC has no panels: nothing happens. */
export function toggleMaximise(panelId?: string): void {
  const now = workspaceCell.get();
  if (isClassic(now.ws)) return;
  const id = panelId ?? targetPanel();
  if (!id) return;
  setWorkspace(toggleMaximiseIn(now.ws, id));
  if (now.ws.panels[id]) focusedPanel.set(id);
}

/** A panel that was just hidden: its name, and the screen before and after, so that Undo puts it back where it was with its size. */
export interface HiddenNotice {
  title: string;
  before: WorkspaceState;
  after: Workspace;
}
export const hiddenNotice = createCell<HiddenNotice | null>(null);

/**
 * Hides a panel: its neighbours take its room, and the screen says "... panel hidden" with an Undo for a few seconds. The last
 * panel stays (a workspace is never empty). The Panels menu and Add panel bring a hidden panel back later.
 */
export function hidePanel(panelId: string, title: string): boolean {
  const now = workspaceCell.get();
  const after = closePanel(now.ws, panelId);
  if (after === now.ws) return false;
  setWorkspace(after);
  if (focusedPanel.get() === panelId) focusedPanel.set(null);
  hiddenNotice.set({ title, before: now, after });
  hiddenPanels.set([...hiddenPanels.get().filter((entry) => entry.id !== panelId), { id: panelId, kind: now.ws.panels[panelId].kind, title, name: now.name, before: now, after }]);
  return true;
}

/** How long after a panel is hidden by its cross no other cross is taken, ms. */
export const CROSS_HOLD_MS = 400;
let crossUsedAt = Number.NEGATIVE_INFINITY;

/**
 * The cross of a panel's head. When a panel leaves, its neighbour takes its room, and the neighbour's cross often comes to stand where the pointer
 * is: the second click of a double click hid a second panel (a newcomer, 23.12). For `CROSS_HOLD_MS` after a hide by a cross no cross is taken;
 * the Panels menu, the keys and Undo are not held by this.
 */
export function hideByCross(panelId: string, title: string, now: number = performance.now()): boolean {
  if (now - crossUsedAt < CROSS_HOLD_MS) return false;
  const done = hidePanel(panelId, title);
  if (done) crossUsedAt = now;
  return done;
}

/**
 * The panels a person hid on this layout since the page was loaded: the Panels menu keeps each in its list without its tick, and a press
 * there shows it again. Not kept between visits: after a reload a hidden panel is among the ones to add.
 */
export interface HiddenPanel {
  id: string;
  kind: PanelKind;
  title: string;
  /** the layout it was hidden on: another layout has its own panels */
  name: string | null;
  before: WorkspaceState;
  after: Workspace;
}
export const hiddenPanels = createCell<HiddenPanel[]>([]);

/** The hidden panels of the layout on screen that are still away. */
export function hiddenHere(state: WorkspaceState, hidden: readonly HiddenPanel[]): HiddenPanel[] {
  return hidden.filter((entry) => entry.name === state.name && state.ws.panels[entry.id] === undefined && state.ws.root !== null);
}

/** Shows a hidden panel again: where it was at its size while the screen is as the hide left it, else as a panel that is added. */
export function showHidden(panelId: string): void {
  const entry = hiddenPanels.get().find((item) => item.id === panelId);
  hiddenPanels.set(hiddenPanels.get().filter((item) => item.id !== panelId));
  if (!entry) return;
  const now = workspaceCell.get();
  if (now.ws.panels[panelId]) return;
  if (hiddenNotice.get()?.after === entry.after) hiddenNotice.set(null);
  if (now.ws === entry.after) {
    workspaceCell.set(entry.before);
    focusedPanel.set(panelId);
    return;
  }
  addPanel(entry.kind);
}

/** Undo of the last hide, while the screen is still as the hide left it. */
export function undoHide(): boolean {
  const notice = hiddenNotice.get();
  hiddenNotice.set(null);
  if (!notice || workspaceCell.get().ws !== notice.after) return false;
  workspaceCell.set(notice.before);
  hiddenPanels.set(hiddenPanels.get().filter((entry) => entry.after !== notice.after));
  return true;
}

/** Puts the screen back when a panel fills it. True when it did. */
export function leaveMaximise(): boolean {
  const now = workspaceCell.get();
  if (!now.ws.maximised) return false;
  setWorkspace(restoreMaximised(now.ws));
  return true;
}

/** The n-th saved layout (1-based), for Alt+1..9. */
export function workspaceByIndex(n: number): string | null {
  if (!Number.isInteger(n) || n < 1) return null;
  return savedLayouts.get().items[n - 1]?.name ?? null;
}

/** A value of a panel's own state (a view, a tab) changed by the panel. */
export function setPanelState(panelId: string, patch: Record<string, unknown>): void {
  setWorkspace(patchPanel(workspaceCell.get().ws, panelId, patch));
}
