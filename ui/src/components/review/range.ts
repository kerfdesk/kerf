// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// One range for the whole of REVIEW: Results, Costs and the Journal answer for the same days, and a change on one page is the change of all.

import { createPref } from "../../prefs";
import { JOURNAL_RANGES } from "../../journal";
import type { JournalRange } from "../../types";

export const reviewRangePref = createPref<JournalRange>(
  "kerf.reviewRange",
  "30d",
  (value): value is JournalRange => (JOURNAL_RANGES as string[]).includes(value),
);

/** The range inside a sentence: "+$186.40 after fees, 30 days". */
export const RANGE_WORDS: Readonly<Record<JournalRange, string>> = {
  session: "this session",
  today: "today",
  "7d": "7 days",
  "30d": "30 days",
  all: "all time",
};
