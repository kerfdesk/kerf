// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The one bar of the desk, the same on every screen (v1.3.1): the mark, the four modes (Bots with the number of bots), then at the right the search
// (the command palette), the day's result (its hint has the fees and what resting saved), the account, the Paper / Live chip with its network, Cancel all and Flatten all, the gear of
// Setup and the menu (Setup, the hotkey list, Report bug, Copy diagnostics, Download, Quit). It is a surface with a line, as the panels are; on a LIVE desk
// the line and the chip are lime and nothing else changes. The chips of the guards, the bots and the desks and the link come in only while they have
// something to say. The market and the layout are over the panels of Trading (MarketStrip.tsx); Tilt Guard and the reference prices are in the
// status line at the foot (StatusLine.tsx). The sandbox says what it is in one thin line under the bar. The classic desk keeps the header of v1.2.3 (TopBar.tsx).

import { useEffect, useRef, useState } from "react";
import { DESK_FIT_MAX, useHeaderFit } from "../../headerFit";
import { copyDiagnostics } from "../../deskActions";
import { DESK_MODES, enterDeskMode, useDesk, type DeskMode } from "../../deskShell";
import { downloadUrl } from "../../demoLock";
import { useBugReportUrl } from "../ReportBugButton";
import { openExternal } from "../../external";
import { startTour } from "../../deskGuide";
import { cx, fmtSignedUsd } from "../../format";
import { useKeyTip } from "../../hotkeyBindings";
import { shareHidesAmounts } from "../../shareMode";
import { useStore } from "../../store";
import { useInsideWindow } from "../../placeMenu";
import { useTilt } from "../../tiltStore";
import { dayStartLabel, todayFeesText, todaySavedText } from "../../today";
import { paperDayHint, youngerThanTheDay } from "../../paperFresh";
import { deskClock, deskZoneName } from "../../deskTime";
import { toastError } from "../../toast";
import { BotsChip } from "../BotsChip";
import { DesksChip, StrategiesChip } from "../DeskChips";
import { useModeFacts } from "../ModeNotice";
import { AutoConfirmChip } from "../ProposalsChip";
import { KillSwitches } from "../RiskControls";
import { ShareChip } from "../ShareMode";
import { AccountSelector } from "../header/AccountSelector";
import { ConnectionStatus } from "../header/ConnectionStatus";
import { healthAsk } from "./LinkStrip";
import { DeskHealth } from "../header/DeskHealth";
import { HealthChips } from "../header/HealthChips";
import { ModeSwitch } from "../header/ModeSwitch";
import { CONNECT_SERVER } from "../../connectServer";
import { ServerMark } from "../ConnectServer";
import { WeekendStatus } from "../header/WeekendStatus";
import { useHealth } from "../header/useHealth";
import { usePopover, walkMenu } from "../header/usePopover";
import { GroupHead, Icon, IconTile, Kbd, LinkOut, Row, Rows, type IconName, type RowProps } from "../Rows";
import { Modal } from "../ui";
import { BrandMark } from "../trading/BrandMark";
import { useBotCount } from "../trading/useBotCount";
import { TabLabel } from "../TabLabel";
import { openEarns } from "../HowKerfEarns";
import { BarHints } from "./BarHints";
import { useTodayCosts, useTodayReview } from "./TodayCounter";

/** A mode of the bar: the one open is white with a lime line at the foot of the bar, the others are quiet words. Bots carries the number of bots connected. */
function ModeTab(props: {
  id: DeskMode;
  label: string;
  action: string;
  what: string;
  on: boolean;
  count?: number | null;
}) {
  const key = useKeyTip(props.action);
  return (
    <button
      type="button"
      role="tab"
      aria-selected={props.on}
      data-desk-mode={props.id}
      title={`${props.what}${key}`}
      // the padding is the window's width's (`.deskbar-mode` in index.css), never the bar's level: a mode is where it was on every mode
      className={cx(
        "deskbar-mode inline-flex h-full cursor-pointer select-none items-center whitespace-nowrap font-sans text-value transition-colors focus-visible:-outline-offset-2",
        props.on
          ? "deskbar-mode-on font-semibold text-fg-strong"
          : "font-medium text-fg-dim hover:text-fg",
      )}
      onClick={() => enterDeskMode(props.id)}
    >
      <TabLabel text={props.label} />
      {props.count != null && props.count > 0 && (
        <span
          className="num ml-1.5 text-caption font-medium text-fg-faint"
          data-desk-mode-count
        >
          {props.count}
        </span>
      )}
    </button>
  );
}

