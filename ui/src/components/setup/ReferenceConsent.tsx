// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The consent dialog of "Enable Read-Only Market Feeds": one short honest statement, Enable and Cancel. Opened from
// FEEDS & MCP and from the Ghost button of the chart. It is self-contained: Enable asks the core itself
// (`setReferenceFeeds(true, true)`, the consent is this click), says how it went - on at once, or saved for the next
// start - and calls `onEnabled` once the feeds are on. Esc and Cancel close it with nothing changed.

import { useRef, useState } from "react";
import { explainError } from "../../errors";
import { useReferenceFeeds, setReferenceFeeds, type ReferenceFeedsView } from "../../referenceFeeds";
import { CONSENT_ENABLE, CONSENT_POINTS, CONSENT_TITLE, DEFAULT_FEED_HOSTS, changeToast } from "../../referenceFeedsText";
import { toast } from "../../toast";
import { ErrorLine, Modal } from "../ui";
import { MAIN_BUTTON } from "./shared";

export interface ReferenceConsentProps {
  open: boolean;
  onClose: () => void;
  /** called after the core confirmed the feeds are on */
  onEnabled?: () => void;
}

export function ReferenceConsent(props: ReferenceConsentProps) {
  if (!props.open) return null;
  return <ConsentDialog onClose={props.onClose} onEnabled={props.onEnabled} />;
}

function ConsentDialog(props: { onClose: () => void; onEnabled?: () => void }) {
  const view = useReferenceFeeds();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** the core saved the choice for the next start instead of applying it: said here, and the dialog stays until it is read */
  const [saved, setSaved] = useState<ReferenceFeedsView | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  const enable = async () => {
    setBusy(true);
    setError("");
    try {
      const answer = await setReferenceFeeds(true, true);
      toast(changeToast(answer, true), "ok");
      if (answer.restart_required) {
        setSaved(answer);
        setBusy(false);
        return;
      }
      props.onEnabled?.();
      props.onClose();
    } catch (failed) {
      setError(explainError(failed));
      setBusy(false);
    }
  };

  const hosts = (view?.hosts.length ? view.hosts : DEFAULT_FEED_HOSTS).join(", ");
  return (
    <Modal
      title={CONSENT_TITLE}
      width={480}
      layer="z-[70]"
      onClose={props.onClose}
      busy={busy}
      initialFocus={cancel}
      guardEnter
      closeText={false}
      data={{ "reference-consent": "" }}
      footer={
        saved ? (
          <button ref={cancel} type="button" className="btn" onClick={props.onClose}>
            Close
          </button>
        ) : (
          <>
            <button ref={cancel} type="button" className="btn" disabled={busy} onClick={props.onClose}>
              Cancel
            </button>
            <button type="button" className={MAIN_BUTTON} disabled={busy} data-consent-enable onClick={() => void enable()}>
              {busy ? "Enabling…" : CONSENT_ENABLE}
            </button>
          </>
        )
      }
    >
      <div className="space-y-2.5 leading-relaxed">
        {saved ? (
          <p className="text-fg" data-consent-saved>
            Saved. The desk could not start the feeds while it runs, so they begin the next time KERF starts. Until then nothing is read from other venues.
          </p>
        ) : (
          <>
            {CONSENT_POINTS.map((point) => (
              <p key={point}>{point}</p>
            ))}
            <p className="num text-read text-fg-dim" data-consent-hosts>
              Hosts: {hosts}
            </p>
          </>
        )}
        <ErrorLine message={error} />
      </div>
    </Modal>
  );
}
