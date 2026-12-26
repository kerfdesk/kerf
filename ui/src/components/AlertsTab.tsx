// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The price alerts of the bottom panel: a level on a market that raises an alert once the price
// reaches it. The core follows the exchange's own price (a perp's mark, a spot pair's mid) and
// refuses a level the price has already crossed; its message is shown as it is.

import { placementOfTask } from "../placement";
import { PlacementBadge } from "./PlacementBadge";
import { useEffect, useState } from "react";
import { nameOf } from "../carry";
import { cx, fmtPct, fmtTickPx, pxAlone } from "../format";
import { alertKindText, alertLevelNow } from "../drawingAlerts";
import { alertBody, alertProblem, alertTime, distancePct, resolveMarket, sortAlerts, wayMark, wayWords, type AlertForm, type WayChoice } from "../priceAlerts";
import { post, priceOf, useStore } from "../store";
import { toast, toastError } from "../toast";
import type { PriceAlert } from "../types";
import { ScrollFadeBox } from "./ScrollFade";
import { ActionButton, EmptyState, ErrorLine, PriceInput, Segmented } from "./ui";

const WAYS: { value: WayChoice; label: string; title: string }[] = [
  { value: "auto", label: "Auto", title: "Up when the level is above the price now, down when it is below." },
  { value: "up", label: "Up", title: "Alerts once the price is at or above the level." },
  { value: "down", label: "Down", title: "Alerts once the price is at or below the level." },
];

function AlertFormPanel() {
  const markets = useStore((s) => s.markets);
  const marketByCoin = useStore((s) => s.marketByCoin);
  const selected = useStore((s) => s.state?.selected.coin ?? "");
  // empty until the user types: the field then shows the selected market
  const [typed, setTyped] = useState<string | null>(null);
  const [typedPx, setTypedPx] = useState("");
  // the market the price was set for; "" while none is named
  const [pxFor, setPxFor] = useState("");
  const [way, setWay] = useState<WayChoice>("auto");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const text = typed ?? (selected ? nameOf(selected, marketByCoin) : "");
  const coin = resolveMarket(text, markets);
  // a price is of the market it was set for: when the form goes to another one it is gone, and one typed before any market was named is that market's
  const px = coin && pxFor !== "" && pxFor !== coin ? "" : typedPx;
  const setPx = (value: string) => {
    setTypedPx(value);
    setPxFor(coin ?? "");
  };
  useEffect(() => {
    if (!coin || coin === pxFor) return;
    if (pxFor !== "") setTypedPx("");
    setPxFor(coin);
  }, [coin, pxFor]);
  const form: AlertForm = { coin: coin ?? "", px, way, note };
  const problem = text.trim() && !coin ? `no market called "${text.trim()}"` : alertProblem(form);
  return (
    <div className="flex w-[286px] shrink-0 flex-col gap-1.5 px-3 py-2" data-alert-form>
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-1.5">
        <input
          className={cx("field text-read", text.trim() && !coin && "field-bad")}
          list="kerf-alert-markets"
          value={text}
          placeholder="Market"
          aria-label="Alert market"
          title="The market to watch, by the name the desk shows (BTC, HYPE/USDC, xyz:NVDA). It starts as the selected market."
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setTyped(event.target.value)}
        />
        <PriceInput id="alert-price" coin={coin ?? ""} label="alert price" value={px} onChange={setPx} placeholder="Price" />
      </div>
      <datalist id="kerf-alert-markets">
        {markets.map((market) => (
          <option key={market.coin} value={market.name || market.coin} />
        ))}
      </datalist>
      {/* the way and the action share a row: three rows of fields and the button stand whole in the 138 px a tab's body has under the stuck-exit banner (the form scrolls
          on its own only when the panel is shorter than that) */}
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <Segmented small value={way} onChange={setWay} options={WAYS} />
        </div>
        <ActionButton
          className="btn-strong shrink-0 px-3"
          blocked={problem && `Alert: ${problem}.`}
          title="Raise an alert once the price reaches this level. Click a price in the order book to fill the price field."
          onError={setError}
          onClick={async () => {
            const answer = await post<{ id: number; way: "up" | "down" }>("/api/alerts", alertBody(form));
            const market = marketByCoin.get(form.coin);
            toast(`Alert set: ${nameOf(form.coin, marketByCoin)} ${wayWords(answer.way)} ${pxAlone(fmtTickPx(Number(px), market?.sz_decimals ?? 2, market?.px_max_decimals), market?.quote)}`, "ok");
            setPx("");
            setNote("");
          }}
        >
          Set alert
        </ActionButton>
      </div>
      <input className="field text-read" value={note} maxLength={120} placeholder="Note (optional)" aria-label="Alert note" title="A reminder shown with the alert, up to 120 characters." onChange={(event) => setNote(event.target.value)} />
      {error && <ErrorLine message={error} />}
    </div>
  );
}

