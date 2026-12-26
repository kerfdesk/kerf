// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Share mode's last net (see src/shareMode.ts for the rules): whatever a component wrote without asking the rules, an address, a path or a term
// of the account (an account's name) is written as dots here, in the page's text, in the attributes a person can read (title, aria-label,
// placeholder, alt, a field's value), in the document's title and in the text the page draws on a canvas. The amounts are not the net's
// business (a number is not told from a market's number by its look): they are hidden where they are written (the formatters, `<Private>`).
//
// How it works while share mode is on: one observer on the whole document looks at every text and attribute that changes and at every node that is
// added, and a sweep of the fields (inputs, text areas) runs on each batch of changes. When share mode goes off the page draws itself again
// (the desk's root is keyed by the mode, components/ShareMode.tsx `useShareKey`), so nothing has to be put back here.
//
// The terms of the account (names, paths) are read from the store, so a name the person gave an account is hidden wherever it appears.

import { MASK, OWN_REGION, PUBLIC_CANVAS_TEXT, PUBLIC_REGION, hideCoinSizes, hideDollars, hideIdentity, maskNumbers, onIdentityTerms, setCoinSymbols, setIdentityTerms, shareCell, shareHidesAmounts } from "./shareMode.ts";
import type { Snapshot } from "./store";
import { forgetAgentNames, pathTerms, rememberAgentNames, symbolsOf, termsOf } from "./shareTerms.ts";
import { onHistoryFeed, readHistoryFeed, refreshFeed } from "./proposalsStore.ts";
import { themeState } from "./theme/themeStore.ts";
import { getSnapshot, subscribeStore } from "./store";

// the `value` attribute is not one of them: it is what a choice of a list is made of (an option's value is the address the page switches to), and a person
// sees the text of the option, which is hidden; the value of a field a person can read is the field's own (`sweepFields`)
const ATTRIBUTES = ["title", "aria-label", "placeholder", "alt", "aria-description", "aria-valuetext"] as const;
const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

// ---------------------------------------------------------------------------------------------
// the DOM

let observer: MutationObserver | null = null;
let timer = 0;
const fieldReal = new WeakMap<Element, string>();

/** Inside a region that holds a market's own figures (`data-public`), a dollar amount is not the person's: except the marker of their own order in it. */
const inPublic = (el: Element | null): boolean => el !== null && el.closest(PUBLIC_REGION) !== null && el.closest(OWN_REGION) === null;

/** A text that ends in a dollar sign, and one that begins with the digits: a page writes `$${value}` as two texts. */
const DOLLAR_TAIL = /[-+−]?\$\s?$/;
const LEADING_NUMBER = /^\s?\d[\d,]*(?:\.\d+)?[KMBkmb]?/;

function scrubTextNode(node: Node): void {
  const value = node.nodeValue;
  if (!value) return;
  const parent = node.parentElement;
  if (parent && SKIP.has(parent.tagName)) return;
  let next = hideIdentity(value);
  // every dollar amount outside the market's own regions: a place that was missed writes dots, not a balance
  if (shareHidesAmounts() && !inPublic(parent)) {
    if (next.includes("$")) next = hideDollars(next);
    next = hideCoinSizes(next);
    const before = node.previousSibling;
    if (before && before.nodeType === Node.TEXT_NODE && DOLLAR_TAIL.test(before.nodeValue ?? "") && LEADING_NUMBER.test(next)) next = next.replace(LEADING_NUMBER, MASK);
  }
  if (next !== value) node.nodeValue = next;
  // the dollar sign is this text and its digits the next one: that one is looked at again now (it may have been written first)
  const after = node.nextSibling;
  if (after && after.nodeType === Node.TEXT_NODE && DOLLAR_TAIL.test(next) && shareHidesAmounts() && !inPublic(parent)) scrubTextNode(after);
}

