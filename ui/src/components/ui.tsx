// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { Children, createContext, isValidElement, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type InputHTMLAttributes, type ReactNode, type RefObject } from "react";
import { holdKeys } from "../topKeys";
import { createPortal } from "react-dom";
import { explain, explainError } from "../errors";
import { heldKey, holdAfterAnswer, secondOfDouble } from "../pressGuard";
import { cx, fmtFixed, fmtMicros, fmtMs, fmtTime, rounded } from "../format";
import { execNote } from "../notices";
import { MASK, isAmountUnit, useShare } from "../shareMode";
import { clearPriceTarget, retargetPrice, setPriceTarget } from "../priceTarget";
import { deskMoved } from "../askedOn";
import { heldMoved, type HeldPress } from "../pressedOn";
import { deskNow, deskShown, post, useDeskShown, useStore } from "../store";
import type { EngineEvent, Network, Timing } from "../types";
import { Arrow } from "./Rows";
import { CloseIcon } from "./header/icons";
import { theme } from "../theme/theme";
import { CHART_FAMILY, CHART_PX } from "../typeScale";
import { toast } from "../toast";
import { useThemeVersion } from "../theme/useTheme";
import { WholeInput, pressRow, takeWhole } from "../wholeNumber";
import { isKillSwitch, trapTab, useKillPass } from "./header/killPass";

/**
 * Width of an element, kept up to date with a ResizeObserver. A callback ref, because the element
 * may show up after the first render (a chart shown once its data or mode is there) or be replaced.
 */
export function useWidth<T extends HTMLElement>(fallback = 300): [(element: T | null) => void, number] {
  const [width, setWidth] = useState(fallback);
  const observer = useRef<ResizeObserver | null>(null);
  // React calls it with null when the element goes (unmount included): the observer goes with it
  const ref = useCallback((element: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!element) return;
    const next = new ResizeObserver(() => setWidth(element.clientWidth));
    next.observe(element);
    observer.current = next;
    setWidth(element.clientWidth);
  }, []);
  return [ref, width];
}

/** The same for the height: a list that shows as many rows as fit. */
export function useHeight<T extends HTMLElement>(fallback = 0): [(element: T | null) => void, number] {
  const [height, setHeight] = useState(fallback);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((element: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!element) return;
    const next = new ResizeObserver(() => setHeight(element.clientHeight));
    next.observe(element);
    observer.current = next;
    setHeight(element.clientHeight);
  }, []);
  return [ref, height];
}

/**
 * An answer of the core that follows a form: asked 400 ms after the request last changed and
 * every 3 s while the form is on screen. The last answer stays while only the numbers change, so
 * nothing jumps under the cursor; another `scope` (market, side) drops it at once.
 */
