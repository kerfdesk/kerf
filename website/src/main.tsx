// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { App } from "./App";
import "./index.css";
import { mountPage } from "./mount";

/** Until 1.3.0 this page held what is on /features now: an old link to one of its parts goes on to the same part there. */
function followOldAnchor(): boolean {
  const { hash } = window.location;
  if (!/^#[a-z][a-z0-9-]*$/.test(hash) || document.getElementById(hash.slice(1))) return false;
  window.location.replace(`/features${hash}`);
  return true;
}

if (!followOldAnchor()) {
  mountPage(<App />);
  window.addEventListener("hashchange", followOldAnchor);
}
