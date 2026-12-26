// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The BOTS mode of the desk (v1.3.1, look-131 part G, by kerf-bots-v5): three panels. On the left the list of the bots, each with its lane
// (BotsList); on the right the chosen bot's card with its limits (BotCard); under the list the log in three tabs, Activity, Orders in
// flight and Refused (BotsLog). Each panel has a head with "?", own window, whole screen and hide; a hidden panel gives its room to its
// neighbours and comes back from the Panels menu or from "… panel hidden · Undo" at the foot; the last panel on the screen cannot be
// hidden. The head of the list carries the screen's own buttons (the filters, Panels, Pause all, Stop all, Connect a bot): when the list
// is hidden they stay on the screen as a bar, so a button that stops the bots never leaves it.
// Every figure comes from the desk (src/botsLook.ts): what the desk does not send is a word ("no traffic", "not measured yet").
// There is no way around the checklist: Move to Live is on only when the world is empty, and the server checks it again.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { setBotsPaused, useBots } from "../../bots";
import { refusedToday, sortRows, type BotRow, type GateDoor } from "../../botsDesk";
import { botsApi } from "../../botsDeskApi";
import { deskNow, gateBase, type Look } from "../../botsLook";
import { botsMinute } from "../../botsMinute";
import {
  BOTS_PANELS,
  PANELS_KEY,
  PANEL_NAME,
  hiddenNote,
  hidePanel,
  hideRefusal,
  keepPanels,
  readPanels,
  resetPanels,
  restingOrders,
  showPanel,
  shownPanels,
  toggleFull,
  type BotsPanel,
  type LogTab,
  type PanelsState,
} from "../../botsPanels";
import { BOTS_POP_WAIT, botsPopRequest, windowsNote } from "../../botsWindows";
import { popOut } from "../../deskActions";
import { cx, networkWord } from "../../format";
import { hideCoinSizes, useShare } from "../../shareMode";
import { useStore } from "../../store";
import { currentReduceMotion, useReduceMotion } from "../../workspacePrefs";
import { BotCard } from "./BotCard";
import { watchBot } from "../../connectBot";
import { BotsEmpty } from "./BotsEmpty";
import { BotsList, ListBar, type Filter, GateFoot } from "./BotsList";
import { BotsLog } from "./BotsLog";
import { useBotsWindows, useChosenBot } from "./useBotsWindows";
import { HelpDot } from "../HelpDot";
import { PanelHead, type PanelHeadProps, type PanelHeadTab } from "../workspace/PanelHead";
import { BTN_HEAD, BTN_QUIET, STATE, STATE_DOT } from "./look";

const POLL_MS = 2_000;
const STALE_MS = 3_000;
/** "… panel hidden · Undo" stays this long */
const NOTE_MS = 8_000;

function useBotsState() {
  const [rows, setRows] = useState<BotRow[] | null>(null);
  const [unknown, setUnknown] = useState(0);
  const [door, setDoor] = useState<GateDoor | undefined>(undefined);
  const [demo, setDemo] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [at, setAt] = useState(0);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    let live = true;
    const read = () => {
      // a hidden tab reads nothing (and draws nothing)
      if (typeof document !== "undefined" && document.hidden) return;
      botsApi.state().then(
        (answer) => {
          if (!live) return;
          setRows(answer.bots);
          setUnknown(answer.door?.unknown_tokens_1m ?? 0);
          setDoor(answer.door?.gate);
          setDemo(answer.demo === true);
          setAt(Date.now());
          setError(null);
        },
        (e: Error) => live && setError(e.message),
      );
    };
    read();
    const timer = setInterval(read, POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [tick]);
  return { rows, error, at, refresh, unknown, demo, door };
}

