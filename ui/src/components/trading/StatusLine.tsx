// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The status line at the foot of every screen of the desk (v1.3.1): one quiet line of five things (owner 23.12): the link to Hyperliquid, the exchange
// stops that are armed, Tilt Guard, the Dead Man's Switch and the KERF fee. What is only plumbing lives in Desk Health and comes here while it is not in
// order: the request weight from 60% of the cap, what the exchange has refused, the reconnects of the stream, an engine that does not answer. The
// reference prices stand here while the person has them on: other exchanges are read then. The reference prices and Tilt Guard are states, so they live here and are pressed here (they were chips of the bar until 1.3.0). In order it is
// grey; amber is for what needs a look. Every figure is one the desk already holds (`state.rate_guard`, `state.rtt`, `state.ws`, `state.stops`,
// `state.dms`, `link`); a figure the core does not send is left out, never made up.

import { useRef, type ReactNode } from "react";
import { carriesKerfFee, type Method } from "../../cost";
import { cx, fmtMs } from "../../format";
import { WEIGHT_WARN } from "../header/health";
import { REF_BADGE_TITLE, referenceOn } from "../../recording";
import { openSetupOn } from "../../setupTab";
import { useStore } from "../../store";
import { tiltChip, tiltRoom } from "../../tilt";
import { useTilt, useTiltNow } from "../../tiltStore";
import { openEarns } from "../HowKerfEarns";
import { BarHints } from "../desk/BarHints";
import { OLD_PRICES_MS } from "../../linkLost";

/** The builder rule of 1.3 (src/cost.ts): a manual order (the ticket's Maker and Taker, a limit) carries no KERF fee. */
const MANUAL_FEE_FREE = !(["taker", "limit", "maker"] as Method[]).some(carriesKerfFee);

/** A part of the line: grey words, amber while it needs a look. With `onClick` it is a button. */
function Part(props: { children: ReactNode; title?: string; look?: boolean; data?: string; attrs?: Record<string, string | undefined>; onClick?: () => void }) {
  const shared = {
    className: cx(
      "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap",
      props.onClick ? "my-px h-[23px] cursor-pointer rounded-[6px] border border-ink-600 bg-ctl px-2 hover:border-ink-550 hover:bg-ink-650" : "h-[25px]",
      props.look ? "text-amber" : props.onClick ? "text-fg-dim hover:text-fg" : "text-fg-faint",
    ),
    title: props.title,
    "data-status-part": props.data,
    "data-look": props.look ? "" : undefined,
    ...props.attrs,
  };
  return props.onClick ? (
    <button type="button" onClick={props.onClick} {...shared}>
      {props.children}
    </button>
  ) : (
    <span {...shared}>{props.children}</span>
  );
}

/** The Dead Man's Switch in the words of Desk Health's row. */
function dmsWord(
  dms: { enabled?: boolean; armed: boolean; error: string | null; unavailable: string | null; held_for_stop: boolean } | undefined,
): { text: string; look: boolean } | null {
  if (!dms) return null;
  if (dms.enabled === false) return { text: "off", look: false };
  if (dms.error) return { text: "error", look: true };
  if (dms.unavailable) return { text: "unavailable", look: true };
  if (dms.held_for_stop) return { text: "held for stop", look: false };
  return { text: dms.armed ? "armed" : "on", look: false };
}

/** The reference prices, while they are on: a press opens their switch in Setup. */
function ReferencePart(props: { onSetup: () => void }) {
  const on = useStore((s) => referenceOn(s.hello?.zero_trust, s.state?.reference));
  if (!on) return null;
  return (
    <Part
      data="reference"
      attrs={{ "data-ref-feeds": "" }}
      title={REF_BADGE_TITLE}
      onClick={() => {
        openSetupOn("feeds", "reference-feeds");
        props.onSetup();
      }}
    >
      Ref prices on
    </Part>
  );
}

/** Tilt Guard: off, or its mode, or the lock with its countdown. A press opens its settings. */
function TiltPart(props: { onSetup: () => void }) {
  const tilt = useTilt();
  const now = useTiltNow();
  if (!tilt) return null;
  const lock = tiltChip(tilt, now);
  const room = tiltRoom(tilt, now);
  const words = lock ? (lock.kind === "lock" ? `Tilt Guard locked, ${lock.short.replace(/^lock /i, "")}` : `Tilt Guard, soft ${lock.short.replace(/^soft /i, "")}`) : `Tilt Guard ${tilt.mode}`;
  const title = lock ? lock.title : room ? room.title : "Tilt Guard is off: no daily loss limit, no losing-streak limit, no size limit after a loss.\nClick to open its settings.";
  return (
    <Part
      data="tilt"
      look={lock !== null || (room !== null && room.tone !== "calm")}
      attrs={{ "data-desk-tilt": tilt.mode, "data-tilt-chip": lock?.kind }}
      title={title}
      onClick={() => {
        openSetupOn("risk", "tilt-guard");
        props.onSetup();
      }}
    >
      <span className="num">{words}</span>
    </Part>
  );
}

