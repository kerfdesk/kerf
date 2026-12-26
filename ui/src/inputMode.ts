// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Whether a person moves over the page with the pointer or with the keyboard. The white ring of the focus (src/index.css) is for the keyboard: a window that opens
// from a click and puts the focus on its first control, its field or its cross draws no white ring there; the first key that moves the focus brings it back.

/** the keys that move the focus or press what has it; letters typed into a field and shortcuts are not walking */
const WALKS = new Set(["Tab", "Enter", " ", "Escape", "Home", "End", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
/** in a field of text only these leave it */
const LEAVES = new Set(["Tab", "Escape"]);

const typesInto = (target: EventTarget | null): boolean => target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea"));

/** Keeps `data-by="pointer"` on the root of the page from the start, and from a press of the pointer, to the next key that walks. */
export function watchInputMode(win: Window = window): void {
  const root = win.document.documentElement;
  root.setAttribute("data-by", "pointer");
  win.addEventListener("pointerdown", () => root.setAttribute("data-by", "pointer"), true);
  win.addEventListener(
    "keydown",
    (event) => {
      if ((typesInto(event.target) ? LEAVES : WALKS).has(event.key)) root.removeAttribute("data-by");
    },
    true,
  );
}
