// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The chosen bot's card (v1.3.1, look-131: kerf-bots-v5), the right panel of the BOTS screen. From the top: what the bot does now and
// where, Move to Live, Resume and Stop; its world (Paper or Replay, Chaos, the delay to the exchange, the recording); its limits with what
// is used of each, and Edit; the figures of its day; what protects its positions; its journal in human lines; and, folded, the cost
// breakdown, its reads of the market, the checklist, and its address and token. Everything the card had before is here or one press away.
// What sends or stops orders is the same requests with the same guards: Stop's menu, the second click of Rotate token and Start over,
// the bot's name typed in Move to Live. There is no way around the checklist: the server checks a move again.

import { copyOut } from "../../copyOut";
import { deskTimeTip, deskZoneName, useDeskZone } from "../../deskTime";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  chaosHere,
  chaosMinutes,
  checklistLine,
  heldText,
  inSandbox,
  limitsUse,
  liveBlockers,
  nextStep,
  refusedToday,
  removeAsks,
  statusOf,
  tapeLine,
  tied,
  type BotRow,
  type TapeStart,
  type World,
} from "../../botsDesk";
import { botsApi } from "../../botsDeskApi";
import { cells, clientWord, costParts, foldRoutine, journalLines, protection, readsText, scope, shareFigures, type Ink, type Look } from "../../botsLook";
import { clock } from "../../botsPanels";
import { BotFormError, limitsChange, limitsDraft, type BotField, type LimitsDraft } from "../../connectBot";
import { cx, networkWord } from "../../format";
import { labelOf, noListWords, pickables, takenBy, takenIn } from "../../marketPick";
import { secondOfDouble } from "../../pressGuard";
import { useShare } from "../../shareMode";
import { get, useStore } from "../../store";
import { Check } from "../Check";
import { MarketPicker, useBotRows } from "../MarketPicker";
import { Select } from "../Select";
import { ErrorLine, Modal, Toggle } from "../ui";
import { ConfirmModal } from "../header/Modal";
import { useResume } from "./BotResume";
import { StopMenu } from "./BotStop";
import { LimitFields } from "./LimitFields";
import { Switch } from "./Switch";
import { BTN, BTN_ARMED, BTN_QUIET, CHIP, CUT, KV, LABEL, PART, SEG_GROUP } from "./look";

const LATENCIES = [
  { value: "laptop", label: "laptop, 380 ms" },
  { value: "server", label: "server, 75 ms" },
  { value: "none", label: "none" },
];

const TAPE_STARTS = [
  { value: "soon", label: "within 5 min (1m, 5m candles)" },
  { value: "hour", label: "at its minute of the hour (up to 1h candles)" },
];

/** The world of a bot as the screen says it. */
export const WORLD_NAME: Record<World, string> = { paper: "Paper", replay: "Replay", live: "Live" };

const ink = (i: Ink) => `bv-ink-${i}`;

/** "ON LINE" reads "On line": the status in ordinary letters. */
export const sentence = (words: string): string => {
  const low = words.toLowerCase();
  return low.charAt(0).toUpperCase() + low.slice(1);
};

type Told = (text: string, ok: boolean) => void;

/** A part of the card that opens on a press: its name on the left, a word of what is inside on the right. */
function Fold({ title, hint, children, open: start = false, data }: { title: string; hint?: string; children: ReactNode; open?: boolean; data?: string }) {
  const [open, setOpen] = useState(start);
  return (
    <div className={cx(PART, "break-inside-avoid")} data-fold={data}>
      <button
        type="button"
        className="flex w-full cursor-pointer items-baseline gap-3 bg-transparent text-left font-sans text-value text-fg-dim hover:text-fg"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="flex-1 font-medium">{title}</span>
        {hint && !open && <span className="min-w-0 truncate text-fg-faint">{hint}</span>}
        <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cx("shrink-0 self-center transition-transform duration-150", open && "rotate-180")}>
          <path d="M1.5 3 4 5.5 6.5 3" />
        </svg>
      </button>
      {open && <div className="mt-2 flex flex-col gap-2">{children}</div>}
    </div>
  );
}

function useTapes(): string[] {
  const [tapes, setTapes] = useState<string[]>([]);
  useEffect(() => {
    get<unknown>("/api/l2/recordings").then(
      (answer) => {
        const list = Array.isArray(answer) ? answer : ((answer as { recordings?: unknown[] })?.recordings ?? []);
        setTapes(list.map((r) => String((r as { name?: string; file?: string }).file ?? (r as { name?: string }).name ?? "")).filter(Boolean));
      },
      () => setTapes([]),
    );
  }, []);
  return tapes;
}

// ---------------------------------------------------------------- the world

