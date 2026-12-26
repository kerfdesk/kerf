// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cx } from "../format";
import { FIT_MAX, overflows, spareAtMostCompact } from "../headerFit";
import { post, setTab, useStore } from "../store";
import type { Guard, WeekendMode } from "../types";
import { checkWindow, draftOf, weekendCountdown, weekendTitle, WEEKDAYS, windowSpan, type Weekday, type WindowDraft } from "../weekend";
import { ErrorLine, Segmented } from "./ui";
import { Select } from "./Select";

const MODES: { value: WeekendMode; label: string; title: string }[] = [
  { value: "off", label: "Off", title: "Weekend mode OFF: the calendar is ignored. The profile you pick stays in force until you pick another." },
  { value: "on", label: "On", title: "Weekend mode ON: Weekend strict in force until you switch it off. Your weekday settings stay underneath and come back then." },
  {
    value: "auto",
    label: "Auto",
    title: "Weekend mode AUTO: Weekend strict inside the weekly window (UTC), your weekday settings outside it. The switch happens on the first tick at or after each boundary, also after a sleep.",
  },
];

/**
 * The countdown of the AUTO mode, from the core's clock. The text is the selector's answer, so a
 * component using it draws again only when the text changes (once a minute, in the last hour
 * once a second), not on every state frame.
 */
function useCountdown(): string | null {
  return useStore((s) => weekendCountdown(s.state?.guard.weekend, s.state?.now));
}

/** The top bar's `gap-2.5`: what one more item in it takes besides its own width. */
const BAR_GAP_PX = 10;

/**
 * The countdown in the top bar while the mode is AUTO, in two lines like the bar's other readouts
 * ("Weekend strict" over "in 3h 12m"): a single line would not fit a 1280 px bar beside the rest.
 * The bar's state chips come first: when even the most compact form of the bar (headerFit.ts) has no
 * room left for the countdown, it steps out of the bar (the Guard tab still shows it) until the room is
 * back. A click opens the Guard tab.
 */
export function WeekendChip() {
  const text = useCountdown();
  const title = useStore((s) => weekendTitle(s.state?.guard.weekend));
  const anchor = useRef<HTMLSpanElement>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const [room, setRoom] = useState(true);
  // the chip's own width, measured while it was shown (at the most compact level, the one it leaves at): the room it needs to come back
  const needs = useRef(0);
  const shown = Boolean(text) && room;
  useLayoutEffect(() => {
    const bar = anchor.current?.closest("header");
    if (!text || !bar) return;
    // the bar's flexible spacer: its width is the room the bar has left
    const spacer = [...bar.children].find((el) => el !== chip.current && getComputedStyle(el).flexGrow !== "0");
    const check = () => {
      if (chip.current) {
        needs.current = chip.current.getBoundingClientRect().width + BAR_GAP_PX;
        // the bar compacts itself first (headerFit.ts): the countdown steps out only when even the most compact bar overflows
        if (Number(bar.dataset.fit) >= FIT_MAX && overflows(bar)) setRoom(false);
      } else if (spacer && spareAtMostCompact(bar, spacer) >= needs.current) {
        // the room at the bar's most compact level, the level the chip is hidden at: without the chip the bar sits a level or two
        // below it, and its gap there is smaller than the chip needs, so asked at the level it is at, the chip never came back
        setRoom(true);
      }
    };
    check();
    // the change of layout goes to the next frame, not into the observer's own callback
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(check);
    });
    observer.observe(bar);
    if (spacer) observer.observe(spacer);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [text, shown]);
  if (!text) return null;
  return (
    <>
      <span ref={anchor} hidden />
      {shown && (
        <button ref={chip} type="button" data-weekend-countdown aria-label={text} className="shrink-0 text-left leading-tight text-fg-dim hover:text-fg" title={`${text}. ${title}`} onClick={() => setTab("guard")}>
          <div className="label fit-gone-6 whitespace-nowrap">Weekend strict</div>
          <div className="num whitespace-nowrap text-read">{text.replace(/^Weekend strict( - )?/, "")}</div>
        </button>
      )}
    </>
  );
}

/** The same countdown on one line, for the Guard tab. */
export function WeekendCountdown() {
  const text = useCountdown();
  const title = useStore((s) => weekendTitle(s.state?.guard.weekend, false));
  if (!text) return null;
  return (
    <div data-weekend-countdown-tab className="num truncate text-read font-semibold text-fg-dim" title={title}>
      {text}
    </div>
  );
}

