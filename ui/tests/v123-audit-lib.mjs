// The v1.2.3 UI audit, library part: what is measured on a screen, and what screens there are. Not a test file itself
// (the runner is tests/v123-audit-run.mjs; a gate test will reuse this file's scene list and its checks).
//
// Two kinds of thing live here:
//   - `probeAll` and `keyWalk`: functions that run INSIDE the page (they are sent there as source, so they use nothing of this module) and
//     return one record per defect: { kind, hook, text, rect, detail, ... }. An empty list is a clean screen.
//   - the scene lists, read from the code of the desk (workspace presets, the bottom tabs, the panel registry, the pop-out list, Setup's
//     tabs), not from memory, and the sizes the audit walks.
//
// What each check calls a defect (the severity is decided by the runner, from where the element is):
//   page-overflow-x / page-overflow-y   the page itself scrolls (a desk fills the window)
//   box-scrolls-x                       a box that scrolls sideways and is not marked `data-scroll-x`
//   text-cut                            text whose ink reaches past a box that hides its overflow, with no ellipsis
//   text-ellipsis                       the same with `text-overflow: ellipsis` (or a line clamp) and no `title` tooltip: a smaller defect
//   text-offscreen                      text that crosses the window's edge with no scroll box to explain it
//   control-cut / control-offscreen     a button, field or tab that a box cuts or the window edge crosses
//   overlap                             two texts, or a text and a control, or two controls, whose ink / boxes lie on each other
//   kill-switch                         CANCEL ALL / FLATTEN ALL outside the window, cut, covered, or missing
//   crash                               a panel that tripped its boundary (data-panel-failed, the emergency bar, a text of a boundary)
//   contrast                            text under 4.5:1 (3:1 from 24 px, or 18.66 px bold) over the real background; disabled ones are listed apart
//   duplicate                           the same notice (a sentence) on screen more than once
//   unnamed-control                     a control with no text, no aria-label, no title

import { MAIN_TABS } from "../src/layouts.ts";
import { POP_KINDS, POP_PANELS } from "../src/popout.ts";
import { SETUP_TABS } from "../src/setupSearch.ts";
import { PANEL_KINDS, PANEL_TITLES, PRESET_IDS } from "../src/workspaceTree.ts";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The window sizes of the audit and the device pixel ratios. */
export const SIZES = [
  [1366, 768],
  [1280, 720],
  [1920, 1080],
  [2560, 1440],
];
export const DPRS = [1, 1.5, 2];

/** Every workspace of the desk: the fixed page and the three cockpit modes (workspaceTree.ts PRESET_IDS). */
export const WORKSPACES = ["classic", ...PRESET_IDS];