export function usePolled<T>(path: string, body: Record<string, unknown> | null, scope: string): T | null {
  const [answer, setAnswer] = useState<{ scope: string; data: T } | null>(null);
  const key = body ? JSON.stringify(body) : "";
  useEffect(() => {
    if (!key) {
      setAnswer(null);
      return;
    }
    let alive = true;
    const run = () => {
      if (document.hidden) return;
      post<T>(path, JSON.parse(key))
        .then((data) => alive && setAnswer({ scope, data }))
        .catch(() => alive && setAnswer(null));
    };
    const first = setTimeout(run, 400);
    const timer = setInterval(run, 3000);
    return () => {
      alive = false;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [path, key, scope]);
  return answer?.scope === scope ? answer.data : null;
}

/** The caption of the Field a control stands in: a group of buttons (Segmented) is named by it (as its own text, not as the page paints it in capitals). */
const FieldCaption = createContext<string | null>(null);

/**
 * Whether the children hold a Segmented. A <label> must wrap or point at ONE form control, never a group of buttons: around a group it
 * names its first button with the whole caption and passes a click on the caption to that button. So such a Field is a plain box.
 */
function holdsGroup(node: ReactNode): boolean {
  let found = false;
  Children.forEach(node, (child) => {
    if (found || !isValidElement(child)) return;
    found = child.type === Segmented || holdsGroup((child.props as { children?: ReactNode }).children);
  });
  return found;
}

export function Field(props: { label: string; hint?: string; children: ReactNode; className?: string; /** shown instead of the hint, in red */ error?: string | null; /** tooltip of the whole field */ title?: string }) {
  const Box = holdsGroup(props.children) ? "div" : "label";
  return (
    <Box className={cx("block", props.className)} title={props.title} data-field={props.label} onMouseDown={pressRow}>
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <span className="label">{props.label}</span>
        {props.error ? (
          <span className="truncate text-read leading-[14px] text-ask" title={props.error}>
            {props.error}
          </span>
        ) : (
          props.hint && (
            <span className="truncate text-read leading-[14px] text-fg-faint" title={props.title ? undefined : props.hint} data-field-hint>
              {props.hint}
            </span>
          )
        )}
      </div>
      <FieldCaption.Provider value={props.label}>{props.children}</FieldCaption.Provider>
    </Box>
  );
}

/**
 * A segmented control. Service switches and presets are graphite and white; only a side of the
 * market (BUY / LONG vs SELL / SHORT) is colored, with `tone`. A `disabled` option stays in place,
 * dimmed, and its `title` says why.
 */
export function Segmented<T extends string | number>(props: {
  value: T;
  options: { value: T; label: string; tone?: "bid" | "ask"; title?: string; disabled?: boolean }[];
  onChange: (value: T) => void;
  className?: string;
  /** smaller type, for long labels in a narrow column */
  small?: boolean;
  /** every word of a label on its own line: three two-word labels do not fit a narrow column side by side */
  stacked?: boolean;
  /** the name of the group, for a control that stands outside a Field (inside one the Field's caption names it) */
  label?: string;
}) {
  const caption = useContext(FieldCaption);
  const name = props.label ?? caption ?? undefined;
  // the group is named by its caption, each button by its own words: never by the caption beside it
  return (
    <div className={cx("seg-group w-full", props.className)} style={{ gridTemplateColumns: `repeat(${props.options.length}, minmax(0, 1fr))` }} role={name !== undefined ? "group" : undefined} aria-label={name}>
      {props.options.map((option) => {
        const on = option.value === props.value;
        return (
          <button
            key={String(option.value)}
            type="button"
            title={option.title}
            aria-label={option.label}
            aria-pressed={on}
            aria-disabled={option.disabled || undefined}
            onClick={() => !option.disabled && props.onChange(option.value)}
            className={cx(
              "seg",
              props.small ? "px-1" : "text-read",
              props.stacked && "px-1 leading-tight",
              on && "seg-on",
              on && option.tone === "bid" && !option.disabled && "!border-buy !bg-buy !text-buy-ink",
              on && option.tone === "ask" && !option.disabled && "!border-sell !bg-sell !text-sell-ink",
              option.disabled && "cursor-not-allowed !text-fg-faint",
            )}
          >
            {/* as narrow as its longest word: the label breaks at every space */}
            {props.stacked ? <span className="mx-auto block w-min whitespace-normal">{option.label}</span> : option.label}
          </button>
        );
      })}
    </div>
  );
}

export function Toggle(props: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  hint?: string;
  /** cannot be switched right now: the hint says why */
  disabled?: boolean;
  /** what the switch does, in full, for its tooltip */
  title?: string;
  /** `setup`: the track of the Setup rows' switch (32 x 18 px, src/components/setup/shared.tsx), for a form that sits beside them; the default is the compact one of the forms */
  size?: "setup";
}) {
  const setup = props.size === "setup";
  // the whole row is the target: 24 px at the least (`target-sm`, the small control of the scale), the track and the words inside it. The track stands level with the first line of a
  // hint (the row is taller than 24 then) and in the middle of a row that has none; its own drawing is the size it was
  // ON is the knob on the right of the bright lime track, OFF the knob on the left of the dark one (`sw-on` / `sw-off`, src/index.css): the same classes as every switch of the app
  return (
    <button
      type="button"
      role="switch"
      // a switch always says what it is: its own words when it has no longer ones
      title={props.title ?? ([props.label, props.hint].filter(Boolean).join(". ") || undefined)}
      aria-checked={props.checked}
      aria-disabled={props.disabled || undefined}
      onClick={() => !props.disabled && props.onChange(!props.checked)}
      className={cx("group target-sm flex w-full gap-2 text-left", props.hint ? "items-start" : "items-center", props.disabled && "cursor-not-allowed")}
    >
      <span
        className={cx(
          "flex shrink-0 items-center rounded-full border px-0.5 transition-colors",
          setup ? "h-[18px] w-8" : cx("h-4 w-7", props.hint && "mt-0.5"),
          props.checked ? "sw-on justify-end" : "sw-off justify-start",
          props.disabled ? "!border-line !bg-ink-750" : !props.checked && "group-hover:border-fg-faint",
        )}
      >
        <span className={cx("rounded-full", setup ? "h-3 w-3" : "h-2.5 w-2.5", props.disabled ? "bg-ink-600" : props.checked ? "sw-knob-on" : "sw-knob-off")} />
      </span>
      {(props.label || props.hint) && (
        <span>
          {props.label && <span className={cx("block text-read font-medium", props.disabled ? "text-fg-faint" : "text-fg")}>{props.label}</span>}
          {props.hint && <span className="block text-read text-fg-faint">{props.hint}</span>}
        </span>
      )}
    </button>
  );
}

/**
 * What is not here, in the room the content would take: one line of what is missing (`children`) and, when there is one, the one next
 * thing to do (`hint`). The older callers pass the line alone.
 */
export function Empty(props: { children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="empty-state" data-empty-state>
      <div className="empty-title">{props.children}</div>
      {props.hint && <div className="empty-hint">{props.hint}</div>}
    </div>
  );
}

/**
 * An empty state with its one next action: what is not here (`title`), what to do about it (`hint`) and, when a click is the way,
 * a button (`action`). Centred in the room the content would take (`.empty-state`, src/index.css).
 */
export function EmptyState(props: { title: ReactNode; hint?: ReactNode; action?: ReactNode; className?: string; /** a name for tests and styles */ name?: string }) {
  return (
    <div className={cx("empty-state", props.className)} data-empty-state={props.name ?? ""}>
      <div className="empty-title">{props.title}</div>
      {props.hint && <div className="empty-hint">{props.hint}</div>}
      {props.action && <div className="mt-2.5">{props.action}</div>}
    </div>
  );
}

/** `ws_recv -> decide -> sign -> exchange_ack`, as a compact inline readout. */
export function TimingReadout(props: { timing: Timing; paper?: boolean }) {
  const { decide_us, sign_us, ack_ms } = props.timing;
  if (decide_us == null && sign_us == null && ack_ms == null) return null;
  return (
    <span className="num text-read text-fg-faint">
      {decide_us != null && <span title="market data frame read -> order handed to the signer">ws→cmd {fmtMicros(decide_us)}</span>}
      {sign_us != null && <span title="msgpack + keccak + EIP-712 + secp256k1"> · sign {fmtMicros(sign_us)}</span>}
      {ack_ms != null ? (
        <span title="request sent -> exchange acknowledged"> · ack {fmtMs(ack_ms)}</span>
      ) : (
        props.paper && <span> · ack sim</span>
      )}
    </span>
  );
}

// Event kinds: status in graphite and white, warnings amber, failures red - green and red never
// stand for "ok / not ok" here (they mean buy / sell elsewhere on the desk).
const KIND_TONE: Record<string, string> = {
  fill: "text-fg-strong",
  hedge: "text-fg-strong",
  place: "text-fg",
  requote: "text-sky",
  reject: "text-amber",
  retry: "text-amber",
  warn: "text-amber",
  shield: "text-amber",
  error: "text-ask",
  failed: "text-ask",
  trip: "text-ask",
  stop: "text-fg",
  done: "text-fg-strong",
  closed: "text-fg-strong",
  open: "text-fg-strong",
  recover: "text-fg-strong",
};

export function EventFeed(props: { events: EngineEvent[]; paper?: boolean; className?: string }) {
  if (props.events.length === 0) return <Empty>No events yet</Empty>;
  return (
    <div className={cx("overflow-y-auto", props.className)}>
      {props.events.map((event, index) => {
        const avoided = event.kind === "shield" && event.text.includes("confirmed");
        return (
          <div key={`${event.t_ms}-${index}`} className="flex items-baseline gap-2 border-t border-line/50 px-2 py-[3px] first:border-t-0">
            <span className="num shrink-0 text-read text-fg-faint">{fmtTime(event.t_ms)}</span>
            <span className={cx("w-14 shrink-0 text-caption font-semibold uppercase tracking-wider", avoided ? "text-fg-strong" : (KIND_TONE[event.kind] ?? "text-fg-dim"))}>{event.kind}</span>
            <span className={cx("num min-w-0 flex-1 truncate text-read", avoided ? "text-fg-strong" : "text-fg")} title={explain(event.text)}>
              {event.text}
            </span>
            <TimingReadout timing={event} paper={props.paper} />
          </div>
        );
      })}
    </div>
  );
}

/** Minimal dependency-free line chart. */
export function Spark(props: {
  values: number[];
  height?: number;
  lines?: { value: number; color: string; label?: string }[];
  format?: (value: number) => string;
}) {
  useThemeVersion();
  const [ref, width] = useWidth<HTMLDivElement>();
  const height = props.height ?? 120;
  const values = props.values;
  const format = props.format ?? ((v: number) => v.toFixed(3));
  if (values.length < 2) {
    return (
      <div ref={ref} style={{ height }} className="flex items-center justify-center text-read text-fg-faint">
        collecting data…
      </div>
    );
  }
  const guides = props.lines ?? [];
  let min = Math.min(...values, ...guides.map((g) => g.value), 0);
  let max = Math.max(...values, ...guides.map((g) => g.value), 0);
  if (max - min < 1e-9) {
    max += 0.01;
    min -= 0.01;
  }
  const pad = (max - min) * 0.12;
  min -= pad;
  max += pad;
  const x = (i: number) => (i / (values.length - 1)) * (width - 46);
  const y = (v: number) => height - ((v - min) / (max - min)) * height;
  const path = values.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const last = values[values.length - 1];
  const up = last >= 0;
  const color = up ? theme.color("spark-up") : theme.color("ask");
  return (
    <div ref={ref} style={{ height }} className="relative">
      <svg width={width} height={height} className="block">
        <line x1={0} x2={width - 46} y1={y(0)} y2={y(0)} stroke={theme.color("pulse-grid")} strokeDasharray="2 3" />
        {guides.map((guide, i) => (
          <g key={i}>
            <line x1={0} x2={width - 46} y1={y(guide.value)} y2={y(guide.value)} stroke={guide.color} strokeOpacity={0.6} strokeDasharray="4 3" />
            {guide.label && (
              <text x={4} y={y(guide.value) - 3} fill={guide.color} fontSize={CHART_PX.label} fontFamily={CHART_FAMILY}>
                {guide.label}
              </text>
            )}
          </g>
        ))}
        <path d={`${path} L${x(values.length - 1).toFixed(1)},${y(0).toFixed(1)} L0,${y(0).toFixed(1)} Z`} fill={color} fillOpacity={0.08} />
        <path d={path} fill="none" stroke={color} strokeWidth={1.5} />
        <circle cx={x(values.length - 1)} cy={y(last)} r={2.5} fill={color} />
        <text x={width - 42} y={Math.min(height - 3, Math.max(10, y(last) + 3))} fill={color} fontSize={CHART_PX.label} fontFamily={CHART_FAMILY}>
          {format(last)}
        </text>
      </svg>
    </div>
  );
}

/** `{ name: "x" }` as `{ "data-name": "x" }`, for a component that takes more data-* attributes by their name. */
function dataAttributes(data: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(data ?? {}).map(([name, value]) => [`data-${name}`, value]));
}

