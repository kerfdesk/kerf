// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// One way to the clipboard for every Copy of the page (look-131, M-8).
//
// A window may keep the clipboard closed to the page: a browser that was not given the permission, a frame whose policy switches it off, a
// webview that gives it to a fresh press only. Each Copy of the page used to meet that by itself: some threw an error nobody caught (the
// page's log had it, the person had nothing), some said "copied" all the same, some said "Not copied" and left the person with a text they
// could not reach. Here it is said once and the same way: the asynchronous clipboard, then the selection copy, and when neither works the
// desk's own dialog with the text selected, to copy by hand (components/CopyByHand.tsx). `copyOut` never rejects.

/** What the dialog "Copy by hand" shows: the text, what it is in a few words ("the address"), and whether it is hidden on the screen. */
export interface ByHand {
  text: string;
  what: string;
  /** a token or a one-time link: drawn as dots until the person asks to see it; a copy takes it as it is */
  secret: boolean;
  /** a new number for each ask: the same text asked twice is a new dialog */
  id: number;
}

let asked: ByHand | null = null;
let asks = 0;
const listeners = new Set<() => void>();

/** The text that waits to be copied by hand, or null. The page shows one at a time: a new ask replaces the one that waits. */
export const byHand = {
  get: (): ByHand | null => asked,
  set(next: ByHand | null): void {
    asked = next;
    listeners.forEach((listener) => listener());
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/**
 * Whether the page's Permissions-Policy lets it use the asynchronous clipboard. The website's /demo switches it off (`clipboard-write=()`), and
 * a call the policy refuses is logged by the browser as an error: there the selection copy goes first and the call is not made.
 */
export function asyncClipboardAllowed(): boolean {
  if (typeof document === "undefined") return false;
  type Policy = { allowsFeature(name: string): boolean };
  const page = document as unknown as { permissionsPolicy?: Policy; featurePolicy?: Policy };
  const policy = page.permissionsPolicy ?? page.featurePolicy;
  try {
    return policy ? policy.allowsFeature("clipboard-write") : true;
  } catch {
    return true;
  }
}

async function asyncCopy(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function" || !asyncClipboardAllowed()) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** The copy of a selection: an older way that a window without the clipboard permission may still allow to a press. */
function selectionCopy(text: string): boolean {
  if (typeof document === "undefined" || typeof document.execCommand !== "function") return false;
  const before = document.activeElement as HTMLElement | null;
  const area = document.createElement("textarea");
  try {
    area.value = text;
    area.setAttribute("readonly", "");
    area.setAttribute("aria-hidden", "true");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
    before?.focus?.({ preventScroll: true });
  }
}

export interface CopyOptions {
  /** the text holds a token or a one-time link: the dialog "Copy by hand" draws it as dots until asked */
  secret?: boolean;
  /** no dialog when the clipboard is closed: for a copy the person did not ask for by a press of Copy (the caller says what to press) */
  quiet?: boolean;
}

/**
 * Puts `text` on the clipboard. True: it is there. False: this window keeps the clipboard closed, and (unless `quiet`) the desk's dialog
 * is open with the text selected and the words to copy it by hand. Never rejects. `what`: the text in a few words, after "Copy":
 * "the address", "the journal".
 */
export async function copyOut(text: string, what: string, options: CopyOptions = {}): Promise<boolean> {
  if (await asyncCopy(text)) return true;
  if (selectionCopy(text)) return true;
  if (!options.quiet) byHand.set({ text, what, secret: options.secret === true, id: (asks += 1) });
  return false;
}

/**
 * Copies a text that is still being made (the address of a bot KERF is asked for), from inside the press itself: some engines give the
 * clipboard to the press alone, not to what comes after an answer. Where the clipboard takes no text that is still to come, the text is
 * copied when it is there. Rejects only with what `text` itself rejects with: a clipboard that is closed is `false`, as in `copyOut`.
 */
export async function copyOutLater(text: Promise<string>, what: string, options: CopyOptions = {}): Promise<boolean> {
  try {
    if (asyncClipboardAllowed() && typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function") {
      const blob = text.then((made) => new Blob([made], { type: "text/plain" }));
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
      return true;
    }
  } catch {
    // the plain way below
  }
  return copyOut(await text, what, options);
}

/** The first line of the dialog: what was not copied and why. */
export function byHandWords(what: string): string {
  const name = what.trim() || "the text";
  return `${name[0].toUpperCase()}${name.slice(1)} was not copied: this window does not let KERF write to the clipboard.`;
}

/** The second line: what to press. `mac`: the key is ⌘C there. */
export function byHandKeys(mac: boolean): string {
  return `The text is selected below. Press ${mac ? "⌘C" : "Ctrl+C"}, or right-click it and choose Copy.`;
}
