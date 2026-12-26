// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The dialog "Copy by hand" (look-131, M-8): what the page shows when a window keeps the clipboard closed to it (src/copyOut.ts). The
// text is in a field, selected, with the keys that copy it; a token is drawn as dots until the person asks to see it, and a copy takes it
// as it is. One host stands in each window of the page (App.tsx, Popout.tsx), beside the toasts.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { byHand, byHandKeys, byHandWords, type ByHand } from "../copyOut";
import { trapTab } from "./header/killPass";
import { Modal } from "./ui";

const PANEL = "[data-copy-by-hand]";

function Dialog(props: { ask: ByHand }) {
  const { ask } = props;
  const field = useRef<HTMLTextAreaElement>(null);
  const [shown, setShown] = useState(!ask.secret);
  const [copied, setCopied] = useState(false);
  const mac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform);
  const select = () => {
    field.current?.focus({ preventScroll: true });
    field.current?.select();
  };
  // selected when it opens and again when the dots give way to the text: Ctrl+C works at once
  useLayoutEffect(select, [shown]);
  const lines = Math.min(10, Math.max(2, ask.text.split("\n").length));
  return (
    <Modal
      title="Copy by hand"
      width={520}
      layer="z-[90]"
      initialFocus={field}
      onClose={() => byHand.set(null)}
      data={{ "copy-by-hand": "" }}
      footer={
        <>
          {ask.secret && (
            <button type="button" className="btn mr-auto" aria-pressed={shown} onClick={() => setShown(!shown)} data-copy-by-hand-show>
              {shown ? "Hide the text" : "Show the text"}
            </button>
          )}
          <button type="button" className="btn" onClick={() => byHand.set(null)} data-copy-by-hand-done>
            Done
          </button>
        </>
      }
    >
      <div className="space-y-2">
        <p className="text-read leading-relaxed text-fg" data-copy-by-hand-why>
          {byHandWords(ask.what)}
        </p>
        <p className="text-read leading-relaxed text-fg-dim" data-copy-by-hand-keys>
          {byHandKeys(mac)}
        </p>
        <textarea
          ref={field}
          readOnly
          rows={lines}
          value={ask.text}
          spellCheck={false}
          aria-label={`${ask.what}, to copy by hand`}
          className="field num w-full resize-none whitespace-pre break-all text-read leading-snug"
          // a token stays off the screen (a stream, a screenshot): the dots are drawn, the text itself is what a copy takes
          style={shown ? undefined : ({ WebkitTextSecurity: "disc" } as CSSProperties)}
          onFocus={(event) => event.currentTarget.select()}
          onClick={(event) => event.currentTarget.select()}
          onCopy={() => setCopied(true)}
          data-copy-by-hand-text
          data-copy-by-hand-hidden={shown ? undefined : ""}
        />
        {ask.secret && !shown && (
          <p className="text-read leading-relaxed text-fg-faint" data-copy-by-hand-secret>
            It holds a token, so it is drawn as dots here. A copy takes the text as it is.
          </p>
        )}
        <p className="min-h-[1lh] text-read text-fg-dim" role="status" data-copy-by-hand-said>
          {copied ? "Copied." : ""}
        </p>
      </div>
    </Modal>
  );
}

/**
 * The host: stands in the window from its start, so its keys come first. A dialog under this one (the new token of a bot, a question)
 * listens to the same keys of the window: Esc here closes this dialog alone, Tab stays inside it, and Enter presses its own button.
 */
export function CopyByHandHost() {
  const ask = useSyncExternalStore(byHand.subscribe, byHand.get, byHand.get);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!byHand.get()) return;
      const panel = document.querySelector<HTMLElement>(PANEL);
      if (!panel) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        byHand.set(null);
      } else if (event.key === "Tab") {
        if (trapTab(event, panel, false)) event.stopImmediatePropagation();
      } else if (event.key === "Enter" && panel.contains(event.target as Node | null)) {
        // the dialog under this one takes Enter away from every button but its own: it does not hear this one
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return ask ? <Dialog key={ask.id} ask={ask} /> : null;
}
