// What the desk says about its mode in the places where an account is bound or switched (the onboarding
// flow, the accounts panel, Setup next to the mode switch): "PAPER - <why>", and either one button that goes
// LIVE through the page's own confirmation (no restart), or the list of what stands in its way with what to
// do about each. The words are in src/modeLine.ts; the facts are `hello` and, until the next `hello`, the
// answer of the route that changed the account.

import { useState, useSyncExternalStore } from "react";
import { blockerTodo, currentMode, goLiveLabel, modeLine, modeNoteVersion, subscribeModeNotes } from "../modeLine";
import { blockInSandbox } from "../demoLock";
import { postSession } from "../deskActions";
import { cx } from "../format";
import { useStore } from "../store";
import { ActionButton, ConfirmDialog, ErrorLine } from "./ui";

/** The mode as the page should say it now. */
export function useModeFacts() {
  const hello = useStore((s) => s.hello);
  useSyncExternalStore(subscribeModeNotes, modeNoteVersion);
  return currentMode(hello);
}

export function ModeNotice(props: { className?: string }) {
  const { facts, network } = useModeFacts();
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState("");
  if (!facts || !network) return null;
  const live = facts.mode === "live";
  return (
    <div className={cx("space-y-1.5 border bg-ink-950 px-2 py-1.5 text-read", live ? "border-amber/60" : "border-line", props.className)} data-mode-notice={facts.mode} data-live-ready={facts.ready ? "yes" : "no"}>
      <div className={cx(live ? "font-bold text-amber" : "text-fg")} data-mode-line>
        {modeLine(facts, network)}
      </div>
      {!live && facts.ready && (
        <div className="flex flex-wrap items-center gap-2">
          <ActionButton className="btn-strong px-2 text-caption font-bold uppercase tracking-[0.1em]" onError={setError} onClick={async () => {
              if (!blockInSandbox("live")) setAsking(true);
            }} title="Switches this desk to LIVE after you confirm: real orders, signed by your agent wallet. No restart.">
            {goLiveLabel(network)}
          </ActionButton>
          <span className="text-read text-fg-faint">asks first</span>
        </div>
      )}
      {!live && !facts.ready && facts.blockers.length > 0 && (
        <ul className="space-y-0.5" data-mode-blockers>
          {facts.blockers.map((text) => {
            const blocker = blockerTodo(text);
            return (
              <li key={text} className="flex items-baseline gap-2 text-amber">
                <span className="w-3 shrink-0 text-center">○</span>
                <span className="min-w-0">
                  {blocker.text}
                  <span className="block text-read text-fg-faint">To do: {blocker.todo}</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <ErrorLine message={error} />
      {asking && (
        <ConfirmDialog title="Go live" confirmLabel="Go LIVE" network={network} onClose={() => setAsking(false)} onConfirm={() => postSession({ exec_mode: "live", expect_network: network })}>
          <p>
            Switch to LIVE execution on <span className={cx("font-semibold", network === "mainnet" ? "text-amber" : "text-fg")}>{network.toUpperCase()}</span>?
          </p>
          <p>From then on every order is real: signed by your agent wallet and sent to the exchange.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
