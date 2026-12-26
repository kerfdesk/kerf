// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The "?" at the right end of a panel's top row (owner 21.12, v130/design/live-help.png): a press opens a card that says what the panel shows,
// how to read it and one thing to try, with the section of the docs and Got it. One card at a time; Esc, a press outside or Got it closes it.
// The words are src/helpCards.ts.

import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { helpOpenCell } from "../deskGuide";
import { openExternal } from "../external";
import { cx } from "../format";
import { CloseIcon } from "./header/icons";
import { Icon } from "./Rows";
import { HELP_CARDS, helpDocsUrl, type HelpId } from "../helpCards";

const CARD_W = 400;

function Card(props: { id: HelpId; anchor: HTMLElement; onClose: () => void }) {
  const card = HELP_CARDS[props.id];
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const { anchor, onClose } = props;
  useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const height = box.current?.offsetHeight ?? 300;
      const left = Math.max(8, Math.min(window.innerWidth - CARD_W - 8, rect.right - CARD_W + 10));
      const below = rect.bottom + 6;
      const top = below + height > window.innerHeight - 8 ? Math.max(8, rect.top - 6 - height) : below;
      setAt({ left, top });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor]);
  useLayoutEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
    };
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!box.current?.contains(target) && !anchor.contains(target)) onClose();
    };
    window.addEventListener("keydown", key, true);
    window.addEventListener("mousedown", outside, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("mousedown", outside, true);
    };
  }, [anchor, onClose]);
  const part = (label: string, name: "shows" | "read" | "try", text: string) => (
    <div className="space-y-0.5">
      <div className="label">{label}</div>
      <p className="text-read text-fg" data-help-part={name}>
        {text}
      </p>
    </div>
  );
  return createPortal(
    <div
      ref={box}
      role="dialog"
      aria-label={`${card.title}: help`}
      data-overlay
      data-help-card={props.id}
      className="fixed z-[58] space-y-3 rounded-card border border-ink-550 bg-panel px-4 py-3.5 shadow-[0_16px_40px_rgba(var(--k-shadow),0.55)]"
      style={{ width: CARD_W, maxWidth: "calc(100vw - 16px)", left: at?.left ?? -9999, top: at?.top ?? 0 }}
    >
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 text-value font-semibold text-fg-strong">{card.title}</h3>
        <button type="button" aria-label="Close" className="btn btn-sm btn-icon btn-ghost shrink-0" title="Close (Esc)" onClick={onClose}>
          <CloseIcon size={12} />
        </button>
      </div>
      {part("What it shows", "shows", card.shows)}
      {part("How to read it", "read", card.read)}
      {part("Try", "try", card.try)}
      <div className="flex items-center justify-between gap-2 pt-1">
        <button type="button" className="btn" data-help-docs={helpDocsUrl(card)} onClick={() => openExternal(helpDocsUrl(card))}>
          Read more in the docs
          <Icon name="out" size={12} />
        </button>
        <button type="button" className="btn" data-help-got-it onClick={onClose}>
          Got it
        </button>
      </div>
    </div>,
    document.body,
  );
}

/** The "?" of a panel or a page. */
export function HelpDot(props: { id: HelpId; className?: string }) {
  const key = `${props.id}:${useId()}`;
  const open = helpOpenCell.use() === key;
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const title = HELP_CARDS[props.id].title;
  return (
    <>
      <button
        ref={setAnchor}
        type="button"
        aria-label={`What is ${title}?`}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-help-dot={props.id}
        className={cx(
          "inline-flex h-[calc(18px_+_var(--k-fs-step))] w-[calc(18px_+_var(--k-fs-step))] shrink-0 cursor-pointer items-center justify-center self-center rounded-full border text-caption font-semibold leading-none",
          open ? "border-lime/80 text-lime" : "border-line-strong text-fg-dim hover:border-fg-faint hover:text-fg",
          props.className,
        )}
        onClick={() => helpOpenCell.set(open ? null : key)}
      >
        ?
      </button>
      {open && anchor && <Card id={props.id} anchor={anchor} onClose={() => helpOpenCell.get() === key && helpOpenCell.set(null)} />}
    </>
  );
}
