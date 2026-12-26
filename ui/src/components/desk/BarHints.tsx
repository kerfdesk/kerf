// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The hints of the chips of the desk's bar and of its status line (owner 21.12, v130/design/live-tour.png): Tilt Guard, Bots, Connect, Today, the mode,
// Cancel all, Flatten all and, where they are on, the reference prices each say in plain words what they are and what a click does, by the chip,
// at once (80 ms, the owner's limit is 150). The chip's own title stands back while its hint is shown, so the browser's tooltip never comes on top of it.

import { useEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

export interface BarHint {
  head: string;
  body: string;
  /** the figures a hint carries under its words, as label and value */
  lines?: [string, string][];
  /** what a click does */
  click?: string;
}

const SHOW_MS = 80;
const CARD_W = 300;

/** The chips that have a hint, and their words; `title` is the chip's own tooltip, for the states the hint does not spell out. */
export const BAR_HINTS: readonly { selector: string; hint: (element: HTMLElement, title: string) => BarHint }[] = [
  {
    selector: "[data-desk-tilt]",
    hint: (element, title) =>
      element.dataset.deskTilt === "off"
        ? { head: "Tilt Guard is off.", body: "Turned on in Hard, it refuses new entries for the day after a loss limit or a losing streak you set; Soft only warns.", click: "Click to set it up" }
        : { head: "Tilt Guard is on.", body: title || "It stops new orders for the day after the loss limit or the losing streak you set.", click: "Click to open its settings" },
  },
  {
    selector: "[data-bots-chip]",
    hint: (_element, title) => ({ head: "Bots.", body: title || "Programs that trade through this desk, each inside the limits of its token.", click: "Click to see their tasks, pause them or connect one" }),
  },
  {
    selector: '[data-account-state="none"]',
    hint: () => ({ head: "No wallet connected.", body: "Paper trading needs none. Live needs a wallet and a trade-only agent wallet.", click: "Click to connect one" }),
  },
  {
    // the caret beside Connect wallet once accounts are saved (owner's note 21.12: the "∨" between CONNECT and day)
    selector: "[data-saved-accounts]",
    hint: () => ({ head: "Saved accounts.", body: "The wallets and public addresses saved on this desk; none is active now.", click: "Click to pick one to trade with" }),
  },
  {
    selector: "[data-desk-day]",
    hint: (element) => {
      const lines: [string, string][] = [];
      // Review's own words and count (Results, Costs): one name for one thing
      if (element.dataset.hintClosed) lines.push(["Closed trades", element.dataset.hintClosed]);
      if (element.dataset.hintFees) lines.push(["Fees, taken off", element.dataset.hintFees]);
      if (element.dataset.hintFunding) lines.push(["Funding, not in this figure", element.dataset.hintFunding]);
      if (element.dataset.hintSaved) lines.push([element.dataset.hintSaved.startsWith("-") ? "Limit orders, against market" : "Saved by limit orders", element.dataset.hintSaved]);
      return { head: "Today.", body: element.dataset.hintDay ?? "The day's realized result, after fees.", lines };
    },
  },
  {
    selector: "[data-mode-switch]",
    hint: (element) =>
      element.dataset.execMode === "live"
        ? { head: "Live.", body: "Every order is real: signed by your agent wallet and sent to the exchange.", click: "Click for Paper and the network" }
        : { head: "Paper.", body: "Fills are simulated on real market data; nothing is sent to the exchange.", click: "Click for Live and the network" },
  },
  {
    selector: "[data-kill-switches] > button:first-child",
    hint: () => ({ head: "Cancel all.", body: "Cancels the resting orders and pauses your bots, if any are connected. Positions and their exchange stops stay.", click: "One click does it" }),
  },
  {
    selector: "[data-kill-switches] > .btn-sell",
    hint: (element) => ({
      head: "Flatten all.",
      body: "Cancels the resting orders, pauses your bots, if any are connected, then closes every perp position with reduce-only orders. Their stops and targets go with them.",
      // with spot beside the positions the button opens its question, however it is pressed (RiskControls.tsx)
      click: element.dataset.asksFirst === undefined ? "Hold for half a second, or click twice" : "Click: it asks first, because of the spot you hold",
    }),
  },
  {
    selector: "[data-ref-feeds]",
    hint: () => ({ head: "Reference prices are on.", body: "The book also shows the public prices of Binance and Coinbase for this market. Read-only: no key, no order there.", click: "Click for their switch in Setup" }),
  },
];

const SELECTOR = BAR_HINTS.map((rule) => rule.selector).join(", ");

interface Shown {
  element: HTMLElement;
  hint: BarHint;
  /** the chip's own tooltip, put away while the hint is up */
  title: string;
  left: number;
  /** under the chip, or over it for a chip at the foot of the window */
  top?: number;
  bottom?: number;
}

/** Listens to the bar and draws the hint of the chip under the pointer or the keyboard. */
export function BarHints(props: { bar: RefObject<HTMLElement | null> }) {
  const [shown, setShown] = useState<Shown | null>(null);
  useEffect(() => {
    const bar = props.bar.current;
    if (!bar) return;
    let current: HTMLElement | null = null;
    // the chip that was pressed: what it opened stands where its hint would, and the hint stays away until the pointer has left the chip
    let pressed: HTMLElement | null = null;
    let timer = 0;
    const restore = (element: HTMLElement) => {
      if (element.dataset.kerfTitle !== undefined) {
        if (element.dataset.kerfTitle) element.setAttribute("title", element.dataset.kerfTitle);
        delete element.dataset.kerfTitle;
      }
    };
    const hide = () => {
      window.clearTimeout(timer);
      if (current) restore(current);
      current = null;
      setShown(null);
    };
    const enter = (element: HTMLElement) => {
      if (element === current || element === pressed) return;
      hide();
      current = element;
      // the browser's tooltip stands back while the hint is up
      const title = element.getAttribute("title") ?? "";
      element.dataset.kerfTitle = title;
      element.removeAttribute("title");
      timer = window.setTimeout(() => {
        if (current !== element || !element.isConnected) return;
        const rule = BAR_HINTS.find((entry) => element.matches(entry.selector));
        if (!rule) return;
        const rect = element.getBoundingClientRect();
        setShown({ element, title, hint: rule.hint(element, title), left: Math.max(8, Math.min(window.innerWidth - CARD_W - 8, rect.left)), ...(rect.top > window.innerHeight / 2 ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }) });
      }, SHOW_MS);
    };
    const over = (event: Event) => {
      const element = (event.target as HTMLElement | null)?.closest<HTMLElement>(SELECTOR);
      if (!element || !bar.contains(element)) return;
      // a press gives its chip the focus too: only the keyboard's focus asks for the hint
      if (event.type === "focusin" && !(event.target as HTMLElement).matches(":focus-visible")) return;
      enter(element);
    };
    const press = (event: Event) => {
      pressed = (event.target as HTMLElement | null)?.closest<HTMLElement>(SELECTOR) ?? null;
      hide();
    };
    const out = (event: Event) => {
      const next = (event as PointerEvent | FocusEvent).relatedTarget as Node | null;
      if (event.type === "pointerout" && pressed && !(next && pressed.contains(next))) pressed = null;
      if (!current) return;
      if (next && current.contains(next)) return;
      hide();
    };
    bar.addEventListener("pointerover", over);
    bar.addEventListener("pointerout", out);
    bar.addEventListener("focusin", over);
    bar.addEventListener("focusout", out);
    // a press opens the chip's own menu or confirmation: the hint goes out of its way
    bar.addEventListener("pointerdown", press);
    window.addEventListener("resize", hide);
    return () => {
      hide();
      bar.removeEventListener("pointerover", over);
      bar.removeEventListener("pointerout", out);
      bar.removeEventListener("focusin", over);
      bar.removeEventListener("focusout", out);
      bar.removeEventListener("pointerdown", press);
      window.removeEventListener("resize", hide);
    };
  }, [props.bar]);
  // a figure that was asked for when the pointer came is on the chip a moment later: the open hint reads the chip again
  const element = shown?.element;
  useEffect(() => {
    if (!element) return;
    const watch = new MutationObserver(() =>
      setShown((now) => {
        const rule = now && BAR_HINTS.find((entry) => now.element.matches(entry.selector));
        return now && rule ? { ...now, hint: rule.hint(now.element, now.title) } : now;
      }),
    );
    watch.observe(element, { attributes: true });
    return () => watch.disconnect();
  }, [element]);
  if (!shown) return null;
  return createPortal(
    <div
      role="tooltip"
      data-bar-hint
      className="pointer-events-none fixed z-[57] space-y-1.5 rounded-card border border-line-strong bg-elevated px-3 py-2.5 text-read shadow-[0_12px_32px_rgba(var(--k-shadow),0.55)]"
      style={{ width: CARD_W, left: shown.left, top: shown.top, bottom: shown.bottom }}
    >
      <p className="text-fg">
        <span className="font-semibold text-fg-strong">{shown.hint.head}</span> {shown.hint.body}
      </p>
      {shown.hint.lines && shown.hint.lines.length > 0 && (
        <div className="num space-y-0.5" data-bar-hint-lines>
          {shown.hint.lines.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-3">
              <span className="text-fg-dim">{label}</span>
              <span className="text-fg">{value}</span>
            </div>
          ))}
        </div>
      )}
      {shown.hint.click && <p className="text-link-blue">{shown.hint.click}</p>}
    </div>,
    document.body,
  );
}
