// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Feeds & MCP: the network lock (what the desk reports about itself, and how to check it yourself), the switch of the read-only market feeds (Enable Read-Only Market
// Feeds: a consent, then on or off in place; the command line flag stays the pro way and wins), the Aggregated Perp Pulse and
// News-to-Trade that depend on them, the Extensions & API panel with its webhook, the local MCP server, the diagnostics, About
// and Quit. Every feature is one row: its name, one line of plain words, its state or switch on the right, and the technical
// text folded under Details.

import { stopWord } from "../../stopWord.ts";
import { copyOut } from "../../copyOut";
import { openEarns } from "../HowKerfEarns";
import { useEffect, useState } from "react";
import { copyDiagnostics } from "../../deskActions";
import { explainError } from "../../errors";
import { cx } from "../../format";
import { useLabs } from "../../labs";
import { newsMode, NEWS_OFF_TEXT } from "../../news";
import { openConnectBot } from "../../connectBot";
import { KERF_CLIENT_PY } from "../../quickStart";
import { PULSE_OFF_TEXT, pulseMode } from "../../pulse";
import { setReferenceFeeds, useReferenceFeedsRead } from "../../referenceFeeds";
import { TOP_HOST } from "../../topTraders";
import { useTopSwitch } from "../../topTradersStore";
import { DEFAULT_FEED_HOSTS, FEEDS_COMMAND, FEEDS_SWITCH_NAME, changeToast, switchWords } from "../../referenceFeedsText";
import { openSetupOn } from "../../setupTab";
import { leaderIsWeak, leaderLine } from "../../shieldStatus";
import { ensureRules, useStore } from "../../store";
import { toast } from "../../toast";
import { ExtensionsTab } from "../ExtensionsTab";
import { ExternalButton } from "../ExternalButton";
import { McpPanel } from "../McpPanel";
import { ReportBugButton } from "../ReportBugButton";
import { ErrorLine } from "../ui";
import { ReadEndpointsBlock } from "./ReadEndpointsBlock";
import { ReferenceConsent } from "./ReferenceConsent";
import { TopTradersBlock } from "./TopTradersBlock";
import { Block, CopyLine, GROUPS_GAP, Group, Note, StateWord, Switch, Tag, shows, type TabProps } from "./shared";

/** The command that starts the desk with the reference feeds on, the pro way: the flag wins over the switch of this page. */
export const REFERENCE_COMMAND = FEEDS_COMMAND;

/** What the network lock card says about trusting it: not the binary's word. */
export const CHECK_YOURSELF = "Do not take the binary's word for it. Read the code in the public repository, build the Linux binary from Dockerfile.headless and compare its SHA-256, or run kerf --headless on an isolated VPS with no local wallets.";

