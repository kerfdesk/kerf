// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The list of the bots (v1.3.1, look-131: kerf-bots-v5), the left panel of the BOTS screen. Its head carries the screen's own buttons:
// the filters, Panels, Pause all, Stop all and Connect a bot. Under it one row of figures for all bots (the day, and what the gateway
// measured), then a row a bot: its name, its world, market and state; its lane, where what it really did passes as a dot; its position,
// its day, its orders a minute and its refusals; Resume and Stop. A refusal shows at once in three places: an amber dot stopped at the
// tick of the lane with its rule, the amber count of the row, and the state of the bot in the row when the desk stopped it.
// The columns the old table had beyond these (cost, maker share, weight, p95, last request) are in the bot's card, one press away.

import type { ReactNode } from "react";
import { pauseHint, refusedToday, statusOf, type BotRow, type GateDoor, type World } from "../../botsDesk";
import { cells, clientWord, dayOfAll, gateTiles, onTheirWay, type GuardPart, type Ink, type Look } from "../../botsLook";
import { openConnectBot } from "../../connectBot";
import { cx } from "../../format";
import { useStore } from "../../store";
import { usePausePress } from "../../usePausePress";
import { useWidth } from "../ui";
import { WORLD_NAME } from "./BotCard";
import { BotsFlow, LANE } from "./BotsFlow";
import { useResume } from "./BotResume";
import { StopAll, StopMenu } from "./BotStop";
import { BTN_HEAD, BTN_LIME, CHIP, ICON_BTN, LABEL } from "./look";
import { Switch } from "./Switch";

export type Filter = "all" | World | "refused";

// the bot, its lane, position, day, orders a minute, refusals, its buttons; under 1180 px of window the orders a minute stay in the card
const GRID =
  "grid items-center gap-x-3 px-3 grid-cols-[minmax(200px,1.1fr)_minmax(90px,1.4fr)_80px_76px_96px_60px_52px] max-[1180px]:grid-cols-[minmax(200px,1.1fr)_minmax(90px,1.4fr)_80px_76px_60px_52px]";
const WIDE_ONLY = "max-[1180px]:hidden";
/** A list narrower than this (a window of 855 px, a panel drawn small) has no Refused column: the bot's name, its lane, what it holds, its day and Stop fit without the list sliding sideways. The count stays in the head's filter, in the row's hint and on the bot's card. */
const NARROW_PX = 600;
const GRID_NARROW = "grid items-center gap-x-2 px-3 grid-cols-[minmax(150px,1fr)_minmax(84px,1fr)_80px_76px_52px]";

const INK: Record<Ink, string> = { lime: "text-bid", sky: "text-side-sell", red: "text-ask", amber: "text-amber", dim: "text-fg-faint", fg: "text-fg" };

