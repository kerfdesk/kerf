// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Strategies in the SCRIPTS tab: the dialog that starts one (market, modes, size and the three
// limits it must have) and the list of those the desk runs, with their P&L, position, last bar and
// actions, and the buttons that stop them.

import { deskMoved } from "../askedOn";
import { placementOfTask } from "../placement";
import { PlacementBadge } from "./PlacementBadge";
import { useEffect, useMemo, useRef, useState } from "react";
import { intervalOptions } from "../keyTitles";
import { cx, fmtClock, fmtSignedUsd } from "../format";
import { activeChartCell, chartInfoCell, editorCell, loadStrategies, runCell, runTarget, sideCell, startStrategy, stopStrategy, strategiesCell } from "../scriptStore";
import { ENTRY_MODES, EXIT_MODES, MAX_STRATEGIES, MODES, PROPOSE_ENTRY, PROPOSE_EXIT, PROPOSE_SEMANTICS, STRATEGY_SEMANTICS, emptyStrategyForm, formProblems, modeBadge, modeMeaning, modePatch, proposeBlock, positionText, proposeWarning, runningCount, sortStrategies, startBody, startWarning, statusTone, strategyProblem, type StrategyForm, statusWord, stopOffered } from "../scriptStrategy";
import type { ScriptOutput, StrategyView } from "../scriptTypes";
import { deskNow, deskShown, useDeskShown, useStore } from "../store";
import { toast } from "../toast";
import { MiniSeg } from "./ChartDock";
import { useOnPage } from "./page/parts";
import { ConfirmButton, EmptyState, ErrorLine, Field, Modal, NumberInput, Segmented } from "./ui";
import { Select } from "./Select";

