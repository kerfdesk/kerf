// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The account in the middle island. With no wallet it is one button, `Connect wallet`, which opens the connect wizard. With one it is the
// account's name and short address; its menu lists the saved accounts and sub-accounts of this network (switching restarts the streams),
// says what the agent wallet is doing (the agent's state lives here, not in a column of its own) and leads to the accounts overview and
// to Setup. An agent that is missing or not yet approved is a small amber word in the button itself, so it is seen without opening anything.

import { useEffect, useRef, useState } from "react";
import { cx, shortAddr } from "../../format";
import { share } from "../../shareMode";
import { switchAccount } from "../../deskActions";
import { explainError } from "../../errors";
import { useStore } from "../../store";
import { accountLine, priorityNote } from "../../unifiedAccount";
import { openConnectWizard, useConnectWizard } from "../../wizardStore";
import { AccountsDialog } from "../AccountsPanel";
import { CaretIcon } from "./icons";
import { menuItems, usePopover, walkMenu } from "./usePopover";
import { useInsideWindow } from "../../placeMenu";
import { GroupHead, IconTile, OnNow, Row, Rows } from "../Rows";

/**
 * The name the bar keeps at its tighter levels (the Night header's level 2): a name of up to 12 characters as it is, a longer one by its first word (the whole
 * name is in the tooltip and in the menu), so the bar shows a name and not the front of one cut in the middle. Share mode writes the name as dots first, so
 * the first word of an account's name is never on screen while it is on.
 */
export function shortAccountName(name: string): string {
  const text = name.trim();
  if (Array.from(text).length <= 12) return text;
  const first = text.split(/\s+/)[0];
  return Array.from(first).length >= 3 ? first : text;
}