/** The head of the list: the screen's buttons. `bare`: the list itself is hidden or in a window, and its buttons stay on the screen as a bar. */
export function ListBar(props: {
  all: BotRow[];
  filter: Filter;
  onFilter: (f: Filter) => void;
  paused: boolean;
  onPause: () => void;
  onTold: (text: string, ok: boolean) => void;
  /** the Panels menu */
  panels: ReactNode;
  /** the bar stands without the list's head (the list is hidden): it says whose buttons these are */
  titled?: boolean;
}) {
  const { all, filter } = props;
  const presses = usePausePress(props.paused);
  const refused = all.reduce((s, r) => s + refusedToday(r), 0);
  const count = (w: World) => all.filter((r) => r.mode === w).length;
  const filters: { id: Filter; label: string; n: number }[] = [
    { id: "all", label: "All", n: all.length },
    { id: "live", label: "Live", n: count("live") },
    { id: "paper", label: "Paper", n: count("paper") },
    { id: "replay", label: "Replay", n: count("replay") },
    { id: "refused", label: "Refused", n: refused },
  ];
  return (
    <>
      {props.titled && <span className="mr-1.5 font-sans text-read font-semibold text-fg">Bots</span>}
      {/* the filters are one control of five choices: a track under them, the chosen one a step lighter. While the list has no bot
          (it is still being read) there is nothing to filter: five chips that cannot be pressed are not drawn (LEDGER 162) */}
      {all.length > 0 && (
        <span className="flex flex-wrap items-center gap-0.5 rounded-[8px] border border-ink-600 bg-ink-800 p-[2px]" role="radiogroup" aria-label="Show">
          {filters.map((f) => (
            <button
              key={f.id}
              type="button"
              role="radio"
              aria-checked={filter === f.id}
              className={CHIP}
              title={f.id === "refused" ? "Bots with a refusal today" : undefined}
              onClick={() => props.onFilter(f.id)}
              data-bots-filter={f.id}
            >
              {f.label}
              <span className={f.id === "refused" && f.n > 0 ? "text-amber" : filter === f.id ? "text-fg-dim" : undefined}>{f.n}</span>
            </button>
          ))}
        </span>
      )}
      <span className="ml-auto flex flex-wrap items-center justify-end gap-1" data-bots-actions>
        {props.panels}
        <button
          type="button"
          className={BTN_HEAD}
          onClick={(event) => presses(event) && props.onPause()}
          data-pause-bots
          title={pauseHint(props.paused)}
        >
          {props.paused ? "Resume all" : "Pause all"}
        </button>
        {/* nothing to stop: no button that cannot be pressed. Pause all stays: it holds the agents' proposals as well */}
        {all.length > 0 && <StopAll rows={all} onDone={props.onTold} />}
        <button type="button" className={BTN_LIME} onClick={openConnectBot} data-connect-bot>
          Connect a bot
        </button>
      </span>
    </>
  );
}

/** The gateway's figures a quiet desk has no use for: its streams and the exchange's 429 answers. They stand in the summary only when a 429 came. */
const QUIET = ["ws", "429"];

/** The same two at the foot of the screen, grey while nothing is wrong: no figure of the screen is lost, and five are read at a glance. */
export function GateFoot({ rows, door }: { rows: BotRow[]; door: GateDoor | undefined }) {
  const guard = useStore((s) => s.state?.rate_guard?.ip_429) as GuardPart | undefined;
  const tiles = gateTiles(rows, door, guard);
  return (
    <>
      {QUIET.map((k) => tiles.find((t) => t.key === k)!).map((t) => (
        <span key={t.key} className={cx("shrink-0 max-[1100px]:hidden", t.ink === "red" && "text-amber")} title={`${t.label}: ${t.value} · ${t.note.replace(/\n/g, " · ")}`} data-gate-foot={t.key}>
          {`${t.label} ${t.value}`}
        </span>
      ))}
    </>
  );
}

/** One row of figures for all bots: the day, the cost, and what the gateway measures (a 429 from the exchange joins them when one came). */
function Summary({ rows, door, look, yields }: { rows: BotRow[]; door: GateDoor | undefined; look: Look; yields: boolean }) {
  const guard = useStore((s) => s.state?.rate_guard?.ip_429) as GuardPart | undefined;
  const day = dayOfAll(rows, look);
  const tiles = gateTiles(rows, door, guard);
  const hit = tiles.find((t) => t.key === "429")?.ink === "red";
  const order = ["cost", "weight", "overhead", "trip", ...(hit ? ["429"] : [])];
  const figures = [
    { key: "day", label: "Today", value: day.text, note: "all bots", ink: day.ink },
    // a 429 is a warning, and a warning is amber; the gateway's "all is well" lime is the plain ink here
    ...order.map((k) => tiles.find((t) => t.key === k)!).map((t) => ({ key: t.key, label: t.label, value: t.value, note: t.note, ink: t.ink === "lime" ? ("fg" as Ink) : t.ink === "red" ? ("amber" as Ink) : t.ink })),
  ];
  return (
    // every figure is as wide as its own words and shares the room that is left; on a narrow panel the row breaks, and no word is cut
    // with Orders in flight open under the list a low window has no room for both: the figures give way first, so that the list keeps
    // two whole rows (owner 23.12: at 1280x720 half a row of the list was left)
    <div className={cx("flex shrink-0 flex-wrap gap-x-6 gap-y-2 border-b border-line px-3 pb-2.5 pt-2.5", yields && "[@media(max-height:859px)]:hidden")} data-gate-tiles>
      {figures.map((f) => (
        <div key={f.key} className="flex-[1_0_auto] whitespace-nowrap font-sans" data-gate-tile={f.key} title={`${f.label}: ${f.value} · ${f.note.replace(/\n/g, " · ")}`}>
          <div className={LABEL}>{f.label}</div>
          <div className={cx("text-hero-sm font-semibold", INK[f.ink])}>{f.value}</div>
          <div className="text-read text-fg-faint">{f.note.split("\n")[0]}</div>
        </div>
      ))}
    </div>
  );
}

