// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The desk's keyboard: one listener per page, the same on the desk page and in a pop-out window. A keydown is
// matched against the bindings in force (src/hotkeyCatalog.ts, what the user changed in Setup), the rules of src/hotkeys.ts
// decide whether the action may fire now, and what each action does is here (the trading ones are src/hotkeyActions.ts).

import { useEffect, useRef } from "react";
import { nameOf } from "./carry";
import type { ShownOrder } from "./leanTicket";
import { INTERVALS } from "./chart";
import { chartCommand, type NavCommand } from "./chartNav";
import { toggleOverlay } from "./chartOverlayStore";
import { toolCell } from "./components/ChartDock";
import { chartsOnScreen, toggleSync } from "./chartSync";
import { candleIntervalPref, chartModePref } from "./deskPrefs";
import { startDensity } from "./density";
import { startWorkspacePrefs } from "./workspacePrefs";
import { runDeskAction } from "./deskRun";
import { startLogView } from "./logView";
import { startPro } from "./pro";
import { fireTrading, formSizeUsd } from "./hotkeyActions";
import { currentBindings, migrateStoredBindings, recordingKey } from "./hotkeyBindings";
import { pendingNow, runProposalKey } from "./proposalsStore";
import { actionById, actionOfEvent, ofTheForm, type ActionSpec } from "./hotkeyCatalog";
import { TAB_OF_ACTION, gateKey, numberOf, type KeyContext, type NavAction } from "./hotkeys";
import { labsOn, workspacePageHint } from "./labs";
import { ticketCoin } from "./linkStore";
import { popInterval } from "./popoutState";
import { toggleShare } from "./shareMode";
import { prefsStore } from "./prefsStore";
import { keepTicket } from "./ticketKept";
import { startTradingDefaults } from "./tradingDefaults";
import { getSnapshot, setMakerForm, sizesWereAnew, subscribeStore } from "./store";
import { heldOn, watchClosed } from "./stopSpent";
import { ticketStopServed } from "./stopServed";
import { pageReloaded, sizeOf, startKeptSize, tabStorage } from "./formKept";
import { toast, toastError } from "./toast";
import { applyWorkspace, layoutsMenu, savedLayouts, workspaceByIndex } from "./workspace";

/** The chart commands the catalogue's chart keys send to the chart under the pointer. */
const CHART_COMMAND: Record<string, NavCommand> = { chart_reset: "reset", chart_auto: "auto", chart_fit: "fit", chart_lock: "lock", toggle_crosshair: "crosshair", toggle_magnet: "magnet" };

const has = (selector: string) => document.querySelector(selector) !== null;

// What the keys need to know, read when a key goes down. Every dialog and popover carries `data-overlay` while it is
// on screen: that is how an open one is found.
function keyContext(handlers: DeskKeyHandlers, action: ActionSpec): KeyContext {
  const s = getSnapshot();
  const popout = handlers.popout;
  // an order with the form's size goes to the form's market, whatever the desk or this window shows: the size was typed for it, and the ticket's
  // button says both (audit of 1.3.0, U-1)
  const ticket = ofTheForm(action) ? ticketCoin() : "";
  const coin = ticket || popout?.coin || (s.state?.selected.coin ?? "");
  const book = s.book && s.book.coin === coin ? s.book : null;
  const shows = popout?.coin ?? "";
  const form = popout ? ticketCoin() : "";
  return {
    elsewhere: form !== "" && shows !== "" && shows !== form ? { window: nameOf(shows, s.marketByCoin), ticket: nameOf(form, s.marketByCoin) } : undefined,
    enabled: s.execHotkeys,
    overlayOpen: has("[data-overlay]"),
    // the layouts menu is an overlay too, but it must still hear the key that closes it
    navOverlayOpen: has("[data-overlay]:not([data-layouts-menu])"),
    // the hotkey list closes with the key that opened it
    helpOverlayOpen: has("[data-overlay]:not([data-hotkey-help])"),
    // a question that is open (a confirmation): the palette key waits for its answer. Setup is a modal dialog too (v1.2.3) but no question: the palette still opens over it
    confirmOpen: has('[aria-modal="true"]:not([data-setup-panel])'),
    popout: popout !== undefined,
    coin,
    name: nameOf(coin, s.marketByCoin),
    // a lost link to the engine freezes every number on this page
    stale: s.link !== "open" || !s.state?.feed?.connected || coin in (s.state.stale ?? {}),
    // a risk mode computes its size when the key fires: the risk stands in for it, once a stop-loss is set
    sizeUsd: formSizeUsd(coin),
    hasPosition: (s.state?.positions ?? []).some((p) => p.coin === coin && Number(p.szi) !== 0),
    oneClick: s.state?.one_click ?? false,
    hasBook: Boolean(book && book.bids.length > 0 && book.asks.length > 0),
    formReady: popout ? popout.formReady() && (ticket !== "" || !ofTheForm(action)) : undefined,
    proposals: pendingNow(),
  };
}

