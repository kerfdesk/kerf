// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// /demo: the terminal's own interface (ui/src/App) on the simulated core of ui/src/demo, inside
// this site's sandbox strip. The first import installs the simulated transport and has to stay
// first: the terminal's store connects as it loads.
import { mountSandbox } from "../../../ui/src/demo/mount";
import { embedded } from "./embedded";
import { SandboxStrip } from "./SandboxStrip";
import "./demo.css";

// The chart injects an inline <style> for the cursor of a line that is held or can be grabbed
// (ui/src/chartView.ts, ensureStyle), and this page's Content-Security-Policy allows no inline
// style. The same rules are in demo.css; an element with the id the chart looks for tells it so.
const marker = document.createElement("meta");
marker.id = "kerf-chart-style";
marker.name = "kerf-chart-style";
marker.content = "the rules of the chart's cursors are in demo.css";
document.head.append(marker);

const root = document.getElementById("root");
if (root) {
  mountSandbox(root, (desk) => (
    <div className="flex h-full flex-col">
      {!embedded && <SandboxStrip />}
      {/* the desk is laid out for 1280 px and more: a narrower screen scrolls it sideways */}
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="h-full min-h-[600px] min-w-[1280px]">{desk}</div>
      </div>
    </div>
  ));
}
