// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A link out of the desk drawn as a button: it has no href, so nothing in the page points the
// webview at the outside host (see external.ts).

import type { ReactNode } from "react";
import { openExternal } from "../external";
import { cx } from "../format";
import { Icon } from "./Rows";

export function ExternalButton({ url, title, className, children }: { url: string; title: string; className?: string; children: ReactNode }) {
  return (
    <button type="button" className={cx("btn", className)} title={`${title}\nOpens in your browser: ${url}`} data-external-link={url} onClick={() => openExternal(url)}>
      {children}
      <Icon name="out" size={12} />
    </button>
  );
}
