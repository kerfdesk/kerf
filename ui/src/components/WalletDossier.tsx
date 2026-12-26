// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The dossier of an account clicked in X-Ray: it opens in the place of the X-Ray list (the panel keeps its size and
// its header) with every open position of the account on a liquidation scale - where the mark stands between the
// liquidation price and the entry, and how far it has left - the trades of the last day and what X-Ray itself saw.
// Each position has Mirror and Fade, which fill in the Order Entry form and send nothing; the account can be put on
// the watch list or announced on its next trade. The reads are the desk's (`POST /api/xray/dossier`, the `dossier`
// push); this file asks, waits, and says what each state of the read is. See src/dossier.ts for the words, the
// geometry of the scale and the schedule.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cx } from "../format";
import {
  ALERT_TITLE,
  KIND_TEXT,
  NO_POSITION_LINE,
  POLL_MAX,
  POLL_MS,
  SIMULATED_NOTE,
  WATCH_TITLE,
  ageText,
  alertArmedToast,
  alertBody,
  buttonTexts,
  costLine,
  dexErrors,
  fillViews,
  fillsLine,
  headerName,
  isBusy,
  moreLine,
  nextPoll,
  positionViews,
  readAnswer,
  seenViews,
  shortAge,
  statusLine,
  totalParts,
  watchBody,
  watchToast,
  type PositionView,
} from "../dossier";
import { chooseLinked } from "../linkStore";
import type { LinkPanel } from "../links";
import { onPush, post, useStore } from "../store";
import { toast, toastError } from "../toast";
import type { DossierAnswer } from "../types";
import { builtinName, setWhaleTag, useWhaleTags, whaleName } from "../whaleBook";
import { prefillHint, type Prefill } from "../xray";
import { copyAddress, prefillFollow, prefillPlan } from "../xrayActions";

// what the desk has answered, by address: the route's answers and the pushes both land here, so every card of the page hears them

interface Kept {
  answer: DossierAnswer;
  /** when this page got it, to age it between two answers */
  at: number;
}

const kept = new Map<string, Kept>();
const listeners = new Set<() => void>();

function put(answer: DossierAnswer) {
  kept.set(answer.address.toLowerCase(), { answer, at: Date.now() });
  // the cache is a short list: the dossiers the desk itself keeps are 32
  if (kept.size > 48) kept.delete(kept.keys().next().value as string);
  listeners.forEach((listener) => listener());
}

onPush("dossier", (message) => {
  const answer = readAnswer(message);
  if (answer) put(answer);
});

function useKept(address: string): Kept | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => kept.get(address.toLowerCase()),
  );
}

/** Asks the desk for the dossier; the answer is kept and heard by the card. Rejects with the refusal's words. */
export async function askDossier(address: string, refresh: boolean): Promise<DossierAnswer> {
  const raw = await post<unknown>("/api/xray/dossier", refresh ? { address, refresh: true } : { address });
  const answer = readAnswer(raw);
  if (!answer) throw new Error("the desk's answer was not a dossier");
  put(answer);
  return answer;
}

// the keys: Esc or x closes the dossier that opened last, before the desk's hotkeys can take the key (the same Esc must not cancel orders)

const open: { id: number; close: () => void }[] = [];
let sequence = 0;

function onKey(event: KeyboardEvent) {
  if (open.length === 0 || event.isComposing || event.repeat) return;
  const plainX = event.key === "x" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
  if (event.key !== "Escape" && !plainX) return;
  const target = event.target as HTMLElement | null;
  // a field has the key (its own Esc leaves it), and a dialog or a menu on top has it too
  if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
  if (document.querySelector('[data-overlay], [aria-modal="true"]')) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  open[open.length - 1].close();
}

if (typeof window !== "undefined") window.addEventListener("keydown", onKey, true);

function useOpenCard(close: () => void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    sequence += 1;
    const entry = { id: sequence, close: () => latest.current() };
    open.push(entry);
    return () => {
      const at = open.indexOf(entry);
      if (at >= 0) open.splice(at, 1);
    };
  }, []);
}

