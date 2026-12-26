// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Workspace: the theme (nine tiles) first, then the layouts manager, what the panel link colours mean (and a way to put every chip back on Blue), Keep Awake,
// the density, the sounds with their test, and where the desk is shown with its notifications. Each is a row of Setup's kind: its
// name, one line, its control on the right.

import { useState } from "react";
import { BOOK_REFRESH_HINT, saveBookRefresh, useBookRefresh, type BookRefresh } from "../../bookCalm";
import { saveDensity, useDensity, type Density } from "../../density";
import { deskZoneName, saveDeskZone, useDeskZone, type DeskZone } from "../../deskTime";
import { TEXT_SIZES, saveReduceMotion, saveTextSize, useReduceMotion, useTextSize, type TextSize } from "../../workspacePrefs";
import { cx } from "../../format";
import { AWAKE_HINT, AWAKE_SCREEN_HINT, awakeSetting } from "../../keepAwake";
import { LABS_MODULES, LABS_NAME, setLabs, useLabs } from "../../labs";
import { LINK_COLORS, LINK_LABEL, LINK_PANELS } from "../../links";
import { PRO_NAME, PRO_WHAT, setPro, useProMetrics } from "../../pro";
import { setLinkChoice } from "../../linkStore";
import { setSoundEnabled, testAudio, useSoundEnabled } from "../../sound";
import { useStore } from "../../store";
import { toast } from "../../toast";
import { openLayoutsManager } from "../../workspace";
import { setKeepAwake } from "../KeepAwake";
import { NotifySettings } from "../NotifyControl";
import { EmptyState, Segmented, Toggle } from "../ui";
import { AppearanceBlock } from "./AppearanceBlock";
import { RecordingBlock } from "./RecordingBlock";
import { Block, GROUPS_GAP, Group, Note, StateWord, Switch, Tag, shows, type TabProps } from "./shared";

const SHOWN_IN = { native: "Own window", browser: "Browser", none: "Nothing (--headless)" } as const;

/** A note of the core, which writes it in lower case, as a sentence. */
const sentence = (text: string): string => (text ? `${text[0].toUpperCase()}${text.slice(1)}` : text);

/** Desktop notifications (Off, Critical Only, All, with a test one), and where the desk is shown. */
function NotificationsBlock() {
  const shown = useStore((s) => s.hello?.window.shown);
  const note = useStore((s) => s.hello?.window.note);
  return (
    <Block
      id="notifications"
      title="Desktop notifications"
      hint="Which alerts KERF also sends as Windows notifications. Toasts inside the desk are not affected."
      details={
        <Note>
          Every notification is titled KERF and carries the KERF logo, so Windows shows who sent it. They come from the desk's own window; a desk in a browser tab or started with --headless sends none. To silence KERF in
          Windows itself: Settings, System, Notifications, KERF.
        </Note>
      }
    >
      <NotifySettings />
      {shown ? (
        <div className="mt-3 space-y-1 rounded-ctl border border-line-strong bg-input px-3 py-2 text-read text-fg-dim" data-desk-window>
          <div className="flex flex-wrap items-baseline gap-x-6">
            <span>
              Shown in: <span className="font-semibold text-fg-strong">{SHOWN_IN[shown]}</span>
            </span>
          </div>
          {note && <div className="text-amber">{sentence(note)}</div>}
        </div>
      ) : (
        <EmptyState name="no-window" title="The desk has not said where it is shown yet" />
      )}
    </Block>
  );
}

function DensityBlock() {
  const density = useDensity();
  return (
    <Block
      id="density"
      title="Density"
      hint="How tall rows and panel headers are."
      aside={
        <Segmented<Density>
          // three words of up to 11 letters at up to 15 px each in a third: 300 cut Comfortable
          className="!w-[390px]"
          value={density}
          options={[
            { value: "compact", label: "Compact", title: "Shorter rows and headers: more of the tape, the DOM and the tables on screen" },
            { value: "comfortable", label: "Comfortable", title: "The rows of the tables, the tape and the DOM ladder as the desk has always had them" },
            { value: "large", label: "Large", title: "Taller rows and controls: easier to read and to click" },
          ]}
          onChange={saveDensity}
        />
      }
      details={<Note>Compact makes the table rows, the tape and the DOM ladder shorter and the panel headers thinner, so more of each fits on a small screen; Large makes them and the controls taller. It applies to every window of the desk.</Note>}
    />
  );
}

