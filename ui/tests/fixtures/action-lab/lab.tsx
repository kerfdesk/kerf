// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A page of the action test (tests/v123-action-once.test.mjs), not part of the product: the buttons that send a request (ActionButton, ConfirmButton) and the dialog that
// confirms one (ConfirmModal), each on its own, with a request that is answered only when the test lets it go, and a count of the requests that were started.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import "../../../src/index.css";
import { ConfirmModal } from "../../../src/components/header/Modal";
import { ActionButton, ConfirmButton } from "../../../src/components/ui";

type Lab = { calls: Record<string, number>; held: Record<string, Array<(ok: boolean) => void>>; errors: string[]; closed: number };
const lab: Lab = { calls: {}, held: {}, errors: [], closed: 0 };
(window as unknown as { __lab: Lab }).__lab = lab;

/** a request that is on its way until the test answers it (true: it went through, false: the core refused it) */
function request(name: string): Promise<void> {
  lab.calls[name] = (lab.calls[name] ?? 0) + 1;
  return new Promise<void>((resolve, reject) => {
    (lab.held[name] ??= []).push((ok) => (ok ? resolve() : reject(new Error("the core refused it"))));
  });
}

function Lab() {
  const [dialog, setDialog] = useState(false);
  return (
    <div style={{ padding: 40, display: "flex", gap: 16, alignItems: "center" }} className="text-fg">
      <ActionButton className="btn-strong px-3" busyLabel="Sending…" onError={(message) => lab.errors.push(message)} onClick={() => request("action")} id="lab-action">
        Send
      </ActionButton>
      <ConfirmButton className="btn-sell px-3" confirmLabel="Confirm?" busyLabel="Working…" onError={(message) => lab.errors.push(message)} onConfirm={() => request("confirm")}>
        Close it
      </ConfirmButton>
      <button type="button" className="btn px-3" data-lab-open onClick={() => setDialog(true)}>
        Open the dialog
      </button>
      {dialog && (
        <ConfirmModal title="Close it" confirmLabel="Close it now" danger killSwitches={false} dataAttr="data-lab-dialog" confirmData="data-lab-confirm" onConfirm={() => request("modal")} onClose={() => (lab.closed++, setDialog(false))}>
          <p>The dialog's own button.</p>
        </ConfirmModal>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Lab />);
