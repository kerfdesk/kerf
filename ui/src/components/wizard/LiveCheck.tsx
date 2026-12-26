// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The last step of the Connect wallet wizard: the safety check before mainnet LIVE. It shows what is about to trade for real - the wallet, what it has
// available, the limits in force (each with a link to its setting) - and asks for two ticks and the word LIVE; the button stays off until all three are there.
// Cancel and Esc close the wizard with nothing changed, Back goes to the summary before it. On confirm `POST /api/live/unlock` goes out with what the step
// showed (the word, the network, the account): the core checks them again, opens the lock and, with `go_live`, switches to LIVE at once; a refusal is said here in
// the core's words. It was a dialog of its own (opened over Setup's step 3 after the wizard); it is a step of the wizard now, so a person who connects a wallet and
// a person who is connected already and only goes PAPER -> LIVE are asked the same last question in the same place, word for word.

import { openLeverageOn, setupCloseRequest } from "../../leverageRequest";
import { useEffect, useState, type KeyboardEvent } from "react";
import { explainError } from "../../errors";
import { cx, fmtUsd, shortAddr } from "../../format";
import { noteModeAnswer } from "../../modeLine";
import { sameAddress } from "../../onboarding";
import { capLine, roleText, tiltLimitsLine } from "../../setupSteps";
import { getSnapshot, post, useStore } from "../../store";
import { useTilt } from "../../tiltStore";
import { toast } from "../../toast";
import { useTrading } from "../../tradingDefaults";
import type { ExtStatus, Hello, LiveLockAnswer } from "../../types";
import { Check } from "../Check";
import { ErrorLine, NetworkBadge } from "../ui";
import { useAvailable } from "../setup/WalletStep";
import { StepHeading } from "./parts";

export const UNLOCK_WORD = "LIVE";
export const UNLOCK_TICKS = ["Every order from now on is real and uses real funds on Hyperliquid mainnet", "I have checked the account and the limits above"] as const;

/** One limit in force, with the link that opens its setting. */
function Limit(props: { name: string; value: string; onOpen: () => void; openTitle: string; id: string }) {
  return (
    <li className="flex items-baseline gap-3 py-1.5" data-unlock-limit={props.id}>
      <span className="w-[160px] shrink-0 text-fg-dim">{props.name}</span>
      <span className="num min-w-0 flex-1 break-words text-fg-strong">{props.value}</span>
      <button type="button" className="link-btn shrink-0" title={props.openTitle} onClick={props.onOpen}>
        Open
      </button>
    </li>
  );
}

/**
 * The step. `goLive`: switch to LIVE in the same call (the wizard's Go LIVE); false opens the lock alone and leaves the desk in PAPER (Setup's Advanced switch).
 * `onSetup` opens Setup on the setting a limit's link names (the wizard closes), `onBack` goes back to the summary, `onClose` leaves with nothing changed.
 */
