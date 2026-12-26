// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The parts of Connect a bot (look-131: simple-bots5 for the first screen, clear-connect3 for the steps, clear-cloud): what
// connecting changes and why, the four rows of its one question, a numbered step, the code a person copies, the step that waits for
// the bot and says when it has come, the line of the limits, and the screen of a bot that runs on another machine.
// The empty Bots screen and the dialog show the same first screen: what a row does is one press in both.

import { copyOut, copyOutLater } from "../../copyOut";
import { Fragment, useEffect, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type ComponentType, type ReactNode } from "react";
import { CONNECT_SERVER } from "../../connectServer";
import { botsApi } from "../../botsDeskApi";
import type { BotRow } from "../../botsDesk";
import {
  BotFormError,
  closeConnectBot,
  CONNECT_FLOW,
  CONNECT_QUESTION,
  CONNECT_TAKES,
  CONNECT_WAYS,
  CONNECT_WHY,
  CONNECT_WHY_LINE,
  EARNS_ANSWER,
  EARNS_ASK,
  EARNS_PRESS,
  ELSEWHERE,
  ELSEWHERE_ASK,
  heldWarning,
  limitsChange,
  limitsDraft,
  limitsLine,
  NOT_A_BOT,
  NOTHING_AFTER_MS,
  nothingReasons,
  orderLine,
  refusedLine,
  shownRefusal,
  SERVER_LINK_COMMAND,
  serverNote,
  TO_ASSISTANT,
  tunnelCommand,
  type BotField,
  type ConnectScreen,
  type ConnectWay,
  type FirstSteps,
  type LimitsDraft,
} from "../../connectBot";
import { saveDesk } from "../../deskShell";
import { REPORT_REPO } from "../../diagnostics";
import { openExternal } from "../../external";
import { closeBody } from "../../closing";
import { cx } from "../../format";
import { post, useStore } from "../../store";
import { useReduceMotion } from "../../workspacePrefs";
import { openEarns } from "../HowKerfEarns";
import { ErrorLine } from "../ui";
import { LimitFields } from "./LimitFields";
import { CARD, CODE, ICON_BOX, PRESS, PRESS_LIME, PRESS_SM } from "./look";

type IconName = "ai" | "file" | "code" | "play" | "cloud" | "shield" | "check" | "copy" | "chevron" | "save" | "eye" | "back" | "key" | "bot" | "bars" | "server" | "out";

const PATHS: Record<IconName, string> = {
  ai: "M8 1.8l1.5 3.7 3.7 1.5-3.7 1.5L8 12.2 6.5 8.5 2.8 7l3.7-1.5L8 1.8zM12.6 11.2l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4z",
  file: "M4 1.8h5l3 3v9.4H4V1.8zM9 1.8v3h3M6 8.5h4M6 11h4",
  code: "M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5M9 3l-2 10",
  play: "M5 3l8 5-8 5V3z",
  cloud: "M4.6 12.5a2.9 2.9 0 01-.4-5.8 4 4 0 017.7-.6 3.2 3.2 0 01-.5 6.4H4.6z",
  shield: "M8 1.8l5 1.8v4c0 3.2-2 5.5-5 6.6-3-1.1-5-3.4-5-6.6v-4l5-1.8z",
  check: "M3 8.5l3.2 3.2L13 4.5",
  copy: "M5.5 5.5h7.7v7.7H5.5V5.5zM10.5 5.5V2.8H2.8v7.7h2.7",
  chevron: "M6 3.5L10.5 8 6 12.5",
  save: "M8 2v8M4.8 7L8 10.2 11.2 7M3 13.2h10",
  eye: "M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 9.8a1.8 1.8 0 100-3.6 1.8 1.8 0 000 3.6z",
  back: "M10 3.5L5.5 8l4.5 4.5",
  key: "M9.8 9.2a3.4 3.4 0 10-3-3L2 11v3h3v-2h2v-2l1-.8z",
  bot: "M4 6.5h8v6H4v-6zM8 6.5V4.2M6.4 9v1.2M9.6 9v1.2M2.4 9.5H4M12 9.5h1.6M8 4.2a.7.7 0 100-1.4.7.7 0 000 1.4z",
  bars: "M2.5 13.5h11M4.5 13.5V9M8 13.5V3M11.5 13.5V6.5",
  server: "M2.8 3h10.4v4.2H2.8V3zM2.8 8.8h10.4V13H2.8V8.8zM5 5.1h.1M5 10.9h.1",
  out: "M6.5 3.5H3.2v9.3h9.3V9.5M9.5 2.8h3.7v3.7M13 3L7.5 8.5",
};

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <path d={PATHS[name]} />
    </svg>
  );
}

