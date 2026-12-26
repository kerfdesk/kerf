// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The "Pop out" button of a panel: opens the panel alone in a window of its own. Disabled in the
// website's sandbox, where a second window would start a second, unrelated simulation.

import { popOut } from "../deskActions";
import { cx } from "../format";
import { SANDBOX_POP_TITLE, type PopRequest } from "../popout";
import { useStore } from "../store";

export function PopButton(props: {
  /** what to open; null when there is nothing to open now (`why` says what is missing) */
  request: PopRequest | null;
  why?: string;
  title?: string;
  label?: string;
  /** a small icon in place of the words, for a row with no room for them */
  icon?: boolean;
  className?: string;
}) {
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const reason = sandbox ? SANDBOX_POP_TITLE : props.request ? null : (props.why ?? "nothing to pop out");
  return (
    <button
      type="button"
      data-pop-button={props.request?.panel ?? ""}
      className={cx("btn btn-sm text-read", props.icon ? "btn-icon" : "px-1.5", props.className)}
      disabled={reason !== null}
      aria-label={props.icon ? "Pop out" : undefined}
      title={reason ?? props.title ?? "Pop out into a window of its own"}
      onClick={() => props.request && popOut(props.request)}
    >
      {props.icon ? (
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M12 10v3.5H2.5V4H6" />
        </svg>
      ) : (
        (props.label ?? "Pop out")
      )}
    </button>
  );
}
