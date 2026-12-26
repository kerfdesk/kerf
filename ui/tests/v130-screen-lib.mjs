// What a person has in front of them on the desk, counted: the buttons that can be pressed and the
// words that can be read, in the window as it stands. Used by the 1.3 baseline (v130-baseline.mjs)
// and by the screen budget of the new layout. Not a test file itself.
//
// The method, fixed here so that "before" and "after" are counted the same way:
//
//   A control is an element a person can press or type into: button, a[href], input (not hidden),
//   select, textarea, summary, and anything with a role of button, tab, switch, checkbox, radio,
//   menuitem, option, link, combobox, slider or spinbutton. A control inside another control counts
//   once (the outer one).
//
//   It is visible when it has a box of at least 4 x 4 px, is not display:none / visibility:hidden /
//   opacity 0, is not inside [hidden], [inert] or [aria-hidden="true"], when the middle of its box
//   lies inside the window, and when every ancestor that clips its overflow still shows that middle
//   (a row scrolled out of a panel is not on the screen).
//
//   Words are counted in the visible text nodes by the same rule (the middle of the text's own box),
//   after trimming: a word is a run of characters with at least one letter in it. "BTC-PERP" is one
//   word, "$1,000.50" and "0.21" are none (they are figures, counted apart), "10x" is one.
//
// The function is shipped to the page as source, so it uses nothing from this module's scope.

/** Runs in the page. `scope`: a selector to count inside (default: the whole document). */
export function countScreen(scope) {
  const root = scope ? document.querySelector(scope) : document.body;
  if (!root) return null;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const CONTROL = 'button, a[href], input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="link"], [role="combobox"], [role="slider"], [role="spinbutton"]';

  const shownAt = (element, x, y) => {
    if (x < 0 || y < 0 || x >= vw || y >= vh) return false;
    for (let node = element; node && node !== document.documentElement; node = node.parentElement) {
      if (node.hidden || node.inert || node.getAttribute("aria-hidden") === "true") return false;
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      if (node !== element && /(hidden|auto|scroll|clip)/.test(`${style.overflowX} ${style.overflowY}`)) {
        const box = node.getBoundingClientRect();
        if (x < box.left || x >= box.right || y < box.top || y >= box.bottom) return false;
      }
    }
    return true;
  };

  const controls = [];
  for (const element of root.querySelectorAll(CONTROL)) {
    if (element.parentElement?.closest(CONTROL)) continue;
    const box = element.getBoundingClientRect();
    if (box.width < 4 || box.height < 4) continue;
    if (!shownAt(element, box.left + box.width / 2, box.top + box.height / 2)) continue;
    const name = (element.getAttribute("aria-label") || element.innerText || element.value || element.getAttribute("title") || element.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim().slice(0, 60);
    const kind = element.getAttribute("role") || element.tagName.toLowerCase();
    controls.push({ kind, name, disabled: element.disabled === true || element.getAttribute("aria-disabled") === "true", x: Math.round(box.left), y: Math.round(box.top), w: Math.round(box.width), h: Math.round(box.height) });
  }

  let words = 0;
  let figures = 0;
  const texts = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue.replace(/\s+/g, " ").trim();
    if (!text || !node.parentElement) continue;
    const tag = node.parentElement.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "OPTION") continue;
    range.selectNodeContents(node);
    const box = range.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) continue;
    if (!shownAt(node.parentElement, box.left + box.width / 2, box.top + box.height / 2)) continue;
    let own = 0;
    for (const token of text.split(" ")) {
      if (/\p{L}/u.test(token)) own += 1;
      else if (/\d/.test(token)) figures += 1;
    }
    words += own;
    if (own) texts.push(text.slice(0, 80));
  }

  // canvases draw text the DOM does not hold (the chart's axes, the footprint): named, not counted
  const canvases = [...root.querySelectorAll("canvas")].filter((canvas) => {
    const box = canvas.getBoundingClientRect();
    return box.width >= 40 && box.height >= 40 && shownAt(canvas, box.left + box.width / 2, box.top + box.height / 2);
  }).length;

  const byKind = {};
  for (const control of controls) byKind[control.kind] = (byKind[control.kind] ?? 0) + 1;
  return { window: [vw, vh], buttons: controls.length, enabled: controls.filter((c) => !c.disabled).length, words, figures, canvases, byKind, controls, texts };
}

/** The same count through any driver that can evaluate source in the page (Playwright's `page.evaluate`, the CDP driver's). */
export const countScreenSource = `(${countScreen})`;
