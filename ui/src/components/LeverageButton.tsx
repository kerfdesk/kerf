// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The leverage and margin mode of a market as one button with a popover to change both. The order
// book card's header and the order ticket's amount group show the same control on the same state
// (`state.selected.leverage`), so a change made in one is the other's value at once. It is the ONE place
// the leverage is set: the order form has no leverage field of its own.

import { leverageRequest } from "../leverageRequest";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cx, symbolOf } from "../format";
import { errorText } from "../errors";
import { nonTradingHold, SEND_ANYWAY_TITLE } from "../priority";
import { post, useDeskShown, useStore } from "../store";
import { toast, toastError } from "../toast";
import type { LeverageView } from "../types";
import { collateralOf } from "../unifiedAccount";
import { theme, type TokenName } from "../theme/theme";
import { DexTag } from "./DexTag";
import { useOpenFocus } from "./popFocus";
import { LEVERAGE_PRESETS, leverageMargin, leverageNote, type LeverageTone } from "./ticket/rules";

const POPOVER_W = 288;

// the colours of the risk scale: the track, the value and the word under the slider
const TONE_TEXT: Record<LeverageTone, string> = { calm: "text-bid", moderate: "text-fg", elevated: "text-amber", high: "text-ask" };
// (`theme.css` is a string that follows the variable by itself: nothing here reads the theme)
const TONE_FILL: Record<LeverageTone, string> = { calm: theme.css("bid"), moderate: theme.css("neutral"), elevated: theme.css("amber"), high: theme.css("ask") };

/**
 * The track of the slider as the risk scale it is: up to 5x calm (emerald), up to 9x a middle step (slate), from 10x amber and from 20x
 * red. The part the thumb has passed is bright, the rest dim, so the scale reads before the thumb gets there.
 */
function trackOf(value: number, max: number): string {
  const at = (x: number) => (max <= 1 ? 0 : Math.max(0, Math.min(100, ((x - 1) / (max - 1)) * 100)));
  const stops: [number, TokenName][] = [
    [at(5.5), "bid"],
    [at(9.5), "neutral"],
    [at(19.5), "amber"],
    [100, "ask"],
  ];
  const zones = (alpha: number) => {
    let from = 0;
    return stops.map(([to, token]) => {
      const part = `${theme.css(token, alpha)} ${from}% ${to}%`;
      from = to;
      return part;
    });
  };
  const here = at(value);
  return `linear-gradient(to right, ${zones(1).join(", ")}) 0 0 / ${here}% 100% no-repeat, linear-gradient(to right, ${zones(0.28).join(", ")})`;
}

/**
 * `floating`: the popover is laid over the page next to the button instead of inside the button's
 * own box, for a place that scrolls and would cut it off (the order ticket's form).
 * `orderUsd`: the size of the order the ticket holds now; the popover says its margin at the chosen leverage.
 * `prominent`: the ticket's own button, a control of its own and not a chip.
 */
