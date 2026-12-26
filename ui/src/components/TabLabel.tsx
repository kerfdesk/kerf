// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The words of a tab whose open state is drawn in a heavier weight (the desk bar's modes, the pages of Review and Automation): the tab is
// always as wide as its words in that weight, so opening one never moves its neighbours by the pixel or three the bold words take
// (owner 21.12). The reserve is a hidden copy of the words in `.tab-label::after` (index.css): no second text in the page, nothing
// for a screen reader to read twice.

export function TabLabel(props: { text: string }) {
  return (
    <span className="tab-label" data-label={props.text}>
      {props.text}
    </span>
  );
}
