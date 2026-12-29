// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { ASSETS } from "../config";
import { VIRUSTOTAL_URL } from "../virustotal";
import { KerfMark } from "../components/KerfLogo";
import { Ext } from "../components/ui";

const FACTS = [
  { what: "Your key stays with you", why: "KERF makes it on your computer. Someone who steals it could trade, but not withdraw." },
  { what: "It talks to Hyperliquid and nobody else", why: "No telemetry. Other data sources stay off until you turn them on." },
  { what: "You can check what you run", why: "The code is public, and GitHub signs where each build came from." },
] as const;

/** Three facts about what the program is, then its files, one press each, on the ink of the last screen. */
export function Get() {
  return (
    <section id="get" aria-labelledby="get-title">
      <div className="page pb-16 lg:pb-[88px]">
        <dl className="grid gap-x-12 border-t border-line pt-8 md:grid-cols-3">
          {FACTS.map((fact) => (
            <div key={fact.what} className="max-md:py-4 max-md:first:pt-0">
              <dt className="text-[18px] font-semibold leading-6 text-fg">{fact.what}</dt>
              <dd className="mt-1.5 text-[16px] leading-6 text-fg-dim">{fact.why}</dd>
            </div>
          ))}
        </dl>
      </div>
      <div className="on-ink relative overflow-hidden lg:min-h-[430px]">
        <div className="end-plane" aria-hidden="true" />
        <div className="page relative py-16 lg:pb-20 lg:pt-[84px]">
          <h2 id="get-title" className="h2 lg:!text-[clamp(48px,4.17vw,60px)]">
            <span className="lg:block">On your computer,</span> <span className="lg:block">with a key that can&rsquo;t withdraw</span>
          </h2>
          <p className="mt-5 max-w-[620px] text-[18px] leading-[1.5] text-fg sm:text-[19px]">Free for trading your own accounts. No sign-up.</p>
          <div className="mt-7 flex flex-wrap gap-2.5">
            <Ext href={ASSETS.windows} className="btn btn-main max-sm:flex-1" label="Download for Windows">
              Windows
            </Ext>
            <Ext href={ASSETS.macos} className="btn btn-main max-sm:flex-1" label="Download for macOS, Apple silicon">
              macOS (Apple silicon)
            </Ext>
            <Ext href={ASSETS.linux} className="btn btn-main max-sm:flex-1" label="Download for Linux, x86-64">
              Linux
            </Ext>
          </div>
          {VIRUSTOTAL_URL && (
            <p className="note mt-4">
              Scanned by VirusTotal:{" "}
              <Ext href={VIRUSTOTAL_URL} className="link">
                report
              </Ext>
            </p>
          )}
          <KerfMark size={230} className="absolute right-[52px] top-24 hidden min-[1200px]:block" />
        </div>
      </div>
    </section>
  );
}
