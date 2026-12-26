// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The question before 1-click trading is unlocked for the first time, or with another size (../oneClickArm.ts).
import { fmtSizeUsd } from "../format";
import { agree, asking } from "../oneClickArm";
import { useStore } from "../store";
import { ConfirmDialog, ExecNote } from "./ui";

/** Mounted once in every window. */
export function OneClickQuestion() {
  const ask = asking.use();
  const paper = useStore((s) => s.hello?.exec_mode !== "live");
  if (!ask) return null;
  return (
    <ConfirmDialog
      key={`${ask.mode}|${ask.usd}`}
      title="1-click trading"
      confirmLabel="Turn on"
      order
      onClose={() => {
        asking.set(null);
        ask.done(false);
      }}
      onConfirm={() => agree(ask)}
    >
      <p data-one-click-question>One click on a price will send {fmtSizeUsd(ask.usd)}. Turn it on?</p>
      <ExecNote paper={paper} />
    </ConfirmDialog>
  );
}