function scrubAttributes(el: Element): void {
  for (const name of ATTRIBUTES) {
    const value = el.getAttribute(name);
    if (!value || value.length < 2) continue;
    // a tooltip, a label, a placeholder explains a control in words that carry the figures of the moment ("a reduce-only IOC for 7.85 HYPE, about $503"):
    // with amounts hidden every number in one that reads as an amount is hidden too
    const named = hideIdentity(value);
    const next = shareHidesAmounts() && !inPublic(el) ? maskNumbers(hideCoinSizes(named)) : named;
    if (next !== value) el.setAttribute(name, next);
  }
}

function scrubTree(root: Node): void {
  if (root.nodeType === Node.TEXT_NODE) {
    scrubTextNode(root);
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE) return;
  const el = root as Element;
  if (SKIP.has(el.tagName)) return;
  scrubAttributes(el);
  for (let child = el.firstChild; child; child = child.nextSibling) scrubTree(child);
}

/** A field that holds an address or a term shows dots until it has the focus again; the value the page set is kept to be put back. */
function sweepFields(): void {
  const active = document.activeElement;
  for (const el of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
    if (el.type === "checkbox" || el.type === "radio" || el.type === "range" || el.type === "file" || el.type === "button" || el.type === "submit") continue;
    const real = fieldReal.get(el);
    if (el === active) {
      if (real !== undefined && el.value === maskedOf(real)) {
        setValue(el, real);
        fieldReal.delete(el);
      }
      el.removeAttribute("data-share-veil");
      continue;
    }
    const shown = el.value;
    if (real !== undefined && shown === real) {
      // the page set it again (a render of the field): it is hidden again
      setValue(el, maskedOf(real));
      continue;
    }
    if (real === undefined && shown.length >= 3) {
      const next = hideIdentity(shown);
      if (next !== shown) {
        fieldReal.set(el, shown);
        setValue(el, next);
        el.setAttribute("data-share-veil", "");
      }
    }
  }
}

const maskedOf = (value: string): string => hideIdentity(value);

/** Sets a field's value the way the page does (through the setter its framework watches), without any event. */
function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
}

function scrubTitle(): void {
  const title = document.title;
  const next = hideIdentity(title);
  if (next !== title) document.title = next;
}

function sweepAll(): void {
  scrubTree(document.documentElement);
  sweepFields();
  scrubTitle();
}

function onBatch(records: MutationRecord[]): void {
  for (const record of records) {
    if (record.type === "characterData") scrubTextNode(record.target);
    else if (record.type === "attributes") scrubAttributes(record.target as Element);
    else for (const added of record.addedNodes) scrubTree(added);
  }
  sweepFields();
  scrubTitle();
}

function installDom(): void {
  if (observer || typeof MutationObserver === "undefined") return;
  observer = new MutationObserver(onBatch);
  sweepAll();
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [...ATTRIBUTES] });
  // a render that sets a field's value does not tell the observer: the fields are looked at again a few times a second
  timer = window.setInterval(sweepFields, 250);
  document.addEventListener("focusout", sweepFields, true);
}

function removeDom(): void {
  observer?.disconnect();
  observer = null;
  window.clearInterval(timer);
  timer = 0;
  document.removeEventListener("focusout", sweepFields, true);
}

// ---------------------------------------------------------------------------------------------
// canvases

/** the ways to put the two methods of a canvas back (null: they are the browser's own) */
let canvasRestore: Array<() => void> | null = null;

/**
 * What a chart writes on its canvas goes through the same net: the page never draws an address, a path or a name of the account. The two methods are
 * wrapped only while share mode is on, and are the browser's own again when it goes off: a chart draws hundreds of texts a frame.
 */