/** Re-renders every second: what is aged on the card moves without an answer. */
function useSecond(): number {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return Date.now();
}

/** Asks for the dossier of `address` and again while a part is being read (every 1.5 s, at most 40 times). */
function useDossier(address: string) {
  const entry = useKept(address);
  const [polls, setPolls] = useState(0);
  const [refusal, setRefusal] = useState("");
  // a refusal that says "in a moment" (four dossiers are being read) is asked again like a part that is still loading
  const [retrying, setRetrying] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const ask = useCallback(
    (refresh: boolean) => {
      askDossier(address, refresh).then(
        () => {
          if (alive.current) {
            setRefusal("");
            setRetrying(false);
          }
        },
        (error: Error) => {
          if (!alive.current) return;
          setRefusal(error.message);
          setRetrying(/this one in a moment/.test(error.message));
        },
      );
    },
    [address],
  );
  // a card opened on another address starts over
  useEffect(() => {
    setPolls(0);
    setRefusal("");
    setRetrying(false);
    ask(false);
  }, [ask]);
  const answer = entry?.answer ?? null;
  useEffect(() => {
    const delay = retrying ? (polls < POLL_MAX ? POLL_MS : null) : nextPoll(answer, polls);
    if (delay === null) return;
    const timer = setTimeout(() => {
      // a push may have finished the read since the timer was set
      const now = kept.get(address.toLowerCase())?.answer ?? null;
      if (!retrying && now !== null && !isBusy(now)) return;
      setPolls((n) => n + 1);
      ask(false);
    }, delay);
    return () => clearTimeout(timer);
  }, [answer, polls, retrying, ask, address]);
  const refresh = () => {
    setPolls(0);
    setRefusal("");
    ask(true);
  };
  return { entry, answer, polls, refusal, retrying, refresh };
}

const SCALE_TONES = { red: "bg-ask", amber: "bg-amber", ok: "bg-fg-faint", none: "bg-fg-faint" } as const;
const SCALE_TEXT = { red: "font-semibold text-ask", amber: "font-semibold text-amber", ok: "text-fg-dim", none: "text-fg-faint" } as const;

/**
 * The liquidation scale of a position: a track that starts at the liquidation price, with the entry as a tick and the
 * mark as a marker on it. What is left between the start and the mark is filled in the colour of how near the
 * liquidation is; a long and a short read the same way.
 */
function LiqTrack(props: { view: PositionView }) {
  const { liq } = props.view;
  const pct = (at: number) => `${(at * 100).toFixed(1)}%`;
  return (
    <span className="relative block h-[10px] min-w-0 flex-1" aria-hidden="true" data-liq-scale={liq.tone} data-liq-mark={liq.markAt === null ? "" : liq.markAt.toFixed(3)} data-liq-entry={liq.entryAt === null ? "" : liq.entryAt.toFixed(3)}>
      <span className="absolute inset-x-0 top-[3px] h-[4px] bg-ink-700" />
      {liq.markAt !== null && <span className={cx("absolute left-0 top-[3px] h-[4px] opacity-70", SCALE_TONES[liq.tone])} style={{ width: pct(liq.markAt) }} />}
      {/* the liquidation price: the start of the track */}
      <span className={cx("absolute left-0 top-0 h-[10px] w-[2px]", liq.tone === "ok" ? "bg-fg-dim" : SCALE_TONES[liq.tone])} />
      {liq.entryAt !== null && <span className="absolute top-[1px] h-[8px] w-px bg-fg-dim" style={{ left: `calc(${pct(liq.entryAt)} - ${liq.entryAt >= 1 ? 1 : 0}px)` }} data-liq-entry-tick />}
      {liq.markAt !== null && <span className="absolute top-0 h-[10px] w-[3px] -translate-x-1/2 bg-fg-strong" style={{ left: `clamp(1px, ${pct(liq.markAt)}, calc(100% - 2px))` }} data-liq-mark-tick />}
    </span>
  );
}

