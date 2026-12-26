// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Hotkeys: every action of the desk with its key. Record a new combination (Esc cancels, Backspace clears the
// binding), see a key that two actions would share and decide (Replace takes it from the other action, Cancel leaves both),
// a combination the browser or the system keeps for itself is refused with the reason, and every action goes back to its
// default alone or all at once (the second asks). What is kept is the section `hotkeys` of the settings, with its version.

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { cx } from "../format";
import { currentBindings, recordingKey, resetAllBindings, saveBindings, useBindings } from "../hotkeyBindings";
import { ACTIONS, ACTION_GROUPS, ALT_SHIFT_NOTE, bindingProblem, comboOfEvent, conflictsOf, defaultBindings, holdersOf, isAltGraph, isAltShiftChord, parseCombo, printCombo, withBinding, type ActionSpec, type Bindings, type Combo } from "../hotkeyCatalog";
import { actionWhat, isLabsAction, useLabs } from "../labs";
import { readPref, writePref } from "../prefs";
import { setupFocus } from "../setupTab";
import { setExecHotkeys, useStore } from "../store";
import { ConfirmButton, EmptyState } from "./ui";
import { Details, Note, StateWord, WarnSign } from "./setup/shared";

/** Remembers in this browser that the person has read the note about the keys of v1.2.0 (the value is "1"). */
export const KEYS_NOTE_PREF = "kerf.hotkeys.v120-note";

/** Every key that is held down on its own: a keydown of one is no combination yet, it only shows the caps. AltGr is one on a layout that has it. */
const MODIFIER_KEYS = ["Shift", "Control", "Alt", "AltGraph", "Meta"];

/** The keys of a printed combination as caps: `Ctrl+Shift+B` is three; `?` is one. */
export function capsOf(text: string): string[] {
  if (text === "?") return ["?"];
  const combo = parseCombo(text);
  if (!combo) return [];
  return [combo.ctrl && "Ctrl", combo.alt && "Alt", combo.shift && "Shift", combo.meta && "Cmd", combo.key].filter((cap): cap is string => Boolean(cap));
}

function KeyCaps(props: { text: string; className?: string }) {
  const caps = capsOf(props.text);
  if (caps.length === 0) return <span className="text-read text-fg-dim">No key</span>;
  return (
    <span className={cx("inline-flex flex-wrap items-center gap-0.5", props.className)} data-key-caps={props.text}>
      {caps.map((cap, index) => (
        <kbd key={index} className="num rounded-[3px] border border-ink-600 bg-input px-1.5 py-px text-read font-semibold text-fg-strong">
          {cap}
        </kbd>
      ))}
    </span>
  );
}

/** The modifiers a keydown holds, as the caps shown while a combination is being recorded. */
function heldCaps(event: KeyboardEvent): string[] {
  return [event.ctrlKey && "Ctrl", event.altKey && "Alt", event.shiftKey && "Shift", event.metaKey && "Cmd"].filter((cap): cap is string => Boolean(cap));
}

/** What each group of keys is for, in one line, under its name. */
const GROUP_WORDS: Record<string, string> = {
  Trading: "Keys that place and cancel orders. They wait for the execution switch.",
  Positions: "Keys that close, flatten or protect a position. They wait for the execution switch.",
  Chart: "Timeframes, scale and drawing tools. They never wait for the execution switch.",
  Navigation: "Workspaces, pages and panels. They never wait for the execution switch.",
};

/** A combination that would sit on two actions at once: nothing is saved until the user chooses. */
interface Pending {
  id: string;
  combo: Combo;
  holders: ActionSpec[];
}

