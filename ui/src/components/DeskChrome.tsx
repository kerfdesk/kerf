// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What every page of the desk wears, the desk's own and a pop-out window: the PAPER / SANDBOX strip, the banners under the header (a lost link,
// the Anti-Snipe Shield paused, the two states of a second window, the start-up check, an invalid agent) in one visual language (header/Banner.tsx),
// the toasts and the list of hotkeys (a dialog of the same family as every other: header/Modal.tsx).

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cx } from "../format";
import { useBindings } from "../hotkeyBindings";
import { helpSections } from "../hotkeyHelp";
import { useLabs } from "../labs";
import { explainError } from "../errors";
import { chipText } from "../modeLine";
import { modeBanner, SANDBOX_CHIP_TITLE } from "../notices";
import { parsePop } from "../popout";
import { createCell } from "../prefs";
import { controllerNote, TAKE_CONTROL, TAKING_CONTROL, VIEW_ONLY_BANNER } from "../sessions";
import { openSetupOn } from "../setupTab";
import { startupText } from "../startup";
import { takeControl, useSessionRole, useStore } from "../store";
import { resumeRules, useShieldStatus } from "./ShieldChip";
import { Banner } from "./header/Banner";
import { LockIcon, WarnIcon } from "./header/icons";
import { Modal } from "./header/Modal";
import { CopyDiagnosticsButton, ReportBugButton } from "./ReportBugButton";
import { deskLayer } from "../deskLayer";
import { liveEdges } from "./ProposalsToasts";
import { dismissToast, DISMISS_SIZE, LANE_WIDTH, placeDismiss, planLaneAtEnd, planToasts, toastError, useToasts, type Box, type Toast, type ToastPlan, type ToastTone } from "../toast";

/**
 * The strip says PAPER and names the network; before the engine's hello it says nothing, and in LIVE
 * it says nothing either: a LIVE desk is carried by the header's calm LIVE chip (and, in a pop-out, by
 * PopLiveChip), not by a full-width warning that sits over the work all day. The sandbox has no strip:
 * its chip in the bar (in a pop-out, PopLiveChip) says it once.
 */
export function ModeBanner() {
  const hello = useStore((s) => s.hello);
  const banner = modeBanner(hello);
  return (
    <>
      {banner && (
        <div data-mode-banner={banner.kind} data-network={hello?.network} title={banner.text} className="shrink-0 truncate border-b border-line bg-bar px-3 py-1 text-center text-read font-medium text-fg-dim">
          {banner.text}
        </div>
      )}
      <ShieldPausedBanner />
    </>
  );
}

/**
 * The Anti-Snipe Shield is PAUSED (`state.shield.state === "paused"`: the rules are paused, after CANCEL ALL or FLATTEN ALL or by hand): one amber banner in
 * the banner area under the header says so and who paused it, with a Resume button that resumes the rules in ONE click (no confirmation). While the request
 * is out the button reads "Resuming..." and takes no second press; a refusal stays in the banner. It leaves in the push that says the Shield is not paused
 * any more, and is not there while the Shield is off or has no feeds (nothing to resume). The same click is the chip's (ShieldChip.tsx `resumeRules`).
 */
