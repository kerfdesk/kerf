// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The first click into a field of a number takes the whole number, so what is typed next replaces it. A click used to put the caret between the digits: 12
// typed into a size of 1000 was an order of 100,120. The second click puts the caret, as anywhere. The classic desk keeps the browser's own way.
import { useEffect, useLayoutEffect, useRef, type InputHTMLAttributes, type MouseEvent } from "react";
import { MASK } from "./shareMode";

/** The mark of the fields this is for. */
export const WHOLE = "data-whole-number";
/** On the root of the page while the classic desk is shown. */
export const CLASSIC_MARK = "data-classic-desk";

/** fields a person has clicked or typed in since they got the focus: the next click is theirs */
const entered = new WeakSet<Element>();
/** fields whose number stands selected as a whole: it stays so when the page writes the field again (a price that moves, the dots of Share mode) */
const whole = new WeakSet<Element>();
/** fields whose window lost the focus, not they: coming back to one goes on with what was typed */
const away = new WeakSet<Element>();
/** a pointer that moved this far along the number while it was down has marked a part of it, px */
const DRAGGED = 3;
const MOVES_CARET = new Set(["ArrowLeft", "ArrowRight", "Home", "End"]);

const classic = (el: Element): boolean => el.ownerDocument.documentElement.hasAttribute(CLASSIC_MARK);
const focused = (el: Element): boolean => el.ownerDocument.activeElement === el;

/** Selects the whole number of a field that has the focus, and keeps it selected until a key, a click or the way out. */
export function takeWhole(input: HTMLInputElement | null | undefined): void {
  if (!input || classic(input) || !focused(input)) return;
  entered.add(input);
  whole.add(input);
  input.select();
}

/** An `<input>` of a number that takes the first click so. Everything else about it is the caller's. */
export function WholeInput(props: InputHTMLAttributes<HTMLInputElement>) {
  const ref = useRef<HTMLInputElement>(null);
  // a press that is still down: takes its listener off the window
  const press = useRef<(() => void) | null>(null);
  useEffect(() => () => press.current?.(), []);
  // no list of what it depends on: whatever drew the field again may have dropped the selection
  useLayoutEffect(() => {
    const input = ref.current;
    if (input && whole.has(input) && focused(input)) input.select();
  });
  return (
    <input
      {...props}
      {...{ [WHOLE]: "" }}
      ref={ref}
      onMouseDown={(event) => {
        const input = event.currentTarget;
        whole.delete(input);
        press.current?.();
        if (event.button === 0 && !(focused(input) && entered.has(input))) {
          const from = event.clientX;
          const view = input.ownerDocument.defaultView ?? window;
          // when the button is up, not on the focus: a person may be marking a part of the number. On the window: the field is a line of digits high, and
          // the hand lets go beside it
          const up = (release: globalThis.MouseEvent) => {
            press.current?.();
            const marked = Math.abs(release.clientX - from) > DRAGGED && String(input.ownerDocument.getSelection() ?? "") !== "";
            if (marked) entered.add(input);
            else takeWhole(input);
          };
          view.addEventListener("mouseup", up);
          press.current = () => {
            view.removeEventListener("mouseup", up);
            press.current = null;
          };
        }
        props.onMouseDown?.(event);
      }}
      // and once more after it: the release of the button may drop a selection. It cannot be here alone: a field that became a number field under the
      // press (the dots of Share mode) gets no click
      onClick={(event) => {
        if (whole.has(event.currentTarget)) event.currentTarget.select();
        props.onClick?.(event);
      }}
      onKeyDown={(event) => {
        entered.add(event.currentTarget);
        if (MOVES_CARET.has(event.key)) whole.delete(event.currentTarget);
        props.onKeyDown?.(event);
      }}
      onInput={(event) => {
        entered.add(event.currentTarget);
        whole.delete(event.currentTarget);
        props.onInput?.(event);
      }}
      onFocus={(event) => {
        const input = event.currentTarget;
        const back = away.delete(input);
        entered.delete(input);
        // Tab selects what it comes to, and the dots of Share mode take that selection with them when they give way to the number
        if (!back && press.current === null && input.value === MASK) takeWhole(input);
        props.onFocus?.(event);
      }}
      onBlur={(event) => {
        whole.delete(event.currentTarget);
        if (focused(event.currentTarget)) away.add(event.currentTarget);
        props.onBlur?.(event);
      }}
    />
  );
}

const CONTROLS = "input, button, a, select, textarea, [role=switch]";

/** A press on the row of such a field beside the field (its name, the empty place): the field gets the focus and its number is taken whole. For `onMouseDown` of the row. */
export function pressRow(event: MouseEvent<HTMLElement>): void {
  const row = event.currentTarget;
  const target = event.target as Element;
  // a menu drawn elsewhere on the page passes its presses here too: they are not of the row
  if (event.button !== 0 || classic(row) || !row.contains(target)) return;
  const control = target.closest(CONTROLS);
  if (control && row.contains(control)) return;
  const fields = row.querySelectorAll<HTMLInputElement>(`input[${WHOLE}]:not(:disabled)`);
  if (fields.length !== 1) return;
  // the browser would take the focus off the field again
  event.preventDefault();
  fields[0].focus();
  takeWhole(fields[0]);
}
