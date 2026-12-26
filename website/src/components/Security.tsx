// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import type { ReactNode } from "react";
import { METRICS } from "../config";
import { SectionHead, SrcLink } from "./ui";

interface Guarantee {
  title: string;
  body: ReactNode;
  paths: string[];
}

const C = (props: { children: ReactNode }) => <span className="whitespace-nowrap font-mono text-[14px] text-fg">{props.children}</span>;

const GUARANTEES: Guarantee[] = [
  {
    title: "Trade-only agent key",
    body: (
      <>
        Orders are signed by an agent (API) wallet generated on your machine. A trade-only agent is a second key that can place and cancel orders and cannot withdraw: Hyperliquid enforces that limit, not KERF. Your main key stays in your wallet. A leaked agent key can
        still lose funds through trades on illiquid markets, so keep it in the OS keystore or on an isolated VPS (<C>--headless</C>).
      </>
    ),
    paths: ["crates/hl-core/src/signing.rs", "crates/kerf/src/keystore.rs"],
  },
  {
    title: "Network: Hyperliquid, and nothing else unless you allow it",
    body: (
      <>
        <span className="block">
          The engine checks every outgoing address against an allowlist before it is opened. By default the list is two hosts: <C>api.hyperliquid.xyz</C> and <C>api.hyperliquid-testnet.xyz</C>. HTTP redirects are disabled, so an answer cannot send it elsewhere. No telemetry, no update check. Three things can add to it, and each is off until you ask for it. Reference prices (<C>--allow-reference-feeds</C>, or the switch in Setup, which lists the hosts and asks first): only then are the market-data hosts of Binance, Bybit, OKX and Coinbase allowed: read-only public quotes, with no key. News-to-Trade adds no host: your
          own program posts its headlines to the desk (the desk fetches no news itself), and the desk takes them only while the same switch is on. The top bar says <C>Ref prices on</C> while it runs. Top traders (<C>--allow-top-traders</C>, or its switch, which asks first) reads one public file of Hyperliquid&rsquo;s from <C>stats-data.hyperliquid.xyz</C>. And read endpoints are addresses you type in yourself, for market reads of your bots: never your orders. Any other address is refused before it is opened.
        </span>
        <span className="mt-2 block">
          The hosts reference prices may open: <C>stream.binance.com</C>, <C>data-stream.binance.vision</C>, <C>fstream.binance.com</C>, <C>ws-feed.exchange.coinbase.com</C>, <C>stream.bybit.com</C> and <C>ws.okx.com</C>. Setup, Feeds &amp; MCP, <C>Connections</C> lists the
          hosts the process has contacted so far. That is the desk&rsquo;s own check, not an independent proof: compare it with your own network log.
        </span>
        <span className="mt-2 block" data-site-analytics>
          All of this is about the application. This website is a separate thing: it measures page views and load times with Cloudflare Web Analytics, which sets no cookies. The application takes no part in that: it has no telemetry of its own and loads nothing from this website.
        </span>
      </>
    ),
    paths: ["crates/hl-core/src/endpoints.rs", "crates/hl-core/src/client.rs"],
  },
  {
    title: "Builds you can check",
    body: (
      <>
        Windows (<C>x86_64-pc-windows-msvc</C>), Linux (<C>x86_64-unknown-linux-gnu</C>) and macOS (<C>aarch64-apple-darwin</C>) are built in public GitHub Actions. The workflow runs the whole test suite in release, then publishes <C>SHA256SUMS.txt</C> and a signed build
        provenance attestation. The Linux binary also builds in a pinned container (<span className="font-mono text-[14px] text-fg">docker build -f Dockerfile.headless -o out .</span>) that is set up to give the same bytes every time: you confirm that by building twice. Or build it yourself with one command.
      </>
    ),
    paths: [".github/workflows/release.yml", "Dockerfile.headless", "docs/reproducible-build.md"],
  },
  {
    title: "Source-available under BSL 1.1",
    body: (
      <>
        KERF is source-available under the Business Source License 1.1. The signing code, the fee path and the engines are in the repository: read them before you trust a claim on this page. A core test queues{" "}
        <C>{METRICS.crashFloodUpdates.toLocaleString("en-US")}</C> book updates, sends Cancel all behind them and requires the answer in under <C>{METRICS.crashCancelAllMs} ms</C>.
      </>
    ),
    paths: ["LICENSE", "crates/hl-core/src/builder.rs"],
  },
];

export function Security() {
  return (
    <section id="security" aria-labelledby="security-title" className="screen">
      <div className="page">
        <SectionHead id="security-title" title="Security model">
          Four statements, and for each one the file that makes it true. Read the code before you trust the claim.
        </SectionHead>

        <div className="mt-8 grid gap-3 md:grid-cols-2">
          {GUARANTEES.map((g, i) => (
            <article key={g.title} className="panel flex flex-col">
              <header className="panel-hd py-2">
                <h3 className="flex min-w-0 items-baseline gap-2 text-[15px] font-semibold leading-5 text-fg-strong">
                  <span className="num shrink-0 text-[14px] font-normal text-fg-faint">{i + 1}</span>
                  <span className="min-w-0">{g.title}</span>
                </h3>
              </header>
              <div className="flex flex-1 flex-col px-4 py-4">
                <div className="text-[15px] leading-6 text-fg-dim">{g.body}</div>
                <div className="mt-auto flex flex-wrap gap-2 pt-4">
                  {g.paths.map((p) => (
                    <SrcLink key={p} path={p} />
                  ))}
                </div>
              </div>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
