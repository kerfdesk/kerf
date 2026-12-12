import { useState } from "react";
import { copyDiagnostics } from "../../../ui/src/deskActions";
import { bugReportUrl, platformOf } from "../../../ui/src/diagnostics.ts";
import { sandbox } from "../../../ui/src/demo/mount";
import { useStore } from "../../../ui/src/store";
import { GITHUB_REPO_URL, RELEASES_URL, VERSION } from "../config";

// The last fact is about the sandbox, not about the website around it: the simulated desk asks no host for anything, and the page's own
// files come from this origin. The website measures page views and load times with Cloudflare Web Analytics (a script Cloudflare adds at its edge), so
// the page as a whole is not free of outside requests, and the strip does not say it is.
const FACTS = ["Interactive sandbox", "Simulated market data", "No wallet", "No exchange connection"];

/**
 * The line above the desk: what this page is, the way back and the real thing. On a narrow screen
 * the two links keep the first row and the facts take the next one. One control is the sandbox's own
 * and is nowhere in the desk: "Simulate a losing trade" books a round trip that loses a few dollars
 * on the simulated paper account, so the Tilt Guard (Setup, Risk & Execution) has something to count.
 * The chart opens in the "wow" start (ui/src/demo/wow.ts): the simulated Binance and Coinbase quotes for the Ghost line, Walls,
 * Whale bubbles and a Live R:R box. It is this page's default only; `?wow=0` in the address refuses it.
 * "Report bug" is a plain link to the repository's bug form with the version and the mode `Browser demo` filled in (it is opened only
 * when pressed, and carries nothing else), and "Copy diagnostics" is the desk's own copy of its sanitized report (ui/src/deskActions.ts).
 */
export function SandboxStrip() {
  const [note, setNote] = useState("");
  // the version the desk itself says (About); the site's own until the simulated core has said hello
  const version = useStore((s) => s.hello?.version) ?? VERSION.replace(/^v/, "");
  const reportHref = bugReportUrl({ version, mode: "Browser demo", platform: platformOf(navigator.userAgent), repo: GITHUB_REPO_URL });
  const copyReport = () => {
    copyDiagnostics().then(
      () => setNote(""),
      (error) => setNote(`diagnostics not copied: ${error instanceof Error ? error.message : String(error)}`),
    );
  };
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
      <a href="/" className="btn btn-sm btn-ghost shrink-0 px-2 text-read" title="Back to the KERF home page">
        &larr; kerfdesk.app
      </a>
      <p
        className="order-last min-w-0 basis-full text-caption font-semibold uppercase tracking-[0.16em] text-fg xl:order-none xl:flex-1 xl:basis-0"
        title="The chart opens in a wow start: simulated Binance and Coinbase quotes for the Ghost line, Walls, Whale bubbles and a Live R:R box, all made up in this page. Add ?wow=0 to the address to start without them. The sandbox talks to no exchange and no wallet: the market, the fills and the account are computed in this page. The website itself measures page views and load times with Cloudflare Web Analytics, which sets no cookies; the KERF application has no telemetry."
      >
        {FACTS.join(" · ")}
        <span className="ml-3 whitespace-nowrap font-normal normal-case tracking-normal text-fg-faint xl:hidden">Best on a desktop screen</span>
      </p>
      <span className="flex shrink-0 items-center gap-2" data-sandbox-control>
        {note && (
          <span className="text-read text-fg-faint" role="status" data-sandbox-note>
            {note}
          </span>
        )}
        <button
          type="button"
          className="btn btn-sm shrink-0 px-2 text-read"
          onClick={simulate}
          title="A control of this sandbox, not of the desk: it books a simulated round trip that loses a few dollars on the paper account, so the Tilt Guard (Setup, Risk & Execution) has a losing trade to count"
          data-simulate-loss
        >
          Simulate a losing trade
        </button>
      </span>
      <span className="flex shrink-0 items-center gap-1" data-report-controls>
        <a href={reportHref} target="_blank" rel="noopener noreferrer" className="btn btn-sm btn-ghost shrink-0 px-2 text-read" title="Opens the bug form on GitHub with the version and the mode (Browser demo) filled in. Nothing else goes into the link." data-report-bug>
          Report bug
        </a>
        <button type="button" className="btn btn-sm btn-ghost shrink-0 px-2 text-read" onClick={copyReport} title="Copies a report to paste into the bug form: version, mode, connection state, the last errors. Never keys, addresses or balances." data-copy-diagnostics>
          Copy diagnostics
        </button>
      </span>
      <a href={RELEASES_URL} rel="noopener" className="btn btn-sm btn-lime ml-auto shrink-0 px-2.5 text-read" title="The native binary: the same desk on live Hyperliquid data, with your own wallet">
        Download KERF {VERSION}
      </a>
    </div>
  );
}
