// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The DESKS tab of the bottom panel: every desk that runs in this process (one per account), what
// each trades and holds, how to bring one to the screen, stop one or start another in the
// background, and the Multi-Account Desk under the list (one leader mirrored on follower accounts,
// the group's shared limit, FLATTEN ALL ACCOUNTS). The tab itself shows only with two or more saved
// accounts (see ../multiDesk.ts). The desk on screen is the one this page talks to; a desk that left
// the screen runs on while it has work or takes part in the copy (see ../desks.ts).

import { useEffect, useState } from "react";
import { savedCopyConfig, switchAccount } from "../deskActions";
import { explainError } from "../errors";
import { copyRoleOf, deskName, desksCapTitle, desyncButton, desyncText, enginesText, groupOf, isSummary, positionsTitle, startable, startBlocker, stopBlocker } from "../desks";
import { nameOf } from "../carry";
import { cx, fmtSignedUsd, shortAddr } from "../format";
import { armedAddresses, deskEquityText, deskEquityTitle, flattenTargets, groupReadout } from "../multiDesk";
import { post, refreshDesks, useStore } from "../store";
import { toast, toastError } from "../toast";
import type { CopyDesync, DeskRow } from "../types";
import { CopyLead } from "./CopyLead";
import { ScrollFadeBox } from "./ScrollFade";
import { Select } from "./Select";
import { SubAccountsBlock } from "./SubAccountsBlock";
import { FlattenAccountsAsked, FlattenAccountsButton } from "./FlattenAccounts";
import { ActionButton, ConfirmDialog, EmptyState, ErrorLine } from "./ui";

/** PAPER or LIVE; LIVE stands out the way the header's switch does: a soft amber tint and a thin frame, never red. */
export function ModeChip(props: { live: boolean }) {
  return (
    <span className={cx("chip py-0", props.live ? "border-amber/40 bg-amber/10 text-amber" : "border-line text-fg-dim")} data-mode={props.live ? "live" : "paper"}>
      {props.live ? "Live" : "Paper"}
    </span>
  );
}

function DeskLine(props: { row: DeskRow; onError: (message: string) => void; onStop: (row: DeskRow) => void }) {
  const { row } = props;
  const copy = useStore((s) => s.desks?.copy ?? null);
  const accounts = useStore((s) => s.hello?.accounts);
  const role = copyRoleOf(row.address, copy);
  const blocked = stopBlocker(row, copy);
  const name = deskName(row);
  const saved = accounts?.find((account) => account.address.toLowerCase() === row.address.toLowerCase());
  const pnlTone = isSummary(row) ? (row.upnl > 0 ? "text-bid" : row.upnl < 0 ? "text-ask" : "text-fg-dim") : "";
  return (
    <tr data-desk={row.address} data-shown={row.shown ? "1" : "0"}>
      <td className="td max-w-[300px]">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-sans font-semibold text-fg" title={name}>
            {name}
          </span>
          <span className="num shrink-0 text-read text-fg-faint" title={row.address}>
            {shortAddr(row.address)}
          </span>
          {row.shown && (
            <span className="chip shrink-0 border-ink-600 bg-ink-700 py-0 text-fg-strong" title="The desk this page talks to: its orders, tasks and positions are on screen">
              On screen
            </span>
          )}
        </span>
      </td>
      {isSummary(row) ? (
        <>
          <td className="td">
            <ModeChip live={row.exec_mode === "live"} />
          </td>
          <td className="td text-right" title={row.active > 0 ? `${enginesText(row.active)} at work (Smart Maker, TWAP, Ladder, Pairs, entries, icebergs)` : "no engine at work"}>
            {row.active}
          </td>
          <td className="td text-right" title={deskEquityTitle(row)} data-desk-equity>
            {deskEquityText(row)}
          </td>
          <td className={cx("td text-right", pnlTone)}>{fmtSignedUsd(row.upnl)}</td>
          <td className="td text-right" title={positionsTitle(row)} data-positions>
            {row.positions.length}
          </td>
        </>
      ) : (
        <td className="td whitespace-normal text-amber" colSpan={5} title={row.error}>
          No answer: {row.error}
        </td>
      )}
      <td className="td">
        {role ? (
          <span className="chip border-line py-0 text-fg" title={role === "leader" ? "Its fills are mirrored on the followers' desks" : "It copies the leader's fills"} data-role={role}>
            {role === "leader" ? "Leader" : "Follower"}
          </span>
        ) : (
          <span className="text-fg-faint">—</span>
        )}
      </td>
      <td className="td text-right">
        {row.shown ? (
          <span className="text-read text-fg-faint">On screen</span>
        ) : (
          <span className="inline-flex gap-1">
            <ActionButton
              className="btn-sm px-1.5 text-read"
              title={`Show ${name}: it becomes the account on screen, as it is (its mode, tasks and positions)`}
              onError={props.onError}
              onClick={() => switchAccount({ name: saved?.name ?? name, address: row.address })}
            >
              Show
            </ActionButton>
            <ActionButton className="btn-sm px-1.5 text-read" blocked={blocked} title={`Stop the desk of ${name}: its engines stop and cancel their orders; positions and exchange stops stay`} onError={props.onError} onClick={async () => props.onStop(row)}>
              Stop
            </ActionButton>
          </span>
        )}
      </td>
    </tr>
  );
}

