// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The layouts of the running page: the saved ones (kept by the core next to the config), the menu's
// open state, the two directions of a layout - read from the page when it is saved, set on the page
// when it is applied - and the workspace the page is in: the built-in workspaces (CLASSIC and the three
// cockpit modes as panels), what the current one is saved as so that a restart brings it back, and the
// rest of the page's way into it (a Smart Maker opened from the radar shows the Order Entry panel).
// What a layout is and which fields it carries is in layouts.ts; the tree is workspaceTree.ts.

import { analysisChoicePref } from "./analysisState";
import { formatAnalysisChoice, parseAnalysisChoice } from "./analysis";
import { parseCells } from "./chart.ts";
import { formatBook, parseBook } from "./drawingStyle.ts";
import { formatFlow, parseFlow } from "./flow";
import { formatChartScripts, parseChartScripts } from "./scriptChart.ts";
import { formatSpreads, parseSpreads } from "./spread.ts";
import { bottomHeightPref, candleIntervalPref, chartCellsPref, chartFlowPref, chartLayoutPref, chartScriptsPref, chartModePref, chartSpreadsPref, cockpitOwnPref, cockpitPref, domViewPref, drawStylesPref, favoritesOnlyPref, marketTabPref, tapeGroupingPref, whaleMinUsdPref } from "./deskPrefs";
import { currentDensity, saveDensity } from "./density";
import { addDrawing, loadDrawings, saveDrawings, drawingsKey, type Drawing } from "./drawings.ts";
import { linksCell, setLinkState } from "./linkStore";
import { EMPTY_LINKS } from "./links.ts";
import { afterClick, type CockpitMode } from "./cockpit.ts";
import { downloadText } from "./download";
import { applyLayout, captureLayout, cleanName, findSaved, isBottomTab, isChartLayout, isDomView, MAX_FILE_BYTES, PRESETS, readLayout, type LayoutSetters, type LayoutV2, type Preset } from "./layouts.ts";
import type { LayoutLook } from "./layoutLook.ts";
import { DEFAULT_GROUPING } from "./tape.ts";
import { buildFile, cleanTheme, copyName, drawingCount, exportable, fileDrawingsFrom, fileNameFor, fileText, readImport, type FileDrawings, type FileLayout, type ImportRead } from "./layoutFile.ts";
import { createCell, getBottomTab, setBottomTab, subscribeBottomTab } from "./prefs";
import { prefsStore } from "./prefsStore";
import { getSnapshot, get, post, setTab, subscribeStore } from "./store";
import { explainError } from "./errors";
import { saveTheme } from "./theme/themeApi";
import { themeState } from "./theme/themeStore";
import { toast, toastError } from "./toast";
import type { LayoutsAnswer, ThemeFile } from "./types";
import { addPanel, builtInName, layoutsMenu, savedLayouts, setPanelState, setWorkspace, setWorkspaceHost, shownName, workspaceCell, workspaceDialog, type SavedLayouts } from "./workspace";
import { CLASSIC, DESK_LAYOUT_NAMES, captureWorkspace, deskLayoutName, deskWorkspace, isClassic, kindForBottomTab, kindForMainTab, panelIds, parseWorkspace, presetOfName, presetWorkspace, PRESET_NAMES, refitPreset, statesToApply, viewportClass, withLiveState, type DeskLayoutId, type PanelKind, type Workspace } from "./workspaceTree";

export { layoutsMenu, savedLayouts };
export type { SavedLayouts };

/** The workspace is read from the settings: until it is, the screen waits, so a page that was a tree is never drawn as CLASSIC first. */
export const workspaceReady = createCell<boolean>(false);

export function openLayoutsMenu() {
  layoutsMenu.set(true);
}

export function closeLayoutsMenu() {
  if (layoutsMenu.get()) layoutsMenu.set(false);
}

export function toggleLayoutsMenu() {
  layoutsMenu.set(!layoutsMenu.get());
}

let noteShown = false;