export function ActionButton(props: {
  onClick: () => Promise<unknown>;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  /**
   * Why the action cannot run right now. The button looks disabled but still answers a click,
   * with this reason (through `onError`), instead of ignoring it.
   */
  blocked?: string | null;
  title?: string;
  onError?: (message: string) => void;
  /** the same action is on its way from somewhere else (a hotkey): shown and held like a click of this button */
  busy?: boolean;
  /** shown instead of the label while the action is on its way */
  busyLabel?: ReactNode;
  /** the button's id, for what has to find it on the page (focus after a prefill) */
  id?: string;
  /** more data-* attributes, by the part after "data-" (what a test or a style finds the button by) */
  data?: Record<string, string>;
  /** a word of a line, not a button of the form: the look is the caller's, the guard against a second press is the same */
  bare?: boolean;
  /** the button sends an order made up in a form: all that a person has set in it. A press sends nothing when this or the desk has changed by its release (../pressedOn.ts) */
  form?: unknown;
}) {
  const [own, setBusy] = useState(false);
  const busy = own || !!props.busy;
  const blocked = props.blocked || null;
  // The lock of a press is taken in the press itself, not read from a render: a second press that reaches the page before React has drawn the first
  // one's busy state (a script, a key held down, two clicks in one tick) still finds it taken, so one press sends one request.
  const flying = useRef(false);
  const pressed = useRef<HeldPress | null>(null);
  const isFor = (): HeldPress => ({ form: JSON.stringify(props.form), desk: deskShown() });
  return (
    <button
      type="button"
      id={props.id}
      onPointerDown={(event) => (pressed.current = props.form !== undefined && event.button === 0 ? isFor() : null)}
      // a button that is off says why in its own title first (a Tilt Guard lock), then what blocks a click
      title={props.disabled && props.title ? props.title : (blocked ?? props.title)}
      // on its way the button is held but not `disabled`: a disabled button that has the keyboard loses it (the focus falls to the page), and a person who pressed
      // Enter on it must still be on it when the action is done. The press is ignored below (the `flying` lock), and it looks busy, not pressable (index.css, .btn[data-busy])
      disabled={props.disabled}
      aria-disabled={blocked || busy ? true : undefined}
      aria-busy={busy || undefined}
      data-busy={busy || undefined}
      {...dataAttributes(props.data)}
      className={cx(props.bare ? busy && "cursor-default opacity-60" : "btn", props.className, blocked && "cursor-not-allowed", blocked && props.bare && "!text-fg-faint")}
      // a key held down on the button is one press, not one for every repeat of the key
      onKeyDown={(event) => heldKey(event) && event.preventDefault()}
      onClick={async (event) => {
        // Enter and Space press and release at once: no pointer went down for them
        const was = event.detail === 0 ? null : pressed.current;
        pressed.current = null;
        // already on its way, just answered, or the second click of a double: nothing is sent twice (../pressGuard.ts)
        if (flying.current || busy || secondOfDouble(event)) return;
        if (blocked) {
          props.onError?.(blocked);
          return;
        }
        const moved = was && heldMoved(was, isFor());
        if (moved) {
          props.onError?.(moved);
          return;
        }
        flying.current = true;
        setBusy(true);
        // why the press before was not sent is not said beside "Sending…"
        props.onError?.("");
        try {
          await props.onClick();
        } catch (error) {
          props.onError?.(explainError(error));
        } finally {
          setBusy(false);
          setTimeout(() => (flying.current = false), holdAfterAnswer());
        }
      }}
    >
      {busy && props.busyLabel ? props.busyLabel : props.children}
    </button>
  );
}

