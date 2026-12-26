// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Whale Dossier of a wallet clicked on the chart (a whale bubble): the same card X-Ray opens in its own panel
// (components/WalletDossier.tsx), here in a window of its own over the corner of the page, so the chart keeps its room. Esc
// or the way back closes it; a wallet clicked inside it opens that one in its place.

import { createPortal } from "react-dom";
import { WalletDossier } from "./WalletDossier";

export function WhaleCard(props: { address: string; coin: string; onClose: () => void; onOpen: (address: string) => void }) {
  return createPortal(
    // not marked as an overlay: the dossier closes on Esc before the desk's keys, and only while no dialog is open
    <div data-whale-card={props.address} className="fixed bottom-10 right-3 z-[55] h-[460px] max-h-[78vh] w-[390px] max-w-[96vw] overflow-hidden rounded-card border border-line-strong bg-panel shadow-[0_24px_64px_rgba(var(--k-shadow),0.65)]">
      <WalletDossier key={props.address.toLowerCase()} address={props.address} coin={props.coin} back="Chart" onClose={props.onClose} onOpen={props.onOpen} />
    </div>,
    document.body,
  );
}
