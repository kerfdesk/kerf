// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Risk & Execution: Crash Mode. The desk measures the rate of market data and, when it surges, repaints its secondary
// panels slower and leaves the chart's heavy effects out (src/crashMode.ts); orders and the emergency buttons are never
// slowed. Auto is the default; "Always off" keeps the screen exactly as it is whatever the market does. The choice is the
// core's (`POST /api/crash-mode`), kept across restarts.

import { useState } from "react";
import { explainError } from "../../errors";
import { CRASH_HELP, applyCoreCrash, useCrashMode } from "../../crashMode";
import { post } from "../../store";
import type { CrashModeView } from "../../types";
import { Segmented } from "../ui";
import { Block, Note, StateWord, type TabProps } from "./shared";

export function CrashBlock(props: TabProps) {
  const crash = useCrashMode();
  const [busy, setBusy] = useState(false);
  const choose = (mode: "auto" | "off") => {
    if (mode === crash.override || busy) return;
    setBusy(true);
    post<CrashModeView>("/api/crash-mode", { mode })
      .then((view) => {
        applyCoreCrash(view);
        props.onError("");
      })
      .catch((error) => props.onError(`Crash Mode: ${explainError(error)}`))
      .finally(() => setBusy(false));
  };
  return (
    <Block
      id="crash-mode"
      title="Crash Mode"
      hint="When market data surges, the secondary panels repaint slower. Orders are never slowed."
      aside={
        <>
          {/* the switch already says Auto or Always off: the word beside it is only for the one thing it does not say, that the mode is on now */}
          {crash.on && (
            <StateWord on warn>
              On now
            </StateWord>
          )}
          <div className="w-[190px]" data-crash-choice={crash.override}>
            <Segmented<"auto" | "off">
              small
              value={crash.override}
              onChange={choose}
              options={[
                { value: "auto", label: "Auto", title: "the desk decides from the rate of market data and from its own frame time (the default)" },
                { value: "off", label: "Always off", title: "never slow anything, whatever the market does" },
              ]}
            />
          </div>
        </>
      }
      details={
        <>
          <Note>{CRASH_HELP}</Note>
          <Note>
            {crash.baseline > 0 ? `KERF reads ${Math.round(crash.rate)} market events a second now against a calm of ${Math.round(crash.baseline)}; the mode starts at ${Math.round(crash.enterAt)} (several times the calm, and never below a floor) and ends after the storm stayed away for seconds, so it does not flap. ` : "KERF has not measured a calm rate yet (it learns it in the first 20 s). "}
            The page also starts it when its own frames stay slow for a few seconds.
          </Note>
        </>
      }
    />
  );
}
