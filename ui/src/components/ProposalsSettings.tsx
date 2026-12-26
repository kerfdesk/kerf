// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Feeds & MCP, under the MCP switches (v1.2.3): what an AI agent may propose and how the desk treats it. The limits (a size per proposal,
// a size per hour, how many may wait, the size above which a confirm needs two presses, how long a proposal waits when the agent names no time)
// are changed here and nowhere else: no MCP token, API token or webhook reaches them. The switch "Auto-confirm in PAPER" confirms by itself in a
// PAPER desk and is visibly out of reach in LIVE. The rules are src/proposals.ts; the core decides again whatever this page says.

import { useEffect, useRef, useState } from "react";
import { cx } from "../format";
import {
  OPTIONAL_LIMITS,
  RANGES,
  autoConfirmState,
  autoSends,
  autoWords,
  limitHelp,
  limitProblem,
  modeOf,
  proposalsOffReason,
  type LimitKey,
  proposalRefusalSaid,
} from "../proposals";
import { configureMcp } from "../mcpStore";
import { saveProposalSettings, useProposals } from "../proposalsStore";
import { post, useStore } from "../store";
import { toast, toastError } from "../toast";
import type { McpView, ProposalSettings } from "../types";
import { botsApi } from "../botsDeskApi";
import { SwitchRow } from "./automation/parts";
import { MoreSettings } from "./page/fold";
import { PagePanel } from "./page/parts";
import { Select } from "./Select";
import { Block, StateWord, Switch } from "./setup/shared";
import { useAmountField } from "./ui";

function LimitField(props: {
  id: LimitKey;
  label: string;
  hint: string;
  value: number;
  unit: string;
  isDefault?: boolean;
  settings: ProposalSettings;
  onSave: (id: LimitKey, value: number | null) => Promise<void>;
  /** the page AI assistant: a line with the name at the left and the field at the right; the hint is its tooltip */
  row?: boolean;
}) {
  // an optional limit at 0 (or none) is no limit: its field is empty
  const optional = OPTIONAL_LIMITS.includes(props.id);
  const shown = (value: number | null | undefined) =>
    optional && !value ? "" : String(value ?? "");
  const [text, setText] = useState(shown(props.value));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // a ref, not the state: Enter saves, and the field being switched off for the save makes the browser blur it a moment later, which would
  // save the same text again before the desk's answer has made it the held value. One change, one request.
  const sending = useRef(false);
  // what the desk holds (a save, another window) is the new starting point
  useEffect(() => {
    setText(shown(props.value));
    setError("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    if (text.trim() === shown(props.value)) return;
    const problem = limitProblem(props.id, text, props.settings);
    if (problem) {
      setError(problem);
      return;
    }
    send(
      optional && (text.trim() === "" || Number(text.trim()) === 0)
        ? null
        : Number(text.trim()),
    );
  };
  const range = RANGES[props.id];
  // a limit in dollars is a size of the person's: dots in share mode while the field is not being typed in
  const field = useAmountField(text);
  const input = (
    <input
      className={cx("field", props.row && range.unit && "pr-6", error && "field-bad")}
      inputMode="decimal"
      value={text}
      disabled={busy}
      aria-label={props.label}
      aria-invalid={error ? true : undefined}
      placeholder={optional ? "no limit" : undefined}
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
          setText(shown(props.value));
          setError("");
        }
      }}
    />
  );
  const toDefault = !props.isDefault && props.id === "double_confirm_usd" && (
    <button
      type="button"
      className="link-btn"
      data-proposal-limit-default
      onClick={() => send(null)}
    >
      Use the default
    </button>
  );
  if (props.row)
    return (
      <div
        className="border-t border-line px-4 py-2.5 first:border-t-0"
        data-proposal-limit={props.id}
      >
        <label
          className="flex items-center gap-3"
          title={`${limitHelp(props.id)}${optional ? " Empty: no limit." : ""}`}
        >
          <span className="min-w-0 flex-1 text-value text-fg">{props.label}</span>
          <span className="relative w-[112px] shrink-0">
            {input}
            {range.unit && (
              <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-read text-fg-faint">
                {range.unit}
              </span>
            )}
          </span>
        </label>
        {error && (
          <p className="mt-1 text-read text-ask-soft" data-proposal-limit-error>
            {error}
          </p>
        )}
        {toDefault && (
          <div className="mt-1 text-read text-fg-faint" data-proposal-limit-own>
            <p>Your own limit; half of one proposal is the default.</p>
            <div className="mt-2.5 flex">{toDefault}</div>
          </div>
        )}
      </div>
    );
  return (
    <label
      className="block min-w-0"
      data-proposal-limit={props.id}
      title={limitHelp(props.id)}
    >
      <span className="mb-1 block">
        <span className="label">
          {props.label}
          {range.unit ? ` (${range.unit})` : ""}
        </span>
      </span>
      <span className="block">
        {input}
      </span>
      {/* the hint under the field, whole (window audit 19.12: beside the label it was cut off) */}
      {error ? (
        <span
          className="mt-1 block whitespace-normal text-read text-ask-soft"
          data-proposal-limit-error
        >
          {error}
        </span>
      ) : (
        <span
          className="mt-1 block whitespace-normal text-read text-fg-faint"
          data-proposal-limit-hint
        >
          {props.hint}
          {optional ? " · empty: no limit" : ""}
        </span>
      )}
      {props.id === "double_confirm_usd" && (
        <span className="mt-1 flex items-center gap-2 text-read text-fg-faint">
          {props.isDefault ? "Half the limit per proposal." : "Your own limit."}
          {toDefault}
        </span>
      )}
    </label>
  );
}

