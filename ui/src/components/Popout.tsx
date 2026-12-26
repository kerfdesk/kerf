// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A pop-out window: one panel of the desk alone, live, in a window of its own. It is the same page
// as the desk with `?pop=` in its address, so it connects to the core by itself (the store does
// that as it loads) and has the palette and the execution hotkeys. What a pop-out has no use for - the
// tabs, the layouts, Setup, the engine's quit - is left out; the PAPER / LIVE strip stays.

import { CopyByHandHost } from "./CopyByHand";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { popoutForm } from "../chartTrade";
import { useDeskKeys } from "../deskKeys";
import { modesShell } from "../deskShell";
import { labsOn } from "../labs";
import { useBindings } from "../hotkeyBindings";
import { paletteButtonLabel, paletteButtonTitle, popFormTitle } from "../keyTitles";
import { startFormSync, type SyncChannel } from "../formSync";
import { cx, fmtTickPx, pxAlone } from "../format";
import { marketName, nameOf } from "../carry";
import { isBotsPopKind, popChartCoin, popName, popTitle, popTrades, popWindowName, type PopRequest } from "../popout";
import { ALIVE_EVERY_MS, channelName, readPopMessage } from "../popTrack";
import { recordOwnPlace } from "../popPlaces";
import { windowIpc } from "../external";
import { popInterval } from "../popoutState";
import { chooseLinked, hearDeskTicket, ownTicketCoin, setLinkChoice, subscribeLinks, useLinkChoice, useLinkedCoin, useTicketCoin } from "../linkStore";
import { MarketButton } from "./desk/MarketsMenu";
import { LinkChip } from "./LinkChip";
import type { CandleInterval } from "../types";
import { formElsewhere, getSnapshot, post, replaceMakerForm, subscribeStore, useStore } from "../store";
import { share } from "../shareMode";
import { toastError } from "../toast";
import { AlertsTab } from "./AlertsTab";
import { AnalyticsView } from "./AnalyticsView";
import { ExecutionLog, Orders, Positions } from "./BottomPanel";
import { ChartWindow, MiniSeg, TimeframeSeg } from "./ChartDock";
import { CommandPalette } from "./CommandPalette";
import { EarnsHost } from "./HowKerfEarns";
import { HotkeysOverlay, LinkLostBar, ModeBanner, PopLiveChip, SessionBanner, ToastHost } from "./DeskChrome";
import { KerfMark } from "./KerfLogo";
import { ShareChip, ShareCorner, useShareKey, useShareNet } from "./ShareMode";
import { Dom } from "./MarketPanel";
import { EmergencyBar, PanelBoundary } from "./PanelBoundary";
import { BulkBar, PositionDialogs, useReverseToasts } from "./PositionActions";
import { FlattenHost, KillSwitches } from "./RiskControls";
import { OneClickQuestion } from "./OneClickQuestion";
import { BotsWindow } from "./workspace/BotsWindow";
import { PanelBody } from "./workspace/panels";
import { workspaceCell } from "../workspace";
import { normalise } from "../workspaceTree";

/** The channel the desk page sends its Smart Maker form on (see formSync.ts); null where the browser has none. */
export function formChannel(): SyncChannel | null {
  try {
    return typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("kerf-desk-form");
  } catch {
    return null;
  }
}