/** One action of the list: its label, what it does, its key as caps, Record and Reset, and (on a conflict or a refusal) what is wrong and what to do. */
function Row(props: {
  action: ActionSpec;
  text: string;
  recording: boolean;
  held: string[];
  conflictWith: string[];
  problem: string | null;
  pending: Pending | null;
  onRecord: () => void;
  onReset: () => void;
  onResolve: (replace: boolean) => void;
}) {
  const { action, text } = props;
  const what = actionWhat(action, useLabs());
  const isDefault = text === action.default;
  const shared = props.conflictWith.length > 0;
  const incoming = props.pending?.id === action.id;
  // the key of this row, or the one that waits for the person's choice on it, is an Alt+Shift chord: it is theirs to keep, but it may never arrive
  const altShift = isAltShiftChord(text) || (incoming && isAltShiftChord(props.pending ? printCombo(props.pending.combo) : ""));
  return (
    <div
      data-setup-control={`hotkey:${action.id}`}
      data-hotkey-row={action.id}
      data-hotkey-key={text}
      data-conflict={shared || undefined}
      data-recording={props.recording || undefined}
      className={cx("border-b border-line px-4 py-2 last:border-b-0", shared && "bg-amber/10")}
    >
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-read font-semibold text-fg-strong" title={action.label}>
            {action.label}
          </div>
          {/* what the key does, whole: a long one takes a second line instead of ending in an ellipsis */}
          <div className="text-read leading-snug text-fg-dim" data-hotkey-what>
            {what}
          </div>
        </div>
        <div className="flex w-[196px] shrink-0 items-center justify-end gap-1 text-right" data-hotkey-binding>
          {props.recording ? (
            <span className="inline-flex items-center gap-0.5 text-read text-fg" data-hotkey-recording>
              {props.held.map((cap) => (
                <kbd key={cap} className="num rounded-[3px] border border-ink-600 bg-input px-1.5 py-px text-read font-semibold text-fg-strong">
                  {cap}
                </kbd>
              ))}
              <span className="pulse px-1">{props.held.length > 0 ? "+ key" : "Press the new key"}</span>
            </span>
          ) : (
            <KeyCaps text={text} />
          )}
        </div>
        <div className="flex w-[132px] shrink-0 justify-end gap-1">
          <button type="button" className={cx("btn btn-sm !px-2", props.recording && "btn-strong")} data-hotkey-record onClick={props.onRecord} title={props.recording ? "Esc cancels, Backspace clears the binding" : `Record a new key for ${action.label}`}>
            {props.recording ? "Cancel" : "Record"}
          </button>
          <button type="button" className="btn btn-sm !px-2" data-hotkey-reset disabled={isDefault && !shared} onClick={props.onReset} title={action.default ? `Back to ${action.default}` : "Back to no key"}>
            Reset
          </button>
        </div>
      </div>
      {props.recording && <div className="mt-1 text-read text-fg-dim">Press the combination. Esc cancels, Backspace removes the key of this action.</div>}
      {altShift && (
        <div className="mt-1 flex items-start gap-1.5 text-read text-amber" data-hotkey-altshift>
          <WarnSign />
          {ALT_SHIFT_NOTE}
        </div>
      )}
      {props.problem && (
        <div className="mt-1 flex items-start gap-1.5 text-read text-ask" data-hotkey-problem role="alert">
          <WarnSign />
          {props.problem}
        </div>
      )}
      {shared && !incoming && (
        <div className="mt-1 flex items-start gap-1.5 text-read text-amber" data-hotkey-conflict>
          <WarnSign />
          {props.pending ? `${printCombo(props.pending.combo)} would also be the key of ${ACTIONS.find((candidate) => candidate.id === props.pending?.id)?.label}.` : `The same key as ${props.conflictWith.map((id) => ACTIONS.find((candidate) => candidate.id === id)?.label).join(", ")}.`}
        </div>
      )}
      {incoming && props.pending && (
        <div className="mt-1 flex flex-wrap items-center gap-2 text-read text-amber" data-hotkey-conflict data-hotkey-pending>
          <WarnSign />
          <span className="min-w-0 flex-1">
            <span className="num font-semibold">{printCombo(props.pending.combo)}</span> is the key of {props.pending.holders.map((holder) => holder.label).join(", ")}. Replace takes it from {props.pending.holders.length === 1 ? "that action" : "those actions"}; nothing is saved until you choose.
          </span>
          <button type="button" className="btn btn-sm btn-strong !px-2" data-hotkey-replace onClick={() => props.onResolve(true)}>
            Replace
          </button>
          <button type="button" className="btn btn-sm !px-2" data-hotkey-cancel onClick={() => props.onResolve(false)}>
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * The switch of the execution keys: ONE element with `role="switch"`, `aria-checked` and the stable name "Execution hotkeys" (the state is
 * `aria-checked`, so the ON / OFF word is not part of the name, and the hint is its description). The words and the hint look as they did.
 */
function ExecSwitch(props: { checked: boolean; onChange: (checked: boolean) => void; hint: string; hintId: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label="Execution hotkeys"
      aria-describedby={props.hintId}
      title={`Execution hotkeys: ${props.checked ? "On" : "Off"}. ${props.hint}`}
      data-exec-hotkeys-toggle
      onClick={() => props.onChange(!props.checked)}
      className="group target-sm flex shrink-0 items-center rounded-full"
    >
      <span className={cx("flex h-[18px] w-8 items-center rounded-full border px-0.5 transition-colors", props.checked ? "sw-on justify-end" : "sw-off justify-start", !props.checked && "group-hover:border-fg-faint")}>
        <span className={cx("h-3 w-3 rounded-full", props.checked ? "sw-knob-on" : "sw-knob-off")} />
      </span>
    </button>
  );
}

/** One line, until the person has read it (kept in this browser): where the keys that trade went in v1.2.0 and which ones lost their key. */
function KeysNote() {
  const [open, setOpen] = useState(() => readPref(KEYS_NOTE_PREF, "") !== "1");
  if (!open) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-card border border-amber/40 bg-amber/10 px-4 py-2.5 text-read text-fg" data-hotkey-v120-note role="note">
      <span className="min-w-0 flex-1">
        Since v1.2.0 the keys that trade use Ctrl+Alt instead of Alt+Shift, because Windows switches the keyboard layout with Alt+Shift. Close 25 / 50 / 75 / 100% have no default key now: bind your own below.
      </span>
      <button
        type="button"
        className="btn"
        data-hotkey-v120-got-it
        onClick={() => {
          writePref(KEYS_NOTE_PREF, "1");
          setOpen(false);
        }}
      >
        Got it
      </button>
    </div>
  );
}

/** The words a filter matches a row on. */
function rowText(action: ActionSpec, key: string): string {
  return `${action.label} ${action.what} ${action.id.replace(/_/g, " ")} ${action.group} ${key}`.toLowerCase();
}

export function HotkeyEditor() {
  const bindings = useBindings();
  // the keys of the Edge Radar and Pairs pages belong to Labs modules: not listed while the Experimental / Labs switch is off
  const labs = useLabs();
  const actions = useMemo(() => ACTIONS.filter((action) => labs || !isLabsAction(action.id)), [labs]);
  const execHotkeys = useStore((s) => s.execHotkeys);
  const [filter, setFilter] = useState("");
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [held, setHeld] = useState<string[]>([]);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<Pending | null>(null);
  const focus = setupFocus.use();
  const latest = useRef({ recordingId, bindings });
  latest.current = { recordingId, bindings };

  // a search hit on one action of the list shows that action: the filter lets go of it
  useEffect(() => {
    if (focus?.control.startsWith("hotkey:")) setFilter("");
  }, [focus]);

  const stop = () => {
    setRecordingId(null);
    setHeld([]);
    recordingKey.set(false);
  };
  // the keys of the desk stand back while a key is waited for, and are given back when the editor goes away
  useEffect(() => () => recordingKey.set(false), []);

  /**
   * Puts a combination ("" for none) on an action: at once when no other action holds it, else it waits for Replace or Cancel.
   * `refused`: the browser or the system keeps it (or a bare key would trade): the reason is on the row and nothing changed.
   */
  const attempt = (id: string, text: string): "saved" | "pending" | "refused" => {
    const action = ACTIONS.find((candidate) => candidate.id === id);
    if (!action) return "refused";
    const now = currentBindings();
    setProblems((all) => ({ ...all, [id]: "" }));
    if (text === "") {
      setPending(null);
      saveBindings(withBinding(now, id, ""));
      return "saved";
    }
    const combo = parseCombo(text);
    if (!combo) return "refused";
    const problem = bindingProblem(action, combo);
    if (problem) {
      setProblems((all) => ({ ...all, [id]: problem }));
      return "refused";
    }
    const holders = holdersOf(now, id, combo);
    if (holders.length > 0) {
      setPending({ id, combo, holders });
      return "pending";
    }
    setPending(null);
    saveBindings(withBinding(now, id, printCombo(combo)));
    return "saved";
  };

  const resolve = (replace: boolean) => {
    if (!pending) return;
    if (replace) {
      let next: Bindings = currentBindings();
      for (const holder of pending.holders) next = withBinding(next, holder.id, "");
      saveBindings(withBinding(next, pending.id, printCombo(pending.combo)));
    }
    setPending(null);
  };

  // recording: the keydown goes to this listener first and to nothing else
  useEffect(() => {
    if (!recordingId) return;
    recordingKey.set(true);
    const onKey = (event: KeyboardEvent) => {
      // the key is the editor's: neither the desk's hotkeys, nor a dialog's Esc, nor the browser's own shortcut may have it
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || event.isComposing) return;
      if (event.key === "Escape" && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
        stop();
        return;
      }
      if (event.key === "Backspace" && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
        const id = latest.current.recordingId as string;
        stop();
        attempt(id, "");
        return;
      }
      if (MODIFIER_KEYS.includes(event.key)) {
        setHeld(heldCaps(event));
        return;
      }
      const id = latest.current.recordingId as string;
      // AltGr arrives as Ctrl and Alt together, but it types a character: it is not the person's Ctrl+Alt, so nothing is recorded
      if (isAltGraph(event)) {
        setProblems((all) => ({ ...all, [id]: "AltGr is not Ctrl+Alt: on this layout it types a character. Use another combination." }));
        return;
      }
      const combo = comboOfEvent(event);
      if (!combo) {
        setProblems((all) => ({ ...all, [id]: "That key cannot be a hotkey: a letter, a digit, F1 to F12, a punctuation key or one of Enter, Tab, Space, the arrows, Home, End, Page Up and Page Down." }));
        return;
      }
      // a combination that is refused leaves the row waiting for another one; any other ends the recording
      if (attempt(id, printCombo(combo)) !== "refused") stop();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (MODIFIER_KEYS.includes(event.key)) setHeld(heldCaps(event));
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", stop);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recordingId]);

  const defaults = useMemo(() => defaultBindings(), []);
  const shared = useMemo(() => {
    const map = conflictsOf(bindings);
    // a key waiting for the user's choice is on both rows already
    if (pending) {
      map.set(pending.id, pending.holders.map((holder) => holder.id));
      for (const holder of pending.holders) map.set(holder.id, [...(map.get(holder.id) ?? []), pending.id]);
    }
    return map;
  }, [bindings, pending]);
  const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const visible = (action: ActionSpec) => words.length === 0 || words.every((word) => rowText(action, bindings[action.id] ?? "").includes(word));
  const changed = actions.filter((action) => bindings[action.id] !== defaults[action.id]).length;
  const cancelAllKey = bindings.cancel_all;
  const helpKey = bindings.hotkey_help;
  const hintId = useId();

  return (
    <div className="space-y-4" data-hotkey-editor data-setup-control="hotkey-editor">
      <section className="set-card" data-setup-control="exec-hotkeys-switch" data-setting-card>
        <div className="set-card-hd !items-center !border-b-0">
          <div className="min-w-0 flex-1">
            <h3 className="set-card-title" data-setting-name>
              Execution hotkeys
            </h3>
            <p id={hintId} className="set-card-hint" data-setting-hint>
              The keys that trade do nothing while this is off. The chart and navigation keys never wait for it.
            </p>
          </div>
          <StateWord on={execHotkeys} />
          <ExecSwitch checked={execHotkeys} onChange={setExecHotkeys} hint="The keys that trade (the Trading and Positions groups below) do nothing while this is off. The chart and navigation keys never wait for it." hintId={hintId} />
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line px-4 py-2.5 text-read text-fg-dim" data-hotkey-always-on>
          <span className="label">Always on</span>
          <span className="inline-flex items-center gap-1.5">
            Cancel All <KeyCaps text={cancelAllKey} />
          </span>
          <span className="inline-flex items-center gap-1.5">
            This list <KeyCaps text={helpKey} />
          </span>
          <span className="min-w-0 basis-full">Both work whatever the switch says. Neither works while you type in a field, and Cancel All also works behind a dialog.</span>
        </div>
      </section>
      <KeysNote />
      <div className="flex flex-wrap items-center gap-2">
        <input className="field min-w-[200px] flex-1" placeholder="Filter the actions: buy, close, chart, Alt+1" aria-label="Filter the hotkeys" data-hotkey-filter value={filter} onChange={(event) => setFilter(event.target.value)} />
        <span className="text-read text-fg-dim" data-hotkey-count>
          {changed === 0 ? "Every key is the default" : `${changed} changed`}
        </span>
        <ConfirmButton
          confirmLabel="Confirm: every key to its default"
          title="Puts every action back on the key it came with. Asks twice."
          disabled={changed === 0}
          onConfirm={async () => {
            stop();
            setPending(null);
            setProblems({});
            resetAllBindings();
          }}
        >
          Reset all to defaults
        </ConfirmButton>
      </div>
      {ACTION_GROUPS.map((group) => {
        const rows = actions.filter((action) => action.group === group && visible(action));
        if (rows.length === 0) return null;
        return (
          <section key={group} className="set-card overflow-hidden" data-hotkey-group={group} data-setting-card>
            <div className="set-card-hd !items-center">
              <div className="min-w-0 flex-1">
                <h3 className="set-card-title" data-setting-name>
                  {group}
                </h3>
                <p className="set-card-hint" data-setting-hint>
                  {GROUP_WORDS[group] ?? ""}
                </p>
              </div>
            </div>
            {rows.map((action) => (
              <Row
                key={action.id}
                action={action}
                text={bindings[action.id] ?? ""}
                recording={recordingId === action.id}
                held={recordingId === action.id ? held : []}
                conflictWith={shared.get(action.id) ?? []}
                problem={problems[action.id] || null}
                pending={pending}
                onRecord={() => {
                  if (recordingId === action.id) stop();
                  else {
                    setPending(null);
                    setHeld([]);
                    setRecordingId(action.id);
                  }
                }}
                onReset={() => {
                  stop();
                  attempt(action.id, action.default);
                }}
                onResolve={resolve}
              />
            ))}
          </section>
        );
      })}
      {words.length > 0 && actions.every((action) => !visible(action)) && <EmptyState name="no-action" title={`No action matches "${filter}"`} hint="Try another word, or clear the filter." />}
      <section className="set-card" data-setting-card data-hotkey-rules>
        <div className="set-card-hd !items-center !border-b-0">
          <div className="min-w-0 flex-1">
            <h3 className="set-card-title" data-setting-name>
              What a key can be
            </h3>
            <p className="set-card-hint" data-setting-hint>
              The rules for a combination, and what the browser or the system keeps for itself.
            </p>
          </div>
        </div>
        <Details id="key-rules" label="Rules for keys" className="border-t border-line px-4 py-2">
          <Note>
        A key needs a letter, a digit or another key, with Ctrl, Alt, Shift or Cmd where the action trades (F1 to F12 may stand alone; Esc is kept for closing menus and dialogs and never trades). The keys that trade are Ctrl+Alt combinations (the passive ones: Smart Maker, joins, Cancel Last, Chase Exit) or Ctrl+Shift combinations (market orders, Cancel All, Flatten All): none sits on Alt+Shift, because Windows switches the keyboard layout with it, none on a single Shift, and none on a digit. Close 25 / 50 / 75 / 100% and Reverse Position have no key until you give them one. Keys are matched by their position on the keyboard, so they work the same on an EN and a RU layout, with CapsLock on or after the layout was switched; a key pressed with AltGr is no Ctrl+Alt. Ctrl+W, Ctrl+T, Ctrl+N, Ctrl+Tab, Alt+F4, F5,
        Ctrl+R, Ctrl+L, Cmd+Q, Cmd+W and the like belong to the browser or the system and are refused. FLATTEN ALL on a key only opens its confirmation, unless Instant Flatten (no confirm) is on in Setup, Risk & Execution: then the key flattens at once. Changes are kept with the rest of your settings and reach every window of the desk.
          </Note>
        </Details>
      </section>
    </div>
  );
}