/**
 * The day's result of the account, as Tilt Guard counts the day (realized, after fees). Share mode hides it. Its hint (BarHints.tsx) carries
 * what the day cost in fees and what resting saved against taking: the bar has one figure of the day (owner 21.12).
 */
function DayResult() {
  const tilt = useTilt();
  const desk = useDesk();
  // the figure and its costs are of one day: the one Tilt Guard counts, whatever hour Review, Cost begins its own at
  const startH = tilt?.config.day_start_utc_hour ?? desk.dayStartH;
  const today = useTodayCosts(startH);
  const review = useTodayReview(startH);
  if (!tilt || shareHidesAmounts()) return null;
  const net = tilt.day.net_usd;
  // a PAPER account that began after the day did: the figure is that account's, and the day's costs and closed trades (of every account of the
  // day) are not beside it
  const fresh = youngerThanTheDay(tilt) && tilt.account ? tilt.account : null;
  return (
    <span
      className="flex shrink-0 items-baseline gap-1.5 whitespace-nowrap text-read"
      data-desk-day
      data-desk-day-since={fresh ? fresh.since_ms : undefined}
      data-hint-day={fresh ? paperDayHint(fresh, (ms) => `${deskClock(ms).slice(0, 5)} ${deskZoneName(ms)}`) : `What you made since ${dayStartLabel(startH)}, after fees. Review has the same day in full.`}
      data-hint-closed={!fresh && review.today ? String(review.today.closed) : undefined}
      data-hint-funding={!fresh && review.today && Math.abs(review.today.funding_usd) >= 0.005 ? fmtSignedUsd(review.today.funding_usd) : undefined}
      onPointerEnter={review.ask}
      onFocus={review.ask}
      data-hint-fees={!fresh && today ? todayFeesText(today) : undefined}
      data-hint-saved={!fresh && today ? todaySavedText(today) : undefined}
      tabIndex={0}
    >
      <span className="text-fg-dim">Today</span>
      <span
        className={cx(
          "num font-medium",
          net > 0.004 ? "text-bid" : net < -0.004 ? "text-ask" : "text-fg-dim",
        )}
      >
        {fmtSignedUsd(net)}
      </span>
    </span>
  );
}

/** The way to the command palette, on every screen (owner 23.12): a button that looks like the field it opens. On a narrow window, and in a bar short of room, its sign alone. */
function SearchButton(props: { onSearch: () => void }) {
  const key = useKeyTip("palette");
  return (
    <button type="button" aria-label="Search" aria-haspopup="dialog" title={`Search a market, a setting or a command${key}`} data-desk-search className="deskbar-search" onClick={props.onSearch}>
      <Icon name="search" size={14} />
      <span className="deskbar-search-word">Search</span>
      <span className="deskbar-search-word">
        <MenuKey tip={key} />
      </span>
    </button>
  );
}

/** Setup in sight on every screen (owner 20.12): a gear of 36x36 left of the menu; pressed while Setup is open. The menu keeps its own Setup. */
function SetupGear(props: { open: boolean; onSetup: () => void }) {
  const key = useKeyTip("open_setup");
  return (
    <button
      type="button"
      aria-label="Setup"
      aria-pressed={props.open}
      title={`Setup${key}`}
      data-setup-gear={props.open ? "open" : "closed"}
      // the owner's 36 x 36 (20.12) whatever the density: a square icon button of the scale, its size set here
      className={cx("btn btn-ghost btn-icon shrink-0", props.open ? "text-fg-strong" : "text-fg-dim hover:text-fg")}
      style={{ width: 36, minHeight: 36, height: 36 }}
      onClick={props.onSetup}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="3.2" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.1-1.56 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34H9a1.7 1.7 0 0 0 1-1.56V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V9a1.7 1.7 0 0 0 1.56 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1z" />
      </svg>
    </button>
  );
}

/** A row of the menu. */
const Item = (props: Omit<RowProps, "role">) => <Row {...props} role="menuitem" data={{ "data-menu-item": "", ...props.data }} />;
/** The key of a row, from the tip the bar uses: " (Ctrl+,)". Nothing when the action has none. */
const MenuKey = (props: { tip: string }) => {
  const key = props.tip.replace(/^\s*\(|\)\s*$/g, "").trim();
  return key ? <Kbd>{key}</Kbd> : null;
};
/** The sign of a link out of the desk. */
const OUT = <Icon name="out" size={13} className="text-fg-dim" />;

