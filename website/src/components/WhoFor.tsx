// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { AUDIENCE, IS_NOT, KEYS, NOT_FOR } from "../words";
import { SectionHead } from "./ui";

/** Who KERF is for, in the order that matters, each with what it does for them; and who it is not for. */
export function WhoFor() {
  return (
    <section id="who-for" aria-labelledby="who-for-title" className="border-t border-line pb-12 pt-6 sm:pb-16 sm:pt-12">
      <div className="page">
        <SectionHead id="who-for-title" title="Who it is for" />
        <ol className="mt-6 grid gap-3 lg:grid-cols-3">
          {AUDIENCE.map((a) => (
            <li key={a.name} className="panel flex flex-col p-4" data-who-for>
              <p className="label">{a.name}</p>
              <h3 className="mt-2 text-[17px] font-semibold leading-6 text-fg-strong">{a.who}</h3>
              <p className="mt-2 text-[15px] leading-6 text-fg-dim">{a.body}</p>
              <p className="mt-auto pt-3 text-[14px]">
                <a href={a.link.href} className="link">
                  {a.link.label}
                </a>
              </p>
            </li>
          ))}
        </ol>
        <p className="mt-4 text-[15px] leading-6 text-fg-dim">{KEYS}</p>
        <p className="mt-1 text-[15px] leading-6 text-fg-dim" data-not-for>
          {NOT_FOR}
        </p>
      </div>
    </section>
  );
}

/** What KERF is taken for and is not. */
export function IsNot() {
  return (
    <section id="is-not" aria-labelledby="is-not-title" className="screen">
      <div className="page">
        <SectionHead id="is-not-title" title="What KERF is not" />
        <ul className="mt-8 grid gap-3 md:grid-cols-2" data-is-not>
          {IS_NOT.map((line) => (
            <li key={line} className="panel p-4 text-[15px] leading-6 text-fg">
              {line}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
