// What can be pressed must look it (owner, 23.12): the check of one screen, menu or dialog. `flatPressables(scope)` runs in the page (page.evaluate) and
// returns the controls that read as plain text: no surface of their own, no border, no ring, and no place that says it for them. An empty list is the goal.
//
//   import { flatPressables } from "./pressables.mjs";
//   assert.deepEqual(await desk.page.evaluate(flatPressables, "[data-setup]"), []);
//
// The places that say it for a control inside them: a row of tabs (the chosen one is told by a surface or a line), a segmented control (its track), a group
// of rows (`.grp`: the frame, the tile of the icon, the control at the right), a list to pick from, a table's cells, the timeframes of the chart, and what is
// marked `data-plain-press` with the reason as its value (a price of the book, a candle: data that answers a click).

/* global document, window, getComputedStyle */
export function flatPressables(scope = "body") {
  const PRESS = 'button, a[href], summary, select, input:not([type="hidden"]), textarea, [role="button"], [role="switch"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="checkbox"], [role="radio"], [role="slider"]';
  const PLACES = '[role="tablist"], [role="tab"], .seg-group, .grp, [role="listbox"], table, .td, .th, [data-timeframes], [data-plain-press]';
  const rgba = (css) => {
    const m = (css ?? "").match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 0];
    return [m[0] ?? 0, m[1] ?? 0, m[2] ?? 0, m.length > 3 ? m[3] : 1];
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
  const near = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) < 9;
  const behind = (el) => {
    const stack = [];
    for (let at = el; at; at = at.parentElement) {
      const c = rgba(getComputedStyle(at).backgroundColor);
      if (c[3] > 0) stack.push(c);
      if (c[3] === 1) break;
    }
    return stack.reduceRight((under, top) => over(top, under), [0, 0, 0, 1]);
  };
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.right <= 0 || r.top >= window.innerHeight || r.left >= window.innerWidth) return false;
    return el.checkVisibility ? el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : el.offsetParent !== null;
  };
  const surfaced = (el) => {
    const s = getComputedStyle(el);
    const under = behind(el.parentElement ?? document.body);
    const bg = rgba(s.backgroundColor);
    if (bg[3] > 0 && !near(over(bg, under), under)) return true;
    if (s.backgroundImage !== "none") return true;
    for (const side of ["Top", "Right", "Bottom", "Left"]) {
      const c = rgba(s[`border${side}Color`]);
      if (parseFloat(s[`border${side}Width`]) >= 1 && s[`border${side}Style`] !== "none" && c[3] > 0 && !near(over(c, under), under)) return true;
    }
    return s.boxShadow !== "none" && !/rgba\(0, 0, 0, 0\)/.test(s.boxShadow.split(/,(?![^(]*\))/)[0]);
  };
  // one of a row of choices inside a track or a panel of its own
  const choice = (el) => (el.hasAttribute("aria-pressed") || el.hasAttribute("aria-checked")) && el.parentElement?.matches('[role="group"], [role="radiogroup"], [data-choices]') && surfaced(el.parentElement);
  // behind an open window or menu nothing is looked at
  const windows = [...document.querySelectorAll('[aria-modal="true"]')].filter(shown);
  const front = windows.at(-1) ?? null;
  const native = (el) => el.matches('input[type="checkbox"], input[type="radio"], input[type="range"], input[type="color"], input[type="file"]');
  const out = [];
  for (const el of document.querySelectorAll(`${scope} :is(${PRESS})`)) {
    if (!shown(el) || native(el) || el.closest(PLACES)) continue;
    if (front && !front.contains(el)) continue;
    if (surfaced(el) || choice(el)) continue;
    // a switch draws its track inside its button; a field of several parts has its frame around it
    if (el.matches('[role="switch"], [role="checkbox"], [role="radio"], [role="slider"]') && [...el.querySelectorAll("*")].some(surfaced)) continue;
    if (el.matches("input, textarea, select") && el.parentElement && el.closest(".field-box, .field, .bv-input")) continue;
    // what a control draws of itself fills it: a card that is one button
    const box = el.getBoundingClientRect();
    if ([...el.children].some((c) => c.getBoundingClientRect().width * c.getBoundingClientRect().height > box.width * box.height * 0.8 && surfaced(c))) continue;
    const name = (el.getAttribute("aria-label") || el.innerText || el.value || el.title || "").replace(/\s+/g, " ").trim().slice(0, 60);
    const at = el.closest("[data-setup-control], [data-panel], [data-ws-panel], section, [role=dialog], [role=menu]");
    const where = at ? [...at.attributes].filter((a) => a.name.startsWith("data-") && a.value.length < 30).slice(0, 2).map((a) => `${a.name}=${a.value}`).join(" ") : "";
    out.push(`${el.tagName.toLowerCase()} "${name}" [${where}] .${String(el.className.baseVal ?? el.className).split(/\s+/).slice(0, 6).join(".")}`);
  }
  return [...new Set(out)];
}