/** The menu at the end of the bar: what is not needed every minute. */
function MoreMenu(props: {
  onSearch: () => void;
  onSetup: () => void;
  onHotkeys: () => void;
  onQuit: () => void;
  onHealth: () => void;
  onWhatsNew: () => void;
}) {
  const pop = usePopover();
  const box = useRef<HTMLDivElement>(null);
  useInsideWindow(pop.open, box);
  const hello = useStore((s) => s.hello);
  const bug = useBugReportUrl();
  const setupKey = useKeyTip("open_setup");
  const helpKey = useKeyTip("hotkey_help");
  const searchKey = useKeyTip("palette");
  useEffect(() => {
    if (pop.open) box.current?.querySelector<HTMLElement>("[data-menu-item]")?.focus();
  }, [pop.open]);
  const pick = (run: () => unknown) => () => {
    pop.setOpen(false);
    Promise.resolve(run()).catch((error) => toastError("Not done", error));
  };
  return (
    <div ref={pop.root} className="relative shrink-0">
      <button ref={pop.trigger} type="button" aria-haspopup="menu" aria-expanded={pop.open} aria-label="More" data-desk-more title="Help, Setup, hotkeys, Report bug, Copy diagnostics, Download, Quit" className="btn btn-ghost btn-icon w-8 !px-0 text-fg-dim hover:text-fg" onClick={pop.toggle}>
        <span aria-hidden="true" className="text-value leading-none">
          ⋯
        </span>
      </button>
      {pop.open && (
        <div ref={box} role="menu" aria-label="More" data-overlay data-desk-menu="more" className="menu-card absolute right-0 top-full z-50 mt-1.5 w-[336px] max-w-[calc(100vw-16px)] overflow-y-auto whitespace-normal" onKeyDown={(event) => walkMenu(event, box.current)}>
          {/* only in a bar too narrow for its search button (index.css, fit-5) */}
          {pop.trigger.current?.closest(".fit-5") && (
            <Rows className="mb-3">
              <Item icon="search" name="Search" hint="A market, a setting or a command" end={<MenuKey tip={searchKey} />} data={{ "data-desk-menu-search": "" }} onClick={pick(props.onSearch)} />
            </Rows>
          )}
          <GroupHead>Help</GroupHead>
          <Rows>
            <Item icon="tour" name="Take the tour" end={<span className="text-caption text-fg-faint">1 min</span>} data={{ "data-desk-tour": "" }} onClick={pick(startTour)} />
            <Item icon="star" name="What's new in 1.3" data={{ "data-desk-whats-new": "" }} onClick={pick(props.onWhatsNew)} />
            <Item icon="docs" name="Docs" end={OUT} title="The KERF docs on GitHub" data={{ "data-external-link": DOCS_URL }} onClick={pick(() => openExternal(DOCS_URL))} />
            <Item icon="download" name="Download" hint="KERF for Windows, macOS and Linux" end={OUT} title="The releases page: the local KERF for Windows, macOS and Linux" data={{ "data-external-link": downloadUrl(hello) }} onClick={pick(() => openExternal(downloadUrl(hello)))} />
            <Item icon="coin" name="How KERF earns" hint="What is free and what is not" data={{ "data-desk-earns": "" }} onClick={pick(openEarns)} />
          </Rows>
          <GroupHead>Desk</GroupHead>
          <Rows>
            <Item icon="gear" name="Setup" hint="Account, sizes, hotkeys, look" end={<MenuKey tip={setupKey} />} data={{ "data-setup-button": "" }} onClick={pick(props.onSetup)} />
            <Item icon="keyboard" name="Hotkeys" hint="Every key on one page" end={<MenuKey tip={helpKey} />} onClick={pick(props.onHotkeys)} />
            <Item
              icon="pulse"
              name="Desk Health"
              hint="What is on, what needs a look"
              title="The Dead Man's Switch, Tilt Guard, Crash Mode, the API budget, recording, fee savings, sound and the rest"
              data={{ "data-desk-health-open": "" }}
              onClick={pick(props.onHealth)}
            />
          </Rows>
          <GroupHead>Something wrong?</GroupHead>
          <Rows>
            <Item icon="bug" name="Report bug" end={OUT} title="Opens the bug form on GitHub with the KERF version, the mode and your system filled in. Nothing else goes into the link." data={{ "data-external-link": bug }} onClick={pick(() => openExternal(bug))} />
            <Item icon="copy" name="Copy diagnostics" hint="No keys, addresses or balances" title="Copies a report to paste into the bug form: version, mode, connection state, the last errors. Never keys, addresses or balances." data={{ "data-copy-diagnostics": "" }} onClick={pick(copyDiagnostics)} />
          </Rows>
          {hello?.sandbox !== true && (
            <Rows className="mt-5">
              <Item icon="power" name="Quit engine" hint="Cancels KERF's orders and closes it" title="Cancel KERF's working orders, disarm the Dead Man's Switch and close. Exchange stop-losses stay on Hyperliquid." data={{ "data-quit-button": "" }} onClick={pick(props.onQuit)} />
            </Rows>
          )}
        </div>
      )}
    </div>
  );
}

