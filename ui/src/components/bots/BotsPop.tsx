// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A panel of BOTS in a window of its own (v1.3.1): the list of the bots, the card of the chosen bot, or the log. The window is the
// windows part's (components/workspace/BotsWindow.tsx finds this file when the page is built; src/popout.ts: bots-list, bots-card,
// bots-log); what stands in it is the same panel as on the Bots page, fed by the same hook (useBotsScreen), so a number reads the same
// in both. The chosen bot is one for the page and its windows: a press in the list of the page changes the card in its window.
// The list's window keeps the screen's buttons (the filters, Pause all, Stop all, Connect a bot); it has no Panels menu, as a window is
// one panel. What the desk answers to a press is said at the foot of the window.

import { useState } from "react";
import { setBotsPaused } from "../../bots";
import { botsMinute } from "../../botsMinute";
import { PANELS_KEY, PANEL_NAME, readPanels, type BotsPanel, type LogTab } from "../../botsPanels";
import { cx } from "../../format";
import { ConnectBotHost } from "../ConnectBot";
import { STATE, STATE_DOT } from "./look";
import { PanelHead } from "../workspace/PanelHead";
import { BotCard } from "./BotCard";
import { BotsEmpty } from "./BotsEmpty";
import { BotsList, ListBar } from "./BotsList";
import { BotsLog } from "./BotsLog";
import { HEAD, logTabs, shownTold, useBotsScreen } from "./BotsPage";

const keptTab = (): LogTab => {
  try {
    return readPanels(typeof localStorage === "undefined" ? null : localStorage.getItem(PANELS_KEY)).tab;
  } catch {
    return "activity";
  }
};

export function BotsPop({ panel }: { panel: BotsPanel }) {
  const { rows, error, demo, door, motion, setMotion, reduce, deskLive, filter, setFilter, told, all, none, sorted, pick, row, stale, look, flight, base, onTold, paused, refusedAll, setChosen } = useBotsScreen();
  // the tab the page showed when the window opened; the window's tab is its own from then on
  const [tab, setTab] = useState<LogTab>(keptTab);
  return (
    <div className="bv flex h-full min-h-0 min-w-0 flex-col font-sans tabular-nums" data-bots-pop={panel} data-motion={motion ? "on" : "off"}>
      {panel === "list" && (
        <>
          {/* with no bot the window is Connect a bot itself: nothing to filter, pause or stop */}
          {!none && (
            <header className="flex min-h-9 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 bg-elevated py-1 pl-3.5 pr-1.5" data-bots-toolbar>
              <ListBar all={all} filter={filter} onFilter={setFilter} paused={paused} onPause={() => void setBotsPaused(!paused)} onTold={onTold} panels={null} />
            </header>
          )}
          <BotsList
            rows={sorted}
            all={all}
            loading={rows === null}
            error={error}
            door={door}
            chosen={pick}
            onChoose={setChosen}
            deskLive={deskLive}
            stale={stale}
            look={look}
            motion={motion}
            demo={demo}
            onMotion={setMotion}
            reduce={reduce}
            onTold={onTold}
            empty={<BotsEmpty />}
          />
          {/* Connect a bot opens over the list, as on the page */}
          <ConnectBotHost />
        </>
      )}
      {panel === "card" &&
        (row ? (
          <BotCard key={row.id} row={row} deskLive={deskLive} onTold={onTold} look={look} base={base} head={null} />
        ) : (
          <p className="px-3 py-3 font-sans text-value text-fg-faint" data-bot-card-none>
            {rows === null ? "Loading…" : none ? "No bot yet. Connect one on the Bots page: its card shows here." : "No bot matches the filter: its card shows here."}
          </p>
        ))}
      {panel === "log" && (
        <>
          <PanelHead title={PANEL_NAME.log} className={HEAD} tabs={logTabs(flight, refusedAll)} active={tab} onTab={(id) => setTab(id as LogTab)} />
          <BotsLog rows={all} flight={flight} minute={botsMinute} look={look} tab={tab} motion={motion} chosen={pick} onChoose={setChosen} />
        </>
      )}
      {(told || (error && rows !== null) || stale || demo) && (
        <footer className="flex h-[28px] shrink-0 items-center gap-3 px-3 font-sans text-read text-fg-faint" data-bots-pop-foot>
          {told && (
            <span className={cx("min-w-0 flex-1 truncate text-value", told.ok ? "text-fg-dim" : "text-amber")} title={shownTold(told.text, look.hideUsd)} data-bots-told data-ok={told.ok}>
              {shownTold(told.text, look.hideUsd)}
            </span>
          )}
          {!told && <span className="flex-1" />}
          {error && rows !== null && <span className="min-w-0 truncate text-amber">No answer from the desk: {error}</span>}
          {stale && (
            <span className={STATE}>
              <span className={cx(STATE_DOT, "bg-amber")} />
              Stale
            </span>
          )}
          {demo && (
            <span className={STATE} title="The bots and their numbers in this window are made up: this is the demo">
              <span className={cx(STATE_DOT, "bg-fg-faint")} />
              Demo data
            </span>
          )}
        </footer>
      )}
    </div>
  );
}