/** Mirror and Fade of one position: they fill in the Order Entry form and send nothing; where they cannot, they are off and the reason is next to them. */
function FollowButtons(props: { view: PositionView; plan: Prefill }) {
  const { view, plan: mirror } = props;
  const target = { coin: view.coin, long: view.long };
  return (
    <span className="flex shrink-0 items-center gap-1" data-dossier-follows={mirror.ok ? "on" : "off"}>
      {(["mirror", "fade"] as const).map((mode) => (
        <button
          key={mode}
          type="button"
          className="btn btn-sm shrink-0 px-1 text-read leading-none"
          disabled={!mirror.ok}
          onClick={() => void prefillFollow(target, mode)}
          title={mirror.ok ? prefillHint(mode, view.long, view.name) : `${mode === "mirror" ? "Mirror" : "Fade"} is off: ${mirror.reason}`}
          data-dossier-follow={mode}
        >
          {mode === "mirror" ? "Mirror (Follow)" : "Fade"}
        </button>
      ))}
    </span>
  );
}

function PositionRow(props: { view: PositionView; onMarket: (coin: string) => void }) {
  const { view } = props;
  const { liq } = view;
  // whether the form can take this market at all is the same for both buttons
  const plan = prefillPlan({ coin: view.coin, long: view.long }, "mirror");
  return (
    <div className={cx("border-b border-line/50 px-2 py-1", view.selected && "bg-ink-800/60")} data-dossier-position={view.coin} title={view.title}>
      <div className="flex h-4 items-center gap-1.5">
        <button type="button" className="num min-w-0 shrink truncate text-left text-read font-semibold text-fg hover:underline" onClick={() => props.onMarket(view.coin)} title={`Select ${view.name}${view.dex ? ` (${view.dex})` : ""}`} data-dossier-market>
          {view.name}
        </button>
        <span className={cx("num shrink-0 text-read font-bold", view.long ? "text-bid" : "text-ask")}>{view.side}</span>
        <span className="num shrink-0 text-read text-fg" title="the size of the position at the mark">
          {view.sizeUsd}
        </span>
        <span className="num shrink-0 text-read text-fg-faint" title="leverage and margin mode">
          {view.leverage}
        </span>
        <span className="min-w-0 flex-1" />
        <span className={cx("num shrink-0 text-read", view.upnl >= 0 ? "text-bid" : "text-ask")} title="unrealized P&L">
          {view.upnlText}
        </span>
      </div>
      {liq.tone === "none" ? (
        <div className="num flex h-[14px] items-center gap-1.5 text-read">
          <span className="text-fg-faint" title={liq.title} data-dossier-liq="none">
            {liq.none}
          </span>
          <span className="min-w-0 flex-1" />
          <span className="shrink-0 text-fg-dim" title="entry price">
            entry {view.entry}
          </span>
        </div>
      ) : (
        <div className="num flex h-[14px] items-center gap-1.5 text-read" title={liq.title}>
          <span className={cx("shrink-0", SCALE_TEXT[liq.tone])} data-dossier-liq={liq.tone}>
            liq {liq.px}
          </span>
          <LiqTrack view={view} />
          <span className="shrink-0 text-fg-dim" title={`entry price ${view.entry}, mark ${view.mark}`}>
            entry {view.entry}
          </span>
        </div>
      )}
      <div className="num flex h-6 items-center gap-1.5 text-read">
        {liq.away ? (
          <span className={cx("min-w-0 truncate", SCALE_TEXT[liq.tone])} title={liq.title} data-dossier-distance>
            {liq.away}
            {liq.gap && <span className="font-normal text-fg-dim"> · {liq.gap}</span>}
          </span>
        ) : (
          <span className="min-w-0 truncate text-fg-faint">{liq.tone === "none" ? `mark ${view.mark}` : "distance not known"}</span>
        )}
        <span className="min-w-0 flex-1" />
        <FollowButtons view={view} plan={plan} />
      </div>
      {!plan.ok && (
        <div className="truncate text-right text-read leading-[13px] text-fg-faint" title={plan.reason} data-dossier-follow-why>
          Mirror / Fade off: {plan.short}
        </div>
      )}
    </div>
  );
}

