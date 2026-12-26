// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, RefObject } from "react";

import { SectionHead, cx } from "./ui";

// Real screenshots of the desk (1920x1080, Paper on live mainnet data, no wallet), all taken in one run of
// website/scripts/shots.mjs. How: website/README.md.
const SHOTS = [
  {
    id: "trading",
    tab: "Trading",
    caption: "Trading on BTC: the chart with the position, its stop and its target, the order book, and the Order panel, which says what a Smart Maker order and a market order would cost before you send one.",
    alt: "KERF desk, Trading: 15-minute candles of BTC with the lines of a long position, its stop and its target, the order book, the Order panel with Smart Maker chosen and the two costs side by side, and the table of positions below.",
  },
  {
    id: "bots",
    tab: "Bots",
    caption: "Bots (F8): Freqtrade on XRP, a CCXT quoter on SOL, a grid with the Hyperliquid Python SDK on ETH and the TypeScript SDK on HYPE, all in Paper, each with its own address and limits. The lines show what each one sends through KERF.",
    alt: "KERF desk, Bots: the day's result and cost of all bots, the requests a minute and the delay KERF adds, a list of four bots with their orders on the way to Hyperliquid, the activity log, and the card of the Freqtrade bot with its limits.",
  },
  {
    id: "review",
    tab: "Review",
    caption: "Review, Costs: what trading cost, what limit orders saved or cost against sending all at market, and where the rest went: Hyperliquid's fee, spread, slippage and funding, then market by market.",
    alt: "KERF desk, Review on the Costs page: the total cost, what limit orders saved or cost, the share filled by limit orders and the KERF fee, then a bar for each part of the cost and a table by market.",
  },
  {
    id: "ai",
    tab: "AI assistant",
    caption: "Automation, AI assistant: an order proposed over MCP waits with its reason until you press Confirm. The switches and the limits on the right say what an assistant may do.",
    alt: "KERF desk, Automation on the AI assistant page: a proposal to sell $100 of BTC with its reason and the buttons Reject and Confirm, how the assistant's ideas did, and on the right what it may do and the limits for its proposals.",
  },
] as const;

/** the release the pictures were taken for: a new set has new names (/media/ is cached for 30 days) */
const TAG = "131";
const src = (id: string) => `/media/${id}-${TAG}.webp`;
const srcSet = (id: string) => `/media/${id}-${TAG}-960.webp 960w, /media/${id}-${TAG}.webp 1920w`;

type Shot = (typeof SHOTS)[number];

// What the lightbox shows. It is mounted only while the dialog is open, so every opening starts
// with the picture fitted to the screen. A tap on the picture (or the Zoom button) switches to its
// real pixels inside a frame that scrolls; the next tap fits it again. The sizes are classes in
// index.css: the CSP allows no style attributes.
function Lightbox(props: { shot: Shot; closeRef: RefObject<HTMLButtonElement>; onClose: () => void }) {
  const { shot } = props;
  const [zoomed, setZoomed] = useState(false);
  const frame = useRef<HTMLDivElement | null>(null);
  const picture = useRef<HTMLImageElement | null>(null);
  // the point of the picture to bring to the middle of the frame, as shares of its width and height
  const anchor = useRef({ x: 0.5, y: 0.5 });

  useLayoutEffect(() => {
    const f = frame.current;
    const p = picture.current;
    if (!zoomed || !f || !p) return;
    f.scrollLeft = anchor.current.x * p.offsetWidth - f.clientWidth / 2;
    f.scrollTop = anchor.current.y * p.offsetHeight - f.clientHeight / 2;
  }, [zoomed]);

  const onPicture = (e: MouseEvent<HTMLImageElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    anchor.current = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
    setZoomed((z) => !z);
  };

  const onZoomButton = () => {
    anchor.current = { x: 0.5, y: 0.5 };
    setZoomed((z) => !z);
  };

  // a click on the dimmed area closes the lightbox; a click on the bar, the picture or the caption does not
  const onBackdrop = (e: MouseEvent<HTMLDivElement>) => {
    if (!(e.target as Element).closest("[data-keep]")) props.onClose();
  };

  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-2 sm:p-5" onClick={onBackdrop}>
      <div data-keep className="flex w-full max-w-[1920px] shrink-0 items-center justify-between gap-3">
        <p className="panel-title truncate">
          {shot.tab} <span className="num font-normal text-fg-faint">1920 &times; 1080</span>
        </p>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" className="btn btn-sm lightbox-zoom" onClick={onZoomButton}>
            {zoomed ? (
              "Fit screen"
            ) : (
              <>
                Zoom <span className="num font-normal text-fg-dim">1:1</span>
              </>
            )}
          </button>
          <button ref={props.closeRef} type="button" className="btn" onClick={props.onClose}>
            Close <span className="num hidden font-normal text-fg-dim sm:inline">Esc</span>
          </button>
        </div>
      </div>
      {/* zoomed, the frame is all picture and scrollbars, and a click on a scrollbar must not close */}
      <div ref={frame} data-keep={zoomed || undefined} className={cx("lightbox-frame", zoomed && "is-zoomed")}>
        <img
          ref={picture}
          data-keep
          src={src(shot.id)}
          width={1920}
          height={1080}
          alt={shot.alt}
          className={cx("lightbox-img rounded-card border border-line bg-ink-850", zoomed && "is-zoomed")}
          onClick={onPicture}
        />
      </div>
      <p data-keep className="max-w-[1100px] shrink-0 text-center text-xs leading-4 text-fg-dim">
        {shot.caption}
      </p>
    </div>
  );
}

