// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Every saved account at a glance - value, margin, open positions, P&L - with a switch per row,
// and the sub-accounts of the master offered for saving. Used by Setup's account step and by the
// header's account menu.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ACCOUNTS_REFRESH_MS,
  accountTotals,
  cellText,
  defaultSubName,
  discoverBlocker,
  exactText,
  figureValue,
  masterOf,
  moneyText,
  nameProblem,
  nextSort,
  pnlText,
  readAtText,
  readText,
  skippedText,
  sortAccounts,
  standInNote,
  unsavedSubs,
  type AccountColumn,
  type AccountSort,
} from "../accounts";
import { switchAccount } from "../deskActions";
import { explainError } from "../errors";
import { cx, networkWord, shortAddr } from "../format";
import { post, useStore } from "../store";
import { toast } from "../toast";
import { glanceFigures } from "../unifiedAccount";
import type { AccountGlance, AccountsOverview, SubAccountInfo, SubAccountsAnswer } from "../types";
import { ModeNotice } from "./ModeNotice";
import { ActionButton, ConfirmButton, EmptyState, ErrorLine, Modal } from "./ui";

/**
 * The overview, read when the view opens, when the saved accounts or the active one change, and
 * every 30 s while the page is visible; a read already on its way is never doubled.
 */
function useOverview(refreshKey: string) {
  const [overview, setOverview] = useState<AccountsOverview | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const flight = useRef(false);
  const again = useRef(false);
  const alive = useRef(true);
  const lastRead = useRef(0);

  const load = useCallback(async () => {
    if (flight.current) {
      again.current = true;
      return;
    }
    flight.current = true;
    try {
      do {
        again.current = false;
        setLoading(true);
        try {
          const next = await post<AccountsOverview>("/api/accounts/overview");
          if (alive.current) {
            setOverview(next);
            setError("");
            lastRead.current = Date.now();
          }
        } catch (e) {
          if (alive.current) setError(explainError(e));
        }
      } while (again.current && alive.current);
    } finally {
      flight.current = false;
      if (alive.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, ACCOUNTS_REFRESH_MS);
    const shown = () => {
      if (!document.hidden && Date.now() - lastRead.current >= ACCOUNTS_REFRESH_MS) void load();
    };
    document.addEventListener("visibilitychange", shown);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [load]);

  return { overview, error, loading, load };
}

const COLUMNS: { column: Exclude<AccountColumn, "name">; label: string; title: string }[] = [
  { column: "account_value", label: "Value", title: "Account value of the validator perps account. A unified account keeps its collateral in spot and its perps wallet reads $0.00: its spot USDC stands in for it" },
  { column: "margin_used", label: "Margin", title: "Margin in use" },
  { column: "withdrawable", label: "Free", title: "Withdrawable (a unified account: its spot USDC less the margin in use)" },
  { column: "positions", label: "Pos.", title: "Open perps positions" },
  { column: "unrealized_pnl", label: "uPnL", title: "Unrealized P&L of the open positions" },
  { column: "spot_usdc", label: "Spot USDC", title: "USDC on the spot account" },
];

function SortHead(props: { column: AccountColumn; label: string; title?: string; sort: AccountSort | null; onSort: (column: AccountColumn) => void; right?: boolean }) {
  const on = props.sort?.column === props.column;
  return (
    <th className={cx("th whitespace-normal leading-tight", props.column === "name" ? "px-2" : "px-1.5", props.right && "text-right")} aria-sort={on ? (props.sort!.descending ? "descending" : "ascending") : "none"} title={props.title}>
      <button type="button" className={cx("uppercase tracking-[0.1em] hover:text-fg", on && "text-fg")} onClick={() => props.onSort(props.column)}>
        {props.label}
        {on && <span aria-hidden="true">{props.sort!.descending ? " ↓" : " ↑"}</span>}
      </button>
    </th>
  );
}

function figureClass(text: string, column: AccountColumn, account: AccountGlance): string {
  if (text === "—") return "text-fg-dim";
  if (column === "unrealized_pnl") return (account.unrealized_pnl ?? 0) > 0 ? "text-bid" : (account.unrealized_pnl ?? 0) < 0 ? "text-ask" : "text-fg";
  return "text-fg";
}

function RoleTag() {
  const role = useStore((s) => s.hello?.account_role.kind);
  if (role === "master") return <span className="shrink-0 border border-line px-1 text-caption leading-3 text-fg-dim">Master</span>;
  if (role === "sub") return <span className="shrink-0 border border-line px-1 text-caption leading-3 text-fg">Sub</span>;
  return null;
}

function AccountRow(props: { account: AccountGlance; columns: number; onError: (message: string) => void }) {
  const { account } = props;
  const on = account.selected;
  return (
    <>
      <tr className={cx(on && "bg-ink-700/40")} data-account={account.address}>
        <td className="td max-w-[150px] font-sans">
          <div className="flex items-center gap-1.5">
            <span className={cx("h-1.5 w-1.5 shrink-0", on ? "bg-fg-strong" : "bg-ink-600")} />
            <span className={cx("min-w-0 truncate", on ? "text-fg-strong" : "text-fg")} title={`${account.name}\n${account.address}`}>
              {account.name}
            </span>
            {on && <RoleTag />}
          </div>
          <div className="font-code pl-3 text-read text-fg-dim" title={account.address}>
            {shortAddr(account.address)}
          </div>
        </td>
        {COLUMNS.map(({ column }) => {
          const text = cellText(account, column);
          return (
            <td key={column} className={cx("td num px-1.5 text-right text-read", figureClass(text, column, account))} title={(column === "positions" ? null : (standInNote(account, column) ?? exactText(figureValue(account, column), column === "unrealized_pnl"))) ?? undefined}>
              {text}
            </td>
          );
        })}
        <td className="td px-1.5 text-right">
          {on ? (
            <span className="font-sans text-caption font-bold uppercase tracking-wider text-fg-strong">active</span>
          ) : (
            <span className="inline-flex gap-1">
              <ActionButton
                className="btn-sm px-1.5 text-read"
                title={`Show ${account.name}: it becomes the account on screen. The desk that leaves the screen goes on in the background while it has work.`}
                onError={props.onError}
                onClick={() => switchAccount(account)}
              >
                Switch
              </ActionButton>
              <ConfirmButton className="btn-sm btn-ghost px-1.5 text-read" confirmLabel="Confirm" title="Forget this saved account (nothing happens to the account itself)" onError={props.onError} onConfirm={() => post("/api/accounts/remove", { address: account.address })}>
                Remove
              </ConfirmButton>
            </span>
          )}
        </td>
      </tr>
      {account.error && (
        <tr>
          <td colSpan={props.columns} className="whitespace-normal break-words px-2 pb-1.5 pl-5 text-read text-ask" data-account-error>
            × could not be read: {account.error}
          </td>
        </tr>
      )}
    </>
  );
}

function Totals(props: { accounts: AccountGlance[] }) {
  const totals = accountTotals(props.accounts);
  const shown: Record<Exclude<AccountColumn, "name">, string> = {
    account_value: moneyText(totals.account_value),
    margin_used: moneyText(totals.margin_used),
    withdrawable: moneyText(totals.withdrawable),
    positions: totals.positions == null ? "—" : String(totals.positions),
    unrealized_pnl: pnlText(totals.unrealized_pnl),
    spot_usdc: moneyText(totals.spot_usdc),
  };
  return (
    <tr className="bg-ink-800" data-account-totals>
      <td className="td border-ink-600 font-sans text-caption font-semibold uppercase tracking-wider text-fg-dim">
        Total <span className="font-normal normal-case tracking-normal text-fg-faint">· {readText(totals)}</span>
      </td>
      {COLUMNS.map(({ column }) => (
        <td
          key={column}
          className={cx("td num border-ink-600 px-1.5 text-right text-read font-semibold", shown[column] === "—" ? "text-fg-faint" : "text-fg-strong")}
          title={(column === "positions" ? null : exactText(totals[column], column === "unrealized_pnl")) ?? undefined}
        >
          {shown[column]}
        </td>
      ))}
      <td className="td border-ink-600" />
    </tr>
  );
}

/**
 * The figures Hyperliquid reports for one sub-account: the account value of its perps wallet and its spot USDC. A unified sub-account's perps wallet reads $0.00
 * while its balance sits in spot: there the spot USDC stands in for the value, and the tooltip says so.
 */
function SubFigures(props: { sub: SubAccountInfo }) {
  const shown = glanceFigures(props.sub);
  return (
    <span className="num shrink-0 whitespace-nowrap text-read text-fg-dim">
      value{" "}
      <span className="text-fg" title={shown.note ?? undefined}>
        {moneyText(shown.value)}
      </span>{" "}
      · spot USDC <span className="text-fg">{moneyText(props.sub.spot_usdc)}</span>
    </span>
  );
}

/** The sub-accounts of the master, each with the name it will be saved under. */
function SubAccounts(props: { found: SubAccountsAnswer; saved: string[]; onSaved: () => void }) {
  const [names, setNames] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [done, setDone] = useState<string[]>([]);
  const key = (address: string) => address.toLowerCase();
  const nameOf = (sub: SubAccountInfo) => names[key(sub.address)] ?? defaultSubName(sub);
  const open = unsavedSubs(props.found.sub_accounts, [...props.saved, ...done]);

  const save = async (sub: SubAccountInfo): Promise<boolean> => {
    const name = nameOf(sub).trim();
    const problem = nameProblem(name);
    if (problem) {
      setErrors((current) => ({ ...current, [key(sub.address)]: problem }));
      return false;
    }
    try {
      await post("/api/accounts/save", { name, address: sub.address });
      setErrors((current) => {
        const rest = { ...current };
        delete rest[key(sub.address)];
        return rest;
      });
      setDone((current) => [...current, sub.address]);
      return true;
    } catch (e) {
      setErrors((current) => ({ ...current, [key(sub.address)]: explainError(e) }));
      return false;
    }
  };

  const { sub_accounts: subs } = props.found;
  return (
    <div className="overflow-hidden rounded-ctl border border-line-strong" data-subaccounts>
      <div className="flex items-center gap-2 border-b border-line bg-panel px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate font-sans text-caption font-semibold uppercase tracking-wider text-fg-dim" title={props.found.master}>
          Sub-accounts of {shortAddr(props.found.master)} · {subs.length} found
        </span>
        {open.length > 0 && (
          <ActionButton
            className="btn-sm px-2 text-read"
            onClick={async () => {
              let saved = 0;
              for (const sub of open) if (await save(sub)) saved += 1;
              props.onSaved();
              toast(saved === open.length ? `Saved ${saved} sub-account${saved === 1 ? "" : "s"}` : `Saved ${saved} of ${open.length} sub-accounts - see the rows that failed`, saved === open.length ? "ok" : "warn");
            }}
          >
            Save all ({open.length})
          </ActionButton>
        )}
      </div>
      {subs.length === 0 ? (
        <EmptyState name="no-subs" title="This master has no sub-accounts" hint="Create one at app.hyperliquid.xyz/subAccounts, then find it again." />
      ) : (
        <div className="divide-y divide-line">
          {subs.map((sub) => {
            const isSaved = !open.some((candidate) => key(candidate.address) === key(sub.address));
            const error = errors[key(sub.address)];
            return (
              <div key={sub.address} className="px-2 py-1">
                <div className="flex items-center gap-2">
                  <input
                    className={cx("field field-sm w-40 shrink-0 text-read", error && "field-bad")}
                    aria-label={`Name for ${sub.address}`}
                    value={nameOf(sub)}
                    disabled={isSaved}
                    onChange={(e) => setNames((current) => ({ ...current, [key(sub.address)]: e.target.value }))}
                  />
                  <span className="font-code min-w-0 flex-1 truncate text-read text-fg-dim" title={sub.address}>
                    {shortAddr(sub.address)}
                  </span>
                  <SubFigures sub={sub} />
                  <span className="flex w-16 shrink-0 justify-end">
                    {isSaved ? (
                      <span className="font-sans text-caption font-bold uppercase tracking-wider text-fg-strong">saved ✓</span>
                    ) : (
                      <ActionButton
                        className="btn-sm px-1.5 text-read"
                        onClick={async () => {
                          if (await save(sub)) props.onSaved();
                        }}
                      >
                        Save
                      </ActionButton>
                    )}
                  </span>
                </div>
                {error && <div className="break-words pt-0.5 text-read text-ask">× {error.split("\n")[0]}</div>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** `notice`: the line that says the desk's mode above the table (the header's Accounts window has it; Setup says the mode once, in its step 3). */
export function AccountsPanel(props: { notice?: boolean } = {}) {
  const account = useStore((s) => s.hello?.account ?? null);
  const role = useStore((s) => s.hello?.account_role);
  const savedList = useStore((s) => s.hello?.accounts);
  const saved = (savedList ?? []).map((item) => item.address);
  const { overview, error, loading, load } = useOverview(`${account ?? ""}|${saved.join(",")}`);
  const [sort, setSort] = useState<AccountSort | null>(null);
  const [actionError, setActionError] = useState("");
  const [found, setFound] = useState<SubAccountsAnswer | null>(null);
  const [findError, setFindError] = useState("");

  const blocker = discoverBlocker({ account, account_role: role ?? { kind: "unknown" } });
  const master = masterOf({ account, account_role: role ?? { kind: "unknown" } });
  const rows = overview ? sortAccounts(overview.accounts, sort) : [];
  const skipped = overview ? skippedText(overview.skipped) : null;
  const columns = COLUMNS.length + 2;

  return (
    <>
    {account && props.notice !== false && <ModeNotice className="mb-2" />}
    <div className="space-y-2" data-accounts-panel>
      <div className="flex items-center gap-2">
        <span className="num min-w-0 flex-1 truncate text-read text-fg-dim" aria-live="polite">
          {overview ? `${readAtText(overview.read_ms)} · every ${ACCOUNTS_REFRESH_MS / 1000} s while this is open` : loading ? "Reading the accounts…" : "Not read yet"}
          {loading && overview && " · reading…"}
        </span>
        <ActionButton
          blocked={blocker}
          title={blocker ?? "List the sub-accounts of the master account, to save them here"}
          onError={setFindError}
          onClick={async () => {
            if (!master) return;
            setFound(await post<SubAccountsAnswer>("/api/accounts/discover", { master }));
          }}
        >
          Find sub-accounts
        </ActionButton>
        {/* aria-disabled, not disabled: a button that is disabled while it has the keyboard drops the focus to the page behind the window (a press of it, or the read every 30 s,
            started while it was the focus), and the focus trap of the window then starts again from its first control */}
        <button
          type="button"
          className={cx("btn", loading && "cursor-not-allowed opacity-40")}
          aria-disabled={loading || undefined}
          onClick={() => {
            if (!loading) void load();
          }}
        >
          Refresh
        </button>
      </div>

      {overview && (
        <div className="overflow-x-auto rounded-ctl border border-line-strong">
          <table className="w-full">
            <thead>
              <tr>
                <SortHead column="name" label="Account" sort={sort} onSort={(column) => setSort(nextSort(sort, column))} />
                {COLUMNS.map(({ column, label, title }) => (
                  <SortHead key={column} column={column} label={label} title={title} sort={sort} onSort={(next) => setSort(nextSort(sort, next))} right />
                ))}
                <th className="th" />
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={columns} className="p-0">
                    <EmptyState name="no-accounts" title="No saved accounts yet" hint="Press Connect wallet in the top bar, or add one in Setup, Account & Mode by its public address." />
                  </td>
                </tr>
              ) : (
                rows.map((row) => <AccountRow key={row.address} account={row} columns={columns} onError={setActionError} />)
              )}
            </tbody>
            {rows.length > 0 && (
              <tfoot>
                <Totals accounts={overview.accounts} />
              </tfoot>
            )}
          </table>
        </div>
      )}
      <ErrorLine message={error} />
      <ErrorLine message={actionError} />
      {overview && (
        <p className="text-read text-fg-dim" data-accounts-scope>
          {overview.scope}
          {skipped && ` ${skipped}`}
        </p>
      )}

      <ErrorLine message={findError} />
      {found && (
        <SubAccounts
          // a new answer starts its names over
          key={`${found.master}-${found.sub_accounts.map((sub) => sub.address).join()}`}
          found={found}
          saved={saved}
          onSaved={() => void load()}
        />
      )}
    </div>
    </>
  );
}

/** The panel in a window of its own, opened from the header's account menu. */
export function AccountsDialog(props: { onClose: () => void }) {
  const network = useStore((s) => networkWord(s.hello));
  return (
    <Modal
      title={
        <>
          Accounts · <span className={network === "mainnet" ? "text-amber" : "text-fg-dim"}>{network}</span>
        </>
      }
      label="Accounts"
      width={860}
      layer="z-[60]"
      onClose={props.onClose}
    >
      <AccountsPanel />
    </Modal>
  );
}
