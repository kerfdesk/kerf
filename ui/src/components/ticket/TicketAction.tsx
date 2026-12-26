// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The ticket's one action, for every order type. It is the foot of the order entry panel: it never scrolls with the form, its colour is
// the side of the order (solid emerald for a buy, solid red for a sell, never the lime), and an order that cannot be sent makes it
// really `disabled` with ONE short reason in plain sight right under it. A form (Smart Maker, Ladder, TWAP, Breakout, Iceberg) draws its
// button where it stands in the code; the portal puts it in the panel's foot.

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { cx, fmtUsd } from "../../format";
import { firstOrderHint } from "../../notices";
import type { Method } from "../../cost";
import { useDesk } from "../../deskShell";
import { pressMoved, type PressedOn } from "../../pressedOn";
import { deskShown, getSnapshot, useStore } from "../../store";
import { useSizeCounting } from "./ticketSize";
import { orderFees, ticketMargin, ticketRates } from "../../ticket";
import type { LeverageView } from "../../types";
import { EARNS_TITLE } from "../../earns";
import { openEarns } from "../HowKerfEarns";
import { LeverageButton } from "../LeverageButton";
import { ActionButton, ErrorLine, ExecNote } from "../ui";
import { FigureRow } from "./LeanParts";

/** The box in the foot of the ticket that holds the action (null: no ticket around, the action stands where the form drew it). */
export const TicketFootSlot = createContext<HTMLElement | null>(null);

/** The leverage of the ticket's market, for the Margin line under the button of the forms other than the Smart Maker (which draws its own with the plan's figures). */
export const TicketLeverage = createContext<{ view: LeverageView | undefined; spot: boolean } | null>(null);

export type TicketSide = "buy" | "sell";

/** "Margin, 10x cross": the same line, in the same place, as the Smart Maker's. */
function MarginRow(props: { coin: string; usd: number | null; reduceOnly: boolean; paper: boolean }) {
  const lev = useContext(TicketLeverage);
  if (!lev) return null;
  const { view, spot } = lev;
  const margin = ticketMargin({ usd: props.usd ?? 0, spot, reduceOnly: props.reduceOnly && !spot, leverage: view?.value, cross: view?.cross, unread: view?.source === "unread" });
  return (
    <div data-ticket-figures>
      <FigureRow
        title={margin.title}
        data={{ "data-ticket-margin": "" }}
        label={
          <>
            <span className="mr-2">Margin </span>
            {!spot && view && <LeverageButton plain floating answers coin={props.coin} view={view} live={!props.paper} orderUsd={props.usd} />}
          </>
        }
      >
        {margin.usd != null ? fmtUsd(margin.usd) : margin.text.replace(/ at \d.*$/, "")}
      </FigureRow>
    </div>
  );
}

/** What Hyperliquid and what KERF take on this order, always under the button of the new desk (owner 23.12: "it has to be seen what a fee is taken for"). */
function FeeRows(props: { coin: string; usd: number | null; method: Method; isBuy: boolean }) {
  const market = useStore((s) => s.marketByCoin.get(props.coin));
  const hello = useStore((s) => s.hello);
  const fees = orderFees(ticketRates(market, hello, props.isBuy), props.usd, props.method);
  return (
    <div data-ticket-fees>
      <FigureRow label="Hyperliquid fee" title={fees.exchangeTitle} data={{ "data-fee": "exchange" }}>
        {fees.exchange}
      </FigureRow>
      <FigureRow
        label={
          <span className="flex items-center gap-1.5">
            KERF fee
            <button
              type="button"
              aria-label={EARNS_TITLE}
              aria-haspopup="dialog"
              title={EARNS_TITLE}
              data-ticket-earns
              className="inline-flex h-[calc(18px_+_var(--k-fs-step))] w-[calc(18px_+_var(--k-fs-step))] shrink-0 cursor-pointer items-center justify-center rounded-full border border-line-strong text-caption font-semibold leading-none text-fg-dim hover:border-fg-faint hover:text-fg"
              onClick={openEarns}
            >
              ?
            </button>
          </span>
        }
        title={fees.kerfTitle}
        data={{ "data-fee": "kerf" }}
      >
        {/* "$0" is KERF's price, not the person's money: Share mode leaves it */}
        <span className={fees.free ? "font-semibold text-bid" : undefined} data-public={fees.free ? "prices" : undefined}>{fees.kerf}</span>
      </FigureRow>
    </div>
  );
}

/** The class of the button for a side: the solid colour of Buy or of Sell. */
export function sideButton(side: TicketSide): string {
  return side === "buy" ? "btn-buy" : "btn-side-sell";
}

