// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The NEWS tab of the bottom panel: headlines as a tape (time, source, headline, the markets it names,
// the rules it matched) with Buy and Sell that open the Smart Maker form on the market and side, and
// never send anything themselves. While the read-only market feeds are off the tab says how to turn News-to-Trade
// on; with it but with the webhook off it says where to turn the webhook on and how a sender signs.

import { useState } from "react";
import { cx, fmtTime, symbolOf } from "../format";
import { EXAMPLE_BODY, HEADLINE_MAX, NEWS_OFF_TEXT, WEBHOOK_OFF_TEXT, ageText, headlineProblem, matchedText, newsMode, signingLines, targetOf } from "../news";
import { openMaker, post, useStore } from "../store";
import { toast, toastError } from "../toast";
import type { NewsItem, NewsView } from "../types";
import { ActionButton, EmptyState, ErrorLine } from "./ui";

function Signing(props: { path: string }) {
  return (
    <div className="space-y-1 border-b border-line bg-ink-900 px-3 py-2 text-read leading-snug text-fg-dim" data-news-signing>
      <div className="label">How a sender signs a headline</div>
      {signingLines(props.path).map((line) => (
        <div key={line} className="break-words">
          {line}
        </div>
      ))}
      <div className="num break-all text-fg-faint" title="an example body">
        {EXAMPLE_BODY}
      </div>
    </div>
  );
}

function TestHeadline() {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const problem = headlineProblem(text);
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-1.5" data-news-test>
      <span className="label">Test headline</span>
      <input
        className="field min-w-[220px] flex-1 text-read"
        value={text}
        maxLength={HEADLINE_MAX + 40}
        placeholder="Spot Bitcoin ETF sees record inflow"
        aria-label="A headline to put in as a test"
        spellCheck={false}
        title="Every rule that listens for a word of it hears it, whichever market the rule is on. Only this page can put in a test headline."
        onChange={(event) => {
          setText(event.target.value);
          setError("");
        }}
        onKeyDown={(event) => event.key === "Enter" && !problem && void document.querySelector<HTMLButtonElement>("[data-news-send]")?.click()}
      />
      <ActionButton
        className="btn-strong px-2 text-read"
        blocked={problem}
        onError={setError}
        onClick={async () => {
          await post("/api/news/test", { headline: text.trim() });
          setText("");
          toast("Test headline put in", "ok");
        }}
        title="Put this headline in as a test. It shows in the tape and fires any rule that listens for it."
      >
        <span data-news-send>Send test</span>
      </ActionButton>
      {error && (
        <div className="basis-full">
          <ErrorLine message={error} />
        </div>
      )}
    </div>
  );
}

function ItemRow(props: { item: NewsItem; now: number; selected: string }) {
  const { item } = props;
  const markets = useStore((s) => s.marketByCoin);
  const target = targetOf(item, props.selected);
  const name = (coin: string) => markets.get(coin)?.name || symbolOf(coin);
  const side = (isBuy: boolean) => (
    <button
      type="button"
      disabled={!target}
      className={cx("btn btn-sm px-1.5 text-read", isBuy ? "btn-bid" : "btn-ask")}
      data-news-side={isBuy ? "buy" : "sell"}
      title={target ? `${isBuy ? "Buy" : "Sell"} ${name(target.coin)}: opens the Smart Maker form on ${name(target.coin)} (${target.why}). Nothing is sent until you start it there.` : "This headline names no market and none is selected."}
      onClick={() => target && openMaker(target.coin, isBuy, "maker")}
    >
      {isBuy ? "Buy" : "Sell"}
    </button>
  );
  return (
    <tr data-news-item={item.id} className="hover:bg-ink-800/60">
      <td className="td text-fg-faint" title={fmtTime(item.t_ms)}>
        {ageText(item.t_ms, props.now)}
      </td>
      <td className="td max-w-[110px] truncate text-fg-dim" title={item.source}>
        {item.source}
      </td>
      <td className="td max-w-[420px] truncate font-sans text-fg-strong" title={item.headline}>
        {item.url ? <span title={item.url}>{item.headline}</span> : item.headline}
      </td>
      <td className="td">
        <span className="flex flex-wrap gap-1">
          {item.coins.length === 0 && <span className="text-fg-faint">-</span>}
          {item.coins.map((coin) => (
            <button key={coin} type="button" className="chip chip-act border-ink-600 font-medium normal-case tracking-normal text-fg hover:border-fg-faint" data-news-coin={coin} title={`Select ${name(coin)}`} onClick={() => post("/api/select", { coin }).catch((error) => toastError(`${name(coin)} not selected`, error))}>
              {name(coin)}
            </button>
          ))}
        </span>
      </td>
      <td className="td" title={matchedText(item)}>
        <span className="flex flex-wrap gap-1">
          {item.matched.length === 0 && <span className="text-fg-faint">-</span>}
          {item.matched.map((match) => (
            <span key={match.rule_id} className="chip border-bid/50 bg-bid/10 font-medium normal-case tracking-normal text-bid" data-news-matched={match.rule_id}>
              {match.name}
            </span>
          ))}
        </span>
      </td>
      <td className="td text-right">
        <span className="inline-flex gap-1">
          {side(true)}
          {side(false)}
        </span>
      </td>
    </tr>
  );
}

export function NewsTab() {
  const view: NewsView | undefined = useStore((s) => s.state?.news);
  const now = useStore((s) => s.state?.now ?? 0);
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  const mode = newsMode(view);
  if (mode === "unknown") return <EmptyState name="news" title="News is not available" hint="This desk is older than the News tab." />;
  if (!view || mode === "off") {
    return (
      <div className="h-full" data-news-tab data-news-mode="off">
        <EmptyState name="news" title="News is off" hint={NEWS_OFF_TEXT} />
      </div>
    );
  }
  return (
    <div className="flex min-h-full flex-col" data-news-tab data-news-mode={mode}>
      {mode === "no-webhook" && (
        <div className="shrink-0 border-b border-line px-3 py-2 text-read" data-news-webhook-off>
          <span className="font-semibold text-amber">Webhook off. </span>
          <span className="text-fg-dim">{WEBHOOK_OFF_TEXT}</span>
        </div>
      )}
      {/* the test field first: the signing lines are reading, and with them above it the field sat under the fold of a standard panel */}
      <TestHeadline />
      {mode === "no-webhook" && <Signing path={view.webhook.path} />}
      {view.items.length === 0 ? (
        <div className="min-h-0 flex-1" data-news-empty>
          <EmptyState title="No headline yet" hint={mode === "on" ? `Senders post to ${view.webhook.path}.` : "Put in a test headline above."} />
        </div>
      ) : (
        <table className="w-full" data-news-tape>
          <thead>
            <tr>
              {["Time", "Source", "Headline", "Markets", "Rules matched", ""].map((head, i) => (
                <th key={i} className="th">
                  {head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {view.items.map((item) => (
              <ItemRow key={item.id} item={item} now={now} selected={selected} />
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