function Section(props: { title: string; aside?: string; children: React.ReactNode; id: string; chip?: React.ReactNode }) {
  return (
    <section data-dossier-section={props.id}>
      <div className="label flex h-[18px] items-center gap-1.5 border-y border-line bg-ink-900 px-2">
        <span>{props.title}</span>
        {props.chip}
        <span className="min-w-0 flex-1" />
        {props.aside && <span className="num text-read normal-case text-fg-faint">{props.aside}</span>}
      </div>
      {props.children}
    </section>
  );
}

/** A bar where a number will be: as tall as the line it stands for, so nothing moves when the read lands. */
function Bone(props: { className: string }) {
  return <span className={cx("pulse block rounded-[2px] bg-ink-700", props.className)} aria-hidden="true" />;
}

/** The card before its first read: the sections where they will be, with bars of the final heights. */
function Skeleton() {
  return (
    <div data-dossier-skeleton>
      <Section id="positions" title="Positions">
        {[0, 1, 2].map((i) => (
          <div key={i} className="border-b border-line/50 px-2 py-1">
            <div className="flex h-4 items-center gap-1.5">
              <Bone className="h-2.5 w-24" />
              <span className="flex-1" />
              <Bone className="h-2.5 w-12" />
            </div>
            <div className="flex h-[14px] items-center">
              <Bone className="h-1 w-full" />
            </div>
            <div className="flex h-6 items-center gap-1.5">
              <Bone className="h-2.5 w-28" />
              <span className="flex-1" />
              <Bone className="h-3 w-24" />
            </div>
          </div>
        ))}
      </Section>
      <Section id="trades" title="Recent trades">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="flex h-4 items-center border-b border-line/40 px-2">
            <Bone className="h-2 w-full" />
          </div>
        ))}
      </Section>
    </div>
  );
}

/**
 * The dossier of one account, in the place of the X-Ray list: the panel around it keeps its size. `coin` is the market
 * X-Ray is on (its position is marked); `back` is the list it goes back to.
 */