/** Reads the saved layouts. A damaged file the core set aside is said once. */
export async function loadLayouts(): Promise<void> {
  try {
    const answer = await get<LayoutsAnswer>("/api/layouts");
    savedLayouts.set({ loaded: true, items: answer.layouts });
    if (answer.note && !noteShown) {
      noteShown = true;
      toast(answer.note, "warn", "Layouts");
    }
  } catch (error) {
    toastError("Layouts not loaded", error);
  }
}

/** The cockpit mode the page is in, null for none. */
function modeNow(): CockpitMode | null {
  const mode = cockpitPref.get();
  return mode === "none" ? null : mode;
}

/** What the page's own choices hold for the panels that mirror them. */
function liveValues() {
  return { chartLayout: chartLayoutPref.get(), chartFlow: chartFlowPref.get(), domView: domViewPref.get(), bottomTab: getBottomTab() };
}

/** What the page shows now, as a layout: the fields of version 1 and the workspace. */
export function currentLayout(): LayoutV2 {
  const snapshot = getSnapshot();
  const { ws } = workspaceCell.get();
  return captureLayout({
    tab: snapshot.tab,
    coin: snapshot.state?.selected.coin ?? "",
    chartMode: chartModePref.get(),
    chartLayout: chartLayoutPref.get(),
    interval: candleIntervalPref.get(),
    cells: parseCells(chartCellsPref.get()),
    scripts: parseChartScripts(chartScriptsPref.get()),
    spreads: parseSpreads(chartSpreadsPref.get()),
    styles: parseBook(drawStylesPref.get()),
    flow: chartFlowPref.get(),
    // the cockpit modes are workspaces of their own: a mode is a thing of the fixed page only
    cockpit: isClassic(ws) ? modeNow() : null,
    bottomTab: getBottomTab(),
    bottomHeight: bottomHeightPref.get(),
    marketTab: marketTabPref.get(),
    favorites: favoritesOnlyPref.get() === "on",
    domView: domViewPref.get(),
    look: currentLook(),
    workspace: withLiveState(ws, liveValues()),
  });
}

/** The look of the page now: the density, the studies on, the panel links of this window and the tape's settings. Every part is written out, so applying it on another desk gives the same screen. */
function currentLook(): LayoutLook {
  return {
    density: currentDensity(),
    studies: formatAnalysisChoice(parseAnalysisChoice(analysisChoicePref.get())),
    links: linksCell.get(),
    tape: { grouping: tapeGroupingPref.get(), whale_min_usd: whaleMinUsdPref.get() },
  };
}

// the screen

/** While a layout or a workspace is applied the page's own choices move: the way into a panel that follows them stays out of it. */
let applyingDepth = 0;
function applying<T>(run: () => T): T {
  applyingDepth += 1;
  try {
    return run();
  } finally {
    applyingDepth -= 1;
  }
}

/** The name the workspace that is being applied goes by. */
let appliedName: string | null = null;

/** Puts a workspace on screen and sets the page's choices the panels mirror (the number of charts, the flow views, the DOM's view, the bottom panel's tab). */
function putWorkspace(ws: Workspace, name: string | null) {
  setWorkspace(ws, { name });
  const live = statesToApply(ws);
  if (live.chartLayout && isChartLayout(live.chartLayout)) chartLayoutPref.set(live.chartLayout);
  if (live.chartFlow !== undefined) chartFlowPref.set(formatFlow(parseFlow(live.chartFlow)));
  if (live.domView && isDomView(live.domView)) domViewPref.set(live.domView);
  if (live.bottomTab && isBottomTab(live.bottomTab)) setBottomTab(live.bottomTab);
  // the Footprint and Derivatives panels have their studies on: a workspace that has them is applied with them on
  for (const id of panelIds(ws)) opened(ws.panels[id].kind);
}