/** The tab's title: the market and its price, or the panel. */
function usePopTitle(request: PopRequest, coin: string, interval: CandleInterval) {
  useEffect(() => {
    let last = "";
    const update = () => {
      const s = getSnapshot();
      const market = s.marketByCoin.get(coin);
      const px = coin ? (s.mids[coin] ?? market?.mark) : undefined;
      const price = px && px > 0 ? pxAlone(fmtTickPx(px, market?.sz_decimals ?? 2, market?.px_max_decimals), market?.quote) : "";
      const title = popTitle(request, coin ? marketName(coin, market) : "", price, interval, { labs: labsOn(), modes: modesShell() });
      if (title !== last) {
        last = title;
        document.title = title;
      }
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [request, coin, interval]);
}

function Body(props: { request: PopRequest; coin: string; interval: CandleInterval }) {
  const { request } = props;
  const waiting = <div className="flex h-full items-center justify-center text-read text-fg-faint">Waiting for a market…</div>;
  switch (request.panel) {
    case "chart":
      return <section className="panel h-full min-h-0 overflow-hidden">{props.coin ? <ChartWindow coin={props.coin} interval={props.interval} /> : waiting}</section>;
    case "dom":
      return <Dom popout />;
    case "positions":
      return (
        <section className="panel h-full overflow-auto">
          <Positions />
        </section>
      );
    case "orders":
      return (
        <section className="panel h-full overflow-auto">
          <Orders />
        </section>
      );
    case "log":
      return (
        <section className="panel h-full overflow-auto">
          <ExecutionLog />
        </section>
      );
    case "alerts":
      return (
        <section className="panel h-full min-h-0">
          <AlertsTab />
        </section>
      );
    case "panel":
      return (
        <section className="panel h-full min-h-0 overflow-hidden" data-ws-body data-ws-body-kind={request.kind}>
          {request.kind && (isBotsPopKind(request.kind) ? <BotsWindow kind={request.kind} /> : <PanelBody kind={request.kind} id={request.kind} />)}
        </section>
      );
    default:
      return (
        <section className="panel h-full min-h-0 overflow-hidden">
          <AnalyticsView layout="dock" />
        </section>
      );
  }
}

/** What the Smart Maker keys of this window would send: the desk page's Smart Maker form, once it has arrived. */
function PopFormNote(props: { ready: boolean; /** the market this window shows */ coin: string }) {
  const form = useStore((s) => s.makerForm);
  const ticket = useTicketCoin();
  const token = useStore((s) => (ticket ? nameOf(ticket, s.marketByCoin) : ""));
  // the keys send the order entry's order while it is on this window's market; on another one they send nothing, and this says so in amber
  const other = props.ready && ticket !== "" && ticket !== props.coin;
  const bindings = useBindings();
  const size = share.amount(
    form.sizing === "usd" ? `$${form.usd || "0"}` : form.sizing === "size" ? `${form.coins || "0"} coins` : form.sizing === "risk" ? `risk $${form.risk || "0"}` : `risk ${form.riskPct || "0"}% equity`,
  );
  return (
    <span className={cx("num min-w-0 truncate text-read", other ? "text-amber" : "text-fg-faint")} data-pop-form={props.ready ? size : ""} data-pop-form-market={ticket} title={popFormTitle(bindings)}>
      {!props.ready ? "hotkeys wait for the desk's form" : other ? `entry keys off: the order panel is on ${token}` : `hotkeys: ${token ? `${token} ` : ""}${size}`}
    </span>
  );
}

/**
 * A window of a panel of the workspace says to the desk that it is there, every two seconds, and that
 * it is leaving; the desk that popped the panel out brings it back when the window is gone, and asks
 * the window to close when the panel is brought back by hand.
 */
function useDeskLink(request: PopRequest) {
  useEffect(() => {
    const name = popWindowName(request);
    let channel: BroadcastChannel | null = null;
    try {
      channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(channelName(location.port));
    } catch {
      channel = null;
    }
    if (!channel) return;
    const say = (kind: "alive" | "closed") => {
      try {
        channel?.postMessage({ kind, name });
      } catch {
        // the desk catches up by asking the window or by its silence
      }
    };
    channel.onmessage = (event: MessageEvent) => {
      const message = readPopMessage(event.data);
      if (message?.kind === "close" && message.name === name) {
        // the desk's own window (kerf.exe): the window is the shell's, so the page asks it to close it; a browser closes the window with the page
        windowIpc()?.postMessage(JSON.stringify({ close: true }));
        window.close();
      }
      // a desk that has just started asks which windows are still there
      else if (message?.kind === "ping") say("alive");
    };
    say("alive");
    const timer = window.setInterval(() => say("alive"), ALIVE_EVERY_MS);
    const leaving = () => say("closed");
    window.addEventListener("pagehide", leaving);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("pagehide", leaving);
      channel?.close();
    };
  }, [request]);
}

/**
 * A window in a browser writes down where it stands and how large it is (a browser tells a page nothing when its window is moved, so
 * the window looks once a second and when it is sized or left): the next window of this panel opens there. The desk's own window
 * (kerf.exe) keeps the places itself, monitors and all, and nothing is written here.
 */
function usePlaceMemory(request: PopRequest, native: boolean | undefined) {
  useEffect(() => {
    // not until the desk has said which of the two it is
    if (native !== false) return;
    const look = () => recordOwnPlace(request);
    const timer = window.setInterval(look, 1_000);
    window.addEventListener("resize", look);
    window.addEventListener("pagehide", look);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("resize", look);
      window.removeEventListener("pagehide", look);
    };
  }, [request, native]);
}