export function ShieldPausedBanner() {
  // the chip's own status (the core's `state.shield`, else `rules.shield`), so the banner and the chip always say the same
  const status = useShieldStatus();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // one request per press, whoever asks: a second press while the first is out is nothing
  const sent = useRef(false);
  const paused = status.state === "paused";
  // a banner that came back after the rules were resumed starts clean
  useEffect(() => {
    if (!paused) {
      sent.current = false;
      setBusy(false);
      setError("");
    }
  }, [paused]);
  if (!paused) return null;
  const who = status.pausedBy || "the rule book";
  const resume = () => {
    if (sent.current) return;
    sent.current = true;
    setBusy(true);
    setError("");
    // resumeRules says the refusal itself (a toast with the engine's words); the banner keeps the fact until a press succeeds
    resumeRules()
      .then((ok) => {
        if (!ok) setError("The rules were not resumed: the reason is in the notice. Press Resume to try again.");
      })
      .catch((e) => setError(explainError(e)))
      .finally(() => {
        sent.current = false;
        setBusy(false);
      });
  };
  return (
    <div role="alert" data-shield-banner="paused" className="banner-warn">
      <span className="inline-flex shrink-0 items-center text-amber">
        <WarnIcon size={14} />
      </span>
      <span data-shield-banner-text>Anti-Snipe Shield is paused by {who}: its rules do not fire.</span>
      {/* a pop-out window only reads: the rules are resumed in the desk's own window */}
      {parsePop(location.search) !== null ? (
        <span className="font-normal opacity-90">Resume them in the desk's main window.</span>
      ) : (
        <button type="button" className="btn btn-sm btn-amber px-2.5 text-read" disabled={busy} data-shield-banner-resume title="Resume the rule book: Anti-Snipe and every other rule fire again" onClick={resume}>
          {busy ? "Resuming…" : "Resume"}
        </button>
      )}
      {error && (
        <span className="basis-full text-center text-read font-normal text-fg" data-shield-banner-error>
          {error}
        </span>
      )}
    </div>
  );
}

/**
 * A pop-out has no header with the mode switch: in LIVE it carries this one small chip instead, a status dot and
 * the words, in the same soft amber as the header's own. Never red: red is for what went wrong. In the sandbox it
 * carries the sandbox's own chip, graphite and with the hollow dot of the bar's: the one place the window says it is
 * a sandbox (the bar's chip is not in a pop-out, and the strip that said it twice is gone).
 */
export function PopLiveChip() {
  const hello = useStore((s) => s.hello);
  if (hello?.sandbox === true) {
    return (
      <span data-sandbox-chip="pop" className="chip shrink-0 whitespace-nowrap border-line-strong text-fg-dim" title={SANDBOX_CHIP_TITLE}>
        <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full border border-fg-faint" />
        Sandbox
      </span>
    );
  }
  if (!hello || hello.exec_mode !== "live") return null;
  const text = chipText("live", hello.network);
  return (
    <span data-live-chip="pop" className="chip shrink-0 whitespace-nowrap border-amber/35 bg-amber/10 text-amber" title="Live: every order is real, signed by your agent wallet and sent to the exchange">
      <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber" />
      {text}
    </span>
  );
}

export function LinkLostBar() {
  const link = useStore((s) => s.link);
  if (link !== "closed") return null;
  return (
    <Banner tone="danger" role="alert" title="The numbers on this page are frozen. Orders already on the exchange stay there; exchange stops keep working." data={{ "data-link-lost": "" }}>
      Lost connection to the local KERF engine: reconnecting every second. If KERF was closed, start it again.
    </Banner>
  );
}

/**
 * More than one window of the desk is open (the core says so, src/sessions.ts). The two states cannot be confused:
 * - the window that holds the control wears a small graphite note with an eye (`This window has control · 1 other KERF window is open in view-only
 *   mode.`): it is no warning, nothing is wrong with this window;
 * - the window that may not trade wears an amber banner with a lock and the one button that makes it the active one (`Take Control Here`): the
 *   other window becomes view-only. The button says so while it works; a failure is a toast.
 * One window (a sandbox, an older core, a pop-out): nothing. A banner, not a chip: the header has no room for one.
 */
