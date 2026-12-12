// Setup, Feeds & MCP, under the MCP switches (v1.2.3): what an AI agent may propose and how the desk treats it. The limits (a size per proposal,
// a size per hour, how many may wait, the size above which a confirm needs two presses, how long a proposal waits when the agent names no time)
// are changed here and nowhere else: no MCP token, API token or webhook reaches them. The switch "Auto-confirm in PAPER" confirms by itself in a
// PAPER desk and is visibly out of reach in LIVE. The rules are src/proposals.ts; the core decides again whatever this page says.

import { useEffect, useRef, useState } from "react";
import { cx } from "../format";
import { RANGES, autoConfirmState, limitHelp, limitProblem, modeOf, proposalsOffReason, type LimitKey } from "../proposals";
import { configureMcp } from "../mcpStore";
import { saveProposalSettings, useProposals } from "../proposalsStore";
import { post, useStore } from "../store";
import { toast, toastError } from "../toast";
import type { McpView, ProposalSettings } from "../types";
import { Block, StateWord, Switch } from "./setup/shared";
import { useAmountField } from "./ui";

function LimitField(props: { id: LimitKey; label: string; hint: string; value: number; unit: string; isDefault?: boolean; settings: ProposalSettings; onSave: (id: LimitKey, value: number | null) => Promise<void> }) {
  const [text, setText] = useState(String(props.value));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // a ref, not the state: Enter saves, and the field being switched off for the save makes the browser blur it a moment later, which would
  // save the same text again before the desk's answer has made it the held value. One change, one request.
  const sending = useRef(false);
  // what the desk holds (a save, another window) is the new starting point
  useEffect(() => {
    setText(String(props.value));
    setError("");
  }, [props.value]);
  const send = (value: number | null) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    props
      .onSave(props.id, value)
      .catch((e: Error) => setError(e.message))
      .finally(() => {
        sending.current = false;
        setBusy(false);
      });
  };
  const commit = () => {
    if (text.trim() === String(props.value)) return;
    const problem = limitProblem(props.id, text, props.settings);
    if (problem) {
      setError(problem);
      return;
    }
    send(Number(text.trim()));
  };
  const range = RANGES[props.id];
  // a limit in dollars is a size of the person's: dots in share mode while the field is not being typed in
  const field = useAmountField(text);
  return (
    <label className="block min-w-0" data-proposal-limit={props.id} title={limitHelp(props.id)}>
      <span className="mb-1 flex items-baseline justify-between gap-2">
        <span className="label">
          {props.label}
          {range.unit ? ` (${range.unit})` : ""}
        </span>
        {error ? (
          <span className="truncate text-read text-ask-soft" title={error} data-proposal-limit-error>
            {error}
          </span>
        ) : (
          <span className="truncate text-read text-fg-faint" title={props.hint}>
            {props.hint}
          </span>
        )}
      </span>
      <span className="block">
        <input
          className={cx("field", error && "field-bad")}
          inputMode="decimal"
          value={text}
          disabled={busy}
          aria-label={props.label}
          aria-invalid={error ? true : undefined}
          data-proposal-limit-input={props.id}
          {...(range.unit === "$" ? field : {})}
          onChange={(event) => {
            setText(event.target.value);
            setError("");
          }}
          onBlur={(event) => {
            field.onBlur?.(event);
            commit();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
            if (event.key === "Escape") {
              setText(String(props.value));
              setError("");
            }
          }}
        />
      </span>
      {props.id === "double_confirm_usd" && (
        <span className="mt-1 flex items-center gap-2 text-read text-fg-faint">
          {props.isDefault ? "Half the limit per proposal." : "Your own limit."}
          {!props.isDefault && (
            <button type="button" className="rounded-ctl text-fg-dim underline decoration-line-strong underline-offset-2 hover:text-fg" data-proposal-limit-default onClick={() => send(null)}>
              Use the default
            </button>
          )}
        </span>
      )}
    </label>
  );
}

