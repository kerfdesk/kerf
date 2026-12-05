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
import { bottomHeightPref, candleIntervalPref, chartCellsPref, chartFlowPref, chartLayoutPref, chartScriptsPref, chartModePref, chartSpreadsPref, cockpitOwnPref, cockpitPref, domViewPref, drawStylesPref, favoritesOnlyPref, marketTabPref } from "./deskPrefs";
import { afterClick, type CockpitMode } from "./cockpit.ts";
import { downloadText } from "./download";
import { applyLayout, captureLayout, cleanName, findSaved, isBottomTab, isChartLayout, isDomView, PRESETS, type LayoutSetters, type LayoutV2, type Preset } from "./layouts.ts";
import { buildFile, copyName, fileNameFor, fileText, type FileLayout } from "./layoutFile.ts";
import { createCell, getBottomTab, setBottomTab, subscribeBottomTab } from "./prefs";
import { prefsStore } from "./prefsStore";
import { getSnapshot, get, post, setTab, subscribeStore } from "./store";
import { toast, toastError } from "./toast";
import type { LayoutsAnswer } from "./types";
import { addPanel, builtInName, layoutsMenu, savedLayouts, setPanelState, setWorkspace, setWorkspaceHost, workspaceCell, type SavedLayouts } from "./workspace";
import { CLASSIC, captureWorkspace, isClassic, kindForBottomTab, kindForMainTab, panelIds, parseWorkspace, presetOfName, presetWorkspace, PRESET_NAMES, refitPreset, statesToApply, viewportClass, withLiveState, type PanelKind, type Workspace } from "./workspaceTree";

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
    workspace: withLiveState(ws, liveValues()),
  });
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

/** Hands the user one saved layout (or all of them, with no name) as a JSON file. */
export function exportLayouts(name?: string): number {
  const items = name === undefined ? savedLayouts.get().items : savedLayouts.get().items.filter((item) => findSaved([item], name));
  if (items.length === 0) {
    toast(name === undefined ? "No layouts are saved: nothing to export" : `No layout is called "${name}"`, "warn");
    return 0;
  }
  const now = Date.now();
  downloadText(fileNameFor(items, now), fileText(buildFile(items, now)), "application/json");
  toast(`${items.length === 1 ? `Layout "${items[0].name}"` : `${items.length} layouts`} exported as a file`, "ok");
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
      const name = typeof section.name === "string" ? section.name : null;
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