/** The bottom panel's tabs as BottomPanel.tsx lists them (read from its source: the list is not exported), with the Labs-only ones marked. */
export function bottomTabs() {
  const source = readFileSync(path.join(UI, "src/components/BottomPanel.tsx"), "utf8");
  const ids = [...source.matchAll(/\{ id: "([a-z]+)", label: [^,]+, count:/g)].map((m) => m[1]);
  return [...new Set(ids)];
}
export const LABS_BOTTOM = ["news", "stress"];

export { MAIN_TABS, PANEL_KINDS, PANEL_TITLES, POP_KINDS, POP_PANELS, PRESET_IDS, SETUP_TABS };

/** What the audit enumerated, for the report. */
export function enumeration() {
  return {
    workspaces: WORKSPACES,
    mainTabs: [...MAIN_TABS],
    bottomTabs: bottomTabs(),
    setupTabs: SETUP_TABS.map((t) => t.id),
    panelKinds: [...PANEL_KINDS],
    popPanels: [...POP_PANELS],
    popKinds: [...POP_KINDS],
    sizes: SIZES,
    dprs: DPRS,
  };
}

/**
 * The page's own checks, one pass. Options:
 *   scope      selector of one window to probe alone (a dialog); the page-level rules then still look at the whole page
 *   kill       look for CANCEL ALL / FLATTEN ALL (default true; false: do not look; "absent": a window that only reads must have none, v1.2.3)
 *   contrast   measure the text colours (default true)
 *   duplicates look for a notice shown twice (default true)
 * Runs in the browser: self-contained.
 */
export function probeAll(options) {
  const opt = Object.assign({ scope: null, kill: true, contrast: true, duplicates: true }, options || {});
  const within = opt.scope ? document.querySelector(opt.scope) : document.body;
  if (!within) return [{ kind: "scene", hook: "", text: "", rect: null, detail: `nothing matches ${opt.scope}` }];
  const out = [];
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const EPS = 1.5;
  const styleCache = new WeakMap();
  const style = (el) => {
    let s = styleCache.get(el);
    if (!s) {
      s = getComputedStyle(el);
      styleCache.set(el, s);
    }
    return s;
  };
  const shownCache = new WeakMap();
  const shown = (el) => {
    if (shownCache.has(el)) return shownCache.get(el);
    let ok = true;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) ok = false;
    else {
      for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
        const s = style(n);
        if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0 || (n.hasAttribute("hidden") && s.display === "none")) {
          ok = false;
          break;
        }
      }
    }
    shownCache.set(el, ok);
    return ok;
  };
  const clean = (t) => (t || "").replace(/\s+/g, " ").trim();
  /** The nearest data-* hook of the element or its ancestors (what a person would call the place), and the tag.class of the element. */
  const hookOf = (el) => {
    const hooks = [];
    for (let n = el; n && n !== document.body && hooks.length < 3; n = n.parentElement) {
      for (const a of n.attributes) {
        if (a.name.startsWith("data-") && !/^data-(state|radix|index|placement|side|align|orientation|testid)/.test(a.name) && a.name.length < 40) {
          hooks.push(a.name.slice(5));
          break;
        }
      }
    }
    return hooks.join("<");
  };
  const tagOf = (el) => {
    const cls = (typeof el.className === "string" ? el.className : "").split(/\s+/).filter((c) => c && !/\d/.test(c)).slice(0, 2).join(".");
    return `${el.tagName.toLowerCase()}${cls ? "." + cls : ""}`;
  };
  const rectOf = (r) => ({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
  const push = (kind, el, detail, rect, extra) => out.push(Object.assign({ kind, hook: hookOf(el), tag: tagOf(el), text: clean(el.getAttribute("aria-label") || el.innerText || el.value || "").slice(0, 60), rect: rectOf(rect || el.getBoundingClientRect()), detail }, extra || {}));

  const layerOf = (el) => {
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      const s = style(n);
      // (v1.3: a panel that slides over the grid, [data-desk-drawer], is a layer of its own: the grid stays as it was under it)
      if (s.position === "fixed" || n.getAttribute("role") === "dialog" || n.hasAttribute("data-overlay") || n.hasAttribute("data-desk-drawer")) return n;
    }
    return document.body;
  };

  // ---- page-level rules
  const root = document.documentElement;
  if (root.scrollWidth > vw + EPS || document.body.scrollWidth > vw + EPS) out.push({ kind: "page-overflow-x", hook: "page", tag: "html", text: "", rect: null, detail: `the page is ${Math.max(root.scrollWidth, document.body.scrollWidth)}px wide in a ${vw}px window` });
  if (root.scrollHeight > vh + EPS || document.body.scrollHeight > vh + EPS) out.push({ kind: "page-overflow-y", hook: "page", tag: "html", text: "", rect: null, detail: `the page is ${Math.max(root.scrollHeight, document.body.scrollHeight)}px tall in a ${vh}px window` });

  const all = [within, ...within.querySelectorAll("*")];

  // ---- boxes that scroll sideways
  for (const el of all) {
    if (el.closest("svg") || el.tagName === "CANVAS") continue;
    const s = style(el);
    if ((s.overflowX === "auto" || s.overflowX === "scroll") && el.scrollWidth > el.clientWidth + 1 && shown(el) && !el.closest("[data-scroll-x]")) {
      push("box-scrolls-x", el, `${el.scrollWidth}px of content in ${el.clientWidth}px`);
    }
  }

  // ---- text: cut, ellipsis, off the window
  const textNodes = [];
  const walker = document.createTreeWalker(within, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.nodeValue || !node.nodeValue.trim()) continue;
    const el = node.parentElement;
    if (!el || el.closest("svg, script, style, canvas, noscript, template") || el.classList.contains("sr-only") || el.closest(".sr-only")) continue;
    if (!shown(el)) continue;
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    if (rects.length === 0) continue;
    const u = { left: Math.min(...rects.map((r) => r.left)), top: Math.min(...rects.map((r) => r.top)), right: Math.max(...rects.map((r) => r.right)), bottom: Math.max(...rects.map((r) => r.bottom)) };
    textNodes.push({ node, el, rects, u });
  }
  const ellipsisBetween = (el, stop) => {
    for (let n = el; n; n = n.parentElement) {
      const s = style(n);
      if (s.textOverflow === "ellipsis" || Number(s.webkitLineClamp) > 0 || (s.webkitLineClamp && s.webkitLineClamp !== "none")) return true;
      if (n === stop) break;
    }
    return false;
  };
  const tipOf = (el, stop) => {
    for (let n = el, depth = 0; n && depth < 6; n = n.parentElement, depth += 1) {
      if (n.getAttribute("title")) return true;
      if (n === stop) break;
    }
    return false;
  };
  for (const t of textNodes) {
    let xDone = false;
    let yDone = false;
    let cut = null;
    for (let a = t.el; a && a !== document.documentElement; a = a.parentElement) {
      const s = style(a);
      if (s.position === "fixed" && a !== t.el) {
        // a fixed box is its own root: nothing above it clips it
        const ar = a.getBoundingClientRect();
        if (ar.width > 0) {
          /* fall through to its own overflow below */
        }
      }
      const ox = s.overflowX;
      const oy = s.overflowY;
      const rect = a.getBoundingClientRect();
      const pl = rect.left + a.clientLeft;
      const pr = pl + a.clientWidth;
      const pt = rect.top + a.clientTop;
      const pb = pt + a.clientHeight;
      if (!xDone && ox !== "visible") {
        if (ox === "auto" || ox === "scroll") xDone = true;
        else if (t.u.right > pr + EPS || t.u.left < pl - EPS) {
          cut = cut || { box: a, axis: "x", over: Math.round(Math.max(t.u.right - pr, pl - t.u.left)) };
          xDone = true;
        }
      }
      if (!yDone && oy !== "visible") {
        if (oy === "auto" || oy === "scroll") yDone = true;
        else if (t.u.bottom > pb + 2 || t.u.top < pt - 2) {
          // a line clamp hides whole lines on purpose; a box that is shorter than its text without one cuts it
          cut = cut || { box: a, axis: "y", over: Math.round(Math.max(t.u.bottom - pb, pt - t.u.top)) };
          yDone = true;
        }
      }
      if (xDone && yDone) break;
      if (s.position === "fixed") break;
    }
    if (cut) {
      // the part of the text that is not in the box must be a real part: a box with the text wholly outside it is a hidden one (collapsed)
      const rect = cut.box.getBoundingClientRect();
      const inside = t.u.left < rect.right && t.u.right > rect.left && t.u.top < rect.bottom && t.u.bottom > rect.top;
      if (!inside) continue;
      const marked = ellipsisBetween(t.el, cut.box);
      const tip = tipOf(t.el, cut.box);
      if (marked) {
        if (!tip) push("text-ellipsis", t.el, `${cut.axis === "x" ? "width" : "height"}: ${cut.over}px of the text hidden, no tooltip`, undefined, { clip: tagOf(cut.box), full: clean(t.node.nodeValue).slice(0, 80) });
      } else {
        push("text-cut", t.el, `${cut.axis === "x" ? "width" : "height"}: ${cut.over}px of the text hidden by ${tagOf(cut.box)}`, undefined, { clip: tagOf(cut.box), full: clean(t.node.nodeValue).slice(0, 80) });
      }
      continue;
    }
    // crosses the window's edge with no scroll box between
    if (!xDone && (t.u.right > vw + EPS || t.u.left < -EPS) && t.u.right > 0 && t.u.left < vw) push("text-offscreen", t.el, `the text reaches ${Math.round(Math.max(t.u.right - vw, -t.u.left))}px past the window`, undefined, { full: clean(t.node.nodeValue).slice(0, 80) });
    else if (!yDone && t.u.bottom > vh + 2 && t.u.top < vh) push("text-offscreen", t.el, `the text reaches ${Math.round(t.u.bottom - vh)}px below the window`, undefined, { full: clean(t.node.nodeValue).slice(0, 80) });
  }

  // ---- controls
  const CONTROLS = 'button, a[href], input:not([type=hidden]), select, textarea, [role="tab"], [role="button"], [role="switch"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="checkbox"], [role="radio"], [role="slider"]';
  /** What of an element its ancestors let through (the box) and what cut it: "hidden", "scroll" or null. */
  const visiblePart = (el) => {
    const own = el.getBoundingClientRect();
    const box = { left: own.left, top: own.top, right: own.right, bottom: own.bottom };
    let cut = null;
    let fixed = style(el).position === "fixed";
    for (let n = el.parentElement; n && !fixed && n !== document.documentElement; n = n.parentElement) {
      const s = style(n);
      const r = n.getBoundingClientRect();
      const axis = (overflow, lo, hi, from, to) => {
        if (overflow === "visible") return;
        const scrolls = overflow === "auto" || overflow === "scroll";
        if (box[from] < r[lo] - EPS || box[to] > r[hi] + EPS) cut = cut === "hidden" ? cut : scrolls ? "scroll" : "hidden";
        box[from] = Math.max(box[from], r[lo]);
        box[to] = Math.min(box[to], r[hi]);
      };
      axis(s.overflowX, "left", "right", "left", "right");
      axis(s.overflowY, "top", "bottom", "top", "bottom");
      if (s.position === "fixed") fixed = true;
    }
    return { box, cut, own, gone: box.right - box.left < 1 || box.bottom - box.top < 1 };
  };
  const controls = [];
  for (const el of within.querySelectorAll(CONTROLS)) {
    if (!shown(el)) continue;
    if (el.tagName === "INPUT" && el.type === "range" && el.closest("[data-chart-pan]")) continue;
    const view = visiblePart(el);
    if (view.gone && view.cut === "scroll") continue;
    if (view.cut === "hidden") {
      const lostW = Math.round(view.own.width - Math.max(0, view.box.right - view.box.left));
      const lostH = Math.round(view.own.height - Math.max(0, view.box.bottom - view.box.top));
      if (lostW > 1 || lostH > 1) push("control-cut", el, `${lostW}x${lostH}px of the control hidden by a box`, view.own);
      if (view.gone) continue;
    } else if (view.cut === null) {
      const r = view.own;
      if (r.left < -EPS || r.top < -EPS || r.right > vw + EPS || r.bottom > vh + EPS) {
        push("control-offscreen", el, `reaches past the window (${Math.round(r.left)},${Math.round(r.top)} to ${Math.round(r.right)},${Math.round(r.bottom)})`, r);
        continue;
      }
    }
    controls.push({ el, box: view.box });
    const named = clean(el.getAttribute("aria-label") || el.getAttribute("title") || el.innerText || el.value || el.getAttribute("placeholder") || "");
    const labelled = el.labels && el.labels.length > 0;
    const hasImg = el.querySelector("img[alt]");
    if (!named && !labelled && !hasImg && !el.getAttribute("aria-labelledby") && !(el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio") && el.closest("label"))) push("unnamed-control", el, "no text, aria-label or title");
  }

  // ---- overlap: ink of text against ink of text, text against a control's box, control against control
  const items = [];
  for (const t of textNodes) {
    // a text inside a control is the control's own: it is compared as the control
    const ctl = t.el.closest(CONTROLS);
    const view = visiblePart(t.el);
    if (view.gone && view.cut) continue;
    for (const r of t.rects) {
      // the part of the text a hiding / scrolling box lets through
      const box = { left: Math.max(r.left, view.box.left), top: Math.max(r.top, view.box.top), right: Math.min(r.right, view.box.right), bottom: Math.min(r.bottom, view.box.bottom) };
      if (box.right - box.left < 1 || box.bottom - box.top < 1) continue;
      items.push({ kind: "text", el: t.el, owner: ctl || t.el, box, layer: layerOf(t.el), node: t.node });
    }
  }
  // the text typed in a field is ink as well: a unit label laid over it is an overlap
  {
    const canvas2 = document.createElement("canvas").getContext("2d");
    for (const c of controls) {
      const el = c.el;
      if (el.tagName !== "INPUT" || !["text", "number", "search", "email", "tel", "url"].includes(el.type)) continue;
      const shownText = el.value || el.placeholder || "";
      if (!shownText) continue;
      const s = style(el);
      canvas2.font = s.font;
      const width = canvas2.measureText(shownText).width;
      const r = el.getBoundingClientRect();
      const padL = parseFloat(s.paddingLeft) + el.clientLeft;
      const padR = parseFloat(s.paddingRight) + el.clientLeft;
      const align = s.textAlign;
      let left = r.left + padL;
      if (align === "right" || align === "end") left = r.right - padR - width;
      else if (align === "center") left = r.left + (r.width - width) / 2;
      const fs = parseFloat(s.fontSize);
      const mid = r.top + r.height / 2;
      const ink = { left: Math.max(left, c.box.left), right: Math.min(left + width, c.box.right), top: Math.max(mid - fs * 0.6, c.box.top), bottom: Math.min(mid + fs * 0.6, c.box.bottom) };
      if (ink.right - ink.left < 1 || ink.bottom - ink.top < 1) continue;
      items.push({ kind: "text", el, owner: el, box: ink, layer: layerOf(el), node: el, field: true });
    }
  }
  for (const c of controls) items.push({ kind: "control", el: c.el, owner: c.el, box: c.box, layer: layerOf(c.el) });
  const related = (a, b) => a.contains(b) || b.contains(a);
  const sticky = (el) => {
    for (let bar = el; bar && bar !== document.body; bar = bar.parentElement) {
      if (style(bar).position !== "sticky") continue;
      return bar;
    }
    return null;
  };
  const seenPairs = new Set();
  for (let i = 0; i < items.length; i += 1) {
    const a = items[i];
    for (let j = i + 1; j < items.length; j += 1) {
      const b = items[j];
      if (a.layer !== b.layer) continue;
      if (a.kind === "text" && b.kind === "text" && a.node === b.node) continue;
      if (a.owner === b.owner || related(a.owner, b.owner)) continue;
      if (a.kind === "control" && b.kind === "text" && a.el.contains(b.el)) continue;
      if (b.kind === "control" && a.kind === "text" && b.el.contains(a.el)) continue;
      // a unit label, a prefix or a clear button laid over its own field (absolute, no pointer) is part of the field
      const adorns = (text, ctl) => text.kind === "text" && ctl.kind === "control" && !text.field && style(text.el).pointerEvents === "none" && ["absolute", "fixed"].includes(style(text.el).position) && text.el.parentElement && text.el.parentElement.contains(ctl.el);
      if (adorns(a, b) || adorns(b, a)) continue;
      const w = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
      const h = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
      const minW = a.kind === "text" && b.kind === "text" ? 3 : 2;
      const minH = a.kind === "text" && b.kind === "text" ? 3 : 2;
      if (!(w > minW && h > minH)) continue;
      const areaA = (a.box.right - a.box.left) * (a.box.bottom - a.box.top);
      const areaB = (b.box.right - b.box.left) * (b.box.bottom - b.box.top);
      // ink on ink: a real share of the smaller one; control on control: any real intersection
      if (a.kind === "text" && b.kind === "text" && w * h < 0.2 * Math.min(areaA, areaB)) continue;
      // a sticky bar covers what scrolls under it on purpose
      const sa = sticky(a.el);
      const sb = sticky(b.el);
      if ((sa && !sa.contains(b.el)) || (sb && !sb.contains(a.el))) continue;
      // both must be on top at the meeting point: what a third element covers is hidden, not overlapped
      {
        const cx = (Math.max(a.box.left, b.box.left) + Math.min(a.box.right, b.box.right)) / 2;
        const cy = (Math.max(a.box.top, b.box.top) + Math.min(a.box.bottom, b.box.bottom)) / 2;
        const top = document.elementFromPoint(cx, cy);
        if (top && !(a.owner.contains(top) || b.owner.contains(top) || a.el.contains(top) || b.el.contains(top))) continue;
      }
      // a text under an opaque box that is painted over it is covered, not overlapped (the stale card over the ladder's far levels, v1.2.3)
      {
        const mx = (Math.max(a.box.left, b.box.left) + Math.min(a.box.right, b.box.right)) / 2;
        const my = (Math.max(a.box.top, b.box.top) + Math.min(a.box.bottom, b.box.bottom)) / 2;
        const stack = document.elementsFromPoint(mx, my);
        const opaque = (e) => {
          const m = style(e).backgroundColor.match(/[\d.]+/g);
          return m && (m.length < 4 || Number(m[3]) >= 0.98);
        };
        // only a card that says it is laid over the page on purpose (`data-covers`: the stale-data card over the ladder) hides what is under it: a solid box that
        // merely lies over a text is the defect
        const covered = (x, other) => {
          if (x.kind !== "text") return false;
          for (const e of stack) {
            // the text's own box comes first: nothing is over it; an opaque box that does not hold the text is over it
            if (e === x.el || e.contains(x.el)) return false;
            if (opaque(e)) return e.hasAttribute("data-covers") && e.contains(other.el);
          }
          return false;
        };
        if (covered(a, b) || covered(b, a)) continue;
      }
      const key = `${a.kind}|${b.kind}|${hookOf(a.el)}|${tagOf(a.el)}|${tagOf(b.el)}|${clean(a.el.innerText).slice(0, 12)}|${clean(b.el.innerText).slice(0, 12)}`;
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      const name = (it) => `${it.kind === "text" ? "text" : "control"} ${tagOf(it.el)} "${clean(it.el.innerText || it.el.getAttribute("aria-label") || it.el.value || "").slice(0, 30)}"`;
      out.push({ kind: "overlap", hook: hookOf(a.el), tag: tagOf(a.el), text: clean(a.el.innerText || a.el.getAttribute("aria-label") || "").slice(0, 40), other: clean(b.el.innerText || b.el.getAttribute("aria-label") || "").slice(0, 40), otherHook: hookOf(b.el), rect: rectOf({ left: Math.max(a.box.left, b.box.left), top: Math.max(a.box.top, b.box.top), width: w, height: h }), detail: `${name(a)} and ${name(b)} overlap by ${Math.round(w)}x${Math.round(h)}px`, pair: `${a.kind}+${b.kind}` });
    }
  }

  // ---- CANCEL ALL / FLATTEN ALL
  if (opt.kill === "absent") {
    // a window that only reads has no kill switches (a pop-out of a tape, an analytics page): finding one means the list of windows that carry them is wrong
    if (document.querySelector("[data-kill-switches]")) out.push({ kind: "kill-switch-unexpected", hook: "kill-switches", tag: "", text: "", rect: null, detail: "a window that only reads carries CANCEL ALL / FLATTEN ALL" });
  } else if (opt.kill) {
    const box = document.querySelector("[data-kill-switches]");
    if (!box) out.push({ kind: "kill-switch", hook: "header", tag: "", text: "", rect: null, detail: "the kill switches (data-kill-switches) are not on screen" });
    else {
      const buttons = [...box.querySelectorAll("button")];
      if (buttons.length < 2) out.push({ kind: "kill-switch", hook: "kill-switches", tag: "", text: clean(box.innerText), rect: null, detail: `${buttons.length} buttons in the kill switches, two expected` });
      for (const b of buttons) {
        const r = b.getBoundingClientRect();
        const label = clean(b.innerText);
        if (r.width < 1 || r.height < 1 || !shown(b)) {
          out.push({ kind: "kill-switch", hook: "kill-switches", tag: tagOf(b), text: label, rect: rectOf(r), detail: "not shown" });
          continue;
        }
        if (r.left < 0 || r.top < 0 || r.right > vw || r.bottom > vh) out.push({ kind: "kill-switch", hook: "kill-switches", tag: tagOf(b), text: label, rect: rectOf(r), detail: "not fully inside the window" });
        const view = visiblePart(b);
        if (view.cut === "hidden") out.push({ kind: "kill-switch", hook: "kill-switches", tag: tagOf(b), text: label, rect: rectOf(r), detail: "cut by a box that hides its overflow" });
        // covered: the element at the four corners (a pixel in) and the centre must be the button or inside it
        const pts = [[r.left + 2, r.top + 2], [r.right - 2, r.top + 2], [r.left + 2, r.bottom - 2], [r.right - 2, r.bottom - 2], [r.left + r.width / 2, r.top + r.height / 2]];
        const covered = pts.filter(([x, y]) => {
          const top = document.elementFromPoint(x, y);
          return !(top && (top === b || b.contains(top)));
        });
        if (covered.length > 0) {
          const [x, y] = covered[0];
          const top = document.elementFromPoint(x, y);
          const veil = top && top.closest("[aria-modal='true'], .modal-veil, [data-overlay]");
          out.push({ kind: veil ? "kill-switch-modal" : "kill-switch", hook: "kill-switches", tag: tagOf(b), text: label, rect: rectOf(r), detail: `covered at ${covered.length} of 5 points by ${top ? tagOf(top) + " " + hookOf(top) : "nothing"}${veil ? " (the veil of an open dialog)" : ""}` });
        }
      }
    }
  }

  // ---- a crashed panel
  for (const el of within.querySelectorAll("[data-panel-failed], [data-panel-restarting]")) push("crash", el, el.hasAttribute("data-panel-failed") ? "a panel tripped its error boundary: " + clean(el.innerText).slice(0, 120) : "a panel is restarting after a display error");
  for (const el of document.querySelectorAll('[role="alert"]')) if (/the header failed/i.test(el.innerText || "")) push("crash", el, "the header tripped its boundary (the emergency bar)");
  if (/something went wrong|error boundary/i.test(document.body.innerText)) out.push({ kind: "crash", hook: "page", tag: "", text: "", rect: null, detail: "the page says something went wrong" });

  // ---- contrast
  if (opt.contrast) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const colourCache = new Map();
    const rgba = (css) => {
      if (colourCache.has(css)) return colourCache.get(css);
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      const v = [r, g, b, a / 255];
      colourCache.set(css, v);
      return v;
    };
    const over = (top, under) => {
      const a = top[3] + under[3] * (1 - top[3]);
      if (a === 0) return [0, 0, 0, 0];
      return [0, 1, 2].map((i) => (top[i] * top[3] + under[i] * under[3] * (1 - top[3])) / a).concat(a);
    };
    const channel = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const lum = ([r, g, b]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    /**
     * The colour behind an element and whether it is a sure one (no image, gradient or canvas behind). What is painted under the text's
     * middle point, top to bottom: the element's own ancestors and what shares its parent (an input under its unit label), until opaque.
     */
    const backdrop = (el, rect) => {
      let layer = [0, 0, 0, 0];
      let sure = true;
      const cx = rect ? Math.min(vw - 1, Math.max(0, rect.left + rect.width / 2)) : -1;
      const cy = rect ? Math.min(vh - 1, Math.max(0, rect.top + rect.height / 2)) : -1;
      const under = cx >= 0 ? document.elementsFromPoint(cx, cy).filter((e) => (e === el || !el.contains(e)) && (e.contains(el) || (el.parentElement && el.parentElement.contains(e)))) : [];
      const chain = under.length > 0 ? under : (() => { const a = []; for (let n = el; n; n = n.parentElement) a.push(n); return a; })();
      for (const n of chain) {
        const s = style(n);
        if (s.backgroundImage && s.backgroundImage !== "none") sure = false;
        if (n !== el && n.querySelector(":scope > canvas") && s.position !== "static") sure = false;
        layer = over(layer, rgba(s.backgroundColor));
        if (layer[3] >= 0.999) return { layer, sure };
      }
      return { layer: over(layer, rgba(style(document.body).backgroundColor || "#000")), sure };
    };
    const seen = new Set();
    for (const t of textNodes) {
      const el = t.el;
      if (seen.has(el)) continue;
      seen.add(el);
      if (!clean(t.node.nodeValue).match(/[A-Za-z0-9]/)) continue;
      const s = style(el);
      const disabled = el.closest("[disabled], [aria-disabled='true'], fieldset:disabled") !== null;
      let opacity = 1;
      for (let n = el; n; n = n.parentElement) opacity *= Number(style(n).opacity);
      // a text that a scroll box has moved out of view (or under a bar) is measured where it is seen: another pass of a sweep, not this one
      const seenAt = visiblePart(el);
      const mid = { x: t.rects[0].left + t.rects[0].width / 2, y: t.rects[0].top + t.rects[0].height / 2 };
      if (mid.x < seenAt.box.left || mid.x > seenAt.box.right || mid.y < seenAt.box.top || mid.y > seenAt.box.bottom || mid.x < 0 || mid.y < 0 || mid.x >= vw || mid.y >= vh) continue;
      const bd = backdrop(el, t.rects[0]);
      const ink = rgba(s.color).slice();
      ink[3] *= opacity;
      const fg = over(ink, bd.layer);
      const [hi, lo] = [lum(fg), lum(bd.layer)].sort((x, y) => y - x);
      const ratio = (hi + 0.05) / (lo + 0.05);
      const size = parseFloat(s.fontSize);
      const bold = Number(s.fontWeight) >= 700;
      const large = size >= 24 || (size >= 18.66 && bold);
      if (ratio >= (large ? 3 : 4.5)) continue;
      out.push({ kind: "contrast", hook: hookOf(el), tag: tagOf(el), text: clean(t.node.nodeValue).slice(0, 50), rect: rectOf(el.getBoundingClientRect()), detail: `${Math.round(ratio * 100) / 100}:1 (${size}px${bold ? " bold" : ""}) ink ${fg.slice(0, 3).map(Math.round).join(",")} on ${bd.layer.slice(0, 3).map(Math.round).join(",")}`, ratio: Math.round(ratio * 100) / 100, size, disabled, sure: bd.sure, fg: fg.slice(0, 3).map(Math.round).join(","), bg: bd.layer.slice(0, 3).map(Math.round).join(",") });
    }
  }

  // ---- the same notice twice on one screen
  if (opt.duplicates) {
    const seenText = new Map();
    const repeated = 'tr, li, [role="row"], [role="option"], [role="menuitem"], [role="tab"], option, [data-row], [data-book-row], [data-ladder-row], [data-xray-row], [data-market-row], [data-layout-row], [data-manager-row], [data-account], [data-desk], [data-command], thead, th, label, button, summary, [data-details-toggle], [data-setup-tab-button], [data-setup-control]';
    for (const t of textNodes) {
      const el = t.el;
      const text = clean(t.node.nodeValue);
      if (text.length < 24 || text.split(" ").length < 4) continue;
      if (el.closest(repeated)) continue;
      const layer = layerOf(el);
      const key = text.toLowerCase();
      const list = seenText.get(key) || [];
      list.push({ el, layer });
      seenText.set(key, list);
    }
    // the sandbox says it is a sandbox in different words (the bar, the strip under it, the buy button's foot, a tab's note): three or more on one screen is a crowd
    {
      const notes = [];
      for (const t of textNodes) {
        if (!/\b(sandbox|simulated)\b/i.test(t.node.nodeValue)) continue;
        if (t.el.closest("tr, li, [role=row], [data-book-row], [data-ladder-row], [role=menuitem]")) continue;
        const owner = t.el.closest("[data-mode-banner], [data-mode-notice], [data-sandbox-chip], button, [role=status], p, div") || t.el;
        if (!notes.includes(owner) && !notes.some((n) => n.contains(owner) || owner.contains(n))) notes.push(owner);
      }
      if (notes.length >= 3) out.push({ kind: "duplicate", hook: "sandbox-notice", tag: "", text: "sandbox / simulated notice", rect: null, detail: `the sandbox says "sandbox" or "simulated" in ${notes.length} places on one screen`, count: notes.length, places: notes.slice(0, 5).map((n) => clean(n.innerText).slice(0, 40)) });
    }
    for (const [text, list] of seenText) {
      const byLayer = new Map();
      for (const item of list) byLayer.set(item.layer, (byLayer.get(item.layer) || 0) + 1);
      const count = Math.max(...byLayer.values());
      if (count < 2) continue;
      // the same element in the same place, over and over: the rows of a list, not a notice shown twice
      if (new Set(list.map((i) => hookOf(i.el) + "|" + tagOf(i.el))).size === 1) continue;
      const first = list[0].el;
      out.push({ kind: "duplicate", hook: hookOf(first), tag: tagOf(first), text: text.slice(0, 70), rect: rectOf(first.getBoundingClientRect()), detail: `the same sentence is on screen ${count} times`, count, places: list.map((i) => hookOf(i.el) || tagOf(i.el)).slice(0, 4) });
    }
  }
  return out;
}

/**
 * The keyboard walk of one open dialog (runs in the page, driven from outside by real key events): reports what the
 * focus is now and where the dialog's controls are. `scope` is the dialog's selector.
 */
export function focusState(scope) {
  const dialog = document.querySelector(scope);
  const at = document.activeElement;
  const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [role="tab"], [role="switch"], [role="menuitem"]';
  const items = dialog ? [...dialog.querySelectorAll(FOCUSABLE)].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; }) : [];
  const idOf = (el) => (el ? `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}|${(el.getAttribute("aria-label") || el.innerText || el.getAttribute("data-modal-cancel") || el.value || "").replace(/\s+/g, " ").trim().slice(0, 24)}` : "none");
  // CANCEL ALL and FLATTEN ALL are two more stops of a modal dialog's focus (v1.2.3): where the focus is now, and how many such stops the page has
  const kill = [...document.querySelectorAll("[data-kill-switches] button:not([disabled])")].filter((el) => el.getClientRects().length > 0);
  return { inside: Boolean(dialog && at && dialog.contains(at)), at: idOf(at), count: items.length, ids: items.map(idOf), tabbable: items.filter((el) => el.tabIndex >= 0).length, present: Boolean(dialog), bodyFocus: at === document.body || at === null, killStop: Boolean(at && at.closest && at.closest("[data-kill-switches]")), killStops: kill.length };
}

/** A stable short id for a finding, to group the same defect across sizes, DPRs and scenes. */
export function signature(f) {
  const digits = (s) => String(s || "").replace(/[0-9]+([.,][0-9]+)*/g, "#").slice(0, 28);
  // the same kind of element in the same place is one root cause, whatever its words: the text counts only where the words ARE the defect
  const wordsMatter = f.kind === "duplicate" || f.kind === "overlap" || f.kind === "kill-switch" || f.kind === "console-error" || f.kind === "failed-request" || f.kind === "crash" || f.kind === "unreachable";
  return [f.kind, f.hook, f.tag, f.kind === "overlap" ? `${f.otherHook || ""}` : "", f.kind === "contrast" ? `${f.fg}/${f.bg}` : "", wordsMatter ? digits(f.full || f.text) : ""].join("|");
}
