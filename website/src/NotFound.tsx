// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { Header } from "./components/Header";
import { Footer } from "./components/QuickStart";
import { ONE_LINE } from "./words";

/** 404.html: what the host answers, with status 404, for an address that is no page. Text and links only: the page runs no script. */
export function NotFound() {
  return (
    <>
      <Header page="lost" />
      <main className="page py-16 sm:py-24">
        <p className="eyebrow">404</p>
        <h1 className="h2">There is no page at this address</h1>
        <p className="lede">{ONE_LINE}</p>
        <p className="mt-6 flex flex-wrap gap-2">
          <a href="/" className="btn">
            Home page
          </a>
          <a href="/docs" className="btn">
            Docs
          </a>
          <a href="/bots" className="btn">
            Connect a bot
          </a>
        </p>
      </main>
      <Footer />
    </>
  );
}