/**
 * The weekend mode of the HIP-3 Guard (OFF / ON / AUTO) and, under AUTO, the weekly window in UTC.
 * A change is in force at once; what is in force and why is said under the profile selector.
 */
export function WeekendSchedule(props: { guard: Guard }) {
  const weekend = props.guard.weekend;
  const [draft, setDraft] = useState<WindowDraft | null>(null);
  const [dirty, setDirty] = useState(false);
  // a saved window the state does not show yet: the typed one stays on screen until it does
  const [sent, setSent] = useState<{ start: string; end: string } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const start = weekend?.start;
  const end = weekend?.end;
  useEffect(() => {
    if (sent && start === sent.start && end === sent.end) {
      setSent(null);
      setDirty(false);
    }
  }, [start, end, sent]);
  // the window the core has, until the user starts typing
  useEffect(() => {
    if (start && end && !dirty) setDraft(draftOf(start, end));
  }, [start, end, dirty]);
  if (!weekend || !draft) return null;
  const checked = checkWindow(draft);
  const problem = "problem" in checked ? checked.problem : null;
  const span = "problem" in checked ? null : windowSpan(checked.start, checked.end);
  const send = async (body: Record<string, string>) => {
    setBusy(true);
    try {
      await post("/api/guard/weekend", body);
      setError("");
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const edit = (patch: Partial<WindowDraft>) => {
    setDirty(true);
    setSent(null);
    setDraft((current) => current && { ...current, ...patch });
  };
  const day = (value: Weekday, onChange: (day: Weekday) => void, label: string) => (
    <Select value={value} label={label} title={`${label} (UTC)`} options={WEEKDAYS.map((name) => ({ value: name, label: name }))} onChange={onChange} />
  );
  const time = (value: string, onChange: (time: string) => void, label: string) => (
    <input
      className={cx("field px-1 text-read", dirty && problem && "field-bad")}
      value={value}
      inputMode="numeric"
      maxLength={5}
      placeholder="HH:MM"
      aria-label={label}
      aria-invalid={(dirty && !!problem) || undefined}
      title={`${label}: 24-hour time, UTC (HH:MM)`}
      onChange={(e) => onChange(e.target.value)}
    />
  );
  return (
    <div data-weekend-schedule>
      <div className="flex items-center justify-between gap-2">
        <span className="label shrink-0" title="Weekend strict by the calendar">
          Weekend mode
        </span>
        <div className="w-[150px] shrink-0">
          <Segmented small value={weekend.mode} options={MODES} onChange={(mode) => void send({ mode })} />
        </div>
      </div>
      {weekend.mode === "auto" && (
        <>
          <div className="mb-1 mt-1.5 flex items-baseline justify-between gap-2">
            <span className="label shrink-0">Window, UTC</span>
            <span className="truncate text-read text-fg-faint" title="The window repeats every week. UTC only: no time zones, no daylight saving. Exchange holidays are not known: move the window by hand for one.">
              {span ? `every week, ${span}` : "every week"}
            </span>
          </div>
          <div className="grid grid-cols-[1fr_1fr_auto_1fr_1fr_auto] items-center gap-1">
            {day(draft.startDay, (startDay) => edit({ startDay }), "Window start day")}
            {time(draft.startTime, (startTime) => edit({ startTime }), "Window start time")}
            <span className="text-read text-fg-faint">to</span>
            {day(draft.endDay, (endDay) => edit({ endDay }), "Window end day")}
            {time(draft.endTime, (endTime) => edit({ endTime }), "Window end time")}
            <button
              type="button"
              className="btn px-2"
              disabled={!dirty || busy || !!problem || !!sent}
              title={problem ?? "Save the window. It is in force at once: a window that opens or closes over now switches the thresholds now."}
              onClick={async () => {
                if ("problem" in checked) return;
                if (await send({ start: checked.start, end: checked.end })) setSent({ start: checked.start, end: checked.end });
              }}
            >
              Set
            </button>
          </div>
        </>
      )}
      {(error || (weekend.mode === "auto" && dirty && problem)) && (
        <div className="mt-1">
          <ErrorLine message={error || problem || ""} />
        </div>
      )}
    </div>
  );
}
