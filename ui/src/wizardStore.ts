// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Whether the Connect wallet wizard (src/components/wizard/ConnectWizard.tsx) is open, and on which step. The wizard is opened
// from several places that know nothing of each other (the first start, the header's wallet chip, Setup, the palette), so the
// one fact lives here: whoever wants it calls `openConnectWizard`, the host mounted in App.tsx draws it.

import { createCell } from "./prefs";

/**
 * `mode`: choose Paper or a wallet; `address`: the account, taken from the wallet or pasted; `approve`: approve the trade-only agent; `live`: the last check before mainnet LIVE (two ticks and the
 * word LIVE), which a desk that is connected already and only goes PAPER -> LIVE opens on directly.
 */
export type WizardStep = "mode" | "address" | "approve" | "live";

export interface WizardState {
  open: boolean;
  /** the step the wizard opens on; the wizard itself moves on from there */
  step: WizardStep;
  /** the last check: switch to LIVE in the same call (the way in from the top bar and the palette); false opens the mainnet lock alone and leaves the desk in PAPER (Setup's Advanced switch) */
  goLive: boolean;
}

export const wizardCell = createCell<WizardState>({ open: false, step: "mode", goLive: true });

/** Opens the wizard. Without a step it opens on the first one that is not done (the wizard decides: see `firstOpenStep` there). */
export function openConnectWizard(step?: WizardStep, options?: { goLive?: boolean }): void {
  wizardCell.set({ open: true, step: step ?? "mode", goLive: options?.goLive ?? true });
}

export function closeConnectWizard(): void {
  if (wizardCell.get().open) wizardCell.set({ ...wizardCell.get(), open: false });
}

export const useConnectWizard = (): WizardState => wizardCell.use();