const setters: LayoutSetters = {
  tab: setTab,
  selectMarket: (coin) => {
    post("/api/select", { coin }).catch((error) => toastError(`Market ${coin} not selected`, error));
  },
  chartMode: (mode) => chartModePref.set(mode),
  chartLayout: (layout) => chartLayoutPref.set(layout),
  interval: (interval) => candleIntervalPref.set(interval),
  cells: (cells) => chartCellsPref.set(JSON.stringify(cells)),
  scripts: (scripts) => chartScriptsPref.set(formatChartScripts(scripts)),
  spreads: (spreads) => chartSpreadsPref.set(formatSpreads(spreads)),
  styles: (book) => drawStylesPref.set(formatBook(book)),
  flow: (text) => chartFlowPref.set(text),
  cockpit: (mode) => cockpitPref.set(mode ?? "none"),
  bottomTab: setBottomTab,
  bottomHeight: (height) => bottomHeightPref.set(height),
  marketTab: (tab) => marketTabPref.set(tab),
  favorites: (on) => favoritesOnlyPref.set(on ? "on" : "off"),
  domView: (view) => domViewPref.set(view),
  // a part the layout does not name goes back to its default: the screen is the layout's, not the layout's over what was there
  look: (look) => {
    saveDensity(look.density ?? "comfortable");
    analysisChoicePref.set(look.studies ?? "");
    setLinkState(look.links ?? EMPTY_LINKS);
    tapeGroupingPref.set(look.tape?.grouping ?? DEFAULT_GROUPING);
    whaleMinUsdPref.set(look.tape?.whale_min_usd ?? "");
  },
  workspace: (ws) => putWorkspace(ws, appliedName),
};

const hasMarket = (coin: string) => getSnapshot().marketByCoin.has(coin);

function applyTo(name: string, raw: unknown) {
  appliedName = name;
  const done = applying(() => applyLayout(raw, setters, hasMarket));
  appliedName = null;
  if (!done.ok) {
    toast(`Layout "${name}" not applied: ${done.error}`, "error");
    return;
  }
  // a layout of the user's is the page they chose: it is their own now, whatever mode it put the page out of
  cockpitOwnPref.set("");
  toast(`Layout "${name}" applied`, "ok");
  for (const line of done.skipped) toast(`Layout "${name}": ${line}`, "warn");
}

// cockpit modes: workspaces that come with the desk, applied over the user's own, which is kept to come back to

/** The size of this window, for the tree a mode comes in. */
const windowClass = () => viewportClass(typeof window === "undefined" ? 0 : window.innerHeight);

/**
 * A mode nobody rearranged follows the window: on a window of another size (the desk moved to a laptop,
 * the window made smaller) it takes the tree of that size. The panels keep their state, and the screen
 * stays the mode it was (not a change of the user's).
 */
function refitToWindow(): void {
  const now = workspaceCell.get();
  const next = refitPreset(now.ws, windowClass());
  if (next !== now.ws) workspaceCell.set({ ...now, ws: next });
}

/**
 * Puts the page in a mode: its workspace. The first mode entered keeps the layout the user had; moving
 * between modes keeps that one.
 */
export function enterMode(mode: CockpitMode): void {
  applying(() => {
    if (cockpitPref.get() === "none") cockpitOwnPref.set(JSON.stringify(currentLayout()));
    putWorkspace(presetWorkspace(mode, windowClass()), PRESET_NAMES[mode]);
    cockpitPref.set(mode);
  });
}

/** A layout of TRADING on the desk of v1.3 (src/deskShell.ts): its panels, with what each of them shows. No cockpit mode is lit: the desk has none. */
export function enterDeskLayout(id: DeskLayoutId): void {
  applying(() => {
    putWorkspace(deskWorkspace(id, windowClass()), DESK_LAYOUT_NAMES[id]);
    cockpitPref.set("none");
    cockpitOwnPref.set("");
  });
}

/** The fixed page of v1.2.3, for the classic desk (src/deskShell.ts). */
export function enterClassicPage(): void {
  enterClassic();
}

/** CLASSIC, the fixed page, as the user's own layout from now on. */
function enterClassic(): void {
  applying(() => {
    putWorkspace(CLASSIC, "Classic");
    cockpitPref.set("none");
    cockpitOwnPref.set("");
  });
}

