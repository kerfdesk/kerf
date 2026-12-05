// Whether the Connect Wallet wizard (src/components/wizard/ConnectWizard.tsx) is open, and on which step. The wizard is opened
// from several places that know nothing of each other (the first start, the header's wallet chip, Setup, the palette), so the
// one fact lives here: whoever wants it calls `openConnectWizard`, the host mounted in App.tsx draws it.

import { createCell } from "./prefs";

/** `mode`: choose Paper or a wallet; `address`: paste the public address; `approve`: approve the trade-only agent. */
export type WizardStep = "mode" | "address" | "approve";

export interface WizardState {
  open: boolean;
  /** the step the wizard opens on; the wizard itself moves on from there */
  step: WizardStep;
}

export const wizardCell = createCell<WizardState>({ open: false, step: "mode" });

/** Opens the wizard. Without a step it opens on the first one that is not done (the wizard decides: see `firstOpenStep` there). */
export function openConnectWizard(step?: WizardStep): void {
  wizardCell.set({ open: true, step: step ?? "mode" });
}

export function closeConnectWizard(): void {
  if (wizardCell.get().open) wizardCell.set({ ...wizardCell.get(), open: false });
}

export const useConnectWizard = (): WizardState => wizardCell.use();
