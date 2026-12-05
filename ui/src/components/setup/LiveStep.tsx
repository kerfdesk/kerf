// Setup, Account & Mode, step 3: Go Live. The desk says its mode here, once: PAPER and what LIVE takes, or LIVE. On mainnet
// with the lock closed the one button opens the safety dialog (./UnlockLiveDialog: the account, its balance, the limits, two
// ticks and the word LIVE) and the desk is LIVE with no kerf.toml to edit and no restart; with the lock open it is the usual
// one-question confirmation, and the lock can be closed again; LIVE has one button, Lock to PAPER, that goes back in one
// click. Testnet has no lock.

import { useEffect, useState } from "react";
import { blockInSandbox } from "../../demoLock";
import { postSession } from "../../deskActions";
import { explainError } from "../../errors";
import { cx } from "../../format";
import { blockerTodo, chipText, noteModeAnswer } from "../../modeLine";
import { mainLabel, refusalProblem, type Wizard, type WizardFacts } from "../../setupSteps";
import { unlockRequest } from "../../setupTab";
import { getSnapshot, post, useStore } from "../../store";
import { toast } from "../../toast";
import type { LiveLockAnswer, Network } from "../../types";
import { cancelAll } from "../RiskControls";
import { ActionButton, ConfirmDialog } from "../ui";
import { ProblemBlock } from "./look";
import { MAIN_BUTTON, SOFT_BUTTON } from "./shared";
import { UnlockLiveDialog } from "./UnlockLiveDialog";

/** `POST /api/live/lock`: the lock closes, and a LIVE mainnet desk comes back in PAPER. Rejects with the core's reason. */
export async function lockMainnet(): Promise<LiveLockAnswer> {
  const answer = await post<LiveLockAnswer>("/api/live/lock", {});
  noteModeAnswer(answer, getSnapshot().hello);
  return answer;
}

/** The last request for the unlock dialog that was answered (src/setupTab.ts counts them): a request opens the dialog once. */
let unlockAnswered = 0;

/** Engines at work keep the desk from switching: the refusal names them. */
const enginesRunning = (message: string): boolean => /stop active engines|engines? (are |is )?running|task(s)? running/i.test(message);