/** Leaves the mode and puts back the layout the user had before the first one (CLASSIC when there is none to put back). */
export function leaveMode(): void {
  const text = cockpitOwnPref.get();
  cockpitOwnPref.set("");
  let restored = false;
  if (text) {
    try {
      appliedName = null;
      applying(() => applyLayout(JSON.parse(text), setters, hasMarket));
      restored = true;
    } catch {
      // a damaged copy: the page leaves the mode and keeps what it shows
    }
  }
  if (!restored && !isClassic(workspaceCell.get().ws)) applying(() => putWorkspace(CLASSIC, "Classic"));
  cockpitPref.set("none");
}

/** What a click on a mode does: the active mode again leaves it. */
export function clickMode(mode: CockpitMode): void {
  if (afterClick(cockpitPref.get(), mode) === null) leaveMode();
  else enterMode(mode);
}

/** Applies a saved layout by name. */
export async function applyNamed(name: string): Promise<void> {
  let list = savedLayouts.get();
  if (!list.loaded) {
    await loadLayouts();
    list = savedLayouts.get();
  }
  const found = findSaved(list.items, name);
  if (!found) {
    toast(`No layout is called "${name}"`, "error");
    return;
  }
  applyTo(found.name, found.layout);
}

export function applyPreset(preset: Preset) {
  applyTo(preset.name, preset.layout);
}

/** Applies a workspace by its name: one of the four that come with the desk, a saved layout, or one of the three layouts that came before. */
async function applyByName(name: string): Promise<void> {
  const built = builtInName(name);
  const four = built === "Classic" || presetOfName(built) !== null;
  if (four && built) {
    const preset = presetOfName(built);
    if (preset) enterMode(preset);
    else enterClassic();
    return;
  }
  if (!savedLayouts.get().loaded) await loadLayouts();
  if (findSaved(savedLayouts.get().items, name)) {
    await applyNamed(name);
    return;
  }
  const legacy = PRESETS.find((preset) => preset.name.toLowerCase() === name.trim().toLowerCase());
  if (legacy) applyPreset(legacy);
  else toast(`No layout is called "${name}"`, "error");
}

// saved layouts

/** Saves the page as it is under `name`, replacing a layout of that name. Rejects with the core's reason. */
export async function saveCurrent(name: string): Promise<void> {
  const answer = await post<LayoutsAnswer>("/api/layouts/save", { name: cleanName(name), layout: currentLayout() });
  savedLayouts.set({ loaded: true, items: answer.layouts });
  toast(`Layout "${cleanName(name)}" saved`, "ok");
}

/** Removes a saved layout. Rejects with the core's reason. */
export async function removeSaved(name: string): Promise<void> {
  const answer = await post<LayoutsAnswer>("/api/layouts/remove", { name });
  savedLayouts.set({ loaded: true, items: answer.layouts });
  toast(`Layout "${name}" removed`, "ok");
}

/** Gives a saved layout another name. Rejects with the core's reason. */
export async function renameSaved(name: string, to: string): Promise<void> {
  const answer = await post<LayoutsAnswer>("/api/layouts/rename", { name, to: cleanName(to) });
  savedLayouts.set({ loaded: true, items: answer.layouts });
  toast(`Layout "${name}" is now "${cleanName(to)}"`, "ok");
}

/** Saves a copy of a saved layout under a name of its own ("Name copy"). Resolves with that name; rejects with the core's reason. */
export async function duplicateSaved(name: string): Promise<string> {
  const found = findSaved(savedLayouts.get().items, name);
  if (!found) throw new Error(`no layout is called ${JSON.stringify(name)}`);
  const copy = copyName(found.name, savedLayouts.get().items);
  const answer = await post<LayoutsAnswer>("/api/layouts/save", { name: copy, layout: found.layout });
  savedLayouts.set({ loaded: true, items: answer.layouts });
  toast(`Layout "${found.name}" copied as "${copy}"`, "ok");
  return copy;
}

// the layouts file: what goes out and what comes in (the allow-list and the reading are in layoutFile.ts)

/** What an export may add to the layouts: the drawings of the markets they name, and the theme. Both are the person's choice. */
export interface ExportOptions {
  drawings?: boolean;
  theme?: boolean;
}

