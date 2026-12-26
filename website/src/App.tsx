// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { Header } from "./components/Header";
import { Hero } from "./components/Hero";
import { Footer } from "./components/QuickStart";
import { BotLine } from "./home/BotLine";
import { FeeBand, FeeTables } from "./home/FeeTables";
import { Get } from "./home/Get";
import { Minute } from "./home/Minute";

// The first page: the desk, one order two ways, what it costs, the line a bot changes, the files. Everything else KERF does is on /features.
export function App() {
  return (
    <>
      <a href="#smart-maker" className="btn btn-main sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50">
        Skip to content
      </a>
      <Header />
      <main>
        <Hero />
        <Minute />
        <FeeBand />
        <FeeTables />
        <BotLine />
        <Get />
      </main>
      <Footer />
    </>
  );
}