function TextSizeBlock() {
  const size = useTextSize();
  return (
    <Block
      id="text-size"
      title="Text size"
      hint="For every window and pop-out."
      aside={
        <Segmented<TextSize>
          className="!w-[240px]"
          value={size}
          options={TEXT_SIZES.map((px) => ({ value: px, label: String(px), title: `Values at ${px} px` }))}
          onChange={saveTextSize}
        />
      }
    />
  );
}

function TimeBlock() {
  const zone = useDeskZone();
  return (
    <Block
      id="time"
      title="Time"
      hint="The clock of the whole desk."
      aside={
        <Segmented<DeskZone>
          className="!w-[240px]"
          value={zone}
          options={[
            { value: "local", label: "Local", title: `The time of this computer: ${deskZoneName(Date.now(), "local")}` },
            { value: "utc", label: "UTC", title: "The time the exchange counts its days by" },
          ]}
          onChange={saveDeskZone}
        />
      }
      details={<Note>Files you save, the days of Results and the hours of Costs stay in UTC and say so.</Note>}
    />
  );
}

function MotionBlock() {
  const reduce = useReduceMotion();
  return (
    <Block
      id="reduce-motion"
      title="Reduce motion"
      hint="No flowing orders, no pulses. Starts as your system says."
      aside={<Switch checked={reduce} onChange={saveReduceMotion} label={`Reduce motion: ${reduce ? "On" : "Off"}`} />}
    />
  );
}

/** How often the order book and the DOM are drawn: Calm (4 a second, the default) or Live (every update). The drawing only (src/bookCalm.ts). */
function BookRefreshBlock() {
  const mode = useBookRefresh();
  return (
    <Block
      id="book-refresh"
      title="Book refresh"
      hint={BOOK_REFRESH_HINT}
      aside={
        <Segmented<BookRefresh>
          className="!w-[300px]"
          value={mode}
          options={[
            { value: "calm", label: "Calm (4/s)", title: "The book and the DOM drawn four times a second: the rows slide a tick into place, the bars ease, a row pulses at most twice a second" },
            { value: "live", label: "Live (every update)", title: "The book and the DOM drawn at every update the desk gets, up to 25 a second" },
          ]}
          onChange={saveBookRefresh}
        />
      }
      details={<Note>Calm keeps the updates that come between two frames and draws the latest one, so nothing is lost, only drawn later (at most a quarter of a second). Orders, Smart Maker, the chase of a Chase Exit and the prices of the Order panel always work on the live book, in either mode.</Note>}
    />
  );
}

/** The Pro switch: the advanced microstructure readouts are drawn or not (what the engines compute does not change). */
function ProBlock() {
  const pro = useProMetrics();
  return (
    <Block
      id="pro"
      title={PRO_NAME}
      hint="Show the advanced microstructure readouts: OBI and VPIN on the order book card and the chart, and the reference quotes. They appear or go at once, with no reload."
      aside={
        <>
          <StateWord on={pro} />
          <Switch checked={pro} onChange={setPro} label={`${PRO_NAME}: ${pro ? "On" : "Off"}`} title={pro ? "Hide the Pro metrics" : "Show the Pro metrics"} />
        </>
      }
      details={
        <>
          <Note>What the switch shows: {PRO_WHAT}. Off, they are not drawn and take no room: the order book has their rows. It changes what is on screen only: the desk computes them either way, and the guards, the rules and the alerts that name them keep their words.</Note>
          <Note>A new settings folder starts with this off; a desk that was used before keeps its numbers (it starts with this on). Also in the command palette: Toggle Pro metrics.</Note>
        </>
      }
    />
  );
}