/** A choice kept in this browser: the movement of the screen (off with reduced motion). */
function useChoice(key: string, start: () => boolean): [boolean, (v: boolean) => void] {
  const [on, setOn] = useState(() => {
    const kept = typeof localStorage === "undefined" ? null : localStorage.getItem(key);
    return kept === null ? start() : kept === "on";
  });
  const set = (v: boolean) => {
    setOn(v);
    try {
      localStorage.setItem(key, v ? "on" : "off");
    } catch {
      // a private window keeps nothing
    }
  };
  return [on, set];
}

/** The panels of the screen: which are hidden and the tab of the log, kept in this browser. */
function usePanels(): [PanelsState, (next: (state: PanelsState) => PanelsState) => void] {
  const [state, setState] = useState<PanelsState>(() => readPanels(typeof localStorage === "undefined" ? null : localStorage.getItem(PANELS_KEY)));
  const change = useCallback((next: (state: PanelsState) => PanelsState) => {
    setState((old) => {
      const made = next(old);
      try {
        localStorage.setItem(PANELS_KEY, keepPanels(made));
      } catch {
        // a private window keeps nothing
      }
      return made;
    });
  }, []);
  return [state, change];
}

/** The line the desk told after an action. With the amounts hidden, a size of a coin is left out ("0.0002 BTC closed" reads "BTC closed"): no dots in its place. */
export function shownTold(text: string, hideAmounts: boolean): string {
  return hideAmounts ? hideCoinSizes(text).replace(/•••\s?/g, "") : text;
}

/** Panels: what is on the screen with a tick, what is hidden without one; a press hides or brings back. */
function PanelsMenu({ panels, popped, onToggle, onBack, onReset, off }: { panels: PanelsState; popped: readonly BotsPanel[]; onToggle: (p: BotsPanel) => void; onBack: (p: BotsPanel) => void; onReset: () => void; off: string | null }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key, true);
    };
  }, [open]);
  const changed = panels.hidden.length > 0 || panels.full !== null;
  return (
    <span ref={box} className="relative inline-flex" data-bots-panels>
      <button type="button" className={BTN_HEAD} aria-haspopup="menu" aria-expanded={open} disabled={off !== null} title={off ?? "Hide a panel or bring it back"} onClick={() => setOpen((v) => !v)}>
        Panels
        <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M1.5 3 4 5.5 6.5 3" />
        </svg>
      </button>
      {open && (
        <div role="menu" aria-label="Panels" className="bv-modal absolute right-0 top-[30px] z-[60] w-[230px] p-1 shadow-lg" data-bots-panels-menu>
          {BOTS_PANELS.map((p) => {
            const shown = !panels.hidden.includes(p);
            const out = popped.includes(p);
            const why = shown ? hideRefusal(panels, p) : null;
            return (
              <button
                key={p}
                type="button"
                role="menuitemcheckbox"
                aria-checked={shown}
                aria-disabled={why !== null}
                title={out ? "In its own window: a press closes the window and puts the panel back" : (why ?? (shown ? "Hide this panel" : "Show this panel"))}
                className={cx("flex h-[28px] w-full cursor-pointer items-center gap-2 rounded-[6px] bg-transparent px-2 text-left font-sans text-value text-fg-dim hover:bg-ink-800 hover:text-fg", why !== null && "cursor-default !text-ink-500 hover:!bg-transparent")}
                data-bots-panel-item={p}
                data-bots-panel-out={out || undefined}
                onClick={() => (out ? onBack(p) : why === null && onToggle(p))}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={shown ? "text-fg" : "opacity-0"}>
                  <path d="M2 6.5 4.8 9 10 3.2" />
                </svg>
                <span className="flex-1">{PANEL_NAME[p]}</span>
                {out && <span className="shrink-0 text-read text-fg-faint">in a window</span>}
              </button>
            );
          })}
          <div className="my-1 border-t border-line" />
          <button
            type="button"
            role="menuitem"
            disabled={!changed}
            title={changed ? "Every panel back in its place" : "Every panel is in its place"}
            className="flex h-[28px] w-full cursor-pointer items-center rounded-[6px] bg-transparent pl-[28px] pr-2 text-left font-sans text-value text-fg-dim hover:bg-ink-800 hover:text-fg disabled:cursor-default disabled:text-ink-500 disabled:hover:bg-transparent disabled:hover:text-ink-500"
            data-bots-panels-reset
            onClick={() => {
              onReset();
              setOpen(false);
            }}
          >
            Reset these panels
          </button>
        </div>
      )}
    </span>
  );
}

