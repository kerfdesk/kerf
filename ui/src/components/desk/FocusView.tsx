// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// FOCUS of the v1.3 desk: the chart, the book and the ticket on the whole grid, whatever layout TRADING is on. The bar stays: CANCEL ALL and
// FLATTEN ALL are never off screen. The same key, Esc or the menu gives the layout back as it was.

import { workspaceCell } from "../../workspace";
import { panelsOfKind } from "../../workspaceTree";
import { PanelBoundary } from "../PanelBoundary";
import { PanelBody } from "../workspace/panels";

export function FocusView() {
  const ws = workspaceCell.use().ws;
  const chart = panelsOfKind(ws, "chart")[0] ?? "chart";
  const dom = panelsOfKind(ws, "dom")[0] ?? "dom";
  const order = panelsOfKind(ws, "order")[0] ?? "order";
  return (
    <div data-desk-focus-view className="grid h-full min-h-0 gap-px bg-line" style={{ gridTemplateColumns: "minmax(0, 1fr) clamp(320px, 22vw, 380px) clamp(300px, 23vw, 400px)" }}>
      <section className="min-h-0 min-w-0 overflow-hidden bg-ink-850" data-ws-lean="" data-panel-kind="chart" aria-label="Chart">
        <PanelBoundary name="Chart">
          <PanelBody kind="chart" id={chart} />
        </PanelBoundary>
      </section>
      <section className="min-h-0 min-w-0 overflow-hidden bg-ink-850" data-ws-lean="" data-panel-kind="dom" aria-label="Order book">
        <PanelBoundary name="Order book">
          <PanelBody kind="dom" id={dom} />
        </PanelBoundary>
      </section>
      <section className="min-h-0 min-w-0 overflow-hidden bg-ink-850" data-ws-lean="" data-panel-kind="order" aria-label="Order">
        <PanelBoundary name="Order">
          <PanelBody kind="order" id={order} />
        </PanelBoundary>
      </section>
    </div>
  );
}
