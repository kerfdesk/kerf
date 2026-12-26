// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Desktop notifications, the one control for it: Off, Critical only, All. In Setup (with what the choice sends, why nothing is sent on a desk
// in a browser tab, and a test notification) and, compact, in the header's Desk Health next to the execution sounds. The choice goes to the
// desk (`POST /api/window/notifications`), which keeps it in kerf.toml and says it back in `hello.window` to every window.
import { useEffect, useState } from "react";
import { canTestNotification, NOTIFY_MODES, notifyBlocker, notifyModeOf, notifySummary } from "../deskNotify";
import { explainError } from "../errors";
import { post, useStore } from "../store";
import type { NotifyMode, NotifyModeAnswer } from "../types";
import { cx } from "../format";

/** The choice as this window shows it: what the desk said, or what was just pressed until the desk says it. */
function useNotifyMode(): { mode: NotifyMode; choose: (mode: NotifyMode) => void; error: string } {
  const window = useStore((s) => s.hello?.window);
  const said = notifyModeOf(window);
  const [pressed, setPressed] = useState<NotifyMode | null>(null);
  const [error, setError] = useState("");
  // the desk has said the choice: what was pressed is settled
  useEffect(() => {
    if (pressed !== null && pressed === said) setPressed(null);
  }, [pressed, said]);
  const choose = (mode: NotifyMode) => {
    if (mode === (pressed ?? said)) return;
    setPressed(mode);
    setError("");
    post<NotifyModeAnswer>("/api/window/notifications", { mode }).catch((e) => {
      setPressed(null);
      setError(explainError(e));
    });
  };
  return { mode: pressed ?? said, choose, error };
}

/** The three-way switch alone. `compact`: the small one of the Desk Health panel, as wide as its row. */
export function NotifySwitch(props: { compact?: boolean; className?: string }) {
  const { mode, choose, error } = useNotifyMode();
  return (
    <div className={props.className}>
      <div className={cx("seg-group seg-even", props.compact ? "w-full" : "w-full max-w-sm")} role="group" aria-label="Desktop notifications" data-notify-switch data-notify-mode={mode}>
        {NOTIFY_MODES.map((option) => (
          <button
            key={option.value}
            type="button"
            title={option.title}
            aria-pressed={mode === option.value}
            data-notify-option={option.value}
            className={cx("seg whitespace-nowrap", props.compact ? "px-1.5 text-read" : "text-read", mode === option.value && "seg-on")}
            onClick={() => choose(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
      {error && (
        <div className="mt-1 text-read text-ask" role="alert" data-notify-error>
          {error}
        </div>
      )}
    </div>
  );
}

/** Setup's block: the switch, what the choice sends, why nothing is sent on this desk (if so), and a test notification. */
export function NotifySettings() {
  const window = useStore((s) => s.hello?.window);
  const mode = notifyModeOf(window);
  const blocker = notifyBlocker(window);
  const [test, setTest] = useState<{ busy: boolean; note: string; failed: boolean }>({ busy: false, note: "", failed: false });
  const sendTest = () => {
    if (test.busy) return;
    setTest({ busy: true, note: "", failed: false });
    post("/api/window/notifications/test")
      .then(() => setTest({ busy: false, note: "Sent. It is titled KERF and carries the KERF logo.", failed: false }))
      .catch((e) => setTest({ busy: false, note: explainError(e), failed: true }));
  };
  return (
    <div className="space-y-2" data-notify-settings>
      <NotifySwitch />
      <div className="text-read text-fg-dim" data-notify-summary>
        {notifySummary(mode)}
      </div>
      {/* a plain fact about where the desk runs is not a warning: only a window that Windows refused is amber */}
      {blocker && (
        <div className={cx("text-read", window?.shown === "native" ? "text-amber" : "text-fg-dim")} data-notify-blocker>
          {blocker}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn px-3 text-read" disabled={test.busy || !canTestNotification(window)} title={canTestNotification(window) ? "Shows one Windows notification now, in any mode" : "Only the KERF window can send one"} onClick={sendTest} data-notify-test>
          Send a test notification
        </button>
        {test.note && (
          <span className={cx("text-read", test.failed ? "text-ask" : "text-fg-dim")} role="status" data-notify-test-note>
            {test.note}
          </span>
        )}
      </div>
    </div>
  );
}