function SoundsBlock() {
  const sound = useSoundEnabled();
  return (
    <Block
      id="sounds"
      title="Sounds"
      hint="A click when a hotkey fires, a tone for a fill, a retreat, a radar signal and an alarm."
      aside={
        <>
          <button
            type="button"
            className="btn"
            title="Plays the four cues - fill, shield retreat, radar signal, alarm - even while sounds are switched off"
            onClick={() => (testAudio() ? toast("Test audio: fill · retreat · signal · alarm", "ok") : toast("No audio output in this browser: check the sound device and the tab's permission to play sound", "warn"))}
          >
            Test audio
          </button>
          <StateWord on={sound} />
          <Switch checked={sound} onChange={setSoundEnabled} label={`Sounds: ${sound ? "On" : "Off"}`} />
        </>
      }
    />
  );
}

/** The one switch for the modules that are not the execution core (src/labs.ts). */
function LabsBlock() {
  const labs = useLabs();
  return (
    <Block
      id="labs"
      title={LABS_NAME}
      tag={
        <Tag tone="amber" title="These modules are experimental: they are off until you switch them on">
          Experimental - off by default
        </Tag>
      }
      hint="Switch on KERF Script, News-to-Trade, Pairs / Spread and the HIP-3 Cross-Deployer Arb. They appear at once, with no restart."
      aside={
        <>
          <StateWord on={labs} />
          <Switch checked={labs} onChange={setLabs} label={`${LABS_NAME}: ${labs ? "On" : "Off"}`} title={labs ? "Hide the Labs modules" : "Show the Labs modules"} />
        </>
      }
      details={
        <>
          <ul className="space-y-1" data-labs-modules>
            {LABS_MODULES.map((module) => (
              <li key={module.id} data-labs-module={module.id}>
                <span className="font-semibold text-fg-strong">{module.name}</span> <span className="text-fg-dim">- {module.what}</span>
              </li>
            ))}
          </ul>
          <Note>
            Always on, whatever this says: the chart and order flow, the order book and DOM, Smart Maker, Ladder, TWAP, Iceberg and Breakout, Anti-Snipe Shield, Crash Mode, Positions, Post-Trade TCA and Analytics, the Multi-Account Desk, HIP-3 Guard, X-Ray and Replay. CANCEL ALL and FLATTEN ALL are never affected.
          </Note>
          <Note>Nothing running is hidden: with this off, an open pair or carry, a script strategy that runs or an armed news rule is said under the header, with a button that shows the modules. A saved layout that holds a Labs panel keeps it and shows a placeholder until this is on.</Note>
        </>
      }
    />
  );
}

function LayoutsBlock(props: { close: () => void }) {
  return (
    <Block
      id="layouts"
      title="Layouts manager"
      hint="Rename, duplicate, delete, export and import your workspaces. The layouts menu in the header applies one."
      aside={
        <button
          type="button"
          className="btn"
          onClick={() => {
            // the manager is a dialog of the workspace: it opens over the page, so Setup steps aside
            props.close();
            openLayoutsManager();
          }}
        >
          Open the layouts manager
        </button>
      }
    />
  );
}

/** Keep Awake: the switch that keeps the computer from sleeping while KERF runs, and the one for the screen under it (the state is `state.keep_awake`, src/keepAwake.ts). */
function KeepAwakeBlock() {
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
    <Block id="keep-awake" title="Keep Awake" hint="Keeps this computer from sleeping while KERF runs, and the screen on if you want it.">
      <div className="space-y-2" data-keep-awake data-keep-awake-state={setting.disabled ? "unavailable" : setting.checked ? "on" : "off"}>
        <Toggle size="setup" checked={setting.checked} disabled={setting.disabled || busy} onChange={(on) => void change(on)} label={`Keep this computer awake while KERF runs: ${setting.checked ? "On" : "Off"}`} hint={sentence(setting.note)} title={AWAKE_HINT} />
        <div className={cx("pl-9", !setting.checked && "opacity-60")}>
          <Toggle size="setup" checked={setting.displayChecked} disabled={setting.disabled || busy || !setting.checked} onChange={(display) => void change(true, display)} label="Keep the screen on too" hint={setting.disabled ? "" : "Needs Keep Awake on"} title={AWAKE_SCREEN_HINT} />
        </div>
      </div>
    </Block>
  );
}

