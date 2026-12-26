// What "the layout holds" means, measured in the page by the real layout engine. `probeLayout`
// runs inside the browser (it is sent there as source by visual.test.mjs) and returns one line per
// defect: an empty list is a clean screen. Not a test file itself.
//
// The rules:
//   1. the page does not scroll: the desk fills the window and nothing reaches past it;
//   2. no card (.panel) and no control reaches past the window or is cut off by a box that hides
//      its overflow - a control inside a box that scrolls is fine, that is what the box is for;
//   3. no text is cut off without saying so: a `truncate` with a tooltip (title) on it or around
//      it is deliberate, anything else that hides part of its own text is a defect;
//   4. nothing that can be read or pressed sticks out of the card it belongs to;
//   5. no two controls lie on top of each other - but a bar that sticks to the edge of a box that
//      scrolls (an order form's one action) covers what scrolls under it: that is what it is for, and
//      a menu, popover or panel that opens over the page may cover a control as long as it is the
//      layer that is on top there (see LAYERS);
//   6. the top bar says every value whole: nothing in it is cut, a tooltip or not.
// With a selector, only that part of the page is probed (rule 1 still asks about the whole page).

export function probeLayout(scope) {
  // a window of its own (an editor over the desk) is probed alone: `scope` names it, and the rest of the page is not asked about
  const within = scope ? document.querySelector(scope) : document;
  if (!within) return [`nothing matches ${scope}`];
  const defects = [];
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const EPS = 1.5;
  const CONTROLS = 'button, a[href], input, select, textarea, [role="tab"], [role="button"], [role="switch"]';
  /** the things that open over the page as a layer: the More popover of a row, the chart's right-click menu, a strip menu, a chart popover, the chart's tools panel, a menu or a popover of the bar */
  const LAYERS = "[data-overlay], [data-more-menu], [data-chart-menu], [data-strip-menu-list], [data-chart-popover], [data-chart-tools-over]";

  const name = (el) => {
    const text = (el.getAttribute("aria-label") || el.innerText || el.value || el.getAttribute("placeholder") || "").trim().replace(/\s+/g, " ").slice(0, 36);
    const cls = (typeof el.className === "string" ? el.className : "").split(/\s+/).slice(0, 3).join(".");
    return `<${el.tagName.toLowerCase()}${cls ? "." + cls : ""}> "${text}"`;
  };
  const shown = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    }
    return true;
  };

  /**
   * The part of an element that its ancestors let through, and what cut it: "hidden" (a box that
   * hides its overflow and cannot be scrolled) or "scroll" (a box that scrolls).
   */
  const clipped = (el) => {
    const own = el.getBoundingClientRect();
    const box = { left: own.left, top: own.top, right: own.right, bottom: own.bottom };
    let cut = null;
    let fixed = getComputedStyle(el).position === "fixed";
    for (let node = el.parentElement; node && !fixed; node = node.parentElement) {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      const axis = (overflow, lo, hi, from, to) => {
        if (overflow === "visible") return;
        const scrolls = overflow === "auto" || overflow === "scroll";
        if (box[from] < rect[lo] - EPS || box[to] > rect[hi] + EPS) cut = cut === "hidden" ? cut : scrolls ? "scroll" : "hidden";
        box[from] = Math.max(box[from], rect[lo]);
        box[to] = Math.min(box[to], rect[hi]);
      };
      axis(style.overflowX, "left", "right", "left", "right");
      axis(style.overflowY, "top", "bottom", "top", "bottom");
      if (style.position === "fixed") fixed = true;
    }
    return { box, cut, own, gone: box.right - box.left < 1 || box.bottom - box.top < 1 };
  };

  // 1. the page itself
  const root = document.documentElement;
  if (root.scrollWidth > vw + EPS) defects.push(`horizontal scroll: the page is ${root.scrollWidth}px wide in a ${vw}px window`);
  if (root.scrollHeight > vh + EPS) defects.push(`vertical scroll: the page is ${root.scrollHeight}px tall in a ${vh}px window`);

  // 2. cards and controls against the window and against boxes that hide
  for (const panel of [...(within.matches?.(".panel") ? [within] : []), ...within.querySelectorAll(".panel")]) {
    if (!shown(panel)) continue;
    const view = clipped(panel);
    if (view.gone || view.cut === "scroll") continue;
    const r = view.own;
    if (view.cut === "hidden") defects.push(`card cut off by a box that hides its overflow: ${name(panel)}`);
    else if (r.left < -EPS || r.top < -EPS || r.right > vw + EPS || r.bottom > vh + EPS) defects.push(`card reaches past the window: ${name(panel)} at ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`);
  }
  const controls = [];
  for (const control of within.querySelectorAll(CONTROLS)) {
    if (!shown(control)) continue;
    const view = clipped(control);
    // scrolled out of a box that scrolls: not on screen, and meant to be reachable by scrolling
    if (view.gone && view.cut === "scroll") continue;
    if (view.cut === "hidden") {
      const lost = Math.round(view.own.width - Math.max(0, view.box.right - view.box.left)) + "x" + Math.round(view.own.height - Math.max(0, view.box.bottom - view.box.top));
      defects.push(`control cut off (${lost}px hidden): ${name(control)}`);
      continue;
    }
    const r = view.own;
    if (view.cut === null && (r.left < -EPS || r.top < -EPS || r.right > vw + EPS || r.bottom > vh + EPS)) {
      defects.push(`control reaches past the window: ${name(control)} at ${Math.round(r.left)},${Math.round(r.top)}`);
      continue;
    }
    controls.push({ el: control, box: view.box });
  }

  // 3. text that hides part of itself
  const walker = document.createTreeWalker(scope ? within : document.body, NodeFilter.SHOW_ELEMENT);
  for (let el = walker.nextNode(); el; el = walker.nextNode()) {
    if (el.tagName === "CANVAS" || el.tagName === "SVG" || el.closest("svg")) continue;
    // the word of a drawn control for a screen reader (the cross that closes a window says "Close"): hidden on purpose, 1px by 1px
    if (el.classList.contains("sr-only")) continue;
    const ownText =[...el.childNodes].some((node) => node.nodeType === 3 && node.nodeValue.trim().length > 0);
    if (!ownText && !(el.tagName === "INPUT" && el.type !== "checkbox" && el.type !== "range")) continue;
    if (!shown(el)) continue;
    const style = getComputedStyle(el);
    if (el.tagName === "INPUT") continue; // a field scrolls its own text
    const hidesX = style.overflowX !== "visible" && el.scrollWidth > el.clientWidth + 1;
    const hidesY = style.overflowY !== "visible" && style.overflowY !== "auto" && style.overflowY !== "scroll" && el.scrollHeight > el.clientHeight + 2;
    if (!hidesX && !hidesY) continue;
    if (style.overflowX === "auto" || style.overflowX === "scroll") continue;
    const view = clipped(el);
    if (view.gone) continue;
    const marked = style.textOverflow === "ellipsis" || Number(style.webkitLineClamp) > 0 || style.webkitLineClamp === "6";
    let explained = false;
    for (let node = el, depth = 0; node && depth < 4; node = node.parentElement, depth += 1) {
      if (node.getAttribute("title") || node.getAttribute("aria-label")) explained = true;
    }
    if (marked && explained) continue;
    defects.push(`${marked ? "text truncated with no tooltip" : "text cut off with no ellipsis"}: ${name(el)} (${el.scrollWidth}px of text in ${el.clientWidth}px)`);
  }

  // 4. nothing sticks out of its card
  for (const el of within.querySelectorAll(".panel *")) {
    const ownText = [...el.childNodes].some((node) => node.nodeType === 3 && node.nodeValue.trim().length > 0);
    if (!ownText && !el.matches(CONTROLS)) continue;
    if (!shown(el) || getComputedStyle(el).position === "fixed" || el.closest('[class*="absolute"]')) continue;
    const panel = el.closest(".panel");
    const view = clipped(el);
    if (view.gone || view.cut) continue;
    const p = panel.getBoundingClientRect();
    if (view.own.right > p.right + EPS || view.own.left < p.left - EPS) defects.push(`sticks out of its card sideways: ${name(el)} (${Math.round(Math.max(view.own.right - p.right, p.left - view.own.left))}px)`);
  }

  // 5. controls on top of each other
  /** the box whose rows scroll under a sticky bar this control sits in (or is), and the bar itself; null for any other control */
  const stuck = (el) => {
    for (let bar = el; bar && bar !== document.body; bar = bar.parentElement) {
      if (getComputedStyle(bar).position !== "sticky") continue;
      for (let box = bar.parentElement; box; box = box.parentElement) {
        const overflow = getComputedStyle(box).overflowY;
        if (overflow === "auto" || overflow === "scroll") return { bar, box };
      }
      return null;
    }
    return null;
  };
  const scrollsUnder = (over, under) => {
    const sticky = stuck(over);
    return sticky !== null && sticky.box.contains(under) && !sticky.bar.contains(under);
  };
  for (let i = 0; i < controls.length; i += 1) {
    for (let j = i + 1; j < controls.length; j += 1) {
      const a = controls[i];
      const b = controls[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      if (scrollsUnder(a.el, b.el) || scrollsUnder(b.el, a.el)) continue;
      const w = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
      const h = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
      if (!(w > 2 && h > 2)) continue;
      // A control of a modal dialog and a control of the page its veil covers are not on top of each other: one is behind the other's layer, out of
      // reach until the dialog closes. Something ON TOP of the dialog's control (a toast, a menu) is still a defect: there the topmost element is not the dialog's.
      const meets = document.elementFromPoint((Math.max(a.box.left, b.box.left) + Math.min(a.box.right, b.box.right)) / 2, (Math.max(a.box.top, b.box.top) + Math.min(a.box.bottom, b.box.bottom)) / 2);
      const front = meets?.closest('[aria-modal="true"]');
      if (front && front.contains(a.el) !== front.contains(b.el)) continue;
      // A menu, a popover or a panel that opens over the page (the More popover of a position's row, the chart's right-click menu, a strip menu, a chart popover,
      // the chart's tools panel) is a layer by design, as a dialog is: its controls over the controls under it are not a defect, PROVIDED the layer is what a
      // pointer meets there. The page's control on top of the layer's (a legend chip over the chart's menu) is a defect: the person would press the chip
      // through the menu. A point the window does not show tells nothing: it is let through, as it always was.
      const layerA = a.el.closest(LAYERS);
      const layerB = b.el.closest(LAYERS);
      if (Boolean(layerA) !== Boolean(layerB) && (!meets || (layerA ?? layerB).contains(meets))) continue;
      defects.push(`controls overlap by ${Math.round(w)}x${Math.round(h)}px: ${name(a.el)} and ${name(b.el)}`);
    }
  }
  // 6. the top bar says every value whole: rule 3 lets a `truncate` with a tooltip pass, and for the
  // bar that is not enough (the agent wallet, the net exposure and the account are what it is for).
  // A name that is cut on purpose has a max-width: at that width it is as meant.
  const bar = scope ? null : document.querySelector("header.hdr");
  if (bar) {
    if (bar.scrollWidth > bar.clientWidth + EPS) defects.push(`top bar: its content is ${bar.scrollWidth}px wide in a bar of ${bar.clientWidth}px`);
    for (const el of bar.querySelectorAll("*")) {
      if (el.closest("svg") || el.closest("[data-overlay], [role=dialog]") || !shown(el)) continue;
      if (getComputedStyle(el).display === "inline") continue;
      if (el.scrollWidth <= el.clientWidth + 1) continue;
      const cap = parseFloat(getComputedStyle(el).maxWidth);
      if (cap > 0 && el.clientWidth >= cap - 1) continue;
      defects.push(`top bar: a readout is cut (${el.scrollWidth}px of it in ${el.clientWidth}px): ${name(el)}`);
    }
  }
  return [...new Set(defects)];
}
