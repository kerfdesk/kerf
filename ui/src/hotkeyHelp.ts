// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The hotkey list (`?`): the actions that have a key now, by group, with the numbered families (workspaces, accounts,
// timeframes) folded into one row while they are on their default keys. What it shows is what the bindings say, so a key
// the user moved is the one the list names. No DOM and no React in here (tests/hotkey-help.test.mjs).

import { ACTIONS, ACTION_GROUPS, type ActionGroup, type Bindings } from "./hotkeyCatalog.ts";
import { isLabsAction } from "./labs.ts";

export interface HelpRow {
  /** the key as printed; a folded family reads "Alt+1 .. 9" */
  keys: string;
  text: string;
  /** the actions the row stands for */
  ids: string[];
}

export interface HelpSection {
  group: ActionGroup;
  rows: HelpRow[];
}

const FAMILIES: { prefix: string; text: (count: number) => string }[] = [
  { prefix: "workspace_", text: (count) => `Switch to the saved workspace of that number (1 to ${count})` },
  { prefix: "account_", text: (count) => `Switch to the saved account of that number (1 to ${count}; refused while engines run)` },
  { prefix: "tf_", text: (count) => `Show the main chart at the ${count} timeframes, in the order of the chart's switch` },
];

/** The printed keys of a family on its defaults, from its first key to its last number: "Alt+1 .. 9". */
function foldedKeys(first: string, count: number): string {
  return `${first} .. ${count}`;
}

/** The sections of the list: only what has a key, in the catalogue's order. An action with no key is counted in `unbound`. */
export function helpSections(bindings: Bindings, popout = false, labs = true): { sections: HelpSection[]; unbound: number } {
  const sections: HelpSection[] = [];
  let unbound = 0;
  for (const group of ACTION_GROUPS) {
    const rows: HelpRow[] = [];
    const taken = new Set<string>();
    for (const action of ACTIONS.filter((candidate) => candidate.group === group)) {
      if (taken.has(action.id)) continue;
      // a pop-out has no tabs, workspaces, layouts or accounts: those keys are the desk page's
      if (popout && action.deskOnly) continue;
      // the keys of the Edge Radar and Pairs pages are not listed while the Experimental / Labs switch is off (src/labs.ts)
      if (!labs && isLabsAction(action.id)) continue;
      const family = FAMILIES.find((candidate) => action.id.startsWith(candidate.prefix));
      if (family) {
        const members = ACTIONS.filter((candidate) => candidate.id.startsWith(family.prefix));
        const onDefaults = members.every((member) => member.default !== "" && bindings[member.id] === member.default);
        if (onDefaults) {
          members.forEach((member) => taken.add(member.id));
          rows.push({ keys: foldedKeys(members[0].default, members.length), text: family.text(members.length), ids: members.map((member) => member.id) });
          continue;
        }
      }
      const keys = bindings[action.id] ?? "";
      if (!keys) {
        unbound += 1;
        continue;
      }
      rows.push({ keys, text: action.what, ids: [action.id] });
    }
    if (rows.length > 0) sections.push({ group, rows });
  }
  return { sections, unbound };
}
