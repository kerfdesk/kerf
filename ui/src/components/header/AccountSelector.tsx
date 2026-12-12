// The account in the middle island. With no wallet it is one button, `Connect Wallet`, which opens the connect wizard. With one it is the
// account's name and short address; its menu lists the saved accounts and sub-accounts of this network (switching restarts the streams),
// says what the agent wallet is doing (the agent's state lives here, not in a column of its own) and leads to the accounts overview and
// to Setup. An agent that is missing or not yet approved is a small amber word in the button itself, so it is seen without opening anything.

import { useEffect, useRef, useState } from "react";
import { cx, shortAddr } from "../../format";
import { switchAccount } from "../../deskActions";
import { explainError } from "../../errors";
import { useStore } from "../../store";
import { accountLine, priorityNote } from "../../unifiedAccount";
import { openConnectWizard, useConnectWizard } from "../../wizardStore";
import { AccountsDialog } from "../AccountsPanel";
import { CaretIcon, CheckIcon } from "./icons";
import { menuItems, usePopover, walkMenu } from "./usePopover";

const ITEM = "focus-visible:-outline-offset-2";

export function AccountSelector(props: { onSetup: () => void }) {
  const hello = useStore((s) => s.hello);
  const account = useStore((s) => s.state?.account);
  const spotUsdc = useStore((s) => s.state?.spot?.usdc?.available);
  const wizard = useConnectWizard();
  const pop = usePopover();
  const menu = useRef<HTMLDivElement>(null);
  const [overview, setOverview] = useState(false);
  const [busy, setBusy] = useState(false);
  // taken in the press itself: a second press that arrives before `busy` is drawn switches nothing
  const flying = useRef(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!pop.open) {
      setError("");
      return;
    }
    // the arrow keys work at once: the active account (or the first entry) takes the focus
    const items = menuItems(menu.current);
    (items.find((item) => item.getAttribute("aria-current") === "true") ?? items[0])?.focus();
  }, [pop.open]);
  if (!hello) return null;

  // with no active account the bar says Connect Wallet (the one primary action of a desk that has none); accounts that are saved are in a menu beside it
  const active = hello.account?.toLowerCase();
  const current = hello.accounts.find((a) => a.address.toLowerCase() === active);
  const role = hello.account_role;
  const balance = account?.balance;
  // the mode, the collateral and the free amount (a unified account's collateral is its spot USDC); a standard account whose perps wallet is empty while USDC sits in spot says so (src/unifiedAccount.ts)
  const line = accountLine(account, spotUsdc);
  const modeLine = line?.text ?? null;
  const emptyNote = line?.note ?? null;
  // (v1.2.2) a Unified or Portfolio Margin account gets no mempool priority on Hyperliquid: words only
  const priority = modeLine ? priorityNote(account) : null;
  const agentOk = Boolean(hello.agent && hello.agent_approved);
  const agentState = !hello.agent ? "none" : agentOk ? "ok" : hello.agent_approved === false ? "pending" : "unknown";
  const agentWords = { none: "Not set up", ok: "Approved on chain", pending: "Not approved yet", unknown: "Approval not verified yet" }[agentState];
  const select = async (address: string, name: string) => {
    if (flying.current) return;
    flying.current = true;
    setBusy(true);
    setError("");
    try {
      await switchAccount({ name, address });
      pop.setOpen(false);
    } catch (e) {
      // a refusal of the core (a switch while the network changes, a full list of desks) is shown in full
      setError(explainError(e));
    } finally {
      flying.current = false;
      setBusy(false);
    }
  };
  const roleTag =
    role.kind === "master" ? (
      <span className="shrink-0 rounded-[3px] border border-line-strong px-1 text-caption leading-3 text-fg-dim">MASTER</span>
    ) : role.kind === "sub" ? (
      <span className="shrink-0 rounded-[3px] border border-line-strong px-1 text-caption leading-3 text-fg" title={`sub-account of ${role.master}`}>
        SUB
      </span>
    ) : role.kind === "unsupported" ? (
      <span className="shrink-0 rounded-[3px] border border-ask/60 px-1 text-caption leading-3 text-ask" title={role.reason}>
        NOT TRADABLE
      </span>
    ) : null;

  return (
    <div ref={pop.root} className="relative min-w-0 shrink-0">
      {!hello.account ? (
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-hdr-account
            data-account-state="none"
            className="btn btn-lime shrink-0 whitespace-nowrap px-3"
            aria-haspopup="dialog"
            aria-expanded={wizard.open}
            title="Connect a wallet or enter a public address: Paper trading needs none, Live trading needs a wallet and a trade-only agent"
            onClick={() => openConnectWizard()}
          >
            Connect Wallet
          </button>
          {hello.accounts.length > 0 && (
            <button
              ref={pop.trigger}
              type="button"
              data-saved-accounts
              aria-haspopup="menu"
              aria-expanded={pop.open}
              aria-label="Saved accounts"
              title="Saved accounts: pick one to trade with"
              className="btn btn-icon btn-ghost shrink-0 text-fg-dim hover:text-fg"
              onClick={pop.toggle}
            >
              <CaretIcon size={12} />
            </button>
          )}
        </div>
      ) : (
        <button
          ref={pop.trigger}
          type="button"
          data-hdr-account
          data-account-state={agentState === "ok" ? "ready" : "needs-agent"}
          aria-haspopup="menu"
          aria-expanded={pop.open}
          className="flex h-8 max-w-full items-center gap-2 rounded-ctl border border-transparent px-2 text-left hover:border-line-strong hover:bg-ink-800"
          title={`${current ? `${current.name} (${hello.account})\n` : ""}${hello.account ? "" : "No account is active. "}Trading account: switch between your saved accounts and sub-accounts.\nAgent wallet: ${hello.agent ? `${shortAddr(hello.agent)} · ${agentWords}` : agentWords}${modeLine ? `\n${modeLine}` : ""}${emptyNote ? `\n${emptyNote}` : ""}${balance?.note ? `\n${balance.note}` : ""}`}
          onKeyDown={(event) => {
            if (!pop.open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              pop.setOpen(true);
            }
          }}
          onClick={pop.toggle}
        >
          {role.kind === "sub" && <span className="rounded-[3px] border border-line-strong px-1 text-caption leading-3 text-fg">SUB</span>}
          {role.kind === "unsupported" && (
            <span className="rounded-[3px] border border-ask/60 px-1 text-caption leading-3 text-ask" title={role.reason}>
              NOT TRADABLE
            </span>
          )}
          <span className="flex min-w-0 items-baseline gap-1.5 whitespace-nowrap text-read">
            {/* a long name gives way to the room there is; the address is a value and never does */}
            <span className="fit-long-2 min-w-0 max-w-[150px] truncate font-semibold text-fg-strong">{current?.name ?? "Account"}</span>
            <span className="fit-short-2 min-w-0 max-w-[104px] truncate font-semibold text-fg-strong">{current?.name ?? "Account"}</span>
            <span className="num fit-gone-2 shrink-0 text-fg-dim">{shortAddr(hello.account)}</span>
          </span>
          {agentState !== "ok" && (
            <span data-agent data-agent-state={agentState} className="shrink-0 whitespace-nowrap rounded-[3px] border border-amber/60 bg-amber/10 px-1.5 text-read font-semibold leading-4 text-amber">
              {/* the tightest level of the bar keeps the sign alone: the words are in the tooltip and in the menu */}
              <span className="fit-long-2">{agentState === "none" ? "No agent" : agentState === "pending" ? "Approve agent" : "Agent ?"}</span>
              <span className="fit-short-2">!</span>
            </span>
          )}
          <CaretIcon size={12} className="shrink-0 text-fg-dim" />
        </button>
      )}
      {pop.open && (
        <div ref={menu} data-overlay role="menu" aria-label={`Accounts on ${hello.network}`} onKeyDown={(event) => walkMenu(event, menu.current)} className="absolute left-0 top-full z-50 mt-2 w-80 rounded-card border border-line-strong bg-elevated shadow-[0_16px_40px_rgba(var(--k-shadow),0.55)]">
          <div className="label border-b border-line px-3 py-2">Accounts on {hello.network}</div>
          {modeLine && (
            <div className="border-b border-line px-3 py-1.5 text-read text-fg-dim" title="Standard: separate perps and spot balances, margin per perp dex. Unified / Portfolio Margin: one balance per collateral token, shared by spot and every perp dex.">
              {modeLine}
            </div>
          )}
          {emptyNote && (
            <div role="note" className="border-b border-line px-3 py-1.5 text-read text-amber" data-perps-empty>
              {emptyNote}
            </div>
          )}
          {priority && (
            <div role="note" className="border-b border-line px-3 py-1.5 text-read text-amber" title={priority.full} data-mode-priority>
              {priority.short}
            </div>
          )}
          {hello.accounts.length === 0 && <div className="px-3 py-2 text-read text-fg-faint">No saved accounts yet. Add one in Setup.</div>}
          {hello.accounts.map((saved) => {
            const on = saved.address.toLowerCase() === active;
            return (
              <button
                key={saved.address}
                type="button"
                role="menuitem"
                data-menu-item
                aria-current={on ? "true" : undefined}
                aria-disabled={busy || on || undefined}
                className={cx("flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-read", ITEM, on ? "bg-ink-700 text-fg-strong" : "text-fg hover:bg-ink-800 focus-visible:bg-ink-800", busy && !on && "cursor-wait")}
                onClick={() => {
                  if (!busy && !on) void select(saved.address, saved.name);
                }}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  {on && <CheckIcon size={12} className="shrink-0" />}
                  <span className="min-w-0 truncate">{saved.name}</span>
                  {on && roleTag}
                </span>
                <span className="num shrink-0 text-read text-fg-dim">{shortAddr(saved.address)}</span>
              </button>
            );
          })}
          {error && (
            <div role="alert" className="whitespace-pre-wrap break-words border-t border-ask/40 bg-ask/10 px-3 py-1.5 text-read leading-snug text-ask">
              {error}
            </div>
          )}
          <div className="flex items-center justify-between gap-3 border-t border-line px-3 py-2" data-agent-row>
            <div className="min-w-0">
              <div className="label">Agent wallet</div>
              <div className={cx("num truncate text-read", agentOk ? "text-fg-strong" : "text-amber")}>{hello.agent ? `${shortAddr(hello.agent)} · ${agentWords}` : agentWords}</div>
            </div>
            {!agentOk && (
              <button
                type="button"
                role="menuitem"
                data-menu-item
                className={cx("btn btn-amber shrink-0 px-2.5", ITEM)}
                onClick={() => {
                  pop.setOpen(false);
                  openConnectWizard();
                }}
              >
                {hello.agent ? "Approve" : "Set up"}
              </button>
            )}
          </div>
          <button
            type="button"
            role="menuitem"
            data-menu-item
            className={cx("w-full border-t border-line px-3 py-2 text-left text-caption font-semibold uppercase tracking-wider text-fg-dim hover:text-fg focus-visible:text-fg", ITEM)}
            title="Value, margin, open positions and P&L of every saved account"
            onClick={() => {
              pop.setOpen(false);
              setOverview(true);
            }}
          >
            Accounts overview...
          </button>
          <button
            type="button"
            role="menuitem"
            data-menu-item
            className={cx("w-full rounded-b-card border-t border-line px-3 py-2 text-left text-caption font-semibold uppercase tracking-wider text-fg-dim hover:text-fg focus-visible:text-fg", ITEM)}
            onClick={() => {
              pop.setOpen(false);
              props.onSetup();
            }}
          >
            Add or manage accounts in Setup...
          </button>
        </div>
      )}
      {overview && (
        <AccountsDialog
          onClose={() => {
            setOverview(false);
            pop.trigger.current?.focus();
          }}
        />
      )}
    </div>
  );
}
