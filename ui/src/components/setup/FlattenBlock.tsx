// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Risk & Execution, Safety: the Flatten Slippage Cap. FLATTEN ALL is two steps and this card says both, briefly and
// honestly. Step 1: CANCEL ALL, then reduce-only IOC closes inside a cap measured from the price at the first closing round
// (the same cap each round, or 2 % -> 5 % -> 10 %, the person's choice). Step 2: a thin book can leave a residual; the desk then
// says so in red with its size and one click (Force flatten (10% CAP), the header's ResidualAlert). The policy is the core's
// (`GET` / `POST /api/flatten/config`, `state.flatten`); this card only shows it and sends a change.

import { useEffect, useState } from "react";
import { explainError } from "../../errors";
import { post, useStore } from "../../store";
import type { FlattenConfigRequest, FlattenMode, FlattenView } from "../../types";
import { Field, NumberInput, Segmented } from "../ui";
import { Block, Note, type TabProps } from "./shared";

/** The caps a person can set, and the escalating rounds, until the core says them (an older core sends no `state.flatten`). */
const DEFAULT_RANGE = { min: 0.1, max: 10 } as const;
const DEFAULT_ROUNDS = [2, 5, 10] as const;
/** A typed cap is sent this long after the last key (and at once when the field is left). */
export const CAP_SEND_MS = 500;

/** Why a typed cap cannot be sent, or null. */
export function capProblem(text: string, min: number, max: number): string | null {
  const range = `${min} to ${max} %`;
  if (text.trim() === "") return range;
  const value = Number(text);
  return Number.isFinite(value) && value >= min && value <= max ? null : range;
}

export const escalatingLabel = (rounds: readonly number[]): string => `Escalating IOC: ${rounds.map((pct) => `${pct}%`).join(" -> ")}`;

export function FlattenBlock(props: TabProps) {
  const view: FlattenView | undefined = useStore((s) => s.state?.flatten);
  // what is typed stays as typed until the core's own value is the same
  const [typed, setTyped] = useState<string | null>(null);
  const [error, setError] = useState("");
  const min = view?.min_cap_pct ?? DEFAULT_RANGE.min;
  const max = view?.force_cap_pct ?? DEFAULT_RANGE.max;
  const rounds = view?.escalation_pct ?? DEFAULT_ROUNDS;
  const mode: FlattenMode = view?.mode ?? "capped";
  const text = typed ?? (view ? String(view.slippage_cap_pct) : "");
  const problem = typed !== null ? capProblem(typed, min, max) : null;

  const send = (body: FlattenConfigRequest) => {
    setError("");
    return post<FlattenView>("/api/flatten/config", body).then(
      () => props.onError(""),
      (failed) => {
        const message = explainError(failed);
        setError(message);
        props.onError(`Flatten Slippage Cap: ${message}`);
      },
    );
  };

  // the cap goes out a moment after the last key, once it is a number the core takes
  useEffect(() => {
    if (typed === null || !view) return;
    if (capProblem(typed, min, max) !== null || Number(typed) === view.slippage_cap_pct) return;
    const timer = setTimeout(() => void send({ slippage_cap_pct: Number(typed) }), CAP_SEND_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typed, view?.slippage_cap_pct, min, max]);
  // the core's value is on screen again once it is what was typed
  useEffect(() => {
    if (typed !== null && view && Number(typed) === view.slippage_cap_pct) setTyped(null);
  }, [typed, view?.slippage_cap_pct]); // eslint-disable-line react-hooks/exhaustive-deps

  const shownError = problem ?? (error || null);
  return (
    <Block
      id="flatten-cap"
      title="Flatten Slippage Cap"
      hint={view ? "How far FLATTEN ALL may chase the price to close a position, as a percent of the price at the press." : "Waiting for the desk: an older engine has no Flatten Slippage Cap."}
      data={{ "flatten-mode": mode }}
      detailsLabel="How FLATTEN ALL works"
      details={
        <div className="space-y-1.5" data-flatten-protocol>
          <Note>
            <span className="font-semibold text-fg">Step 1.</span> CANCEL ALL (a new panic epoch; PAUSE BOTS when the automation API is on), then reduce-only IOC closes inside the cap. The cap is measured from the price at the first round: a later round never follows a thin book down.
          </Note>
          <Note>
            <span className="font-semibold text-fg">Step 2.</span> If a thin book leaves a residual, a red alert, <span className="font-semibold text-fg">Residual position remains</span>, shows its size, with one click: Force flatten (10% cap). Nothing is sold through a cap you did not choose, and nothing is left open silently.
          </Note>
        </div>
      }
    >
      <div className="grid grid-cols-1 items-start gap-3 min-[960px]:grid-cols-[minmax(0,1fr)_132px]">
        <Field label="Close with" hint="How the cap is used">
          <Segmented<FlattenMode>
            value={mode}
            small
            options={[
              { value: "capped", label: "Capped IOC (safe)", title: `Every closing round uses the same cap (${view?.slippage_cap_pct ?? 3} % unless you change it). A book too thin to take the position inside the cap leaves a residual instead of selling through it.` },
              { value: "escalating", label: escalatingLabel(rounds), title: "Three rounds, each a wider cap, and a round goes out only while the account still shows a position. The widest round sells through a thin book." },
            ]}
            onChange={(next) => view && next !== mode && void send({ mode: next })}
          />
        </Field>
        <Field label="Cap" error={mode === "capped" ? shownError : null} hint={mode === "escalating" ? "Not used" : `${min} to ${max} %`}>
          <NumberInput
            value={text}
            suffix="%"
            step="0.1"
            disabled={!view || mode === "escalating"}
            invalid={mode === "capped" && shownError !== null}
            title={mode === "escalating" ? `Not used in the escalating mode: the rounds are ${rounds.join(" % -> ")} %` : `Flatten Slippage Cap in percent of the price at the first closing round: ${min} to ${max}`}
            onChange={(value) => {
              setTyped(value);
              setError("");
            }}
          />
        </Field>
      </div>
    </Block>
  );
}
