// The one modal of the browser sandbox's lockdown (../demoLock.ts): wherever the simulation is asked to connect a wallet or go LIVE,
// this opens instead and says why, with a direct way to the download. A calm dialog of the design system (veil, header with its close button, body, foot with Close and
// the one main action), no red: the visitor did nothing wrong. Esc, the close button, Close and a click on the veil shut it; it has no
// confirm that does anything else.

import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { DEMO_LOCK_TEXT, demoLock, downloadUrl } from "../demoLock";
import { useStore } from "../store";
import { ExternalButton } from "./ExternalButton";
import { CloseIcon } from "./header/icons";

export function DemoLockModal() {
  const why = demoLock.use();
  const hello = useStore((s) => s.hello);
  if (!why || hello?.sandbox !== true) return null;
  return <Card why={why} url={downloadUrl(hello)} onClose={() => demoLock.set(null)} />;
}

function Card(props: { why: string; url: string; onClose: () => void }) {
  const bodyId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const latest = useRef(props.onClose);
  latest.current = props.onClose;

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    close.current?.focus();
    return () => before?.focus?.();
  }, []);

  useEffect(() => {
    // caught before Setup behind it sees them: the keys belong to this modal
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopImmediatePropagation();
        latest.current();
      } else if (event.key === "Tab") {
        event.preventDefault();
        const items = Array.from(panel.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []);
        if (items.length === 0) return;
        const at = items.indexOf(document.activeElement as HTMLElement);
        items[at < 0 ? 0 : (at + (event.shiftKey ? -1 : 1) + items.length) % items.length].focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // a portal: the header is a size container, and a fixed box inside one is laid out against it
  return createPortal(
    <div
      data-overlay
      className="modal-veil z-[68] pt-28"
      onMouseDown={(event) => {
        event.stopPropagation();
        // a click on the veil itself, not the end of a drag that began inside the dialog
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <div ref={panel} className="modal pop-in w-[460px]" role="dialog" aria-modal="true" aria-label="Simulation only" aria-describedby={bodyId} data-demo-lock={props.why} onMouseDown={(event) => event.stopPropagation()}>
        <div className="modal-hd">
          <span className="modal-title flex-1">Simulation only</span>
          <button type="button" className="btn btn-ghost -mr-1 h-7 w-7 shrink-0 !px-0" aria-label="Close" title="Close (Esc)" data-demo-lock-x onClick={props.onClose}>
            <CloseIcon size={14} />
          </button>
        </div>
        <p id={bodyId} className="modal-body !text-sm !text-fg" data-demo-lock-text>
          {DEMO_LOCK_TEXT}
        </p>
        <div className="modal-ft">
          <button ref={close} type="button" className="btn px-4" onClick={props.onClose}>
            Close
          </button>
          <ExternalButton url={props.url} title="The latest KERF release: the native binary, with your own wallet" className="btn-lime px-5">
            Download KERF
          </ExternalButton>
        </div>
      </div>
    </div>,
    document.body,
  );
}
