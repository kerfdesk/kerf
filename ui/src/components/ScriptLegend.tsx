// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The legend of the scripts a chart holds: a chip for each, with the colors of what it draws, its
// name, whether it is running or what stopped it, and the buttons to hide it, edit it and remove it.

import { cx } from "../format";
import { openBottomTab } from "../openPanel";
import type { ChartScript, ScriptLayerData } from "../scriptChart";
import { editChartScript, removeFromChart, setHidden } from "../scriptStore";

export function ScriptLegend(props: { chart: number; scripts: ChartScript[]; layers: ScriptLayerData[] }) {
  return (
    <div className="pointer-events-none absolute left-1.5 top-[19px] z-[3] flex max-w-[calc(100%-76px)] flex-wrap gap-1" data-script-legend={props.chart}>
      {props.scripts.map((script) => {
        const layer = props.layers.find((candidate) => candidate.uid === script.uid);
        const colors = [...(layer?.plots ?? []).map((plot) => plot.color), ...(layer?.markers ?? []).map((marker) => marker.color)].slice(0, 4);
        const status = layer?.error ? "error" : layer?.busy ? "running" : null;
        return (
          <span
            key={script.uid}
            className={cx("pointer-events-auto flex items-center gap-1 rounded-[3px] border bg-ink-850/90 px-1 text-read leading-[14px]", layer?.error ? "border-ask/50 text-ask" : "border-line text-fg-dim", script.hidden && "opacity-60")}
            data-script-chip={script.uid}
            title={layer?.error ?? layer?.note ?? script.name}
          >
            <span className="flex items-center gap-0.5" aria-hidden="true">
              {colors.map((color, i) => (
                <span key={i} className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
              ))}
            </span>
            <span className={script.hidden ? "line-through" : "text-fg"}>{script.name}</span>
            {status && <span className="text-fg-faint">{status === "error" ? "error" : "…"}</span>}
            {layer?.note && !layer.error && !script.hidden && <span className="text-fg-faint">{layer.note.startsWith("recorded from") ? layer.note : "not recorded"}</span>}
            <button type="button" className="text-fg-faint hover:text-fg" title={script.hidden ? "Show this script on the chart." : "Hide this script. It keeps its place."} aria-pressed={script.hidden} onClick={() => setHidden(props.chart, script.uid, !script.hidden)}>
              {script.hidden ? "show" : "hide"}
            </button>
            <button
              type="button"
              className="text-fg-faint hover:text-fg"
              title="Edit this script in the Scripts tab."
              onClick={() => {
                editChartScript(props.chart, script.uid);
                openBottomTab("scripts");
              }}
            >
              edit
            </button>
            <button type="button" className="text-fg-faint hover:text-ask" title="Remove this script from the chart." aria-label={`Remove ${script.name} from the chart`} onClick={() => removeFromChart(props.chart, script.uid)}>
              ×
            </button>
          </span>
        );
      })}
    </div>
  );
}
