import { DEMO_PATH, GITHUB_REPO_URL, RELEASES_URL } from "../config";
import { Ext } from "./ui";

// The first screen: what KERF is, what a trader gets from it, and the two ways in (the download and the demo). The six main functions start
// right under it (Features.tsx). No benchmark and no count of tests here: the page states only what the code of the release can show.

export function Hero() {
  return (
    <section id="top" aria-labelledby="hero-title" className="pb-6 pt-6 sm:pb-10 sm:pt-12">
      <div className="page">
        <p className="eyebrow">
          Local &middot; non-custodial &middot; source-available<span className="hidden sm:inline"> (BSL 1.1)</span>
        </p>
        <h1 id="hero-title" className="mt-2 text-[32px] font-semibold leading-[1.1] tracking-[-0.02em] text-fg-strong sm:text-[44px] lg:text-[52px]">
          A local execution desk for Hyperliquid
        </h1>
        <p className="mt-3 max-w-[780px] text-[15px] leading-[26px] text-fg-dim sm:mt-4 sm:text-[17px] sm:leading-7">
          The engine is native Rust and runs on your machine or your own server. It fills as a maker instead of paying the taker fee, steps its quotes back from toxic flow, and shows what each trade really cost.
        </p>

        <div className="mt-5 flex flex-col gap-2 sm:mt-6 sm:flex-row sm:flex-wrap sm:items-center">
          <Ext href={RELEASES_URL} className="btn btn-lg btn-lime">
            Download Latest Release
          </Ext>
          <a href={DEMO_PATH} className="btn btn-lg btn-strong">
            Try Interactive Demo
            <span aria-hidden="true" className="ml-2">
              &rarr;
            </span>
          </a>
          <Ext href={GITHUB_REPO_URL} className="btn btn-lg">
            Read the source (BSL 1.1)
          </Ext>
        </div>
        <p className="mt-3 max-w-[780px] text-[14px] leading-[22px] text-fg-faint sm:text-[13px] sm:leading-5">
          Windows, macOS and Linux. It starts in Paper mode on live market data: no wallet, nothing is sent to the exchange. The demo runs the real interface in this browser on a simulated market.
        </p>
      </div>
    </section>
  );
}