export function StatusLine(props: { onSetup: () => void }) {
  const guard = useStore((s) => s.state?.rate_guard);
  const rtt = useStore((s) => s.state?.rtt?.shown_ms ?? s.state?.api_rtt_ms ?? s.state?.ws.rtt_ms ?? null);
  const ws = useStore((s) => s.state?.ws);
  const silentMs = useStore((s) => s.state?.feed?.silent_ms ?? null);
  const armed = useStore((s) => (s.state ? s.state.stops.filter((stop) => stop.status === "armed").length : null));
  const dms = useStore((s) => s.state?.dms);
  const link = useStore((s) => s.link);
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const line = useRef<HTMLElement>(null);
  const weight = guard?.ip_429?.weight_60s;
  const cap = guard?.ip_429?.weight_cap;
  const heavy = weight != null && cap != null && cap > 0 && weight / cap >= WEIGHT_WARN;
  const limited = guard?.rate_limited ?? 0;
  const switchWord = dmsWord(dms);
  const online = link === "open";
  const down = !ws?.connected && !sandbox;
  const silent = silentMs != null && silentMs > OLD_PRICES_MS;
  const reconnects = ws?.reconnects ?? 0;
  // on a narrow window what is not in order takes the place of the fee
  const trouble = !online || limited > 0 || heavy || reconnects > 0;
  const whole = (n: number) => Math.round(n).toLocaleString("en-US");
  return (
    <footer ref={line} className="num flex h-[26px] shrink-0 items-center gap-[18px] overflow-hidden whitespace-nowrap border-t border-frame bg-bar px-3.5 text-read" style={{ containerType: "inline-size" }} data-status-line>
      {/* what does not fit whole wraps out of sight: a part is there or it is not */}
      <div className="flex h-[25px] min-w-0 flex-1 flex-wrap gap-x-[18px] overflow-hidden">
        <Part
          data="round-trip"
          look={!online || down || silent}
          title={sandbox ? "A simulated engine and a simulated market in this page. Nothing is sent to Hyperliquid." : `The round trip to Hyperliquid: the median acknowledgement of an order${silentMs != null ? `\nLast data ${(silentMs / 1000).toFixed(1)} s ago` : ""}`}
        >
          <span aria-hidden="true" className={cx("h-[7px] w-[7px] shrink-0 rounded-full", !online || down || silent ? "bg-amber" : sandbox ? "border border-fg-faint" : "bg-bid")} />
          {sandbox ? "Simulated market" : online && down ? "Hyperliquid, reconnecting" : online && silent ? "Hyperliquid, no data" : `Hyperliquid ${fmtMs(rtt)}`}
        </Part>
        {!online && (
          <Part data="engine" look title="The local KERF engine is not answering">
            Engine not answering
          </Part>
        )}
        {limited > 0 && (
          <Part data="rate-limited" title="Answers of the exchange that refused a request for its rate limit, this session" look>
            {whole(limited)} refused
          </Part>
        )}
        {heavy && (
          <Part data="ip-weight" title="The request weight this IP address spent in the last 60 s, and the cap Hyperliquid allows it (every account run from this machine shares them)" look>
            Requests {whole(weight)} of {whole(cap)}
          </Part>
        )}
        {reconnects > 0 && (
          <Part data="ws" title={`The market-data stream is ${ws?.connected ? "connected" : "not connected"}. Reconnects this session: ${reconnects}`} look>
            {whole(reconnects)} {reconnects === 1 ? "reconnect" : "reconnects"}
          </Part>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-[18px]">
        <ReferencePart onSetup={props.onSetup} />
        <Part data="stops" title="Exchange stops that rest on Hyperliquid and are armed now">
          Stops armed {armed ?? "—"}
        </Part>
        <TiltPart onSetup={props.onSetup} />
        {switchWord && (
          <Part data="dms" look={switchWord.look} title="The Dead Man's Switch: it cancels every order if KERF goes silent. It is off at every start; Desk Health turns it on.">
            Dead man's switch {switchWord.text}
          </Part>
        )}
        {MANUAL_FEE_FREE && (
          <span className={cx("contents", trouble ? "max-[1199px]:hidden" : "max-[799px]:hidden [@container_(max-width:60em)]:hidden")}>
            <Part data="builder" onClick={openEarns} title="How KERF earns: what costs you nothing, and the three things it is paid for">
              KERF fee 0 on your orders, not on TWAP
            </Part>
          </span>
        )}
      </div>
      <BarHints bar={line} />
    </footer>
  );
}
