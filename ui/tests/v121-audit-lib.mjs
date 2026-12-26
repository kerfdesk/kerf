// The DOM rules of the v1.2.1 UX audit (tests/v121-ux-audit.test.mjs), measured in the page by the real layout engine. Each function here
// is sent to the browser as source and returns one line per defect: an empty list is a clean screen. Not a test file itself.
//
// They add to tests/layout-probe.mjs (nothing reaches past the window, nothing is cut off or overlaps) what the owner asked the audit to
// hold on EVERY screen, tab, preset and dialog at 1920x1080 and 1280x720:
//   - no horizontal scroll: `scrollWidth <= clientWidth + 1` for the page, the scope and every box inside it that can scroll;
//   - no scroller inside a scroller: a box that really scrolls down has no ancestor (inside the scope) that really scrolls down too;
//   - the segments of one segmented control are equally wide (2 px of slack);
//   - no button says less than its label (its text is not cut off);
//   - one meaning, one colour: what buys is the palette's green, what sells its red.

/** The palette's side colours as the browser computes them (tailwind.config.js: bid #21c392, ask #ec616b). */
export const BID_RGB = [33, 195, 146];
export const ASK_RGB = [236, 97, 107];

/**
 * Rules of the whole screen (or of `scope` alone: a dialog, a panel). Options:
 *   `nested: false` leaves out the scroller-inside-a-scroller rule (the page as a whole: a column of the classic page scrolls and holds
 *     tables that scroll; the rule is for ORDER ENTRY and for dialogs);
 *   `allowNested`: selectors of boxes that may scroll inside a scroller on purpose (a code sample in a dialog);
 *   `allowScrollX`: selectors of boxes that scroll sideways on purpose (a wide table inside its own body, a strip of tabs).
 * Keep both lists short and named.
 */
export function auditLayout(scope, options) {
  const within = scope ? document.querySelector(scope) : document.body;
  if (!within) return [`nothing matches ${scope}`];
  const allowNested = (options && options.allowNested) || [];
  const allowScrollX = (options && options.allowScrollX) || [];
  const nested = !options || options.nested !== false;
  const defects = [];
  const EPS = 1;

  const name = (el) => {
    const hook = [...el.attributes].find((a) => a.name.startsWith("data-") && !/^data-(state|radix)/.test(a.name));
    const text = (el.getAttribute("aria-label") || el.innerText || "").trim().replace(/\s+/g, " ").slice(0, 40);
    const cls = (typeof el.className === "string" ? el.className : "").split(/\s+/).filter(Boolean).slice(0, 3).join(".");
    return `<${el.tagName.toLowerCase()}${hook ? `[${hook.name}${hook.value ? `=${hook.value}` : ""}]` : cls ? `.${cls}` : ""}> "${text}"`;
  };
  const shown = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    return true;
  };
  const boxes = [within, ...within.querySelectorAll("*")].filter(shown);

  // 1. no horizontal scroll: the page itself, then every box that could show one
  const page = document.scrollingElement || document.documentElement;
  if (page.scrollWidth > page.clientWidth + EPS) defects.push(`the page scrolls sideways: ${page.scrollWidth} > ${page.clientWidth}`);
  for (const el of boxes) {
    const style = getComputedStyle(el);
    const canScrollX = style.overflowX === "auto" || style.overflowX === "scroll";
    if (!canScrollX && el !== within) continue;
    // a table body, a tab strip or a code sample that scrolls sideways inside its own box says so with this attribute
    if (el.closest("[data-scroll-x]")) continue;
    if (allowScrollX.some((selector) => el.matches(selector) || el.closest(selector))) continue;
    if (el.scrollWidth > el.clientWidth + EPS) defects.push(`horizontal scroll in ${name(el)}: ${el.scrollWidth} > ${el.clientWidth}`);
  }

  // 2. no scroller inside a scroller (vertical)
  const scrollsDown = (el) => {
    const style = getComputedStyle(el);
    return (style.overflowY === "auto" || style.overflowY === "scroll") && el.scrollHeight > el.clientHeight + EPS;
  };
  for (const el of nested ? boxes : []) {
    if (!scrollsDown(el)) continue;
    if (allowNested.some((selector) => el.matches(selector) || el.closest(selector))) continue;
    for (let parent = el.parentElement; parent && within.contains(parent); parent = parent.parentElement) {
      if (scrollsDown(parent)) {
        defects.push(`a scroller inside a scroller: ${name(el)} in ${name(parent)}`);
        break;
      }
      if (parent === within) break;
    }
  }

  // 3. the segments of one control are equally wide
  for (const group of within.querySelectorAll(".seg-even, [data-seg-even]")) {
    if (!shown(group)) continue;
    const widths = [...group.children].filter(shown).map((child) => child.getBoundingClientRect().width);
    if (widths.length < 2) continue;
    const spread = Math.max(...widths) - Math.min(...widths);
    if (spread > 2) defects.push(`segments of ${name(group)} differ by ${spread.toFixed(1)} px: ${widths.map((w) => w.toFixed(1)).join(", ")}`);
  }

  // 4. no button says less than its label
  for (const button of within.querySelectorAll('button, [role="tab"], [role="button"], a.btn')) {
    if (!shown(button)) continue;
    const style = getComputedStyle(button);
    const hides = style.overflowX !== "visible" || style.textOverflow === "ellipsis";
    // a deliberate truncation carries a tooltip with the whole text
    if (button.getAttribute("title") || button.getAttribute("aria-label")) {
      if (!hides) continue;
      if (button.scrollWidth <= button.clientWidth + EPS) continue;
      if (button.matches(".truncate, [data-truncate]") || button.querySelector(".truncate")) continue;
    }
    if (hides && button.scrollWidth > button.clientWidth + EPS) defects.push(`a clipped button: ${name(button)} (${button.scrollWidth} > ${button.clientWidth})`);
    // a label that wraps out of the button's own box
    for (const child of button.children) {
      if (!shown(child)) continue;
      const a = button.getBoundingClientRect();
      const b = child.getBoundingClientRect();
      if (b.left < a.left - 2 || b.right > a.right + 2 || b.top < a.top - 2 || b.bottom > a.bottom + 2) {
        if (getComputedStyle(child).position === "absolute") continue;
        defects.push(`a label reaches out of its button: ${name(button)}`);
        break;
      }
    }
  }
  return defects;
}

/** The computed background of the first element `selector` matches, as [r, g, b] (null: no such element, or no colour). */
export function backgroundOf(selector) {
  const el = document.querySelector(selector);
  if (!el) return null;
  const match = getComputedStyle(el).backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
  if (!match || match[4] === "0") return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** The computed text colour of the first element `selector` matches, as [r, g, b]. */
export function colourOf(selector) {
  const el = document.querySelector(selector);
  if (!el) return null;
  const match = getComputedStyle(el).color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Whether a colour is the palette's green (or red): each channel within `slack` of it (a hover or a disabled state may tint it). */
export const isColour = (rgb, target, slack = 24) => Array.isArray(rgb) && rgb.every((channel, i) => Math.abs(channel - target[i]) <= slack);

/** Requests of the page that failed or were refused: nothing of the desk's own may be among them on a clean screen. */
export const failedRequests = (page) =>
  page.requests
    .filter((r) => r.failed || (typeof r.status === "number" && r.status >= 400))
    .filter((r) => !/favicon/i.test(r.url))
    .map((r) => `${r.method} ${r.url} ${r.failed ?? r.status}`);
