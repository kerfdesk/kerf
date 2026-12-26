// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The top bar of the desk, in three islands with air between them (v1.2.1):
//   LEFT    the logo and the one mode switch, PAPER | LIVE · MAINNET (the network is part of the mode's name; its menu is on the switch);
//   CENTRE  the connection (a dot and the ping), the account (`Connect wallet` until there is one; the agent wallet's state lives in it) and
//           the position status (`Flat`, or `Net +$1,240`);
//   RIGHT   the readouts that need the user's eye as chips, CANCEL ALL and FLATTEN ALL (never shortened, hidden or moved), and the tools as
//           icon buttons: Search, Desk Health, Setup, Help, Quit.
// What the old bar showed all the time (the dead man's switch, Crash Mode, the API budget, the recorder, the fee savings, sound, the Tilt Guard,
// Keep Awake, the bots) is in the Desk Health & Guardrails popover, and comes back into the bar as a chip only while it is active or needs
// attention (header/health.ts). At 1280 px the bar fits in one row with room to spare; headerFit.ts keeps it that way at any width.

import { useRef, type ReactNode } from "react";
import { cx } from "../format";
import { useHeaderFit } from "../headerFit";
import { useBindings, useKeyTip } from "../hotkeyBindings";
import { paletteButtonLabel } from "../keyTitles";
import { dmsRequirementText } from "../notices";
import { useStore } from "../store";
import { BotsChip } from "./BotsChip";
import { DesksChip, ReferenceBadge, StrategiesChip } from "./DeskChips";
import { AccountSelector } from "./header/AccountSelector";
import { ConnectionStatus } from "./header/ConnectionStatus";
import { DeskHealth } from "./header/DeskHealth";
import { HealthChips } from "./header/HealthChips";
import { GearIcon, HelpIcon, PowerIcon, SearchIcon } from "./header/icons";
import { ModeSwitch } from "./header/ModeSwitch";
import { WeekendStatus } from "./header/WeekendStatus";
import { scorecardOpen } from "./Scorecard";
import { useHealth } from "./header/useHealth";
import { usePopover } from "./header/usePopover";
import { useModeFacts } from "./ModeNotice";
import { KerfLogo } from "./KerfLogo";
import { AutoConfirmChip } from "./ProposalsChip";
import { ShareChip } from "./ShareMode";
import { KillSwitches, PositionStatus } from "./RiskControls";

export { DMS_WARNING } from "./header/dms";
export { postSession, type SessionRequest } from "../deskActions";

function Divider() {
  return <div className="h-5 w-px shrink-0 bg-line-strong" aria-hidden="true" />;
}

/** An icon button of the right island: a name for the screen reader and the tooltip, the key where there is one. */
function IconButton(props: { label: string; title: string; onClick: () => void; children: ReactNode; className?: string; wide?: boolean; data?: Record<string, string> }) {
  return (
    <button type="button" aria-label={props.label} title={props.title} onClick={props.onClick} className={cx("btn btn-ghost shrink-0 text-fg-dim hover:text-fg", props.wide ? "gap-1.5 px-2.5" : "w-8 !px-0", props.className)} {...props.data}>
      {props.children}
    </button>
  );
}

export function TopBar(props: { onSetup: () => void; onHotkeys: () => void; onSearch: () => void; onQuit: () => void }) {
  const paletteKey = useKeyTip("palette");
  const bindings = useBindings();
  const hello = useStore((s) => s.hello);
  const execHotkeys = useStore((s) => s.execHotkeys);
  const dmsRequirement = useStore((s) => s.state?.dms.requirement);
  // the mode as the desk says it (`mode` of `hello`, `exec_mode` for an older core)
  const { facts: modeNow } = useModeFacts();
  const mode = modeNow?.mode ?? hello?.exec_mode ?? null;
  const live = mode === "live";
  // the bar keeps the first level of compactness at which nothing overflows and no readout is cut
  const bar = useRef<HTMLElement>(null);
  useHeaderFit(bar);
  const health = useHealth();
  const healthPop = usePopover();
  const openHealth = () => {
    scorecardOpen.set(false);
    healthPop.setOpen(true);
  };

  return (
    // LIVE is never quiet: the bar's lower edge turns amber while real orders can go out
    <header ref={bar} data-mode={mode ?? undefined} className={cx("hdr flex h-12 shrink-0 items-center gap-1.5 border-b bg-ink-850 px-2.5", live ? "border-amber/60" : "border-line")}>
      <div data-island="left" className="flex shrink-0 items-center gap-3">
        <KerfLogo />
        <ModeSwitch onSetup={props.onSetup} />
        <AutoConfirmChip />
        <ShareChip />
      </div>
      <div className="min-w-0 flex-1" aria-hidden="true" />

      <div data-island="centre" className="flex h-8 shrink-0 items-center gap-3 rounded-ctl border border-line bg-ink-900 px-2.5">
        <ConnectionStatus />
        <Divider />
        <AccountSelector onSetup={props.onSetup} />
        <Divider />
        <PositionStatus />
      </div>
      <div className="min-w-0 flex-1" aria-hidden="true" />

      <div data-island="right" className="flex shrink-0 items-center gap-3">
        <div className="flex shrink-0 items-center gap-1.5" data-chips>
          <WeekendStatus />
          <HealthChips chips={health.chips} onSetup={props.onSetup} onOpenHealth={openHealth} />
          <BotsChip />
          <DesksChip />
          <StrategiesChip />
          <ReferenceBadge />
        </div>
        <KillSwitches />
        <Divider />
        <div className="flex shrink-0 items-center gap-0.5">
          <IconButton label="Search" title={`Search markets and commands${paletteKey}`} onClick={props.onSearch} wide className="border-line-strong">
            <SearchIcon size={15} />
            <span className="hdr-from-1800 num text-read normal-case tracking-normal text-fg-dim" data-palette-key>
              {paletteButtonLabel(bindings)}
            </span>
          </IconButton>
          <DeskHealth health={health} pop={healthPop} onSetup={props.onSetup} />
          <IconButton label="Setup" title="Setup: accounts, risk, hotkeys, feeds" onClick={props.onSetup} wide data={{ "data-setup-button": "" }}>
            <GearIcon size={15} />
            {/* the tightest level of the bar keeps the gear alone: the name stays for the screen reader and the tooltip */}
            <span className="fit-gone-2 text-read font-semibold uppercase tracking-[0.06em]">Setup</span>
          </IconButton>
          <IconButton label="Help and hotkeys" title={`Keyboard shortcuts (press ?) · execution hotkeys ${execHotkeys ? "On" : "Off"}`} onClick={props.onHotkeys}>
            <HelpIcon size={16} />
          </IconButton>
          <IconButton label="Quit engine" title={`Quit engine: cancel KERF's working orders, disarm the Dead Man's Switch and close. Exchange stop-losses stay on Hyperliquid. ${dmsRequirementText(dmsRequirement)}`} onClick={props.onQuit} className="hover:!text-ask" data={{ "data-quit-button": "" }}>
            <PowerIcon size={15} />
          </IconButton>
        </div>
      </div>
    </header>
  );
}