/**
 * An error next to the control it belongs to. The first line says what happened and what to do;
 * an exchange refusal keeps the exchange's own words under it, smaller.
 */
export function ErrorLine(props: { message: string }) {
  if (!props.message) return null;
  const [first, ...rest] = props.message.split("\n");
  return (
    // an exchange's answer can hold a long unbroken token: it wraps inside the form, never widens it
    <div data-error-line className="break-words rounded-ctl border border-ask/40 bg-ask/10 px-2 py-1 text-read text-ask">
      {first}
      {rest.length > 0 && <div className="mt-0.5 whitespace-pre-line text-read opacity-80">{rest.join("\n")}</div>}
    </div>
  );
}

/**
 * What a folded task card still says under its header: why the task failed, a warning of its own, why its button did not work (`foldedNotes` of
 * ../taskCards.ts). One line each, cut to the card's width; the whole text is the line's title, and the card says it in full when it is opened.
 */
export function FoldedNotes(props: { notes: readonly { text: string; tone: "bad" | "warn" }[] }) {
  if (props.notes.length === 0) return null;
  return (
    <div className="space-y-0.5 px-3 pb-1 pt-0.5 text-read" data-folded-notes>
      {props.notes.map((note, i) => {
        const text = explain(note.text);
        return (
          <div key={i} className={cx("truncate", note.tone === "bad" ? "text-ask" : "text-amber")} title={text} role="status">
            {text.split("\n")[0]}
          </div>
        );
      })}
    </div>
  );
}

/**
 * The attributes a field of an amount takes while share mode hides amounts (src/shareMode.ts): dots in a field nobody is typing in, the number it
 * holds while it has the focus. Spread it into the `<input>` after its own `value` and `type`; `value` is the field's text.
 */
export function useAmountField(value: string, enabled = true): InputHTMLAttributes<HTMLInputElement> {
  const state = useShare();
  const [focused, setFocused] = useState(false);
  const hidden = enabled && state.on && state.amounts && !focused && value !== "";
  return { onFocus: () => setFocused(true), onBlur: () => setFocused(false), ...(hidden ? { type: "text", value: MASK, readOnly: true } : {}) };
}

