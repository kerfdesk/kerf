// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Resume of one bot, for its card and its row in the list. A bot its day loss stopped may lose the whole limit once more after it: that is
// asked first, with the sums (`resumeAsks` in botsDesk.ts). Every other stop goes on at the press, as before.

import { useState, type ReactNode } from "react";
import { resumeAsks, type BotRow } from "../../botsDesk";
import { botsApi } from "../../botsDeskApi";
import type { Look } from "../../botsLook";
import { ConfirmModal } from "../header/Modal";

/** The press of Resume, and the question it may open: the caller draws it beside its own content, outside the rows. */
export function useResume(rows: readonly BotRow[], look: Look, onTold: (text: string, ok: boolean) => void): [(row: BotRow) => void, ReactNode] {
  const [asked, setAsked] = useState<number | null>(null);
  const send = async (row: BotRow) => {
    const a = await botsApi.resume(row.id);
    onTold(a?.still_outside?.length ? `still outside: ${JSON.stringify(a.still_outside)}` : `${row.name} goes on`, true);
  };
  const press = (row: BotRow) => {
    if (resumeAsks(row)) setAsked(row.id);
    else void send(row).catch((e: Error) => onTold(e.message, false));
  };
  // the sums are the bot's of now, not of the press: a position it still holds moves them while the question stands
  const row = rows.find((r) => r.id === asked);
  const words = row ? resumeAsks(row, look.hideUsd) : null;
  return [
    press,
    row && words ? (
      <ConfirmModal title={`Resume ${row.name}`} confirmLabel={words.button} dataAttr="data-resume-dialog" confirmData="data-resume-yes" onClose={() => setAsked(null)} onConfirm={() => send(row)}>
        <p data-resume-words>{words.text}</p>
      </ConfirmModal>
    ) : null,
  ];
}
