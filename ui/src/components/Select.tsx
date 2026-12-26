// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one choice-from-a-list control of the desk (v1.2.3, DR-18): a button that shows the choice and opens a themed listbox, instead of the browser's own
// <select> (a chevron the theme cannot change, a popup that is not drawn by the page and is drawn by no test, a height of its own beside the buttons next to it).
// A test (tests/v123-no-native-select.test.mjs) fails on a new <select>.
//
// The button is a `.field` (the control scale of src/index.css: `size="md"` is --ctl-h, `size="sm"` is --ctl-h-sm). The list is a portal over the page, like the menus of
// the chart (src/components/workspace/menuKit.ts holds its surface and its place is worked out the way ChartStrip's menus do it: under the button, inside the window,
// above it when there is no room below), marked `data-overlay` so the page's own keys step aside while it is open. It stands above a dialog (z 70, a dialog is 65).
// Keys (while the list is open the keyboard is the list's, taken before any dialog's or menu's own: see `routeKey`): Up and Down move, Home and End jump, PageUp and
// PageDown move by eight, a letter jumps to the next option that starts with what was typed, Enter or Space picks, Esc closes (and only the list), Tab closes and goes on.
// Closed, the button opens on Up, Down, Enter, Space or a letter. Focus goes to the list when it opens and comes back to the button when it closes (src/components/popFocus.ts).

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cx } from "../format";
import { useOpenFocus } from "./popFocus";
import { EDGE, MAX_LIST_PX, edgeOption, moveOption, placeList, typeAheadOption } from "./selectLogic";
import { Caret, MENU_PANEL } from "./workspace/menuKit";

export interface SelectOption<T extends string = string> {
  value: T;
  /** what the option says: the button shows it too, and a typed letter jumps by it */
  label: string;
  /** a tooltip of the option (why it is disabled) */
  title?: string;
  /** stays in its place, dimmed, and cannot be picked */
  disabled?: boolean;
}

export interface SelectProps<T extends string = string> {
  value: T;
  options: readonly SelectOption<T>[];
  /** called with the value of the option that was picked, only when it is another one than `value` */
  onChange: (value: T) => void;
  /** the control's name, for a reader that cannot see the box next to it (the button's aria-label and the list's) */
  label: string;
  title?: string;
  /** `md`: --ctl-h (a row of a form or a bar), `sm`: --ctl-h-sm (a dense bar or a panel). Default `md`. */
  size?: "md" | "sm";
  disabled?: boolean;
  /** the choice would be refused: the red border and aria-invalid, as a .field-bad field has */
  invalid?: boolean;
  /** shown when `value` is not one of the options (an empty choice) */
  placeholder?: string;
  /** the width and the like of the button, as classes (the list is as wide as the button or wider) */
  className?: string;
  id?: string;
  /** more data-* attributes of the button, by the part after "data-" */
  data?: Record<string, string>;
}

/** The list that is open now (at most one: the keyboard routes to it), and what it does with a key. */
let openList: { key: (event: KeyboardEvent) => boolean; close: () => void } | null = null;

/**
 * Taken at the page's first listener of the capture phase, before any dialog's or menu's own (a dialog closes on Esc in the same phase and stops the key: a list
 * inside it would never see it). A key the list handles is stopped here; a key it does not know goes on.
 */
function routeKey(event: KeyboardEvent): void {
  if (!openList) return;
  if (openList.key(event)) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}
if (typeof window !== "undefined") window.addEventListener("keydown", routeKey, true);

/** Whether this element is inside an open list: a press on it is not "outside" the menu or the popover that holds the button. */
export function inSelectList(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-select-list]") !== null;
}

/** Whether a list is open now: the Esc of a popover that holds a Select waits for the list. */
export const selectListOpen = (): boolean => openList !== null;