/** One firewall for bots and AI agents: a bot whose limits judge every proposal before it is queued. */
function AgentFirewall(props: { chosen: number | null; card?: boolean; /** Auto-confirm is on: nothing waits for a Confirm */ auto?: boolean }) {
  const [bots, setBots] = useState<{ id: number; name: string }[] | null>(null);
  useEffect(() => {
    let live = true;
    botsApi
      .state()
      .then(
        (s) => live && setBots(s.bots.map((b) => ({ id: b.id, name: b.name }))),
      )
      .catch(() => live && setBots([]));
    return () => {
      live = false;
    };
  }, []);
  const options = [
    { value: "", label: "None: the limits above only" },
    ...(bots ?? []).map((b) => ({
      value: String(b.id),
      label: `${b.name} (#${b.id})`,
    })),
  ];
  const choose = (value: string) =>
    void saveProposalSettings({ agent_bot: value ? Number(value) : null })
      .then(() =>
        toast(
          value
            ? "Proposals now meet that bot's limits before the queue"
            : "Proposals meet the limits above only",
          "ok",
        ),
      )
      .catch((error) => toastError("Not changed", error));
  if (props.card) {
    return (
      <div className="border-t border-line pt-3" data-proposal-agent-bot>
        <div className="text-value font-semibold text-fg">Limits of a bot</div>
        <p className="mb-2 mt-0.5 text-read text-fg-faint">
          Each proposal meets the chosen bot's limits (its largest order,
          markets, position, total, hours) before it is queued, as that bot's
          order would. A refusal names the rule.
          {props.auto ? "" : " You still confirm each order."}
        </p>
        <Select
          size="sm"
          className="w-full"
          label="Limits of a bot"
          title="The bot whose limits each proposal meets before it is queued; None: only the proposal limits above"
          value={props.chosen === null ? "" : String(props.chosen)}
          options={options}
          onChange={choose}
          disabled={bots === null}
          data={{ "agent-bot": "" }}
        />
      </div>
    );
  }
  return (
    <div
      className="flex flex-wrap items-center gap-3 border-t border-line pt-3"
      data-proposal-agent-bot
    >
      <div className="min-w-0 flex-1">
        <span className="text-value font-semibold text-fg-strong">
          Limits of a bot
        </span>
        <p className="mt-0.5 text-fg-dim">
          Each proposal meets the chosen bot's limits (its largest order,
          markets, position, total, hours) before it is queued, as that bot's
          order would. A refusal names the rule. You still confirm each order.
        </p>
      </div>
      <Select
        size="sm"
        className="w-auto"
        label="Limits of a bot"
        title="The bot whose limits each proposal meets before it is queued; None: only the proposal limits above"
        value={props.chosen === null ? "" : String(props.chosen)}
        options={options}
        onChange={choose}
        disabled={bots === null}
        data={{ "agent-bot": "" }}
      />
    </div>
  );
}

