// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { StrictMode, type ReactNode } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";

/** Brings a page to life. The built HTML already holds its text (site-build.ts), so React takes that over; on the dev server the root is empty. */
export function mountPage(page: ReactNode): void {
  const root = document.getElementById("root");
  if (!root) return;
  const app = <StrictMode>{page}</StrictMode>;
  if (root.firstElementChild) hydrateRoot(root, app);
  else createRoot(root).render(app);
}
