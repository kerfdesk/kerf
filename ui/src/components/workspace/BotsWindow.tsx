// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A panel of BOTS in a window of its own (v1.3.1): the list of bots, the card of one bot, Activity. The window is the windows part's
// (src/popout.ts: `bots-list`, `bots-card`, `bots-log`); what stands in it is the Bots part's, one panel without the rest of the screen:
//
//   components/bots/BotsPop.tsx   export function BotsPop(props: { panel: "list" | "card" | "log" })
//
// The file is looked for when the page is built, so a build that has no such file still builds, and its window says so in words.

import { useEffect, useState, type ComponentType } from "react";
import { BOTS_POP_TITLES, type BotsPopKind } from "../../popout";

export type BotsPopPanel = "list" | "card" | "log";
type BotsPopView = ComponentType<{ panel: BotsPopPanel }>;

type BotsPopModule = { BotsPop?: BotsPopView; default?: BotsPopView };
const found = import.meta.glob<BotsPopModule>("../bots/BotsPop.tsx");
// null: this build has no such file
const load: (() => Promise<BotsPopModule>) | null = Object.values(found)[0] ?? null;

/** The panel of BOTS a kind of window stands for. */
export const botsPopPanel = (kind: BotsPopKind): BotsPopPanel => kind.slice("bots-".length) as BotsPopPanel;

export function BotsWindow(props: { kind: BotsPopKind }) {
  // undefined: being loaded; null: this build has none
  const [View, setView] = useState<BotsPopView | null | undefined>(load ? undefined : null);
  useEffect(() => {
    if (!load) return;
    let live = true;
    load().then(
      (module) => live && setView(() => module.BotsPop ?? module.default ?? null),
      () => live && setView(null),
    );
    return () => {
      live = false;
    };
  }, []);
  if (View === undefined) return <div className="flex h-full items-center justify-center text-read text-fg-faint">Loading…</div>;
  if (View === null) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-center text-read text-fg-dim" data-bots-window-missing>
        {BOTS_POP_TITLES[props.kind]} has no window in this build. It is on the Bots page of the desk.
      </div>
    );
  }
  return <View panel={botsPopPanel(props.kind)} />;
}
