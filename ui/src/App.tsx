import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { BottomPanel } from "./components/BottomPanel";
import { ChasePanel } from "./components/ChasePanel";
import { CommandPalette } from "./components/CommandPalette";
import { ConnectAiHost } from "./components/ConnectAi";
import { AgentInvalidBanner, HotkeysOverlay, LinkLostBar, ModeBanner, SessionBanner, StartupBanner, ToastHost } from "./components/DeskChrome";
import { ProposalsToasts } from "./components/ProposalsToasts";
import { ShareCorner, useShareKey, useShareNet } from "./components/ShareMode";
import { ConnectWalletPage } from "./components/ConnectWalletPage";
import { DemoLockModal } from "./components/DemoLockModal";
import { ConnectWizardHost } from "./components/wizard/ConnectWizard";
import { cockpitPref } from "./deskPrefs";
import { GuardPanel } from "./components/GuardPanel";
import { LabsNotice } from "./components/Labs";
import { KerfMark } from "./components/KerfLogo";
import { MarketPanel } from "./components/MarketPanel";
import { PairsPanel } from "./components/PairsPanel";
import { EmergencyBar, PanelBoundary } from "./components/PanelBoundary";
import { formChannel, PopoutApp } from "./components/Popout";
import { RadarPanel } from "./components/RadarPanel";
import { ResidualAlert } from "./components/ResidualAlert";
import { TightNav } from "./components/TightNav";
import { FlattenHost } from "./components/RiskControls";
import { SetupModal } from "./components/SetupModal";
import { useFirstRun } from "./components/setup/firstRun";
import { TopBar } from "./components/TopBar";
import { ErrorLine } from "./components/ui";
import { WorkspaceDialogs } from "./components/workspace/WorkspaceDialogs";
import { WorkspaceControls, WorkspaceBar } from "./components/workspace/WorkspaceBar";
import { WorkspaceView } from "./components/workspace/WorkspaceView";
import { popOutMainChart, selectSavedAccount, setupRequest } from "./deskActions";
import { useDeskKeys } from "./deskKeys";
import { isOpenEntry } from "./entry";
import { errorText, explainError } from "./errors";
import { cx, fmtTickPx, rounded, symbolOf } from "./format";
import { GUARD_TAB_TIP } from "./glossary";
import { startFormSync } from "./formSync";
import { LABS_NAME, effectiveMainTab, isLabsMainTab, useLabs } from "./labs";
import type { NavAction } from "./hotkeys";
import { closeLayoutsMenu, loadLayouts, startWorkspace, toggleLayoutsMenu, workspaceReady } from "./layoutStore";
import { alertToast, dmsRequirementText } from "./notices";
import { parsePop } from "./popout";
import { setBottomTab } from "./prefs";
import { play, useExecutionSounds } from "./sound";
import { noteModeAnswer } from "./modeLine";
import { startPrefs } from "./prefsStore";
import { get, getSnapshot, onModeAnswer, onPush, post, quitEngine, reconnectNow, setTab, subscribeStore, useStore } from "./store";
import { shareHidesAmounts } from "./shareMode";
import { toast } from "./toast";
import { addPanel, leaveMaximise, workspaceCell } from "./workspace";
import { isClassic, kindForMainTab } from "./workspaceTree";

const TAB_NAMES: Record<string, string> = { radar: "Edge Radar", pairs: "Pairs / Spread", smart: "Smart Maker & Ladder", guard: "HIP-3 Guard" };

/** What a failed dialog leaves: the reason and a way out. */
function DialogFailed(props: { error: Error; close: () => void }) {
  return (
    <div className="fixed inset-0 z-[70] flex items-start justify-center bg-scrim/60 pt-24" role="alert">
      <div className="panel flex max-w-[440px] flex-col gap-2 p-4 text-read">
        <span className="break-words font-semibold text-ask">This dialog failed to draw: {errorText(props.error) || "no reason given"}</span>
        <span className="text-fg-dim">The desk behind it works. Close it and open it again; if it fails again, reload the page.</span>
        <button type="button" className="btn btn-sm self-start px-2" onClick={props.close}>
          Close
        </button>
      </div>
    </div>
  );
}