export function SessionBanner() {
  const role = useSessionRole();
  const count = useStore((s) => s.uiSessions?.count ?? 2);
  const [busy, setBusy] = useState(false);
  if (role === "alone") return null;
  if (role === "controller") {
    return (
      <Banner tone="note" data={{ "data-session-note": "controller" }} title="Two or more windows of the desk are open. This one may trade; the others only watch until one of them takes control.">
        {controllerNote(count)}
      </Banner>
    );
  }
  return (
    <Banner
      tone="warn"
      role="alert"
      icon={<LockIcon size={14} />}
      data={{ "data-session-banner": "view-only" }}
      action={
        <button
          type="button"
          className="btn btn-sm btn-amber px-2.5 text-read"
          disabled={busy}
          data-take-control
          title="Makes this window the one that trades; the other window becomes view-only"
          onClick={() => {
            setBusy(true);
            takeControl()
              .catch((error) => toastError("Take control", error))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? TAKING_CONTROL : TAKE_CONTROL}
        </button>
      }
    >
      {VIEW_ONLY_BANNER}
    </Banner>
  );
}

/** The start-up check was closed on this page: it stays closed until the page is loaded again. */
const startupClosed = createCell(false);

/**
 * What the desk found on the exchange when this session began (`state.startup`, src/startup.ts): shown only when it is not clean, in amber under the
 * header, and closed with its button for this page load. A banner, like the window one: the header has no room for a reading this long.
 */
export function StartupBanner() {
  const check = useStore((s) => s.state?.startup);
  const closed = startupClosed.use();
  const text = check ? startupText(check) : null;
  if (!text || closed) return null;
  return (
    <Banner
      tone="warn"
      role="status"
      data={{ "data-startup-banner": "" }}
      action={
        <button type="button" className="btn btn-sm btn-amber px-2.5 text-read" title="Closes this note until the page is loaded again" data-startup-dismiss onClick={() => startupClosed.set(true)}>
          Dismiss
        </button>
      }
    >
      <span data-startup-text>{text}</span>
    </Banner>
  );
}

/**
 * The agent wallet is not valid on the exchange (`state.agent_invalid`): the core has stopped sending orders. Red, under the header, with the one
 * click that opens Setup on the account tab, where the agent is approved again.
 */
export function AgentInvalidBanner(props: { onSetup: () => void }) {
  const invalid = useStore((s) => s.state?.agent_invalid === true);
  if (!invalid) return null;
  return (
    <Banner
      tone="danger"
      role="alert"
      data={{ "data-agent-invalid-banner": "" }}
      action={
        <button
          type="button"
          className="btn btn-sm btn-strong px-2.5 text-read"
          title="Opens Setup on Account & Mode, where the agent is approved again"
          data-agent-invalid-setup
          onClick={() => {
            openSetupOn("account", "agent");
            props.onSetup();
          }}
        >
          Open Setup
        </button>
      }
    >
      Your agent wallet is not valid, so KERF has stopped sending orders. Approve it again in Setup, under Account.
    </Banner>
  );
}

const TOAST_BAR: Record<ToastTone, string> = {
  info: "bg-fg-faint",
  ok: "bg-fg-strong",
  warn: "bg-amber",
  error: "bg-ask",
  signal: "bg-sky",
};

/** The text colour a toast's tone gives its title and the ticker's counter. */
const TOAST_TEXT: Record<ToastTone, string> = {
  info: "text-fg-dim",
  ok: "text-fg-strong",
  warn: "text-amber",
  error: "text-ask",
  signal: "text-sky",
};

/** The header's kill switches: CANCEL ALL and FLATTEN ALL, in every state of their words (the header is not drawn by this file, so it is found by what it says). */
const KILL_SWITCH = /^(cancel all|canceling|flatten all|confirm flatten|flattening)/i;
const INTERACTIVE = 'button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="link"]';

const boxOf = (el: Element): Box | null => {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null;
};

/**
 * What the page looks like to the toasts, measured now: the zones a toast may never lie on (every `[data-toast-keepout]` root: the order entry, the positions
 * panel; and the header's CANCEL ALL / FLATTEN ALL), the header's own items (the ticker must not cover them) and the controls on the line under the header.
 */
function readPage(): { keepouts: Box[]; header: Box[]; headerBottom: number; bannersBottom: number; under: Box[]; controls: Box[] } {
  const keepouts: Box[] = [];
  document.querySelectorAll("[data-toast-keepout]").forEach((el) => {
    const box = boxOf(el);
    if (box) keepouts.push(box);
  });
  const bar = document.querySelector("header");
  const header: Box[] = [];
  let headerBottom = 0;
  let bannersBottom = 0;
  if (bar) {
    headerBottom = Math.round(bar.getBoundingClientRect().bottom);
    bannersBottom = headerBottom;
    // the banners are the rows between the header and the content (the content row is the first tall one): the lane stands under them, not over a Resume button
    let after = false;
    for (const el of Array.from(bar.parentElement?.children ?? [])) {
      if (el === bar) after = true;
      else if (after && !el.hasAttribute("data-toast-host")) {
        const r = el.getBoundingClientRect();
        if (r.height <= 0) continue;
        if (r.height > 100) break;
        bannersBottom = Math.max(bannersBottom, Math.round(r.bottom));
      }
    }
    bar.querySelectorAll("button").forEach((el) => {
      if (!KILL_SWITCH.test(el.textContent?.trim() ?? "")) return;
      const box = boxOf(el);
      if (box) keepouts.push(box);
    });
    // the header's items are its islands: the flexible gaps between them (marked aria-hidden) are the room the ticker may stand in
    Array.from(bar.children).forEach((el) => {
      if (el.getAttribute("aria-hidden") === "true") return;
      const box = boxOf(el);
      if (box) header.push(box);
    });
  }
  const under: Box[] = [];
  // the page's controls that stand where their box is: the Dismiss button of a card keeps off every one of them. A control scrolled out of the box it
  // scrolls in is not one (its box lies over something else). A control UNDER a dialog, a menu or a panel still is: the moment that closes it can be
  // pressed again, and the Dismiss button must not be found on top of it then (v1.2.0: the lane is read again only every 400 ms).
  const controls: Box[] = [];
  const clips = new Map<Element, DOMRect | null>();
  const clipOf = (el: Element): DOMRect | null => {
    let rect = clips.get(el);
    if (rect === undefined) {
      const style = getComputedStyle(el);
      rect = style.overflowX === "visible" && style.overflowY === "visible" ? null : el.getBoundingClientRect();
      clips.set(el, rect);
    }
    return rect;
  };
  const inItsBoxes = (el: Element, box: Box): boolean => {
    const x = (box.left + box.right) / 2;
    const y = (box.top + box.bottom) / 2;
    for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
      const rect = clipOf(up);
      if (rect && (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom)) return false;
    }
    return true;
  };
  document.querySelectorAll(INTERACTIVE).forEach((el) => {
    if (el.closest("[data-toast-host]")) return;
    const box = boxOf(el);
    if (!box) return;
    if (!bar?.contains(el) && box.bottom > headerBottom && box.top < headerBottom + 32) under.push(box);
    if (box.right <= 0 || box.bottom <= 0 || box.left >= window.innerWidth || box.top >= window.innerHeight) return;
    if (getComputedStyle(el).visibility === "hidden") return;
    if (inItsBoxes(el, box)) controls.push(box);
  });
  return { keepouts, header, headerBottom, bannersBottom, under, controls };
}