export function NumberInput(props: {
  value: string;
  onChange: (value: string) => void;
  suffix?: string;
  placeholder?: string;
  step?: string;
  /** the value would be refused: red border (the reason is shown by the Field) */
  invalid?: boolean;
  /** what the field is, for its tooltip and for a reader that cannot see its label */
  title?: string;
  /** greyed and not editable (a value that does not apply in the mode that is on) */
  disabled?: boolean;
  /** does not apply now (a limit that is off) but still editable: the input is dimmed, its unit label is not (the label and the hint around it stay at their own ink) */
  dim?: boolean;
  /** not a number: a time of day */
  text?: boolean;
  /** the number alone, right-aligned: the frame around it (a `.field-box`) and its unit are drawn by the caller; `suffix` still says what the number is */
  bare?: boolean;
}) {
  // Share mode: a field of an amount (its unit is dollars or a coin) shows dots until it has the focus, and what is typed while it has it
  const state = useShare();
  const [focused, setFocused] = useState(false);
  const hidden = state.on && state.amounts && !focused && props.value !== "" && isAmountUnit(props.suffix);
  // a time of day is no number to be replaced as a whole
  const Input = props.text ? "input" : WholeInput;
  return (
    <div className="relative">
      <Input
        className={cx(props.bare ? "num w-full min-w-0 border-0 bg-transparent p-0 text-right font-medium outline-none" : "field pr-10", props.invalid && (props.bare ? "text-ask" : "field-bad"), props.bare && !props.invalid && "text-fg-strong", props.disabled && "cursor-not-allowed opacity-50", props.dim && !props.disabled && "opacity-50")}
        disabled={props.disabled}
        aria-invalid={props.invalid || undefined}
        title={props.title}
        aria-label={props.title}
        type={hidden || props.text ? "text" : "number"}
        inputMode={props.text ? "text" : "decimal"}
        step={props.step ?? "any"}
        value={hidden ? MASK : props.value}
        readOnly={hidden || undefined}
        placeholder={props.placeholder}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(event) => props.onChange(event.target.value)}
      />
      {props.suffix && !props.bare && <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-caption uppercase tracking-wider text-fg-faint">{props.suffix}</span>}
    </div>
  );
}

/**
 * A price field that accepts a click in the order book: it becomes the click target when focused
 * (or right away with `claim`), and `onPick` runs after a price was dropped into it.
 */
export function PriceInput(props: {
  id: string;
  /** the market the price is of: a price picked on another market's chart or book is not this field's */
  coin: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  suffix?: string;
  claim?: boolean;
  onPick?: () => void;
  /** the number alone, right-aligned: the frame around it (a `.field-box`) is drawn by the caller */
  bare?: boolean;
}) {
  const wrapper = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  // the price of an order of the person's: dots in share mode while the field is not being typed in
  const hide = useAmountField(props.value);
  const claim = () =>
    setPriceTarget({
      id: props.id,
      coin: props.coin,
      label: props.label,
      set: (px) => {
        latest.current.onChange(px);
        latest.current.onPick?.();
        // a price that comes into the field while the cursor stands in it is taken whole, as by a click
        takeWhole(wrapper.current?.querySelector("input"));
      },
      element: wrapper.current,
    });
  useEffect(() => {
    if (props.claim) claim();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.claim, props.id, props.label]);
  // a field that waits and moves to another market waits for that market's price
  useLayoutEffect(() => retargetPrice(props.id, props.coin, props.label), [props.id, props.coin, props.label]);
  useEffect(() => () => clearPriceTarget(props.id), [props.id]);
  return (
    <div ref={wrapper} className="relative">
      <WholeInput
        data-price-field={props.id}
        className={props.bare ? "num w-full min-w-0 border-0 bg-transparent p-0 text-right font-medium outline-none" : "field pr-10"}
        aria-label={props.bare ? props.label : undefined}
        type="number"
        inputMode="decimal"
        step="any"
        value={props.value}
        placeholder={props.placeholder}
        onChange={(event) => props.onChange(event.target.value)}
        {...hide}
        onFocus={(event) => {
          hide.onFocus?.(event);
          claim();
        }}
      />
      {props.suffix && <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-caption uppercase tracking-wider text-fg-faint">{props.suffix}</span>}
    </div>
  );
}

/** A destructive action that needs a second click within three seconds. */
export function ConfirmButton(props: {
  onConfirm: () => Promise<unknown>;
  children: ReactNode;
  confirmLabel: string;
  className?: string;
  title?: string;
  disabled?: boolean;
  onError?: (message: string) => void;
  /** the same action is on its way from somewhere else: held like a confirmed click of this button */
  busy?: boolean;
  /** shown instead of the label while the action is on its way */
  busyLabel?: ReactNode;
  /** v1.3: the button held down this long confirms by itself (the button fills while it is held); two presses still do */
  holdMs?: number;
  /** a kill switch, whose title says "click twice": a double click is the first press and the answer. Everywhere else it is one press, and asks */
  twice?: boolean;
}) {
  const [armed, setArmed] = useState(false);
  const [own, setBusy] = useState(false);
  const busy = own || !!props.busy;
  // taken in the confirming press itself, as in ActionButton: a press that arrives before the next render finds it taken
  const flying = useRef(false);
  const [holding, setHolding] = useState(false);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // when a hold confirmed: the click that the release of the pointer makes is the end of that hold, not a first press
  const heldAt = useRef(0);
  const confirmNow = async () => {
    if (flying.current) return;
    setArmed(false);
    flying.current = true;
    setBusy(true);
    props.onError?.("");
    try {
      await props.onConfirm();
    } catch (error) {
      props.onError?.(explainError(error));
    } finally {
      flying.current = false;
      setBusy(false);
    }
  };
  const stopHold = () => {
    if (holdTimer.current !== null) {
      clearTimeout(holdTimer.current);
      holdTimer.current = null;
    }
    setHolding(false);
  };
  useEffect(() => stopHold, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(timer);
  }, [armed]);
  return (
    <button
      type="button"
      title={props.title}
      // held while the confirmed action is on its way, but not `disabled` (as ActionButton, and for the same reason: FLATTEN ALL is pressed from the keyboard,
      // and the person who confirmed it with Enter must still be on the button when it is done); presses are ignored below, and it looks busy, not pressable
      disabled={props.disabled}
      aria-disabled={busy ? true : undefined}
      aria-busy={busy || undefined}
      data-busy={busy || undefined}
      className={cx("btn whitespace-nowrap", props.className, armed && "pulse")}
      data-holding={holding || undefined}
      style={props.holdMs ? ({ "--hold-ms": `${props.holdMs}ms` } as CSSProperties) : undefined}
      onPointerDown={(event) => {
        if (!props.holdMs || event.button !== 0 || flying.current || busy || props.disabled) return;
        setHolding(true);
        holdTimer.current = setTimeout(() => {
          holdTimer.current = null;
          setHolding(false);
          heldAt.current = Date.now();
          void confirmNow();
        }, props.holdMs);
      }}
      onPointerUp={stopHold}
      onPointerLeave={stopHold}
      onPointerCancel={stopHold}
      onClick={(event) => {
        // on its way: a press neither arms the button again nor confirms twice
        if (flying.current || busy) return;
        if (Date.now() - heldAt.current < 600) return;
        // the second click of a double does not answer the question the first one asked, with repeat clicks allowed too (v1.3.1)
        if (!props.twice && secondOfDouble(event, false)) return;
        if (!armed) {
          setArmed(true);
          return;
        }
        void confirmNow();
      }}
    >
      {/* the question of the second click is usually the longest word the button says: an unseen copy of it (the ::after, so it is no text of the button)
          holds the button's width from the first click, whatever font draws it, and nothing around the button shifts when it asks */}
      <span className="inline-grid justify-items-center after:invisible after:col-start-1 after:row-start-1 after:h-0 after:overflow-hidden after:content-[attr(data-twin)]" data-twin={props.confirmLabel}>
        <span className="col-start-1 row-start-1">{busy && props.busyLabel ? props.busyLabel : armed ? props.confirmLabel : props.children}</span>
      </span>
    </button>
  );
}