/** The markets a layout names: its own and the ones of its charts. */
export function marketsOf(layout: unknown): string[] {
  const read = readLayout(layout);
  if (!read.ok) return [];
  const out = new Set<string>();
  if (read.layout.coin) out.add(read.layout.coin);
  for (const cell of read.layout.charts?.cells ?? []) if (cell.coin) out.add(cell.coin);
  return [...out];
}

/** The drawings of the markets the layouts name, as this desk keeps them, in the form a file carries (no R:R boxes, no alert links). */
export function drawingsOf(items: readonly { layout: unknown }[]): FileDrawings {
  const coins = [...new Set(items.flatMap((item) => marketsOf(item.layout)))];
  return fileDrawingsFrom(coins.map((coin) => ({ coin, drawings: loadDrawings(coin) })));
}

/**
 * The theme the desk shows now, for the export dialog's "include the theme": what the page's own theme store holds (the core's validated message, src/theme/themeStore.ts),
 * and only when it is the person's theme file (the default look is nobody's to share); null for a core of 1.2.2, which has no theme file. Reduced again to the
 * values a layouts file may carry (`cleanTheme`: colours, fonts by name, shape, borders; no file name, no path, no text that is CSS).
 */
export async function currentTheme(): Promise<ThemeFile | null> {
  const now = themeState.get();
  if (!now.supported || now.data?.source !== "file") return null;
  return cleanTheme(now.data.theme).theme;
}

/**
 * Applies a theme that came in a file. The page does not do it by itself: it is called after the review has shown what the theme is and
 * the person has asked for it. It goes the way a starter palette of Setup goes (`saveTheme`, `POST /api/theme`): the file's theme was reduced by `cleanTheme` on reading,
 * the core validates it again (a value it refuses is said in its words and nothing is applied), keeps the file that was there as kerf-theme.toml.bak, and
 * pushes the theme to every window, which repaint from the validated message. Text of a file is never put into a style of the page.
 */
export async function applyImportedTheme(theme: ThemeFile): Promise<void> {
  const saved = await saveTheme(cleanTheme(theme).theme ?? {});
  const left = saved.problems?.length ?? 0;
  toast(`Theme ${theme.name ? JSON.stringify(theme.name) : "of the file"} applied${left > 0 ? `: the engine left ${left} value${left === 1 ? "" : "s"} out` : ""}`, left > 0 ? "warn" : "ok");
}

/** The screen as it is now, as an entry of a layouts file (named as the screen is, or "My workspace"; never the name of a saved layout, which the file could not hold twice). */
export function screenEntry(): FileLayout {
  const taken = savedLayouts.get().items;
  let name = cleanName(shownName(workspaceCell.get()) ?? "My workspace");
  if (findSaved(taken, name)) name = `${Array.from(name).slice(0, 31).join("")} (screen)`;
  return { name, layout: JSON.parse(JSON.stringify(currentLayout())) as Record<string, unknown> };
}

/** Hands the user these layouts as a JSON file. Resolves with how many went into it and why any did not. */
export async function exportFile(items: readonly FileLayout[], options: ExportOptions = {}): Promise<{ count: number; left: string[]; drawings: number; theme: boolean }> {
  const made = exportable(items);
  if (made.items.length === 0) {
    toast(items.length === 0 ? "Nothing to export" : "No layout can be exported", "warn");
    return { count: 0, left: made.left, drawings: 0, theme: false };
  }
  const drawings = options.drawings ? drawingsOf(made.items) : null;
  const theme = options.theme ? await currentTheme() : null;
  const now = Date.now();
  downloadText(fileNameFor(made.items, now), fileText(buildFile(made.items, now, { drawings, theme })), "application/json");
  const extra = [drawings && drawingCount(drawings) > 0 ? `${drawingCount(drawings)} drawings` : "", theme ? "the theme" : ""].filter(Boolean).join(" and ");
  toast(`${made.items.length === 1 ? `Layout "${made.items[0].name}"` : `${made.items.length} layouts`}${extra ? ` with ${extra}` : ""} exported as a file`, "ok");
  return { count: made.items.length, left: made.left, drawings: drawingCount(drawings), theme: theme !== null };
}