function patchCanvas(): void {
  if (canvasRestore || typeof CanvasRenderingContext2D === "undefined") return;
  const proto = CanvasRenderingContext2D.prototype;
  canvasRestore = [];
  for (const name of ["fillText", "strokeText"] as const) {
    const original = proto[name];
    const wrapper = function (this: CanvasRenderingContext2D, drawn: string, ...rest: [number, number, number?]) {
      // (a library that wrapped this one after it was put on still reaches the real method when share mode is off)
      if (!shareCell.get().on) return original.call(this, drawn, ...rest);
      let text = hideIdentity(String(drawn));
      // dollars drawn on a chart are the person's (an order's size, a fill's result) unless the text is one of the market's own overlays
      if (shareHidesAmounts() && !PUBLIC_CANVAS_TEXT.some((pattern) => pattern.test(text))) text = hideCoinSizes(text.includes("$") ? hideDollars(text) : text);
      return original.call(this, text, ...rest);
    } as typeof original;
    proto[name] = wrapper;
    canvasRestore.push(() => {
      if (proto[name] === wrapper) proto[name] = original;
    });
  }
}

function unpatchCanvas(): void {
  canvasRestore?.forEach((restore) => restore());
  canvasRestore = null;
}

/** What the net holds right now: nothing at all while share mode is off (tests/v123-share-cost). */
export function shareNetHolds(): { observer: boolean; timer: boolean; canvas: boolean } {
  return { observer: observer !== null, timer: timer !== 0, canvas: canvasRestore !== null };
}

// ---------------------------------------------------------------------------------------------

/**
 * Starts the net for this page. While share mode is off it holds nothing: no observer, no timer, no listener, no wrapped canvas method, and the terms of the
 * account are not worked out. When it goes on, the terms follow the store, the canvases are wrapped and the DOM is watched; when it goes off, all of it is
 * taken away. Returns the way to stop. Called once, by the page (src/App.tsx).
 */
export function startShareScrub(): () => void {
  let last: Pick<Snapshot, "hello" | "state" | "desks" | "xray"> | null = null;
  const refresh = () => {
    const now = getSnapshot();
    // the terms change when the hello, the recording or the list of desks does: the same objects mean the same terms
    if (last && last.hello === now.hello && last.state?.recording === now.state?.recording && last.state?.proposals === now.state?.proposals && last.desks === now.desks && last.xray?.config === now.xray?.config) return;
    last = { hello: now.hello, state: now.state, desks: now.desks, xray: now.xray };
    setIdentityTerms(termsOf(now));
    setIdentityTerms(rememberAgentNames(now.state?.proposals), "proposals");
  };
  // the PROPOSALS tab lists far more decided proposals than the desk pushes (300 against 20): the names of the longer answer are terms too
  const history = () => setIdentityTerms(rememberAgentNames(readHistoryFeed()), "proposals");
  // the symbols of the markets: a number in front of one is a size of the person's
  let markets: unknown = null;
  const symbols = () => {
    const now = getSnapshot();
    if (now.markets === markets) return;
    markets = now.markets;
    setCoinSymbols(symbolsOf(now.markets));
  };
  // where the theme file is: it is a path of this computer
  const theme = () => setIdentityTerms(pathTerms(themeState.get().data?.file), "theme");
  const whileOn = (work: () => void) => () => {
    if (shareCell.get().on) work();
  };
  const follow = () => {
    if (shareCell.get().on) {
      refresh();
      history();
      // the names of the decided proposals the push no longer carries (the tab's history, the log's older lines) are read once, now that they have to be hidden
      void refreshFeed();
      symbols();
      theme();
      patchCanvas();
      installDom();
    } else {
      removeDom();
      unpatchCanvas();
      // nothing of the agents' names is held while share mode is off; the next time it goes on they are worked out again
      forgetAgentNames();
      last = null;
    }
  };
  follow();
  // a term that arrives after the text it hides was written (an agent's name read by the scorecard) is looked for again
  const stops = [themeState.subscribe(whileOn(theme)), subscribeStore(whileOn(refresh)), onHistoryFeed(whileOn(history)), subscribeStore(whileOn(symbols)), shareCell.subscribe(follow), onIdentityTerms(() => shareCell.get().on && observer && sweepAll())];
  return () => {
    stops.forEach((stop) => stop());
    removeDom();
    unpatchCanvas();
  };
}