/** Rows that are not here yet: grey bars, no spinner. */
function Loading({ error }: { error: string | null }) {
  return (
    <div className="flex flex-col" data-bots-loading>
      <span className={cx("px-3 pt-2.5 font-sans text-value", error ? "text-amber" : "sr-only")}>{error ? `No answer from the desk: ${error}` : "Loading the bots"}</span>
      {[0, 1, 2].map((i) => (
        <div key={i} className={cx(GRID, "opacity-60")} style={{ height: LANE }} aria-hidden="true">
          <div className="flex flex-col gap-1.5">
            <span className="h-[10px] w-[120px] rounded-full bg-ink-750" />
            <span className="h-[8px] w-[84px] rounded-full bg-ink-800" />
          </div>
          <span className="h-px bg-line-strong" />
          <span className="h-[10px] rounded-full bg-ink-800" />
          <span className="h-[10px] rounded-full bg-ink-800" />
        </div>
      ))}
    </div>
  );
}

export function BotsList(props: {
  /** the bots after the filter, in the order of the list */
  rows: BotRow[];
  /** every bot: the figures of the summary are of all of them */
  all: BotRow[];
  loading: boolean;
  error: string | null;
  door: GateDoor | undefined;
  chosen: number | null;
  onChoose: (id: number) => void;
  deskLive: boolean;
  stale: boolean;
  look: Look;
  motion: boolean;
  /** the sandbox: its bots and their orders are made up, whatever their mode says */
  demo?: boolean;
  /** Orders in flight is open under the list: on a low window the summary gives its room to the list's rows */
  yields?: boolean;
  onMotion: (on: boolean) => void;
  /** Reduce motion of Setup or of the system: the switch cannot turn the movement on */
  reduce: boolean;
  onTold: (text: string, ok: boolean) => void;
  /** what stands in the body when there is no bot at all */
  empty: ReactNode;
}) {
  const { rows, all, look } = props;
  const [box, width] = useWidth<HTMLDivElement>(900);
  const narrow = width < NARROW_PX;
  const grid = narrow ? GRID_NARROW : GRID;
  const [resume, resumeDialog] = useResume(all, look, props.onTold);
  if (props.loading) return <Loading error={props.error} />;
  if (all.length === 0) return <div className="bv-scroll min-h-0 flex-1 overflow-auto">{props.empty}</div>;
  return (
    <>
      {resumeDialog}
      <Summary rows={all} door={props.door} look={look} yields={props.yields === true} />
      <div ref={box} className="bv-scroll min-h-0 flex-1 overflow-auto" data-bots-list data-bots-narrow={narrow ? "" : undefined}>
        <div className={cx(grid, "sticky top-0 z-[2] h-[30px] bg-panel font-sans text-read text-fg-faint")} data-bots-columns>
          <span>Bot</span>
          <span className="flex min-w-0 items-center gap-2">
            {/* only a bot in Live sends to Hyperliquid: in the sandbox, and with Paper and Replay bots alone, the lane is not named after it
                (newcomer 23.12: the sandbox said "Orders on their way to Hyperliquid") */}
            <span className="truncate max-[1180px]:hidden" title={onTheirWay(all, props.demo === true)} data-bots-lane-name>
              {onTheirWay(all, props.demo === true)}
            </span>
            <span className="shrink-0" data-motion-switch>
              <Switch
                small
                checked={props.motion}
                disabled={props.reduce}
                label="Motion"
                title={props.reduce ? "Reduce motion is on in Setup, Workspace: the lanes and the book stay still" : "Motion of the lanes and the book: off keeps them still"}
                onChange={props.onMotion}
              />
            </span>
          </span>
          <span className="text-right">Position</span>
          <span className="text-right">Today</span>
          {!narrow && <span className={cx("text-right", WIDE_ONLY)}>Orders a minute</span>}
          {!narrow && <span className="text-right">Refused</span>}
          <span />
        </div>
        {rows.length === 0 && (
          <p className="px-3 py-3 font-sans text-value text-fg-faint" data-bots-none>
            No bot matches this filter.
          </p>
        )}
        <div className={cx("relative", props.stale && "opacity-60")} role="listbox" aria-label="Bots">
          {rows.map((row) => {
            const status = statusOf(row, props.deskLive);
            const c = cells(row, status.word, look);
            const tone = status.tone === "ask" ? "text-ask" : status.tone === "amber" ? "text-amber" : "text-fg-faint";
            const dot = status.tone === "ask" ? "bg-ask" : status.tone === "amber" ? "bg-amber" : status.word === "ON LINE" ? "bg-bid" : "bg-fg-faint";
            const chosen = props.chosen === row.id;
            return (
              <div
                key={row.id}
                role="option"
                tabIndex={0}
                className={cx(grid, "group relative cursor-pointer font-sans text-value outline-none transition-colors duration-150 hover:bg-ink-800/60 focus-visible:bg-ink-800/60", chosen && "!bg-ink-800")}
                style={{ height: LANE }}
                data-bot-row={row.id}
                aria-selected={chosen}
                title={[row.name, WORLD_NAME[row.mode], c.market, c.status, clientWord(row, c.client), narrow && refusedToday(row) > 0 ? `${c.refused} refused today` : ""].filter(Boolean).join(" · ")}
                onClick={() => props.onChoose(row.id)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
                  e.preventDefault();
                  props.onChoose(row.id);
                }}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className={cx("h-[6px] w-[6px] shrink-0 rounded-full", dot)} />
                    <span className="truncate font-medium text-fg">{row.name}</span>
                    {row.sample && (
                      <span className="shrink-0 rounded-[5px] border border-line-strong px-1 text-read text-fg-dim" title="KERF's own sample bot: simulated money, it stops by itself" data-bot-sample>
                        sample
                      </span>
                    )}
                  </div>
                  <div className="flex gap-1.5 pl-[14px] text-read">
                    <span className={cx("shrink-0", row.mode === "live" ? "text-lime" : "text-fg-faint")} data-world={row.mode}>
                      {WORLD_NAME[row.mode]}
                    </span>
                    <span className={cx("truncate", tone)} data-bot-status={status.word}>
                      {`${c.market} · ${c.status}`}
                    </span>
                  </div>
                </div>
                <span aria-hidden="true" />
                <span className={cx("truncate text-right", c.position === "flat" ? "text-fg-faint" : "text-fg")}>{c.position}</span>
                <span className={cx("truncate text-right", c.pnl ? INK[c.pnlInk === "dim" ? "fg" : c.pnlInk] : "text-fg-faint")}>{c.pnl}</span>
                {!narrow && <span className={cx("truncate text-right text-fg-dim", WIDE_ONLY)}>{c.ordersMin}</span>}
                {!narrow && (
                  <span className={cx("truncate text-right", INK[c.refusedInk])} data-bot-refused>
                    {c.refused}
                  </span>
                )}
                <span className="flex items-center justify-end gap-px opacity-[0.55] transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 group-aria-selected:opacity-100">
                  {status.act === "resume" && (
                    <button
                      type="button"
                      className={ICON_BTN}
                      aria-label={`Resume ${row.name}`}
                      title={`Resume ${row.name}`}
                      data-row-resume={row.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        resume(row);
                      }}
                    >
                      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                        <path d="M2.5 1.5v7l6-3.5z" fill="currentColor" />
                      </svg>
                    </button>
                  )}
                  <StopMenu row={row} onDone={props.onTold} compact />
                </span>
              </div>
            );
          })}
          {/* the lanes of all rows are one canvas, laid over the lane column of the same grid */}
          <div className={cx(grid, "pointer-events-none absolute inset-0 !items-start")}>
            <BotsFlow rows={rows} motion={props.motion} className="col-start-2" />
          </div>
        </div>
      </div>
    </>
  );
}