function WorldBox({ row, onTold }: { row: BotRow; onTold: Told }) {
  const tapes = useTapes();
  const [tape, setTape] = useState(row.tape ?? "");
  const [start, setStart] = useState<TapeStart>("soon");
  const full = tied(row.state);
  const move = async (world: World, extra: { tape?: string; start?: TapeStart; run_in?: boolean } = {}) => {
    try {
      await botsApi.world(row.id, { world, ...extra });
      onTold(world === "replay" && row.mode === "replay" ? `${row.name}: the recording plays from its start` : `${row.name} moved to ${world.toUpperCase()}`, true);
      return true;
    } catch (e) {
      onTold((e as Error).message, false);
      return false;
    }
  };
  const option = (options: Record<string, unknown>) => void botsApi.options(row.id, options).catch((e: Error) => onTold(e.message, false));
  const why = (w: World): string | undefined =>
    row.mode === w ? undefined : full ? "The world still holds something: see below" : w === "replay" && !tape ? "Choose a recording first" : undefined;
  return (
    <div className="flex break-inside-avoid flex-col gap-2" data-bot-world>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className={cx(SEG_GROUP, "min-w-0 flex-1")} role="radiogroup" aria-label="World" data-world-switch>
          {(["paper", "replay"] as World[]).map((w) => (
            <button
              key={w}
              type="button"
              role="radio"
              aria-checked={row.mode === w}
              disabled={full || row.mode === w || (w === "replay" && !tape)}
              title={why(w)}
              className={cx(CHIP, "flex-1 justify-center disabled:aria-checked:opacity-100 disabled:aria-checked:hover:text-fg")}
              onClick={() => void move(w, w === "replay" ? { tape, start } : {})}
            >
              {WORLD_NAME[w]}
            </button>
          ))}
        </div>
        {row.mode === "live" ? (
          <span className="font-sans text-value text-fg-faint">Chaos is off in Live</span>
        ) : (
          <Switch
            checked={row.chaos}
            onChange={(chaos) => option({ chaos })}
            label="Chaos"
            disabled={!!row.sample}
            title={row.sample ? "The sample bot stays in Paper, without Chaos" : "Chaos: the desk makes trouble for this bot on purpose (a 429, a lost answer, dropped sockets, slow answers) and the checklist counts how it copes"}
            data={{ "data-chaos-switch": "" }}
          />
        )}
      </div>
      {row.mode === "paper" && (
        <div className="flex items-center justify-between gap-3 font-sans text-value text-fg-dim">
          <span>Delay to the exchange</span>
          <Select
            size="sm"
            className="w-auto"
            label="Delay to the exchange"
            value={row.latency}
            options={LATENCIES}
            onChange={(latency) => void botsApi.world(row.id, { latency }).catch((err: Error) => onTold(err.message, false))}
            data={{ "latency-select": "" }}
          />
        </div>
      )}
      {row.mode !== "live" && (
        <div className="flex items-center justify-between gap-3 font-sans text-value text-fg-dim">
          <span>Recording</span>
          <Select
            size="sm"
            className="w-auto max-w-[190px]"
            label="Tape"
            value={tape}
            placeholder={tapes.length ? "choose a recording" : "no recording yet"}
            disabled={!tapes.length}
            title={tapes.length ? "A recording of one market, for Replay" : "No recording yet: record a book in Review, Replay Lab"}
            options={tapes.map((t) => ({ value: t, label: t }))}
            onChange={setTape}
            data={{ "tape-select": "" }}
          />
        </div>
      )}
      {row.mode !== "live" && tape && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 font-sans text-value text-fg-dim">
          <span>Starts</span>
          <Select size="sm" className="w-auto max-w-[190px]" label="When the recording starts" value={start} options={TAPE_STARTS} onChange={(v) => setStart(v as TapeStart)} data={{ "tape-start": "" }} />
          {row.mode === "replay" && (
            <button type="button" className={BTN} disabled={full} data-tape-again onClick={() => void move("replay", { tape, start })}>
              Play from the start
            </button>
          )}
        </div>
      )}
      {tapeLine(row) && (
        <p className="whitespace-normal font-sans text-read text-fg-dim" data-tape-line>
          {tapeLine(row)}
        </p>
      )}
      {full && (
        <p className="whitespace-normal font-sans text-read text-amber" data-world-held>
          {heldText(row)}
        </p>
      )}
    </div>
  );
}

