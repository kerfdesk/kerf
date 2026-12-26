// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What every number field of the desk does with a comma and with the mouse wheel (the screen audit of 1.3.0, U-14 and U-17). One pair of listeners on
// the page, so a field that is a plain `<input type="number">` is covered as `NumberInput` is.
//
// A comma typed is a decimal point: the browser drops it from a number field without a word, and 1,5 became 15. A pasted number is read as the desk
// itself writes numbers (86,500.5: a comma between thousands); one that can be read both ways (1,000 is one or a thousand) is not put in at all,
// and the page says why. The wheel over a field that has the keyboard changes no figure: the field lets the keyboard go and the page scrolls.
import { toast } from "./toast.ts";

/** What a pasted text puts into a number field: the number, "both" when a comma in it can be a point or a separator, null when it has no comma. */
export function pastedNumber(text: string): string | "both" | null {
  const said = text.trim().replace(/^\$\s*/, "").replace(/[\s\u00a0\u202f](?=\d{3}\b)/g, "");
  if (!said.includes(",")) return null;
  // 1,234,567 or 86,500.5: commas between thousands
  if (/^-?\d{1,3}(,\d{3})+\.\d+$/.test(said) || /^-?\d{1,3}(,\d{3}){2,}$/.test(said)) return said.replace(/,/g, "");
  // 1.234,5: points between thousands, the comma is the decimal mark
  if (/^-?\d{1,3}(\.\d{3})+,\d+$/.test(said)) return said.replace(/\./g, "").replace(",", ".");
  // 0,125 is no thousands; 1,000 and 86,500 can be either
  if (/^-?[1-9]\d{0,2},\d{3}$/.test(said)) return "both";
  return /^-?\d*,\d+$/.test(said) ? said.replace(",", ".") : null;
}

const numberField = (target: EventTarget | null): HTMLInputElement | null =>
  target instanceof HTMLInputElement && target.type === "number" && !target.disabled && !target.readOnly ? target : null;

/** Puts a text where the caret is, as typing does: the field's own `input` event follows, so the form reads it. */
const insert = (text: string) => document.execCommand("insertText", false, text);

/** A text that comes into a field whole and not from the clipboard: dictation and an on-screen keyboard (`insertText` with more than a character), a text replacement, a drop. */
const WHOLE_TEXT = new Set(["insertText", "insertReplacementText", "insertFromDrop", "insertFromYank"]);

/** What a whole text with a comma becomes in a number field (see `pastedNumber`); "both" says why nothing was put in. Says whether it took the text. */
function putNumber(text: string, how: "pasted" | "entered"): boolean {
  const made = pastedNumber(text);
  if (made === null) return false;
  if (made === "both") toast(`"${text.trim()}" can be read two ways: ${text.trim().replace(",", ".")} or ${text.trim().replace(",", "")}. Nothing was ${how}: type the number.`, "warn");
  else insert(made);
  return true;
}

export function installNumberFields(page: Document = document): void {
  page.addEventListener(
    "beforeinput",
    (event) => {
      if (!WHOLE_TEXT.has(event.inputType) || !numberField(event.target)) return;
      const text = event.data ?? event.dataTransfer?.getData("text") ?? "";
      if (text === ",") {
        if (event.inputType !== "insertText") return;
        event.preventDefault();
        insert(".");
        return;
      }
      // "1,5" that arrives in one piece without the clipboard (dictation, an on-screen keyboard, a text replacement, a drop): the browser would drop
      // the comma and leave 15, as it did with a typed one. Read like a pasted number.
      if (!text.includes(",") || !event.cancelable) return;
      const made = pastedNumber(text);
      if (made === null) return;
      event.preventDefault();
      putNumber(text, "entered");
    },
    true,
  );
  page.addEventListener(
    "paste",
    (event) => {
      const text = event.clipboardData?.getData("text") ?? "";
      if (!numberField(event.target) || pastedNumber(text) === null) return;
      event.preventDefault();
      putNumber(text, "pasted");
    },
    true,
  );
  page.addEventListener(
    "wheel",
    (event) => {
      const field = numberField(event.target);
      if (field && field === page.activeElement) field.blur();
    },
    { capture: true, passive: true },
  );
}