const PANE = "bv-panel flex min-h-0 min-w-0 flex-col overflow-hidden";

/** What the Bots page and the window of one of its panels both read: the bots, the chosen one, the filter, the desk's clock and what the desk told. */
export function useBotsScreen() {
  const { rows, error, at, unknown, refresh, demo, door } = useBotsState();
  // Reduce motion of Setup (which starts as the system says) keeps the lanes still
  const [chosenMotion, setMotion] = useChoice("kerf.bots.motion", () => !currentReduceMotion());
  // Reduce motion (Setup, or the system's setting while Setup's switch was never touched) stills everything, whatever this switch says
  const reduce = useReduceMotion();
  const motion = chosenMotion && !reduce;
  const hello = useStore((s) => s.hello);
  const deskLive = hello?.exec_mode === "live";
  const tasks = useBots();
  const share = useShare();
  // the chosen bot is the same on the page and in the windows of its panels
  const [chosen, setChosen] = useChosenBot();
  // "Watch it" of Connect a bot: the bot is chosen here, once
  const watched = watchBot.use();
  useEffect(() => {
    if (watched === null) return;
    setChosen(watched);
    watchBot.set(null);
  }, [watched, setChosen]);
  const [filter, setFilter] = useState<Filter>("all");
  const [told, setTold] = useState<{ text: string; ok: boolean } | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => !document.hidden && setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, []);

  const all = useMemo(() => rows ?? [], [rows]);
  const none = rows !== null && all.length === 0;
  const shown = all.filter((r) => (filter === "all" ? true : filter === "refused" ? refusedToday(r) > 0 : r.mode === filter));
  const sorted = sortRows(shown, "attention", deskLive);
  const pick = chosen !== null && shown.some((r) => r.id === chosen) ? chosen : (sorted[0]?.id ?? null);
  const row = shown.find((r) => r.id === pick) ?? null;
  const stale = at > 0 && now - at > STALE_MS;
  // the desk's clock, not the browser's: the ages and the last minute are read against the server's times
  const look = useMemo<Look>(() => ({ hideUsd: share.on && share.amounts, now: deskNow(all, at, now) }), [share.on, share.amounts, all, at, now]);
  // what the page remembers between two looks: the fills of the last minute and, for 2 s, the quotes a bot is re-placing (src/botsMinute.ts)
  const flight = useMemo(() => {
    botsMinute.look(all, look.now);
    return botsMinute.held(all);
  }, [all, look.now]);
  const base = gateBase(typeof location === "undefined" ? "" : location.origin, demo);
  const host = base.replace(/^https?:\/\//, "");
  const onTold = (text: string, ok: boolean) => {
    setTold({ text, ok });
    refresh();
  };
  const paused = tasks?.paused === true;
  const refusedAll = all.reduce((s, r) => s + refusedToday(r), 0);
  return { rows, error, at, unknown, demo, door, motion, setMotion, reduce, hello, deskLive, filter, setFilter, told, now, all, none, sorted, pick, row, stale, look, flight, base, host, onTold, paused, refusedAll, setChosen };
}

