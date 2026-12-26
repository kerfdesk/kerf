// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The MULTI-ACCOUNT DESK, in the DESKS tab: one desk leads and the fills it makes are mirrored on the desks of up to seven follower
// accounts, each through its own desk and its own verified Trade-only agent. A follower is sized by a multiplier (0.5x, 1x, 2x or its
// own) or by its share of the leader's equity, with a hard cap per trade that goes with either, and is held to its own largest
// position and loss limit. The whole group shares one daily loss limit. The settings are checked and kept by the core (Save), the copy
// is switched on by hand (Start) and is off at every start of KERF. Nothing here sends an order: the desks do.

import { useEffect, useState } from "react";
import { lastGroupReport, openAccountSetup, savedCopyConfig } from "../deskActions";
import {
  configOf,
  COPY_HELP,
  copyAccounts,
  copyEventText,
  copyDesksRefusal,
  copyModes,
  copyStartWarning,
  draftOf,
  emptyFollower,
  equityMove,
  FLATTEN_OFF_HINT,
  followerCounts,
  groupOf,
  MAX_COPYING_FOLLOWERS,
  MAX_FIXED_RATIO,
  MAX_FOLLOWERS,
  MAX_SLIPPAGE_BPS,
  MAX_STAGGER_MS,
  MIN_FIXED_RATIO,
  MIN_SLIPPAGE_BPS,
  MIN_STAGGER_MS,
  outText,
  sameConfig,
  STAGGER_AUTO_TEXT,
  staggerLine,
  type CopyDraft,
  type FollowerDraft,
} from "../desks";
import { explainError } from "../errors";
import { cx, fmtClock, shortAddr } from "../format";
import { COPY_CHANGED, armingRefusal, choose, dayText, deskEquity, groupLacks, groupReadout, readyState, sameCopyConfig, setupStepOf, sizingChoice, sizingWord, todayOf, type Lack, type SizingChoice } from "../multiDesk";
import { get, post, refreshDesks, useStore } from "../store";
import { toast } from "../toast";
import type { CopyAnswer, CopyConfig, CopyEventKind, CopyStatus, DeskRow, SavedAccount } from "../types";
import { CopyPreview } from "./CopyPreview";
import { GroupReportView, useShownReport } from "./FlattenAccounts";
import { ScrollFadeBox } from "./ScrollFade";
import { Select } from "./Select";
import { ActionButton, ConfirmDialog, EmptyState, ErrorLine, Segmented } from "./ui";

const KIND_TONE: Record<CopyEventKind, string> = {
  copied: "border-ink-600 text-fg-strong",
  skipped: "border-line text-fg-dim",
  failed: "border-ask/60 text-ask",
  stopped: "border-amber/60 text-amber",
  missed: "border-amber/60 text-amber",
};

/** The Copy Stagger a form holds, as the number it would send: empty (or not a number yet) is auto. */
const staggerOf = (text: string | undefined): number | null => (text == null || text.trim() === "" || !Number.isFinite(Number(text)) ? null : Number(text));

const nameOf = (accounts: SavedAccount[], address: string): string => accounts.find((account) => account.address.toLowerCase() === address.toLowerCase())?.name ?? shortAddr(address);

/**
 * The track of a switch with its word inside: ON is the bright lime track with the word (dark) at the left and the knob at the right, OFF a dark
 * track with the knob at the left and the word at the right (src/index.css, `sw-on` / `sw-off`).
 */
function WordTrack(props: { on: boolean; className?: string }) {
  return (
    <span
      className={cx("flex items-center justify-between gap-1 rounded-full border px-1 font-sans text-caption font-bold leading-none tracking-wide", props.on ? "sw-on text-ink-950" : "sw-off flex-row-reverse text-fg-faint", props.className)}
      data-switch-track={props.on ? "on" : "off"}
    >
      <span>{props.on ? "On" : "Off"}</span>
      <span className={cx("h-3 w-3 shrink-0 rounded-full", props.on ? "sw-knob-on" : "sw-knob-off")} data-switch-knob />
    </span>
  );
}

