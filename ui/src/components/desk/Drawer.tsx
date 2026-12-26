// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The panel that slides over the grid of the v1.3 desk from the right, by its key: Markets (every market with its price, its change over 24 h and the favourites), X-Ray, the Whale Dossier (the watched wallets, a press on
// one opens its dossier), Top traders, Perp Pulse, News. One at a time; the same key or Esc sends it away, and the grid under it is not moved.

import { useEffect } from "react";
import { marketName } from "../../carry";
import { cx } from "../../format";
import { DRAWERS, deskDrawer, type DrawerId } from "../../deskShell";
import { xrayViewPref } from "../../deskPrefs";
import { useKeyTip } from "../../hotkeyBindings";
import { useStore } from "../../store";
import { MarketList } from "../MarketPanel";
import { NewsTab } from "../NewsTab";
import { PanelBoundary } from "../PanelBoundary";
import { PerpPulse } from "../PerpPulse";
import { XrayArea } from "../XrayPanel";

const XRAY_VIEW: Partial<Record<DrawerId, "tape" | "wallets" | "top">> = { xray: "tape", dossier: "wallets", top: "top" };

function Body(props: { id: DrawerId }) {
  const coin = useStore((s) => s.state?.selected.coin) ?? "";
  const market = useStore((s) => (coin ? s.marketByCoin.get(coin) : undefined));
  const view = XRAY_VIEW[props.id];
  // the three X-Ray drawers are one panel on three views: the key says which
  useEffect(() => {
    if (view) xrayViewPref.set(view);
  }, [view]);
  if (view) return coin ? <XrayArea coin={coin} szd={market?.sz_decimals ?? 2} pxMax={market?.px_max_decimals} /> : <div className="p-3 text-read text-fg-faint">Waiting for a market…</div>;
  if (props.id === "markets")
    return (
      <div className="flex h-full min-h-0 flex-col" data-drawer-markets>
        <MarketList bare />
      </div>
    );
  if (props.id === "pulse") return <PerpPulse alone />;
  return <NewsTab />;
}

export function DeskDrawer() {
  const id = deskDrawer.use();
  const entry = DRAWERS.find((drawer) => drawer.id === id);
  const key = useKeyTip(entry?.action ?? "");
  const coin = useStore((s) => s.state?.selected.coin) ?? "";
  const name = useStore((s) => (coin ? marketName(coin, s.marketByCoin.get(coin)) : ""));
  if (!id || !entry) return null;
  return (
    <aside data-desk-drawer={id} aria-label={entry.label} className={cx("desk-drawer absolute bottom-0 right-0 top-0 z-40 flex flex-col border-l border-line-strong bg-ink-850 shadow-[-16px_0_32px_rgba(var(--k-shadow),0.45)]", id === "markets" ? "w-[min(400px,50vw)]" : "w-[min(640px,50vw)]")}>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line bg-ink-800 px-3">
        <span className="panel-title">{entry.label}</span>
        <span className="num min-w-0 flex-1 truncate text-read text-fg-dim">{name}</span>
        <button type="button" className="btn btn-sm btn-ghost px-1.5 text-read" data-desk-drawer-close title={`Close${key} (Esc)`} aria-label={`Close ${entry.label}`} onClick={() => deskDrawer.set(null)}>
          ✕
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <PanelBoundary key={id} name={entry.label}>
          <Body id={id} />
        </PanelBoundary>
      </div>
    </aside>
  );
}