const samePlan = (a: ToastPlan | null, b: ToastPlan) => a !== null && a.mode === b.mode && a.left === b.left && a.top === b.top && a.width === b.width;

type Spots = Record<number, { left: number; top: number }>;
const sameSpots = (a: Spots, b: Spots) => {
  const keys = Object.keys(b);
  return keys.length === Object.keys(a).length && keys.every((key) => a[Number(key)]?.left === b[Number(key)].left && a[Number(key)]?.top === b[Number(key)].top);
};

/** One toast's line of the ticker: its caption and its text on one line. */
const oneLine = (t: Toast) => `${t.title ? `${t.title} · ` : ""}${t.text.replace(/\s+/g, " ")}`;

/**
 * The toasts. A lane at the bottom right over the status line (in the classic desk and in a pop-out: at the top centre, directly under the header): the cards take no pointer events (a click goes through to whatever is under
 * them) and only the small Dismiss button of each card is clickable; they expire by themselves. The lane is an overlay, so nothing in the layout
 * moves when a toast comes or goes. On every change and every resize the host measures the zones marked `data-toast-keepout` (see src/toast.ts) and
 * puts the lane where its whole stack touches none of them; where no free lane of 320 px exists the lane is taken off the screen and the newest message
 * shows as a one-line ticker in the header's row, with a +N counter for the others (the lane stays in the page, off screen, for the screen reader and
 * to be measured).
 */