function AccountSelect(props: { value: string; accounts: SavedAccount[]; taken: string[]; label: string; disabled: boolean; onChange: (address: string) => void; className?: string }) {
  const options = props.accounts.filter((account) => account.address.toLowerCase() === props.value.toLowerCase() || !props.taken.some((address) => address.toLowerCase() === account.address.toLowerCase()));
  return (
    <Select size="sm" className={props.className} label={props.label} disabled={props.disabled} value={props.value} options={[{ value: "", label: "choose…" }, ...options.map((account) => ({ value: account.address, label: `${account.name} · ${shortAddr(account.address)}` }))]} onChange={props.onChange} />
  );
}

function AmountField(props: { value: string; onChange: (value: string) => void; label: string; placeholder: string; title: string; disabled: boolean; className?: string; step?: string }) {
  return (
    <input
      className={cx("field field-sm text-read", props.className)}
      type="number"
      inputMode="decimal"
      step={props.step ?? "any"}
      min="0"
      aria-label={props.label}
      title={props.title}
      placeholder={props.placeholder}
      disabled={props.disabled}
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
    />
  );
}

// the columns' smallest sizes add up to 882 px with the gaps: a grid wider than the panel scrolls sideways, and the panel is 914 px wide at 1280
const GRID = "grid items-center gap-x-2 gap-y-1 [grid-template-columns:minmax(120px,1.3fr)_208px_60px_repeat(3,minmax(66px,1fr))_minmax(100px,1.1fr)_68px_44px_24px]";
const FOLLOWERS_MIN = "min-w-[890px]";

const SIZING_OPTIONS: { value: SizingChoice; label: string; title: string }[] = [
  { value: "0.5", label: "0.5x", title: "Half of every fill of the leader" },
  { value: "1", label: "1x", title: "The same size as the leader" },
  { value: "2", label: "2x", title: "Twice the leader's size" },
  { value: "custom", label: "Custom", title: `A multiplier of your own, ${MIN_FIXED_RATIO} to ${MAX_FIXED_RATIO}` },
  { value: "equity", label: "Equity %", title: "Proportional to equity: the fill times this account's equity over the leader's, read at each fill" },
];

