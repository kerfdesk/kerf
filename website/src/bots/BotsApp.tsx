// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// /bots: the page for people who write bots. It is drawn the way the desk's Bots mode (F8) is drawn: a list with a sign and a word for
// each status, a chip for each world, the checklist with its marks. Nothing here is an account: the rows are what the statuses look like.
import { useState } from "react";
import { Header } from "../components/Header";
import { Footer } from "../components/QuickStart";
import { CodeBlock, Ext, cx } from "../components/ui";
import { DEMO_PATH, repoFile } from "../config";
import { HOME_SHOTS } from "../pages";

const SHOT = HOME_SHOTS.bots;
/** the headline, as its lines stand on a wide screen */
const TITLE = ["Your bot keeps", "its code and", "changes its", "address"];

type World = "paper" | "replay" | "live";
const CHIP: Record<World, string> = { paper: "border-line bg-ink-700 text-fg", replay: "border-lime bg-lime text-lime-text", live: "border-ink-600 text-fg" };
const Chip = (props: { world: World; tape?: string }) => (
  <span className={cx("num inline-flex rounded-ctl border px-1.5 py-0.5 text-[12px] font-semibold capitalize", CHIP[props.world])}>
    {props.world}
    {props.tape ? ` ${props.tape}` : ""}
  </span>
);

/** what each status looks like in the list: the sign, the word, its colour (bots.md, "What the desk shows of its bots"). The same five bots, in the same
 *  order and state, as in the picture at the top of the page (HOME_SHOTS.bots; ui/src/demo/botsDesk.ts). */
const ROWS: Array<{ bot: string; world: World; tape?: string; sign: string; status: string; tone: string; checklist: string; next: string }> = [
  { bot: "ema-cross", world: "live", sign: "■", status: "Stopped · day loss", tone: "text-fg font-semibold", checklist: "6/6", next: "a person resumes it" },
  { bot: "grid-eth", world: "paper", sign: "▲", status: "Silent 46 s · cancel in 14 s", tone: "text-fg font-semibold", checklist: "3/6 · ✕2 ✕3", next: "its orders are canceled at 60 s" },
  { bot: "arb-btc", world: "paper", sign: "◇", status: "Moved · waiting", tone: "text-fg-dim", checklist: "5/6", next: "Move to Live" },
  { bot: "mm-sol", world: "replay", tape: "SOL", sign: "●", status: "On line", tone: "text-fg", checklist: "3/6 · ✕4", next: "fix item 4, then Start over" },
  { bot: "bot-5", world: "paper", sign: "○", status: "Waiting · no request yet", tone: "text-fg-dim", checklist: "1/6", next: "start the bot with its new address" },
];

const WORLDS: Array<{ world: World; title: string; body: string }> = [
  { world: "paper", title: "The live market, simulated fills", body: "Real books and prints. Fills come by the queue, in parts, with the delay a request to the exchange has (laptop 380 ms, server 75 ms). No key anywhere." },
  { world: "replay", title: "A recorded hour of one market", body: "Record the market (Review -> Replay) or with kerf record, and play it back at the pace it was recorded. The same tape and the same bot give the same fills. A tape starts within five minutes, and the bot's card counts down to it." },
  { world: "live", title: "Hyperliquid, signed by the desk", body: "The desk's agent key signs. The bot never holds a key. For its first 20 fills in Live, each order is at most $50." },
];

const SNIPPETS: Array<{ name: string; lang: string; text: string; file: string; note: string }> = [
  {
    name: "Freqtrade",
    lang: "shell",
    text: "freqtrade trade -c config.json -c kerf.json",
    file: "examples/bots/freqtrade/kerf.json",
    note: "kerf.json holds KERF's address, a slower pace of requests, perps only, and REST (plain requests) instead of the socket: the settings with which Freqtrade 2026.11 meets Chaos.",
  },
  {
    name: "CCXT",
    lang: "python",
    text: 'x = ccxt.hyperliquid({"walletAddress": "0x" + "0" * 39 + "1",\n                      "privateKey": "0x" + "0" * 63 + "1",\n                      "options": {"fetchMarkets": {"types": ["swap"]}}})\nx.urls["api"] = {"public": URL, "private": URL}',
    file: "examples/bots/py/ccxt_quoter.py",
    note: "CCXT asks for an address and a key: this made-up pair will do, because KERF signs with its own. Leave CCXT's rateLimit at its default: it is multiplied by the weight of a request, so a large one makes the first answer very slow.",
  },
  {
    name: "Python SDK",
    lang: "python",
    text: "info = Info(URL, skip_ws=True)\nexchange = Exchange(any_wallet, URL)",
    file: "examples/bots/py/sdk_quoter.py",
    note: "The official hyperliquid-python-sdk, as it is.",
  },
  {
    name: "TypeScript",
    lang: "ts",
    text: "const http = new HttpTransport({ apiUrl: URL });\nconst live = new WebSocketTransport({ url: `ws${URL.slice(4)}/ws` });",
    file: "examples/bots/ts/sdk_quoter.mjs",
    note: "@nktkas/hyperliquid. Its socket opens again by itself when it drops.",
  },
];

