// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Keep Awake in the page: the switch of Setup and of Desk Health (a failure to keep the computer awake comes into the bar as an amber chip,
// header/health.ts). What they say comes from `state.keep_awake` (src/keepAwake.ts).

import { useState } from "react";
import { cx } from "../format";
import { AWAKE_HINT, AWAKE_SCREEN_HINT, awakeSetting } from "../keepAwake";
import { post, useStore } from "../store";
import { toastError } from "../toast";
import type { KeepAwake } from "../types";
import { Toggle } from "./ui";

/** Switches Keep Awake; `display` keeps the screen on too. The state push carries the answer back. */
export async function setKeepAwake(on: boolean, display?: boolean): Promise<void> {
  try {
    await post<KeepAwake>("/api/keep-awake", display === undefined ? { on } : { on, display });
  } catch (error) {
    toastError("Keep Awake not changed", error);
  }
}

/** Setup's switch, and the one for the screen under it. */
export function KeepAwakeSetting() {
  const awake = useStore((s) => s.state?.keep_awake);
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const [busy, setBusy] = useState(false);
  const setting = awakeSetting(awake, sandbox);
  const change = async (on: boolean, display?: boolean) => {
    setBusy(true);
    await setKeepAwake(on, display);
    setBusy(false);
  };
  return (
    <div className="space-y-1.5 rounded-card border border-ink-700 bg-ink-800 px-4 py-3.5 shadow-[0_1px_2px_rgba(var(--k-shadow),0.4)]" data-setting-card data-keep-awake data-keep-awake-state={setting.disabled ? "unavailable" : setting.checked ? "on" : "off"}>
      <Toggle checked={setting.checked} disabled={setting.disabled || busy} onChange={(on) => void change(on)} label={`Keep this computer awake while KERF runs: ${setting.checked ? "On" : "Off"}`} hint={setting.note} title={AWAKE_HINT} />
      <div className={cx("pl-9", !setting.checked && "opacity-60")}>
        <Toggle checked={setting.displayChecked} disabled={setting.disabled || busy || !setting.checked} onChange={(display) => void change(true, display)} label="Keep the screen on too" hint={setting.disabled ? "" : "needs Keep Awake on"} title={AWAKE_SCREEN_HINT} />
      </div>
    </div>
  );
}