export interface DeskKeyHandlers {
  /**
   * A pop-out window: its hotkeys act on `coin`, the market it shows ("" for a window of no market in particular: the desk's), it has no
   * navigation hotkeys, and `formReady` says whether the desk page's Smart Maker form has reached it. An entry goes only while
   * that form is on the market the window shows.
   */
  popout?: { coin: string; formReady(): boolean };
  togglePalette(): void;
  toggleHotkeys(): void;
  /** Setup (the desk page only) */
  openSetup?(): void;
  /** Esc with nothing else to do: close what the page itself opened (the hotkey list, the quit dialog) */
  escape(): void;
  nav(action: NavAction): void;
}

/** The timeframe of the chart this window shows: the main chart on the desk, the window's own in a pop-out. */
function setTimeframe(index: number, popout: boolean): void {
  const interval = INTERVALS[index - 1];
  if (!interval) return;
  if (popout) popInterval.set(interval);
  else {
    chartModePref.set("candles");
    candleIntervalPref.set(interval);
  }
}

/** A workspace key: the saved workspace of that number, else the classic page of that number, else nothing (and it says so). */
function switchWorkspace(id: string, now: DeskKeyHandlers): void {
  const n = numberOf(id);
  const name = workspaceByIndex(n);
  if (name) {
    layoutsMenu.set(false);
    Promise.resolve(applyWorkspace(name)).catch((error) => toastError(`Workspace ${name} not applied`, error));
    return;
  }
  // the classic page of that number: with the Experimental / Labs switch off the first two are Labs pages, so those keys do nothing (and say so)
  if (TAB_OF_ACTION[id] && (labsOn() || workspacePageHint(n, false) !== "nothing")) {
    now.nav({ nav: "tab", tab: TAB_OF_ACTION[id] });
    return;
  }
  const saved = savedLayouts.get().items.length;
  toast(`No saved workspace ${n}: ${saved === 0 ? "none is saved yet" : `${saved} saved`}. Save the screen as a workspace in the layouts menu.`, "warn");
}

/** Runs an action that may fire. The trading ones are in src/hotkeyActions.ts. */
function run(id: string, confirm: boolean, context: KeyContext, now: DeskKeyHandlers, shown?: ShownOrder): void {
  const action = actionById(id);
  if (!action) return;
  if (id === "palette") now.togglePalette();
  else if (id === "hotkey_help") now.toggleHotkeys();
  else if (id === "open_setup") now.openSetup?.();
  else if (id in CHART_COMMAND) void chartCommand("active", CHART_COMMAND[id]);
  else if (/^tf_\d$/.test(id)) setTimeframe(numberOf(id), context.popout === true);
  else if (id === "tool_rr") toolCell.set("long");
  else if (id === "tool_hline") toolCell.set("hline");
  else if (id === "key_levels") toggleOverlay("levels");
  else if (id === "toggle_sync") {
    const on = toggleSync() === "on";
    toast(`Crosshair Sync ${on ? "on" : "off"}${chartsOnScreen() < 2 ? " (it works once a second chart is shown)" : ""}`, "info");
  }
  else if (id.startsWith("workspace_")) switchWorkspace(id, now);
  else if (id in TAB_OF_ACTION) now.nav({ nav: "tab", tab: TAB_OF_ACTION[id] });
  else if (id === "open_analytics") now.nav({ nav: "analytics" });
  else if (id === "layouts_menu") now.nav({ nav: "layouts" });
  else if (id === "pop_out_chart") now.nav({ nav: "popout" });
  else if (id === "proposal_confirm" || id === "proposal_reject") runProposalKey(id === "proposal_confirm" ? "confirm" : "reject");
  else if (id === "toggle_share") toggleShare();
  else if (runDeskAction(id)) return;
  else if (id.startsWith("account_")) now.nav({ nav: "account", index: Number(id.slice("account_".length)) - 1 });
  else fireTrading(id, context.coin, confirm, shown);
}

/** The handlers of the page that listens now: what `runAction` runs an action with. */
let listening: { current: DeskKeyHandlers } | null = null;

/**
 * Runs an action of the catalogue as its key would, for the command palette's rows: the same rules say whether it may go (a
 * stale market, a missing position or size, a locked 1-click block it with the reason), the switch for the execution hotkeys and
 * the dialog the palette itself just closed do not count - choosing a row is asking for it.
 */