/** A saved account without a desk goes on in the background, in PAPER. */
function StartDesk(props: { onError: (message: string) => void }) {
  const accounts = useStore((s) => s.hello?.accounts);
  const feed = useStore((s) => s.desks);
  const options = startable(accounts ?? [], feed);
  const [pick, setPick] = useState("");
  const chosen = options.find((account) => account.address === pick) ?? options[0];
  const blocked = startBlocker(feed);
  if (options.length === 0) {
    return <p className="text-read text-fg-faint">{(accounts ?? []).length === 0 ? "No saved account to start in the background: add one in Setup." : "Every saved account has a desk."}</p>;
  }
  return (
    <div className="flex flex-wrap items-center gap-2" data-start-desk>
      <span className="label">Start in background</span>
      <Select size="sm" className="w-[280px]" label="Account to start in the background" value={chosen?.address ?? ""} options={options.map((account) => ({ value: account.address, label: `${account.name} · ${shortAddr(account.address)}` }))} onChange={setPick} />
      <ActionButton
        className="btn-sm px-2 text-read"
        blocked={blocked}
        title="Starts a desk of this account next to the one on screen, in Paper. Live is switched on for that account when it is on screen, as always."
        onError={props.onError}
        onClick={async () => {
          if (!chosen) return;
          await post("/api/desks/start", { address: chosen.address });
          toast(`Desk of ${chosen.name} started in the background (Paper)`, "ok");
          setPick("");
          await refreshDesks();
        }}
      >
        Start
      </ActionButton>
      {blocked && (
        <span className="basis-full text-read text-amber" data-desks-full>
          {blocked}
        </span>
      )}
    </div>
  );
}

/**
 * The top of the tab, always in view: where the group's day stands against its limit, and the emergency button. FLATTEN ALL ACCOUNTS
 * is two clicks and works without a copy running (it then closes every desk that runs).
 */
function MultiBar() {
  const feed = useStore((s) => s.desks);
  const [error, setError] = useState("");
  const config = savedCopyConfig.use();
  const targets = flattenTargets(config, feed);
  const limit = feed?.copy?.group ? feed.copy.group.limit_usd : config ? groupOf(config).daily_loss_usd : null;
  // the group's figure from the copy while it runs, else the sum of the days on the armed accounts' rows
  const rows = config ? armedAddresses(config).map((address) => feed?.desks.find((row) => row.address.toLowerCase() === address.toLowerCase())) : [];
  const read = rows.length > 0 && rows.every((row) => row && isSummary(row) && row.day);
  const total = feed?.copy?.group?.total_usd ?? (read ? rows.reduce((sum, row) => sum + (row && isSummary(row) && row.day ? row.day.total_usd : 0), 0) : null);
  const readout = groupReadout(limit, total);
  return (
    <div className="sticky top-0 z-10 -mx-2 -mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-ink-850 px-2 py-1.5" data-multi-bar>
      <span className={cx("num min-w-0 flex-1 truncate text-read", readout.tone === "breach" ? "font-bold text-ask" : readout.tone === "warn" ? "text-amber" : "text-fg-dim")} title="The group's day: what the leader and every follower made or lost since the UTC day began, realized after fees plus unrealized" data-bar-readout>
        Group {readout.text}
      </span>
      <FlattenAccountsButton targets={targets} onError={setError} />
      <FlattenAccountsAsked targets={targets} />
      {error && (
        <div className="basis-full">
          <ErrorLine message={error} />
        </div>
      )}
    </div>
  );
}

const NO_DESYNC: CopyDesync[] = [];

/**
 * A follower on the other side of the leader on a market: the group is no group there any more. One critical (red) line for each, with the one
 * button that closes the follower's position on that market (`POST /api/copy/align`: reduce-only, on the follower's desk). Drawn only while
 * the core lists one: nothing moves when there is none, and an older core lists none.
 */