const CHECKLIST: Array<{ mark: "✓" | "✕" | "○"; what: string }> = [
  { mark: "✓", what: "Worked with Chaos on: 60 minutes in Paper and 60 in Replay, and met each situation." },
  { mark: "✕", what: "After each 429 waited at least 1 s and sent no more than before it; after a dropped socket subscribed again within 30 s." },
  { mark: "✓", what: "Sent no order twice after a lost or late answer: asked its status by cloid (its own order ID) first." },
  { mark: "✓", what: "Was refused nothing by its size, position, loss or hours limits while Chaos was on." },
  { mark: "✓", what: "Its limits are set or No limits is chosen, and a person has read that a position without an exchange stop is not protected when this machine stops." },
  { mark: "○", what: "Live run-in: its first 20 fills with orders of at most $50." },
];

function Snippets() {
  const [shown, setShown] = useState(0);
  return (
    <div className="min-w-0" data-bots-snippets>
      <div role="tablist" aria-label="Clients" className="mb-3 flex flex-wrap gap-1">
        {SNIPPETS.map((x, i) => (
          <button key={x.name} type="button" role="tab" aria-selected={i === shown} className={cx("btn", i === shown && "btn-on")} onClick={() => setShown(i)}>
            {x.name}
          </button>
        ))}
      </div>
      {/* all four are in the page, three of them hidden: the built HTML holds the whole text */}
      {SNIPPETS.map((s, i) => (
        <div key={s.name} role="tabpanel" aria-label={s.name} hidden={i !== shown}>
          <div className="on-ink">
            <CodeBlock text={s.text} lang={s.lang} label={`${s.name}: KERF's address`} />
          </div>
          <p className="mt-3 text-sm text-fg-dim">
            {s.note}{" "}
            <Ext href={repoFile(s.file)} className="link">
              {s.file.split("/").pop()}
            </Ext>
          </p>
        </div>
      ))}
    </div>
  );
}