export function runAction(id: string, shown?: ShownOrder): void {
  const now = listening?.current;
  const action = actionById(id);
  if (!now || !action) return;
  const context: KeyContext = { ...keyContext(now, action), enabled: true, overlayOpen: false, navOverlayOpen: false, helpOverlayOpen: false, confirmOpen: false };
  const result = gateKey(action, { key: "", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, repeat: false, targetTag: "BODY", targetEditable: false }, context);
  if (!result || "ignored" in result) return;
  if ("blocked" in result) {
    toast(`${action.label} not sent: ${result.blocked}`, "warn");
    return;
  }
  run(id, result.confirm === true, context, now, shown);
}

/** An element text goes into: an input, a text area, a select or an editable box. */
function isTypingElement(el: Element | null): el is HTMLElement {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (el as HTMLElement).isContentEditable === true;
}

export function useDeskKeys(handlers: DeskKeyHandlers) {
  const latest = useRef(handlers);
  latest.current = handlers;
  useEffect(() => {
    listening = latest;
    // the density chosen in Setup applies to every window of the desk
    startDensity();
    startWorkspacePrefs();
    // the Pro switch's default is written down once the settings have been read (a fresh folder starts with the metrics off, a used one with them on)
    startPro();
    // the same for the execution log's view: orders and fills in a fresh folder, everything in one that was used before
    startLogView();
    // a closed position takes the prices of its stop out of the ticket
    const stopWatching = watchClosed({
      subscribe: subscribeStore,
      now: () => {
        const { state, sessionSeq } = getSnapshot();
        return state ? heldOn(ticketCoin(), state.positions, sessionSeq) : null;
      },
      spent: () => ticketStopServed(),
    });
    // the form of a new desk page starts with the defaults saved in Setup (a pop-out gets the desk page's form instead)
    // (and, after a reload of its tab, with the size the tab was trading with: src/formKept.ts)
    if (latest.current.popout === undefined) {
      let settled = false;
      const kept = startKeptSize({ storage: tabStorage(), reloaded: pageReloaded(), get: () => getSnapshot().makerForm, subscribe: subscribeStore, market: ticketCoin, putCoins: (coins) => !sizesWereAnew() && setMakerForm({ coins }), settled: () => settled });
      if (kept && !sizesWereAnew()) setMakerForm(kept);
      const settings = keepTicket(() => settled);
      startTradingDefaults((defaults) => {
        settled = true;
        // the size as it is in the form now: it may have been typed over since
        setMakerForm({ ...settings(defaults), ...(kept && !sizesWereAnew() ? sizeOf(getSnapshot().makerForm) : {}) });
      });
    }
    // keys saved by an older version are moved to the defaults of today once, as soon as the settings have been read (the desk page does it; a pop-out only reads)
    const stopMigrating = latest.current.popout === undefined ? prefsStore.subscribe(() => void migrateStoredBindings()) : () => {};
    if (latest.current.popout === undefined) migrateStoredBindings();
    const onKey = (event: KeyboardEvent) => {
      // the editor is waiting for a key: nothing else may take it
      if (recordingKey.get()) return;
      const now = latest.current;
      // the element the text would go into: the target of the key, or the focused one (a key sent at the window while a field has the focus is typing too)
      const eventTarget = event.target as HTMLElement | null;
      const target = isTypingElement(eventTarget) ? eventTarget : isTypingElement(document.activeElement) ? (document.activeElement as HTMLElement) : eventTarget;
      // most keys are no hotkey: they are told apart before the page is asked anything
      const action = event.isComposing ? null : actionOfEvent(currentBindings(), event);
      const context = action ? keyContext(now, action) : null;
      const hit =
        action && context
          ? gateKey(
              action,
              {
                key: event.key,
                code: event.code,
                shiftKey: event.shiftKey,
                ctrlKey: event.ctrlKey,
                altKey: event.altKey,
                metaKey: event.metaKey,
                repeat: event.repeat,
                composing: event.isComposing,
                targetTag: target?.tagName ?? "",
                targetEditable: Boolean(target?.isContentEditable),
              },
              context,
            )
          : null;
      if (hit && context) {
        event.preventDefault();
        if ("blocked" in hit) toast(`Hotkey not sent: ${hit.blocked}`, "warn");
        else if (!("ignored" in hit)) run(hit.id, "confirm" in hit && hit.confirm === true, context, now);
        return;
      }
      // Esc with no hotkey of its own to run: it closes what the page opened
      if (event.key === "Escape") now.escape();
    };
    // In the capture phase, ahead of every dialog's own Esc handler: the key that closes a dialog
    // must still find it open here, or the same Esc would go on to cancel orders.
    window.addEventListener("keydown", onKey, true);
    return () => {
      stopMigrating();
      stopWatching();
      window.removeEventListener("keydown", onKey, true);
      if (listening === latest) listening = null;
    };
  }, []);
}
