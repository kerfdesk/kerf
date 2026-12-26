// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The lockdown of the browser sandbox (the website's /demo and `npm run build:sandbox`): it is an isolated simulation with no way out to
// the network, so everything that would take it to a real wallet or to real LIVE trading shows one modal instead - "download the
// local KERF" - and does nothing else. The sandbox knows itself by what its core says: `hello.sandbox` (the real desk never sets it,
// and the tests that make the page behave like a real desk turn it off the same way). Nothing here reads a wallet extension.

import { createCell } from "./prefs";
import { getSnapshot } from "./store";
import type { Hello } from "./types";

/** What the modal says, whole: the one sentence of the lockdown. */
export const DEMO_LOCK_TEXT = "This is an isolated browser simulation with no way out to the network. To connect a wallet and trade on Hyperliquid Mainnet, download the local KERF.";

/** The hover text of the header's LIVE switch in the sandbox. */
export const SANDBOX_LIVE_TITLE = "Live is not available in this simulation: it has no way out to the network. Download KERF to trade on Hyperliquid";

/** Why the modal was opened: the wallet, LIVE (the switch, the unlock, the palette) or something else that needs the real desk. */
export type DemoLockWhy = "wallet" | "live" | "unlock";

/** The reason of the modal that is open now, or null. */
export const demoLock = createCell<DemoLockWhy | null>(null);

/** The page is the sandbox: its core says so. Before the core's hello nothing is known and the answer is no. */
export function inSandbox(hello: Pick<Hello, "sandbox"> | null | undefined = getSnapshot().hello): boolean {
  return hello?.sandbox === true;
}

/**
 * Called first by every control that would connect a wallet or go LIVE. In the sandbox it opens the modal and answers true (the caller
 * stops); on a real desk it does nothing and answers false.
 */
export function blockInSandbox(why: DemoLockWhy): boolean {
  if (!inSandbox()) return false;
  demoLock.set(why);
  return true;
}

/** Where the local KERF is downloaded: the releases page of the repository the core names (the website's own download link points at the same page). */
export function downloadUrl(hello: Pick<Hello, "zero_trust"> | null | undefined = getSnapshot().hello): string {
  const repo = hello?.zero_trust?.repo_url?.replace(/\/+$/, "") || "https://github.com/kerfdesk/kerf";
  return `${repo}/releases/latest`;
}