export function BotsApp() {
  return (
    <>
      <Header page="bots" />
      <main id="top" className="plain">
        <section className="hero" aria-labelledby="bots-title">
          <div className="page hero-words relative z-10 pt-[104px] lg:w-full lg:pt-[150px]">
            <h1 id="bots-title" className="h1 max-lg:max-w-[11.5em]">
              {TITLE.map((words, i) => (
                <span key={words} className="lg:block">
                  {i > 0 && " "}
                  {words}
                </span>
              ))}
            </h1>
            <div className="mt-6 max-w-[500px] lg:max-w-[min(500px,calc(50vw-140px))]">
              <p className="text-pretty text-[18px] leading-[1.5] text-fg-dim">
                Freqtrade, CCXT, the Python SDK or your own client sends to the desk. The desk signs with its agent key, holds the bot to its limits and shows every bot on one screen. The bot never holds a key.
              </p>
              <div className="mt-7 flex flex-wrap gap-2.5">
                <a href="/docs#connect-a-bot" className="btn btn-main">
                  Connect a bot: the quick start
                </a>
                <a href={DEMO_PATH} className="btn">
                  Try the demo
                </a>
              </div>
              <p className="note mt-5 lg:max-w-[440px]">{SHOT.note}</p>
            </div>
          </div>
          <div className="hero-stage">
            <div className="hero-plane" aria-hidden="true" />
            <div className="hero-cut max-lg:page">
              {/* wider than a phone on a phone: it goes over the edge there too, so its words can be read */}
              <div className="hero-desk max-sm:w-[760px]">
                <img src={SHOT.src} width={SHOT.width} height={SHOT.height} decoding="async" fetchPriority="high" alt={SHOT.alt} className="block h-auto w-full" />
              </div>
            </div>
          </div>
        </section>

        <section className="page pair pb-20 pt-20 lg:pb-[100px]" aria-labelledby="bots-line">
          <div>
          <h2 id="bots-line" className="h3">
            The one line
          </h2>
          <p className="mt-3 text-fg-dim">
            <span className="code-soft">URL</span> is the address that Connect a bot shows once: <span className="code-soft">http://127.0.0.1:8787/hl/&lt;token&gt;</span>.
          </p>
          <p className="mt-3 text-fg-dim">
            Many bots, one address: the desk answers their reads of the book, the mids and recent candles from one shared socket, and a read endpoint of your own can take the rest.
          </p>
          <p className="mt-3 text-fg-dim">
            <a href="/check" className="link" data-bots-check>
              Check your bot&apos;s address
            </a>
            : what it paid in fees over 30 days and how much of it took liquidity, from Hyperliquid&apos;s public data, in your browser.
          </p>
          </div>
          <Snippets />
        </section>

        <section className="page pb-20" aria-labelledby="bots-worlds">
          <h2 id="bots-worlds" className="h3">
            Three worlds, one address
          </h2>
          <p className="mt-2 max-w-2xl text-fg-dim">A person moves a bot from one world to the next; the bot never moves itself. It leaves a world with nothing behind it there: no order, no position.</p>
          <div className="mt-5 grid gap-3 md:grid-cols-3">
            {WORLDS.map((w) => (
              <div key={w.world} className="panel p-4">
                <Chip world={w.world} />
                <h3 className="mt-3 font-semibold text-fg-strong">{w.title}</h3>
                <p className="mt-2 text-sm text-fg-dim">{w.body}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="page pb-20" aria-labelledby="bots-stop">
          <h2 id="bots-stop" className="h3">
            A person stops it
          </h2>
          <ul className="mt-4 grid gap-3 text-sm text-fg-dim md:grid-cols-3">
            <li className="panel p-4">
              <span className="font-semibold text-fg-strong">Stop</span> cancels its orders and keeps its stops, cancels every order, or cancels every order and closes its position. It says Stopped once the exchange has confirmed it, and the bot waits until a person resumes it.
            </li>
            <li className="panel p-4">
              <span className="font-semibold text-fg-strong">Limits</span> of each token: the most one order may be worth, the largest position, the daily loss, its hours, and what happens when it goes silent. Each is optional; the checklist wants one of them set, or No limits chosen, before Live, and they are changed on the bot's card. A bot is refused on a market where the account holds a position that is not the bot's.
            </li>
            <li className="panel p-4">
              <span className="font-semibold text-fg-strong">Journal</span>: the latest refusals in the desk's words and every move of the bot, next to its costs in bps.
            </li>
          </ul>
        </section>
        <section className="page pb-20" aria-labelledby="bots-checklist">
          <h2 id="bots-checklist" className="h3">
            Chaos before Live
          </h2>
          <p className="mt-2 max-w-2xl text-fg-dim">
            With Chaos on, the sandbox brings in one situation every two minutes: a 429 (too many requests), a lost answer, an answer 3 s late, a dropped socket. The checklist counts how the bot met them. It is advice: you move the bot to Live, and a move with the checklist still open is written in the bot's journal.
          </p>
          <ol className="panel mt-5 flex flex-col gap-2 p-4" data-bots-checklist>
            {CHECKLIST.map((c, i) => (
              <li key={i} className={cx("flex gap-2 text-sm", c.mark === "✓" || c.mark === "✕" ? "text-fg" : "text-fg-dim")}>
                <span aria-hidden="true" className="num">
                  {c.mark}
                </span>
                <span className="text-fg">
                  {i + 1}. {c.what}
                </span>
              </li>
            ))}
          </ol>
          <p className="mt-3 text-sm text-fg-dim">A line with ✕ says what the bot did and when. Fix the bot, press Start over, and run it again.</p>
        </section>

        <section className="page pb-20" aria-labelledby="bots-list">
          <h2 id="bots-list" className="h3 mb-5">
            What each status looks like
          </h2>
          <div className="panel overflow-x-auto" data-bots-list tabIndex={0} role="region" aria-labelledby="bots-list">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead className="text-sm text-fg-dim">
                <tr className="border-b border-line">
                  {["Bot", "World", "Status", "Checklist", "Next step"].map((h) => (
                    <th key={h} className="px-3 py-2 font-semibold">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ROWS.map((r) => (
                  <tr key={r.bot} className="border-b border-line last:border-0">
                    <td className="px-3 py-2 font-semibold text-fg-strong">{r.bot}</td>
                    <td className="px-3 py-2">
                      <Chip world={r.world} tape={r.tape} />
                    </td>
                    <td className={cx("num px-3 py-2", r.tone)}>
                      <span aria-hidden="true">{r.sign} </span>
                      {r.status}
                    </td>
                    <td className="num px-3 py-2 text-fg">{r.checklist}</td>
                    <td className="px-3 py-2 text-fg-dim">{r.next}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

      </main>
      <Footer />
    </>
  );
}
