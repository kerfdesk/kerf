// Mounts the real desk (../App) on the simulated core. The first import installs the transport:
// it has to stay first, ahead of the App and its store.
import { sandbox } from "./install.ts";
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import App from "../App";
import { installClientErrorRing } from "../diagnostics.ts";

export { sandbox };

/** `frame` may put page furniture around the desk (the website's sandbox strip). */
export function mountSandbox(root: HTMLElement, frame: (desk: ReactNode) => ReactNode = (desk) => desk) {
  // the last client errors and warnings for the bug report (src/diagnostics.ts); what the console prints is unchanged
  installClientErrorRing();
  createRoot(root).render(<StrictMode>{frame(<App />)}</StrictMode>);
}