function FollowerRow(props: {
  index: number;
  row: FollowerDraft;
  accounts: SavedAccount[];
  taken: string[];
  disabled: boolean;
  desk: DeskRow | undefined;
  today: number | null | undefined;
  onChange: (patch: Partial<FollowerDraft>) => void;
  onRemove: () => void;
}) {
  const { row, disabled } = props;
  const who = row.address ? nameOf(props.accounts, row.address) : `follower ${props.index + 1}`;
  const choice = sizingChoice(row);
  const state = row.address ? readyState(row.enabled, props.desk, who) : null;
  return (
    <div className={GRID} data-follower={row.address || "new"} data-sizing={choice}>
      <AccountSelect value={row.address} accounts={props.accounts} taken={props.taken} label={`Account of follower ${props.index + 1}`} disabled={disabled} onChange={(address) => props.onChange({ address })} />
      <Segmented small className={cx("seg-group-sm [&_.seg]:flex-auto", disabled && "pointer-events-none opacity-40")} value={choice} onChange={(next) => props.onChange(choose(row, next))} options={SIZING_OPTIONS} />
      <AmountField
        value={row.ratio}
        onChange={(ratio) => props.onChange({ ratio })}
        label={`Multiplier of ${who}`}
        placeholder="x"
        title={`A multiplier of your own, ${MIN_FIXED_RATIO} to ${MAX_FIXED_RATIO}: 1.5 copies one and a half times every fill`}
        disabled={disabled || choice !== "custom"}
        className={choice !== "custom" ? "opacity-40" : ""}
      />
      <AmountField value={row.maxOrder} onChange={(maxOrder) => props.onChange({ maxOrder })} label={`Cap per trade of ${who}`} placeholder="none" title="The hard cap on one copied trade, in USD, with either sizing: a larger one is clipped. Empty: no cap" disabled={disabled} />
      <AmountField value={row.maxPosition} onChange={(maxPosition) => props.onChange({ maxPosition })} label={`Largest position of ${who}`} placeholder="none" title="Largest position in USD this account may build on one market. Empty: no limit" disabled={disabled} />
      <AmountField value={row.killLoss} onChange={(killLoss) => props.onChange({ killLoss })} label={`Loss limit of ${who}`} placeholder="none" title={COPY_HELP.loss} disabled={disabled} />
      <span
        className={cx(
          "chip min-w-0 justify-center truncate py-0 text-center",
          !state || state.kind === "off" || state.kind === "no_desk" ? "border-line text-fg-faint" : state.kind === "lacks" ? "border-amber/60 text-amber" : state.kind === "ready" ? "border-ink-600 text-fg-strong" : "border-line text-fg-dim",
        )}
        title={state?.title}
        data-ready={state?.kind ?? "none"}
      >
        {state?.label ?? "—"}
      </span>
      <span className={cx("num text-right text-read", props.today == null ? "text-fg-faint" : props.today > 0 ? "text-bid" : props.today < 0 ? "text-ask" : "text-fg-dim")} title="What this account made or lost since the UTC day began: realized after fees plus unrealized" data-today>
        {dayText(props.today)}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={row.enabled}
        aria-label={`${who} follows`}
        disabled={disabled}
        title={row.enabled ? "This follower copies. Click to leave it out of the copy." : "This follower is left out of the copy. Click to include it."}
        onClick={() => props.onChange({ enabled: !row.enabled })}
        // locked while the copy runs, never faded: what is ON has to read as ON exactly then. The button is the 24 px row (the track inside it is 20)
        className="target-sm flex items-center disabled:cursor-not-allowed"
      >
        <WordTrack on={row.enabled} className="h-5 w-full" />
      </button>
      <button type="button" className="btn btn-sm btn-ghost px-1 text-read" disabled={disabled} aria-label={`Remove ${who}`} title="Remove this follower" onClick={props.onRemove}>
        ×
      </button>
    </div>
  );
}

/** What an account is missing before it may be armed, with the way to the Setup step that gives it. */
function Lacks(props: { lacks: Lack[]; accounts: SavedAccount[]; onError: (message: string) => void }) {
  if (props.lacks.length === 0) return null;
  return (
    <div className="space-y-1 border border-amber/50 bg-amber/[0.07] px-2 py-1.5" data-lacks>
      <div className="text-caption font-semibold uppercase tracking-wide text-amber">Not ready to be armed</div>
      {props.lacks.map((lack) => {
        const account = props.accounts.find((item) => item.address.toLowerCase() === lack.address.toLowerCase());
        const step = setupStepOf(lack.what);
        return (
          <div key={`${lack.address}-${lack.what}`} className="flex flex-wrap items-center gap-2 text-read text-amber" data-lack={lack.what}>
            <span className="min-w-0 flex-1 break-words">{lack.text}</span>
            {step && account && (
              <ActionButton className="btn-sm px-1.5 text-read" title={`Brings ${account.name} to the screen and opens Setup, Account & Mode: Setup always edits the account on screen`} onError={props.onError} onClick={() => openAccountSetup(account)}>
                Open its Setup step
              </ActionButton>
            )}
            {lack.what === "no_desk" && (
              <ActionButton
                className="btn-sm px-1.5 text-read"
                title="Starts a desk of this account next to the one on screen, in Paper"
                onError={props.onError}
                onClick={async () => {
                  await post("/api/desks/start", { address: lack.address });
                  await refreshDesks();
                }}
              >
                Start its desk
              </ActionButton>
            )}
          </div>
        );
      })}
    </div>
  );
}

