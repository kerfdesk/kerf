// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The connection, as the middle island opens with it: a green dot and the ping while all is well (250-400 ms is normal outside Asia and stays
// neutral); amber with a word when the link is "High RTT" (from 600 ms), "Slow" (from 1000 ms) or the feed went silent, red with a word when
// the stream is reconnecting or the local engine is gone. The sandbox has no exchange stream:
// it says so instead of lighting a dot that would claim one.

import { cx, fmtMs } from "../../format";
import { SANDBOX_CHIP_TITLE } from "../../notices";
import { rttLevel, rttWord } from "../../rttLevel";
import { useStore } from "../../store";

type Tone = "ok" | "warn" | "bad";

const DOT: Record<Tone, string> = { ok: "bg-bid", warn: "pulse bg-amber", bad: "pulse bg-ask" };
const TEXT: Record<Tone, string> = { ok: "text-fg-strong", warn: "text-amber", bad: "text-ask" };

/** `quiet` (the Night header): a healthy link says nothing here (the status line at the bottom has its round trip); a slow, silent or lost one still does. */
export function ConnectionStatus(props: { quiet?: boolean } = {}) {
  const hello = useStore((s) => s.hello);
  const state = useStore((s) => s.state);
  const link = useStore((s) => s.link);
  const ws = state?.ws;
  const sandbox = hello?.sandbox === true;
  const connected = link === "open" && ws?.connected === true;
  // The socket is up but nothing arrives: the engines treat the data as stale after 5 s.
  const silentMs = state?.feed?.silent_ms;
  const silent = silentMs != null && silentMs > 5_000;
  const level = rttLevel(state?.rtt);

  if (sandbox && link === "open") {
    // one honest status: the market, the fills and the stream of the sandbox are simulated, nothing here is connected to an exchange
    return (
      <div className="flex shrink-0 items-center gap-2" data-ws data-ws-state="sandbox" data-sandbox-status title={SANDBOX_CHIP_TITLE}>
        <span className="h-2 w-2 shrink-0 rounded-full border border-fg-faint" aria-hidden="true" />
        <span className="label fit-long-2 whitespace-nowrap">Sandbox · simulated feed</span>
        <span className="label fit-short-2 whitespace-nowrap">Sandbox</span>
      </div>
    );
  }
  const ping = fmtMs(ws?.rtt_ms);
  if (props.quiet && link === "open" && connected && !silent && level === "ok")
    return null;
  let tone: Tone = "ok";
  let word = ping;
  let kind = "live";
  if (link !== "open") {
    tone = "bad";
    word = "Offline";
    kind = "offline";
  } else if (!connected) {
    tone = "bad";
    word = "Reconnecting";
    kind = "reconnecting";
  } else if (silent) {
    tone = "warn";
    word = "Silent";
    kind = "silent";
  } else if (level !== "ok") {
    // the figure beside the word is the one that made the link slow (the median acknowledgement or the run of pings), as the badge of the ticket prints it
    tone = "warn";
    word = `${rttWord(level)} · ${state?.rtt?.shown_ms != null ? fmtMs(state.rtt.shown_ms) : ping}`;
    kind = level;
  }
  return (
    <div
      className="flex shrink-0 items-center gap-2"
      data-ws
      data-ws-state={kind}
      title={`Hyperliquid WebSocket · reconnects this session: ${ws?.reconnects ?? 0} · last market data ${silentMs != null ? `${(silentMs / 1000).toFixed(1)} s ago` : "not yet"} · REST round trip ${fmtMs(state?.api_rtt_ms)}${link !== "open" ? "\nThe local KERF engine is not answering." : ""}`}
    >
      <span className={cx("h-2 w-2 shrink-0 rounded-full", DOT[tone])} aria-hidden="true" />
      <span className={cx("num whitespace-nowrap text-read", tone === "ok" ? "min-w-[46px] font-semibold" : "font-semibold", TEXT[tone])} data-ws-text>
        {word}
      </span>
    </div>
  );
}