export function ToastHost() {
  const toasts = useToasts();
  const stack = useRef<HTMLDivElement>(null);
  const [plan, setPlan] = useState<ToastPlan | null>(null);
  // where each card's Dismiss button stands (inside the card): off every other control of the page
  const [spots, setSpots] = useState<Spots>({});
  const measure = () => {
    const el = stack.current;
    if (!el) return;
    const page = readPage();
    const base = { width: window.innerWidth, headerBottom: page.headerBottom, stackHeight: el.offsetHeight, keepouts: page.keepouts, headerItems: page.header, underItems: page.under };
    const cards = Array.from(el.children) as HTMLElement[];
    // the lane where the plan puts it, if each card's Dismiss button has a place on it that is no other control's (a card that lies wholly over a row of tabs
    // has none): else the lane stands lower, and where it can stand nowhere without that, the ticker takes the toasts
    // the desk of 1.3.0 keeps the lane at the bottom right, over its status line; the classic desk and a pop-out under the header, as they had it
    const atEnd = document.querySelector('[data-desk-shell="modes"]') !== null;
    // a page whose main buttons are its last row (Strategies: "Put on the chart") marks that row: the lane stands over it, not on it
    const line = document.querySelector("[data-status-line]")?.getBoundingClientRect().top ?? window.innerHeight;
    const last = document.querySelector("[data-toast-floor]")?.getBoundingClientRect();
    const foot = last && last.height > 0 && last.top < line && last.bottom > line - 40 ? last.top : line;
    const soft = atEnd ? [...page.controls, ...liveEdges()] : [];
    // the market's strip (price, change, funding) is never under a message; where every place is some control's, the lane stands in the chart, over its foot
    const strip = document.querySelector("[data-market-strip]")?.getBoundingClientRect();
    const ceiling = Math.max(page.bannersBottom, strip && strip.height > 0 ? strip.bottom : 0) + 6;
    const inChart = (): ToastPlan | null => {
      const chart = document.querySelector('[data-panel-kind="chart"] [data-chart-market]')?.getBoundingClientRect();
      const width = chart ? Math.min(LANE_WIDTH, Math.floor(chart.width) - 12) : 0;
      if (!chart || width < 220) return null;
      const was = el.style.width;
      el.style.width = `${width}px`;
      const height = el.offsetHeight;
      el.style.width = was;
      // over the time axis and over the buttons of the scale, which come up under the pointer: the cards' own Dismiss keeps its corner
      const scale = document.querySelector('[data-panel-kind="chart"] [data-chart-scalebar-box]')?.getBoundingClientRect();
      const top = Math.round(Math.min(chart.bottom - 28, scale && scale.height > 0 ? scale.top : Infinity) - 6 - height);
      return top < chart.top ? null : { mode: "lane", left: Math.round(chart.right - 6 - width), top, width };
    };
    const attempt = (extra: number): { plan: ToastPlan; spots: Spots; ok: boolean } => {
      const plan =
        (atEnd ? planLaneAtEnd({ width: window.innerWidth, top: ceiling, floor: Math.round(foot) - 6 - extra, stackHeight: el.offsetHeight, keepouts: page.keepouts, soft, spare: inChart }) : null) ??
        planToasts({ ...base, bannersBottom: page.bannersBottom + extra });
      if (plan.mode !== "lane") return { plan, spots: {}, ok: false };
      const spots: Spots = {};
      for (const card of cards) {
        const id = Number(card.dataset.toastId);
        const spot = id ? placeDismiss({ width: Math.min(card.offsetWidth, plan.width), height: card.offsetHeight }, { left: plan.left, top: plan.top + card.offsetTop }, page.controls) : null;
        if (!spot) return { plan, spots, ok: false };
        spots[id] = spot;
      }
      return { plan, spots, ok: true };
    };
    let chosen = attempt(0);
    if (!chosen.ok && chosen.plan.mode === "lane") {
      let found = false;
      for (let extra = 12; extra <= 240 && !found; extra += 12) {
        const next = attempt(extra);
        if (next.ok) {
          chosen = next;
          found = true;
        }
      }
      // no lane that is clean all the way down: the ticker (it stands in the header's row, off every control)
      if (!found) chosen = { plan: planToasts({ ...base, stackHeight: 1e6 }), spots: {}, ok: true };
    }
    const next = chosen.plan;
    setPlan((was) => (samePlan(was, next) ? was : next));
    if (next.mode === "lane") setSpots((was) => (sameSpots(was, chosen.spots) ? was : chosen.spots));
  };
  const latest = useRef(measure);
  latest.current = measure;
  // before the frame is painted: a toast is never drawn in a place the plan has not cleared
  useLayoutEffect(() => latest.current(), [toasts]);
  const showing = toasts.length > 0;
  useEffect(() => {
    if (!showing) return;
    const run = () => latest.current();
    window.addEventListener("resize", run);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(run);
    observer?.observe(document.body);
    // a panel moved by hand or a banner that came is no resize of the window: the plan is read again while toasts are up
    const timer = window.setInterval(run, 400);
    return () => {
      window.removeEventListener("resize", run);
      observer?.disconnect();
      window.clearInterval(timer);
    };
  }, [showing]);
  if (!showing) return null;
  const ticker = plan?.mode === "ticker";
  const newest = toasts[0];
  return (
    <div data-toast-host {...deskLayer}>
      <div
        ref={stack}
        className="pointer-events-none fixed z-[46] flex flex-col gap-2"
        style={{ width: plan && plan.mode === "lane" ? plan.width : LANE_WIDTH, left: plan && plan.mode === "lane" ? plan.left : -10000, top: plan && plan.mode === "lane" ? plan.top : 0 }}
        role="status"
        aria-live="polite"
        data-toast-lane={plan?.mode ?? "measuring"}
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            data-toast-card={t.tone}
            data-toast-id={t.id}
            className="toast-in pointer-events-none relative flex overflow-hidden rounded-card border border-line-strong bg-elevated shadow-[0_12px_32px_rgba(var(--k-shadow),0.55)]"
            onClick={() => dismissToast(t.id)}
          >
            <span className={cx("w-[3px] shrink-0", TOAST_BAR[t.tone])} />
            <div className="min-w-0 flex-1 py-2 pl-3 pr-7">
              {t.title && <div className={cx("label mb-0.5", t.tone === "error" ? "!text-ask" : t.tone === "warn" ? "!text-amber" : "")}>{t.title}</div>}
              {/* an extension's alert text has no length limit: it wraps and stops at six lines, the rest in the tooltip */}
              <div className="line-clamp-6 whitespace-pre-line break-words text-read leading-snug text-fg" title={t.text.length > 240 ? t.text : undefined}>
                {t.text}
              </div>
            </div>
            <button type="button" aria-label="Dismiss" title="Dismiss" data-toast-dismiss className="toast-x pointer-events-auto absolute rounded-ctl text-value leading-none text-fg-dim hover:bg-ink-700 hover:text-fg" style={{ left: spots[t.id]?.left ?? LANE_WIDTH - DISMISS_SIZE - 6, top: spots[t.id]?.top ?? 4, width: DISMISS_SIZE, height: DISMISS_SIZE }} onClick={() => dismissToast(t.id)} />
          </div>
        ))}
      </div>
      {ticker && plan && newest && (
        <div
          data-toast-ticker={newest.tone}
          className="pointer-events-none fixed z-[46] flex items-center overflow-hidden rounded-ctl border border-line-strong bg-elevated shadow-[0_6px_18px_rgba(var(--k-shadow),0.5)]"
          style={{ left: plan.left, top: plan.top, width: plan.width, height: 24 }}
        >
          <span className={cx("h-full w-[3px] shrink-0", TOAST_BAR[newest.tone])} />
          <span className={cx("min-w-0 flex-1 truncate px-2 text-read", newest.tone === "error" ? "text-ask" : newest.tone === "warn" ? "text-amber" : "text-fg")} data-toast-ticker-text>
            {oneLine(newest)}
          </span>
          {toasts.length > 1 && (
            <span className={cx("num shrink-0 pr-1 text-read font-semibold", TOAST_TEXT[newest.tone])} data-toast-ticker-more title={`${toasts.length - 1} more notice${toasts.length === 2 ? "" : "s"}`}>
              +{toasts.length - 1}
            </span>
          )}
          <button type="button" aria-label="Dismiss" title="Dismiss" data-toast-dismiss className="toast-x pointer-events-auto mr-0.5 h-5 w-5 shrink-0 rounded-ctl text-value leading-none text-fg-dim hover:bg-ink-700 hover:text-fg" onClick={() => dismissToast(newest.id)} />
        </div>
      )}
    </div>
  );
}