const WAY_ICON: Record<ConnectWay, IconName> = { ai: "ai", freqtrade: "save", code: "code", sample: "play" };
const FLOW_ICON: Record<(typeof CONNECT_FLOW)[number]["id"], IconName> = { bot: "bot", kerf: "shield", exchange: "bars" };

/** The quickstart of every client, in the repository's docs. */
const QUICKSTART = `${REPORT_REPO}/blob/main/docs/bots-quickstart.md`;

/**
 * Copies and says whether it did: a webview may refuse the clipboard when the press is no longer fresh. A press of Copy that was refused
 * opens the desk's dialog with the text, to copy by hand (src/copyOut.ts); what is copied here holds the bot's token, so it is drawn as dots.
 */
export function copyText(text: string, what = "the text"): Promise<boolean> {
  return copyOut(text, what, { secret: true });
}

/**
 * Copies a text that is still being made (the address of a bot the desk is asked for), from inside the press itself: some engines
 * give the clipboard to the press alone, not to what comes after an answer, and "Copy the text" has to copy at once. Where the
 * clipboard takes no text that is still to come, the text is copied when it is there. False: nothing was copied.
 */
export async function copyLater(text: Promise<string>): Promise<boolean> {
  try {
    // the person pressed "make the bot", not Copy: a clipboard that is closed opens no dialog, the screen then offers the copy
    return await copyOutLater(text, "the text", { secret: true, quiet: true });
  } catch {
    return false;
  }
}

/**
 * What connecting is and why (simple-bots5, the left of the empty Bots screen): where an order goes, top to bottom, and the three
 * things a person gets, the first of them that a bot's own orders pay KERF nothing. On a screen narrower than 1100 px it stands
 * under the choice: the way of an order in a row, the three in a row.
 */
