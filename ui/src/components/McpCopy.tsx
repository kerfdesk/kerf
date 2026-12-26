// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// One way to connect an assistant, as a card with a Copy button: the same card in Setup -> Feeds & MCP and in the Connect your AI panel. The
// text it copies is folded under Details; the HTTP form shows only the first characters of the token (the whole one is fetched when Copy is
// pressed and goes to the clipboard, never to the page).

import { copyOut } from "../copyOut";
import { useState } from "react";
import { toastError } from "../toast";
import { Block } from "./setup/shared";

export function CopyBlock(props: {
  title: string;
  hint: string;
  /** what the fold shows: for the HTTP form, with the token's hint in place of the token */
  text: string;
  /** what Copy puts on the clipboard */
  onCopy: () => Promise<string>;
  id: string;
  /** the part of the data attributes in front of `-copy`: Setup's cards are `mcp`, the panel's are `connect` */
  scope?: string;
  /** Copy is out of reach, and why (it is the button's tooltip) */
  disabled?: string;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const scope = props.scope ?? "mcp";
  return (
    <Block
      row={`${scope}-copy-${props.id}`}
      data={{ [`${scope}-copy`]: props.id }}
      title={props.title}
      hint={<span title={props.hint}>{props.hint}</span>}
      aside={
        <button
          type="button"
          className="btn"
          disabled={props.disabled !== undefined}
          title={props.disabled ?? `Copy ${props.title.toLowerCase()} to the clipboard`}
          onClick={async () => {
            try {
              const made = await props.onCopy();
              // what is copied may hold the token the page does not show: then the dialog of a closed clipboard draws it as dots
              setState((await copyOut(made, props.title[0].toLowerCase() + props.title.slice(1), { secret: made !== props.text })) ? "copied" : "failed");
            } catch (error) {
              setState("failed");
              toastError("Not copied", error);
            }
            setTimeout(() => setState("idle"), 2500);
          }}
        >
          {state === "copied" ? "Copied" : state === "failed" ? "Not copied" : "Copy"}
        </button>
      }
      detailsLabel="What is copied"
      details={<pre className="num max-h-[160px] overflow-auto whitespace-pre rounded-ctl border border-line-strong bg-input px-3 py-2 text-read leading-snug text-fg">{props.text}</pre>}
    />
  );
}