/** Hands the user one saved layout (or all of them, with no name) as a JSON file: the layouts only. */
export function exportLayouts(name?: string): number {
  const items = name === undefined ? savedLayouts.get().items : savedLayouts.get().items.filter((item) => findSaved([item], name));
  if (items.length === 0) {
    toast(name === undefined ? "No layouts are saved: nothing to export" : `No layout is called "${name}"`, "warn");
    return 0;
  }
  void exportFile(items);
  return items.length;
}

/** Saves the layouts of a file one by one; a layout the core refuses is left out and said. */
export async function importLayouts(items: readonly FileLayout[]): Promise<{ saved: string[]; refused: string[] }> {
  const saved: string[] = [];
  const refused: string[] = [];
  for (const item of items) {
    try {
      const answer = await post<LayoutsAnswer>("/api/layouts/save", { name: item.name, layout: item.layout });
      savedLayouts.set({ loaded: true, items: answer.layouts });
      saved.push(item.name);
    } catch (error) {
      refused.push(`${item.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (saved.length > 0) toast(saved.length === 1 ? `Layout "${saved[0]}" imported` : `${saved.length} layouts imported`, "ok");
  if (refused.length > 0) toast(`Not imported: ${refused.join("; ")}`, "error", "Layouts");
  return { saved, refused };
}

/**
 * Puts the drawings of a file on the charts of this desk: added to what each market has (a drawing of the same id is replaced, so the same file twice
 * draws nothing twice; past the limit of a market the oldest go first). The charts that show the market take them at once.
 */
export function importDrawings(drawings: FileDrawings): { markets: number; drawings: number } {
  let markets = 0;
  let count = 0;
  for (const [coin, list] of Object.entries(drawings)) {
    const merged = list.reduce<Drawing[]>((all, drawing) => addDrawing(all, drawing), loadDrawings(coin));
    if (!saveDrawings(coin, merged)) continue;
    markets += 1;
    count += list.length;
    // the charts listen for another window's change of a market's drawings: this is the same news
    if (typeof window !== "undefined" && typeof StorageEvent === "function") window.dispatchEvent(new StorageEvent("storage", { key: drawingsKey(coin) }));
  }
  if (count > 0) toast(`${count} drawing${count === 1 ? "" : "s"} added on ${markets} market${markets === 1 ? "" : "s"}`, "ok");
  return { markets, drawings: count };
}

/** Reads a picked or dropped file for the import. The size is looked at before the file is read: a file past the core's limit is refused unread. */
export async function readImportFile(file: File): Promise<ImportRead> {
  if (file.size > MAX_FILE_BYTES) return { ok: false, error: `this file is ${file.size} bytes; the saved layouts hold at most ${MAX_FILE_BYTES} together` };
  try {
    return readImport(await file.text());
  } catch (e) {
    return { ok: false, error: `the file could not be read (${explainError(e)})` };
  }
}

/** The file the user picked from the Layouts menu: the manager opens on its review. */
export const pendingImport = createCell<{ fileName: string; read: ImportRead } | null>(null);

/** What the export dialog starts with ticked: the screen as it is, and the saved layouts by name. */
export const exportPick = createCell<{ screen: boolean; names: string[]; /** opened from the layouts manager: closing it goes back there */ back?: boolean }>({ screen: true, names: [] });

/** Opens the export dialog. */
export function openExport(pick: { screen: boolean; names: string[]; back?: boolean }): void {
  exportPick.set(pick);
  workspaceDialog.set("export");
}

// what the panels need when they are opened

function opened(kind: PanelKind): void {
  if (kind === "footprint") {
    chartFlowPref.set(formatFlow({ ...parseFlow(chartFlowPref.get()), footprint: true }));
    analysisChoicePref.set(formatAnalysisChoice({ ...parseAnalysisChoice(analysisChoicePref.get()), tpo: true, footTable: true }));
  } else if (kind === "derivs") {
    analysisChoicePref.set(formatAnalysisChoice({ ...parseAnalysisChoice(analysisChoicePref.get()), oi: true, funding: true, basis: true, markOracle: true }));
  }
}

// the rest of the page's way into a panel: a Smart Maker opened from the radar, the Rules tab asked for by the palette

function startRouting(): () => void {
  const first = getSnapshot();
  let tab = first.tab;
  let maker = first.makerIntent?.nonce;
  let pair = first.pairIntent?.nonce;
  let bottom = getBottomTab();
  let dom = domViewPref.get();
  const show = (kind: PanelKind): string | null => (applyingDepth === 0 && !isClassic(workspaceCell.get().ws) ? addPanel(kind) : null);
  const onStore = () => {
    const s = getSnapshot();
    if (s.tab !== tab) {
      tab = s.tab;
      const kind = kindForMainTab(tab);
      if (kind) show(kind);
    }
    if (s.makerIntent?.nonce !== maker) {
      maker = s.makerIntent?.nonce;
      show("order");
    }
    if (s.pairIntent?.nonce !== pair) {
      pair = s.pairIntent?.nonce;
      show("pairs");
    }
  };
  const onBottom = () => {
    const next = getBottomTab();
    if (next === bottom) return;
    bottom = next;
    const id = show(kindForBottomTab(next));
    if (id && next === "news") setPanelState(id, { view: "news" });
  };
  const onDom = () => {
    const next = domViewPref.get();
    if (next === dom) return;
    dom = next;
    if (next !== "tape" && next !== "xray") return;
    const id = show("xray");
    if (id) setPanelState(id, { view: next === "tape" ? "tape" : "xray" });
  };
  const stops = [subscribeStore(onStore), subscribeBottomTab(onBottom), domViewPref.subscribe(onDom)];
  return () => stops.forEach((stop) => stop());
}

// the workspace of this window: read from the settings when they are there, saved on every change

/**
 * Starts the workspace of the desk page: registers what the rest of the page calls, reads the stored
 * screen once the settings are there, saves it after every change, and follows the page into panels.
 * Resolves with the way to stop.
 */
export function startWorkspace(): () => void {
  setWorkspaceHost({ apply: applyByName, opened });
  let hydrated = false;
  const hydrate = () => {
    if (hydrated || !prefsStore.ready()) return;
    hydrated = true;
    const section = prefsStore.get("workspace");
    if (section && section.v === 1 && typeof section.current === "object" && section.current !== null) {
      const ws = parseWorkspace(section.current);
      // a layout stored under a name the desk had before is read under the one it has now ("Desk: Trading" is Standard)
      const name = deskLayoutName(typeof section.name === "string" ? section.name : null);
      applying(() => {
        workspaceCell.set({ ws, name, dirty: false });
        if (!isClassic(ws)) {
          // a tree has no cockpit chrome; the mode it was entered by is lit while it is that mode's workspace
          cockpitPref.set(presetOfName(name) ?? "none");
          const live = statesToApply(ws);
          if (live.chartLayout && isChartLayout(live.chartLayout)) chartLayoutPref.set(live.chartLayout);
          if (live.domView && isDomView(live.domView)) domViewPref.set(live.domView);
          if (live.bottomTab && isBottomTab(live.bottomTab)) setBottomTab(live.bottomTab);
        }
      });
    }
    workspaceReady.set(true);
  };
  hydrate();
  const stops = [prefsStore.subscribe(hydrate)];
  if (typeof window !== "undefined") {
    let frame = 0;
    const onResize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => hydrated && refitToWindow());
    };
    window.addEventListener("resize", onResize);
    stops.push(() => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", onResize);
    });
  }
  const save = () => {
    if (!hydrated) return;
    const { ws, name, dirty } = workspaceCell.get();
    prefsStore.save("workspace", { v: 1, current: captureWorkspace(withLiveState(ws, liveValues())), name: dirty ? null : name });
  };
  stops.push(workspaceCell.subscribe(save));
  stops.push(startRouting());
  return () => {
    stops.forEach((stop) => stop());
    setWorkspaceHost(null);
  };
}