export function ProposalsSettings(props: { mcp: McpView | null; sandbox: boolean }) {
  const view = useProposals(0);
  const hello = useStore((s) => s.hello);
  const selected = useStore((s) => s.state?.selected.coin);
  const [sending, setSending] = useState(false);
  const feed = view.feed;
  const settings = feed?.settings;
  const mode = modeOf(feed, hello?.exec_mode);
  const auto = autoConfirmState(feed, hello?.exec_mode);
  const off = props.sandbox ? null : proposalsOffReason(props.mcp);

  const save = async (id: LimitKey, value: number | null) => {
    await saveProposalSettings({ [id]: value } as Partial<ProposalSettings>);
    toast("Proposal limits saved", "ok");
  };
  const setAuto = (on: boolean) => {
    saveProposalSettings({ auto_confirm_paper: on })
      .then(() => toast(on ? "Auto-confirm in PAPER is on: proposals are confirmed at once while this desk is PAPER" : "Auto-confirm in PAPER is off: every proposal waits for you", on ? "warn" : "ok"))
      .catch((error) => toastError("Auto-confirm not changed", error));
  };
  const test = () => {
    setSending(true);
    post("/api/proposals/simulate", { coin: selected })
      .catch((error) => toastError("Test proposal not sent", error))
      .finally(() => setSending(false));
  };

  return (
    <Block
      id="agent-proposals"
      title="Agent proposals"
      stripe={auto.active ? "amber" : undefined}
      hint="An agent can only propose: you confirm each order on this page, and it expires if you do not."
      aside={<StateWord on={off === null && settings !== undefined} warn={off !== null}>{settings === undefined ? "Not available" : off === null ? "Can propose" : "Off"}</StateWord>}
      data={{ "proposals-settings": mode ?? "unknown" }}
    >
      {!settings ? (
        <p className="text-fg-dim" data-proposals-old>
          This desk is older than agent proposals: it has no proposal queue and no limits to set.
        </p>
      ) : (
        <>
          {off && (
            <p className="rounded-ctl border border-amber/40 bg-amber/10 px-3 py-2 font-semibold text-amber" data-proposals-off>
              Proposals are off. {off}
            </p>
          )}
          {props.sandbox && (
            <div className="flex flex-wrap items-center gap-3 rounded-ctl border border-line-strong bg-input px-3 py-2" data-proposals-sandbox>
              <span className="min-w-0 flex-1 text-fg-dim">A test agent stands in for MCP here. Send a test proposal to see the notice and the PROPOSALS tab.</span>
              <button type="button" className="btn btn-strong" disabled={sending} data-proposals-test title="The simulated agent of this sandbox proposes one $20 order on the selected market, so you can see the notice, the Confirm and Reject buttons and the PROPOSALS tab. Nothing is sent anywhere." onClick={test}>
                Send a test proposal
              </button>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" data-proposal-limits>
            <LimitField id="max_usd_per_proposal" label="Most per proposal" hint="Larger ones are refused, closes excepted" value={settings.max_usd_per_proposal} unit="$" settings={settings} onSave={save} />
            <LimitField id="max_usd_per_hour" label="Most per hour" hint="Rolling hour, rejected ones and closes not counted" value={settings.max_usd_per_hour} unit="$" settings={settings} onSave={save} />
            <LimitField id="max_pending" label="Most waiting" hint="At once" value={settings.max_pending} unit="" settings={settings} onSave={save} />
            <LimitField id="double_confirm_usd" label="Two presses above" hint="A confirm needs two presses" value={settings.double_confirm_usd} unit="$" isDefault={settings.double_confirm_is_default} settings={settings} onSave={save} />
            <LimitField id="ttl_default_s" label="Waits for you" hint="When the agent names no time" value={settings.ttl_default_s ?? feed?.ttl?.default_s ?? 45} unit="s" settings={settings} onSave={save} />
          </div>
          <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3" data-proposal-auto data-locked={auto.locked ? "1" : "0"} data-on={auto.on ? "1" : "0"}>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-value font-semibold text-fg-strong">Auto-confirm in PAPER</span>
                {auto.locked && (
                  <span className="chip border-line-strong text-fg-dim" data-proposal-never-live>
                    Never in LIVE
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-fg-dim" data-proposal-auto-note>
                {auto.note}
              </p>
            </div>
            <Switch checked={auto.on} disabled={auto.locked} onChange={setAuto} label="Auto-confirm in PAPER" title={auto.locked ? "Never in LIVE: this desk is LIVE, so nothing is confirmed by itself" : undefined} />
          </div>
          {props.mcp?.propose_look !== undefined && (
            <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3" data-proposal-look data-on={props.mcp.propose_look ? "1" : "0"}>
              <div className="min-w-0 flex-1">
                <span className="text-value font-semibold text-fg-strong">May propose themes and layouts</span>
                <p className="mt-0.5 text-fg-dim" data-proposal-look-note>
                  {props.mcp.propose_look
                    ? "On: an agent that may propose may also propose a look for the desk (propose_theme, propose_layout). You preview it and apply or reject it; auto-confirm never applies one, and neither is an order."
                    : "Off: an agent may propose orders but not a theme or a layout."}
                </p>
              </div>
              <Switch checked={props.mcp.propose_look} onChange={(propose_look) => void configureMcp({ propose_look }).catch((error) => toastError("Not changed", error))} label="May propose themes and layouts" />
            </div>
          )}
        </>
      )}
    </Block>
  );
}
