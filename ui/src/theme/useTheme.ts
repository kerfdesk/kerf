// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A React component that draws with `theme.color()` (an SVG attribute, a canvas it paints in an effect) calls this at the top: it renders again
// when a theme is applied. A class (`text-bid`) needs none: the variable it reads changes under it.

import { useSyncExternalStore } from "react";
import { theme } from "./theme.ts";

export function useThemeVersion(): number {
  return useSyncExternalStore(theme.onChange, theme.version);
}