function StartDialog(props: { form: StrategyForm; onClose: () => void; source: string; inputs: Record<string, number>; onStarted?: () => void; /** why this script cannot propose (scriptStrategy.ts `proposeBlock`): Propose is off and says so */ block?: string | null }) {
  const [form, setForm] = useState(props.form);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const markets = useStore((s) => s.markets);
  const live = useStore((s) => s.hello?.exec_mode === "live");
  const sandbox = useStore((s) => s.hello?.sandbox === true);
  const strategies = strategiesCell.use().items;
  const options = useMemo(() => {
    const list = [...markets].sort((a, b) => b.volume - a.volume).slice(0, 120);
    if (form.coin && !list.some((market) => market.coin === form.coin)) {
      const own = markets.find((market) => market.coin === form.coin);
      if (own) list.push(own);
    }
    return list;
  }, [markets, form.coin]);
  // a field says what is wrong with it once it has been touched: an empty one only says what it needs
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const set = (patch: Partial<StrategyForm>) => {
    // what the last press was refused for is about the form as it was: a change takes it away (it stood under a form it no longer described)
    setError("");
    setForm({ ...form, ...patch });
    setTouched({ ...touched, ...Object.fromEntries(Object.keys(patch).map((key) => [key, true])) });
  };
  const all = formProblems(form, strategies);
  const problems = Object.fromEntries(Object.entries(all).map(([key, value]) => [key, touched[key] || key === "coin" ? value : null])) as typeof all;
  const problem = strategyProblem(form, strategies);
  const proposing = form.mode === "propose";
  // a script that cannot propose: the choice stays in its place, dimmed, and says why
  const modeOptions = props.block ? MODES.map((mode) => (mode.value === "propose" ? { ...mode, disabled: true, title: props.block ?? mode.title } : mode)) : MODES;
  // a proposal can be a Smart Maker entry and a Chase Exit: the other choices stay in place, dimmed, and say why
  const entryOptions = ENTRY_MODES.map((mode) => (proposing && mode.value !== PROPOSE_ENTRY ? { ...mode, disabled: true, title: "A proposal is a Smart Maker, a post-only limit or a Chase Exit: this entry cannot be one. Use Trade mode for it." } : mode));
  const exitOptions = EXIT_MODES.map((mode) => (proposing ? (mode.value === PROPOSE_EXIT ? { ...mode, title: "proposed as a Chase Exit: a reduce-only passive close of the whole position that never goes to market" } : { ...mode, disabled: true, title: "FLATTEN closes at market, which a proposal cannot ask for. Use Trade mode for it." }) : mode));

  // the size and the limits were filled in for this desk: when it goes to another mode or account the dialog is over, as every question that holds an
  // order is (src/askedOn.ts); a start that is on its way is not touched
  const [askedOn] = useState(deskShown);
  const onDesk = useDeskShown();
  const flying = useRef(false);
  const over = () => {
    const why = flying.current ? null : deskMoved(askedOn, deskNow());
    if (why === null) return false;
    toast(`${proposing ? "Let it propose orders" : "Run as strategy"}: ${why}`, "warn");
    props.onClose();
    return true;
  };
  useEffect(() => {
    over();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onDesk]);

  const start = async () => {
    const body = startBody(form, props.source, props.inputs, strategies);
    if (!body || flying.current || over()) return;
    flying.current = true;
    setBusy(true);
    setError("");
    try {
      await startStrategy(body);
      toast(`Strategy ${body.name} started on ${body.coin}`, "ok", "Strategies");
      sideCell.set("strategies");
      props.onStarted?.();
      props.onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
      flying.current = false;
      over();
    }
  };

  return (
    <Modal
      title={proposing ? "Let it propose orders" : "Run as strategy"}
      width={480}
      busy={busy}
      onClose={props.onClose}
      data={{ "strategy-dialog": "" }}
      footer={
        <>
          {problem && <span className="mr-auto truncate text-read text-fg-faint">{problem}</span>}
          <button type="button" className="btn" disabled={busy} onClick={props.onClose}>
            Cancel
          </button>
          <button type="button" className={cx("btn", live && !proposing ? "btn-ask" : "btn-lime")} disabled={busy || problem !== null} onClick={() => void start()} data-strategy-start>
            {live ? (proposing ? "Start: proposes orders" : "Start: places real orders") : "Start strategy"}
          </button>
        </>
      }
    >
      <div className="space-y-2.5">
          <ul className="list-disc space-y-0.5 pl-4 text-read leading-relaxed text-fg-faint">
            {(proposing ? PROPOSE_SEMANTICS : STRATEGY_SEMANTICS).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <div className="grid grid-cols-2 gap-x-3 gap-y-2">
            <Field label="Name" error={problems.name}>
              <input className="field" value={form.name} maxLength={48} onChange={(event) => set({ name: event.target.value })} aria-label="Name of the strategy" />
            </Field>
            <Field label="Market" error={problems.coin}>
              <Select value={form.coin} label="Market of the strategy" options={options.map((market) => ({ value: market.coin, label: market.name || market.coin }))} onChange={(coin) => set({ coin })} />
            </Field>
            <div>
              <span className="label">Timeframe</span>
              {/* the row is as wide as its column and its buttons share it: with the sixth, 1d, the row at its own width ran 4 px into Order size */}
              <div className="mt-1 [&>.seg-group]:w-full [&>.seg-group]:auto-cols-fr [&_.seg]:px-0" data-strategy-timeframe>
                <MiniSeg value={form.interval} onChange={(interval) => set({ interval })} options={intervalOptions()} />
              </div>
            </div>
            <Field label="Order size" hint="Empty: the script's order_usd." error={problems.orderUsd}>
              <NumberInput value={form.orderUsd} onChange={(orderUsd) => set({ orderUsd })} suffix="$" placeholder="script's" invalid={problems.orderUsd !== null} />
            </Field>
            <div className="col-span-2" data-strategy-mode-control>
              <span className="label">Mode</span>
              <Segmented small className="mt-1" label="Mode of the strategy" value={form.mode} onChange={(mode) => set(modePatch(mode))} options={modeOptions} />
              <p className="mt-1 text-read leading-snug text-fg-faint" data-strategy-mode-meaning>
                {modeMeaning(form.mode)}
              </p>
              {props.block && (
                <p className="mt-1 text-read leading-snug text-fg-faint" data-strategy-propose-off>
                  Propose is off. {props.block}
                </p>
              )}
            </div>
            <div className="col-span-2 grid grid-cols-[3fr_2fr] gap-x-3">
              <div>
                <span className="label">Enter with</span>
                <Segmented small className="mt-1" value={form.entry} onChange={(entry) => set({ entry })} options={entryOptions} />
              </div>
              <div>
                <span className="label">Leave with</span>
                <Segmented small className="mt-1" value={form.exit} onChange={(exit) => set({ exit })} options={exitOptions} />
              </div>
            </div>
          </div>
          <div className="rounded-ctl border border-line bg-ink-900 p-2">
            <div className="label pb-1">The three limits (all are needed)</div>
            <div className="grid grid-cols-3 gap-2">
              <Field label="Max notional" error={problems.maxNotional} title="the most it may hold, in USD (max_notional_usd: $10 to $1,000,000)">
                <NumberInput value={form.maxNotional} onChange={(maxNotional) => set({ maxNotional })} suffix="$" placeholder="10 to 1M" invalid={problems.maxNotional !== null} />
              </Field>
              <Field label="Trades / hour" error={problems.maxTrades} title={proposing ? "at most this many proposals, entries and exits, in an hour (max_trades_per_hour: 1 to 60)" : "at most this many entries and exits in an hour (max_trades_per_hour: 1 to 60)"}>
                <NumberInput value={form.maxTrades} onChange={(maxTrades) => set({ maxTrades })} step="1" placeholder="1 to 60" invalid={problems.maxTrades !== null} />
              </Field>
              <Field label="Kill at loss" error={problems.kill} title={proposing ? "when its P&L is this far below its best, it stops and proposes closing the position (kill_on_drawdown_usd: above $0)" : "when its P&L is this far below its best, it flattens and stops (kill_on_drawdown_usd: above $0)"}>
                <NumberInput value={form.kill} onChange={(kill) => set({ kill })} suffix="$" placeholder="above 0" invalid={problems.kill !== null} />
              </Field>
            </div>
          </div>
          <p className={cx("text-read leading-relaxed", live && !proposing ? "font-semibold text-amber" : "text-fg-dim")} data-strategy-warning>
            {proposing
              ? sandbox && !live
                ? "This is the sandbox: its proposals wait in PROPOSALS on the simulated desk, and confirming one starts an order on the simulated market."
                : proposeWarning(live)
              : live || !sandbox
                ? startWarning(live)
                : "This is the sandbox: the strategy trades on the simulated market with simulated fills. On the desk in LIVE mode it places real orders."}
          </p>
          <ErrorLine message={error} />
        </div>
    </Modal>
  );
}

/** The editor's "Run as strategy…" button and its dialog. */
export function StrategyStart(props: { disabled: boolean; source: string; output: ScriptOutput | null; /** the page Strategies: the button says that the strategy proposes, so the dialog opens in that mode; Trade is one press away in it */ propose?: boolean; className?: string; onStarted?: () => void }) {
  const [open, setOpen] = useState<StrategyForm | null>(null);
  const editor = editorCell.use();
  // a strategy trades one market: a chart that shows a spread has none to run it on
  chartInfoCell.use();
  activeChartCell.use();
  const onSpread = runTarget().spread != null;
  const noSignals = props.output?.ok && Object.values(props.output.signals).every((list) => list.length === 0);
  // a script that cannot propose (it sets a take-profit): said here, before the dialog, with the way that does work beside it
  // what the last run set counts while the text is the one that ran; an edited text is read itself
  const block = proposeBlock(props.source, props.output?.ok && runCell.get().ranSource === props.source ? props.output.settings : null);
  const open_ = (mode: "trade" | "propose") => {
    const target = runTarget();
    const form = emptyStrategyForm(editor.name || "Strategy", target.coin, target.interval);
    setOpen(mode === "propose" ? { ...form, ...modePatch("propose") } : form);
  };
  if (props.propose && block && !props.disabled && !onSpread)
    return (
      <>
        <button type="button" className={props.className ?? "btn btn-sm px-1.5 text-read"} disabled data-strategy-open data-strategy-propose-blocked title={block}>
          Let it propose orders
        </button>
        <p className="col-span-2 text-read leading-snug text-fg-dim" data-strategy-propose-block>
          {block}{" "}
          <button type="button" className="text-fg underline decoration-line-strong underline-offset-2 hover:text-fg-strong" onClick={() => open_("trade")} data-strategy-open-trade>
            Run as strategy…
          </button>
        </p>
        {open && <StartDialog form={open} source={props.source} inputs={editor.inputs} block={block} onStarted={props.onStarted} onClose={() => setOpen(null)} />}
      </>
    );
  return (
    <>
      <button
        type="button"
        className={props.className ?? "btn btn-sm px-1.5 text-read"}
        disabled={props.disabled || onSpread}
        data-strategy-open
        title={onSpread ? "A strategy trades one market: this chart shows a spread. Test the script on it with a backtest, or pick a chart of one market" : props.disabled ? "This script has no enter_long / enter_short / exit_long / exit_short: a strategy needs signals" : noSignals ? "The last run raised no signals yet; a strategy waits for them on every closed bar" : "Let the desk run this script on its own, with limits"}
        onClick={() => open_(props.propose ? "propose" : "trade")}
      >
        {props.propose ? "Let it propose orders" : "Run as strategy…"}
      </button>
      {open && <StartDialog form={open} source={props.source} inputs={editor.inputs} block={block} onStarted={props.onStarted} onClose={() => setOpen(null)} />}
    </>
  );
}

function ActionsLog(props: { strategy: StrategyView }) {
  const [all, setAll] = useState(false);
  const actions = [...props.strategy.actions].reverse();
  const shown = all ? actions : actions.slice(0, 4);
  if (actions.length === 0) return <div className="text-read text-fg-faint">No action yet. It acts on the next closed bar.</div>;
  return (
    <div className="space-y-0.5" data-strategy-actions>
      {shown.map((action, i) => (
        <div key={i} className="flex gap-1.5 text-read leading-tight">
          <span className="num shrink-0 text-fg-faint">{fmtClock(action.t_ms)}</span>
          <span className={cx("shrink-0", action.ok ? "text-fg" : "text-amber")}>{action.action}</span>
          <span className="min-w-0 break-words text-fg-faint">{action.detail}</span>
        </div>
      ))}
      {actions.length > 4 && (
        <button type="button" className="text-read text-fg-faint hover:text-fg" onClick={() => setAll(!all)}>
          {all ? "Fewer" : `${actions.length - 4} more`}
        </button>
      )}
    </div>
  );
}

function StrategyCard(props: { strategy: StrategyView }) {
  const s = props.strategy;
  const [error, setError] = useState("");
  const tone = statusTone(s.status);
  const entry = ENTRY_MODES.find((mode) => mode.value === s.entry)?.label ?? s.entry;
  const exit = EXIT_MODES.find((mode) => mode.value === s.exit)?.label ?? s.exit;
  const mode = modeBadge(s.mode);
  const proposes = s.mode === "propose";
  return (
    <div className="space-y-1 border-b border-line p-2" data-strategy={s.id} data-status={s.status}>
      <div className="flex items-center gap-1.5">
        <span className={cx("rounded-[3px] border px-1 text-caption font-bold leading-[14px] tracking-[0.1em]", tone === "run" ? "border-ink-600 bg-ink-700 text-fg-strong" : tone === "end" ? "border-line text-fg-faint" : "border-ask/60 bg-ask/15 text-ask")} data-strategy-status>
          {statusWord(s)}
        </span>
        <PlacementBadge info={placementOfTask("strategy")} compact />
        <span className="rounded-[3px] border border-line px-1 text-caption font-bold leading-[14px] tracking-[0.1em] text-fg-dim" title={mode.title} data-strategy-mode={s.mode ?? "trade"}>
          {mode.label}
        </span>
        <span className="min-w-0 flex-1 truncate text-read text-fg" title={s.name}>
          {s.name}
        </span>
        <span className={cx("num text-read", s.pnl > 0 ? "text-bid" : s.pnl < 0 ? "text-ask" : "text-fg-dim")} title="Its P&L estimate: what its market's position made while it ran." data-strategy-pnl>
          {fmtSignedUsd(s.pnl)}
        </span>
      </div>
      <div className="num text-read text-fg-dim">
        {s.coin} {s.interval} · {positionText(s.position)} · {entry} / {exit}
      </div>
      <div className="num text-read text-fg-faint">
        limits ${s.limits.max_notional_usd} · {s.limits.max_trades_per_hour}/h · kill ${s.limits.kill_on_drawdown_usd} · {s.evaluations} evaluations · last bar {s.last_bar_ms > 0 ? fmtClock(s.last_bar_ms).slice(0, 5) : "—"}
      </div>
      {s.reason && <div className={cx("text-read", tone === "bad" ? "text-ask" : "text-amber")}>{s.reason}</div>}
      <ActionsLog strategy={s} />
      {s.status === "running" && s.closing === true && (
        <div className="text-read text-amber" data-strategy-closing>
          Closing its position: the close is tried again until the position is gone, for a few seconds.
        </div>
      )}
      {stopOffered(s) && (
        <div className="flex items-center gap-1.5 pt-0.5">
          <button
            type="button"
            className="btn btn-sm px-1.5 text-read"
            title={proposes ? "Stop evaluating. A proposal it still waits on is taken back. The position stays." : "Stop evaluating. The position and its orders stay."}
            onClick={() =>
              stopStrategy(s.id, false).then(
                () => setError(""),
                (e: Error) => setError(e.message),
              )
            }
          >
            Stop
          </button>
          {/* a strategy that proposes places nothing, a close included: the position is closed with the desk's own buttons */}
          {!proposes && (
            <ConfirmButton className="btn-sm px-1.5 text-read" confirmLabel="Flatten it?" title="Stop and close the position with a reduce-only order" onConfirm={() => stopStrategy(s.id, true)} onError={setError}>
              Stop &amp; flatten
            </ConfirmButton>
          )}
        </div>
      )}
      <ErrorLine message={error} />
    </div>
  );
}

export function StrategiesPanel() {
  const page = useOnPage();
  const state = strategiesCell.use();
  useEffect(() => {
    void loadStrategies();
  }, []);
  const list = sortStrategies(state.items);
  return (
    <div data-strategies>
      <div className="border-b border-line px-2 py-1 text-read text-fg-faint">
        {runningCount(list)} of {MAX_STRATEGIES} running. {page ? "Start one with “Let it propose orders”." : "Start one from the editor with “Run as strategy…”."} It needs the three limits. CANCEL ALL and FLATTEN ALL stop every strategy.
      </div>
      <ErrorLine message={state.error} />
      {list.length === 0 && state.loaded && <EmptyState name="strategies" className="min-h-0 py-6" title="No strategies running" hint={page ? "Start one with Let it propose orders." : "Start one from the editor with Run as strategy."} />}
      {list.map((s) => (
        <StrategyCard key={s.id} strategy={s} />
      ))}
    </div>
  );
}