function CopyStatusView(props: { status: CopyStatus; accounts: SavedAccount[] }) {
  const { status, accounts } = props;
  const rows = useStore((s) => s.desks?.desks ?? []);
  return (
    <div className="space-y-2" data-copy-status>
      <ScrollFadeBox className="overflow-x-auto rounded-card border border-line">
        <table className="w-full">
          <thead>
            <tr>
              <th className="th">Follower</th>
              <th className="th">Copied · skipped · failed</th>
              <th className="th">Equity, start → now</th>
              <th className="th">Last</th>
            </tr>
          </thead>
          <tbody>
            {status.followers.map((follower) => {
              // the desk's own account value, as the list reads it every second, is newer than the copy's
              const live = rows.find((row) => row.address.toLowerCase() === follower.address.toLowerCase());
              const now = live && "account_value" in live ? deskEquity(live) : follower.equity_now;
              const out = outText(follower);
              return (
                <tr key={follower.address} data-follower-status={follower.address}>
                  <td className="td whitespace-normal align-top" title={follower.address}>
                    <div className="font-sans font-semibold text-fg">{nameOf(accounts, follower.address)}</div>
                    {out && (
                      <div className="mt-0.5 break-words font-sans text-read font-semibold text-amber" data-out>
                        {out}
                      </div>
                    )}
                  </td>
                  <td className="td num align-top">{followerCounts(follower)}</td>
                  <td className="td num align-top">{equityMove(follower.equity_start, now ?? follower.equity_now)}</td>
                  <td className="td min-w-[160px] whitespace-normal break-words align-top text-fg-dim">{follower.last ? copyEventText({ kind: "copied", text: follower.last }) : "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </ScrollFadeBox>
      <div className="num flex flex-wrap gap-x-4 text-read text-fg-faint">
        <span>{status.fills === 1 ? "1 fill of the leader seen" : `${status.fills} fills of the leader seen`}</span>
        {status.missed > 0 && <span className="text-amber">{status.missed} came faster than the copy and were not copied</span>}
        <span>since {fmtClock(status.started_ms)}</span>
      </div>
      {/* no scroller of its own: the tab scrolls, so there is one scrollbar and not two */}
      <div className="rounded-card border border-line" data-copy-events>
        {status.events.length === 0 ? (
          <EmptyState className="!h-auto !min-h-0 py-3" name="copy-events" title="No event yet" hint="The first copied fill shows up here." />
        ) : (
          <table className="w-full">
            <tbody>
              {status.events.map((event, index) => (
                <tr key={`${event.t_ms}-${event.follower}-${index}`} data-copy-event={event.kind}>
                  <td className="td num w-[76px] text-fg-faint">{fmtClock(event.t_ms)}</td>
                  <td className="td w-[84px]">
                    <span className={cx("chip py-0", KIND_TONE[event.kind])}>{event.kind}</span>
                  </td>
                  <td className="td w-[120px] max-w-[120px] truncate font-sans text-fg-dim" title={event.follower || "the leader"}>
                    {event.follower ? nameOf(accounts, event.follower) : "leader"}
                  </td>
                  <td className="td whitespace-normal break-words text-fg">{copyEventText(event)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

/** The group's shared daily loss limit: the amount, the choice to flatten at it, and where the day stands against it. */
function GroupLimit(props: { draft: CopyDraft; disabled: boolean; status: CopyStatus | null; total: number | null; onChange: (patch: Partial<CopyDraft>) => void }) {
  const { draft, disabled } = props;
  const limit = Number(draft.dailyLoss);
  const live = props.status?.group;
  // the limit the running copy holds, else the one in the form
  const shownLimit = live ? live.limit_usd : draft.dailyLoss.trim() !== "" && Number.isFinite(limit) && limit > 0 ? limit : null;
  const readout = groupReadout(shownLimit, live?.total_usd ?? props.total);
  const tone = readout.tone === "breach" ? "text-ask" : readout.tone === "warn" ? "text-amber" : "text-fg-dim";
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-group-limit>
      <label className="flex items-center gap-1.5" title={COPY_HELP.group}>
        <span className="label">Group daily loss limit $</span>
        <AmountField value={draft.dailyLoss} onChange={(dailyLoss) => props.onChange({ dailyLoss })} label="Group daily loss limit in USD" placeholder="none" title={COPY_HELP.group} disabled={disabled} className="w-[84px]" />
      </label>
      <button
        type="button"
        role="switch"
        aria-checked={draft.flatten}
        aria-label="Flatten every account when the group limit is reached"
        disabled={disabled}
        title={draft.flatten ? "At the limit every account cancels its orders and closes its positions. Click to only cancel." : "At the limit every account only cancels its orders; positions stay. Click to flatten as well."}
        onClick={() => props.onChange({ flatten: !draft.flatten })}
        // locked while the copy runs, never faded (see the followers' switches)
        className="target-sm flex items-center gap-1.5 text-read text-fg-dim disabled:cursor-not-allowed"
      >
        <WordTrack on={draft.flatten} className="h-5 w-11" />
        Flatten every account at the limit
      </button>
      <span className={cx("num text-read", tone)} data-group-readout data-tone={readout.tone}>
        {readout.text}
      </span>
      {readout.used !== null && (
        <span className="h-1 w-24 overflow-hidden rounded-full bg-ink-900" aria-hidden="true">
          <span className={cx("block h-full", readout.tone === "breach" ? "bg-ask" : readout.tone === "warn" ? "bg-amber" : "bg-fg-dim")} style={{ width: `${Math.round(readout.used * 100)}%` }} />
        </span>
      )}
      {/* a limit that is set and a switch that is off: the limit stops new copies and nothing else, and the person is told so right here */}
      {shownLimit !== null && !draft.flatten && (
        <p className="basis-full border border-amber/50 bg-amber/[0.07] px-2 py-1 text-read font-medium text-amber" role="note" data-flatten-hint>
          {FLATTEN_OFF_HINT}
        </p>
      )}
    </div>
  );
}

export function CopyLead() {
  const network = useStore((s) => s.hello?.network);
  const savedAccounts = useStore((s) => s.hello?.accounts);
  const feed = useStore((s) => s.desks);
  const [loaded, setLoaded] = useState<CopyAnswer | null>(null);
  const [saved, setSaved] = useState<CopyConfig | null>(null);
  const [draft, setDraft] = useState<CopyDraft>(() => draftOf(null));
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);

  // the saved settings of this network, read when the tab opens and when the network changes
  useEffect(() => {
    let alive = true;
    get<CopyAnswer>("/api/copy")
      .then((answer) => {
        if (!alive) return;
        setLoaded(answer);
        setSaved(answer.config);
        savedCopyConfig.set(answer.config);
        setDraft(draftOf(answer.config));
      })
      .catch((e) => alive && setError(explainError(e)));
    return () => {
      alive = false;
    };
  }, [network]);

  // the settings changed under the form (a follower was added from the list of sub-accounts, see SubAccountsBlock): a form with nothing
  // typed in it follows them, one with changes keeps them and gets the new follower rows
  const external = savedCopyConfig.use();
  useEffect(() => {
    if (!external || (saved && sameConfig(external, saved))) return;
    const clean = saved ? "config" in configOf(draft) && sameConfig((configOf(draft) as { config: CopyConfig }).config, saved) : draft.leader === "" && draft.followers.length === 0;
    setSaved(external);
    setLoaded((current) => (current ? { ...current, config: external } : current));
    setDraft((current) => {
      if (clean) return draftOf(external);
      const have = new Set(current.followers.map((row) => row.address.toLowerCase()));
      const fresh = draftOf({ ...external, followers: external.followers.filter((follower) => !have.has(follower.address.toLowerCase())) }).followers;
      return { ...current, leader: current.leader || external.leader, followers: [...current.followers, ...fresh] };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [external]);

  const accounts = copyAccounts(savedAccounts ?? [], feed);
  // the status the core pushes every second; before the first push, the one the settings came with
  const status = feed ? feed.copy : (loaded?.status ?? null);
  // a copy that ended stays in the core until it is stopped: the form is read-only till then
  const running = status !== null;
  const parsed = configOf(draft);
  // what the form holds differs from what the core keeps (a form that cannot be read counts as a change)
  const dirty = saved ? !("config" in parsed) || !sameConfig(parsed.config, saved) : draft.leader !== "" || draft.followers.length > 0;
  const leaderName = draft.leader ? nameOf(accounts, draft.leader) : "";
  const taken = [draft.leader, ...draft.followers.map((row) => row.address)].filter(Boolean);
  const change = (next: Partial<CopyDraft>) => setDraft((current) => ({ ...current, ...next }));
  const changeFollower = (index: number, patch: Partial<FollowerDraft>) => setDraft((current) => ({ ...current, followers: current.followers.map((row, at) => (at === index ? { ...row, ...patch } : row)) }));

  const save = async () => {
    if ("error" in parsed) throw new Error(parsed.error);
    const checked = await post<CopyConfig>("/api/copy/config", parsed.config);
    setSaved(checked);
    savedCopyConfig.set(checked);
    setDraft(draftOf(checked));
    toast("Copy settings saved", "ok");
  };

  // an account that is to take part must be ready: a LIVE desk needs its own approved agent (the core refuses in the same words)
  const lacks = "config" in parsed && parsed.config.leader && parsed.config.followers.length > 0 ? groupLacks(parsed.config, feed, accounts) : [];
  const tooMany = saved ? copyDesksRefusal(saved.followers.filter((f) => f.enabled).length, feed?.max_desks, feed?.max_desks_why) : null;
  const startBlocked = running ? null : !saved ? "Save the settings first: the copy starts with the saved settings." : dirty ? "The form has changes that are not saved: press Save first, the copy starts with the saved settings." : (tooMany ?? armingRefusal(lacks));
  const modes = saved ? copyModes(saved, feed) : { live: [], paper: [] };
  // what the armed accounts made or lost today, while no copy keeps the figure
  const armed = "config" in parsed ? [parsed.config.leader, ...parsed.config.followers.filter((f) => f.enabled).map((f) => f.address)] : [];
  const todayRows = armed.map((address) => feed?.desks.find((row) => row.address.toLowerCase() === address.toLowerCase())).filter((row): row is DeskRow => row !== undefined);
  const dayTotal = todayRows.length > 0 && todayRows.every((row) => "day" in row && row.day) ? todayRows.reduce((sum, row) => sum + ("day" in row && row.day ? row.day.total_usd : 0), 0) : null;
  const report = useShownReport(status?.report);
  const group = groupOf(saved ?? { group: undefined });

  const chip = !status ? (
    <span className="chip border-line py-0 text-fg-dim">Copy off</span>
  ) : status.running ? (
    <span className="chip border-ink-600 bg-ink-700 py-0 text-fg-strong" data-copy-state="running">
      <span className="pulse h-1.5 w-1.5 rounded-full bg-fg-strong" />
      Copying
    </span>
  ) : (
    <span className="chip border-amber/60 py-0 text-amber" data-copy-state="ended" title="The copy ended: Stop clears it">
      Copy ended
    </span>
  );

  return (
    <section className="space-y-2 border-t border-line pt-3" data-copy data-multi-desk>
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="panel-title" title={COPY_HELP.fills}>
          Multi-Account Desk
        </span>
        {chip}
        <span className="min-w-0 flex-1 truncate text-read text-fg-faint" title={`${COPY_HELP.fills} ${COPY_HELP.sizing} ${COPY_HELP.limits} ${COPY_HELP.group} ${COPY_HELP.slippage} ${COPY_HELP.isolation} ${COPY_HELP.desks}`}>
          One leader, up to {MAX_FOLLOWERS} follower accounts in the settings, {MAX_COPYING_FOLLOWERS} switched on at once, each through its own desk and agent. Off at every start. Hover a field for what it does.
        </span>
      </div>
      {loaded?.note && <p className="border border-amber/50 bg-amber/[0.07] px-2 py-1 text-read text-amber">{loaded.note}</p>}
      {status?.ended && (
        <p className="border border-amber/50 bg-amber/[0.07] px-2 py-1 text-read text-amber" data-copy-ended>
          Copying stopped: {status.ended}
        </p>
      )}

      {accounts.length < 2 ? (
        <EmptyState className="!h-auto" name="copy-accounts" title="Copy needs two accounts" hint="A copy needs a leader and a follower: two saved accounts. Add one in Setup." />
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
            <label className="block" title="The desk whose fills are mirrored. Its desk must run: on screen or in the background.">
              <span className="label mb-0.5 block">Leader</span>
              <AccountSelect value={draft.leader} accounts={accounts} taken={draft.followers.map((row) => row.address)} label="Leader" disabled={running} className="w-[290px]" onChange={(leader) => change({ leader })} />
            </label>
            <label className="block" title={COPY_HELP.slippage}>
              <span className="label mb-0.5 block">Slippage cap, bps</span>
              <AmountField value={draft.slippage} onChange={(slippage) => change({ slippage })} label="Slippage cap in bps" placeholder="bps" title={COPY_HELP.slippage} disabled={running} className="w-[92px]" />
            </label>
            <span className="num pb-1 text-read text-fg-faint">
              {MIN_SLIPPAGE_BPS} to {MAX_SLIPPAGE_BPS} bps beyond the touch, IOC
            </span>
            <label className="block" title={COPY_HELP.stagger}>
              <span className="label mb-0.5 block">Copy Stagger, ms</span>
              <AmountField value={draft.stagger ?? ""} onChange={(stagger) => change({ stagger })} label="Copy Stagger in ms" placeholder={STAGGER_AUTO_TEXT} title={COPY_HELP.stagger} disabled={running} step="1" className="w-[196px]" />
            </label>
            <span className="num pb-1 text-read text-fg-faint" data-stagger-line>
              {MIN_STAGGER_MS} to {MAX_STAGGER_MS} ms · {staggerLine(staggerOf(draft.stagger), draft.followers.filter((row) => row.enabled).length)}
            </span>
          </div>
          <p className="text-read leading-snug text-fg-faint" data-copy-hint title={COPY_HELP.burst}>
            {COPY_HELP.burst}
          </p>

          <ScrollFadeBox className="space-y-1 overflow-x-auto" data-followers>
            <div className={cx(GRID, "label", FOLLOWERS_MIN)}>
              <span title={COPY_HELP.isolation}>Follower</span>
              <span title={COPY_HELP.sizing}>Sizing</span>
              <span>Multiplier</span>
              <span title="The hard cap on one copied trade, in USD">Cap / trade $</span>
              <span title="Largest position in USD a follower may build on one market">Max pos. $</span>
              <span title={COPY_HELP.loss}>Loss limit $</span>
              <span title="Whether this account is ready to be armed: its desk runs and, in Live, its own agent is verified">State</span>
              <span className="text-right" title="Since the UTC day began, realized after fees plus unrealized">
                Today
              </span>
              <span>On</span>
              <span />
            </div>
            {draft.followers.map((row, index) => (
              <div key={index} className={FOLLOWERS_MIN}>
                <FollowerRow
                  index={index}
                  row={row}
                  accounts={accounts}
                  taken={taken.filter((address) => address.toLowerCase() !== row.address.toLowerCase())}
                  disabled={running}
                  desk={feed?.desks.find((desk) => desk.address.toLowerCase() === row.address.toLowerCase())}
                  today={row.address ? todayOf(row.address, status, feed) : null}
                  onChange={(patch) => changeFollower(index, patch)}
                  onRemove={() => change({ followers: draft.followers.filter((_, at) => at !== index) })}
                />
              </div>
            ))}
            {draft.followers.length === 0 && <EmptyState className="!h-auto !min-h-0 py-3" name="copy-followers" title="No follower yet" hint={`Press Add follower to pick the accounts that copy ${leaderName || "the leader"}.`} />}
          </ScrollFadeBox>

          <GroupLimit draft={draft} disabled={running} status={status} total={dayTotal} onChange={change} />

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn btn-sm px-2 text-read"
              disabled={running || draft.followers.length >= MAX_FOLLOWERS}
              title={draft.followers.length >= MAX_FOLLOWERS ? `A leader has at most ${MAX_FOLLOWERS} followers` : "Add a follower"}
              onClick={() => change({ followers: [...draft.followers, emptyFollower()] })}
            >
              Add follower
            </button>
            <ActionButton className="btn-sm px-2 text-read" disabled={running} title="KERF checks the settings and keeps them for the next start" onError={setError} onClick={save}>
              Save
            </ActionButton>
            {running ? (
              <ActionButton
                className="btn-sm px-3"
                title="Stops copying (or clears a copy that ended). The desks, their positions and their exchange stops stay as they are"
                onError={setError}
                onClick={async () => {
                  await post("/api/copy/stop");
                  lastGroupReport.set(null);
                  toast("Copy stopped", "ok");
                  await refreshDesks();
                }}
              >
                Stop copying
              </ActionButton>
            ) : (
              <ActionButton className="btn-sm btn-lime px-3" blocked={startBlocked} title="Starts copying with the saved settings (asks first)" onError={setError} onClick={async () => setConfirming(true)}>
                Start copying
              </ActionButton>
            )}
            {dirty && !running && (
              <span className="text-read text-amber" data-unsaved>
                not saved
              </span>
            )}
          </div>
          {running && <p className="text-read text-fg-faint">A running copy keeps the settings it started with: stop it to change them.</p>}
          <Lacks lacks={lacks} accounts={accounts} onError={setError} />
          <ErrorLine message={error} />
          {report && <GroupReportView report={report} />}
          <CopyPreview draft={draft} />
        </div>
      )}

      {status && <CopyStatusView status={status} accounts={accounts} />}

      {confirming && saved && (
        <ConfirmDialog
          order
          title="Start copying"
          confirmLabel="Start copying"
          danger={modes.live.length > 0}
          onClose={() => setConfirming(false)}
          onConfirm={async () => {
            // the core starts the copy with the settings it holds, and this question lists the ones the page read when the tab opened: they are
            // read again, and settings changed since then (another window, a program) are shown first, never started unseen
            const fresh = await get<CopyAnswer>("/api/copy");
            if (!sameCopyConfig(fresh.config, saved)) {
              setLoaded(fresh);
              setSaved(fresh.config);
              savedCopyConfig.set(fresh.config);
              setDraft(draftOf(fresh.config));
              throw new Error(COPY_CHANGED);
            }
            lastGroupReport.set(null);
            await post<CopyStatus>("/api/copy/start");
            toast("Copying started", "ok");
            await refreshDesks();
          }}
        >
          <p>
            <span className="font-semibold text-fg">{nameOf(accounts, saved.leader)}</span> leads, {saved.followers.filter((follower) => follower.enabled).length} follower{saved.followers.filter((follower) => follower.enabled).length === 1 ? "" : "s"} copy
            {group.daily_loss_usd !== null ? `, and the group stops at a loss of $${group.daily_loss_usd} today${group.flatten_on_breach ? " and flattens every account" : ""}` : ""}.
          </p>
          {saved.followers
            .filter((follower) => follower.enabled)
            .map((follower) => (
              <p key={follower.address} className="text-read text-fg-dim">
                {nameOf(accounts, follower.address)}: {follower.sizing.mode === "equity" ? "equity share" : sizingWord({ mode: "fixed", ratio: String(follower.sizing.value) })}
                {follower.max_order_usd ? `, at most $${follower.max_order_usd} a trade` : ""}
                {follower.max_position_usd ? `, at most $${follower.max_position_usd} on one market` : ""}
                {follower.kill_loss_usd ? `, opens nothing more after a loss of $${follower.kill_loss_usd}` : ""}
              </p>
            ))}
          {copyStartWarning(modes).map((line) => (
            <p key={line} className={cx(modes.live.length > 0 && line.startsWith("These desks") && "font-semibold text-ask")}>
              {line}
            </p>
          ))}
        </ConfirmDialog>
      )}
    </section>
  );
}