export function ProposalsSettings(props: {
  mcp: McpView | null;
  sandbox: boolean;
  /** "card": the card of the Automation page (Agent), on the shared parts; "setup" (the default): the block of Setup */
  layout?: "setup" | "card";
}) {
  const view = useProposals(0);
  const hello = useStore((s) => s.hello);
  const selected = useStore((s) => s.state?.selected.coin);
  const [sending, setSending] = useState(false);
  const feed = view.feed;
  const settings = feed?.settings;
  const mode = modeOf(feed, hello?.exec_mode);
  const auto = autoConfirmState(feed, hello?.exec_mode);
  const sends = autoSends(feed, hello?.exec_mode);
  const off = props.sandbox ? null : proposalsOffReason(props.mcp);

  const save = async (id: LimitKey, value: number | null) => {
    await saveProposalSettings({ [id]: value } as Partial<ProposalSettings>);
    toast("Proposal limits saved", "ok");
  };
  const setAuto = (on: boolean) => {
    saveProposalSettings({ auto_confirm_paper: on })
      .then(() =>
        toast(
          on
            ? "Auto-confirm in Paper is on: proposals are confirmed at once while this desk is Paper"
            : "Auto-confirm in Paper is off: every proposal waits for you",
          on ? "warn" : "ok",
        ),
      )
      .catch((error) => toastError("Auto-confirm not changed", error));
  };
  const test = () => {
    setSending(true);
    post("/api/proposals/simulate", { coin: selected })
      .catch((error) => {
        const said = proposalRefusalSaid(error);
        if (said) toast(`Test proposal not sent: ${said}`, "error");
        else toastError("Test proposal not sent", error);
      })
      .finally(() => setSending(false));
  };

  if (props.layout === "card") {
    const bot = settings?.agent_bot ?? null;
    return (
      <div data-proposals-settings={mode ?? "unknown"}>
        <PagePanel
          title="Limits for its proposals"
          sub="optional"
          flush
          data={{ "data-kit-card": "proposal-limits" }}
        >
          {!settings ? (
            <p className="p-4 text-value text-fg-dim" data-proposals-old>
              This desk is older than agent proposals: it has no proposal queue
              and no limits to set.
            </p>
          ) : (
            <>
              <div data-proposal-limits>
                <LimitField
                  row
                  id="max_usd_per_proposal"
                  label="One proposal, at most"
                  hint=""
                  value={settings.max_usd_per_proposal}
                  unit="$"
                  settings={settings}
                  onSave={save}
                />
                <LimitField
                  row
                  id="max_usd_per_hour"
                  label="In an hour, at most"
                  hint=""
                  value={settings.max_usd_per_hour}
                  unit="$"
                  settings={settings}
                  onSave={save}
                />
                <LimitField
                  row
                  id="double_confirm_usd"
                  label="Ask me twice above"
                  hint=""
                  value={settings.double_confirm_usd}
                  unit="$"
                  isDefault={settings.double_confirm_is_default}
                  settings={settings}
                  onSave={save}
                />
              </div>
              <div className="border-t border-line p-3">
                <MoreSettings
                  id="ai-more"
                  now={[
                    `waits ${settings.ttl_default_s ?? feed?.ttl?.default_s ?? 45} s`,
                    `Auto-confirm ${auto.active ? "on" : "off"}`,
                    ...(bot === null ? [] : [`limits of bot #${bot}`]),
                  ]}
                >
                  <div className="-mx-3 -my-1">
                    <LimitField
                      row
                      id="ttl_default_s"
                      label="A proposal waits for you"
                      hint=""
                      value={
                        settings.ttl_default_s ?? feed?.ttl?.default_s ?? 45
                      }
                      unit="s"
                      settings={settings}
                      onSave={save}
                    />
                    <LimitField
                      row
                      id="max_pending"
                      label="Waiting at once, at most"
                      hint=""
                      value={settings.max_pending}
                      unit=""
                      settings={settings}
                      onSave={save}
                    />
                    <SwitchRow
                      className="!items-start px-4"
                      name={
                        <span className="flex flex-wrap items-center gap-2">
                          Auto-confirm in Paper
                          {auto.locked && (
                            <span
                              className="font-normal text-fg-faint"
                              data-proposal-never-live
                            >
                              Never in Live
                            </span>
                          )}
                        </span>
                      }
                      note={
                        <span
                          className={cx(sends && "text-amber")}
                          data-proposal-auto-note
                        >
                          {sends ? autoWords(sends) : auto.note}
                        </span>
                      }
                      checked={auto.on}
                      disabled={auto.locked}
                      onChange={setAuto}
                      label="Auto-confirm in Paper"
                      title={
                        auto.locked
                          ? "Never in Live: this desk is Live, so nothing is confirmed by itself"
                          : undefined
                      }
                      attrs={{
                        "data-proposal-auto": "",
                        "data-locked": auto.locked ? "1" : "0",
                        "data-on": auto.on ? "1" : "0",
                      }}
                    />
                    <div className="px-4 py-2">
                      <AgentFirewall card chosen={bot} auto={sends !== null} />
                    </div>
                    {props.mcp?.propose_look !== undefined && (
                      <SwitchRow
                        className="!items-start px-4"
                        name="May propose themes and layouts"
                        note={
                          <span data-proposal-look-note>
                            {props.mcp.propose_look
                              ? "On: it may also propose a look for the desk. You preview it and apply or reject it; Auto-confirm never applies one."
                              : "Off: it may propose orders but not a theme or a layout."}
                          </span>
                        }
                        checked={props.mcp.propose_look}
                        onChange={(propose_look) =>
                          void configureMcp({ propose_look }).catch((error) =>
                            toastError("Not changed", error),
                          )
                        }
                        label="May propose themes and layouts"
                        attrs={{
                          "data-proposal-look": "",
                          "data-on": props.mcp.propose_look ? "1" : "0",
                        }}
                      />
                    )}
                  </div>
                </MoreSettings>
              </div>
            </>
          )}
        </PagePanel>
      </div>
    );
  }

  return (
    <Block
      id="agent-proposals"
      title="Agent proposals"
      hint="An agent can only propose: you confirm each order on this page, and it expires if you do not."
      aside={
        <StateWord
          on={off === null && settings !== undefined}
          warn={off !== null}
        >
          {settings === undefined
            ? "Not available"
            : off === null
              ? "Can propose"
              : "Off"}
        </StateWord>
      }
      data={{ "proposals-settings": mode ?? "unknown" }}
      advanced={
        !settings ? (
        <p className="text-read text-fg-dim" data-proposals-old>
          This desk is older than agent proposals: it has no proposal queue and
          no limits to set.
        </p>
      ) : (
        <div className="space-y-3 text-read text-fg-dim">
          {off && (
            <p
              className="rounded-ctl border border-amber/40 bg-amber/10 px-3 py-2 font-semibold text-amber"
              data-proposals-off
            >
              Proposals are off. {off}
            </p>
          )}
          {props.sandbox && (
            <div
              className="flex flex-wrap items-center gap-3 rounded-ctl inset px-3 py-2"
              data-proposals-sandbox
            >
              <span className="min-w-0 flex-1 text-fg-dim">
                A test agent stands in for MCP here. Send a test proposal to see
                the notice and the PROPOSALS tab.
              </span>
              <button
                type="button"
                className="btn btn-strong"
                disabled={sending}
                data-proposals-test
                title="The simulated agent of this sandbox proposes one $20 order on the selected market, so you can see the notice, the Confirm and Reject buttons and the PROPOSALS tab. Nothing is sent anywhere."
                onClick={test}
              >
                Send a test proposal
              </button>
            </div>
          )}
          <div
            className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
            data-proposal-limits
          >
            <LimitField
              id="max_usd_per_proposal"
              label="Most per proposal"
              hint="Larger ones are refused, closes excepted"
              value={settings.max_usd_per_proposal}
              unit="$"
              settings={settings}
              onSave={save}
            />
            <LimitField
              id="max_usd_per_hour"
              label="Most per hour"
              hint="Rolling hour, rejected ones and closes not counted"
              value={settings.max_usd_per_hour}
              unit="$"
              settings={settings}
              onSave={save}
            />
            <LimitField
              id="max_pending"
              label="Most waiting"
              hint="At once"
              value={settings.max_pending}
              unit=""
              settings={settings}
              onSave={save}
            />
            <LimitField
              id="double_confirm_usd"
              label="Two presses above"
              hint="A confirm needs two presses"
              value={settings.double_confirm_usd}
              unit="$"
              isDefault={settings.double_confirm_is_default}
              settings={settings}
              onSave={save}
            />
            <LimitField
              id="ttl_default_s"
              label="Waits for you"
              hint="When the agent names no time"
              value={settings.ttl_default_s ?? feed?.ttl?.default_s ?? 45}
              unit="s"
              settings={settings}
              onSave={save}
            />
          </div>
          <AgentFirewall chosen={settings.agent_bot ?? null} />
          <div
            className="flex flex-wrap items-center gap-3 border-t border-line pt-3"
            data-proposal-auto
            data-locked={auto.locked ? "1" : "0"}
            data-on={auto.on ? "1" : "0"}
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-value font-semibold text-fg-strong">
                  Auto-confirm in Paper
                </span>
                {auto.locked && (
                  <span
                    className="chip border-line-strong text-fg-dim"
                    data-proposal-never-live
                  >
                    Never in Live
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-fg-dim" data-proposal-auto-note>
                {auto.note}
              </p>
            </div>
            <Switch
              checked={auto.on}
              disabled={auto.locked}
              onChange={setAuto}
              label="Auto-confirm in Paper"
              title={
                auto.locked
                  ? "Never in Live: this desk is Live, so nothing is confirmed by itself"
                  : undefined
              }
            />
          </div>
          {props.mcp?.propose_look !== undefined && (
            <div
              className="flex flex-wrap items-center gap-3 border-t border-line pt-3"
              data-proposal-look
              data-on={props.mcp.propose_look ? "1" : "0"}
            >
              <div className="min-w-0 flex-1">
                <span className="text-value font-semibold text-fg-strong">
                  May propose themes and layouts
                </span>
                <p className="mt-0.5 text-fg-dim" data-proposal-look-note>
                  {props.mcp.propose_look
                    ? "On: an agent that may propose may also propose a look for the desk (propose_theme, propose_layout). You preview it and apply or reject it; auto-confirm never applies one, and neither is an order."
                    : "Off: an agent may propose orders but not a theme or a layout."}
                </p>
              </div>
              <Switch
                checked={props.mcp.propose_look}
                onChange={(propose_look) =>
                  void configureMcp({ propose_look }).catch((error) =>
                    toastError("Not changed", error),
                  )
                }
                label="May propose themes and layouts"
              />
            </div>
          )}
        </div>
        )
      }
    />
  );
}
