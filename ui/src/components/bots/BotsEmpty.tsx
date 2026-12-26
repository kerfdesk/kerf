// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// No bot yet: the body of the Bots screen is the first screen of Connect a bot (look-131, part I: simple-bots5). On the left what
// connecting is and why, on the right the one question with its four rows; narrower than 1100 px the choice comes first and the
// explanation stands under it. A press here opens the dialog and does at once what the row does.

import { CONNECT_LEAD, openConnectWay } from "../../connectBot";
import { ConnectChoice, ConnectWhy } from "./ConnectParts";

export function BotsEmpty() {
  return (
    <div
      className="mx-auto grid w-full max-w-[1168px] grid-cols-[400px_minmax(0,1fr)] grid-rows-[auto_1fr] gap-x-11 px-6 pb-6 pt-[34px] font-sans [grid-template-areas:'head_choice'_'why_choice'] max-[1099px]:grid-cols-1 max-[1099px]:grid-rows-none max-[1099px]:gap-y-6 max-[1099px]:pt-5 max-[1099px]:[grid-template-areas:'head'_'choice'_'why']"
      data-bots-empty
    >
      <div className="pb-5 [grid-area:head] max-[1099px]:pb-0">
        <h1 className="m-0 text-hero font-semibold text-fg">Connect a bot</h1>
        <p className="m-0 mt-1.5 text-title text-fg-dim">{CONNECT_LEAD}</p>
      </div>
      <div className="pt-[5px] [grid-area:choice] max-[1099px]:pt-0">
        <ConnectChoice onWay={openConnectWay} busy={null} />
      </div>
      <div className="[grid-area:why]">
        <ConnectWhy />
      </div>
    </div>
  );
}
