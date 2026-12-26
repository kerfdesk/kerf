// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The desk's own layers that stand over everything the person may have open: the notice of an agent's proposal and the toasts. A press on one of them
// is not "outside" any dialog, popover or menu under it: it answers to the layer and the dialog stays as it was (the notice's Reject rejects, a toast's
// Dismiss dismisses, and neither closes the Execution scorecard, Setup or a menu).
//
// The dialogs' veils already say it for themselves: a veil is hit before the page, and its own handler is the only "outside" it knows. The popovers and
// menus listen on the window instead (src/components/header/usePopover.ts, Scorecard.tsx...), and a press on a layer would reach them. A layer carries
// this one marker and stops the press at its own root, the way a veil does (ui.tsx `Modal`): no popover needs to know about the layers.

/** The marker of a layer of the desk that stands over its dialogs: the page's own selectors and the tests find the layers by it. */
export const DESK_LAYER = "data-desk-layer";

/** The attributes of a layer's root: the marker, and a press on it goes no further than the layer. */
export const deskLayer = {
  "data-desk-layer": "",
  onMouseDown: (event: { stopPropagation(): void }) => event.stopPropagation(),
} as const;