function ZeroTrustBlock() {
  const hello = useStore((s) => s.hello);
  const contacted = useStore((s) => s.state?.contacted_hosts);
  const refContacted = useStore((s) => s.state?.reference_contacted);
  const feeds = useReferenceFeedsRead().view;
  const topFacts = useTopSwitch().view;
  if (!hello) return null;
  const zt = hello.zero_trust;
  const foreign = (contacted ?? []).filter((host) => !zt.allowed_hosts.includes(host));
  // what the hello says first (the desk's own report of itself, not an independent proof), the switch's own answer where the hello has none
  const refHosts = zt.reference_hosts?.length ? zt.reference_hosts : (feeds?.hosts ?? []);
  const refForeign = (refContacted ?? []).filter((host) => !refHosts.includes(host));
  const lockOk = zt.lock_holds && foreign.length === 0 && refForeign.length === 0;
  const repo = zt.repo_url.replace(/\/+$/, "");
  const refOn = zt.reference_feeds === true || (feeds !== null && feeds.enabled && !feeds.restart_required);
  // Top traders (opt-in): the leaderboard host, named while it is on (the hello says so at connect; the switch's own answer until the next hello)
  const topOn = zt.top_traders === true || (topFacts !== null && topFacts.enabled);
  const topHosts = zt.top_traders_hosts?.length ? zt.top_traders_hosts : (topFacts?.hosts ?? [TOP_HOST]);
  return (
    <Block
      id="zero-trust"
      title="Connections"
      tone={lockOk ? undefined : "bad"}
      tag={
        lockOk ? (
          <Tag tone="ok" title="The desk checked this about itself while running, in this process. It is not an independent proof: see the note below on how to check it yourself." data="lock-ok">
            ✓ Self-check OK
          </Tag>
        ) : (
          <Tag tone="bad" title="The desk checked this about itself while running, in this process, and it did not hold" data="lock-failed">
            × Self-check failed
          </Tag>
        )
      }
      hint={
        <>
          Direct connection to Hyperliquid (<span className="num text-fg">api.hyperliquid*.xyz</span>), plus optional public CEX feeds (Binance, Coinbase) for the Anti-Snipe Shield{topOn ? <>, plus, while Top traders is on, the leaderboard file of <span className="num text-fg">{topHosts.join(", ")}</span></> : null}. Telemetry: <span className="num text-fg">{zt.telemetry}</span>.
        </>
      }
      aside={
        repo ? (
          <ExternalButton url={`${repo}/blob/main/crates/hl-core/src/signing.rs`} title="The code that signs every order, in the public repository: read it there, not here">
            Open signing.rs in the repository
          </ExternalButton>
        ) : (
          <span className="btn cursor-default opacity-50" title="This build carries no repository link (it is set in release builds)">
            Open signing.rs in the repository
          </span>
        )
      }
      detailsLabel="Technical details"
      details={
        <div className="space-y-1.5">
          <div className="num text-read text-fg-dim" data-allowed-hosts title={`Allowed hosts: ${zt.allowed_hosts.join(", ")}`}>
            Allowed hosts: <span className="text-fg">{zt.allowed_hosts.length > 0 ? zt.allowed_hosts.join(", ") : "none"}</span>
          </div>
          <div className="num text-read text-fg-dim">
            Connected so far: <span className="text-fg">{contacted && contacted.length > 0 ? contacted.join(", ") : "none"}</span>
            {foreign.length > 0 && <span className="text-ask"> · unexpected: {foreign.join(", ")}</span>} · your main key is never asked for: approvals are signed in your browser wallet
          </div>
          {topOn && (
            <div className="num border-t border-line pt-1.5 text-read text-fg-dim" data-top-traders-hosts title="Hyperliquid's own public leaderboard file, read-only. It is not part of the documented API. The Hyperliquid allow-list above is unchanged.">
              <span className="font-bold uppercase tracking-wider text-fg-strong">Top traders · read-only</span> · allowed: <span className="text-fg">{topHosts.join(", ")}</span>
            </div>
          )}
          {(zt.read_endpoint_hosts?.length ?? 0) > 0 && (
            <div className="num border-t border-line pt-1.5 text-read text-fg-dim" data-read-endpoint-hosts title="Your own read endpoints (Read endpoints, below): the bots' reads of the market only. Orders and your account's reads stay with Hyperliquid.">
              <span className="font-bold uppercase tracking-wider text-fg-strong">Read endpoints · yours, /info only</span> · allowed: <span className="text-fg">{zt.read_endpoint_hosts?.join(", ")}</span>
            </div>
          )}
          {refOn && (
            <div className="num border-t border-line pt-1.5 text-read text-fg-dim" data-reference-hosts title="Binance, Coinbase, Bybit and OKX public market data, no key, no order. The Hyperliquid allow-list above is unchanged.">
              <span className="font-bold uppercase tracking-wider text-fg-strong">Reference feeds · read-only</span> · allowed: <span className="text-fg">{refHosts.length > 0 ? refHosts.join(", ") : "none"}</span> · connected so far:{" "}
              {refContacted && refContacted.length > 0 ? refContacted.join(", ") : "none"}
              {refForeign.length > 0 && <span className="text-ask"> · unexpected: {refForeign.join(", ")}</span>}
            </div>
          )}
        </div>
      }
    >
      <p className="text-read leading-relaxed text-fg-dim" data-check-yourself>
        {CHECK_YOURSELF}
      </p>
      <p className="text-read leading-relaxed text-fg-dim">The agent key cannot withdraw. A leaked key can still lose funds through trades.</p>
    </Block>
  );
}

