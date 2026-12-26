// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { FAQ } from "../faq";
import { SectionHead } from "./ui";

/** The facts of src/faq.ts as questions and answers, all open: nothing to press. */
export function InShort() {
  return (
    <section id="in-short" className="screen" aria-labelledby="in-short-title">
      <div className="page">
        <SectionHead id="in-short-title" title="KERF for Hyperliquid in short" />
        <dl className="mt-8 grid gap-3 md:grid-cols-2">
          {FAQ.map(({ q, a }) => (
            <div key={q} className="panel p-4">
              <dt className="text-[15px] font-semibold text-fg-strong">{q}</dt>
              <dd className="mt-1.5 text-[15px] leading-6 text-fg-dim">{a}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