export function ConnectWhy() {
  return (
    <div className="flex min-w-0 flex-col gap-5" data-connect-why-side>
      <div className="grid items-stretch max-[1099px]:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto_minmax(0,1fr)] max-[1099px]:gap-x-2 max-[640px]:grid-cols-1" data-connect-flow>
        {CONNECT_FLOW.map((part, i) => (
          <Fragment key={part.id}>
            {i > 0 && (
              <span className="grid h-[26px] place-items-center text-fg-faint max-[1099px]:h-auto max-[640px]:h-[26px]" aria-hidden="true">
                <span className="rotate-90 max-[1099px]:rotate-0 max-[640px]:rotate-90">
                  <Icon name="chevron" size={14} />
                </span>
              </span>
            )}
            <div
              className={cx("flex min-w-0 items-center gap-3.5 rounded-[10px] border px-4 py-[13px]", part.id === "kerf" ? "border-lime bg-lime/10" : "border-frame bg-elevated")}
              data-connect-flow-part={part.id}
            >
              <span className={part.id === "kerf" ? "text-lime" : "text-fg-dim"}>
                <Icon name={FLOW_ICON[part.id]} size={20} />
              </span>
              <span className="flex min-w-0 flex-col">
                <span className="text-title font-semibold text-fg">{part.name}</span>
                <span className="text-value text-fg-dim">{part.line}</span>
              </span>
            </div>
          </Fragment>
        ))}
      </div>
      <ul className="m-0 flex list-none flex-col gap-[13px] p-0 max-[1099px]:grid max-[1099px]:grid-cols-3 max-[1099px]:gap-4 max-[640px]:grid-cols-1" data-connect-why>
        {CONNECT_WHY.map((why) => (
          <li key={why.id} className="flex min-w-0 gap-[11px]" data-connect-why-part={why.id}>
            <span className="mt-0.5 text-lime">
              <Icon name="check" />
            </span>
            <span className="flex min-w-0 flex-col">
              <span className="text-title font-semibold text-fg" data-public="prices">{why.name}</span>
              <span className="text-value text-fg-dim">{why.line}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The choice (simple-bots5, the right of the empty Bots screen, and the body of the dialog): the one question with its four rows.
 * Each row says what the person does and its button does the desk's part of it; the first is lime, and it is the one lime button
 * of the screen. Under them: the bot that runs on another machine, what KERF earns on, and the quickstart of every client.
 * `busy` is the row whose press is on its way: every button waits for it.
 */
/**
 * The person's own position on a market, closed at the market: the press under the sample's refusal ("Close ETH and start"). It goes
 * through the page's own `post`, as Close on a position's row does, and `deskLive` says when nothing may be closed from here (the desk
 * refuses the sample beside a position in Paper only).
 */
export function useCloseHeld(): { deskLive: boolean; close: (coin: string) => Promise<unknown> } {
  const deskLive = useStore((s) => s.hello?.exec_mode === "live");
  const close = (coin: string) => post("/api/positions/close", closeBody(coin, 1));
  return { deskLive, close };
}

/** What a way's row says under its line when its press was refused, and the press that sets it right (the sample beside a person's position). */
export interface WayRefused {
  way: ConnectWay;
  line: string;
  press?: { label: string; title: string; busy: boolean; onPress: () => void };
}

export function ConnectChoice(props: { onWay: (way: ConnectScreen) => void; busy: ConnectWay | null; refused?: WayRefused | null }) {
  return (
    <div className="flex min-w-0 flex-col" data-connect-ask>
      <div className="mb-3.5 flex flex-wrap items-baseline gap-x-3">
        <h2 className="m-0 text-hero-sm font-semibold text-fg" data-connect-question>
          {CONNECT_QUESTION}
        </h2>
        <span className="text-value text-fg-faint" data-connect-takes>
          {CONNECT_TAKES}
        </span>
      </div>
      {/* the buttons of the four rows are 36 px: the height of a control is the look's own variable, set for these rows alone */}
      <div className={cx(CARD, "flex flex-col [--ctl-h:36px]")} data-connect-ways>
        {CONNECT_WAYS.map((way, i) => (
          <div key={way.id} className={cx("flex items-center gap-4 px-[18px] py-[17px] max-[560px]:flex-wrap", i > 0 && "border-t border-frame")} data-connect-way={way.id}>
            <span className={cx("grid h-11 w-11 shrink-0 place-items-center rounded-[9px]", i === 0 ? "bg-lime text-canvas" : "bg-ink-700 text-fg")}>
              <Icon name={WAY_ICON[way.id]} size={20} />
            </span>
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="text-hero-sm font-semibold text-fg">{way.title}</div>
              <div className="text-value text-fg-dim">{way.line}</div>
              {/* a refusal stands in the row of the button that was pressed, with what sets it right (newcomer 23.12: it was a red line at
                  the foot of the dialog, far from the button) */}
              {props.refused?.way === way.id && (
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2" data-connect-refused={way.id}>
                  <span className="min-w-0 flex-1 basis-[240px] whitespace-normal text-value text-ask" role="alert">
                    {props.refused.line}
                  </span>
                  {props.refused.press && (
                    <button type="button" className={cx(PRESS, "shrink-0 px-3 text-value font-semibold")} disabled={props.refused.press.busy || props.busy !== null} title={props.refused.press.title} onClick={props.refused.press.onPress} data-connect-refused-press>
                      {props.refused.press.busy ? "One moment" : props.refused.press.label}
                    </button>
                  )}
                </div>
              )}
            </div>
            <button
              type="button"
              className={cx(i === 0 ? PRESS_LIME : PRESS, "w-[158px] px-4 text-value font-semibold max-[560px]:w-full")}
              disabled={props.busy !== null}
              title={way.hint}
              onClick={() => props.onWay(way.id)}
              data-connect-press={way.id}
            >
              {props.busy === way.id ? "One moment" : way.press}
            </button>
          </div>
        ))}
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2.5" data-connect-elsewhere>
        <span className="min-w-0 flex-1 text-value text-fg-dim">{ELSEWHERE_ASK}</span>
        <button type="button" className={PRESS} title="A server, a container or another machine: a second KERF goes beside the bot there" onClick={() => props.onWay("cloud")} data-connect-press="cloud">
          <Icon name="server" size={14} />
          {ELSEWHERE}
        </button>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-2.5" data-connect-fees>
        <span className="min-w-0 flex-1 text-value text-fg-dim">{EARNS_ASK}</span>
        <button type="button" className={PRESS} title={EARNS_ANSWER} onClick={openEarns} data-connect-earns>
          {EARNS_PRESS}
        </button>
        <button type="button" className={PRESS} title={`Opens in your browser: ${QUICKSTART}`} data-external-link={QUICKSTART} onClick={() => openExternal(QUICKSTART)} data-bots-quickstart>
          <Icon name="out" size={14} />
          Quickstart
        </button>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-2.5" data-connect-assistant>
        <span className="min-w-0 flex-1 text-value text-fg-dim">{NOT_A_BOT}</span>
        <button
          type="button"
          className={PRESS}
          title="Automation, Agent: the orders an AI assistant proposed. Nothing of it is sent until you confirm it"
          onClick={() => {
            closeConnectBot();
            saveDesk({ shell: "modes", mode: "automation", automation: "agent" });
          }}
          data-connect-to-assistant
        >
          {TO_ASSISTANT}
        </button>
      </div>
    </div>
  );
}

/** The first screen of the dialog, when there are bots already: the choice, and over it why connect, in one line. */
export function ConnectAsk(props: { onWay: (way: ConnectScreen) => void; busy: ConnectWay | null; refused?: WayRefused | null }) {
  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 flex items-start gap-2 text-value text-fg-dim" data-connect-why-line>
        <span className="mt-px text-lime">
          <Icon name="check" />
        </span>
        <span data-public="prices">{CONNECT_WHY_LINE}</span>
      </p>
      <ConnectChoice onWay={props.onWay} busy={props.busy} refused={props.refused} />
    </div>
  );
}

/**
 * One step of the screen after a press (clear-connect3): its number, or a tick when it is done; what it is called and what to do;
 * what is pressed for it at the right; and what it unfolds under itself. The step that waits has a dashed frame.
 */
export function StepCard(props: {
  n?: number;
  done?: boolean;
  waiting?: boolean;
  name: string;
  line: ReactNode;
  children?: ReactNode;
  under?: ReactNode;
  /** the mark in place of the number: the dot of a step that waits */
  mark?: ReactNode;
  state?: string;
}) {
  return (
    <div
      className={cx(
        "flex flex-col gap-2.5 rounded-[10px] border px-3.5 py-3",
        props.waiting ? "border-dashed border-line-strong" : props.state === "connected" ? "border-bid/40 bg-bid/10" : "border-frame bg-elevated",
      )}
      data-connect-step={props.n ?? ""}
      data-connect-step-done={props.done ? "yes" : "no"}
      data-connect-state={props.state}
    >
      <div className="flex items-center gap-3">
        <span
          className={cx("relative grid h-7 w-7 shrink-0 place-items-center rounded-full text-read font-semibold", props.done ? "bg-bid text-canvas" : "bg-ink-700 text-fg-dim")}
          data-connect-step-mark
        >
          {props.done ? <Icon name="check" size={14} /> : (props.n ?? "")}
          {props.mark}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="text-title font-semibold text-fg">{props.name}</div>
          <div className="text-read text-fg-dim">{props.line}</div>
        </div>
        {props.children}
      </div>
      {props.under}
    </div>
  );
}

/** The token as a screen shows it: its first four and last four characters. A picture of the dialog gives nobody the address. */
function shortOf(token: string): string {
  return token.length > 10 ? `${token.slice(0, 4)}…${token.slice(-4)}` : "";
}

export const tokenOf = (url: string): string => url.replace(/^.*\/hl\//, "");

/**
 * Code, a file or a message with the bot's address in it. The token is shown shortened; Copy takes the text whole, and so does a
 * selection copied from here.
 */
export function Code(props: { text: string; token?: string; data?: string; className?: string }) {
  const short = props.token ? shortOf(props.token) : "";
  const shown = short && props.token ? props.text.split(props.token).join(short) : props.text;
  const whole = (e: ReactClipboardEvent) => {
    const picked = window.getSelection()?.toString() ?? "";
    if (!short || !props.token || !picked.includes(short)) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", picked.split(short).join(props.token));
  };
  return (
    <pre className={cx(CODE, "m-0", props.className)} data-connect-bot={props.data} data-copy={props.text} onCopy={whole}>
      {/* a line is a text of its own: one that is scrolled out of the box is then out of what a measure of the page takes for shown */}
      {shown.split("\n").map((line, i, all) => (
        <Fragment key={i}>
          {line}
          {i < all.length - 1 ? "\n" : ""}
        </Fragment>
      ))}
    </pre>
  );
}

/** A button that copies and says so for a moment; when the clipboard refuses, it says that. */
export function CopyButton(props: { text: string; label: string; /** the text in a few words, for the dialog of a clipboard that is closed: "the address" */ what?: string; lime?: boolean; small?: boolean; data?: string; icon?: boolean; onDone?: (ok: boolean) => void }) {
  const [said, setSaid] = useState<"" | "Copied" | "Not copied">("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const press = async () => {
    const ok = await copyText(props.text, props.what ?? "the text");
    props.onDone?.(ok);
    setSaid(ok ? "Copied" : "Not copied");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaid(""), 2500);
  };
  return (
    <button type="button" className={props.lime ? PRESS_LIME : props.small ? PRESS_SM : PRESS} onClick={() => void press()} data-connect-bot={props.data} data-connect-copy>
      {props.icon !== false && <Icon name="copy" size={14} />}
      {said || props.label}
    </button>
  );
}

/** The row of the desk's state for one bot, asked once a second while the dialog waits for it. */
export function useBotRow(id: number | null): BotRow | null {
  const [row, setRow] = useState<BotRow | null>(null);
  useEffect(() => {
    if (id === null) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ask = async () => {
      try {
        const state = await botsApi.state();
        if (live) setRow(state.bots.find((b) => b.id === id) ?? null);
      } catch {
        // the next question a second later says more than an error here would
      }
      if (live) timer = setTimeout(() => void ask(), 1000);
    };
    void ask();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [id]);
  return row;
}

/** A row of a group: an icon, a name with a grey line under it, and what is pressed at its right. */
function Row(props: { icon: IconName; name: string; line: ReactNode; children?: ReactNode; data?: string }) {
  return (
    <div className={cx(CARD, "flex items-center gap-3 px-3.5 py-2.5")} data-connect-row={props.data}>
      <span className={ICON_BOX}>
        <Icon name={props.icon} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="text-value text-fg">{props.name}</div>
        <div className="text-read text-fg-dim">{props.line}</div>
      </div>
      {props.children}
    </div>
  );
}

/** What the line of the limits says before the desk's row has come: nothing is set. */
const NO_LIMITS_SET: LimitsDraft = { maxUsd: "", maxPosition: "", maxLoss: "", dayLoss: "cancel", ordersMin: "", silentS: "", silent: "close", leverage: "", noLimits: false };

/** The limits: optional, one line with its button when closed, the fields of the bot's card when open. */
function LimitsRow(props: { id: number; row: BotRow | null }) {
  const [draft, setDraft] = useState<LimitsDraft | null>(null);
  const [bad, setBad] = useState<{ words: string; field: BotField | null } | null>(null);
  const [saved, setSaved] = useState<LimitsDraft | null>(null);
  const save = async (made: LimitsDraft) => {
    try {
      await botsApi.options(props.id, limitsChange(made));
      setSaved(made);
      setDraft(null);
      setBad(null);
    } catch (e) {
      setBad({ words: (e as Error).message, field: e instanceof BotFormError ? e.field : null });
    }
  };
  const now = saved ?? (props.row ? limitsDraft(props.row) : null);
  if (!draft)
    return (
      <div className="flex items-center gap-3" data-connect-row="limits">
        <span className="min-w-0 flex-1 text-right text-read text-fg-faint" data-connect-limits-line>
          {limitsLine(now ?? NO_LIMITS_SET)}
        </span>
        <button type="button" className={PRESS_SM} disabled={!now} onClick={() => now && setDraft(now)} data-connect-limits>
          Set limits
        </button>
      </div>
    );
  return (
    <div className={cx(CARD, "flex flex-col gap-3 p-3.5")} data-connect-row="limits" data-limits-edit>
      <LimitFields
        draft={draft}
        onChange={setDraft}
        bad={bad?.field ?? null}
        noLimitsWords="No limits: the bot can trade any market at any size and leverage the account allows. KERF still signs trades only: no withdrawals, no transfers. Pause and Stop all work as always."
      />
      {bad && <ErrorLine message={bad.words} />}
      <div className="flex justify-end gap-2">
        <button type="button" className={PRESS_SM} onClick={() => (setDraft(null), setBad(null))}>
          Cancel
        </button>
        <button type="button" className={PRESS_SM} onClick={() => void save(draft)} data-limits-save>
          Save limits
        </button>
      </div>
    </div>
  );
}

/**
 * After the address is given: the step that waits for the bot and is done when the bot has asked KERF anything, with its first order
 * and the way to its lane; what the account holds that would get the bot's orders refused; and the line of the limits. `n` is the
 * step's number on its screen; the sample bot's screen has this one box and no number.
 */
export function AfterMade(props: {
  id: number;
  way: ConnectWay;
  n?: number;
  /** the gateway's host, for "it is this computer only" */
  host: string;
  /** when this run of the bot began: what was sent or refused before it is not shown */
  since?: number;
  /** what to expect under "Waiting for your bot" */
  hint?: string;
  onWatch: () => void;
  /** told when the bot is heard (and when it is not yet): the steps over this one are done then */
  onHere?: (here: boolean) => void;
}) {
  const row = useBotRow(props.id);
  const positions = useStore((s) => s.state?.positions);
  // the desk's own "reduce motion": the waiting dot stands
  const reduce = useReduceMotion();
  const held = heldWarning(row?.coins ?? [], positions ?? []);
  const [late, setLate] = useState(false);
  // the three reasons open by themselves after a minute; a press opens and closes them at any time
  const [chosen, setOpen] = useState<boolean | null>(null);
  const open = chosen ?? late;
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), NOTHING_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  const heard = row?.state?.heard_ms != null;
  const { onHere } = props;
  useEffect(() => onHere?.(heard), [heard, onHere]);
  const order = row?.state ? orderLine(row.state as unknown as FirstSteps, props.since) : null;
  const sample = props.way === "sample";
  const refused = shownRefusal(row?.journal ?? [], sample, props.since);
  return (
    // (its children are laid out by the screen: the step that waits stays in sight while the steps over it scroll)
    <div className="contents" data-connect-after>
      {/* said while the bot is still to come. Once it is here its orders say it themselves: one that was refused names its reason below */}
      {held && !sample && !heard && (
        <div className="rounded-[10px] border border-amber/40 bg-amber/10 px-3.5 py-2.5 text-read text-amber" data-connect-held>
          {held}
        </div>
      )}
      <div className="sticky bottom-0 z-[1] rounded-[10px] bg-panel" data-connect-wait>
      {heard ? (
        <StepCard
          n={props.n}
          done
          state="connected"
          name={sample ? "The sample bot is trading" : "Your bot is connected"}
          line={<span data-connect-first>{`${order ?? "No order yet"}. Simulated money, nothing reaches Hyperliquid`}</span>}
        >
          <button type="button" className={PRESS_LIME} onClick={props.onWatch} data-connect-watch>
            <Icon name="eye" size={14} />
            Watch it
          </button>
        </StepCard>
      ) : (
        <StepCard
          n={props.n}
          waiting
          state="waiting"
          name={sample ? "Starting the sample bot" : "Waiting for your bot"}
          line={props.hint ?? "It shows up here by itself as soon as it starts."}
          mark={<span className={cx("absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-amber", !reduce && "motion-safe:animate-pulse")} data-connect-dot />}
          under={
            !sample &&
            open && (
              <ol className="m-0 flex list-none flex-col gap-2 p-0" data-connect-reasons>
                {nothingReasons(props.way, props.host).map((r, i) => (
                  <li key={r.why} className="flex gap-2.5 text-read">
                    <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-ink-700 text-fg-dim">{i + 1}</span>
                    <span className="flex min-w-0 flex-col">
                      <span className="font-semibold text-fg">{r.why}</span>
                      <span className="text-fg-dim">{r.then}</span>
                    </span>
                  </li>
                ))}
              </ol>
            )
          }
        >
          {!sample && (
            <button type="button" className={PRESS_SM} aria-expanded={open} onClick={() => setOpen(!open)} data-connect-nothing>
              Nothing happens?
            </button>
          )}
        </StepCard>
      )}
      </div>
      {refused && (
        <div className="rounded-[10px] border border-amber/40 bg-amber/10 px-3.5 py-2.5 text-read text-amber" data-connect-refused>
          {refusedLine(refused, row?.mode)}
        </div>
      )}
      {!sample && <LimitsRow id={props.id} row={row} />}
    </div>
  );
}

// "Connect to my server" (look-131, part D; branch v131/server): a person types user@host and the desk opens the KERF that stands
// there. Its one component, `ConnectServer` of src/components/ConnectServer.tsx, is found when the page is built and stands over the
// commands of this screen; a build without that file shows the commands alone, and nothing here changes when the file comes.
type ServerModule = { ConnectServer?: ComponentType; default?: ComponentType };
const serverFound = import.meta.glob<ServerModule>("../ConnectServer.tsx");
const loadServer: (() => Promise<ServerModule>) | null = CONNECT_SERVER ? (Object.values(serverFound)[0] ?? null) : null;

function ServerSlot() {
  const [View, setView] = useState<ComponentType | null>(null);
  useEffect(() => {
    if (!loadServer) return;
    let live = true;
    void loadServer().then(
      (m) => live && setView(() => m.ConnectServer ?? m.default ?? null),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  return View ? (
    <div data-connect-server>
      <View />
    </div>
  ) : null;
}

/**
 * A bot that runs on another machine: the address of this KERF is this computer's only, so a second KERF goes beside the bot. One
 * message says all of it, for an assistant with a shell there or for a person who pastes the commands (docs/server.md).
 */
export function CloudScreen(props: { name: string }) {
  const version = useStore((s) => s.hello?.version);
  const note = serverNote(version, props.name);
  const tunnel = tunnelCommand();
  return (
    <div className="flex flex-col gap-2.5" data-connect-screen="cloud">
      <ServerSlot />
      <div className="flex items-center gap-3">
        <p className="m-0 min-w-0 flex-1 text-read text-fg-faint">For the AI on that machine, or for you to run line by line. It holds no address and no key.</p>
        <CopyButton text={note} label="Copy the message" lime data="cloud-copy" />
      </div>
      <Code text={note} data="cloud-note" />
      <Row icon="eye" name="See it from this computer" line="opens that KERF in your browser, over your own SSH connection" data="tunnel">
        <CopyButton text={tunnel} label="Copy the command" small data="tunnel-copy" icon={false} />
      </Row>
      <Code text={`${tunnel}   # here: keep it open\n${SERVER_LINK_COMMAND}   # there: prints the link to open here`} data="tunnel" />
      <Row
        icon="key"
        name="Your trading key"
        line="made on that machine when you go live. It can trade, it cannot withdraw. An AI with admin rights there could read it, so keep only trading money on that account"
        data="key"
      />
    </div>
  );
}