/** The three tabs of the log. The count of a tab carries the name the screen's tests and films press it by; a count of refusals that is not 0 is amber. */
export function logTabs(flight: BotRow[], refusedAll: number): PanelHeadTab[] {
  return [
    { id: "activity", label: "Activity", title: "What every bot did, the newest first" },
    {
      id: "flight",
      label: "Orders in flight",
      title: "One market's book with the bots' resting orders on it",
      mark: (
        <span className="shrink-0 text-fg-faint" data-bots-view="flight">
          {restingOrders(flight)}
        </span>
      ),
    },
    {
      id: "refused",
      label: "Refused",
      title: "The requests KERF refused today, and why",
      mark: (
        <span className={cx("shrink-0", refusedAll > 0 ? "text-amber" : "text-fg-faint")} data-bots-view="refused">
          {refusedAll}
        </span>
      ),
    },
  ];
}

// a tab of these heads is pressed, not carried to another panel
export const HEAD = "[&_[role=tab]]:cursor-pointer";

// the list's head carries the screen's buttons: on a narrow panel they break onto a second row, and the name, the "?" and the window buttons stay on the first
const HEAD_BREAKS = `${HEAD} !h-auto min-h-9 !items-start [&>[data-panel-head-title]]:h-[35px] [&>[data-ws-head-buttons]]:h-[35px] [&>span]:h-[35px]`;

