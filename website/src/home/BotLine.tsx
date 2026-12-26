// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { BOTS_PATH } from "../components/Header";

/** The one line a bot changes. What its screen then shows is on /bots. */
export function BotLine() {
  return (
    <section id="bots" aria-labelledby="bots-title" className="py-20 lg:py-[110px]">
      <div className="page">
        <div className="pair lg:items-center">
          <div>
            <h2 id="bots-title" className="h2">
              Your bot <br className="max-lg:hidden" />
              changes one line
            </h2>
            <p className="lead mt-[22px]">KERF signs its orders, holds it to the limits you set and shows every one. CCXT and the Python and TypeScript SDKs take one address, Freqtrade takes one file, and an AI can do either for you.</p>
            <div className="mt-7 flex gap-2.5">
              <a href={BOTS_PATH} className="btn btn-main max-sm:flex-1">
                Connect a bot
              </a>
            </div>
          </div>
          <figure className="diff on-ink" aria-label="The change in the bot's code: the address in the line that makes the exchange">
            <pre tabIndex={0} aria-label="bot.py, before and after">
              <code>
                {/* a phone shows about 38 letters: the two lines that differ break before the address, and the address stays whole */}
                <span className="text-fg-faint">{"  # any key will do:\n"}</span>
                <span className="text-fg-faint">{"  # KERF signs with its own\n"}</span>
                <span>{"  wallet = Account.from_key(key)\n"}</span>
                <del>
                  {"- exchange = Exchange(wallet, "}
                  <span className="diff-whole">MAINNET_API_URL)</span>
                  {"\n"}
                </del>
                <ins>
                  {"+ exchange = Exchange(wallet, "}
                  <span className="diff-whole">{'"http://127.0.0.1:8787/hl/<token>")'}</span>
                  {"\n"}
                </ins>
                <span>{'  exchange.order("ETH", True, 0.5, 1700, limit)\n'}</span>
              </code>
            </pre>
          </figure>
        </div>
      </div>
    </section>
  );
}