/**
 * QUIT ENGINE's confirmation, from the header, the palette and Setup (Setup closes first). It is on top of everything, its confirm button has the
 * focus (Enter confirms, Esc cancels), one click sends exactly one `POST /api/quit`, and the button then reads "Quitting..." and takes no second
 * press. The page shows the stopped screen once the engine answered, or once its connection dropped (a core that exits before it answers
 * has quit): the store does both and tells the other windows of the desk (`quitEngine`). An error answer keeps the dialog with the reason.
 */
function QuitDialog(props: { onClose: () => void }) {
  const stops = useStore((s) => s.state?.stops.filter((b) => b.status === "armed" || b.status === "resizing" || b.status === "arming").length) ?? 0;
  const running = useStore((s) =>
    s.state
      ? s.state.chases.filter((c) => !c.outcome).length +
        s.state.routers.filter((r) => !r.outcome).length +
        s.state.twaps.filter((t) => !t.outcome).length +
        s.state.ladders.filter((l) => !l.finished_ms).length +
        s.state.pairs.filter((p) => p.state === "opening" || p.state === "open" || p.state === "closing").length
      : 0,
  );
  const positions = useStore((s) => s.state?.exposure.positions) ?? 0;
  const live = useStore((s) => s.hello?.exec_mode === "live");
  const dmsRequirement = useStore((s) => s.state?.dms.requirement);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // one request per dialog, whoever asks: the button, Enter, a key held down
  const sent = useRef(false);
  const confirm = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  const quit = async () => {
    if (sent.current) return;
    sent.current = true;
    setBusy(true);
    setError("");
    try {
      // one request; once the engine has quit the stopped screen takes the place of the desk, this dialog with it
      await quitEngine();
    } catch (e) {
      sent.current = false;
      setBusy(false);
      setError(`The engine did not confirm the quit. ${explainError(e)}`);
    }
  };
  const latest = useRef({ busy, quit, onClose: props.onClose });
  latest.current = { busy, quit, onClose: props.onClose };

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    confirm.current?.focus();
    // in the capture phase and stopped here: the key belongs to this dialog, not to the window it was opened from
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopImmediatePropagation();
        event.preventDefault();
        if (!latest.current.busy) latest.current.onClose();
      } else if (event.key === "Enter") {
        // Enter on Cancel is its own press; anywhere else it confirms
        if (document.activeElement === cancel.current) return;
        event.stopImmediatePropagation();
        event.preventDefault();
        void latest.current.quit();
      } else if (event.key === "Tab") {
        // the focus stays between the two buttons
        event.preventDefault();
        const items = Array.from(panel.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []);
        if (items.length === 0) return;
        const at = items.indexOf(document.activeElement as HTMLElement);
        items[at < 0 ? 0 : (at + (event.shiftKey ? -1 : 1) + items.length) % items.length].focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      before?.focus?.();
    };
  }, []);

  // a portal and above every other dialog: nothing may stand over the button that stops the engine
  return createPortal(
    <div data-overlay data-quit-dialog className="fixed inset-0 z-[75] flex items-start justify-center bg-scrim/70 pt-28" onMouseDown={() => !busy && props.onClose()}>
      <div ref={panel} className="panel w-[480px] max-w-full bg-ink-850" role="dialog" aria-modal="true" aria-label="Quit engine" onMouseDown={(e) => e.stopPropagation()}>
        <div className="border-b border-line px-4 py-3 text-value font-bold uppercase tracking-[0.16em] text-fg">Quit engine?</div>
        <div className="space-y-2.5 p-4 text-read text-fg-dim">
          <div>
            <div className="label mb-1">Removed now</div>
            <ul className="space-y-0.5">
              <li className="flex gap-2">
                <span className="w-3 shrink-0 font-bold text-ask">×</span>
                <span>
                  KERF's working limit orders{running > 0 && <span className="text-fg"> ({running} task{running === 1 ? "" : "s"} running)</span>}: Smart Maker, Passive TWAP, Ladder grids and their take-profits, the
                  resting entry of every pair
                </span>
              </li>
              <li className="flex gap-2">
                <span className="w-3 shrink-0 font-bold text-ask">×</span>
                <span>
                  the dead man's switch is disarmed, so it can never fire later on orders you placed elsewhere
                  <span className="block text-read text-fg-faint">{dmsRequirementText(dmsRequirement)}</span>
                </span>
              </li>
            </ul>
          </div>
          <div>
            <div className="label mb-1">Never touched</div>
            <ul className="space-y-0.5">
              <li className={cx("flex gap-2", stops > 0 && "rounded-ctl border border-ink-600 bg-ink-800 px-2 py-1 text-fg")}>
                <span className="w-3 shrink-0 font-bold text-bid">✓</span>
                <span>
                  <b className="font-semibold">Exchange SL</b> -{" "}
                  {stops === 0
                    ? "protective stop orders on Hyperliquid are left exactly as they are."
                    : live
                      ? `${stops === 1 ? "1 stop stays" : `${stops} stops stay`} on Hyperliquid and keep protecting your position${stops === 1 ? "" : "s"} after KERF closes.`
                      : `${stops === 1 ? "1 simulated stop ends" : `${stops} simulated stops end`} with this paper session; in live mode they stay on Hyperliquid and keep protecting the position.`}
                </span>
              </li>
              <li className="flex gap-2">
                <span className="w-3 shrink-0 font-bold text-bid">✓</span>
                <span>open positions{positions > 0 && <span className="text-fg"> ({positions})</span>} - use FLATTEN ALL first if you want to be flat</span>
              </li>
              <li className="flex gap-2">
                <span className="w-3 shrink-0 font-bold text-bid">✓</span>
                <span>orders you placed by hand (1-click in the book, or on the exchange)</span>
              </li>
            </ul>
          </div>
          <p className="text-read text-fg-faint">Ctrl+C in the console does exactly the same.</p>
          <ErrorLine message={error} />
        </div>
        <div className="flex justify-end gap-2 border-t border-line px-4 py-3">
          <button ref={cancel} type="button" className="btn" disabled={busy} onClick={props.onClose}>
            Cancel
          </button>
          <button ref={confirm} type="button" className="btn btn-ask" disabled={busy} data-quit-confirm onClick={() => void quit()}>
            {busy ? "Quitting..." : "Quit engine"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function StoppedScreen() {
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-ink-950" role="status" data-stopped-screen>
      <div className="flex flex-col items-center text-center">
        <KerfMark size={56} />
        <div className="mt-5 text-value font-bold tracking-[0.2em] text-fg" data-stopped-title>
          KERF Stopped
        </div>
        <div className="mt-2 text-read text-fg-dim">Every task was stopped and the local engine has exited. You can close this tab.</div>
        <div className="mt-1 text-read text-fg-faint">Start kerf.exe again to come back: this tab reconnects when you return to it.</div>
        <button type="button" className="btn mt-4" data-stopped-reconnect title="Look for a running KERF engine now" onClick={reconnectNow}>
          Reconnect
        </button>
      </div>
    </div>
  );
}

// engine alerts become toasts with their sound; old alerts are not replayed on page load
function useAlertToasts() {
  const alerts = useStore((s) => s.state?.alerts);
  const lastSeen = useRef<number | null>(null);
  useEffect(() => {
    if (!alerts) return;
    const newest = alerts[0]?.id ?? 0;
    if (lastSeen.current === null) {
      lastSeen.current = newest;
      return;
    }
    // a new core (network/mode/account switch, restarted engine) numbers alerts from 1 again, so
    // they are all new; within one core the ids only go up, so a reconnect replays nothing
    if (newest < lastSeen.current) lastSeen.current = 0;
    const fresh = alerts.filter((a) => a.id > (lastSeen.current ?? 0));
    if (fresh.length === 0) return;
    lastSeen.current = newest;
    if (fresh.some((a) => a.level === "critical")) play("alarm");
    else if (fresh.some((a) => a.sound === "signal")) play("signal");
    // a spot market by its name: a carry's funding-flip exit is raised on its spot coin (@107)
    const markets = getSnapshot().marketByCoin;
    for (const alert of [...fresh].reverse()) {
      const { text, tone, title } = alertToast(alert, markets);
      toast(text, tone, title);
    }
  }, [alerts]);
}

// Tab title: "NVDA 130.65 | KERF", with the unrealized PnL of open positions added after the
// price. Read from the store once a second so nothing re-renders for it.
function useDocumentTitle() {
  useEffect(() => {
    let last = "";
    const update = () => {
      const s = getSnapshot();
      const coin = s.state?.selected.coin;
      let title = "KERF - Microstructure Execution Desk";
      if (coin) {
        const market = s.marketByCoin.get(coin);
        const book = s.book && s.book.coin === coin ? s.book : null;
        const bid = book ? Number(book.bids[0]?.[0]) : NaN;
        const ask = book ? Number(book.asks[0]?.[0]) : NaN;
        const px = bid > 0 && ask > 0 ? (bid + ask) / 2 : (s.mids[coin] ?? market?.mark);
        const open = (s.state?.positions ?? []).filter((p) => Number(p.szi) !== 0);
        const pnl = open.reduce((sum, p) => sum + (p.upnl ?? 0), 0);
        const price = px && px > 0 ? ` ${fmtTickPx(px, market?.sz_decimals ?? 2, market?.px_max_decimals)}` : "";
        const cents = rounded(pnl, 2);
        // share mode hides the result: the tab of a streamed window must not carry it
        const tail = open.length > 0 && !shareHidesAmounts() ? ` · ${cents >= 0 ? "+" : "-"}$${Math.abs(cents).toFixed(2)}` : "";
        // a spot pair by its name ("HYPE/USDC"), never its coin ("@107")
        title = `${market?.kind === "spot" && market.name ? market.name : symbolOf(coin)}${price}${tail} | KERF`;
      }
      if (title !== last) {
        last = title;
        document.title = title;
      }
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, []);
}

function DeskApp() {
  const chosenTab = useStore((s) => s.tab);
  // Edge Radar and Pairs / Spread are Labs modules: with the switch off the tab that shows is Smart Maker & Ladder
  const labs = useLabs();
  const tab = effectiveMainTab(chosenTab, labs);
  const [setup, setSetup] = useState(false);
  const [hotkeys, setHotkeys] = useState(false);
  const [palette, setPalette] = useState(false);
  const [quit, setQuit] = useState(false);
  const makers = useStore((s) => (s.state ? s.state.chases.filter((c) => !c.outcome).length + s.state.routers.filter((r) => !r.outcome).length + s.state.twaps.filter((t) => !t.outcome).length + s.state.entries.filter(isOpenEntry).length : 0));
  const ladders = useStore((s) => s.state?.ladders.filter((l) => !l.finished_ms).length) ?? 0;
  const pairs = useStore((s) => s.state?.pairs.filter((p) => p.state !== "closed" && p.state !== "reverted" && p.state !== "failed").length) ?? 0;
  const tripped = useStore((s) => s.state?.guard.coins.filter((c) => c.status === "tripped").length) ?? 0;
  const watched = useStore((s) => s.state?.guard.coins.length) ?? 0;
  const arbs = useStore((s) => s.radar?.arbs.length) ?? 0;
  const cockpit = cockpitPref.use();
  // the screen: CLASSIC is the fixed page below, any other workspace is panels; it waits until the settings that hold it have been read
  const classic = isClassic(workspaceCell.use().ws);
  const ready = workspaceReady.use();
  // the page's own choice follows what shows (a layout, a key or a saved choice may have named a hidden tab); not before the settings have been
  // read, and not on a free workspace (it has no main tabs, and a tab that changes there would open a panel)
  useEffect(() => {
    if (ready && classic && chosenTab !== tab) setTab(tab);
  }, [ready, classic, chosenTab, tab]);
  useExecutionSounds();
  useAlertToasts();
  useDocumentTitle();
  // share mode: the page follows the other windows of the desk, and is drawn again when the mode changes
  useShareNet();
  const shareKey = useShareKey();

  const onNav = (action: NavAction) => {
    if (action.nav === "layouts") {
      toggleLayoutsMenu();
      return;
    }
    closeLayoutsMenu();
    if (action.nav === "tab") {
      // a key bound to a Labs page does nothing while the switch is off, and says why
      if (isLabsMainTab(action.tab) && !labs) {
        toast(`${TAB_NAMES[action.tab]} is a Labs module: switch on ${LABS_NAME} in Setup -> Workspace`, "info");
        return;
      }
      // on a free workspace the main tabs are panels: the one asked for is shown (opened if it is not)
      const kind = kindForMainTab(action.tab);
      if (kind && !isClassic(workspaceCell.get().ws)) addPanel(kind);
      setTab(action.tab);
    } else if (action.nav === "analytics") setBottomTab("analytics");
    else if (action.nav === "popout") popOutMainChart();
    else void selectSavedAccount(action.index);
  };
  useDeskKeys({
    togglePalette: () => setPalette((open) => !open),
    toggleHotkeys: () => setHotkeys((open) => !open),
    openSetup: () => setSetup(true),
    escape: () => {
      setHotkeys(false);
      // (QUIT ENGINE's dialog takes its own Esc: it ignores it while its request is out)
      // a confirmation opened from the layouts menu answers this Esc itself; the menu stays under it
      if (!document.querySelector('[aria-modal="true"]')) closeLayoutsMenu();
      // the panel that fills the workspace gives it back (not while a menu or a dialog is open: it has this Esc, nor while a field has the focus)
      const field = document.activeElement as HTMLElement | null;
      const typing = field !== null && (field.tagName === "INPUT" || field.tagName === "TEXTAREA" || field.tagName === "SELECT" || field.isContentEditable);
      if (!typing && !document.querySelector("[data-overlay]")) leaveMaximise();
    },
    nav: onNav,
  });

  // a first start (no account, the wallet wizard never shown) opens Setup on Account & Mode by itself, once
  useFirstRun();

  // the Multi-Account Desk links an account that lacks an agent to its Setup step (src/deskActions.ts)
  useEffect(() => setupRequest.subscribe(() => setSetup(true)), []);

  // the desk opens itself in the system browser at /#setup when a browser wallet has to sign: Setup opens once
  useEffect(() => {
    if (location.hash !== "#setup") return;
    setSetup(true);
    history.replaceState(null, "", location.pathname + location.search);
  }, []);

  // the saved layouts, the workspace of this window (read from the settings, saved when it changes), and the Smart Maker form for the pop-outs of this browser
  useEffect(() => {
    void loadLayouts();
    return startWorkspace();
  }, []);
  useEffect(() => {
    const sync = startFormSync({ role: "desk", channel: formChannel(), get: () => getSnapshot().makerForm, apply: () => {}, subscribe: subscribeStore });
    return () => sync.stop();
  }, []);

  const tabButton = (id: typeof tab, label: ReactNode, title?: string) => (
    <button type="button" role="tab" aria-selected={tab === id} className={cx("tab main-tab whitespace-nowrap px-4 py-2.5", tab === id && "tab-main-on")} onClick={() => setTab(id)} title={title}>
      {label}
    </button>
  );
  const count = (n: number, tone: "neutral" | "alert" = "neutral") =>
    n > 0 && <span className={cx("num ml-1.5 rounded-[3px] px-1 text-read font-semibold", tone === "alert" ? "pulse bg-ask text-ink-950" : "bg-ink-700 text-fg-strong")}>{n}</span>;

  return (
    <div key={shareKey} className="flex h-full flex-col bg-ink-950" data-cockpit-root={cockpit}>
      <PanelBoundary name="Header" fallback={(error, retry) => <EmergencyBar error={error} retry={retry} />}>
        <TopBar onSetup={() => setSetup(true)} onHotkeys={() => setHotkeys(true)} onSearch={() => setPalette(true)} onQuit={() => setQuit(true)} />
      </PanelBoundary>
      <ModeBanner />
      <LinkLostBar />
      <PanelBoundary name="Window control" fallback={() => null}>
        <SessionBanner />
        <AgentInvalidBanner onSetup={() => setSetup(true)} />
        <StartupBanner />
      </PanelBoundary>
      <PanelBoundary name="Residual position" fallback={() => null}>
        <ResidualAlert />
      </PanelBoundary>
      <PanelBoundary name="Labs modules" fallback={() => null}>
        <LabsNotice />
      </PanelBoundary>
      <div className="flex min-h-0 flex-1 gap-[var(--k-gap,6px)] p-[var(--k-gap,6px)]">
        {!ready ? (
          <div className="min-w-0 flex-1" data-workspace-loading />
        ) : !classic ? (
          <main className="flex min-w-0 flex-1 flex-col gap-[var(--k-gap,6px)]">
            <PanelBoundary name="Workspace bar" fallback={() => null}>
              <WorkspaceBar />
            </PanelBoundary>
            <div className="min-h-0 flex-1">
              <PanelBoundary name="Workspace">
                <WorkspaceView />
              </PanelBoundary>
            </div>
          </main>
        ) : (
          <>
            <PanelBoundary name="Markets and order book">
              <MarketPanel />
            </PanelBoundary>
            <main className="flex min-w-0 flex-1 flex-col gap-[var(--k-gap,6px)]" data-classic-main>
              <div className="panel flex shrink-0 items-stretch">
                <TightNav className="main-tabs flex min-w-0 flex-1 items-stretch overflow-x-auto px-1" role="tablist" aria-label="Main tabs">
                {labs &&
                  tabButton(
                    "radar",
                    <>
                      Edge Radar {arbs > 0 && <span className="num ml-1 text-fg-faint">{arbs}</span>}
                      <span className="pulse ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-fg-dim align-middle" />
                    </>,
                    "Live scanner of every market: cross-deployer gaps, oracle dislocations, funding carry, thin books",
                  )}
                {labs && tabButton("pairs", <>Pairs / Spread {count(pairs)}</>)}
                {tabButton("smart", <>Smart Maker &amp; Ladder {count(makers + ladders)}</>, "Post-only execution with the Anti-Snipe Shield, live book impact, exchange stops, the scaled wick-catcher ladder and the Passive TWAP")}
                {tabButton("guard", <>HIP-3 Guard {tripped > 0 ? count(tripped, "alert") : watched > 0 && <span className="num ml-1 text-fg-faint">{watched}</span>}</>, GUARD_TAB_TIP)}
                </TightNav>
                <div className="flex shrink-0 items-center gap-2 border-l border-line px-2">
                  <WorkspaceControls compact />
                </div>
              </div>
              {/* (its floor while the bottom panel has its usual height is in index.css: a banner takes its room from the bottom panel) */}
              <div className="min-h-0 flex-1" data-classic-content>
                {/* a new tab gets a fresh boundary: a failed tab never sticks to the next one */}
                <PanelBoundary key={tab} name={TAB_NAMES[tab]}>
                  {tab === "radar" && <RadarPanel />}
                  {tab === "smart" && <ChasePanel />}
                  {tab === "pairs" && <PairsPanel />}
                  {tab === "guard" && <GuardPanel />}
                </PanelBoundary>
              </div>
              <PanelBoundary name="Execution log, orders and positions">
                <BottomPanel />
              </PanelBoundary>
            </main>
          </>
        )}
      </div>
      <PanelBoundary name="Notifications" fallback={() => null}>
        <ToastHost />
      </PanelBoundary>
      <PanelBoundary name="Agent proposals" fallback={() => null}>
        <ProposalsToasts />
      </PanelBoundary>
      <ShareCorner />
      <PanelBoundary name="Dialog" fallback={(error, retry) => <DialogFailed error={error} close={() => (retry(), setSetup(false), setHotkeys(false), setPalette(false), setQuit(false))} />}>
        {setup && <SetupModal onClose={() => setSetup(false)} onQuit={() => (setSetup(false), setQuit(true))} />}
        {hotkeys && <HotkeysOverlay onClose={() => setHotkeys(false)} />}
        {palette && <CommandPalette onClose={() => setPalette(false)} onSetup={() => setSetup(true)} onHotkeys={() => setHotkeys(true)} onQuit={() => setQuit(true)} />}
        {quit && <QuitDialog onClose={() => setQuit(false)} />}
        <WorkspaceDialogs />
        <FlattenHost />
        <ConnectWizardHost />
        <ConnectAiHost leaveSetup={() => setSetup(false)} />
        <DemoLockModal />
      </PanelBoundary>
    </div>
  );
}

/** The desk opens the system browser at `/#connect-wallet` when the wallet has to sign: that page is the wallet flow alone. */
const CONNECT_WALLET_HASH = "#connect-wallet";

export default function App() {
  // the settings that survive a restart (the chart's choices, the hotkeys, the workspace) are read once, whichever window this is
  useEffect(() => startPrefs({ get, post, onPush }), []);
  // what an answer of the account and session routes says of the mode (PAPER and why, LIVE ready or not) is said in place at once
  useEffect(() => onModeAnswer((answer) => noteModeAnswer(answer, getSnapshot().hello)), []);
  const [pop] = useState(() => parsePop(location.search));
  const [connect] = useState(() => location.hash === CONNECT_WALLET_HASH);
  // The engine was stopped on purpose, from this window or any other one of the desk: every window (the desk, a pop-out, the wallet page)
  // shows the same stopped screen and asks for nothing. What it showed unmounts; it is drawn again when a socket of the desk opens.
  const stopped = useStore((s) => s.engineStopped);
  if (stopped) return <StoppedScreen />;
  if (pop) return <PopoutApp request={pop} />;
  return connect ? <ConnectWalletPage /> : <DeskApp />;
}