export function BotsPage() {
  const screen = useBotsScreen();
  const { rows, error, at, unknown, demo, door, motion, setMotion, reduce, hello, deskLive, filter, setFilter, told, now, all, none, sorted, pick, row, stale, look, flight, base, host, onTold, paused, refusedAll, setChosen } = screen;
  const [stored, changePanels] = usePanels();
  // a panel that is in a window of its own gives its room to its neighbours, as a hidden one does; closing the window brings it back
  const { popped, putBack } = useBotsWindows();
  const panels = useMemo<PanelsState>(
    () => ({ ...stored, hidden: BOTS_PANELS.filter((p) => stored.hidden.includes(p) || popped.includes(p)), full: stored.full !== null && popped.includes(stored.full) ? null : stored.full }),
    [stored, popped],
  );
  const [note, setNote] = useState<{ panel: BotsPanel; at: number } | null>(null);
  // Esc gives the whole screen back to the panels (a dialog or a menu that is open takes the key first)
  useEffect(() => {
    if (panels.full === null) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("[role=dialog], [role=menu], [role=listbox][data-select-list]")) return;
      changePanels((s) => ({ ...s, full: null }));
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [panels.full, changePanels]);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(t);
  }, [note]);

  // with no bot there is nothing for a card or a log to show: the list has the screen, and says how to connect one
  const on = (p: BotsPanel): boolean => (none || rows === null ? p === "list" : panels.full !== null ? panels.full === p : shownPanels(panels).includes(p));
  const hide = (p: BotsPanel) => {
    changePanels((s) => hidePanel(s, p));
    setNote({ panel: p, at: Date.now() });
  };
  const show = (p: BotsPanel) => {
    changePanels((s) => showPanel(s, p));
    setNote((n) => (n?.panel === p ? null : n));
  };
  // the head of a panel is the desk's (components/workspace/PanelHead): the same "?", window of its own, whole screen and hide as on Trading
  const window_ = (p: BotsPanel): Pick<PanelHeadProps, "title" | "help" | "pop" | "maximise" | "hide" | "onDouble"> => {
    const request = botsPopRequest(p);
    const only = none || rows === null;
    const full = () => changePanels((s) => toggleFull(s, p));
    const stays = only ? "The list stays while there is no bot" : panels.full === p ? "Leave the whole screen first" : hideRefusal(panels, p);
    return {
      title: PANEL_NAME[p],
      help: <HelpDot id="bots" />,
      pop: { onPress: () => request && popOut(request), unavailable: request ? undefined : BOTS_POP_WAIT },
      maximise: only ? undefined : { on: panels.full === p, onPress: full },
      hide: { onPress: () => hide(p), unavailable: stays ?? undefined },
      onDouble: only ? undefined : full,
    };
  };
  const left = on("list") || on("log");
  // the list is hidden (or the whole screen is another panel's): its buttons stay as a bar over what is shown
  const barOnly = !on("list") && panels.full === null;
  const bar: ReactNode = (
    <ListBar
      all={all}
      filter={filter}
      onFilter={setFilter}
      paused={paused}
      onPause={() => void setBotsPaused(!paused)}
      onTold={onTold}
      titled={barOnly}
      panels={rows === null ? null : <PanelsMenu panels={panels} popped={popped} onToggle={(p) => (panels.hidden.includes(p) ? show(p) : hide(p))} onBack={putBack} onReset={() => (changePanels(resetPanels), popped.forEach(putBack), setNote(null))} off={none || rows === null ? "No bot yet: the list has the screen" : null} />}
    />
  );
  const tabs = logTabs(flight, refusedAll);
  return (
    <main className="bv flex min-h-0 min-w-0 flex-1 flex-col font-sans tabular-nums" data-bots-page data-motion={motion ? "on" : "off"}>
      <div className={cx("flex min-h-0 flex-1 gap-1.5 px-1.5 pt-1.5", !left && "flex-col")} data-bots-panes data-bots-full={panels.full ?? undefined}>
        {(left || barOnly) && (
          <div className={cx("flex min-h-0 min-w-0 flex-col gap-1.5", left ? "flex-1" : "shrink-0")} data-bots-left>
            {on("list") ? (
              <section className={cx(PANE, on("log") ? "flex-[0_1_auto]" : "flex-1")} data-bots-pane="list" aria-label="Bots">
                <PanelHead {...window_("list")} className={HEAD_BREAKS}>
                  {/* with no bot there is nothing to filter, pause or stop, and the screen under the head is Connect a bot itself: the head is the panel's name alone */}
                  {!none && (
                    <div className="flex min-h-[35px] min-w-0 flex-[1000_1_0%] flex-wrap items-center gap-x-1.5 gap-y-1 py-[3.5px]" data-bots-toolbar>
                      {bar}
                    </div>
                  )}
                </PanelHead>
                <BotsList
                  rows={sorted}
                  all={all}
                  loading={rows === null}
                  error={error}
                  door={door}
                  chosen={pick}
                  onChoose={setChosen}
                  deskLive={deskLive}
                  stale={stale}
                  look={look}
                  motion={motion}
                  demo={demo}
                  yields={on("log") && panels.tab === "flight"}
                  onMotion={setMotion}
                  reduce={reduce}
                  onTold={onTold}
                  empty={<BotsEmpty />}
                />
              </section>
            ) : (
              barOnly && (
                <section className={cx(PANE, "shrink-0")} data-bots-pane="bar" aria-label="Bots">
                  <header className="flex min-h-9 flex-wrap items-center gap-x-1.5 gap-y-1 bg-elevated py-1 pl-3.5 pr-1.5" data-bots-toolbar>
                    {bar}
                  </header>
                </section>
              )
            )}
            {/* Orders in flight needs its head, a book of three levels at the least and the tape: under the list its panel is that high, and the
                list (which scrolls its rows) gives the room; the lists of Activity and Refused need three rows */}
            {on("log") && (
              <section className={cx(PANE, on("list") ? (panels.tab === "flight" ? "flex-[1_0_420px] [@media(max-height:759px)]:flex-[1_0_400px]" : "flex-[1_0_180px]") : "flex-1")} data-bots-pane="log" aria-label="Activity">
                <PanelHead {...window_("log")} className={HEAD} tabs={tabs} active={panels.tab} onTab={(id) => changePanels((s) => ({ ...s, tab: id as LogTab }))} />
                <BotsLog rows={all} flight={flight} minute={botsMinute} look={look} tab={panels.tab} motion={motion} chosen={pick} onChoose={setChosen} />
              </section>
            )}
          </div>
        )}
        {on("card") && (
          <section className={cx(PANE, left ? "w-[clamp(312px,24vw,380px)] shrink-0" : "flex-1")} data-bots-pane="card" aria-label="Bot card">
            {row ? (
              <BotCard key={row.id} row={row} deskLive={deskLive} onTold={onTold} look={look} base={base} head={<PanelHead {...window_("card")} className={HEAD} />} />
            ) : (
              <>
                <PanelHead {...window_("card")} className={HEAD} />
                <p className="px-3 py-3 font-sans text-value text-fg-faint" data-bot-card-none>
                  No bot matches this filter: its card shows here.
                </p>
              </>
            )}
          </section>
        )}
        {!left && !on("card") && (
          <section className={cx(PANE, "flex-1 items-center justify-center gap-3 px-6 text-center")} data-bots-pane="none" aria-label="Panels in windows">
            <p className="font-sans text-value text-fg-dim">{popped.length > 0 ? `${windowsNote(popped)}.` : "Every panel is hidden."} The buttons above stay here.</p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {popped.map((p) => (
                <button key={p} type="button" className={BTN_QUIET} title="Closes the window and puts the panel back on this page" onClick={() => putBack(p)} data-bots-put-back={p}>
                  Put {PANEL_NAME[p]} back
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
      <footer className="flex h-[28px] shrink-0 items-center gap-3 px-3 font-sans text-read text-fg-faint" data-bots-account>
        {told && (
          <span className={cx("min-w-0 max-w-[46%] truncate text-value", told.ok ? "text-fg-dim" : "text-amber")} title={shownTold(told.text, look.hideUsd)} data-bots-told data-ok={told.ok}>
            {shownTold(told.text, look.hideUsd)}
          </span>
        )}
        {note && (
          <span className="flex shrink-0 items-center gap-1.5 text-value text-fg-dim" role="status" data-bots-hidden-note={note.panel}>
            {hiddenNote(note.panel)}
            <span aria-hidden="true">·</span>
            <button type="button" className={BTN_QUIET} onClick={() => show(note.panel)} data-bots-undo>
              Undo
            </button>
          </span>
        )}
        {popped.length > 0 && (left || on("card")) && (
          <span className="flex min-w-0 shrink items-center gap-1.5 truncate text-value text-fg-dim" role="status" data-bots-windows-note>
            <span className="truncate">{windowsNote(popped)}</span>
            <span aria-hidden="true">·</span>
            <button type="button" className={BTN_QUIET} title="Closes the window and puts the panel back on this page" onClick={() => popped.forEach(putBack)} data-bots-put-back="all">
              Put back
            </button>
          </span>
        )}
        <span className="flex-1" />
        {unknown > 0 && (
          <span className="shrink-0 text-amber" data-unknown-tokens>
            ▲ Door: {unknown} request{unknown === 1 ? "" : "s"} with an unknown token in the last minute
          </span>
        )}
        {error && rows !== null && <span className="min-w-0 truncate text-amber">No answer from the desk: {error}</span>}
        {stale && (
          <span className={STATE} data-bots-stale>
            <span className={cx(STATE_DOT, "bg-amber")} />
            Stale {Math.round((now - at) / 1_000)} s
          </span>
        )}
        {rows !== null && all.length > 0 && <GateFoot rows={all} door={door} />}
        {demo && (
          <span className={STATE} data-bots-demo title="The bots and their numbers on this screen are made up: this is the demo">
            <span className={cx(STATE_DOT, "bg-fg-faint")} />
            Demo data
          </span>
        )}
        <span className="flex shrink-0 items-center gap-1.5" data-bots-gateway title="The address the bots are given, without their tokens">
          <span className={cx("bv-pulse h-[6px] w-[6px] rounded-full", deskLive ? "bg-lime" : "bg-fg-faint")} />
          {deskLive ? "Live" : "Paper"} · {networkWord(hello) && `${networkWord(hello)} · `}gateway {host}
        </span>
      </footer>
    </main>
  );
}
