// The safety dialog of Setup's step 3: mainnet LIVE is unlocked from the page, with no kerf.toml to edit and no restart.
// It shows what is about to trade for real - the wallet, what it has available, the limits in force (each with a link to its
// setting) - and asks for two ticks and the word LIVE; the button stays off until all three are there. Esc and Cancel close
// it with nothing changed. On confirm `POST /api/live/unlock` goes out with what the dialog showed (the word, the network,
// the account): the core checks them again, opens the lock and, with `go_live`, switches to LIVE at once; a refusal is said
// here in the core's words.

import { useEffect, useRef, useState } from "react";
import { explainError } from "../../errors";
import { cx, fmtUsd, shortAddr } from "../../format";
import { noteModeAnswer } from "../../modeLine";
import { sameAddress } from "../../onboarding";
import { capLine, roleText, tiltLimitsLine } from "../../setupSteps";
import { openSetupOn } from "../../setupTab";
import { getSnapshot, post, useStore } from "../../store";
import { useTilt } from "../../tiltStore";
import { toast } from "../../toast";
import { useTrading } from "../../tradingDefaults";
import type { ExtStatus, LiveLockAnswer } from "../../types";
import { ErrorLine, Modal, NetworkBadge } from "../ui";
import { useAvailable } from "./WalletStep";

export const UNLOCK_WORD = "LIVE";
export const UNLOCK_TICKS = ["Every order from now on is real and uses real funds on Hyperliquid mainnet", "I have checked the account and the limits above"] as const;

/** One limit in force, with the link that opens its setting. */
function Limit(props: { name: string; value: string; onOpen: () => void; openTitle: string; id: string }) {
  return (
    <li className="flex items-baseline gap-3 py-1.5" data-unlock-limit={props.id}>
      <span className="w-[160px] shrink-0 text-fg-dim">{props.name}</span>
      <span className="num min-w-0 flex-1 break-words text-fg-strong">{props.value}</span>
      <button type="button" className="shrink-0 rounded-ctl text-2xs font-semibold text-fg-dim underline decoration-ink-600 underline-offset-2 hover:text-fg-strong focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-fg-faint" title={props.openTitle} onClick={props.onOpen}>
        Open
      </button>
    </li>
  );
}