export function DeskBar(props: { onSearch: () => void; onSetup: () => void; onHotkeys: () => void; onQuit: () => void; setupOpen?: boolean }) {
  const desk = useDesk();
  const hello = useStore((s) => s.hello);
  const { facts } = useModeFacts();
  const mode = facts?.mode ?? hello?.exec_mode ?? null;

  const health = useHealth();
  // Tilt Guard has its own place in the status line, a stale feed its strip under this bar: the health chips say the rest
  const chips = health.chips.filter((chip) => chip.id !== "tilt" && chip.id !== "stale");
  const healthPop = usePopover();
  const openHealth = () => healthPop.setOpen(true);
  const ask = useRef(openHealth);
  ask.current = openHealth;
  useEffect(() => healthAsk.subscribe(() => ask.current()), []);
  const sandbox = hello?.sandbox === true;
  // the BOTS tab is always one of the four modes (the empty Bots screen is the way to connect the first bot); its number is the bots connected
  const botCount = useBotCount();
  // the bar measures itself (src/headerFit.ts, five levels, each one adds to the ones before it), and the levels squeeze only what is right of the modes: 1 draws
  // closer and gives the chips their short words; 2 gives the account a short name; 3 makes an agent to approve a sign and draws the rest closer still; 4 takes the day's result out (it is in Desk Health and Review); 5 narrows the two kill switches, their words stay. Then the last chips leave the bar (they are in Desk
  // Health). The mode chip, CANCEL ALL, FLATTEN ALL and the menu at the end never give way: the menu is the way to Desk Health and to quit, so it is always inside
  // the window. The rules are `.deskbar.fit-N` in index.css. The left of the bar (the mark, the wordmark, the four modes) is the window's width's alone
  // (`.deskbar-left` there, owner 21.12): at one width it is the same to the pixel on every mode, so a press on a mode never moves the modes.
  const bar = useRef<HTMLElement>(null);
  useHeaderFit(bar, DESK_FIT_MAX);
  const [whatsNew, setWhatsNew] = useState(false);
  // the account is in the bar only while it needs a hand: no wallet, an agent to approve, or several accounts to choose between
  const account = hello?.account
    ? hello.accounts.length > 1 || !(hello.agent && hello.agent_approved)
    : true;
  return (
    <header
      ref={bar}
      data-desk-bar
      data-mode={mode ?? undefined}
      className="deskbar group flex h-[46px] shrink-0 items-center gap-3 whitespace-nowrap border-b border-frame bg-bar data-[mode=live]:border-lime/60 [&.fit-1]:gap-2"
    >
      {/* the window's width alone draws this part (its padding, gaps and the wordmark are media rules in index.css): what the mode puts in the bar is right of it */}
      <div className="deskbar-left flex shrink-0 items-center self-stretch" data-desk-left>
        <span
          className="flex shrink-0 items-center gap-[9px]"
          title="KERF - Microstructure Execution Desk"
          data-desk-brand
        >
          <BrandMark size={20} className="shrink-0" />
          <span className="deskbar-wordmark text-title font-bold text-fg-strong" data-desk-wordmark>
            KERF
          </span>
        </span>
        <nav
          role="tablist"
          aria-label="Desk mode"
          className="flex shrink-0 items-stretch gap-0.5 self-stretch"
          data-desk-modes
        >
          {DESK_MODES.map((entry) => (
            <ModeTab
              key={entry.id}
              {...entry}
              on={desk.mode === entry.id}
              count={entry.id === "bots" ? botCount : undefined}
            />
          ))}
        </nav>
      </div>
      <span className="min-w-0 flex-1" aria-hidden="true" />
      {/* the chips keep the room their words need: a bar that is short of it takes the quietest chips out (headerFit.ts, they are all in Desk Health), so a chip is whole or gone, never a stub. Share mode's chip is no `data-chip`: it is the one sign that share mode is on, and it stays. */}
      <div className="flex shrink-0 items-center gap-x-1.5 empty:hidden" data-chips>
        <WeekendStatus />
        <HealthChips chips={chips} onSetup={props.onSetup} onOpenHealth={openHealth} />
        <BotsChip />
        <DesksChip />
        <StrategiesChip />
        <AutoConfirmChip />
        <ShareChip fits={false} />
      </div>
      {/* the sandbox says what it is in the banner under this bar; a healthy link says nothing here (the status line has its round trip) */}
      {!sandbox && <ConnectionStatus quiet />}
      <SearchButton onSearch={props.onSearch} />
      <DayResult />
      {account && <AccountSelector onSetup={props.onSetup} lean />}
      <ModeSwitch onSetup={props.onSetup} lean />
      {CONNECT_SERVER && <ServerMark />}
      <KillSwitches hold lean />
      <div className="flex shrink-0 items-center gap-1">
        <DeskHealth
          health={health}
          pop={healthPop}
          onSetup={props.onSetup}
          idleHidden
        />
        <SetupGear open={props.setupOpen === true} onSetup={props.onSetup} />
        <MoreMenu
          onSearch={props.onSearch}
          onSetup={props.onSetup}
          onHotkeys={props.onHotkeys}
          onQuit={props.onQuit}
          onHealth={openHealth}
          onWhatsNew={() => setWhatsNew(true)}
        />
      </div>
      <BarHints bar={bar} />
      {whatsNew && <WhatsNew onClose={() => setWhatsNew(false)} />}
    </header>
  );
}