const MEANING: Record<string, string> = {
  blue: "Follows the market selected in the list (and in the palette): every Blue panel changes together.",
  lime: "Every Lime panel follows one market of its own, picked in the chip.",
  amber: "Every Amber panel follows one market of its own, picked in the chip.",
  violet: "Every Violet panel follows one market of its own, picked in the chip.",
};
const DOT: Record<string, string> = { blue: "bg-link-blue", lime: "bg-link-lime", amber: "bg-link-amber", violet: "bg-link-violet" };

function PanelLinkingBlock() {
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  return (
    <Block
      id="panel-linking"
      title="Panel Linking"
      hint="The dot on a panel's header: which market the panel follows."
      aside={
        <button
          type="button"
          className="btn"
          title="Puts the chip of every panel of this window back on Blue: they all follow the market you select."
          onClick={() => {
            for (const panel of LINK_PANELS) if (panel !== "pop") setLinkChoice(panel, "blue", selected);
            toast("Every panel link is Blue again: they follow the selected market", "ok");
          }}
        >
          Reset all chips to Blue
        </button>
      }
    >
      <ul className="space-y-1.5">
        {LINK_COLORS.map((color) => (
          <li key={color} className="flex items-center gap-2.5" data-link-meaning={color}>
            <span className={cx("h-2.5 w-2.5 shrink-0 rounded-full", DOT[color])} />
            <span className="w-16 shrink-0 text-read font-semibold text-fg-strong">{LINK_LABEL[color]}</span>
            <span className="min-w-0 flex-1 text-read text-fg-dim">{MEANING[color]}</span>
          </li>
        ))}
        <li className="flex items-center gap-2.5" data-link-meaning="none">
          <span className="h-2.5 w-2.5 shrink-0 rounded-full border border-fg-faint" />
          <span className="w-16 shrink-0 text-read font-semibold text-fg-strong">No link</span>
          <span className="min-w-0 flex-1 text-read text-fg-dim">The panel keeps a market of its own.</span>
        </li>
      </ul>
    </Block>
  );
}

export function WorkspaceTab(props: TabProps & { close: () => void }) {
  const level = props.level;
  return (
    <div className={GROUPS_GAP} data-setup-tab="workspace">
      {shows(level, "appearance") && <AppearanceBlock />}
      <Group id="look" title="Density and text" hint="How dense the desk is, how large its text, how much it moves.">
        {shows(level, "density") && <DensityBlock />}
        {shows(level, "text-size") && <TextSizeBlock />}
        {shows(level, "time") && <TimeBlock />}
        {shows(level, "reduce-motion") && <MotionBlock />}
        {shows(level, "book-refresh") && <BookRefreshBlock />}
      </Group>
      <Group id="layout" title="Layout" hint="Panels and links.">
        {shows(level, "labs") && <LabsBlock />}
        {shows(level, "layouts") && <LayoutsBlock close={props.close} />}
        {shows(level, "panel-linking") && <PanelLinkingBlock />}
        {shows(level, "pro") && <ProBlock />}
      </Group>
      <Group id="sound-alerts" title="Sound & Notifications">
        {shows(level, "sounds") && <SoundsBlock />}
        {shows(level, "notifications") && <NotificationsBlock />}
      </Group>
      <Group id="system" title="System">
        {shows(level, "keep-awake") && <KeepAwakeBlock />}
        {shows(level, "recording") && <RecordingBlock />}
      </Group>
    </div>
  );
}
