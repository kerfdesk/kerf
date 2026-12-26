// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The fee check (/check): an address in, the account's own fees out, read by the browser from Hyperliquid and worked out on the page. The
// address is never put in the page's URL, in storage or in a request to anyone but Hyperliquid.

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Header } from "../components/Header";
import { Footer } from "../components/QuickStart";
import { Ext, cx } from "../components/ui";
import { RELEASES_URL } from "../config";
import { DAYS, MAX_ORDER_USD, check, groupOf, isAddress, type Case, type Group, type Result } from "./calc.ts";
import { bps, drawCard, pct } from "./card.ts";
import { GROUPS, GROUPS_DATE } from "./groups.ts";
import { ReadError, readAccount } from "./read.ts";

interface Shown {
  result: Result | null;
  group: Group | null;
  whole: boolean;
}

const money = (value: number): string => {
  const size = Math.abs(value);
  const digits = size >= 1000 ? 0 : 2;
  return `${value < 0 ? "−" : ""}$${size.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
};
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const CASES: Array<{ id: Case; label: string; note: string }> = [
  { id: "pessimistic", label: "Pessimistic", note: "home connection, $50,000 orders" },
  { id: "realistic", label: "Realistic", note: "home connection, $10,000 orders" },
  { id: "optimistic", label: "Optimistic", note: "server near the exchange, $1,000 orders" },
];

function Figure(props: { id: string; label: string; value: string; children?: ReactNode }) {
  return (
    <div className="panel p-4" data-check-figure={props.id}>
      <p className="label">{props.label}</p>
      <p className="num mt-2 text-[26px] font-semibold text-fg-strong">{props.value}</p>
      <p className="mt-1 text-[14px] leading-[21px] text-fg-dim">{props.children}</p>
    </div>
  );
}

function Report({ shown }: { shown: Shown }) {
  const { result, group } = shown;
  const [saved, setSaved] = useState("");
  if (!result) {
    return (
      <p className="panel p-4 text-[14px] text-fg" data-check-empty>
        No fills in the last {DAYS} days at this address. An agent wallet has none of its own: use the address of the account it trades for.
      </p>
    );
  }
  const covered = result.coveredUsd > 0;
  const save = async () => {
    const blob = await drawCard({
      takerShare: result.takerShare,
      feeBps: result.feeBps,
      savingBps: covered ? result.saving.realistic.bps : null,
      group: group && { label: group.label, takerShare: group.takerShare },
    });
    if (!blob) return setSaved("This browser cannot draw the picture.");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "kerf-fee-check.png";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    setSaved("Saved as kerf-fee-check.png");
  };
  return (
    <div data-check-report>
      <p className="text-[14px] text-fg-dim" data-check-window>
        {result.fills.toLocaleString("en-US")} fills, {day(result.fromMs)} to {day(result.toMs)} UTC.
        {!shown.whole && ` This account trades more than the page reads in ${DAYS} days: these are its newest fills only.`}
      </p>
      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        <Figure id="taker" label="Taker share" value={pct(result.takerShare)}>
          {money(result.takerUsd)} of {money(result.volumeUsd)} took liquidity.
        </Figure>
        <Figure id="fees" label="Fees paid" value={money(result.feesUsd)}>
          {bps(result.feeBps)} of the volume{result.builderUsd > 0 ? `, ${money(result.builderUsd)} of it in builder fees.` : "."}
        </Figure>
        <Figure id="group" label="Accounts of this size" value={group ? pct(group.takerShare) : "n/a"}>
          {group ? `Median taker share at ${group.label} a month; median fee ${bps(group.feeBps)}.` : "Compared from $1M of volume a month."}
        </Figure>
      </div>

      <section className="panel mt-3" aria-labelledby="saving-title" data-check-saving>
        <div className="panel-hd">
          <h2 id="saving-title" className="panel-title">
            If the taker orders had rested instead
          </h2>
          <span className="chip ml-auto">Estimate</span>
        </div>
        {covered ? (
          <>
            <div className="grid sm:grid-cols-3">
              {CASES.map(({ id, label, note }) => {
                const { usd, bps: rate } = result.saving[id];
                return (
                  <div key={id} className="border-b border-line p-4 last:border-b-0 sm:border-b-0 sm:border-r sm:last:border-r-0" data-check-case={id}>
                    <p className="label">{label}</p>
                    <p className={cx("num mt-2 text-[22px] font-semibold", "text-fg")}>{usd > 0 ? money(usd) : "No saving"}</p>
                    <p className="mt-1 text-[14px] leading-[21px] text-fg-dim">
                      {usd > 0 ? `${bps(rate)} on ${money(result.coveredUsd)}` : `on ${money(result.coveredUsd)}`}; {note}
                    </p>
                  </div>
                );
              })}
            </div>
            <p className="border-t border-line p-4 text-[14px] leading-[21px] text-fg-dim">
              Covers taker orders up to {money(MAX_ORDER_USD)} in BTC, ETH and SOL perpetuals, the only ones measured.
              {result.uncoveredUsd > 0 && ` The other ${money(result.uncoveredUsd)} of taker volume is left out.`}
            </p>
          </>
        ) : (
          <p className="p-4 text-[15px] leading-6 text-fg">
            No estimate: it covers taker orders up to {money(MAX_ORDER_USD)} in BTC, ETH and SOL perpetuals, and this account has none in the window.
          </p>
        )}
      </section>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Ext href={RELEASES_URL} className="btn btn-main">
          Download KERF
        </Ext>
        <button type="button" className="btn" data-check-card onClick={() => void save()}>
          Save as a picture
        </button>
        <span role="status" className="text-[14px] text-fg-dim">
          {saved || "The picture has percentages and bps only: no address, no amounts."}
        </span>
      </div>
    </div>
  );
}

export function CheckApp() {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [shown, setShown] = useState<Shown | null>(null);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const user = text.trim().toLowerCase();
    setShown(null);
    if (!isAddress(user)) return setProblem("An address is 0x and 40 characters, 0-9 and a-f. Never paste a private key anywhere.");
    setProblem("");
    running.current?.abort();
    const mine = new AbortController();
    running.current = mine;
    setBusy(true);
    try {
      const account = await readAccount(user, Date.now(), mine.signal);
      if (running.current !== mine) return;
      setShown({ result: check(account.fills, account.makerRate), group: groupOf(GROUPS, account.monthUsd), whole: account.whole });
    } catch (error) {
      if (running.current !== mine || mine.signal.aborted) return;
      setProblem(error instanceof ReadError ? error.message : "The answer could not be read. Try again later.");
    } finally {
      if (running.current === mine) setBusy(false);
    }
  };

  return (
    <>
      <Header page="check" />
      <main className="page max-w-[960px] pb-16 pt-10">
        <h1 className="h2">Hyperliquid fee check</h1>
        <p className="lede">What an account paid in fees over the last {DAYS} days, how much of its volume took liquidity, and what resting orders might have saved. A free page of KERF, a trading desk for Hyperliquid that runs on your computer.</p>
        <form className="mt-6 flex flex-col gap-2 sm:flex-row" onSubmit={(event) => void submit(event)}>
          <label htmlFor="check-address" className="sr-only">
            Account address
          </label>
          <input
            id="check-address"
            className="min-w-0 flex-1 rounded-ctl font-mono border border-line bg-ink-900 px-3 py-2.5 text-[14px] text-fg placeholder:text-fg-faint"
            placeholder="0x… account address"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={text}
            aria-invalid={problem !== ""}
            aria-describedby="check-privacy"
            onChange={(event) => setText(event.target.value)}
          />
          <button type="submit" className="btn btn-main" disabled={busy}>
            {busy ? "Reading…" : "Check"}
          </button>
        </form>
        <p id="check-privacy" className="mt-2 text-[14px] leading-[21px] text-fg-dim">
          Your browser asks Hyperliquid&apos;s public API directly. The address is not sent to us and not stored. No wallet, no sign-up.
        </p>
        <div className="mt-6" aria-live="polite">
          {problem && (
            <p role="alert" className="panel p-4 text-[14px] text-fg" data-check-problem>
              {problem}
            </p>
          )}
          {shown && <Report shown={shown} />}
        </div>

        <section className="mt-12 border-t border-line pt-6 text-[15px] leading-6 text-fg-dim">
          <h2 className="text-[20px] font-semibold text-fg-strong">How it is worked out</h2>
          <ul className="mt-3 list-disc space-y-2 pl-5">
            <li>Fees, volume and the taker share are added up from the account&apos;s fills as Hyperliquid reports them.</li>
            <li>
              The saving is the exchange fee of each covered taker fill, less the account&apos;s maker fee, less what waiting costs on the price: 1.81, 1.51 and 0.89 bps in the three cases.
            </li>
            <li>
              Those three numbers come from 37,440 simulated orders on the recorded order book of 2 to 11 December 2025: an order that rests at the best price and follows it,
              with the part unfilled after 90 seconds taken. Other days can differ. A live check on 2026-12-17, 120 Smart Maker orders of
              about $12 against 120 taker orders on BTC, ETH and SOL, found resting cheaper by 2.23 bps (standard error 0.45).
            </li>
            <li>An order that rests can miss a move. Where speed matters more than the fee, taking is the right choice.</li>
            <li>
              The medians are of {GROUPS.reduce((sum, group) => sum + group.accounts, 0)} accounts picked at random from Hyperliquid&apos;s public leaderboard on {GROUPS_DATE}, up to 2,000 newest
              fills of each.
            </li>
          </ul>
        </section>
      </main>
      <Footer />
    </>
  );
}