const DOCS_URL = "https://github.com/kerfdesk/kerf/tree/main/docs";
const CHANGELOG_URL = "https://github.com/kerfdesk/kerf/blob/main/CHANGELOG.md";

/** What 1.3 brought, in six lines (CHANGELOG.md says all of it). */
const WHATS_NEW: readonly { icon: IconName; name: string; line: string }[] = [
  { icon: "layout", name: "One bar, four screens", line: "Trading, Review, Automation and Bots. The desk of 1.2.3 is Classic (1.2.3) in Layout." },
  { icon: "grid", name: "Panels your way", line: "Layouts in one click, more panels behind +, and a ? on every panel that says what it shows." },
  { icon: "plus", name: "The price before you send", line: "Order compares a market order, a Smart Maker and a Passive TWAP." },
  { icon: "flow", name: "Smart Maker has an urgency", line: "Passive, Normal or Urgent." },
  { icon: "line", name: "Review", line: "Results, Costs, Journal and Replay: what you made, where the money went and how orders were filled." },
  { icon: "feed", name: "Bots", line: "They connect with one URL and trade in Paper, Replay or Live inside their limits." },
];

function WhatsNew(props: { onClose: () => void }) {
  return (
    <Modal
      title="What's new in 1.3"
      onClose={props.onClose}
      width={520}
      footer={
        <>
          <LinkOut url={CHANGELOG_URL} className="!min-h-[var(--ctl-h)] !px-3">
            The full list
          </LinkOut>
          <button type="button" className="btn btn-lime" onClick={props.onClose}>
            Got it
          </button>
        </>
      }
    >
      <ul className="grp" data-whats-new>
        {WHATS_NEW.map((item) => (
          <li key={item.name} className="grp-row">
            <IconTile icon={item.icon} />
            <span className="min-w-0 flex-1">
              <span className="grp-name">{item.name}</span>
              <span className="grp-hint">{item.line}</span>
            </span>
          </li>
        ))}
      </ul>
    </Modal>
  );
}

/** The sandbox says what it is in one thin line under the bar. */
export function SandboxBanner() {
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  if (!sandbox) return null;
  return (
    <div data-sandbox-banner className="shrink-0 truncate border-b border-line bg-bar px-3 text-center text-caption font-medium leading-5 text-fg-dim">
      Sandbox: a simulated market and simulated fills. Nothing is sent to an exchange.
    </div>
  );
}