export function UnlockLiveDialog(props: { /** switch to LIVE in the same call (step 3's button); false opens the lock alone (the Advanced switch) */ goLive: boolean; onClose: () => void }) {
  const hello = useStore((s) => s.hello);
  const selected = useStore((s) => s.state?.selected);
  const market = useStore((s) => (selected ? s.marketByCoin.get(selected.coin) : undefined));
  const tilt = useTilt();
  const trading = useTrading();
  const account = hello?.account ?? "";
  const balance = useAvailable(account);
  const [api, setApi] = useState<ExtStatus | null>(null);
  const [ticks, setTicks] = useState<[boolean, boolean]>([false, false]);
  const [word, setWord] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cancel = useRef<HTMLButtonElement>(null);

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

  if (!hello) return null;
  const sandbox = hello.sandbox === true;
  const saved = hello.accounts.find((item) => sameAddress(item.address, account));
  const ready = ticks[0] && ticks[1] && word === UNLOCK_WORD;
  const goTo = (tab: "risk" | "feeds" | "account", control: string) => {
    props.onClose();
    openSetupOn(tab, control);
  };
  const leverage = selected?.leverage;
  const spot = market?.kind === "spot";

  const confirm = async () => {
    setBusy(true);
    setError("");
    try {
      const answer = await post<LiveLockAnswer>("/api/live/unlock", { confirm: word, expect_network: "mainnet", expect_account: account, go_live: props.goLive });
      noteModeAnswer(answer, getSnapshot().hello);
      const simulated = sandbox ? " (simulated: the sandbox sends nothing to an exchange)" : "";
      if (answer.exec_mode === "live") toast(`LIVE on MAINNET: every order is real from now on${simulated}`, "ok", "Mainnet LIVE unlocked");
      else if (props.goLive) toast(`Mainnet LIVE is unlocked, and the desk stays in PAPER: ${answer.mode_reason ?? answer.live_blockers.join("; ")}`, "warn", "Unlocked, still PAPER");
      else toast(`Mainnet LIVE is unlocked: the desk stays in PAPER until you go LIVE${simulated}`, "ok");
      props.onClose();
    } catch (failed) {
      setError(explainError(failed));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={props.goLive ? "Unlock & go LIVE" : "Unlock mainnet LIVE"}
      label="Unlock mainnet LIVE"
      badge={<NetworkBadge network="mainnet" />}
      width={560}
      onClose={props.onClose}
      busy={busy}
      initialFocus={cancel}
      guardEnter
      closeText={false}
      data={{ "unlock-dialog": "" }}
      footer={
        <>
          <span className="min-w-0 flex-1 text-2xs text-fg-dim">No file to edit, no restart. Lock it again any time with one click.</span>
          <button ref={cancel} type="button" className="btn" disabled={busy} onClick={props.onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-amber" disabled={!ready || busy} title={ready ? "Opens the mainnet lock in kerf.toml" + (props.goLive ? " and switches this desk to LIVE, without a restart" : "; the desk stays in PAPER") : "Tick both boxes and type LIVE first"} data-unlock-confirm onClick={() => void confirm()}>
            {busy ? "Unlocking…" : props.goLive ? "Unlock & Go LIVE" : "Unlock"}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        {sandbox && (
          <p className="rounded-ctl border border-amber/40 bg-amber/10 px-3 py-2 font-semibold text-amber" data-unlock-simulated>
            Sandbox: this walks the real steps on a simulated desk. Nothing is written to a config and nothing is sent anywhere.
          </p>
        )}
        <div className="flex items-start gap-4 rounded-card bg-elevated px-4 py-3" data-unlock-wallet>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-fg-strong">{saved?.name ?? "Account"}</div>
            <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2">
              <span className="num text-fg" title={account}>
                {shortAddr(account)}
              </span>
              <span>{roleText(hello.account_role)}</span>
            </div>
          </div>
          <div className="shrink-0 text-right">
            <div className="num text-base font-semibold leading-tight text-fg-strong">{balance.read ? fmtUsd(balance.available) : "reading…"}</div>
            <div className="text-2xs text-fg-dim">
              available{balance.read ? ` of ${fmtUsd(balance.collateral)}` : ""}
              {sandbox ? " · simulated" : ""}
            </div>
          </div>
        </div>
        <div>
          <div className="mb-1 text-xs font-semibold text-fg-strong">Limits in force</div>
          <ul className="divide-y divide-line border-y border-line" data-unlock-limits>
            <Limit id="tilt" name="Tilt Guard" value={tiltLimitsLine(tilt?.config)} openTitle="Open Tilt Guard in Setup, Risk & Execution" onOpen={() => goTo("risk", "tilt-guard")} />
            <Limit id="cap" name="Hotkey order cap" value={capLine(trading.max_notional_usd)} openTitle="Open Max Notional of a hotkey order in Setup, Risk & Execution" onOpen={() => goTo("risk", "max-notional")} />
            {api?.enabled && <Limit id="api" name="Automation API max order" value={`${capLine(api.max_order_usd)} per task`} openTitle="Open the automation API's limits in Setup, Feeds & MCP" onOpen={() => goTo("feeds", "extensions")} />}
            <Limit
              id="leverage"
              name={selected ? `${market?.name || selected.coin} leverage` : "Leverage"}
              value={!selected ? "No market is selected" : spot ? "Spot market: no leverage" : leverage ? `${leverage.value}x ${leverage.cross ? "Cross" : "Isolated"}` : "Not read yet"}
              openTitle="Open Leverage and margin mode in Setup, Account & Mode (Advanced)"
              onOpen={() => goTo("account", "leverage")}
            />
          </ul>
        </div>
        <div className="space-y-2.5">
          {UNLOCK_TICKS.map((text, index) => (
            <label key={text} className="flex cursor-pointer items-start gap-2.5 text-fg">
              <input
                type="checkbox"
                className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-amber"
                checked={ticks[index]}
                data-unlock-tick={index}
                onChange={(event) => setTicks(index === 0 ? [event.target.checked, ticks[1]] : [ticks[0], event.target.checked])}
              />
              <span>{text}</span>
            </label>
          ))}
        </div>
        <label className="flex items-center gap-3">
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
    </Modal>
  );
}
