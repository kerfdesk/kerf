// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the page remembers about the chart's analysis: the studies the Studies menu switched on (kept
// in this browser, one choice for every chart like the indicator chips) and the analysis tool that
// is armed (one at a time, for whichever chart is clicked).

import { useMemo } from "react";
import { formatAnalysisChoice, parseAnalysisChoice, type AnalysisChoice, type AnalysisTool, type StudyMenuId } from "./analysis";
import { createCell, createPref } from "./prefs";

const isText = (value: string): value is string => typeof value === "string";

export const analysisChoicePref = createPref<string>("kerf.chart.analysis", "", isText);

/** The analysis tool that is armed on the charts. */
export const analysisToolCell = createCell<AnalysisTool | null>(null);

/** The choice of the Studies menu; it keeps its identity while the stored text does not change. */
export function useAnalysisChoice(): AnalysisChoice {
  const text = analysisChoicePref.use();
  return useMemo(() => parseAnalysisChoice(text), [text]);
}

export function toggleStudy(id: StudyMenuId) {
  const next = { ...parseAnalysisChoice(analysisChoicePref.get()) };
  next[id] = !next[id];
  analysisChoicePref.set(formatAnalysisChoice(next));
}
