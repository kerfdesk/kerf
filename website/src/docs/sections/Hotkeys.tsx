// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Hotkeys: the defaults of v1.2.1, grouped as ui/src/hotkeyCatalog.ts groups them, and the rules in plain words (docs/hotkeys.md,
// ui/src/hotkeys.ts gateKey, ui/src/hotkeyCatalog.ts). The list is src/docs/data/hotkeys.ts; tests/docs.test.mjs compares it with the catalogue.

import { HOTKEY_GROUPS, type HotkeyGate, type HotkeyRow } from "../data/hotkeys";
import { matches, plain } from "../filter";
import { DocSection, DocTable, Keys, Rich, Sub } from "../parts";

const WORKS: Record<HotkeyGate, string> = { exec: "Execution hotkeys on", always: "Always", free: "Always" };

/** The number of actions the list covers: every action of the catalogue, once. */
export const HOTKEY_COUNT = HOTKEY_GROUPS.reduce((sum, group) => sum + group.rows.reduce((inner, row) => inner + row.ids.length, 0), 0);

const RULES: string[] = [
  "Keys are matched by their position on the keyboard (the physical key, `KeyboardEvent.code`), so they work the same on an EN and a RU layout, on Greek or AZERTY, with CapsLock on and after the layout was switched in the middle of a chord. A key pressed with AltGr is not a hotkey.",
  "The keys that trade are off until you switch on `Execution hotkeys` in Setup -> Risk & Execution. Cancel All, Reject agent proposal and the hotkey list work either way. The chart and navigation keys do not depend on the switch.",
  "No key fires while you type in a field or while a dialog is open, with two exceptions. `Ctrl+K` toggles the command palette, also in a field. `Ctrl+Shift+X` (Cancel All) works behind a dialog or a menu, but never while you type in a field: click outside it first, or use the Cancel all button of the top bar, which is always there. `Alt+V` (Share mode) works behind a dialog too, because Setup shows addresses.",
  "No key that trades is a bare key, a single `Shift` or `Alt+Shift` (on Windows that switches the keyboard layout), or a digit. The passive keys are `Ctrl+Alt+letter`. Market orders, Flatten All and Cancel All are `Ctrl+Shift+letter`. Setup -> Hotkeys rebinds any key (press `Record`, then the combination; Backspace clears it).",
];

const ruleText = (rule: string): string => plain("rules how the keys work hotkey shortcut", rule);
const rowText = (group: string, row: HotkeyRow): string => plain(group, "hotkey shortcut key", row.keys || "none no default key", row.action, row.what, WORKS[row.gate]);

/** What the filter counts in this section: each rule and each row. */
export const HOTKEY_UNITS: string[] = [...RULES.map(ruleText), ...HOTKEY_GROUPS.flatMap((group) => group.rows.map((row) => rowText(group.title, row)))];

export function Hotkeys(props: { words: readonly string[] }) {
  const { words } = props;
  const rules = RULES.filter((rule) => matches(words, ruleText(rule)));
  const groups = HOTKEY_GROUPS.map((group) => ({ group, rows: group.rows.filter((row) => matches(words, rowText(group.title, row))) })).filter((entry) => entry.rows.length > 0);
  if (rules.length + groups.length === 0) return null;
  return (
    <DocSection
      id="hotkeys"
      title="Hotkeys"
      lead={
        <>
          Every key below is a default. Setup -&gt; Hotkeys lists all {HOTKEY_COUNT} actions and rebinds any of them. A row with no key is an action that has none by default.
        </>
      }
    >
      {rules.length > 0 && (
        <Sub id="hotkeys-rules" title="How the keys work">
          <ul className="space-y-3">
            {rules.map((rule) => (
              <li key={rule} data-doc-unit className="flex max-w-[72ch] gap-3 text-[15px] leading-6 text-fg">
                <span className="mt-2.5 h-1.5 w-1.5 shrink-0 rounded-full bg-fg-faint" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <Rich text={rule} />
                </span>
              </li>
            ))}
          </ul>
        </Sub>
      )}
      {groups.map(({ group, rows }) => (
        <Sub key={group.id} id={`hotkeys-${group.id}`} title={group.title} lead={<Rich text={group.lead} />}>
          <DocTable
            caption={`Default hotkeys: ${group.title}`}
            columns={[{ label: "Key", className: "md:w-56" }, { label: "Action", className: "md:w-52", bare: true }, { label: "What it does", bare: true }, { label: "Works", className: "md:w-40", bare: true }]}
            rows={rows.map((row) => ({
              id: `key-${row.ids[0]}`,
              cells: [<Keys keys={row.keys} />, <span className="text-fg">{row.action}</span>, <Rich text={row.what} />, <span className="text-[14px] text-fg-faint md:text-fg-dim">{WORKS[row.gate]}</span>],
            }))}
          />
        </Sub>
      ))}
    </DocSection>
  );
}