/** Move to Live: the scope, the checklist, the run-in, and the bot's name typed to confirm. */
function MoveLive({ row, deskLive, onClose, onMove }: { row: BotRow; deskLive: boolean; onClose: () => void; onMove: (runIn: boolean) => void }) {
  const [typed, setTyped] = useState("");
  // the Markets tile opens the same choice as the bot's settings, the whole width of the dialog
  const [marketsOpen, setMarketsOpen] = useState(false);
  const [marketsTold, setMarketsTold] = useState<{ text: string; ok: boolean } | null>(null);
  // the run-in: on unless the person turns it off (the journal says so)
  const [runIn, setRunIn] = useState(true);
  const share = useShare();
  const look: Look = { hideUsd: share.on && share.amounts, now: Date.now() };
  // the same list and the same count as the card's (newcomer 23.12: the card said "0 of 6", this window "0 of 0"). Item 6 is the run-in
  // in Live itself: it cannot be passed before the move, so it stands here as what comes next, not as a warning
  const items = row.checklist?.items ?? [];
  const done = items.filter((i) => i.ok).length;
  const hello = useStore((s) => s.hello);
  const of = (k: string) => scope(row, look).find((l) => l.k === k)?.v ?? "—";
  const lines = [
    { k: "Markets", v: row.coins.length ? row.coins.join(" · ") : "all" },
    { k: "Max order", v: of("max order") },
    { k: "Max position", v: of("max position") },
    { k: "Day loss", v: of("day loss") },
    { k: "If silent", v: of("silence") },
    { k: "Leverage", v: row.max_leverage ? `≤ ${row.max_leverage}×` : "market max" },
  ];
  const ok = typed.trim() === row.name;
  return (
    <Modal
      title={
        <span className="flex flex-col gap-1">
          <span className="text-read text-lime">
            {WORLD_NAME[row.mode]} → Live
          </span>
          <span className="text-hero font-semibold text-fg">Move {row.name} to Live</span>
          <span className="text-title font-normal text-fg-faint">From here its orders go to Hyperliquid with real money.</span>
        </span>
      }
      label={`Move ${row.name} to LIVE`}
      onClose={onClose}
      width={620}
      className="bv bv-modal"
      footer={
        <>
          <span className="mr-auto text-value text-fg-faint">
            Desk in {deskLive ? "Live" : "Paper"}
            {networkWord(hello) && ` · ${networkWord(hello)}`}
          </span>
          <button type="button" className="bv-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="bv-btn-lime" disabled={!ok} onClick={() => onMove(runIn)} data-move-live-confirm>
            Move to Live
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-4" data-move-live-dialog>
        <div className="grid grid-cols-3 gap-2">
          {lines.map((l) => (
            <div key={l.k} className={cx("rounded-[10px] bg-ink-800 px-3 py-2", l.k === "Markets" && marketsOpen && "col-span-3")} data-move-live-line={l.k}>
              <div className="text-read text-fg-faint">{l.k}</div>
              {l.k === "Markets" ? <Markets row={row} world="live" tile onOpen={setMarketsOpen} onTold={(text, ok) => setMarketsTold({ text, ok })} /> : <div className="mt-1 text-title">{l.v}</div>}
            </div>
          ))}
        </div>
        {marketsTold && (
          <p className={cx("whitespace-normal text-read", marketsTold.ok ? "text-fg-dim" : "text-amber")} data-move-live-markets-told>
            {marketsTold.text}
          </p>
        )}
        {items.length > 0 && (
          <div data-move-live-checklist>
            <div className={cx(LABEL, "mb-2")}>
              Checklist, recommended: {done} of {items.length} passed. Not required to move.
            </div>
            {items.map((i) => (
              <div key={i.n} className="flex gap-2 py-1 text-title" data-move-live-check={i.n}>
                <span className={i.ok ? "text-bid" : i.n === 6 ? "text-fg-faint" : "text-amber"} aria-hidden="true">
                  {i.ok ? "✓" : i.n === 6 ? "○" : "!"}
                </span>
                <span className="whitespace-normal">{i.what}</span>
              </div>
            ))}
          </div>
        )}
        <div className="rounded-[10px] bg-ink-800 px-3 py-2.5" data-move-live-run-in>
          <Toggle
            size="setup"
            checked={runIn}
            onChange={setRunIn}
            label="Run-in"
            hint={runIn ? `First 20 fills capped at ${share.on && share.amounts ? "a small size" : "$50"} an order; the desk refuses larger ones.` : "Off: it trades its full size from the first order."}
          />
        </div>
        {!deskLive && <p className="whitespace-normal text-title text-amber">The desk is in PAPER: a LIVE bot is refused until the desk is LIVE.</p>}
        <label className="flex flex-col gap-1.5 text-value text-fg-faint">
          Type the bot's name to confirm
          <input className="bv-input" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={row.name} aria-label="The bot's name" data-move-live-name />
        </label>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- the checklist

function ChecklistBox({ row, onTold }: { row: BotRow; onTold: Told }) {
  const items = row.checklist?.items ?? [];
  const toggle = (options: Record<string, unknown>) => void botsApi.options(row.id, options).catch((e: Error) => onTold(e.message, false));
  return (
    <>
      <span className="font-sans text-read text-fg-faint">{checklistLine(row)}</span>
      <ol className="flex flex-col gap-1" data-checklist>
        {items.map((item) => {
          const failed = Array.isArray(item.failed) ? (item.failed as { at_ms?: number; situation?: string; what?: string }[]) : [];
          return (
            <li key={item.n} data-check-item={item.n} data-ok={item.ok}>
              <div className="flex gap-2 whitespace-normal font-sans text-value">
                <span className={item.ok ? "text-bid" : failed.length ? "text-amber" : "text-fg-faint"} aria-hidden="true">
                  {item.ok ? "✓" : failed.length ? "✕" : "○"}
                </span>
                <span className={item.ok ? "text-fg-dim" : "text-fg"}>{`${item.n}. ${item.what}`}</span>
              </div>
              {item.n === 1 && chaosMinutes(row) && (
                <p className="ml-5 whitespace-normal font-sans text-read text-fg-faint" data-chaos-minutes>
                  {chaosMinutes(row)}
                </p>
              )}
              {failed.map((f, k) => (
                <p key={k} className="ml-5 whitespace-normal font-sans text-read text-fg-faint">
                  {`${f.at_ms ? clock(f.at_ms) : ""} ${f.situation ?? ""} — ${f.what ?? ""}`}
                </p>
              ))}
              {item.n === 5 && row.mode !== "live" && (
                <Check top className="ml-5 whitespace-normal text-value text-fg-faint" checked={row.ack_host_risk} onChange={(ack_host_risk) => toggle({ ack_host_risk })} data={{ "ack-host-risk": true }}>
                  I have read: a position without an exchange stop is not protected when this machine stops
                </Check>
              )}
            </li>
          );
        })}
      </ol>
      <div className="flex items-center gap-2">
        <p className="flex-1 whitespace-normal font-sans text-value text-fg" data-next-step>
          Next: {nextStep(row)}
        </p>
        {row.mode !== "live" && <StartOver row={row} onTold={onTold} />}
      </div>
    </>
  );
}

function StartOver({ row, onTold }: { row: BotRow; onTold: Told }) {
  const [armed, setArmed] = useState(false);
  const run = () => {
    if (!armed) return setArmed(true);
    setArmed(false);
    void botsApi.startOver(row.id).then(
      () => onTold(`${row.name}'s checklist starts from 0`, true),
      (e: Error) => onTold(e.message, false),
    );
  };
  return (
    <button type="button" className={cx(BTN, "h-auto min-h-[26px] !whitespace-normal py-1 text-left", armed && BTN_ARMED)} onClick={(event) => !secondOfDouble(event, false) && run()} onBlur={() => setArmed(false)} data-start-over>
      {armed ? `Start ${row.name}'s checklist from 0` : "Start over"}
    </button>
  );
}

// ---------------------------------------------------------------- the markets and the limits

/**
 * The bot's name, whole (a long one breaks onto a second line and is never cut), and the way to change it: Connect a bot names a
 * bot bot-1 at one press, so the person names it here. The name is a label: the address, the markets and the limits stay.
 */
function BotName({ row, onTold }: { row: BotRow; onTold: Told }) {
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [bad, setBad] = useState("");
  const close = () => (setTyped(null), setBad(""));
  const save = async () => {
    const name = (typed ?? "").trim();
    if (!name) return setBad("A bot needs a name.");
    if (name === row.name) return close();
    setBusy(true);
    try {
      const answer = await botsApi.rename(row.id, name);
      onTold(`${row.name} is ${answer.bot.name} now`, true);
      close();
    } catch (e) {
      const status = (e as { status?: number }).status;
      setBad(status === 404 || status === 405 ? "This KERF cannot rename a bot yet: update KERF." : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (typed === null)
    return (
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1 font-sans text-title font-semibold text-fg [overflow-wrap:anywhere]" data-bot-name>
          {row.name}
          {row.sample && (
            <span className="ml-2 rounded-[5px] border border-line-strong px-1 align-middle text-read font-normal text-fg-dim" title="KERF's own sample bot: simulated money, it stops by itself" data-bot-sample>
              sample
            </span>
          )}
        </div>
        {!row.sample && (
          <button type="button" className={BTN} title="Change the bot's name. Its address, markets and limits stay as they are" onClick={() => setTyped(row.name)} data-rename-bot>
            Rename
          </button>
        )}
      </div>
    );
  return (
    <div className="flex flex-col gap-1.5" data-bot-name-edit>
      <div className="flex items-center gap-1.5">
        <input
          className="bv-input min-w-0 flex-1"
          value={typed}
          maxLength={40}
          autoFocus
          aria-label="The bot's name"
          onChange={(e) => (setTyped(e.target.value), setBad(""))}
          onKeyDown={(e) => {
            if (e.key === "Enter") void save();
            if (e.key === "Escape") (e.stopPropagation(), close());
          }}
          data-bot-name-field
        />
        <button type="button" className={BTN} disabled={busy} onClick={() => void save()} data-bot-name-save>
          Save
        </button>
        <button type="button" className={BTN} disabled={busy} onClick={close}>
          Cancel
        </button>
      </div>
      {bad && <span className="font-sans text-read text-amber" data-bot-name-bad>{bad}</span>}
    </div>
  );
}

/**
 * A bot's markets, in its card and in Move to Live (`world`: the world they are checked against, its own by default): the names
 * as the desk shows them (HYPE/USDC for the spot coin @107), a market another bot of that world has in amber with its name, and Edit:
 * the market picker of Connect a bot. The server checks again and says why when it refuses.
 */
function Markets({ row, onTold, world, tile, onOpen }: { row: BotRow; onTold: Told; world?: string; tile?: boolean; onOpen?: (open: boolean) => void }) {
  const markets = useStore((s) => s.markets);
  const all = useMemo(() => pickables(markets), [markets]);
  const rows = useBotRows();
  const target = world ?? row.mode;
  const taken = useMemo(() => takenIn(rows, target, row.id), [rows, target, row.id]);
  const [editing, setEditing] = useState<string[] | null>(null);
  const [bad, setBad] = useState(false);
  // what the field holds this instant: Save reads it right after the field gave up the name still typed in it
  const held = useRef<{ coins: string[] | null; bad: boolean }>({ coins: null, bad: false });
  const change = (coins: string[] | null) => {
    held.current.coins = coins;
    setEditing(coins);
  };
  const invalid = (now: boolean) => {
    held.current.bad = now;
    setBad(now);
  };
  const open = (coins: string[] | null) => {
    change(coins);
    onOpen?.(coins !== null);
  };
  const names = (coins: string[]) => coins.map((c) => labelOf(all, c)).join(", ");
  if (editing === null) {
    // a bot with no list works beside the others (owner 23.12): it has every market that is not named for another bot, and of two bots
    // with no list a market is the one's that is on it. Only a market that two lists name is a clash
    return (
      <span className={cx("flex min-w-0 flex-col gap-1", !tile && "items-end")} data-markets-view>
        <span className={cx("flex flex-wrap items-center gap-x-1.5 gap-y-1", tile ? "mt-1 text-title" : "justify-end")}>
          {row.coins.length
            ? row.coins.map((coin, i) => {
                const by = takenBy(taken, coin);
                return (
                  <span key={coin} className={by ? "text-amber" : undefined} data-market-shown={coin} data-taken={by ?? undefined}>
                    {labelOf(all, coin)}
                    {by ? ` · ${by}` : ""}
                    {i < row.coins.length - 1 ? "," : ""}
                  </span>
                );
              })
            : noListWords(taken)}
          {row.mode !== "replay" && (
            <button type="button" className={BTN_QUIET} onClick={() => open(row.coins)} data-edit-markets>
              Edit
            </button>
          )}
        </span>
        {row.coins.some((c) => takenBy(taken, c)) && (
          <span className="whitespace-normal text-read text-amber" data-markets-clash>
            {`a market is one bot's${target === "live" ? " in LIVE" : ""}: change the markets in amber`}
          </span>
        )}
      </span>
    );
  }
  const save = () => {
    // a name still typed in the field goes in now. The field kept the focus while the button went down (below), so the chip that a
    // name becomes cannot wrap the row and move Save from under the pointer between the press and the release
    const field = document.activeElement;
    if (field instanceof HTMLInputElement) field.blur();
    if (held.current.bad) return;
    const coins = held.current.coins ?? editing;
    void botsApi.options(row.id, { coins }).then(
      () => {
        open(null);
        onTold(`${row.name} trades ${coins.length ? names(coins) : noListWords(taken) === "all" ? "every market the desk allows" : "every market that is not another bot's"}`, true);
      },
      (e: Error) => onTold(e.message, false),
    );
  };
  return (
    // Save and Cancel beside the field, at its first line, on the card and in the dialog: the list opens under the field alone and never covers
    // them, and names that wrap the field to another line move neither
    <span className={cx("flex items-start gap-1.5", tile ? "mt-1.5" : "w-full min-w-0")} data-markets-edit>
      <span className="min-w-0 flex-1">
        <MarketPicker value={editing} onChange={change} onInvalid={invalid} world={target} self={row.id} rows={rows ?? undefined} compact autoFocus onEnter={save} />
      </span>
      <span className="flex shrink-0 gap-1">
        <button type="button" className={BTN} onMouseDown={(e) => e.preventDefault()} onClick={save} disabled={bad}>
          Save
        </button>
        <button type="button" className={BTN} onMouseDown={(e) => e.preventDefault()} onClick={() => open(null)}>
          Cancel
        </button>
      </span>
    </span>
  );
}

const LIMIT_NAME: Record<string, string> = {
  "Position/market": "Position, a market",
  "All markets": "Position, all markets",
  "Day loss": "Loss today",
  // the limit counts new and changed orders; the list and Today count every order, those that close too: 1 stood beside "0 of 60" under one name
  "Orders/min": "New orders a minute",
};
const COST_NAME: Record<string, string> = { "HL fee": "Hyperliquid fee", price: "Price against mid", "markout 30s": "Markout, 30 s", KERF: "KERF fee" };
const SCOPE_NAME: Record<string, string> = { "max order": "Max order", "day loss": "At the day's loss limit", silence: "If silent", "run-in": "Run-in" };

function LimitsBox({ row, onTold, look }: { row: BotRow; onTold: Told; look: Look }) {
  const keep = () =>
    void botsApi.options(row.id, { limits: {} }).then(
      () => onTold("Limits saved", true),
      (e: Error) => onTold(e.message, false),
    );
  // the form of Connect a bot, filled with what the bot has now
  const [draft, setDraft] = useState<LimitsDraft | null>(null);
  const [bad, setBad] = useState<{ words: string; field: BotField | null } | null>(null);
  // the markets are being changed in their row
  const [picking, setPicking] = useState(false);
  const save = async (made: LimitsDraft) => {
    try {
      await botsApi.options(row.id, limitsChange(made));
      setDraft(null);
      setBad(null);
      onTold(made.noLimits ? `${row.name} has no limits` : "Limits saved", true);
    } catch (e) {
      setBad({ words: (e as Error).message, field: e instanceof BotFormError ? e.field : null });
    }
  };
  const head = (
    <div className="flex items-center justify-between">
      <span className={LABEL}>Limits</span>
      {!draft && (
        <button type="button" className={BTN_QUIET} onClick={() => setDraft(limitsDraft(row))} data-limits-open>
          Edit
        </button>
      )}
    </div>
  );
  if (draft)
    return (
      <div className={cx(PART, "flex flex-col gap-3")} data-limits data-limits-edit>
        {head}
        <LimitFields
          draft={draft}
          onChange={setDraft}
          bad={bad?.field ?? null}
          noLimitsWords="No limits: any size and leverage the account allows, on this bot's markets. Pause and Stop all work as always."
        />
        {bad && <ErrorLine message={bad.words} />}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={cx(BTN, "h-auto min-h-[26px] !whitespace-normal py-1")} onClick={() => void save(draft)} data-limits-save>
            {row.mode === "live" ? "Save: they hold in LIVE at once" : "Save limits"}
          </button>
          <button type="button" className={BTN} onClick={() => (setDraft(null), setBad(null))}>
            Cancel
          </button>
        </div>
      </div>
    );
  const uses = limitsUse(row);
  const order = uses[0];
  const scoped = scope(row, look).filter((l) => l.k in SCOPE_NAME && l.k !== "max order");
  return (
    <div className={cx(PART, "break-inside-avoid")} data-limits>
      {head}
      {row.limits.unchecked && (
        <div className="mb-2 mt-1 flex flex-col items-start gap-1.5" data-limits-unchecked>
          <p className="whitespace-normal font-sans text-value text-fg">
            <span className="text-amber" aria-hidden="true">
              ▲{" "}
            </span>
            Made by a pre-release build: check its limits. “no limit” below means none; in LIVE the bot only closes until they are saved.
          </p>
          <button type="button" className={BTN} onClick={keep}>
            Save these limits
          </button>
        </div>
      )}
      {uses.slice(1).map((u) => {
        const money = u.limit.includes("$");
        const tone = u.tone === "ask" ? "text-ask" : u.tone === "amber" ? "text-amber" : "text-fg";
        return (
          <div key={u.label} data-limit-use={u.label}>
            <div className={KV}>
              <span className="text-fg-dim">{LIMIT_NAME[u.label] ?? u.label}</span>
              {u.share === null ? (
                <span className="text-fg-faint">no limit</span>
              ) : (
                <span className={tone}>
                  {u.sign && <span aria-hidden="true">{u.sign} </span>}
                  {look.hideUsd && money ? `${Math.round(u.share * 100)}%` : u.now}
                  <span className="text-fg-faint"> of {look.hideUsd && money ? "its limit" : u.limit}</span>
                </span>
              )}
            </div>
            {u.share !== null && (
              // the bar of a limit ends with the cut of the KERF sign, the used part and the track alike (look-131, the cut, variant 1)
              <div className={cx("relative mb-1 h-[6px] bg-ink-750", CUT)} data-limit-bar>
                <div
                  className={cx("h-full transition-[width] duration-150", CUT, u.share > 0 && "min-w-[6px]", u.tone === "ask" ? "bg-ask" : u.tone === "amber" ? "bg-amber" : "bg-fg-faint")}
                  style={{ width: `${Math.min(100, Math.round(u.share * 100))}%` }}
                  data-limit-used
                />
              </div>
            )}
          </div>
        );
      })}
      {/* the field and its two buttons have the whole width of the column, under the word: beside it Cancel stood on the next column's words */}
      <div className={cx(KV, "items-start", picking && "flex-wrap")}>
        <span className="shrink-0 text-fg-dim">Markets</span>
        <Markets row={row} onTold={onTold} onOpen={setPicking} />
      </div>
      <div className={KV}>
        <span className="text-fg-dim">{order.label === "Order" ? "Max order" : "Max order, run-in"}</span>
        <span className={order.limit === "—" ? "text-fg-faint" : undefined}>{order.limit === "—" ? "no limit" : look.hideUsd ? "set" : order.limit}</span>
      </div>
      <div className={KV}>
        <span className="text-fg-dim">Leverage</span>
        <span className={row.max_leverage ? undefined : "text-fg-faint"}>{row.max_leverage ? `up to ${row.max_leverage}×` : "market max"}</span>
      </div>
      {scoped.map((l) => (
        <div key={l.k} className={KV}>
          <span className="text-fg-dim">{SCOPE_NAME[l.k]}</span>
          <span className={cx("text-right", (l.v === "no limit" || l.v === "off") && "text-fg-faint")}>{l.v}</span>
        </div>
      ))}
    </div>
  );
}

function NewToken({ row, onTold }: { row: BotRow; onTold: Told }) {
  const [armed, setArmed] = useState(false);
  const [made, setMade] = useState<string | null>(null);
  const run = () => {
    if (!armed) return setArmed(true);
    setArmed(false);
    void botsApi.newToken(row.id).then(
      (a) => setMade(a.base_url),
      (e: Error) => onTold(e.message, false),
    );
  };
  return (
    <>
      <button type="button" className={cx(BTN, armed && BTN_ARMED)} onClick={(event) => !secondOfDouble(event, false) && run()} onBlur={() => setArmed(false)} data-new-token>
        {armed ? "Click again: the old token stops" : "Rotate token"}
      </button>
      {made && (
        <Modal
          title={`New token of ${row.name}`}
          onClose={() => setMade(null)}
          width={560}
          className="bv bv-modal"
          footer={
            <>
              <button type="button" className="bv-btn" onClick={() => void copyOut(made, "the bot's address", { secret: true })} data-new-token-copy>
                Copy
              </button>
              <button type="button" className="bv-btn-lime" onClick={() => setMade(null)}>
                Done
              </button>
            </>
          }
        >
          <div data-new-token-dialog>
            <p className="mb-2 whitespace-normal text-title">The old token opens nothing from now on. This address is shown once: put it in the bot now.</p>
            <p className="bv-input mono select-all break-all">{made}</p>
          </div>
        </Modal>
      )}
    </>
  );
}

// ---------------------------------------------------------------- the card

export function BotCard({
  row,
  deskLive,
  onTold,
  look,
  base,
  head,
}: {
  row: BotRow;
  deskLive: boolean;
  onTold: Told;
  look: Look;
  /** the gateway's address a bot is given, without its token */
  base: string;
  /** the head of the panel */
  head: ReactNode;
}) {
  useDeskZone();
  const status = statusOf(row, deskLive);
  const c = cells(row, status.word, look);
  const [liveOpen, setLiveOpen] = useState(false);
  const [resume, resumeDialog] = useResume([row], look, onTold);
  // Remove asks in the desk's own dialog, as every other question of the desk does (it asked in the browser's: a grey system box with the
  // page's address for a title, over a desk that has its own)
  const [removeOpen, setRemoveOpen] = useState(false);
  const remove = () => setRemoveOpen(true);
  const moveLive = async (runIn: boolean) => {
    try {
      await botsApi.world(row.id, { world: "live", run_in: runIn });
      onTold(`${row.name} moved to LIVE`, true);
      setLiveOpen(false);
    } catch (e) {
      onTold((e as Error).message, false);
    }
  };
  const cost = costParts(row);
  const lines = useMemo(() => journalLines(row, look), [row, look]);
  const [routineOpen, setRoutineOpen] = useState(false);
  const shown = useMemo(() => foldRoutine(lines, routineOpen), [lines, routineOpen]);
  const figures = shareFigures(row);
  // KERF's own sample bot stays in Paper: the button is there, pale, and says why
  const blockers = row.sample ? ["the sample bot stays in Paper"] : liveBlockers(row);
  const refused = refusedToday(row);
  const statusInk = status.tone === "ask" ? "text-ask" : status.tone === "amber" ? "text-amber" : "text-fg";
  const dot = status.tone === "ask" ? "bg-ask" : status.tone === "amber" ? "bg-amber" : status.word === "ON LINE" ? "bg-bid" : "bg-fg-faint";
  const items = row.checklist?.items ?? [];
  const filled = (row.state?.costs?.fills ?? 0) > 0;
  const today: { k: string; v: string; ink?: string; data?: string }[] = [
    { k: "Position", v: c.position },
    { k: "P&L", v: c.pnl || "no fills yet", ink: c.pnl ? ink(c.pnlInk === "dim" ? "fg" : c.pnlInk) : "text-fg-faint" },
    { k: "Fills", v: figures.fills },
    { k: "Filled as maker", v: c.maker || "no fills yet", ink: c.maker ? undefined : "text-fg-faint" },
    // the cost is the fee less the markout 30 s after a fill: with a fill and no markout yet it is not "no fills"
    { k: "Cost", v: c.cost ? `${c.cost} bps` : filled ? "30 s after a fill" : "no fills yet", ink: c.cost ? undefined : "text-fg-faint" },
    { k: "Slowest answers, p95", v: c.p95 ? `${c.p95} ms` : "not measured yet", ink: c.p95 ? undefined : "text-fg-faint" },
    { k: "Orders a minute", v: c.ordersMin || "0" },
    { k: "Requests a minute", v: c.weightMin || "not measured yet", ink: c.weightMin ? undefined : "text-fg-faint" },
    { k: "Refused", v: String(refused), ink: refused > 0 ? "text-amber" : "text-fg-faint", data: "refused" },
    { k: "Last request", v: c.last === "never" ? "never" : `${c.last} ago`, ink: "text-fg-dim" },
  ];
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-bot-card={row.id}>
      {head}
      <div className="bv-scroll min-h-0 flex-1 overflow-y-auto px-3 pb-3 pt-2.5">
        <div className="gap-x-6 [column-width:288px]">
          <div className="mb-3 flex break-inside-avoid flex-col gap-2.5" data-bot-now>
            <BotName row={row} onTold={onTold} />
            <div className="flex items-start gap-2">
              <span className={cx("mt-[6px] h-[6px] w-[6px] shrink-0 rounded-full", dot)} />
              <div className="min-w-0 flex-1 font-sans">
                <div className={cx("whitespace-normal text-value font-medium", statusInk)} data-bot-status={status.word}>
                  {sentence(c.status)}
                </div>
                <div className="truncate text-read text-fg-faint" data-bot-client title={[`${WORLD_NAME[row.mode]}${row.tape ? ` ${row.tape}` : ""}`, clientWord(row, c.client), c.market].filter(Boolean).join(" · ")}>
                  {WORLD_NAME[row.mode]}
                  {row.mode === "replay" && row.tape ? ` ${row.tape}` : ""}
                  {clientWord(row, c.client) && `, ${clientWord(row, c.client)}`}
                </div>
              </div>
              <button
                type="button"
                className={BTN}
                aria-checked={row.mode === "live"}
                disabled={row.mode === "live" || blockers.length > 0}
                title={row.mode === "live" ? "It trades in Live now" : blockers.length ? `Move to Live is off: ${blockers.join(" · ")}` : "Its orders go to Hyperliquid with real money: asks for the bot's name"}
                data-move-live
                onClick={() => setLiveOpen(true)}
              >
                Move to Live
              </button>
            </div>
            {row.mode !== "live" && blockers.length > 0 && (
              <p className="whitespace-normal font-sans text-read text-fg-faint" data-live-blockers>
                Move to Live is off: {blockers.join(" · ")}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-1.5">
              {status.act === "resume" && (
                <button type="button" className={cx(BTN, "flex-1")} onClick={() => resume(row)} data-resume>
                  Resume
                </button>
              )}
              <span className="flex flex-1 [&>span]:flex-1 [&_button]:flex-1">
                <StopMenu row={row} onDone={onTold} />
              </span>
            </div>
          </div>
          <div className="mb-3">
            <WorldBox row={row} onTold={onTold} />
          </div>
          <div className="mb-3">
            <LimitsBox row={row} onTold={onTold} look={look} />
          </div>
          <div className={cx(PART, "mb-3 break-inside-avoid")} data-bot-today {...(look.hideUsd ? { "data-share-figures": "" } : {})}>
            <div className={LABEL}>Today</div>
            {today.map((t) => (
              <div key={t.k} className={KV} data-today={t.data}>
                <span className="text-fg-dim">{t.k}</span>
                <span className={t.ink}>{t.v}</span>
              </div>
            ))}
          </div>
          <div className={cx(PART, "mb-3 break-inside-avoid")} data-insurance>
            <div className={cx(LABEL, "mb-1")}>Protection</div>
            {protection(row).map((q) => (
              <div key={q.text} className="flex gap-2 py-[3px] font-sans text-value text-fg-dim" title={q.title}>
                <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className={cx("mt-px flex-none", q.off ? "text-fg-faint" : "text-bid")} data-protection={q.off ? "off" : "on"}>
                  <path d={q.off ? "M3 7H11" : "M2 7.5L5.5 11L12 3.5"} stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className="whitespace-normal">{q.text}</span>
              </div>
            ))}
          </div>
          <div className={cx(PART, "mb-3")} data-bot-journal>
            <div className="flex items-center">
              <span className={cx(LABEL, "flex-1")} title={deskTimeTip()}>
                Journal, {deskZoneName()}
              </span>
              <button
                type="button"
                className={BTN_QUIET}
                title="Copies the journal as the desk wrote it"
                onClick={() => void copyOut(lines.map((l) => `${new Date(l.at).toISOString()} ${l.raw}`).join("\n"), "the journal")}
                data-journal-copy
              >
                Copy
              </button>
            </div>
            <ol className="bv-scroll max-h-[300px] overflow-auto" data-journal>
              {lines.length === 0 && <li className="py-1.5 font-sans text-value text-fg-faint">Nothing yet: its orders, fills and refusals come here.</li>}
              {shown.map((l, k) => (
                <li
                  key={k}
                  className={cx("flex gap-2 py-1.5 font-sans", k > 0 && "border-t border-line/60", l.fold && "cursor-pointer", l.routine && "pl-4")}
                  data-journal-kind={l.ink}
                  data-journal-fold={l.fold ? (l.fold.open ? "open" : "closed") : undefined}
                  title={l.fold ? (l.fold.open ? "Fold them" : "Show them") : l.raw}
                  {...(l.fold
                    ? {
                        role: "button",
                        tabIndex: 0,
                        "aria-expanded": l.fold.open,
                        onClick: () => setRoutineOpen((o) => !o),
                        onKeyDown: (e: React.KeyboardEvent) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setRoutineOpen((o) => !o);
                          }
                        },
                      }
                    : {})}
                >
                  {/* as wide as its text at every base size: a width in pixels alone put "15:19:51" over the line beside it at 15 px */}
                  <span className="w-[calc(54px+7*var(--k-fs-step))] flex-none whitespace-nowrap text-read text-fg-faint" data-journal-time>{clock(l.at)}</span>
                  <div className="min-w-0">
                    <div className={cx("text-value", l.fold ? "text-fg-faint" : l.ink === "amber" ? "text-amber" : l.ink === "lime" ? "text-bid" : l.ink === "sky" ? "text-side-sell" : l.ink === "red" ? "text-ask" : "text-fg")}>
                      {l.title}
                      {l.fold && <span aria-hidden="true">{l.fold.open ? " ▴" : " ▾"}</span>}
                    </div>
                    {l.sub && <div className="mt-0.5 text-read text-fg-faint [overflow-wrap:anywhere]">{l.sub}</div>}
                  </div>
                </li>
              ))}
            </ol>
          </div>
          <div className="flex flex-col gap-2.5">
            <Fold title="Cost breakdown" hint={cost.total !== null ? `${cost.total} bps` : filled ? "30 s after a fill" : "no fills yet"} data="costs">
              <div data-costs>
                {cost.parts.length === 0 && <p className="font-sans text-value text-fg-faint">No fills yet: nothing to measure.</p>}
                {cost.parts.map((p) => (
                  <div key={p.k} className="mb-1.5 flex items-center gap-2.5 font-sans text-value">
                    <span className="w-[118px] text-fg-dim">{COST_NAME[p.k] ?? p.k}</span>
                    <span className="h-[3px] flex-1 overflow-hidden rounded-full bg-ink-750">
                      <span className="block h-full rounded-full bg-fg-faint" style={{ width: `${Math.round(p.w * 100)}%` }} />
                    </span>
                    <span className="w-10 text-right">{p.v}</span>
                  </div>
                ))}
              </div>
            </Fold>
            <Fold title="Reads of the market" hint={readsText(row.reads?.minute)} data="reads">
              <div data-bot-reads>
                <div className={KV}>
                  <span className="text-fg-dim">Last minute</span>
                  <span>{readsText(row.reads?.minute)}</span>
                </div>
                <div className={KV}>
                  <span className="text-fg-dim">This session</span>
                  <span>{readsText(row.reads?.all)}</span>
                </div>
                <div className={KV}>
                  <span className="text-fg-dim">Sockets, subscriptions</span>
                  <span>
                    {row.ws?.connections ?? 0}, {row.ws?.subscriptions ?? 0}
                  </span>
                </div>
              </div>
            </Fold>
            {/* the count is of the items the desk sent: a desk that sent none gets no "0 of 6" over an empty list (newcomer 23.12) */}
            <Fold title="Checklist" hint={`${items.length ? `${items.filter((i) => i.ok).length} of ${items.length}` : "no list from this desk"}${chaosHere(row) ? `, Chaos ${chaosHere(row)}` : ""}`} data="checklist">
              <ChecklistBox row={row} onTold={onTold} />
            </Fold>
            <Fold title="Address and token" hint={base.replace(/^https?:\/\//, "")} data="token">
              <p className="whitespace-normal font-sans text-read text-fg-faint">The bot's address is this gateway and its token. The token was shown once, when the bot was made or its token rotated.</p>
              <p className="mono select-all break-all rounded-[7px] bg-ink-800 px-2 py-1.5 text-read text-fg-dim" data-bot-address>
                {base}/hl/&lt;token&gt;
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <NewToken row={row} onTold={onTold} />
              </div>
            </Fold>
            <div className={cx(PART, "flex")}>
              <button type="button" className={BTN_QUIET} onClick={remove} data-remove-bot title={inSandbox(row, deskLive) ? "Asks first. The token dies at once; its orders are canceled and its position is closed" : "Asks first. The token dies at once; its resting orders are canceled, its stops stay"}>
                Remove
              </button>
            </div>
          </div>
        </div>
      </div>
      {liveOpen && <MoveLive row={row} deskLive={deskLive} onClose={() => setLiveOpen(false)} onMove={(runIn) => void moveLive(runIn)} />}
      {resumeDialog}
      {removeOpen && (
        <ConfirmModal
          title={`Remove ${row.name}`}
          confirmLabel="Remove the bot"
          danger
          dataAttr="data-remove-bot-dialog"
          onClose={() => setRemoveOpen(false)}
          onConfirm={async () => {
            await botsApi.remove(row.id);
            onTold(`${row.name} removed`, true);
          }}
        >
          <p data-remove-bot-words>{removeAsks(row, deskLive).slice(`Remove ${row.name}? `.length)}</p>
        </ConfirmModal>
      )}
    </div>
  );
}