function AlertRow(props: { alert: PriceAlert; now: number }) {
  const { alert, now } = props;
  const market = useStore((s) => s.marketByCoin.get(alert.coin));
  const marketByCoin = useStore((s) => s.marketByCoin);
  const price = useStore(() => priceOf(alert.coin) ?? null);
  const [busy, setBusy] = useState(false);
  const name = nameOf(alert.coin, marketByCoin);
  const px = (value: number) => fmtTickPx(value, market?.sz_decimals ?? 2, market?.px_max_decimals);
  const fired = alert.fired_ms != null;
  // an alert on a line holds the price against where the line is now; one on a zone against the nearest edge of it
  const level = alertLevelNow(alert, now);
  const zone = alert.zone;
  const nearest = zone && price != null ? (price < zone.lo ? zone.lo : price > zone.hi ? zone.hi : null) : null;
  const away = fired ? null : zone ? (nearest == null ? 0 : distancePct({ px: nearest }, price)) : level == null ? null : distancePct({ px: level }, price);
  const kind = alertKindText(alert);
  return (
    <tr data-alert-id={alert.id} data-alert-state={fired ? "fired" : "waiting"} className={cx("hover:bg-ink-800/60", fired && "bg-amber/[0.05]")}>
      <td className={cx("td font-semibold uppercase", fired ? "text-amber" : "text-fg-dim")} title={fired ? "The price reached the level. The alert fired once and stays listed until you remove it." : "Waiting for the price to reach the level."}>
        {fired ? "fired" : "waiting"}
        <PlacementBadge info={placementOfTask("alert")} compact className="ml-1.5" />
      </td>
      <td className="td font-semibold text-fg-strong" title={name === alert.coin ? alert.coin : `${name} (${alert.coin})`}>
        {name}
      </td>
      <td className="td text-right text-fg" title={zone ? `${kind}: the price ${zone.on === "enter" ? "comes inside" : "leaves"} ${px(zone.lo)} to ${px(zone.hi)}` : alert.line ? `a sloped line (${alert.line.extend === "none" ? "between its ends" : alert.line.extend === "right" ? "on to the right" : "both ways"}): ${level == null ? "it does not reach now" : `${wayWords(alert.way)} ${px(level)} now`}` : `${wayWords(alert.way)} ${px(alert.px)}`} data-alert-kind={zone ? "zone" : alert.line ? "line" : "level"}>
        {zone ? (
          <>
            <span className="text-fg-faint">{zone.on === "enter" ? "in" : "out"}</span> {px(zone.lo)}-{px(zone.hi)}
          </>
        ) : (
          <>
            <span className="text-fg-faint">{wayMark(alert.way)}</span> {level == null ? "—" : px(level)}
            {alert.line && <span className="text-fg-faint"> line</span>}
          </>
        )}
      </td>
      <td className="td text-right text-fg-dim" title={fired ? `fired at ${alert.fired_px != null ? px(alert.fired_px) : "—"}` : away == null ? "no price for this market yet" : `${fmtPct(away)} from the price now (the alert follows the exchange's mark price, a spot pair's mid)`}>
        {fired ? `at ${alert.fired_px != null ? px(alert.fired_px) : "—"}` : away == null ? "—" : fmtPct(away)}
      </td>
      <td className="td text-fg-dim" title={alert.note || undefined}>
        {alert.note}
      </td>
      <td className="td text-fg-faint" title={fired ? `set ${alertTime(alert.created_ms, now)}` : undefined}>
        {alertTime(fired ? alert.fired_ms! : alert.created_ms, now)}
      </td>
      <td className="td text-right">
        <button
          type="button"
          className="btn btn-sm px-1.5 text-read hover:text-ask"
          disabled={busy}
          aria-label={`Remove the alert on ${name}`}
          title="Remove this alert."
          onClick={async () => {
            setBusy(true);
            try {
              await post("/api/alerts/remove", { id: alert.id });
            } catch (e) {
              toastError(`Alert on ${name} not removed`, e);
            } finally {
              setBusy(false);
            }
          }}
        >
          Remove
        </button>
      </td>
    </tr>
  );
}

function AlertList() {
  const alerts = useStore((s) => s.state?.price_alerts);
  const now = useStore((s) => s.state?.now ?? Date.now());
  const rows = sortAlerts(alerts ?? []);
  if (rows.length === 0) return <EmptyState name="alerts" title="No price alerts" hint="Set a price in the form and the desk raises an alert once the market reaches it." />;
  return (
    <table className="tbl-fixed">
      <colgroup>
        <col style={{ width: 112 }} />
        <col style={{ width: 98 }} />
        <col style={{ width: 98 }} />
        <col style={{ width: 98 }} />
        <col />
        <col style={{ width: 82 }} />
        <col style={{ width: 80 }} />
      </colgroup>
      <thead>
        <tr>
          <th className="th">State</th>
          <th className="th">Market</th>
          <th className="th text-right" title="The level, and which way the price has to cross it.">
            Level
          </th>
          <th className="th text-right" title="Waiting: how far the price is from the level now. Fired: the price it fired at.">
            Away / fired
          </th>
          <th className="th">Note</th>
          <th className="th" title="When the alert was set, or when it fired.">
            Time
          </th>
          <th className="th" />
        </tr>
      </thead>
      <tbody>
        {rows.map((alert) => (
          <AlertRow key={alert.id} alert={alert} now={now} />
        ))}
      </tbody>
    </table>
  );
}

export function AlertsTab() {
  return (
    <div className="flex h-full min-h-0 divide-x divide-line">
      <div className="min-h-0 shrink-0 overflow-y-auto">
        <AlertFormPanel />
      </div>
      <ScrollFadeBox className="min-h-0 min-w-0 flex-1 overflow-auto">
        <AlertList />
      </ScrollFadeBox>
    </div>
  );
}
