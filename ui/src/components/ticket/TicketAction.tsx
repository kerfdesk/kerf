// The ticket's one action, for every order type. It is the foot of the order entry panel: it never scrolls with the form, its colour is
// the side of the order (solid emerald for a buy, solid red for a sell, never the lime), and an order that cannot be sent makes it
// really `disabled` with ONE short reason in plain sight right under it. A form (Smart Maker, Ladder, TWAP, Breakout, Iceberg) draws its
// button where it stands in the code; the portal puts it in the panel's foot.

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cx } from "../../format";
import { firstOrderHint } from "../../notices";
import { useStore } from "../../store";
import { ActionButton, ErrorLine, ExecNote } from "../ui";

/** The box in the foot of the ticket that holds the action (null: no ticket around, the action stands where the form drew it). */
export const TicketFootSlot = createContext<HTMLElement | null>(null);

export type TicketSide = "buy" | "sell";

/** The class of the button for a side: the solid colour of Buy or of Sell. */
export function sideButton(side: TicketSide): string {
  return side === "buy" ? "btn-buy" : "btn-sell";
}

export function TicketAction(props: {
  side: TicketSide;
  onClick: () => Promise<unknown>;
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
  className?: string;
  children: ReactNode;
}) {
  const slot = useContext(TicketFootSlot);
  const [answer, setAnswer] = useState("");
  // an answer is about the form as it stood: gone when the side or the reason changes
  useEffect(() => setAnswer(""), [props.side, props.reason]);
  const off = props.reason !== null || props.locked === true;
  // until the session has an order, the line under the button says what pressing it does (a form with a line of its own keeps it)
  const orders = useStore((s) => (s.state ? (s.state.exec_log_total ?? s.state.exec_log?.length ?? null) : null));
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const hint = props.firstOrder && !props.before ? firstOrderHint(props.paper, sandbox, orders) : "";
  const body = (
    <div data-ticket-action className="space-y-1">
      {/* keyed by the side: the button is the colour of its side from its first frame, never a green that fades to red */}
      <ActionButton
        key={props.side}
        id={props.id}
        className={cx(sideButton(props.side), "w-full", props.className)}
        disabled={off}
        // a lock (the Tilt Guard's) says why in its own words first: its label shows the time, its title the reason
        title={props.locked ? (props.lockReason ?? props.reason ?? undefined) : (props.reason ?? props.title)}
        onError={(message) => {
          setAnswer(message);
          props.onError?.(message);
        }}
        onClick={props.onClick}
        // the words say it is on its way; the label it replaces stays in the box (unseen) so the button keeps its size and nothing under it moves
        busyLabel={
          <span className="relative inline-grid" data-busy-label>
            <span className="invisible col-start-1 row-start-1" aria-hidden="true">
              {props.children}
            </span>
            <span className="col-start-1 row-start-1 flex items-center justify-center">Sending...</span>
          </span>
        }
      >
        {props.children}
      </ActionButton>
      {props.inlineError && answer && <ErrorLine message={answer} />}
      {/* one line, always there: the reason or where the order goes, so the button never moves when the reason comes or goes */}
      <div className="flex min-h-[16px] flex-col items-center justify-center gap-0.5" data-ticket-line>
        {props.reason !== null && (
          <div className="text-center text-read leading-4 text-amber" data-ticket-refusal role="status">
            {props.reason}
          </div>
        )}
        {(props.reason === null || props.keepNote) && (
          <div className="w-full">
            {hint ? (
              <div className="text-center text-read text-fg-dim" data-ticket-first-hint>
                {hint}
              </div>
            ) : (
              <ExecNote paper={props.paper} before={props.before} />
            )}
          </div>
        )}
      </div>
    </div>
  );
  return slot ? createPortal(body, slot) : body;
}