export function Showcase() {
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState(false);
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);
  const dialog = useRef<HTMLDialogElement | null>(null);
  const closeButton = useRef<HTMLButtonElement | null>(null);
  const shot = SHOTS[active];

  // The lightbox is a modal <dialog>: the browser keeps focus inside it, closes it on Esc and
  // returns focus to the screenshot afterwards.
  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      // showModal focuses the first control, which is Zoom; the dialog should open on Close
      closeButton.current?.focus();
    }
    if (!open && d.open) d.close();
    document.documentElement.classList.toggle("modal-open", open);
    return () => document.documentElement.classList.remove("modal-open");
  }, [open]);

  const select = (i: number, focus: boolean) => {
    const n = (i + SHOTS.length) % SHOTS.length;
    setActive(n);
    if (focus) tabs.current[n]?.focus();
  };

  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowRight") select(active + 1, true);
    else if (e.key === "ArrowLeft") select(active - 1, true);
    else if (e.key === "Home") select(0, true);
    else if (e.key === "End") select(SHOTS.length - 1, true);
    else return;
    e.preventDefault();
  };

  return (
    <div className="panel">
      <div className="panel-hd justify-between gap-0 px-1">
        <div role="tablist" aria-label="Terminal workspaces" className="flex min-w-0 overflow-x-auto">
          {SHOTS.map((s, i) => (
            <button
              key={s.id}
              ref={(el) => {
                tabs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`shot-tab-${s.id}`}
              aria-selected={i === active}
              aria-controls="shot-panel"
              tabIndex={i === active ? 0 : -1}
              className={cx("tab", i === active && "tab-on")}
              onClick={() => select(i, false)}
              onKeyDown={onTabKey}
            >
              {s.tab}
            </button>
          ))}
        </div>
        <span className="chip mx-2 hidden shrink-0 md:inline-flex">Paper mode &middot; live mainnet data</span>
      </div>

      <div id="shot-panel" role="tabpanel" aria-labelledby={`shot-tab-${shot.id}`}>
        <button type="button" className="program-edge group relative block w-full cursor-zoom-in bg-well" onClick={() => setOpen(true)} aria-label={`Open the full-size screenshot: ${shot.tab}`}>
          <img
            key={shot.id}
            src={src(shot.id)}
            srcSet={srcSet(shot.id)}
            sizes="(min-width: 1280px) 1230px, 100vw"
            width={1920}
            height={1080}
            alt={shot.alt}
            decoding="async"
            className="block h-auto w-full"
          />
          <span className="chip pointer-events-none absolute bottom-2 right-2 border-ink-600 bg-ink-900/90 text-fg opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">
            Full size 1920 &times; 1080
          </span>
        </button>
        {/* the captions of the other pictures stay in the page, hidden: the built HTML holds the whole text */}
        {SHOTS.map((s, i) => (
          <p key={s.id} hidden={i !== active} className="border-t border-line px-3 py-2.5 text-[14px] leading-[21px] text-fg-dim">
            {s.caption}
          </p>
        ))}
      </div>

      <dialog ref={dialog} className="lightbox" aria-label={`${shot.tab}: full-size screenshot`} onClose={() => setOpen(false)}>
        {open && <Lightbox shot={shot} closeRef={closeButton} onClose={() => setOpen(false)} />}
      </dialog>
    </div>
  );
}

/** The screenshots as a section of their own, under the six main functions. */
export function Screens() {
  return (
    <section id="screens" aria-labelledby="screens-title" className="screen">
      <div className="page">
        <SectionHead id="screens-title" title="The desk, as it runs">
          Real screenshots of the desk in Paper mode on live mainnet data, 1920 x 1080. Click a picture for the full size.
        </SectionHead>
        <div className="mt-8">
          <Showcase />
        </div>
      </div>
    </section>
  );
}
