// The dialog of the desk's chrome in the v1.2.1 language (DESIGN.md 5): a veil, a `.modal` card with a header (its name and a close
// button), a body that scrolls alone when it is taller than the window, and a foot with Cancel on the left of the one main button.
// It closes on Esc and on a click on the veil, keeps the focus inside, and starts on Cancel. `ConfirmModal` is the confirm / cancel
// pair with a busy state and the error of a refusal, the shape `ConfirmDialog` of ui.tsx has: the FLATTEN ALL dialogs use it.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cx } from "../../format";
import { explainError } from "../../errors";
import { ErrorLine } from "../ui";
import { CloseIcon } from "./icons";

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

export function Modal(props: {
  /** the name of the dialog: its header and its accessible name */
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** the foot: Cancel, then the main button; a dialog that only informs has none */
  footer?: ReactNode;
  /** the dialog cannot be closed now (a request is on its way) */
  locked?: boolean;
  /** what has the focus when it opens (Cancel in a confirmation); the close button when left out */
  focusFirst?: "cancel" | "close";
  width?: number;
  /** the body keeps its own padding when false (a list that runs to the edges) */
  padded?: boolean;
  /** marks the veil for the page's own selectors */
  dataAttr?: string;
}) {
  const bodyId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const latest = useRef({ locked: props.locked === true, onClose: props.onClose });
  latest.current = { locked: props.locked === true, onClose: props.onClose };

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const root = panel.current;
    const cancel = root?.querySelector<HTMLElement>("[data-modal-cancel]");
    const close = root?.querySelector<HTMLElement>("[data-modal-close]");
    (props.focusFirst === "close" ? close : (cancel ?? close))?.focus();
    return () => before?.focus?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // in the capture phase and stopped here: the key belongs to this dialog, not to the window or the menu it was opened from
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopImmediatePropagation();
        if (!latest.current.locked) latest.current.onClose();
      } else if (event.key === "Enter") {
        // Enter on Cancel or on the close button presses it; anywhere else it does nothing: Enter never confirms
        const at = document.activeElement as HTMLElement | null;
        if (!at || !(at.hasAttribute("data-modal-cancel") || at.hasAttribute("data-modal-close"))) event.preventDefault();
      } else if (event.key === "Tab") {
        event.preventDefault();
        const items = Array.from(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
        if (items.length === 0) return;
        const at = items.indexOf(document.activeElement as HTMLElement);
        items[at < 0 ? 0 : (at + (event.shiftKey ? -1 : 1) + items.length) % items.length].focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // a portal: the header is a size container, and a fixed box inside one is laid out against it, not against the window
  return createPortal(
    <div
      data-overlay
      {...(props.dataAttr ? { [props.dataAttr]: "" } : {})}
      className="modal-veil z-[65] pb-6 pt-[12vh]"
      onMouseDown={(event) => {
        event.stopPropagation();
        if (!props.locked) props.onClose();
      }}
    >
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
        aria-describedby={bodyId}
        className="modal pop-in max-h-[calc(88vh-24px)]"
        style={{ width: props.width ?? 480 }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal-hd">
          <span className="modal-title">{props.title}</span>
          <button type="button" data-modal-close aria-label="Close" title="Close (Esc)" className="btn btn-ghost ml-auto h-7 w-7 shrink-0 !px-0" disabled={props.locked} onClick={props.onClose}>
            <CloseIcon size={14} />
          </button>
        </div>
        <div id={bodyId} className={cx("modal-body overflow-y-auto", props.padded === false && "!p-0")}>
          {props.children}
        </div>
        {props.footer && <div className="modal-ft">{props.footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/**
 * Cancel on the left, the main button on the right. `onConfirm` runs the action: the dialog closes when it resolves and shows what
 * went wrong when it rejects (the dialog stays, the main button is there to try again).
 */
export function ConfirmModal(props: { title: string; confirmLabel: string; danger?: boolean; onConfirm: () => Promise<unknown>; onClose: () => void; children: ReactNode; width?: number; dataAttr?: string; confirmData?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async () => {
    setBusy(true);
    setError("");
    try {
      await props.onConfirm();
      props.onClose();
    } catch (e) {
      setError(explainError(e));
      setBusy(false);
    }
  };
  return (
    <Modal
      title={props.title}
      onClose={props.onClose}
      locked={busy}
      width={props.width}
      dataAttr={props.dataAttr}
      footer={
        <>
          <button type="button" data-modal-cancel className="btn" disabled={busy} onClick={props.onClose}>
            Cancel
          </button>
          <button type="button" {...(props.confirmData ? { [props.confirmData]: "" } : {})} className={cx("btn", props.danger ? "btn-sell" : "btn-lime")} disabled={busy} onClick={() => void run()}>
            {props.confirmLabel}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        {props.children}
        <ErrorLine message={error} />
      </div>
    </Modal>
  );
}
