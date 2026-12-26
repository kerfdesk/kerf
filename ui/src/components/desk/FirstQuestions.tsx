// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The first start of the new desk (v1.3): three questions, each answered with one press, and the desk opens on the layout and the
// urgency that fit the answers (src/deskShell.ts `firstPlan`). Skip is one press too (Esc), and leaves the plain TRADING desk. Asked
// once: the answers, or that it was skipped, are kept in the settings section `desk`.

import { useEffect, useRef, useState } from "react";
import { holdKeys } from "../../topKeys";
import { createPortal } from "react-dom";
import { marketTabPref } from "../../deskPrefs";
import { applyDeskLayout } from "../../deskRun";
import { newToKerfCell } from "../../deskGuide";
import { firstPlan, firstQuestions, saveDesk, type FirstAnswers, type MarketsAnswer, type StyleAnswer } from "../../deskShell";
import { cx } from "../../format";
import { KerfMark } from "../KerfLogo";

function Choice<T extends string>(props: { name: string; question: string; value: T; options: { value: T; label: string; hint: string }[]; onChange: (value: T) => void }) {
  return (
    <div className="space-y-1.5" data-first-question={props.name} role="radiogroup" aria-label={props.question}>
      <div className="text-read font-medium text-fg">{props.question}</div>
      <div className="seg-group seg-even w-full">
        {props.options.map((option) => (
          <button key={option.value} type="button" role="radio" aria-checked={props.value === option.value} data-first-answer={option.value} title={option.hint} className={cx("seg", props.value === option.value && "seg-on")} onClick={() => props.onChange(option.value)}>
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function FirstQuestions() {
  const open = firstQuestions.use();
  const [markets, setMarkets] = useState<MarketsAnswer>("both");
  const [style, setStyle] = useState<StyleAnswer>("intraday");
  const [bots, setBots] = useState<"yes" | "no">("no");
  const done = (answers: FirstAnswers | null) => {
    firstQuestions.set(false);
    // the offer of the one-minute tour follows the questions, once (src/components/desk/Tour.tsx)
    newToKerfCell.set(true);
    const plan = firstPlan(answers);
    saveDesk({ asked: true, markets: answers?.markets ?? null, style: answers?.style ?? null, bots: answers?.bots ?? null, urgency: plan.urgency });
    if (!answers) return;
    applyDeskLayout(plan.layout);
    // the list of markets opens on what is traded
    if (answers.markets === "perps") marketTabPref.set("crypto");
    else if (answers.markets === "hip3") marketTabPref.set("hip3");
  };
  const answers: FirstAnswers = { markets, style, bots: bots === "yes" };
  const latest = useRef({ done, answers });
  latest.current = { done, answers };
  useEffect(() => {
    if (!open) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        latest.current.done(null);
      } else if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault();
        latest.current.done(latest.current.answers);
      }
    };
    return holdKeys(key);
  }, [open]);
  if (!open) return null;
  return createPortal(
    <div data-overlay data-first-questions className="modal-veil z-[60] pb-6 pt-[clamp(5vh,calc(50vh-260px),18vh)]">
      <div className="modal pop-in max-h-full w-[520px]" role="dialog" aria-modal="true" aria-label="Three questions to set up the desk">
        <div className="modal-hd">
          <KerfMark size={20} className="shrink-0" />
          <span className="modal-title kerf-says">Set up the desk</span>
          <button type="button" className="btn btn-sm ml-auto" data-first-skip title="Skip: the plain TRADING desk (Esc)" onClick={() => done(null)}>
            Skip
          </button>
        </div>
        <div className="space-y-4 px-4 py-4">
          <Choice
            name="markets"
            question="What do you trade?"
            value={markets}
            onChange={setMarkets}
            options={[
              { value: "perps", label: "Perps", hint: "Hyperliquid's own perpetuals" },
              { value: "hip3", label: "HIP-3", hint: "Builder-deployed markets: stocks, indices, commodities" },
              { value: "both", label: "Both", hint: "Perps and HIP-3 markets" },
            ]}
          />
          <Choice
            name="style"
            question="How long do you hold?"
            value={style}
            onChange={setStyle}
            options={[
              { value: "scalp", label: "Scalping", hint: "Seconds to minutes: the DOM ladder large, orders that press for the fill" },
              { value: "intraday", label: "Intraday", hint: "Minutes to hours: chart, book and order" },
              { value: "swing", label: "Swing", hint: "Hours to days: the chart large, orders that wait for the price" },
            ]}
          />
          <Choice
            name="bots"
            question="Do you run bots or scripts?"
            value={bots}
            onChange={setBots}
            options={[
              { value: "yes", label: "Yes", hint: "The AUTOMATION mode holds rules, agents, the API and MCP" },
              { value: "no", label: "No", hint: "Manual trading" },
            ]}
          />
        </div>
        <div className="modal-ft">
          <span className="mr-auto text-read text-fg-dim">All of this can be changed later. The layouts are under the Layout button.</span>
          <button type="button" className="btn btn-lime shrink-0" data-first-start onClick={() => done(answers)}>
            Open the desk
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