function ReferenceFeedsBlock() {
  const hello = useStore((s) => s.hello);
  const { view, missing } = useReferenceFeedsRead();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // the leader feeds the Anti-Snipe rules read, as the core says it (host, time mode, fallback): v1.2.0; an older core sends no list or no `line`
  const leaders = useStore((s) => s.rules?.leaders?.feeds);
  useEffect(() => ensureRules(), []);
  if (!hello) return null;
  const zt = hello.zero_trust;
  // a desk that has no switch (older than it) still says whether it was started with the flag
  const facts = view ?? (missing ? (zt.reference_feeds === true ? { enabled: true, source: "cli" as const, restart_required: false } : null) : { enabled: zt.reference_feeds === true, source: zt.reference_feeds === true ? ("cli" as const) : ("off" as const), restart_required: false });
  const words = switchWords(facts);
  const hosts = view?.hosts.length ? view.hosts : (zt.reference_hosts?.length ? zt.reference_hosts : DEFAULT_FEED_HOSTS);
  const turnOff = async () => {
    setBusy(true);
    setError("");
    try {
      const answer = await setReferenceFeeds(false);
      toast(changeToast(answer, false), "ok");
    } catch (failed) {
      setError(explainError(failed));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Block
      id="reference-feeds"
      title={FEEDS_SWITCH_NAME}
      tag={
        words.locked && facts?.source === "cli" ? (
          <Tag tone="quiet" title={words.lock ?? undefined} data="reference-locked">
            Set by the command line
          </Tag>
        ) : undefined
      }
      // both sentences stay in view: where the quotes come from, and what still goes only to Hyperliquid
      hint={<>{words.hint}</>}
      aside={
        <>
          <span data-reference-state={words.on ? "on" : "off"}>
            <StateWord on={words.on}>{words.state}</StateWord>
          </span>
          <Switch
            checked={words.on}
            label={FEEDS_SWITCH_NAME}
            disabled={words.locked || busy}
            title={words.lock ?? (words.on ? "Turn the read-only market feeds off: one click, in place" : "Turn the read-only market feeds on: asks first")}
            onChange={(next) => {
              setError("");
              if (next) setAsking(true);
              else void turnOff();
            }}
          />
        </>
      }
      detailsLabel="Technical details"
      details={
        <>
          <Note>Public market data, no key and no order: it feeds the chart's ghost lines, the Aggregated Perp Pulse and News-to-Trade. The Hyperliquid allow-list does not change, and while the feeds are off the process makes no request outside Hyperliquid.</Note>
          <Note>Hosts it may open: {hosts.join(", ")}.</Note>
          <Note>The pro way: start the desk with the flag. It wins over this switch, and the switch is then shown on and locked.</Note>
          <CopyLine text={REFERENCE_COMMAND} what="command" mark="reference-command" />
        </>
      }
    >
      {words.lock && (
        <p className="text-read leading-snug text-fg-dim" data-reference-lock>
          {words.lock}
        </p>
      )}
      {Array.isArray(leaders) && leaders.length > 0 && (
        <div className="space-y-0.5" data-leader-lines>
          {leaders.map((feed) => {
            const weak = leaderIsWeak(feed);
            return (
              <p key={`${feed.venue}-${feed.coin}`} className={cx("num text-read leading-snug", weak ? "text-amber" : "text-fg-dim")} data-leader-line={feed.state} data-leader-weak={weak ? "1" : "0"} title={feed.reason ?? undefined}>
                {leaderLine(feed)}
              </p>
            );
          })}
        </div>
      )}
      <ErrorLine message={error} />
      <ReferenceConsent open={asking} onClose={() => setAsking(false)} />
    </Block>
  );
}

function PerpPulseBlock() {
  const view = useStore((s) => s.state?.pulse);
  const mode = pulseMode(view);
  // the sandbox draws the other venues itself: there the pulse is on while the feeds switch above is off, and the row says why
  const simulated = view?.allowed === true && view.simulated === true;
  return (
    <Block
      id="perp-pulse"
      title="Aggregated Perp Pulse"
      hint={
        mode === "unknown"
          ? "This desk is older than the Perp Pulse: it has none."
          : simulated
            ? "Hyperliquid's premium and funding against the other venues'. On here without the switch above; a real desk needs the read-only market feeds."
            : "Hyperliquid's premium and funding against the other venues'. Needs the read-only market feeds (the switch above)."
      }
      aside={
        <span data-pulse-state={mode}>
          <StateWord on={mode === "on"}>{simulated ? "Simulated" : mode === "on" ? "On" : mode === "off" ? "Off" : "Not in this desk"}</StateWord>
        </span>
      }
      details={
        mode === "off" ? (
          <Note>{PULSE_OFF_TEXT}.</Note>
        ) : mode === "on" ? (
          <Note>On: Hyperliquid's premium and funding against the other venues' and their open interest, read from the read-only market feeds{view && view.allowed && view.coin ? ` for ${view.coin}` : ""}. It shows under the chart of the classic page (in a window at least 760 px tall: a shorter one gives the room to the chart) and in the Pulse / News panel of a workspace.</Note>
        ) : undefined
      }
    />
  );
}

function NewsBlock() {
  const view = useStore((s) => s.state?.news);
  const mode = newsMode(view);
  // the sandbox allows the NEWS tab without the feeds: the line names the feeds only where they are in fact on
  const feedsOn = useStore((s) => s.hello?.zero_trust.reference_feeds === true);
  return (
    <Block
      id="news-to-trade"
      title="News-to-Trade"
      hint={mode === "unknown" ? "This desk has no News-to-Trade: it is older than the NEWS tab." : mode === "no-webhook" ? (feedsOn ? "The read-only market feeds are on, the signed webhook is off: only the test headline puts one in." : "The signed webhook is off: only the test headline puts one in.") : "Headlines from your own senders reach the NEWS tab through the signed webhook; a rule can trade on them."}
      aside={
        <>
          {mode === "no-webhook" && (
            <button type="button" className="btn" onClick={() => openSetupOn("feeds", "webhook")}>
              Go to the webhook switch
            </button>
          )}
          <span data-news-state={mode}>
            <StateWord on={mode === "on"}>{mode === "on" ? "On" : mode === "no-webhook" ? "Webhook off" : mode === "off" ? "Off" : "Not in this desk"}</StateWord>
          </span>
        </>
      }
      details={
        mode === "off" ? (
          <Note>{NEWS_OFF_TEXT}</Note>
        ) : mode === "no-webhook" ? (
          <Note>Switch the webhook on to receive headlines from your own sender.</Note>
        ) : mode === "on" ? (
          <Note>On: headlines posted to {view?.webhook.path ?? "the webhook"} reach the NEWS tab, and a rule can trade on them.</Note>
        ) : undefined
      }
    />
  );
}

function DiagnosticsBlock() {
  const [error, setError] = useState("");
  return (
    <Block
      id="diagnostics"
      title="Copy sanitized diagnostics"
      hint="A report for a bug ticket. Never keys, addresses or balances."
      aside={
        <>
          <ReportBugButton />
          <button
            type="button"
            className="btn"
            onClick={() =>
              void copyDiagnostics().then(() => setError(""))
            }
          >
            Copy sanitized diagnostics
          </button>
        </>
      }
      details={<Note>KERF version, OS, network, connection state and ping, the last engine errors, and the page's own size, browser and last errors. Report bug opens the repository's bug form with the version and the mode filled in; paste the report into it.</Note>}
    >
      {error && <ErrorLine message={error} />}
    </Block>
  );
}

/** The command that starts a desk with no window that takes bots: the automation API on for the run, in PAPER. */
export const DAEMON_COMMAND = "kerf run --headless --api --paper";

/**
 * Python starter client: the Python client of the local automation API, ready to copy (standard library only; examples/extensions/kerf_client.py
 * is the same file). It reads the token file, places a Smart Maker intent in PAPER, polls it, cancels it, and pauses or flattens.
 * Folded: it is for the person who writes a bot, and nothing else on the page changes for them.
 */
function QuickStartBlock() {
  const lines = KERF_CLIENT_PY.trimEnd().split(/\r?\n/).length;
  return (
    <Block
      id="quick-start"
      title="Python starter client"
      hint="A ready Python client for the local automation API: it reads the token file, places a Smart Maker intent in Paper, polls it, cancels it, pauses and flattens."
      aside={
        <>
        <button
          type="button"
          className="btn"
          data-quick-start-copy
          title="Copy kerf_client.py to the clipboard: Python 3, standard library only"
          onClick={() =>
            void copyOut(KERF_CLIENT_PY, "the Python client").then((ok) => ok && toast("Python client copied: save it as kerf_client.py", "ok"))
          }
        >
          Copy Python client
        </button>
        </>
      }
      details={
        <div className="space-y-2" data-quick-start>
          <Note>No window, no click in Setup: start the desk like this, then run the file. The tokens stay mandatory; the start banner prints where their files are.</Note>
          <CopyLine text={DAEMON_COMMAND} what="start command" mark="daemon" />
          <Note>
            <span className="num">python kerf_client.py</span> places a $50 Smart Maker intent on BTC and shows it fill; <span className="num">pause</span>, <span className="num">resume</span>, <span className="num">flatten</span> and <span className="num">stream</span> are the other commands. It is also in the examples folder, and docs/extensions.md describes every endpoint.
          </Note>
          {/* a listing: it scrolls sideways on purpose (long lines of code are never wrapped), and the keyboard reaches it (tabIndex) */}
          <pre className="num max-h-56 overflow-auto rounded-ctl border border-line-strong bg-input p-2.5 text-read leading-snug text-fg" data-quick-start-code data-scroll-x tabIndex={0} aria-label={`kerf_client.py, ${lines} lines`}>
            {KERF_CLIENT_PY}
          </pre>
        </div>
      }
    />
  );
}

function AboutBlock() {
  const hello = useStore((s) => s.hello);
  if (!hello) return null;
  const repo = hello.zero_trust.repo_url.replace(/\/+$/, "");
  return (
    <Block
      id="about"
      title="About KERF"
      hint={
        <>
          KERF {hello.version} · <span className="num" title={hello.config_path}>config: {hello.config_path}</span>
        </>
      }
      aside={
        repo ? (
          <>
            <button type="button" className="btn btn-sm shrink-0" data-setup-earns onClick={openEarns}>
              How KERF earns
            </button>
            <ExternalButton url={`${repo}/tree/main/docs`} title="The desk's documentation">
              Docs
            </ExternalButton>
            <ExternalButton url={`${repo}/releases`} title="Releases, their notes and checksums">
              Releases
            </ExternalButton>
          </>
        ) : (
          <span className="text-read text-fg-dim">No repository link in this build.</span>
        )
      }
    />
  );
}

/** Quit engine: this button only opens the confirmation (Setup closes, the dialog of App.tsx stands on top); the request goes out from the dialog's own button. */
function QuitBlock(props: { onQuit: () => void }) {
  return (
    <Block
      id="quit"
      title="Quit engine"
      hint="Cancels KERF's working orders, disarms the dead man's switch and closes the local engine. A confirmation comes first."
      aside={
        <button type="button" className="btn" onClick={props.onQuit} aria-haspopup="dialog" data-quit-open title={`Ask to confirm, then cancel KERF's working orders and close the local engine - ${stopWord().exchange} orders stay on Hyperliquid`}>
          Quit engine
        </button>
      }
      details={<Note>{stopWord().exchange} orders stay on Hyperliquid.</Note>}
    />
  );
}

export function FeedsTab(props: TabProps & { onQuit: () => void }) {
  const level = props.level;
  // News-to-Trade is a Labs module: its block is not on the page (nor found by the search) while the Experimental / Labs switch is off
  const labs = useLabs();
  return (
    <div className={GROUPS_GAP} data-setup-tab="feeds">
      <Group id="market-feeds" title="Market Feeds" hint="Where the desk reads from.">
        {shows(level, "zero-trust") && <ZeroTrustBlock />}
        {shows(level, "reference-feeds") && <ReferenceFeedsBlock />}
        {shows(level, "top-traders") && <TopTradersBlock />}
        {shows(level, "perp-pulse") && <PerpPulseBlock />}
        {shows(level, "read-endpoints") && <ReadEndpointsBlock />}
        {labs && shows(level, "news-to-trade") && <NewsBlock />}
      </Group>
      <Group id="automation" title="Automation" hint="The local API, the webhook and bots.">
        {shows(level, "extensions") && <ExtensionsTab level={level} />}
        {shows(level, "connect-bot") && (
          <Block
            id="connect-bot"
            title="Connect a bot"
            hint="Your bot trades through KERF, inside the limits you set."
            aside={
              <button type="button" className="btn" data-quick-start-connect title="Make a token for a bot: the line for the Python SDK, a TypeScript client, curl" onClick={openConnectBot}>
                Connect a bot
              </button>
            }
          />
        )}
        {shows(level, "quick-start") && <QuickStartBlock />}
      </Group>
      <Group id="mcp" title="MCP server" hint="Lets an AI assistant read the desk and propose orders.">
        {shows(level, "mcp") && (
          <div data-setup-control="mcp">
            <McpPanel level={level} />
          </div>
        )}
      </Group>
      <Group id="support" title="Support & Engine">
        {shows(level, "diagnostics") && <DiagnosticsBlock />}
        {shows(level, "about") && <AboutBlock />}
        {shows(level, "quit") && <QuitBlock onQuit={props.onQuit} />}
      </Group>
    </div>
  );
}
