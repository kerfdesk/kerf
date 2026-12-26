// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { Calculator } from "../components/Calculator";
import { Capabilities } from "../components/Capabilities";
import { Costs } from "../components/Costs";
import { Economics } from "../components/Economics";
import { Features } from "../components/Features";
import { Header } from "../components/Header";
import { InShort } from "../components/InShort";
import { Footer, QuickStart } from "../components/QuickStart";
import { Security } from "../components/Security";
import { Screens } from "../components/Showcase";
import { IsNot, WhoFor } from "../components/WhoFor";
import { ONE_LINE } from "../words";

const PARTS = [
  ["costs", "Price"],
  ["who-for", "Who it is for"],
  ["features", "Main functions"],
  ["screens", "Screens"],
  ["capabilities", "The whole list"],
  ["calculator", "Calculator"],
  ["security", "Security"],
  ["fees", "Fees and the API"],
  ["is-not", "What it is not"],
  ["in-short", "Questions"],
  ["quick-start", "Quick start"],
] as const;

// Everything KERF does, on a page of its own, so that the first page can be short. The first page had these anchors before 1.3.0 and sends them here (src/main.tsx).
export function FeaturesApp() {
  return (
    <>
      <a href="#features" className="btn sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50">
        Skip to content
      </a>
      <Header page="features" />
      <main className="plain">
        <section id="top" className="page pb-12 pt-12 sm:pb-16 sm:pt-16">
          <h1 className="h1">All features</h1>
          <p className="lede">{ONE_LINE}</p>
          <nav aria-label="On this page" className="mt-6 flex flex-wrap gap-2">
            {PARTS.map(([id, name]) => (
              <a key={id} href={`#${id}`} className="btn btn-sm">
                {name}
              </a>
            ))}
          </nav>
        </section>
        <Costs />
        <WhoFor />
        <Features />
        <Screens />
        <Capabilities />
        <Calculator />
        <Security />
        <Economics />
        <IsNot />
        <InShort />
        <QuickStart />
      </main>
      <Footer />
    </>
  );
}