export function WalletDossier(props: { address: string; coin: string; linkPanel?: LinkPanel; back?: string; onClose: () => void; onOpen: (address: string) => void }) {
  const { address, coin } = props;
  useOpenCard(props.onClose);
  const now = useSecond();
  const { entry, answer, polls, refusal, refresh } = useDossier(address);
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const watchEntry = useStore((s) => s.xray?.config.watch.find((w) => w.address.toLowerCase() === address.toLowerCase()) ?? null);
  const dossier = answer?.dossier ?? null;
  const [label, setLabel] = useState("");
  const [labelFor, setLabelFor] = useState("");
  // the card's name: the watch list's label, else the one the desk gives the account; it is the field's start, never overwritten while typed in
  useEffect(() => {
    if (labelFor === address) return;
    if (dossier || watchEntry) {
      const own = whaleName(address);
      setLabel(own?.kind === "mine" ? own.label : watchEntry?.label || dossier?.label || own?.label || "");
      setLabelFor(address);
    }
  }, [address, dossier, watchEntry, labelFor]);
  const [busy, setBusy] = useState<"watch" | "alert" | null>(null);
  // the way back takes the focus: the keys are the dossier's from the first moment
  const backButton = useRef<HTMLButtonElement | null>(null);
  useEffect(() => backButton.current?.focus({ preventScroll: true }), []);

  const watched = watchEntry !== null || dossier?.watched === true;
  const armed = watchEntry ? watchEntry.alert_next === true : dossier?.alert_next === true;
  const texts = buttonTexts({ watched, alert_next: armed });
  // the page's names change this card's header: it draws again when the user's tags do
  useWhaleTags();
  const named = whaleName(address);
  // the user's own tag first, then the watch list's label, the desk's, a built-in name, the short address
  const name = named?.kind === "mine" ? named.label : dossier ? headerName({ label: watchEntry?.label || dossier.label || named?.label || null, short: dossier.short }) : (named?.label ?? `${address.slice(0, 6)}..${address.slice(-4)}`);
  // the name field is the account's name on this desk: kept as the user's own tag (src/whaleBook.ts) unless it is what the account is called anyway
  const skipCommit = useRef(false);
  const commitTag = () => {
    if (skipCommit.current) {
      skipCommit.current = false;
      return;
    }
    if (labelFor !== address) return;
    const typed = label.trim();
    const base = watchEntry?.label || dossier?.label || builtinName(address)?.label || "";
    setWhaleTag(address, typed === base ? "" : typed);
    if (typed === "") setLabel(base);
  };
  const status = statusLine(answer, polls);
  const isVault = dossier?.kind === "vault";
  const views = useMemo(() => (dossier ? positionViews(dossier.positions, coin, dossier.kind === "vault") : []), [dossier, coin]);
  const parts = dossier ? totalParts(dossier.totals) : [];
  const fillsRows = useMemo(() => (dossier ? fillViews(dossier.fills.rows) : []), [dossier]);
  const seenRows = useMemo(() => (dossier ? seenViews(dossier.seen) : []), [dossier]);
  const trades = dossier ? fillsLine(dossier.fills, answer?.retry_ms ?? null) : null;
  const more = dossier ? moreLine(dossier.fills) : null;
  const errors = answer ? dexErrors(answer, dossier) : [];
  const busyRead = isBusy(answer);
  const age = dossier && entry ? dossier.age_ms + Math.max(0, now - entry.at) : 0;
  // while what is on the card is being read again the old numbers stay and the Refresh button says so; anything else is said in words
  const said = refusal ? { tone: "refused" as const, text: refusal } : status && (!dossier || status.tone !== "busy") ? status : null;
  const waiting = !dossier && !refusal && status?.tone === "busy";
  const back = props.back ?? "Tape";

  const toggleWatch = async () => {
    if (busy || !dossier) return;
    setBusy("watch");
    try {
      const request = watchBody(address, label, watched);
      await post("/api/xray/watch", request);
      toast(watchToast(name, !watched), "ok");
    } catch (error) {
      toastError(watched ? "Not removed from the watch list" : "Not added to the watch list", error);
    } finally {
      setBusy(null);
    }
  };
  const toggleAlert = async () => {
    if (busy || !dossier) return;
    setBusy("alert");
    const on = !armed;
    try {
      await post("/api/xray/alert-next", alertBody(address, on, label));
      toast(alertArmedToast(name, on, on && !watched), "ok");
    } catch (error) {
      toastError(on ? "Alert not armed" : "Alert not cleared", error);
    } finally {
      setBusy(null);
    }
  };
  const selectMarket = (target: string) => {
    if (props.linkPanel) chooseLinked(props.linkPanel, target);
    else post("/api/select", { coin: target }).catch((error) => toastError(`Market ${target} not selected`, error));
  };

  return (
    <aside className="absolute inset-0 z-20 overflow-hidden bg-ink-850" data-dossier={address} data-public data-dossier-state={answer?.state ?? "asking"} aria-label={`Dossier of ${name}`}>
      {/* what is inside slides in; the box itself is in its place from the first frame */}
      <div className="flex h-full animate-[toast-in_140ms_ease-out] flex-col">
        <div className="flex h-[26px] shrink-0 items-center gap-1.5 border-y border-line bg-ink-800 px-2" data-dossier-header>
          <button ref={backButton} type="button" className="btn btn-sm shrink-0 gap-1 px-1.5 text-read leading-none" onClick={props.onClose} title={`Back to the ${back.toLowerCase()} (Esc or x)`} aria-label={`Back to the ${back.toLowerCase()}`} data-dossier-back data-dossier-close>
            <span aria-hidden="true">←</span>
            {back}
          </button>
          <span className="num min-w-0 truncate text-read font-semibold text-fg-strong" title={address} data-dossier-name>
            {name}
          </span>
          <button type="button" className="btn btn-sm shrink-0 px-1 text-read leading-none" onClick={() => copyAddress(address)} title={`Copy ${address}`} data-dossier-copy>
            Copy
          </button>
          <span className="min-w-0 flex-1" />
          <span className="num shrink-0 text-read text-fg" title="the account's value on every dex" data-dossier-value>
            {dossier ? `$${Math.round(dossier.account_value).toLocaleString("en-US")}` : <Bone className="h-2.5 w-14" />}
          </span>
          <button
            type="button"
            className={cx("btn btn-sm shrink-0 gap-1 px-1 text-read leading-none", busyRead && "pulse")}
            onClick={refresh}
            disabled={busyRead && polls < POLL_MAX}
            title={`${dossier ? `${ageText(age)}. ` : ""}Read this account again now (the desk keeps a read for a minute)`}
            aria-label="Refresh"
            data-dossier-refresh
          >
            <span aria-hidden="true">↻</span>
            <span className="num normal-case tracking-normal" data-dossier-age>
              {dossier ? shortAge(age) : "…"}
            </span>
          </button>
        </div>
        {sandbox && (
          <div className="shrink-0 truncate border-b border-amber/40 bg-amber/10 px-2 text-caption font-bold uppercase leading-[14px] tracking-[0.06em] text-amber" title="Nothing on this card is a real account: the sandbox makes it up from the address" data-dossier-simulated>
            {SIMULATED_NOTE}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden" data-dossier-body>
          <div className="flex min-h-[26px] flex-wrap items-center gap-1 px-2 py-1" data-dossier-actions>
            <button type="button" aria-pressed={watched} className={cx("btn btn-sm shrink-0 px-1.5 text-read leading-none", watched && "btn-strong")} disabled={!dossier || busy !== null} onClick={() => void toggleWatch()} title={watched ? `Stop watching: ${WATCH_TITLE}` : WATCH_TITLE} data-dossier-watch>
              {texts.watch}
            </button>
            <button type="button" aria-pressed={armed} className={cx("btn btn-sm shrink-0 px-1.5 text-read leading-none", armed && "btn-strong")} disabled={!dossier || busy !== null} onClick={() => void toggleAlert()} title={armed ? `Alert armed: click to clear it. ${ALERT_TITLE}` : ALERT_TITLE} data-dossier-alert>
              {texts.alert}
            </button>
            <input
              className="field field-sm min-w-[72px] flex-1 px-1.5 text-read"
              value={label}
              maxLength={32}
              onChange={(event) => (setLabel(event.target.value), setLabelFor(address))}
              onBlur={commitTag}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  skipCommit.current = true;
                  const kept = whaleName(address);
                  setLabel(kept?.kind === "mine" ? kept.label : watchEntry?.label || dossier?.label || kept?.label || "");
                  event.currentTarget.blur();
                } else if (event.key === "Enter") event.currentTarget.blur();
              }}
              placeholder="name"
              title="The name this account goes by on the tape, in this card and on the watch list. It is kept on this desk and shows in place of the address; empty it to go back to the usual name."
              aria-label="Name of the account on the watch list"
              spellCheck={false}
              autoComplete="off"
              data-dossier-label
            />
          </div>
          {dossier?.kind === "vault_member" && dossier.vault && (
            <button type="button" className="num block px-2 pb-1 text-read text-fg-dim underline decoration-dotted hover:text-fg" onClick={() => props.onOpen(dossier.vault as string)} title={`Open the dossier of the vault ${dossier.vault}`}>
              Member of the vault {dossier.vault.slice(0, 6)}..{dossier.vault.slice(-4)}
            </button>
          )}

          {/* one line of its own height for what the read says or, once it is in, the totals */}
          {said ? (
            <div className={cx("min-h-[20px] px-2 py-0 text-read leading-5", said.tone === "busy" ? "pulse text-fg-dim" : said.tone === "idle" ? "text-fg-dim" : "text-ask")} role="status" data-dossier-status={said.tone}>
              {said.text}
            </div>
          ) : dossier && views.length > 0 ? (
            <div className="num flex min-h-5 flex-wrap items-center gap-x-1.5 whitespace-nowrap px-2 text-read" data-dossier-totals>
              {parts.map((part) => (
                <span key={part.label} title={part.title}>
                  <span className="text-fg-faint">{part.label} </span>
                  <span className={part.tone === "bid" ? "text-bid" : part.tone === "ask" ? "text-ask" : "text-fg"}>{part.value}</span>
                </span>
              ))}
            </div>
          ) : null}

          {waiting && <Skeleton />}
          {dossier && (
            <>
              <Section
                id="positions"
                title="Positions"
                aside={views.length > 0 ? `${views.length} on ${dossier.dexs.length} dex${dossier.dexs.length === 1 ? "" : "s"}` : undefined}
                chip={
                  <span className="num shrink-0 border border-ink-600 px-0.5 text-caption font-bold leading-3 tracking-normal text-fg-dim" title={dossier.kind === "vault_member" && dossier.vault ? `a member account of the vault ${dossier.vault}` : isVault ? "a vault: its members' positions, added up" : "a wallet"} data-dossier-kind>
                    {KIND_TEXT[dossier.kind]}
                  </span>
                }
              >
                {views.length === 0 ? (
                  <div className="px-2 py-2 text-read text-fg-dim" data-dossier-flat>
                    {NO_POSITION_LINE}.
                  </div>
                ) : (
                  views.map((view) => <PositionRow key={view.key} view={view} onMarket={selectMarket} />)
                )}
              </Section>
              <Section id="trades" title="Recent trades" aside={dossier.fills.rows.length > 0 ? `last ${dossier.fills.window_h} h` : undefined}>
                {trades && trades.kind !== "ready" && (
                  <div className={cx("px-2 py-1 text-read", trades.kind === "failed" ? "text-ask" : "text-fg-faint", (trades.kind === "loading" || trades.kind === "waiting") && "pulse")} data-dossier-trades-state={trades.kind}>
                    {trades.text}
                  </div>
                )}
                {fillsRows.map((row) => (
                  <div key={row.key} className="num flex h-4 items-center gap-1.5 border-b border-line/40 px-2 text-read" title={row.title} data-dossier-fill>
                    <span className="w-[28px] shrink-0 text-fg-faint">{row.time}</span>
                    <span className="w-[44px] shrink-0 truncate text-fg-dim" title={row.name}>
                      {row.name}
                    </span>
                    <span className={cx("min-w-0 flex-1 truncate", row.buy ? "text-bid" : "text-ask")}>{row.dir}</span>
                    <span className="shrink-0 text-fg-dim">{row.px}</span>
                    <span className="w-[42px] shrink-0 text-right text-fg">{row.usd}</span>
                    <span className={cx("w-[52px] shrink-0 text-right", row.pnlTone === "bid" ? "text-bid" : row.pnlTone === "ask" ? "text-ask" : "text-fg-faint")}>{row.pnl}</span>
                  </div>
                ))}
                {more && (
                  <div className="px-2 py-0.5 text-read text-fg-faint" data-dossier-more>
                    {more}
                  </div>
                )}
              </Section>
              {seenRows.length > 0 && (
                <Section id="seen" title="Seen by X-Ray">
                  {seenRows.map((row) => (
                    <div key={row.key} className="num flex h-4 items-center gap-1.5 border-b border-line/40 px-2 text-read" title={row.title} data-dossier-seen>
                      <span className="w-[28px] shrink-0 text-fg-faint">{row.time}</span>
                      <span className="w-[44px] shrink-0 truncate text-fg-dim" title={row.name}>
                      {row.name}
                    </span>
                      <span className={cx("shrink-0", row.buy ? "text-bid" : "text-ask")}>{row.buy ? "Buy" : "Sell"}</span>
                      <span className="min-w-0 flex-1 truncate text-fg-dim">
                        {row.as} {row.intent && `· ${row.intent}`}
                      </span>
                      <span className="shrink-0 text-fg">{row.usd}</span>
                    </div>
                  ))}
                </Section>
              )}
              <div className="px-2 py-1 text-read leading-[13px] text-fg-faint" data-dossier-footer>
                <div>{costLine(dossier, answer?.budget ?? { per_min: 240, ttl_ms: 60_000 })}</div>
                {errors.map((line) => (
                  <div key={line} className="truncate text-amber" title={line}>
                    Not read: {line}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </aside>
  );
}

/** What the dossier says of the click that opens it, for a tooltip. */
export const DOSSIER_CLICK_HINT = "click for the dossier: every position, the liquidation price and its distance, the trades of the last day";