/** The key as capped letters: "Ctrl+Shift+B" reads "Ctrl + Shift + B"; a family reads "Alt+1 .. 9". */
const spaced = (keys: string) => (keys === "?" ? "?" : keys.replace(/\+(?=.)/g, " + "));

function HotkeyRow(props: { keys: string; text: string }) {
  return (
    <div className="flex items-baseline gap-3 text-read">
      <span className="num w-36 shrink-0 whitespace-nowrap rounded-ctl border border-line-strong bg-input px-1.5 py-0.5 text-center font-semibold text-fg-strong" data-hotkey-keys>
        {spaced(props.keys)}
      </span>
      <span className="text-fg">{props.text}</span>
    </div>
  );
}

/** The list of hotkeys: a dialog of the same family as every other (key names in level 1, what they do in level 2). Which key does what is the binding's, not this file's. */
export function HotkeysOverlay(props: { onClose: () => void; popout?: boolean }) {
  const exec = useStore((s) => s.execHotkeys);
  const bindings = useBindings();
  const labs = useLabs();
  const { sections, unbound } = helpSections(bindings, props.popout === true, labs);
  return (
    <Modal
      title="Keyboard shortcuts"
      onClose={props.onClose}
      width={680}
      focusFirst="close"
      dataAttr="data-hotkey-help"
      footer={
        <>
          <span className="mr-auto text-read text-fg-dim">Found a bug?</span>
          <ReportBugButton />
          <CopyDiagnosticsButton />
        </>
      }
    >
      <div className="space-y-3">
        {sections.map((section, index) => {
          const trades = section.group === "Trading" || section.group === "Positions";
          return (
            <div key={section.group} className={cx("space-y-1.5", index > 0 && "border-t border-line pt-3")} data-hotkey-section={section.group}>
              <div className="flex items-baseline justify-between gap-3">
                <span className="label">{section.group}</span>
                <span className={cx("text-read font-semibold", trades && exec ? "text-fg-strong" : "text-fg-dim")}>{trades ? (exec ? "On" : "Off · switch on in Setup") : "Always on"}</span>
              </div>
              <div className={cx("space-y-1.5", trades && !exec && "opacity-60")}>
                {section.rows.map((row) => (
                  <HotkeyRow key={row.ids.join()} keys={row.keys} text={row.text} />
                ))}
              </div>
            </div>
          );
        })}
        <div className="space-y-1 border-t border-line pt-3 text-read leading-snug text-fg-faint">
          {unbound > 0 && (
            <p className="text-fg-dim" data-hotkey-unbound>
              {unbound} more actions have no key: give them one in Setup, Hotkeys.
            </p>
          )}
          <p>
            Hotkeys are ignored while you type in a field (the palette key works everywhere), behind a dialog, and on auto-repeat. Execution hotkeys also stop on stale market data, where only the cancels still work.
          </p>
          <p>Letters and digits are read by the physical key, so they work on any keyboard layout.</p>
          <p>
            The key of FLATTEN ALL only opens its confirmation: nothing is closed until you confirm it (unless Instant Flatten is on in Setup, Risk &amp; Execution). Cancel All and this list are on whatever the switch says.
          </p>
        </div>
      </div>
    </Modal>
  );
}