export function TicketAction(props: {
  side: TicketSide;
  onClick: () => Promise<unknown>;
  /** all that a person has set in this form: a press sends nothing when it has changed by the release (src/pressedOn.ts). Not what follows the market */
  form: unknown;
  /** the button went down under a pointer: a form whose price goes with the market holds it until the release */
  onPressed?: () => void;
  /** why the order cannot be sent now (the button is off and says so under itself); null: it can go */
  reason: string | null;
  /** off for another reason that its own label says (a Tilt Guard lock) */
  locked?: boolean;
  lockReason?: string;
  title?: string;
  /** told what the exchange or the core answered to a press (the Smart Maker's summary shows it over itself) */
  onError?: (message: string) => void;
  /** the answer to a press is said under the button (every form but the Smart Maker's, which has its summary for it) */
  inlineError?: boolean;
  id?: string;
  paper: boolean;
  /** what the line under the button says before PAPER: ... (where the order goes, how it stops) */
  before?: ReactNode;
  /** the line of where the order goes stays under the reason (the forms whose line says what the order does: a trigger, a grid) */
  keepNote?: boolean;
  /** the default form of the ticket (the Smart Maker): until the session has an order, its line says what pressing the button does */
  firstOrder?: boolean;
  /** v1.3, the ticket of the new desk: the line under the button is for a refusal alone (where the order goes is the top bar's PAPER / LIVE) */
  quiet?: boolean;
  /** the order whose two fees stand under the button on the new desk: its size in dollars (null: not known yet) and how it fills */
  fees?: { coin: string; usd: number | null; method: Method; reduceOnly?: boolean };
  /** the market of the order, where no fees stand under the button (the classic desk) */
  coin?: string;
  /** the new desk: the rows that follow the margin (a liquidation price) */
  figures?: ReactNode;
  /** what the order does that its button does not say (a limit through the touch fills now), in the line of a refusal while there is none */
  note?: string;
  className?: string;
  children: ReactNode;
}) {
  const lean = useDesk().shell === "modes";
  const slot = useContext(TicketFootSlot);
  const [answer, setAnswer] = useState("");
  // an answer is about the form as it stood: gone when the side or the reason changes
  useEffect(() => setAnswer(""), [props.side, props.reason]);
  const counting = useSizeCounting();
  const off = props.reason !== null || props.locked === true || counting;
  // What the button was for when it went down. The market of the desk may change between the press and the release (another window, a program): the
  // same button is then of another order, and the click sent that one (src/pressedOn.ts).
  const pressed = useRef<PressedOn | null>(null);
  const isFor = (): PressedOn => {
    const coin = props.fees?.coin ?? props.coin ?? "";
    const market = getSnapshot().marketByCoin.get(coin);
    return { coin, name: market?.name || coin, isBuy: props.side === "buy", form: JSON.stringify(props.form), desk: deskShown() };
  };
  // until the session has an order, the line under the button says what pressing it does (a form with a line of its own keeps it)
  const orders = useStore((s) =>
    s.state
      ? (s.state.exec_log_total ?? s.state.exec_log?.length ?? null)
      : null,
  );
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const hint =
    props.firstOrder && !props.before
      ? firstOrderHint(props.paper, sandbox, orders)
      : "";
  // where the order goes is the top bar's PAPER / LIVE on the new desk: no line is kept for it, only for what this order does (its stop, its trigger)
  const quiet = props.quiet || (lean && !props.before && !hint);
  const body = (
    <div
      data-ticket-action
      className="space-y-1"
      onPointerDownCapture={(event) => {
        pressed.current = null;
        if (event.button !== 0 || !(event.target instanceof Element) || !event.target.closest("[data-ticket-send]")) return;
        pressed.current = isFor();
        props.onPressed?.();
      }}
      // Enter and Space press and release at once: no pointer went down for them
      onClickCapture={(event) => {
        if (event.detail === 0) pressed.current = null;
      }}
    >
      {/* keyed by the side: the button is the colour of its side from its first frame, never a green that fades to red */}
      <ActionButton
        key={props.side}
        id={props.id}
        className={cx(sideButton(props.side), "w-full", props.className)}
        disabled={off}
        // a lock (the Tilt Guard's) says why in its own words first: its label shows the time, its title the reason
        title={
          props.locked
            ? (props.lockReason ?? props.reason ?? undefined)
            : (props.reason ?? (counting ? "The size is being counted" : props.title))
        }
        onError={(message) => {
          setAnswer(message);
          props.onError?.(message);
        }}
        data={{ "ticket-send": "" }}
        onClick={async () => {
          const was = pressed.current;
          pressed.current = null;
          const moved = was && pressMoved(was, isFor());
          if (moved) throw new Error(moved);
          return props.onClick();
        }}
        // the words say it is on its way; the label it replaces stays in the box (unseen) so the button keeps its size and nothing under it moves
        busyLabel={
          <span className="relative inline-grid" data-busy-label>
            <span
              className="invisible col-start-1 row-start-1"
              aria-hidden="true"
            >
              {props.children}
            </span>
            <span className="col-start-1 row-start-1 flex items-center justify-center">
              Sending…
            </span>
          </span>
        }
      >
        {props.children}
      </ActionButton>
      {props.inlineError && answer && <ErrorLine message={answer} />}
      {/* one line, always there: the reason or where the order goes, so the button never moves when the reason comes or goes. The new desk (`quiet`)
          has figures under the button and not over it: its line is there with a reason only, and the button stays where it is all the same */}
      <div
        className={cx("flex min-h-[16px] flex-col items-center justify-center gap-0.5", quiet && "empty:hidden")}
        data-ticket-line
      >
        {props.reason !== null && (
          <div
            className="text-center text-read leading-4 text-amber"
            data-ticket-refusal
            role="status"
          >
            {props.reason}
          </div>
        )}
        {props.reason === null && props.note && (
          <div className="text-center text-read leading-4 text-amber" data-ticket-note role="status">
            {props.note}
          </div>
        )}
        {!quiet && (props.reason === null || props.keepNote) && (
          <div className="w-full">
            {hint ? (
              <div
                className="text-center text-read text-fg-dim"
                data-ticket-first-hint
              >
                {hint}
              </div>
            ) : (
              <ExecNote paper={props.paper} before={props.before} />
            )}
          </div>
        )}
      </div>
      {lean && props.fees && (
        <div>
          <FeeRows {...props.fees} isBuy={props.side === "buy"} />
          <MarginRow {...props.fees} reduceOnly={props.fees.reduceOnly === true} paper={props.paper} />
          {props.figures}
        </div>
      )}
    </div>
  );
  return slot ? createPortal(body, slot) : body;
}