/** `lean` (the Night header): the account is its name alone, the address is in the tooltip and the menu; a healthy desk spends no more room on it. */
export function AccountSelector(props: {
  onSetup: () => void;
  lean?: boolean;
}) {
  const hello = useStore((s) => s.hello);
  const account = useStore((s) => s.state?.account);
  const spotUsdc = useStore((s) => s.state?.spot?.usdc?.available);
  const wizard = useConnectWizard();
  const pop = usePopover();
  const menu = useRef<HTMLDivElement>(null);
  useInsideWindow(pop.open, menu);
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

  // with no active account the bar says Connect wallet (the one primary action of a desk that has none); accounts that are saved are in a menu beside it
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
      <span className="shrink-0 rounded-[3px] border border-line-strong px-1 text-caption leading-3 text-fg-dim">Master</span>
    ) : role.kind === "sub" ? (
      <span className="shrink-0 rounded-[3px] border border-line-strong px-1 text-caption leading-3 text-fg" title={`sub-account of ${role.master}`}>
        Sub
      </span>
    ) : role.kind === "unsupported" ? (
      <span className="shrink-0 rounded-[3px] border border-ask/60 px-1 text-caption leading-3 text-ask" title={role.reason}>
        Not tradable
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
            data-account-tone={hello.exec_mode === "paper" ? "quiet" : "primary"}
            className={hello.exec_mode === "paper" ? "btn shrink-0 whitespace-nowrap px-3 text-fg hover:text-fg-strong" : "btn btn-lime shrink-0 whitespace-nowrap px-3"}
            aria-haspopup="dialog"
            aria-expanded={wizard.open}
            title="Connect a wallet or enter a public address: Paper trading needs none, Live trading needs a wallet and a trade-only agent"
            onClick={() => openConnectWizard()}
          >
            {props.lean ? (
              <>
                <span className="group-[.fit-1]:hidden">Connect wallet</span>
                <span className="hidden group-[.fit-1]:inline">Connect</span>
              </>
            ) : (
              "Connect wallet"
            )}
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
          className="flex h-[var(--ctl-h)] max-w-full items-center gap-2 rounded-ctl border border-ink-600 bg-ctl px-2 text-left hover:border-ink-550 hover:bg-ink-650"
          title={`${current ? `${current.name} (${hello.account})\n` : ""}${hello.account ? "" : "No account is active. "}Trading account: switch between your saved accounts and sub-accounts.\nAgent wallet: ${hello.agent ? `${shortAddr(hello.agent)} · ${agentWords}` : agentWords}${modeLine ? `\n${modeLine}` : ""}${emptyNote ? `\n${emptyNote}` : ""}${balance?.note ? `\n${balance.note}` : ""}`}
          onKeyDown={(event) => {
            if (!pop.open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              pop.setOpen(true);
            }
          }}
          onClick={pop.toggle}
        >
          {role.kind === "sub" && <span className="rounded-[3px] border border-line-strong px-1 text-caption leading-3 text-fg">Sub</span>}
          {role.kind === "unsupported" && (
            <span className="rounded-[3px] border border-ask/60 px-1 text-caption leading-3 text-ask" title={role.reason}>
              Not tradable
            </span>
          )}
          <span className="flex min-w-0 items-baseline gap-1.5 whitespace-nowrap text-read">
            {/* a long name gives way to the room there is; the address is a value and never does */}
            <span className="fit-long-2 min-w-0 max-w-[150px] truncate font-semibold text-fg-strong">{current?.name ?? "Account"}</span>
            <span className="fit-short-2 min-w-0 max-w-[104px] truncate font-semibold text-fg-strong">
              {props.lean ? shortAccountName(share.name(current?.name ?? "Account")) : (current?.name ?? "Account")}
            </span>
            <span
              className={cx(
                "font-code fit-gone-2 shrink-0 text-fg-dim",
                props.lean && "max-[1679px]:hidden",
              )}
            >
              {shortAddr(hello.account)}
            </span>
          </span>
          {agentState !== "ok" && (
            <span data-agent data-agent-state={agentState} className="shrink-0 whitespace-nowrap rounded-[3px] border border-amber/60 bg-amber/10 px-1.5 text-read font-semibold leading-4 text-amber">
              {/* the tightest level of the bar keeps the sign alone: the words are in the tooltip and in the menu. The Night header holds the words one level longer (3): a wallet with no agent to approve is a thing to do */}
              <span className={props.lean ? "fit-long-3" : "fit-long-2"}>{agentState === "none" ? "No agent" : agentState === "pending" ? "Approve agent" : "Agent ?"}</span>
              <span className={props.lean ? "fit-short-3" : "fit-short-2"}>!</span>
            </span>
          )}
          <CaretIcon size={12} className="shrink-0 text-fg-dim" />
        </button>
      )}
      {pop.open && (
        <div ref={menu} data-overlay role="menu" aria-label={hello.sandbox ? "Simulated accounts" : `Accounts on ${hello.network}`} onKeyDown={(event) => walkMenu(event, menu.current)} className="menu-card absolute left-0 top-full z-50 mt-2 w-[336px] whitespace-normal">
          <GroupHead>{hello.sandbox ? "Simulated accounts" : `Accounts on ${hello.network}`}</GroupHead>
          {modeLine && (
            <div className="mx-1 mb-2 text-read text-fg-dim" title="Standard: separate perps and spot balances, margin per perp dex. Unified / Portfolio Margin: one balance per collateral token, shared by spot and every perp dex.">
              {modeLine}
            </div>
          )}
          {emptyNote && (
            <div role="note" className="mx-1 mb-2 text-read text-amber" data-perps-empty>
              {emptyNote}
            </div>
          )}
          {priority && (
            <div role="note" className="mx-1 mb-2 text-read text-amber" title={priority.full} data-mode-priority>
              {priority.short}
            </div>
          )}
          {hello.accounts.length === 0 && <p className="mx-1 text-read text-fg-dim">No saved accounts yet. Add one in Setup.</p>}
          {hello.accounts.length > 0 && (
            <Rows>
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
                    className={cx("grp-row", on && "grp-on !opacity-100", busy && !on && "cursor-wait")}
                    onClick={() => {
                      if (!busy && !on) void select(saved.address, saved.name);
                    }}
                  >
                    <IconTile icon="account" />
                    <span className="min-w-0 flex-1">
                      <span className="grp-name flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 truncate">{saved.name}</span>
                        {on && roleTag}
                      </span>
                      <span className="font-code block text-caption text-fg-faint">{shortAddr(saved.address)}</span>
                    </span>
                    {on ? <OnNow /> : <span className="btn btn-sm">Use</span>}
                  </button>
                );
              })}
            </Rows>
          )}
          {error && (
            <div role="alert" className="whitespace-pre-wrap break-words border-t border-ask/40 bg-ask/10 px-3 py-1.5 text-read leading-snug text-ask">
              {error}
            </div>
          )}
          <GroupHead>Trading key</GroupHead>
          <Rows>
            <div className="grp-row" data-agent-row title="The trade-only agent wallet: it places and cancels orders and can never withdraw">
              <IconTile icon="key" off={!agentOk} />
              <span className="min-w-0 flex-1">
                <span className="grp-name">Agent wallet</span>
                <span className={cx("num block truncate text-caption", agentOk ? "text-fg-dim" : "text-amber")}>{hello.agent ? `${shortAddr(hello.agent)} · ${agentWords}` : agentWords}</span>
              </span>
              {!agentOk && (
                <button
                  type="button"
                  role="menuitem"
                  data-menu-item
                  className="btn btn-amber btn-sm shrink-0"
                  onClick={() => {
                    pop.setOpen(false);
                    openConnectWizard();
                  }}
                >
                  {hello.agent ? "Approve" : "Set up"}
                </button>
              )}
            </div>
          </Rows>
          <Rows className="mt-5">
            <Row
              icon="list"
              name="Accounts overview"
              hint="Value, margin and P&L of every saved account"
              title="Value, margin, open positions and P&L of every saved account"
              role="menuitem"
              data={{ "data-menu-item": "" }}
              onClick={() => {
                pop.setOpen(false);
                setOverview(true);
              }}
            />
            <Row
              icon="gear"
              name="Add or manage accounts in Setup"
              role="menuitem"
              data={{ "data-menu-item": "" }}
              onClick={() => {
                pop.setOpen(false);
                props.onSetup();
              }}
            />
          </Rows>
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