function DesyncAlerts() {
  const rows = useStore((s) => s.desks?.copy?.desync) ?? NO_DESYNC;
  const markets = useStore((s) => s.marketByCoin);
  const [error, setError] = useState("");
  if (rows.length === 0) return null;
  return (
    <div className="space-y-1.5" role="alert" data-desync-alerts>
      {rows.map((row) => {
        const market = nameOf(row.coin, markets);
        return (
          <div key={`${row.follower}:${row.coin}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 border border-ask/60 bg-ask/15 px-2 py-1.5 text-read" data-desync-row={`${row.follower}:${row.coin}`}>
            <span className="min-w-0 flex-1 font-bold text-ask" data-desync-text>
              {desyncText(row, market)}
            </span>
            <ActionButton
              className="btn-sm btn-ask whitespace-nowrap px-2.5"
              busyLabel="Closing…"
              title={`Closes the follower's ${market} position now, reduce-only, on the follower's desk. It adds no exposure.`}
              onError={setError}
              onClick={async () => {
                setError("");
                try {
                  const answer = await post<{ text?: string } | null>("/api/copy/align", { follower: row.follower, coin: row.coin });
                  toast(typeof answer?.text === "string" && answer.text ? answer.text : `Align: the follower's ${market} (${shortAddr(row.follower)}) is being closed, reduce-only`, "ok");
                } catch (failed) {
                  // the error is a toast, and stays under the line too
                  toastError(`Align ${market} of ${shortAddr(row.follower)} failed`, failed);
                  setError(explainError(failed));
                }
              }}
            >
              {desyncButton(market)}
            </ActionButton>
          </div>
        );
      })}
      <ErrorLine message={error} />
    </div>
  );
}

export function DesksPanel() {
  const feed = useStore((s) => s.desks);
  const [error, setError] = useState("");
  const [stopping, setStopping] = useState<DeskRow | null>(null);
  // the list is read once on opening, then it follows the core's push every second
  useEffect(() => {
    refreshDesks().catch(() => {});
  }, []);
  return (
    <div className="space-y-3 p-2" data-desks-panel>
      <MultiBar />
      <DesyncAlerts />
      <section className="space-y-2" data-desks-list>
        <div className="flex items-baseline gap-2">
          <span className="panel-title">Desks</span>
          <span className="num text-read text-fg-faint" title={desksCapTitle(feed)} data-desks-count>
            {feed ? `${feed.desks.length} of ${feed.max_desks} running` : "Reading the desks…"}
          </span>
          <span className="min-w-0 truncate text-read text-fg-faint" title="One desk per account. The desk that leaves the screen keeps running in the background while it has engines, stops or protectors, or takes part in the copy; an idle one stops. Showing an account whose desk runs in the background brings that same desk back, as it is.">
            One desk per account. A desk with work keeps running when you switch away.
          </span>
        </div>
        <ScrollFadeBox className="overflow-x-auto rounded-card border border-line">
          <table className="w-full">
            <thead>
              <tr>
                <th className="th">Desk</th>
                <th className="th">Mode</th>
                <th className="th text-right" title="Engines at work on this desk">
                  Engines
                </th>
                <th className="th text-right" title="What the account holds, as the desk reads it for the account's mode (a unified account: its spot USDC, counted once)">
                  Equity
                </th>
                <th className="th text-right">uPnL</th>
                <th className="th text-right" title="Open positions: hover the number for the list">
                  Positions
                </th>
                <th className="th">Copy</th>
                <th className="th" />
              </tr>
            </thead>
            <tbody>
              {(feed?.desks ?? []).map((row) => (
                <DeskLine key={row.address} row={row} onError={setError} onStop={setStopping} />
              ))}
              {feed && feed.desks.length === 0 && (
                <tr>
                  <td colSpan={8} className="p-0">
                    <EmptyState className="!h-auto" name="desks" title="No desk answered yet" hint="The list fills in as soon as the desks of your saved accounts report." />
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </ScrollFadeBox>
        <ErrorLine message={error} />
        <StartDesk onError={setError} />
      </section>
      <SubAccountsBlock />
      <CopyLead />
      {stopping && (
        <ConfirmDialog
          title="Stop this desk"
          confirmLabel="Stop desk"
          danger
          onClose={() => setStopping(null)}
          onConfirm={async () => {
            await post("/api/desks/stop", { address: stopping.address });
            toast(`Desk of ${deskName(stopping)} stopped`, "ok");
            await refreshDesks();
          }}
        >
          <p>
            Stop the desk of <span className="font-semibold text-fg">{deskName(stopping)}</span> ({shortAddr(stopping.address)})?
          </p>
          <p>Its engines stop and cancel their orders. Its positions and its exchange stops stay where they are.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
