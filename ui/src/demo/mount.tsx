// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Mounts the real desk (../App) on the simulated core. The first import installs the transport:
// it has to stay first, ahead of the App and its store.
import { sandbox } from "./install.ts";
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import App from "../App";
import { installClientErrorRing } from "../diagnostics.ts";
import { fontsReady } from "../fontsReady.ts";
import { watchInputMode } from "../inputMode.ts";

export { sandbox };

/** `frame` may put page furniture around the desk (the website's sandbox strip). */
export function mountSandbox(root: HTMLElement, frame: (desk: ReactNode) => ReactNode = (desk) => desk) {
  // the last client errors and warnings for the bug report (src/diagnostics.ts); what the console prints is unchanged
  installClientErrorRing();
  watchInputMode();
  const mounted = createRoot(root);
  // the fonts the desk ships (src/fonts.css) are in the page before the first render: no fallback text to swap, no canvas drawn in the wrong face
  void fontsReady().then(() => mounted.render(<StrictMode>{frame(<App />)}</StrictMode>));
}
