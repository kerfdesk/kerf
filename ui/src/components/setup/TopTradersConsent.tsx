// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one confirm of "Top traders": it names the host the desk will contact (stats-data.hyperliquid.xyz), says that the file is Hyperliquid's own but not part of
// their documented API, what is sent (a plain GET, nothing about the person), what it costs (40 request weight a minute out of 1,200) and that it can be switched
// off at any time. Opened from the Top view of X-Ray, from Setup, Feeds & MCP and from the chart's Top button. Nothing is requested before the person presses
// the confirm: the switch is turned on by `setTopSwitch(true, true)` in `enable`, and by nothing else. Esc and Cancel close it with nothing changed. Switching off
// is one click elsewhere and asks nothing.

import { useRef, useState } from "react";
import { toast } from "../../toast";
import { CONSENT_ENABLE, CONSENT_POINTS, CONSENT_TITLE, TOP_HOST, changeToast } from "../../topTraders";
import { setTopSwitch } from "../../topTradersStore";
import { ActionButton, ErrorLine, Modal } from "../ui";

export interface TopTradersConsentProps {
  open: boolean;
  onClose: () => void;
  /** called after the desk confirmed that Top traders is on */
  onEnabled?: () => void;
}

export function TopTradersConsent(props: TopTradersConsentProps) {
  if (!props.open) return null;
  return <ConsentDialog onClose={props.onClose} onEnabled={props.onEnabled} />;
}

function ConsentDialog(props: { onClose: () => void; onEnabled?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cancel = useRef<HTMLButtonElement>(null);

  // the press is locked by ActionButton (a second press sends nothing); `busy` only keeps Esc and the veil from closing the dialog while the request is on its way
  const enable = async () => {
    setBusy(true);
    setError("");
    try {
      await setTopSwitch(true, true);
      toast(changeToast(true), "ok");
      props.onEnabled?.();
      props.onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={CONSENT_TITLE}
      width={500}
      layer="z-[70]"
      onClose={props.onClose}
      busy={busy}
      initialFocus={cancel}
      guardEnter
      closeText={false}
      data={{ "top-traders-consent": "" }}
      footer={
        <>
          <button ref={cancel} type="button" className="btn" disabled={busy} onClick={props.onClose}>
            Cancel
          </button>
          <ActionButton className="btn-lime px-5 text-read" data={{ "consent-enable": "" }} onClick={enable} onError={setError} busyLabel="Switching on…">
            {CONSENT_ENABLE}
          </ActionButton>
        </>
      }
    >
      <div className="space-y-2.5 leading-relaxed">
        {CONSENT_POINTS.map((point) => (
          <p key={point}>{point}</p>
        ))}
        <p className="num text-read text-fg-dim" data-consent-hosts>
          Host: {TOP_HOST}
        </p>
        <ErrorLine message={error} />
      </div>
    </Modal>
  );
}
