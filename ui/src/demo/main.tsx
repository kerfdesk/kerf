// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The desk on the simulated core, with nothing around it: what `npm run build:sandbox` builds and
// the layout and error-boundary tests open (tests/visual.test.mjs). The website's /demo page
// mounts the same thing inside its own frame.
import { mountSandbox } from "./mount";
import "../index.css";

mountSandbox(document.getElementById("root")!);