/** `answers`: a control a link elsewhere opens (leverageRequest.ts): the Margin line of the ticket, or the order book's header where there is no ticket */
export function LeverageButton(props: { coin: string; view: LeverageView | undefined; live: boolean; floating?: boolean; orderUsd?: number | null; prominent?: boolean; answers?: boolean; /** a small button in a line of figures */ plain?: boolean }) {
  const view = props.view;
  const max = Math.max(1, view?.max ?? 1);
  // Another market, or another desk (Paper to Live, another account): the popover held this one's setting, and a leverage picked for it. It says which one it
  // was opened for: closed by the effect below alone, it stood for one frame on the next market with the leverage picked for the one before.
  const onDesk = useDeskShown();
  const here = `${props.coin}|${onDesk}`;
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = openFor === here;
  const setOpen = (on: boolean) => setOpenFor(on ? here : null);
  const [value, setValue] = useState(view?.value ?? 1);
  const [cross, setCross] = useState(view?.cross ?? true);
  const [busy, setBusy] = useState(false);
  // the desk held the change back while algorithms work: why, until the person sends it anyway or closes
  const [held, setHeld] = useState<string | null>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  // the keyboard moves into the popover when it opens and back to its button when it closes (popFocus.ts)
  useOpenFocus(open, popover, () => ref.current?.querySelector<HTMLElement>(":scope > button") ?? null);
  // what the account could carry: its free balance, else its equity (read only while the popover is open)
  const available = useStore((s) => {
    if (!open) return null;
    const { free, equity } = collateralOf(s.state?.session);
    return free ?? equity;
  });
  useEffect(() => setOpenFor(null), [here]);
  useEffect(() => {
    if (!props.answers) return;
    return leverageRequest.subscribe(() => {
      const asked = leverageRequest.get();
      if (asked && asked.coin === props.coin) {
        leverageRequest.set(null);
        ref.current?.scrollIntoView({ block: "nearest" });
        setOpen(true);
      }
    });
  }, [props.answers, here]);
  useEffect(() => {
    if (!open || !view) return;
    setValue(Math.min(view.value, max));
    setCross(view.cross && view.cross_allowed);
    setHeld(null);
    // a fresh copy of the market's setting each time the popover opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => !ref.current?.contains(event.target as Node) && !popover.current?.contains(event.target as Node) && setOpen(false);
    const escape = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);
  // laid over the page: under the button, inside the window whatever the room below it
  useLayoutEffect(() => {
    if (!open || !props.floating) return;
    const place = () => {
      const box = ref.current?.getBoundingClientRect();
      if (!box) return;
      const height = popover.current?.offsetHeight ?? 340;
      const left = Math.max(6, Math.min(window.innerWidth - POPOVER_W - 6, box.right - POPOVER_W));
      const below = box.bottom + 6;
      const top = below + height <= window.innerHeight - 6 ? below : Math.max(6, box.top - 6 - height);
      setAt((before) => (before && before.left === left && before.top === top ? before : { left, top }));
    };
    place();
    // the form scrolled or the window changed: the popover stays with its button
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, props.floating]);
  if (!view || !props.coin) return null;
  const note = leverageNote(value);
  const margin = leverageMargin({ value, orderUsd: props.orderUsd ?? null, availableUsd: available });
  const apply = async (anyway = false) => {
    setBusy(true);
    try {
      if (anyway) await post("/api/priority/allow", {});
      const done = await post<{ leverage: number; cross: boolean; simulated: boolean }>("/api/leverage", { coin: props.coin, leverage: value, cross });
      setHeld(null);
      toast(`${props.coin}: leverage ${done.leverage}x ${done.cross ? "cross" : "isolated"}${done.simulated ? " (paper: simulated, margin estimates updated)" : " - accepted by Hyperliquid"}`, "ok");
      setOpen(false);
    } catch (e) {
      const hold = nonTradingHold(errorText(e));
      setHeld(hold);
      if (!hold) toastError(`${props.coin}: leverage not changed`, e);
    } finally {
      setBusy(false);
    }
  };
  const presets: { label: string; to: number; off: boolean; on: boolean }[] = [
    ...LEVERAGE_PRESETS.map((p) => ({ label: `${p}x`, to: p, off: p > max, on: value === p && p !== max })),
    { label: "Max", to: max, off: false, on: value === max },
  ];
  const body = open && (
    <div
      ref={popover}
      data-overlay
      data-leverage-popover
      role="dialog"
      aria-label={`Leverage for ${props.coin}`}
      className={cx("pop-in rounded-card border border-line-strong bg-elevated p-3 shadow-[0_16px_40px_rgba(var(--k-shadow),0.6)]", props.floating ? "fixed z-[60]" : "absolute right-0 top-full z-30 mt-1.5")}
      style={{ width: POPOVER_W, ...(props.floating ? { left: at?.left ?? 0, top: at?.top ?? 0, visibility: at ? undefined : "hidden" } : {}) }}
    >
      <div className="flex items-baseline justify-between">
        <span className="panel-title">
          Leverage · <span className="num">{symbolOf(props.coin)}</span> <DexTag coin={props.coin} />
        </span>
        <span className="text-read text-fg-dim">
          Max <span className="num text-fg">{max}x</span>
        </span>
      </div>
      <div className="mt-3 flex items-center gap-3">
        <input
          type="range"
          min={1}
          max={max}
          step={1}
          value={value}
          onChange={(e) => setValue(Number(e.target.value))}
          data-leverage-slider
          className="h-1.5 min-w-0 flex-1 cursor-pointer appearance-none rounded-full [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-ink-950 [&::-webkit-slider-thumb]:bg-fg-strong [&::-webkit-slider-thumb]:shadow"
          style={{ background: trackOf(value, max) }}
          aria-label="Leverage"
        />
        <span data-leverage-value data-leverage-tone={note.tone} className={cx("num w-12 text-right text-hero-sm font-bold leading-none", TONE_TEXT[note.tone])}>
          {value}x
        </span>
      </div>
      <div className="mt-1.5 flex items-center gap-1.5 text-read">
        <span className="h-1.5 w-1.5 rounded-full" style={{ background: TONE_FILL[note.tone] }} aria-hidden="true" />
        <span data-leverage-note className={cx("font-semibold", TONE_TEXT[note.tone])}>
          {note.word}
        </span>
      </div>
      <div className="seg-group seg-even mt-2 w-full gap-px" role="group" aria-label="Leverage presets">
        {presets.map((p) => (
          <button
            key={p.label}
            type="button"
            aria-disabled={p.off || undefined}
            title={p.off ? `${p.label} is above the ${max}x this market allows` : undefined}
            className={cx("seg num min-w-0 px-0.5 text-center", p.on && "seg-on seg-accent", p.off && "cursor-not-allowed opacity-40 hover:text-fg-dim")}
            onClick={() => !p.off && setValue(p.to)}
          >
            {p.label}
          </button>
        ))}
      </div>
      <div className="label mt-3">Margin mode</div>
      <div className="seg-group seg-even mt-1 w-full gap-px" role="group" aria-label="Margin mode">
        <button
          type="button"
          aria-disabled={!view.cross_allowed || undefined}
          className={cx("seg text-center", cross && "seg-on seg-accent", !view.cross_allowed && "cursor-not-allowed opacity-40")}
          onClick={() => view.cross_allowed && setCross(true)}
          title={view.cross_allowed ? "Cross: the whole account backs the position." : "This market allows isolated margin only: cross margin is not available."}
        >
          Cross
        </button>
        <button type="button" className={cx("seg text-center", !cross && "seg-on seg-accent")} onClick={() => setCross(false)} title="Isolated: only the margin put on this position can be lost.">
          Isolated
        </button>
      </div>
      {!view.cross_allowed && <div className="mt-1.5 text-read leading-snug text-amber">This market allows isolated margin only. Cross is locked by the exchange.</div>}
      <div className="mt-3 min-h-[34px] rounded-ctl border border-line bg-ink-900 px-2 py-1.5 text-read" data-leverage-margin>
        {margin ? <span className="num text-fg-strong">{margin}</span> : <span className="text-fg-faint">Enter a size to see its margin.</span>}
      </div>
      <div className="mt-2 text-read leading-snug text-fg-faint">{props.live ? "Updates leverage on Hyperliquid for this market." : "Paper: simulated locally."}</div>
      {held && (
        <div className="mt-2 rounded-ctl border border-amber/40 px-2 py-1.5 text-read leading-snug text-amber" role="alert" data-leverage-held>
          {held}
          <button type="button" className="btn mt-1.5 px-2" disabled={busy} title={SEND_ANYWAY_TITLE} data-leverage-anyway onClick={() => void apply(true)}>
            Send anyway
          </button>
        </div>
      )}
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" className="btn btn-ghost px-2" onClick={() => setOpen(false)}>
          Cancel
        </button>
        <button type="button" className="btn btn-strong px-3" disabled={busy || (value === view.value && cross === view.cross)} onClick={() => void apply()}>
          Apply {value}x {cross ? "Cross" : "Isolated"}
        </button>
      </div>
    </div>
  );
  return (
    <div ref={ref} className="relative" data-leverage-button>
      <button
        type="button"
        className={cx(
          "num flex shrink-0 items-center gap-1 whitespace-nowrap rounded-ctl",
          props.plain ? "target-sm rounded-[6px] border px-1.5 text-read" : cx("border font-semibold", props.prominent ? "target-md px-2.5 text-read" : "target-sm px-1.5 text-read"),
          props.plain ? (open ? "border-ink-550 bg-ink-700 text-fg-strong" : "border-ink-600 bg-ctl text-fg hover:bg-ink-650") : open ? "border-accent bg-ink-700 text-fg-strong" : "border-line-strong bg-elevated text-fg-strong hover:border-ink-600 hover:bg-ink-750",
        )}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        title={`Leverage and margin mode on ${props.coin} (${view.source === "account" ? "as set on your account" : view.source === "paper" ? "set in this paper session" : "default"}). Click to change.`}
      >
        {props.plain ? `${view.value}x ${view.cross ? "cross" : "isolated"}` : `${view.value}x · ${view.cross ? "Cross" : "Isolated"}`} <span className="text-fg-dim">▾</span>
      </button>
      {body && (props.floating ? createPortal(body, document.body) : body)}
    </div>
  );
}