/**
 * The network an action goes to, on the button that confirms it: TESTNET graphite, MAINNET amber
 * (the tones of the header's network switch). `inked`: it stands on the lime button, where amber cannot be read: the button's own ink.
 */
export function NetworkBadge(props: { network: Network; inked?: boolean; className?: string }) {
  return (
    <span
      className={cx(
        "shrink-0 rounded-[3px] border px-1 font-sans text-caption font-bold uppercase leading-[14px] tracking-[0.12em]",
        props.inked ? "border-current text-inherit" : props.network === "mainnet" ? "border-amber/60 bg-amber/15 text-amber" : "border-ink-600 bg-ink-900 text-fg",
        props.className,
      )}
    >
      {props.network.toUpperCase()}
    </span>
  );
}

/** What a dialog sends to an element marked `data-keeps-escape` (an open list in it) instead of closing on Esc. */
export const KEPT_ESCAPE = "kerf:kept-escape";

/**
 * The shell of every dialog of the desk (v1.2.1): a card (`.modal`) over the dimmed page (`.modal-veil`) with a header (its name, a badge
 * if it has one, a close button at the right), a body that scrolls on its own when it is taller than the window, and a foot for the
 * buttons (Cancel on the left of the one main button, right-aligned). Esc and a click on the veil close it - and only it: the key and the
 * click are taken here, so the window behind (Setup, a menu) stays open - the Tab key goes round inside it, the focus comes back to
 * where it was when it closes, and it never needs a sideways scroll. \`busy\` holds it shut while a request is on its way.
 */