export function LiveStep(props: { wizard: Wizard; facts: WizardFacts; main: boolean; blockers: string[] }) {
  const hello = useStore((s) => s.hello);
  const asked = unlockRequest.use();
  const [unlocking, setUnlocking] = useState(false);
  // the network the desk showed when Go live was pressed: the confirmation and the request keep it
  const [goLive, setGoLive] = useState<Network | null>(null);
  const [error, setError] = useState("");
  const kind = props.wizard.live;
  const locked = kind === "locked" && props.wizard.current === "live";

  // the top bar's LIVE asked for the unlock dialog: it opens once per request, and only while the lock is the one thing left
  useEffect(() => {
    if (asked <= unlockAnswered) return;
    unlockAnswered = asked;
    if (locked) setUnlocking(true);
  }, [asked, locked]);

  if (!hello) return null;
  const { facts } = props;
  const network = facts.network;
  const sandbox = hello.sandbox === true;
  const live = kind === "live";
  const button = props.main ? MAIN_BUTTON : SOFT_BUTTON;
  const stop = enginesRunning(error);

  const lock = async () => {
    const answer = await lockMainnet();
    toast(answer.exec_mode === "paper" ? "PAPER: the mainnet lock is closed again. Nothing is sent to the exchange" : "The mainnet lock is closed", "ok");
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3.5" data-mode-notice={facts.mode} data-live-kind={kind}>
        <span className={cx("shrink-0 rounded-full px-3 py-1 text-xs font-bold tracking-[0.1em]", live ? "bg-amber/[0.16] text-amber" : "bg-panel text-fg-strong")} data-mode-badge>
          {chipText(facts.mode, network, sandbox)}
        </span>
        <span className={cx("min-w-0 flex-1 text-xs leading-snug", live ? "font-semibold text-amber" : "text-fg-dim")} data-mode-line>
          {live
            ? sandbox
              ? "Simulated LIVE: the sandbox walks the real steps and sends nothing to an exchange."
              : "Every order is real: signed by your agent wallet and sent to Hyperliquid."
            : kind === "locked"
              ? "Real market data, simulated fills. Mainnet LIVE is locked on this desk: unlocking takes one confirmation here, with no file to edit and no restart."
              : kind === "unlocked"
                ? "Real market data, simulated fills. The mainnet lock is open: LIVE is one confirmation away."
                : kind === "testnet"
                  ? "Testnet market data, simulated fills. Testnet has no lock: its funds are test funds."
                  : "Real market data, simulated fills. LIVE is not available on this desk yet:"}
        </span>
      </div>
      {props.blockers.length > 0 && (
        <ul className="space-y-1.5" data-mode-blockers>
          {props.blockers.map((text) => (
            <li key={text} className="rounded-ctl border border-amber/40 bg-amber/10 px-3 py-2 text-xs text-amber" data-step-blocker>
              {text}
              <span className="mt-0.5 block text-fg-dim">{blockerTodo(text).todo}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2.5">
        {live ? (
          network === "mainnet" ? (
            <ActionButton className={button} onError={setError} title="One click: the desk comes back in PAPER and the mainnet lock is closed again. Orders resting on the exchange stay there." onClick={lock}>
              {mainLabel("lock", facts, "none")}
            </ActionButton>
          ) : (
            <ActionButton className={button} onError={setError} title="Back to PAPER: simulated fills, nothing is sent to the exchange" onClick={() => postSession({ exec_mode: "paper" })}>
              {mainLabel("back-to-paper", facts, "none")}
            </ActionButton>
          )
        ) : kind === "locked" ? (
          <button type="button" className={button} title="Opens the safety dialog: the wallet, the limits in force, two ticks and the word LIVE" data-unlock-open onClick={() => !blockInSandbox("unlock") && setUnlocking(true)}>
            {mainLabel("unlock", facts, "none")}
          </button>
        ) : (
          <>
            <button type="button" className={button} disabled={kind === "blocked"} title={kind === "blocked" ? "LIVE is not available yet: see above" : "Switches this desk to LIVE after you confirm: real orders, signed by your agent wallet. No restart."} data-go-live onClick={() => !blockInSandbox("live") && setGoLive(network)}>
              {mainLabel("go-live", facts, "none")}
            </button>
            {kind === "unlocked" && (
              <ActionButton className="btn-ghost" onError={setError} title="Closes the mainnet lock again (allow_mainnet_live = false): LIVE then needs the unlock dialog" onClick={lock}>
                Lock mainnet LIVE
              </ActionButton>
            )}
          </>
        )}
        {live && <span className="text-2xs text-fg-dim">{network === "mainnet" ? "The top bar's PAPER switch goes to PAPER too, and leaves the lock open." : "Testnet has no lock."}</span>}
      </div>
      {error && !stop && <ProblemBlock problem={refusalProblem("The mode was not switched", error)} />}
      {stop && (
        <div className="flex items-start gap-3 rounded-card border border-amber/40 bg-amber/10 px-4 py-3" role="alert" data-lock-engines>
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="text-xs font-semibold leading-snug text-amber">{error.split("\n")[0]}</p>
            <p className="text-xs leading-snug text-fg-dim">The desk switches mode only when nothing is running. Cancel All stops every engine; positions stay.</p>
          </div>
          <ActionButton className="shrink-0" onClick={() => cancelAll().then(() => setError(""))}>
            Cancel All
          </ActionButton>
        </div>
      )}
      {unlocking && <UnlockLiveDialog goLive onClose={() => setUnlocking(false)} />}
      {goLive && (
        <ConfirmDialog
          title="Go live"
          confirmLabel="Go LIVE"
          network={goLive}
          onClose={() => setGoLive(null)}
          onConfirm={async () => {
            try {
              await postSession({ exec_mode: "live", expect_network: goLive });
            } catch (failed) {
              // the dialog says it too; the reason stays in the step once it is closed
              setError(explainError(failed));
              throw failed;
            }
          }}
        >
          <p>
            Switch to LIVE execution on <span className={cx("font-semibold", goLive === "mainnet" ? "text-amber" : "text-fg")}>{goLive.toUpperCase()}</span>?
          </p>
          <p>From then on every order is real: signed by your agent wallet and sent to Hyperliquid.</p>
          {sandbox && <p className="text-amber">Sandbox: the LIVE that follows is simulated. Nothing is sent anywhere.</p>}
        </ConfirmDialog>
      )}
    </div>
  );
}
