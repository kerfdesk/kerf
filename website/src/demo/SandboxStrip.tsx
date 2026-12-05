import { useState } from "react";
import { sandbox } from "../../../ui/src/demo/mount";
import { RELEASES_URL, VERSION } from "../config";

const FACTS = ["Interactive sandbox", "Simulated market data", "No wallet", "Zero external requests"];

/**
 * The line above the desk: what this page is, the way back and the real thing. On a narrow screen
 * the two links keep the first row and the facts take the next one. One control is the sandbox's own
 * and is nowhere in the desk: "Simulate a losing trade" books a round trip that loses a few dollars
 * on the simulated paper account, so the Tilt Guard (Setup, Risk & Execution) has something to count.
 * The chart opens in the "wow" start (ui/src/demo/wow.ts): the simulated Binance and Coinbase quotes for the Ghost line, Walls,
 * Whale bubbles and a Live R:R box. It is this page's default only; `?wow=0` in the address refuses it.
 */
export function SandboxStrip() {
  const [note, setNote] = useState("");
  const simulate = () => {
    try {
      const done = sandbox.desk()?.simulateLosingTrade();
      setNote(done ? `simulated: ${done.name} round trip, -$${done.lossUsd.toFixed(2)}` : "the simulated core is starting");
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-ink-900 px-3 py-1.5" role="note" aria-label="About this page">
      <a href="/" className="btn btn-ghost shrink-0 px-2 py-0.5 text-2xs" title="Back to the KERF home page">
        &larr; kerfdesk.app
      </a>
      <p
        className="order-last min-w-0 basis-full text-2xs font-semibold uppercase tracking-[0.16em] text-fg md:order-none md:flex-1 md:basis-0"
        title="The chart opens in a wow start: simulated Binance and Coinbase quotes for the Ghost line, Walls, Whale bubbles and a Live R:R box, all made up in this page. Add ?wow=0 to the address to start without them."
      >
        {FACTS.join(" · ")}
        <span className="ml-3 whitespace-nowrap font-normal normal-case tracking-normal text-fg-faint xl:hidden">Best on a desktop screen</span>
      </p>
      <span className="flex shrink-0 items-center gap-2" data-sandbox-control>
        {note && (
          <span className="text-2xs text-fg-faint" role="status" data-sandbox-note>
            {note}
          </span>
        )}
        <button
          type="button"
          className="btn shrink-0 px-2 py-0.5 text-2xs"
          onClick={simulate}
          title="A control of this sandbox, not of the desk: it books a simulated round trip that loses a few dollars on the paper account, so the Tilt Guard (Setup, Risk & Execution) has a losing trade to count"
          data-simulate-loss
        >
          Simulate a losing trade
        </button>
      </span>
      <a href={RELEASES_URL} rel="noreferrer noopener" className="btn btn-lime ml-auto shrink-0 px-2.5 py-0.5 text-2xs" title="The native binary: the same desk on live Hyperliquid data, with your own wallet">
        Download KERF {VERSION}
      </a>
    </div>
  );
}
