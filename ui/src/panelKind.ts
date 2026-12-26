// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The kind of the workspace panel a component is drawn in (WorkspaceView's BodyHost provides it): the chart's row of the Footprint panel
// opens the Footprint's "?" card, not the chart's. Outside a panel it is null.

import { createContext, useContext } from "react";
import type { PanelKind } from "./workspaceTree";

export const PanelKindContext = createContext<PanelKind | null>(null);

export function usePanelKind(): PanelKind | null {
  return useContext(PanelKindContext);
}