export function Modal(props: {
  title: ReactNode;
  /** a second line under the title: one short grey sentence */
  sub?: ReactNode;
  /** what a reader that cannot see the title hears; the title itself when it is plain text */
  label?: string;
  onClose: () => void;
  children: ReactNode;
  /** the buttons of the foot (a \`.modal-ft\` row): Cancel first, the main button last */
  footer?: ReactNode;
  /** a small tag after the title (the network an action goes to) */
  badge?: ReactNode;
  /** at the right of the head, before the cross: one figure of the window */
  aside?: ReactNode;
  /** the width of the card: a number is pixels, a string is CSS */
  width?: number | string;
  /** a request is on its way: neither Esc nor the veil closes the dialog */
  busy?: boolean;
  /** what has the focus when it opens (Cancel of a question); the close button when absent */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Enter does nothing but on the element that had the focus first: a stray key never answers the question */
  guardEnter?: boolean;
  /** the layer, as a class (the dialog of a dialog is above its parent) */
  layer?: string;
  /** CANCEL ALL and FLATTEN ALL of the page stay open over the veil and are the last two stops of the focus (default; header/killPass.ts) */
  killSwitches?: boolean;
  /**
   * The header's close button says Close (the default). `false` draws the word instead of typing it, as the toast's cross is drawn: the
   * dialog's text is then its title, its body and its foot alone (a question whose words are read or matched as one block).
   */
  closeText?: boolean;
  /** more data-* attributes of the card, by the part after "data-" */
  data?: Record<string, string>;
  className?: string;
  bodyClassName?: string;
}) {
  const bodyId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const veil = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const latest = useRef(props);
  latest.current = props;
  useKillPass(veil, props.killSwitches !== false);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    (latest.current.initialFocus?.current ?? close.current)?.focus();
    return () => before?.focus?.();
  }, []);

  useEffect(() => {
    // In the capture phase and stopped here: the key belongs to this dialog, not to the Setup window or the menu it was opened from.
    const onKey = (event: KeyboardEvent) => {
      const now = latest.current;
      if (event.key === "Escape") {
        event.stopImmediatePropagation();
        // an open list inside the dialog (the market picker of a bot) closes first, the dialog on the next Esc
        const keeper = (event.target as Element | null)?.closest?.("[data-keeps-escape]");
        if (keeper) keeper.dispatchEvent(new Event(KEPT_ESCAPE));
        else if (!now.busy) now.onClose();
      } else if (event.key === "Enter") {
        // Enter on the first-focused button does what that button does; anywhere else it does nothing (when guarded): the two kill switches are buttons of their own
        if (now.guardEnter && document.activeElement !== (now.initialFocus?.current ?? close.current) && !(now.killSwitches !== false && isKillSwitch(document.activeElement))) event.preventDefault();
      } else {
        // the focus stays inside: the buttons and the fields of the dialog, then CANCEL ALL and FLATTEN ALL of the page behind it
        trapTab(event, panel.current, now.killSwitches !== false);
      }
    };
    return holdKeys(onKey);
  }, []);

  const data = Object.fromEntries(Object.entries(props.data ?? {}).map(([name, value]) => [`data-${name}`, value]));
  const label = props.label ?? (typeof props.title === "string" ? props.title : undefined);
  // A portal: the header is a size container, and a fixed box inside one is laid out against it, not against the window.
  return createPortal(
    <div
      ref={veil}
      data-overlay
      className={cx("modal-veil pb-6 pt-[8vh]", props.layer ?? "z-[65]")}
      onMouseDown={(event) => {
        // not a click outside the window or menu this dialog was opened from
        event.stopPropagation();
        // the second press of a double click on what opened the window lands here: it is not a press beside the window
        if (!props.busy && event.detail < 2) props.onClose();
      }}
    >
      <div
        ref={panel}
        className={cx("modal pop-in", props.className)}
        style={{ width: props.width ?? 440, maxHeight: "calc(92vh - 24px)" }}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-describedby={bodyId}
        onMouseDown={(event) => event.stopPropagation()}
        {...data}
      >
        <div className="modal-hd">
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-3">
              <h2 className="modal-title">{props.title}</h2>
              {props.badge}
            </div>
            {props.sub && (
              <p className="modal-sub" data-modal-sub>
                {props.sub}
              </p>
            )}
          </div>
          {props.aside}
          {/* the one close of every window: the drawn cross. `closeText`: its word is also in the text of the window, for whoever reads it */}
          <button ref={close} type="button" className="btn btn-icon btn-ghost -mr-1 shrink-0" aria-label="Close" title="Close (Esc)" disabled={props.busy} onClick={props.onClose} data-modal-close>
            <CloseIcon size={14} />
            {props.closeText === false ? null : <span className="sr-only">Close</span>}
          </button>
        </div>
        <div id={bodyId} className={cx("modal-body overflow-y-auto", props.bodyClassName)}>
          {props.children}
        </div>
        {props.footer && <div className="modal-ft">{props.footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/**
 * An in-page confirmation. The focus starts on Cancel; Esc and a click outside cancel; Enter never
 * confirms. The confirm button carries the network badge when the action is tied to a network, and
 * is red for a destructive one (\`danger\`). \`onConfirm\` runs the action: the dialog closes when it
 * resolves and shows the reason when it rejects.
 */
export function ConfirmDialog(props: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  network?: Network;
  danger?: boolean;
  /** it sends an order: the question is of the desk it was asked on, and is over when the desk goes to another mode, network or account */
  order?: boolean;
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cancel = useRef<HTMLButtonElement>(null);
  const flying = useRef(false);
  const [askedOn] = useState(deskShown);
  const onDesk = useDeskShown();
  /** Closes the question when it is not of this desk any more; what has been sent already is not touched. */
  const over = () => {
    const why = props.order && !flying.current ? deskMoved(askedOn, deskNow()) : null;
    if (why === null) return false;
    toast(`${props.title.replace(/\?$/, "")}: ${why}`, "warn");
    props.onClose();
    return true;
  };
  useEffect(() => {
    over();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onDesk]);

  const run = async () => {
    // the lock is taken in the press itself: a second press that arrives before the dialog has drawn `busy` sends nothing
    if (flying.current || over()) return;
    flying.current = true;
    setBusy(true);
    setError("");
    try {
      await props.onConfirm();
      props.onClose();
    } catch (e) {
      setError(explainError(e));
      flying.current = false;
      setBusy(false);
    }
  };

  return (
    <Modal
      title={props.title}
      onClose={props.onClose}
      busy={busy}
      initialFocus={cancel}
      guardEnter
      closeText={false}
      footer={
        <>
          <button ref={cancel} type="button" className="btn" disabled={busy} onClick={props.onClose}>
            Cancel
          </button>
          <button type="button" className={cx("btn", props.danger ? "btn-ask" : "btn-lime")} disabled={busy} onClick={(event) => !secondOfDouble(event, false) && void run()}>
            {props.network && <NetworkBadge network={props.network} inked={!props.danger} />}
            {props.confirmLabel}
          </button>
        </>
      }
    >
      <div className="space-y-2">
        {props.children}
        <ErrorLine message={error} />
      </div>
    </Modal>
  );
}

/** "maker 0.30 + builder 0.20 = 0.50 vs taker 0.90 -> +0.40 bps" - the fee edge before spread. */
export function FeeEdge(props: { taker: number; maker: number; builder: number; simulated?: boolean; compact?: boolean }) {
  const all = props.maker + props.builder;
  // round first: an edge of -0.001 bps is "+0.00", not "-0.00"
  const edge = rounded(props.taker - all, 2);
  return (
    <div className={cx("num rounded-ctl border px-2 py-1.5 text-read", edge >= 0 ? "inset" : "border-amber/40 bg-amber/[0.07]")}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 text-fg-dim">
          <span className="whitespace-nowrap">maker {fmtFixed(props.maker, 2)}</span> <span className="whitespace-nowrap">+ builder {fmtFixed(props.builder, 2)}</span>
          {props.simulated && <span className="whitespace-nowrap text-fg-faint"> (sim)</span>} <span className="whitespace-nowrap">= {fmtFixed(all, 2)}</span>{" "}
          <span className="whitespace-nowrap">vs taker {fmtFixed(props.taker, 2)}</span>
        </span>
        <span className={cx("shrink-0 whitespace-nowrap text-read font-bold", edge >= 0 ? "text-bid" : "text-amber")}>
          {edge >= 0 ? "+" : ""}
          {edge.toFixed(2)} bps
        </span>
      </div>
      {!props.compact && <div className="mt-0.5 text-fg-faint">fee edge of a maker fill over a taker fill, before the spread you also save</div>}
    </div>
  );
}

/**
 * One line that may not fit its place: cut with an ellipsis, with the whole text in its tooltip.
 * The tooltip is read from what is on screen after every render, so it never goes stale.
 */
export function Truncated(props: { className?: string; children: ReactNode; /** a tooltip of its own, said instead of the text */ title?: string; /** at text 14 and up it wraps instead of ending in an ellipsis */ "data-wrap-large"?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = ref.current;
    const text = props.title ?? element?.textContent ?? "";
    if (element && element.title !== text) element.title = text;
  });
  return (
    <span ref={ref} className={cx("block truncate", props.className)} data-wrap-large={props["data-wrap-large"] ? "" : undefined}>
      {props.children}
    </span>
  );
}

// Secondary settings, folded by default; the summary line shows the current values. Open state is
// remembered per form (best effort: storage may be unavailable).
export function Disclosure(props: { id: string; title: string; summary: ReactNode; children: ReactNode; /** the summary wraps onto more lines instead of ending in an ellipsis (a summary whose values must all be read) */ wrap?: boolean }) {
  const key = `kerf.open.${props.id}`;
  const [open, setOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(key, next ? "1" : "0");
    } catch {
      // the fold still works for this page
    }
  };
  return (
    <div className="rounded-ctl border border-ink-600 bg-elevated">
      <button type="button" onClick={toggle} className="flex w-full items-center gap-2 rounded-ctl bg-ctl px-2.5 py-1.5 text-left hover:bg-ink-650" aria-expanded={open} title={`${open ? "Fold" : "Unfold"}: ${props.title}`}>
        <span className="min-w-0 flex-1">
          <span className="label block whitespace-nowrap text-fg">{props.title}</span>
          {!open && (props.wrap ? <span className="num block break-words text-read text-fg-dim" data-disclosure-summary>{props.summary}</span> : <Truncated className="num text-read text-fg-dim">{props.summary}</Truncated>)}
        </span>
        <Arrow open={open} className="text-fg-dim" />
      </button>
      {open && <div className="space-y-2 border-t border-line p-2">{props.children}</div>}
    </div>
  );
}

/**
 * The line under an order button that says where the order goes: PAPER says so (useful, and quiet).
 * LIVE says nothing here: the header's LIVE chip is the one calm indication, and a red caption under
 * every button of every form only nagged. The sandbox says nothing either: its chip in the bar is the
 * one place it says it is a sandbox. What a form puts `before` the note stays, on its own and without
 * the dangling separator.
 */
export function ExecNote(props: { paper: boolean; before?: ReactNode }) {
  const sandbox = useStore((s) => s.hello?.sandbox);
  const network = useStore((s) => s.hello?.network);
  const live = !props.paper && !sandbox;
  const note = execNote(props.paper, sandbox, network);
  const before = !note && typeof props.before === "string" ? props.before.replace(/\s*·\s*$/, "") : props.before;
  if (!note && !before) return null;
  return (
    <div className="text-center text-read text-fg-faint" data-exec-line={sandbox ? "sandbox" : live ? "live" : "paper"}>
      {before}
      {note && (
        <span data-exec-note={sandbox ? "sandbox" : "paper"}>
          {note}
        </span>
      )}
    </div>
  );
}

/** "SIZE (USD) | MAX RISK ($)" switch shared by the Smart Maker, Ladder and Pairs forms. */
export function SizingSwitch(props: { value: "usd" | "risk"; onChange: (value: "usd" | "risk") => void }) {
  return (
    <div className="seg-group seg-group-sm grid-flow-col">
      {(
        [
          ["usd", "Size (USD)"],
          ["risk", "Max risk ($)"],
        ] as const
      ).map(([value, label]) => (
        <button key={value} type="button" aria-pressed={props.value === value} onClick={() => props.onChange(value)} className={cx("seg px-2", props.value === value && "seg-on")}>
          {label}
        </button>
      ))}
    </div>
  );
}

export const OFFSET_LABEL: Record<number, string> = { [-1]: "Improve BBO", 0: "Join BBO", 1: "+1 tick", 2: "+2 ticks" };

/** Where a post-only order rests against the best bid / ask, shared by the Smart Maker and Passive TWAP forms. */
/** `auto`: without an offset the order keeps the price of urgency Normal, a tick inside the spread where there is room, and does not join the best price. */
export function OffsetField(props: { value: number; onChange: (ticks: number) => void; auto?: boolean }) {
  return (
    <Field label="Price offset" hint={props.auto ? "auto: a tick inside the spread" : "ticks from best bid/ask"}>
      <Segmented
        value={props.value}
        onChange={props.onChange}
        options={[
          { value: -1, label: "improve" },
          { value: 0, label: props.auto ? "auto" : "join" },
          { value: 1, label: "+1" },
          { value: 2, label: "+2" },
        ]}
      />
    </Field>
  );
}

/** A card of the desk: a surface with a light header (title, optional controls on the right). */
export function Card(props: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string; bodyClassName?: string }) {
  return (
    <section className={cx("panel flex min-h-0 flex-col", props.className)}>
      <div className="panel-hd">
        <span className="panel-title min-w-0 truncate">{props.title}</span>
        <span className="flex-1" />
        {props.aside}
      </div>
      <div className={cx("min-h-0 flex-1", props.bodyClassName)}>{props.children}</div>
    </section>
  );
}
