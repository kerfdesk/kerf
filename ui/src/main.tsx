// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { installClientErrorRing } from "./diagnostics.ts";
import { fontsReady } from "./fontsReady.ts";
import { watchInputMode } from "./inputMode.ts";
import { loadTheme } from "./theme/themeApi.ts";
import "./index.css";

// the last client errors and warnings for the bug report (src/diagnostics.ts); what the console prints is unchanged
installClientErrorRing();
// the ring of the focus is for the keyboard alone
watchInputMode();

// A desk starts in its own look: the theme (kerf-theme.toml) is asked for before the first paint, so there is no flash of the default. A core that does
// not answer in time, or has no theme file, starts the page in the default look, and the theme message after the hello still applies a late one.
const THEME_WAIT_MS = 500;

// The root is made here, at once, and only the first render waits for the theme: a page that has no root to mount on fails as an uncaught error of
// the window, with its file, line and column, which the report's error ring records (diagnostics-dist-trace). Inside the async function below it
// would be a rejected promise nobody reads.
const root = createRoot(document.getElementById("root")!);

async function start() {
  // the shipped fonts (src/fonts.css) are in the page before the first render too: no fallback text to swap, no canvas drawn in the wrong face
  await Promise.all([Promise.race([loadTheme(), new Promise((resolve) => setTimeout(resolve, THEME_WAIT_MS))]), fontsReady()]);
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start();