export function Select<T extends string = string>(props: SelectProps<T>) {
  const { options, value } = props;
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [at, setAt] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: "", at: 0 });
  const selected = options.findIndex((option) => option.value === value);
  const shown = selected >= 0 ? options[selected].label : (props.placeholder ?? "choose…");
  const small = props.size === "sm";

  const close = useCallback(() => setOpen(false), []);
  const openAt = useCallback(
    (start: number | "selected") => {
      if (props.disabled || options.length === 0) return;
      const from = start === "selected" ? (selected >= 0 && !options[selected].disabled ? selected : edgeOption(options, 0, 1)) : start;
      setActive(from);
      setAt(null);
      setOpen(true);
    },
    [options, props.disabled, selected],
  );
  const pick = useCallback(
    (index: number) => {
      const option = options[index];
      if (!option || option.disabled) return;
      setOpen(false);
      if (option.value !== value) props.onChange(option.value);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [options, value, props.onChange],
  );

  // under the button, inside the window (measured once the list is drawn: its own width and height decide where it can go)
  useLayoutEffect(() => {
    if (!open) return;
    const box = trigger.current?.getBoundingClientRect();
    const own = list.current;
    if (!box || !own) return;
    const next = placeList(box, { width: own.scrollWidth + 2, height: own.scrollHeight + 2 }, { width: window.innerWidth, height: window.innerHeight });
    setAt((was) => (was && was.left === next.left && was.top === next.top && was.width === next.width && was.maxHeight === next.maxHeight ? was : next));
  }, [open, options]);
  useOpenFocus(open, list, trigger);

  // the active row stays in view
  useEffect(() => {
    if (!open || active < 0) return;
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [open, active, at]);

  // the keys, routed here before any dialog's (routeKey above); the latest state is read through a ref
  const latest = useRef({ options, active, pick, close });
  latest.current = { options, active, pick, close };
  useEffect(() => {
    if (!open) return;
    const handler = {
      close: () => latest.current.close(),
      key: (event: KeyboardEvent) => {
        const { options: rows, active: now, pick: choose, close: shut } = latest.current;
        if (event.altKey || event.ctrlKey || event.metaKey) return false;
        switch (event.key) {
          case "Escape":
            shut();
            trigger.current?.focus({ preventScroll: true });
            return true;
          case "Tab":
            // goes on to the next control from the button: the list closes and the key is not taken
            shut();
            trigger.current?.focus({ preventScroll: true });
            return false;
          case "ArrowDown":
            setActive(moveOption(rows, now, 1));
            return true;
          case "ArrowUp":
            setActive(moveOption(rows, now < 0 ? rows.length : now, -1));
            return true;
          case "Home":
            setActive(edgeOption(rows, 0, 1));
            return true;
          case "End":
            setActive(edgeOption(rows, rows.length - 1, -1));
            return true;
          case "PageDown":
            setActive(moveOption(rows, now, 1, 8));
            return true;
          case "PageUp":
            setActive(moveOption(rows, now < 0 ? rows.length : now, -1, 8));
            return true;
          case "Enter":
          case " ":
            if (now >= 0) choose(now);
            else shut();
            return true;
          default: {
            if (event.key.length !== 1 || event.key === " ") return false;
            const t = typed.current;
            const time = performance.now();
            t.text = time - t.at > 700 ? event.key : t.text + event.key;
            t.at = time;
            const found = typeAheadOption(rows, now, t.text);
            if (found >= 0) setActive(found);
            return true;
          }
        }
      },
    };
    openList = handler;
    return () => {
      if (openList === handler) openList = null;
    };
  }, [open]);

  // a press outside the list and the button, a window that changes, a page that scrolls under the list: the list goes
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (list.current?.contains(target) || trigger.current?.contains(target)) return;
      setOpen(false);
    };
    // only a scroll that moves the button goes with it: the page, or a box that holds the button (a table that scrolls by itself elsewhere does not close it)
    const scrolled = (event: Event) => {
      const box = event.target;
      if (box instanceof Node && list.current?.contains(box)) return;
      if (box === document || (box instanceof Node && box.contains(trigger.current))) setOpen(false);
    };
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [open, close]);

  const data = Object.fromEntries(Object.entries(props.data ?? {}).map(([name, text]) => [`data-${name}`, text]));
  return (
    <>
      <button
        ref={trigger}
        type="button"
        id={props.id}
        data-select=""
        data-value={value}
        {...data}
        disabled={props.disabled}
        title={props.title}
        aria-label={props.label}
        aria-invalid={props.invalid || undefined}
        aria-describedby={`${listId}-v`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        className={cx("field flex items-center justify-between gap-2 text-left disabled:cursor-not-allowed disabled:opacity-40", small && "field-sm", props.invalid && "field-bad", selected < 0 && "text-fg-faint", props.className)}
        onClick={() => (open ? setOpen(false) : openAt("selected"))}
        onKeyDown={(event) => {
          if (open || event.altKey || event.ctrlKey || event.metaKey) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            openAt("selected");
          } else if (event.key.length === 1 && event.key !== " ") {
            // a letter on the closed button opens the list on the first option that starts with it
            event.preventDefault();
            const found = typeAheadOption(options, selected, event.key);
            typed.current = { text: event.key, at: performance.now() };
            openAt(found >= 0 ? found : "selected");
          }
        }}
      >
        <span id={`${listId}-v`} className="min-w-0 flex-1 truncate">
          {shown}
        </span>
        <Caret />
      </button>
      {open &&
        createPortal(
          <div
            ref={list}
            id={listId}
            data-overlay
            data-select-list=""
            role="listbox"
            aria-label={props.label}
            aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
            tabIndex={-1}
            className={cx("pop-in fixed z-[70] overflow-y-auto overscroll-contain py-1 outline-none", MENU_PANEL)}
            style={{ left: at?.left ?? 0, top: at?.top ?? 0, minWidth: trigger.current?.getBoundingClientRect().width, width: at?.width, maxWidth: `calc(100vw - ${2 * EDGE}px)`, maxHeight: at?.maxHeight ?? MAX_LIST_PX, visibility: at ? "visible" : "hidden" }}
            // a press on the list is not a press on the page behind: the button keeps the focus the list gives back
            onMouseDown={(event) => event.preventDefault()}
          >
            {options.map((option, index) => (
              <div
                key={option.value}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === selected}
                aria-disabled={option.disabled || undefined}
                data-index={index}
                data-value={option.value}
                title={option.title}
                className={cx(
                  "flex min-h-[var(--ctl-h-sm)] cursor-pointer items-center gap-2 whitespace-nowrap px-2.5 text-left font-mono text-read",
                  index === active ? "bg-ink-700 text-fg-strong" : "text-fg",
                  option.disabled && "cursor-not-allowed text-fg-faint",
                )}
                onMouseMove={() => !option.disabled && active !== index && setActive(index)}
                onClick={() => pick(index)}
              >
                <span className={cx("num inline-block w-3 shrink-0 text-center", index === selected ? "text-accent" : "text-transparent")} aria-hidden="true">
                  ✓
                </span>
                <span className="min-w-0 flex-1">{option.label}</span>
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
