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
  addPanel as addPanelTo,
  isClassic,
  panelIds,
  patchPanel,
  presetOfWorkspace,
  PRESET_NAMES,
  restoreMaximised,
  toggleMaximise as toggleMaximiseIn,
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

/** Fills the screen with a panel (the focused one with no id), or puts the screen back when it already does. CLASSIC has no panels: nothing happens. */
export function toggleMaximise(panelId?: string): void {
  const now = workspaceCell.get();
  if (isClassic(now.ws)) return;
  const id = panelId ?? targetPanel();
  if (!id) return;
  setWorkspace(toggleMaximiseIn(now.ws, id));
  if (now.ws.panels[id]) focusedPanel.set(id);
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