export function LiveCheckStep(props: { hello: Hello; goLive: boolean; onBack: () => void; onClose: () => void; onSetup: (tab: "risk" | "feeds" | "account", control: string) => void }) {
  const { hello } = props;
  const selected = useStore((s) => s.state?.selected);
  const market = useStore((s) => (selected ? s.marketByCoin.get(selected.coin) : undefined));
  const tilt = useTilt();
  const trading = useTrading();
  const account = hello.account ?? "";
  const balance = useAvailable(account);
  const [api, setApi] = useState<ExtStatus | null>(null);
  const [ticks, setTicks] = useState<[boolean, boolean]>([false, false]);
  const [word, setWord] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // the automation API's own cap is listed only while that API is on
  useEffect(() => {
    let alive = true;
    post<ExtStatus>("/api/extensions/status").then(
      (status) => alive && setApi(status),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, []);

  const sandbox = hello.sandbox === true;
  const saved = hello.accounts.find((item) => sameAddress(item.address, account));
  const ready = ticks[0] && ticks[1] && word === UNLOCK_WORD;
  const leverage = selected?.leverage;
  const spot = market?.kind === "spot";

  const confirm = async () => {
    setBusy(true);
    setError("");
    try {
      const answer = await post<LiveLockAnswer>("/api/live/unlock", { confirm: word, expect_network: "mainnet", expect_account: account, go_live: props.goLive });
      noteModeAnswer(answer, getSnapshot().hello);
      const simulated = sandbox ? " (simulated: the sandbox sends nothing to an exchange)" : "";
      if (answer.exec_mode === "live") toast(`Live on mainnet: every order is real from now on${simulated}`, "ok", "Mainnet Live unlocked");
      else if (props.goLive) toast(`Mainnet Live is unlocked, and the desk stays in Paper: ${answer.mode_reason ?? answer.live_blockers.join("; ")}`, "warn", "Unlocked, still Paper");
      else toast(`Mainnet Live is unlocked: the desk stays in Paper until you go live${simulated}`, "ok");
      props.onClose();
    } catch (failed) {
      setError(explainError(failed));
      setBusy(false);
    }
  };

  // a stray Enter never answers the question: it works on Cancel, the safe button the step opens on, and nowhere else (the old dialog's rule)
  const guardEnter = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" && !(event.target as HTMLElement).hasAttribute("data-wizard-focus")) event.preventDefault();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-unlock-dialog data-wizard-live={props.goLive ? "go-live" : "lock-only"} onKeyDownCapture={guardEnter}>
      <StepHeading title={props.goLive ? "Unlock & go live" : "Unlock mainnet Live"} cap="Connect wallet · last check">
        This is the last check. Nothing is sent to the exchange until you confirm it here.
      </StepHeading>
      <div className="modal-body space-y-4 overflow-y-auto !px-6 !pb-5 !pt-4" data-wizard-body>
        {sandbox && (
          <p className="rounded-ctl border border-amber/40 bg-amber/10 px-3 py-2 font-semibold text-amber" data-unlock-simulated>
            Sandbox: this walks the real steps on a simulated desk. Nothing is written to a config and nothing is sent anywhere.
          </p>
        )}
        <div className="flex items-start gap-4 rounded-card bg-elevated px-4 py-3" data-unlock-wallet>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="min-w-0 truncate text-value font-semibold text-fg-strong">{saved?.name ?? "Account"}</span>
              <NetworkBadge network="mainnet" />
            </div>
            <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2">
              <span className="font-code text-fg" title={account}>
                {shortAddr(account)}
              </span>
              <span>{roleText(hello.account_role)}</span>
            </div>
          </div>
          <div className="shrink-0 text-right">
            <div className="num text-hero-sm font-semibold leading-tight text-fg-strong">{balance.read ? fmtUsd(balance.available) : "reading…"}</div>
            <div className="text-read text-fg-dim">
              available{balance.read ? ` of ${fmtUsd(balance.collateral)}` : ""}
              {sandbox ? " · simulated" : ""}
            </div>
          </div>
        </div>
        <div>
          <div className="mb-1 text-read font-semibold text-fg-strong">Limits in force</div>
          <ul className="divide-y divide-line border-y border-line text-read leading-relaxed text-fg-dim" data-unlock-limits>
            <Limit id="tilt" name="Tilt Guard" value={tiltLimitsLine(tilt?.config)} openTitle="Open Tilt Guard in Setup, Risk & Execution" onOpen={() => props.onSetup("risk", "tilt-guard")} />
            <Limit id="cap" name="Hotkey order cap" value={capLine(trading.max_notional_usd)} openTitle="Open Max Notional of a hotkey order in Setup, Risk & Execution" onOpen={() => props.onSetup("risk", "max-notional")} />
            {api?.enabled && <Limit id="api" name="Automation API max order" value={`${capLine(api.max_order_usd)} per task`} openTitle="Open the automation API's limits in Setup, Feeds & MCP" onOpen={() => props.onSetup("feeds", "extensions")} />}
          </ul>
        </div>
        {selected && !spot && (
          <div>
            <div className="mb-1 text-read font-semibold text-fg-strong">Your settings</div>
            <ul className="divide-y divide-line border-y border-line text-read leading-relaxed text-fg-dim" data-unlock-settings>
              <li className="flex items-baseline gap-3 py-1.5" data-unlock-setting="leverage">
                <span className="num min-w-0 flex-1 break-words text-fg-strong">
                  Leverage on {market?.name || selected.coin}: {leverage ? `${leverage.value}× ${leverage.cross ? "cross" : "isolated"}` : "not read yet"}
                  <span className="font-normal text-fg-dim"> · set per market in Order</span>
                </span>
                <button
                  type="button"
                  className="link-btn shrink-0"
                  title={`Opens the leverage of ${market?.name || selected.coin} in the order book's header on Trading`}
                  onClick={() => {
                    props.onClose();
                    setupCloseRequest.set(setupCloseRequest.get() + 1);
                    openLeverageOn(selected.coin);
                  }}
                >
                  Open
                </button>
              </li>
            </ul>
          </div>
        )}
        <div className="space-y-2.5 text-read leading-relaxed text-fg">
          {UNLOCK_TICKS.map((text, index) => (
            <Check key={text} tone="warn" className="gap-2.5 text-fg" checked={ticks[index]} data={{ "unlock-tick": index }} onChange={(on) => setTicks(index === 0 ? [on, ticks[1]] : [ticks[0], on])}>
              {text}
            </Check>
          ))}
        </div>
        <label className="flex items-center gap-3 text-read text-fg">
          <span className="text-fg">
            Type <span className="num font-bold text-amber">{UNLOCK_WORD}</span> to confirm
          </span>
          <input
            className={cx("field w-28 uppercase", word !== "" && word !== UNLOCK_WORD && "field-bad")}
            aria-label={`Type ${UNLOCK_WORD} to confirm`}
            spellCheck={false}
            autoComplete="off"
            maxLength={8}
            value={word}
            data-unlock-word
            onChange={(event) => setWord(event.target.value.trim().toUpperCase())}
          />
        </label>
        <ErrorLine message={error} />
      </div>
      <div className="modal-ft !bg-ink-900">
        <span className="mr-auto min-w-0 flex-1 text-read text-fg-dim">No file to edit, no restart. Lock it again any time with one click.</span>
        <button type="button" className="btn" data-wizard-back disabled={busy} onClick={props.onBack}>
          Back
        </button>
        <button type="button" className="btn" data-wizard-focus="" disabled={busy} onClick={props.onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-amber px-4"
          data-unlock-confirm
          disabled={!ready || busy}
          title={ready ? "Opens the mainnet lock in kerf.toml" + (props.goLive ? " and switches this desk to Live, without a restart" : "; the desk stays in Paper") : "Tick both boxes and type LIVE to unlock"}
          onClick={confirm}
        >
          {busy ? "Unlocking…" : props.goLive ? "Unlock & go live" : "Unlock"}
        </button>
      </div>
    </div>
  );
}
