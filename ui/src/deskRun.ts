// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the keys and the palette's rows of the v1.3 desk do: go to a mode, turn the focus mode, slide a panel over the grid, put TRADING on one
// of its layouts, go to the classic desk of v1.2.3. The state they change is src/deskShell.ts; the keys are src/hotkeyCatalog.ts.

import { saveDensity, type Density } from "./density";
import { DRAWERS, currentDesk, deskActionOf, deskDrawer, deskFocus, enterDeskMode, saveDesk, toggleDrawer, type DeskLayout } from "./deskShell";
import { keyText } from "./hotkeyBindings";
import { labsOn, LABS_NAME } from "./labs";
import { enterClassicPage, enterDeskLayout } from "./layoutStore";
import { toast } from "./toast";

/** Runs a mode, focus or drawer action of the catalogue; false when `id` is none of them. */
export function runDeskAction(id: string): boolean {
  const what = deskActionOf(id);
  if (!what) return false;
  if ("mode" in what) {
    enterDeskMode(what.mode);
    return true;
  }
  if (currentDesk().shell !== "modes") {
    // the classic desk has no grid to slide a panel over and no focus mode: the key says where they are
    const key = keyText("mode_trading");
    toast(`This is part of the new desk${key ? `: ${key} opens it` : ""}`, "info");
    return true;
  }
  if ("focus" in what) {
    const on = !deskFocus.get();
    if (on && currentDesk().mode !== "trading") enterDeskMode("trading");
    deskDrawer.set(null);
    deskFocus.set(on);
    return true;
  }
  const drawer = DRAWERS.find((entry) => entry.id === what.drawer);
  if (drawer?.labs && !labsOn()) {
    toast(`${drawer.label} is a Labs module: switch on ${LABS_NAME} in Setup -> Workspace`, "info");
    return true;
  }
  toggleDrawer(what.drawer);
  return true;
}

/** Puts TRADING on a layout that comes with the desk. */
export function applyDeskLayout(id: DeskLayout): void {
  deskFocus.set(false);
  enterDeskLayout(id);
  if (currentDesk().shell !== "modes" || currentDesk().mode !== "trading") saveDesk({ shell: "modes", mode: "trading" });
}

/** The desk of v1.2.3: its header, its main tabs and its bar of layouts, on the fixed page. A mode key brings the new desk back. */
export function enterClassicDesk(): void {
  deskFocus.set(false);
  deskDrawer.set(null);
  // the desk first, then its page: while the new desk is still the one on screen, a fixed page is taken for a start that needs TRADING's
  // layout (App.tsx), and the classic desk would open on the new desk's panels
  saveDesk({ shell: "classic" });
  enterClassicPage();
  const key = keyText("mode_trading");
  toast(`Classic desk of 1.2.3${key ? `. ${key} brings the new desk back` : ""}`, "info");
}

export function setDeskDensity(density: Density): void {
  saveDensity(density);
}
