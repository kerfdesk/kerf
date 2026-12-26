// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sub-accounts of the connected master wallet, as a short list with one click to put one into the Multi-Account Desk: name, short
// address, equity, and "Add to Multi-Account Desk" (a follower that is switched off, a fixed 1x, no cap; arming it still needs its own
// verified agent). It is asked once when the wallet is connected or the panel opens, never in a loop, and it is not there at all when
// the wallet has no sub-accounts or is not a master. What it decides is in ../subAccounts.ts; the core's side is
// `POST /api/accounts/discover` and `POST /api/copy/followers/add`.

import { useEffect, useState } from "react";
import { savedCopyConfig } from "../deskActions";
import { shortAddr } from "../format";
import { get, post, refreshDesks, useStore } from "../store";
import { ADD_TITLE, addedText, addRequest, afterSettings, askedMaster, askFresh, askKey, IN_DESK_WORDS, shown, standingOf, summaryOf, viewsOf } from "../subAccounts";
import { toast } from "../toast";
import type { CopyAnswer, SubAccountsBalances } from "../types";
import { ActionButton, ErrorLine } from "./ui";

/**
 * What was asked of the core for a wallet, kept so a panel that opens again within a minute does not ask again: a failed ask is kept
 * too (as no answer), so a core that does not answer is not asked over and over.
 */
const kept = new Map<string, { at: number; answer: SubAccountsBalances | null }>();
const asking = new Map<string, Promise<SubAccountsBalances | null>>();

async function ask(key: string, master: string): Promise<SubAccountsBalances | null> {
  const known = kept.get(key);
  if (known && askFresh(known.at, Date.now())) return known.answer;
  const running = asking.get(key);
  if (running) return running;
  const started = post<SubAccountsBalances>("/api/accounts/discover", { master })
    .catch(() => null)
    .then((answer) => {
      kept.set(key, { at: Date.now(), answer });
      return answer;
    })
    .finally(() => asking.delete(key));
  asking.set(key, started);
  return started;
}

/** Forgets what was asked (a test starts every desk from nothing). */
export function forgetSubAccounts(): void {
  kept.clear();
  asking.clear();
}

export function SubAccountsBlock() {
  const hello = useStore((s) => s.hello);
  const feed = useStore((s) => s.desks);
  const held = savedCopyConfig.use();
  const master = askedMaster(hello);
  const key = master && hello ? askKey(hello.network, master) : null;
  const [answer, setAnswer] = useState<SubAccountsBalances | null>(null);
  const [copy, setCopy] = useState<CopyAnswer | null>(null);
  const [error, setError] = useState("");

  // asked once when the wallet is connected or the panel opens; the settings the desk keeps are read with it
  useEffect(() => {
    if (!key || !master) {
      setAnswer(null);
      return;
    }
    let alive = true;
    void ask(key, master).then((found) => alive && setAnswer(found));
    get<CopyAnswer>("/api/copy")
      .then((read) => {
        if (!alive) return;
        setCopy(read);
        if (savedCopyConfig.get() === null) savedCopyConfig.set(read.config);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [key, master]);

  const settings = held ?? copy?.config ?? null;
  // the rows follow the settings of the desk, whoever changed them (this list, or the form below it)
  const live = answer && settings ? afterSettings(answer, settings) : answer;
  if (!master || !live || !shown(live)) return null;
  // a copy exists while one runs and after it ended until Stop: the core keeps the settings still then
  const standing = standingOf(settings, feed ? feed.copy : (copy?.status ?? null));
  const views = viewsOf(live, standing);

  const add = async (address: string) => {
    const sub = live.sub_accounts.find((row) => row.address === address);
    if (!sub || !key) return;
    const done = await post<CopyAnswer>("/api/copy/followers/add", addRequest(sub));
    savedCopyConfig.set(done.config);
    setCopy(done);
    const next = afterSettings(live, done.config);
    kept.set(key, { at: Date.now(), answer: next });
    setAnswer(next);
    toast(addedText(views.find((view) => view.address === address)?.name ?? shortAddr(address)), "ok");
    void refreshDesks().catch(() => {});
  };

  return (
    <section className="space-y-1.5 border-t border-line pt-3" data-sub-accounts>
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="panel-title" title="The sub-accounts of the connected wallet: each trades through the master's agent, so one click is enough to put it into the Multi-Account Desk">
          Sub-accounts
        </span>
        <span className="num text-read text-fg-faint" data-sub-summary>
          {summaryOf(live)}
        </span>
        <span className="min-w-0 flex-1 truncate text-read text-fg-faint" title={ADD_TITLE}>
          of {shortAddr(master)} · one click adds one as a follower, switched off
        </span>
      </div>
      <div className="divide-y divide-line border border-line">
        {views.map((view) => (
          <div key={view.address} className="flex items-center gap-2 px-2 py-1" data-sub={view.address}>
            <span className="min-w-0 max-w-[260px] flex-1 truncate font-sans text-read font-semibold text-fg" title={view.name}>
              {view.name}
            </span>
            <span className="num shrink-0 text-read text-fg-faint" title={view.address}>
              {view.short}
            </span>
            <span className="num ml-auto shrink-0 whitespace-nowrap text-read text-fg-dim" title={view.equityTitle} data-sub-equity>
              {view.equity}
            </span>
            <span className="flex w-[196px] shrink-0 justify-end">
              {view.action.kind === "in_desk" ? (
                <span className="whitespace-nowrap font-sans text-caption font-bold uppercase tracking-wider text-fg-strong" data-sub-state="in-desk">
                  {IN_DESK_WORDS} ✓
                </span>
              ) : (
                <ActionButton className="btn-sm whitespace-nowrap px-2 text-read" blocked={view.action.kind === "blocked" ? view.action.why : null} title={ADD_TITLE} onError={setError} onClick={() => add(view.address)}>
                  Add to Multi-Account Desk
                </ActionButton>
              )}
            </span>
          </div>
        ))}
      </div>
      <ErrorLine message={error} />
    </section>
  );
}
