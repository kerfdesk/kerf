// A small popover under a button of the chart's toolbar: the thresholds of an overlay, the More menu of the drawing tools,
// the consent of the Ghost line. It stands over the page (a portal), is marked `data-overlay` so the page's keys step aside
// while it is open, and goes on a press outside it, on Esc and when the window changes.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { parseAmount, amountText } from "../chartOverlays";
import { cx } from "../format";
import { MENU_PANEL } from "./workspace/menuKit";

export function ChartPopover(props: { anchor: HTMLElement | null; name: string; onClose: () => void; width?: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const { anchor, onClose } = props;

  // under its button, inside the window
  useLayoutEffect(() => {
    const box = anchor?.getBoundingClientRect();
    const own = ref.current?.getBoundingClientRect();
    if (!box) return;
    const width = own?.width ?? props.width ?? 240;
    const height = own?.height ?? 0;
    setAt({ left: Math.max(4, Math.min(box.left, window.innerWidth - width - 4)), top: Math.max(4, Math.min(box.bottom + 4, window.innerHeight - height - 4)) });
  }, [anchor, props.width, props.children]);

  useEffect(() => {
    // a dialog this popover opened (the consent of the feeds) is another overlay: a press in it, or its own Esc, is its own
    const other = (element: Element | null) => element?.closest("[data-overlay]:not([data-axis-rows])") ?? null;
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      const elsewhere = other(target instanceof Element ? target : (target.parentElement ?? null));
      if (elsewhere && elsewhere !== ref.current) return;
      if (!ref.current?.contains(target) && !anchor?.contains(target)) onClose();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if ([...document.querySelectorAll("[data-overlay]:not([data-axis-rows])")].some((element) => element !== ref.current)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div ref={ref} data-overlay data-chart-popover={props.name} role="dialog" aria-label={props.name} className={cx("fixed z-[60] px-3 py-2 text-read", MENU_PANEL)} style={{ left: at?.left ?? -9999, top: at?.top ?? -9999, width: props.width ?? 252 }}>
      {props.children}
    </div>,
    document.body,
  );
}

/**
 * A figure the user types ("250k", "1.5m", or a plain count): kept as typed until it reads as a number inside its bounds,
 * then handed on. The text of a figure that does not read is marked, and the last good one stays in force.
 */
export function AmountField(props: { label: string; value: number; min: number; max: number; plain?: boolean; suffix?: string; aria: string; onCommit: (value: number) => void }) {
  const show = (value: number) => (props.plain ? String(value) : amountText(value));
  const [text, setText] = useState(show(props.value));
  const last = useRef(props.value);
  useEffect(() => {
    // a change made elsewhere (another chart's popover) shows here; what is being typed is left alone while it reads as the same figure
    if (props.value !== last.current && parseAmount(text, props.plain) !== props.value) setText(show(props.value));
    last.current = props.value;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.value]);
  const parsed = parseAmount(text, props.plain);
  const bad = parsed === null || parsed < props.min || parsed > props.max;
  return (
    <label className="flex items-center gap-1.5" title={`${props.label}: ${props.plain ? "" : "250k, 1.5m or a plain number; "}between ${show(props.min)} and ${show(props.max)}`}>
      <span className="label whitespace-nowrap">{props.label}</span>
      <span className="relative inline-block">
        <input
          className={cx("field field-sm num w-[88px] pl-1.5 text-read", props.suffix ? "pr-5" : "pr-1.5", bad && "field-bad")}
          inputMode="decimal"
          value={text}
          aria-label={props.aria}
          aria-invalid={bad || undefined}
          onChange={(event) => {
            setText(event.target.value);
            const value = parseAmount(event.target.value, props.plain);
            if (value !== null && value >= props.min && value <= props.max) props.onCommit(props.plain ? Math.round(value * 100) / 100 : value);
          }}
          onBlur={() => bad && setText(show(props.value))}
        />
        {props.suffix && <span className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-caption uppercase tracking-wider text-fg-faint">{props.suffix}</span>}
      </span>
    </label>
  );
}
