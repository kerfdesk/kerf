// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one question before a desk that is ready goes Live (the header, the accounts panel and Setup ask it in the same words): it names the network and the
// account that will trade real money. The account is the one the page showed when the question was opened; it goes out with the request (`expect_account`), and
// the core refuses the switch when the desk trades another one by then.

import { useState } from "react";
import type { SessionRequest } from "../deskActions";
import { cx, shortAddr } from "../format";
import { sameAddress } from "../onboarding";
import { useStore } from "../store";
import type { Network } from "../types";
import { ConfirmDialog, NetworkBadge } from "./ui";

export function GoLiveDialog(props: { network: Network; onClose: () => void; /** sends the switch; rejects with the reason */ onConfirm: (body: SessionRequest) => Promise<unknown> }) {
  const hello = useStore((s) => s.hello);
  // what the person is asked about does not change under the question
  const [asked] = useState(() => hello?.account ?? "");
  const name = hello?.accounts.find((item) => sameAddress(item.address, asked))?.name ?? "Account";
  const moved = !sameAddress(hello?.account ?? "", asked);
  const confirm = () =>
    moved
      ? Promise.reject(new Error("The desk moved to another account while this question was open. Nothing was switched: close it and ask again."))
      : props.onConfirm({ exec_mode: "live", expect_network: props.network, expect_account: asked });
  return (
    <ConfirmDialog title="Go live" confirmLabel="Go live" network={props.network} onClose={props.onClose} onConfirm={confirm}>
      <p>
        Switch to Live execution on <span className={cx("font-semibold", props.network === "mainnet" ? "text-amber" : "text-fg")}>{props.network}</span>?
      </p>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-card bg-elevated px-3 py-2" data-go-live-account={asked}>
        <span className="text-fg-dim">Trades on</span>
        <span className="min-w-0 truncate font-semibold text-fg-strong">{name}</span>
        <span className="font-code text-fg" title={asked}>
          {shortAddr(asked)}
        </span>
        <NetworkBadge network={props.network} />
      </div>
      <p>From then on every order is real: signed by your agent wallet and sent to the exchange{props.network === "mainnet" ? ", with this account's money" : ""}.</p>
      {hello?.sandbox === true && <p className="text-amber">Sandbox: the Live that follows is simulated. Nothing is sent anywhere.</p>}
    </ConfirmDialog>
  );
}