export function PopoutApp(props: { request: PopRequest }) {
  const { request } = props;
  // a panel of the workspace alone: the one panel is the whole workspace of this window, so what it keeps of its own (a view) has a place
  useState(() => {
    if (request.panel === "panel" && request.kind && !isBotsPopKind(request.kind)) workspaceCell.set({ ws: normalise({ root: { type: "stack", id: "", panels: [request.kind], active: request.kind }, panels: { [request.kind]: { kind: request.kind } } }), name: null, dirty: false });
    return true;
  });
  useDeskLink(request);
  usePlaceMemory(request, useStore((state) => (state.hello ? state.hello.window?.shown === "native" : undefined)));
  // share mode: the window follows the desk's (a window opened from a desk that has it on starts with it on), and is drawn again when it changes
  useShareNet();
  const shareKey = useShareKey();
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  const ready = useStore((s) => s.state !== null && s.markets.length > 0);
  const positions = useStore((s) => s.state?.positions.filter((p) => Number(p.szi) !== 0).length) ?? 0;
  const [palette, setPalette] = useState(false);
  const [hotkeys, setHotkeys] = useState(false);
  const bindings = useBindings();
  // a chart follows the market selected on the desk (FOLLOW DESK, on by default) or keeps the one
  // it has (PINNED); one opened on a market of its own address shows it until the desk's selection
  // moves, and without one in the address it takes the market on the desk when it opens
  const [fixed, setFixed] = useState(request.coin ?? "");
  const seen = useRef<string | null | undefined>(undefined);
  // the window's link: Blue follows the desk's selection (FOLLOW DESK), no colour keeps its market (PINNED), another colour follows that colour in every window
  const choice = useLinkChoice("pop");
  const group = useLinkedCoin("pop") ?? "";
  const follow = choice !== "none";
  const interval = popInterval.use();
  const [formReady, setFormReady] = useState(false);
  const formReadyRef = useRef(false);
  formReadyRef.current = formReady;
  // a Shift+Click on this window's chart waits for the desk page's Smart Maker form, like the execution hotkeys
  useEffect(() => popoutForm.set(formReady), [formReady]);
  useReverseToasts();

  useEffect(() => {
    if (request.panel !== "chart" || !selected) return;
    if (choice !== "blue" && choice !== "none") {
      // another colour: the market that colour follows
      seen.current = null;
      if (group && group !== fixed) setFixed(group);
      return;
    }
    const next = popChartCoin(fixed, selected, seen.current, follow);
    seen.current = follow ? selected : null;
    if (next !== fixed) setFixed(next);
  }, [request, fixed, selected, follow, choice, group]);

  // the DOM ladder follows the market the core has selected (it streams one book): the one asked for is selected once
  const asked = useRef(false);
  useEffect(() => {
    if (request.panel !== "dom" || !request.coin || !ready || asked.current) return;
    asked.current = true;
    if (getSnapshot().state?.selected.coin === request.coin) return;
    post("/api/select", { coin: request.coin }).catch((error) => toastError(`${request.coin}: market not selected`, error));
  }, [request, ready]);

  // the Smart Maker form of the desk page, for the execution hotkeys
  useEffect(() => {
    const sync = startFormSync({ role: "popout", channel: formChannel(), get: () => getSnapshot().makerForm, apply: replaceMakerForm, market: ownTicketCoin, elsewhere: formElsewhere, subscribe: (heard) => {
        const stops = [subscribeStore(heard), subscribeLinks(heard)];
        return () => stops.forEach((stop) => stop());
      }, onForm: (market) => {
        hearDeskTicket(market);
        setFormReady(true);
      } });
    return () => sync.stop();
  }, []);

  const coin = request.panel === "chart" ? fixed : request.panel === "dom" ? group || selected : "";
  // the Footprint and the Derivatives window draw the desk's market; a list (positions, orders, the log) shows none in particular
  const shows = coin || (request.kind === "footprint" || request.kind === "derivs" ? selected : "");
  usePopTitle(request, coin, interval);
  useDeskKeys({
    popout: { coin: shows, formReady: () => formReadyRef.current },
    togglePalette: () => setPalette((open) => !open),
    toggleHotkeys: () => setHotkeys((open) => !open),
    escape: () => setHotkeys(false),
    nav: () => {},
  });

  const name = useStore((s) => (coin ? marketName(coin, s.marketByCoin.get(coin)) : ""));
  const trades = popTrades(request);
  const head: ReactNode =
    request.panel === "chart" ? (
      <>
        <TimeframeSeg value={interval} onChange={(next) => popInterval.set(next)} />
        <MiniSeg
          value={follow ? "follow" : "pinned"}
          onChange={(next) => setLinkChoice("pop", next === "follow" ? "blue" : "none", fixed)}
          options={[
            { value: "follow", label: "Follow desk", title: "the chart shows the market selected on the desk, and changes with it" },
            { value: "pinned", label: "Pinned", title: "the chart keeps its market whatever the desk selects" },
          ]}
        />
      </>
    ) : request.panel === "positions" ? (
      <BulkBar positions={positions} />
    ) : null;

  return (
    <div key={shareKey} className="flex h-full flex-col bg-ink-950" data-popout={request.panel}>
      <PanelBoundary name="Header" fallback={(error, retry) => <EmergencyBar error={error} retry={retry} />}>
        <ModeBanner />
        <LinkLostBar />
        {/* opened from a page that only watches, this window only watches too (src/pagePass.ts): the page's banner, with its Take Control Here */}
        <SessionBanner />
        {/* a window where orders are sent or cancelled wears CANCEL ALL and FLATTEN ALL at the right of its header (on a second line when the window is narrow); one that only reads has none */}
        <header className={cx("flex shrink-0 items-center gap-3 border-b border-line bg-ink-900 px-3 py-1", trades && "flex-wrap gap-y-1")} data-pop-header>
          <KerfMark size={14} />
          <span className="panel-title">{popName(request, { labs: labsOn(), modes: modesShell() })}</span>
          {(request.panel === "chart" || request.panel === "dom") && name ? (
            // the market of the window, chosen as on the desk: the list moves the window's own market, or its colour's panels (Blue: the desk's)
            <MarketButton
              coin={coin}
              name={name}
              label={`Market ${name}: choose another`}
              title={coin}
              caret={12}
              className="inline-flex h-7 min-w-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-ctl border border-ink-600 bg-ctl px-2 hover:border-ink-550 hover:bg-ink-650"
              data={{ "data-pop-market": "" }}
              onChoose={(next) => void chooseLinked("pop", next)}
            >
              <span className="num min-w-0 truncate text-read font-semibold text-fg">{name}</span>
            </MarketButton>
          ) : (
            name && (
              <span className="num min-w-0 truncate text-read font-semibold text-fg" data-pop-market title={coin}>
                {name}
              </span>
            )
          )}
          {(request.panel === "chart" || request.panel === "dom") && <LinkChip panel="pop" coin={request.panel === "chart" ? fixed : selected} />}
          {head}
          {(request.panel === "chart" || request.panel === "dom" || shows !== "") && <PopFormNote ready={formReady} coin={shows} />}
          <span className="flex-1" />
          <ShareChip align="right" fits={false} />
          <PopLiveChip />
          {trades && <KillSwitches compact />}
          <button type="button" className="btn btn-sm shrink-0 px-2 text-read" onClick={() => setPalette(true)} title={paletteButtonTitle(bindings)}>
            {paletteButtonLabel(bindings)}
          </button>
        </header>
      </PanelBoundary>
      <div className="min-h-0 flex-1 p-[6px]">
        <PanelBoundary name={popName(request, { labs: labsOn(), modes: modesShell() })}>
          <Body request={request} coin={coin} interval={interval} />
        </PanelBoundary>
      </div>
      <PanelBoundary name="Notifications" fallback={() => null}>
        <ToastHost />
      </PanelBoundary>
      <PanelBoundary name="Copy by hand" fallback={() => null}>
        <CopyByHandHost />
      </PanelBoundary>
      <ShareCorner />
      <PanelBoundary name="Dialog" fallback={() => null}>
        <PositionDialogs />
        <FlattenHost />
        <OneClickQuestion />
        <EarnsHost />
        {hotkeys && <HotkeysOverlay popout onClose={() => setHotkeys(false)} />}
        {palette && <CommandPalette popout={request.panel} coin={request.panel === "chart" || request.panel === "dom" ? coin : undefined} onClose={() => setPalette(false)} onSetup={() => {}} onHotkeys={() => setHotkeys(true)} onQuit={() => {}} />}
      </PanelBoundary>
    </div>
  );
}
