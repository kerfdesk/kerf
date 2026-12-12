// v1.2.3, the control scale (design review DR-23 and systemic point 1): what the page is asked and what the answer means. The desk has three heights of control
// (src/index.css: --ctl-h 32, --ctl-h-sm 24, --ctl-h-row 20 for a named dense table) and every `.btn`, `.seg-group`, `.field`, `.chip-act` and `.ws-btn` takes one of them from
// its size class. The check measures the real page: a control of that family drawn under 24 px high outside the allow-list, and a row of controls side by side that are
// not one height. `controlsInPage` runs in the page (it is sent as source and needs nothing of this file); `judge` is plain code over what it found, so the rules
// are tested on their own (tests/v123-control-scale-logic.test.mjs) and the browser test (tests/v123-control-scale.test.mjs) only has to look.

/** The least height of anything that is clicked, in CSS px (WCAG 2.2, target size, minimum: 24 x 24). */
export const MIN_PX = 24;

/** The least height of a switch's row (the switch and its words are one target: `Toggle`, src/components/ui.tsx): the small control of the scale, whatever the track inside it draws. */
export const SWITCH_PX = 24;

/** The least height of a tick-box that stands in a row of a table (`Check size="row"`, --ctl-h-row): the dense table's own row control. Anywhere else a tick-box is MIN_PX. */
export const ROW_PX = 20;

/** Heights that differ by no more than this are one height (a border drawn on a half pixel). */
export const SAME_PX = 1.5;

/**
 * The places that do not follow the scale yet, each with why. A control inside one of them is not measured, and a row of controls that holds one is not judged.
 * The Positions table and its cards follow the scale now (their controls are 24 px, `[data-pos-controls]`); the DOM head's close button and the task cards are not redesigned yet
 * (design review DR-05 and DR-08): their markup is untouched and src/index.css keeps their buttons as they were (the block that names the same selectors). An entry no scene of the test ever meets fails: the list says what is true.
 */
export const ALLOW = [
  ["[data-position-slot]", "the DOM head's position line and its close button (DR-05)"],
  ["[data-close-shares-idle]", "the close button of a flat DOM head (DR-05)"],
  ["[data-task-list]", "the task cards under the ticket: their buttons are not redesigned yet (DR-08)"],
];

/** The controls of the scale, as selectors. A `.seg` inside a `.seg-group` is measured as its group (the group is the control and its segments fill it). */
export const FAMILY = [
  [".btn", "btn"],
  [".seg-group", "seg-group"],
  [".field", "field"],
  [".chip-act", "chip"],
  [".ws-btn", "ws-btn"],
];

/**
 * Runs in the page. Returns every visible control of the family (`controls`), each with its box and the ids of its three nearest ancestors, the other things that are
 * clicked (`others`: a bare button, a link, a tab, a text field that is not a `.field`) that are drawn under 24 px high, every segment of a segmented control (`segs`: the group
 * is the control of the scale, and each segment in it is what is clicked), every visible tick-box (`ticks`): its click
 * target is the row it stands in (the label that holds it), and a tick-box with no label is its own 13 px box, and every visible switch (`switches`): the element
 * with `role="switch"` is the click target, the track and the words inside it.
 */
export function controlsInPage(allow, minPx) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.display === "none" || s.visibility === "hidden") return false;
      // a measuring copy (the bottom panel's strip keeps one to know what fits) is not a control the person sees
      if (n.getAttribute("aria-hidden") === "true" || n.hasAttribute("inert")) return false;
    }
    return true;
  };
  const ids = new Map();
  const idOf = (el) => {
    if (!ids.has(el)) ids.set(el, ids.size + 1);
    return ids.get(el);
  };
  const hook = (el) => {
    for (let n = el; n && n !== document.body; n = n.parentElement) for (const a of n.attributes) if (a.name.startsWith("data-") && a.name.length < 44 && !/^data-(state|radix|overlay|index)/.test(a.name)) return a.name.slice(5);
    return "";
  };
  const words = (el) => (el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || el.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim().slice(0, 34);
  const allowedBy = (el) => allow.filter((selector) => el.closest(selector) !== null);
  const chain = (el) => {
    const out = [];
    for (let n = el.parentElement; n && out.length < 3; n = n.parentElement) out.push(idOf(n));
    return out;
  };
  const family = ".btn, .seg-group, .field, .chip-act, .ws-btn";
  const controls = [];
  for (const el of document.querySelectorAll(`${family}, .seg`)) {
    const kind = el.classList.contains("seg") && !el.classList.contains("seg-group") ? (el.closest(".seg-group") ? null : "seg") : el.classList.contains("seg-group") ? "seg-group" : el.classList.contains("btn") ? "btn" : el.classList.contains("field") ? "field" : el.classList.contains("chip-act") ? "chip" : "ws-btn";
    if (!kind || !visible(el)) continue;
    const r = el.getBoundingClientRect();
    const by = allowedBy(el);
    controls.push({ kind, tag: el.tagName.toLowerCase(), h: Math.round(r.height * 100) / 100, w: Math.round(r.width * 100) / 100, left: r.left, right: r.right, top: r.top, bottom: r.bottom, text: words(el), hook: hook(el), allowed: by[0] ?? null, by, own: idOf(el), chain: chain(el) });
  }
  const others = [];
  for (const el of document.querySelectorAll('button, a[href], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], input:not([type="hidden"]):not([type="checkbox"]), textarea')) {
    // a switch is judged as a switch (below), even when it is a button of the scale
    if (el.matches(`${family}, .seg`) || el.closest(".seg-group") || el.getAttribute("role") === "switch" || !visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.height >= minPx - 0.01) continue;
    // a link inside a sentence is text, not a control
    if (el.tagName === "A" && getComputedStyle(el).display === "inline") continue;
    const by = allowedBy(el);
    others.push({ tag: el.tagName.toLowerCase(), h: Math.round(r.height * 100) / 100, w: Math.round(r.width * 100) / 100, text: words(el), hook: hook(el), allowed: by[0] ?? null, by });
  }
  const ticks = [];
  for (const el of document.querySelectorAll('input[type="checkbox"], [role="checkbox"]')) {
    if (!visible(el)) continue;
    const row = el.closest("label") ?? el;
    const r = row.getBoundingClientRect();
    const by = allowedBy(el);
    ticks.push({ h: Math.round(r.height * 100) / 100, w: Math.round(r.width * 100) / 100, bare: row === el, inTable: row.closest("td, th, tr, [role='row'], [role='cell']") !== null, text: words(row), hook: hook(row), allowed: by[0] ?? null, by });
  }
  const segs = [];
  for (const el of document.querySelectorAll(".seg-group .seg")) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    const by = allowedBy(el);
    segs.push({ h: Math.round(r.height * 100) / 100, w: Math.round(r.width * 100) / 100, text: words(el), hook: hook(el), allowed: by[0] ?? null, by });
  }
  const switches = [];
  for (const el of document.querySelectorAll('[role="switch"]')) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    const by = allowedBy(el);
    switches.push({ h: Math.round(r.height * 100) / 100, w: Math.round(r.width * 100) / 100, on: el.getAttribute("aria-checked"), tag: el.tagName.toLowerCase(), text: words(el), hook: hook(el), allowed: by[0] ?? null, by });
  }
  // an entry of the allow-list is "met" when a control of the family or a clicked thing sits inside it: the list names places that hold controls
  const matched = allow.filter((selector) => controls.some((c) => c.by.includes(selector)) || others.some((o) => o.by.includes(selector)) || ticks.some((t) => t.by.includes(selector)) || switches.some((w) => w.by.includes(selector)) || segs.some((g) => g.by.includes(selector)));
  return { controls, others, ticks, switches, segs, matched };
}

/** Whether two controls stand side by side in one row: one of the three nearest ancestors is shared, neither holds the other, they overlap in height and not in width. */
export function sideBySide(a, b) {
  if (a.chain.includes(b.own) || b.chain.includes(a.own)) return false;
  if (!a.chain.some((id) => b.chain.includes(id))) return false;
  const overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (overlap < 0.5 * Math.min(a.h, b.h)) return false;
  return a.right <= b.left + 1 || b.right <= a.left + 1;
}

/** A tick-box whose click target is too small: the row it stands in is under 24 px (under 20 in a row of a table), or it has no row and is its own box. */
export const smallTick = (t, minPx = MIN_PX) => t.bare || t.h < (t.inTable ? ROW_PX : minPx) - 0.01;

/** A segment of a segmented control drawn under 24 px high: the group may be 24 and a border or padding inside it leave each segment less (they were 22). */
export const smallSeg = (g, minPx = MIN_PX) => g.h < minPx - 0.01;

/** A switch whose click target is too small: the element with `role="switch"` is under 24 px high (the track inside it may be 16 or 18). */
export const smallSwitch = (w, minPx = SWITCH_PX) => w.h < minPx - 0.01;

/**
 * The verdict on what the page showed: `small` are the controls of the family under 24 px high and not allowed, `rows` the rows of controls that are not one height
 * (each with its members), `heights` how many controls there are at each height (the census), `others` what else is clicked under 24 px, `ticks` the tick-boxes
 * whose target is under 24 px (20 in a table row) or that have no row at all, `switches` the switches under 24 px high.
 */
export function judge(found, minPx = MIN_PX) {
  const mine = found.controls.filter((c) => !c.allowed);
  const small = mine.filter((c) => c.h < minPx - 0.01);
  const parent = mine.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < mine.length; i += 1) for (let j = i + 1; j < mine.length; j += 1) if (sideBySide(mine[i], mine[j])) parent[find(i)] = find(j);
  const groups = new Map();
  mine.forEach((c, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), c]));
  const rows = [...groups.values()].filter((members) => members.length > 1 && Math.max(...members.map((m) => m.h)) - Math.min(...members.map((m) => m.h)) > SAME_PX);
  const heights = {};
  for (const c of mine) heights[Math.round(c.h)] = (heights[Math.round(c.h)] ?? 0) + 1;
  return { small, rows, heights, others: found.others.filter((o) => !o.allowed), ticks: (found.ticks ?? []).filter((t) => !t.allowed && smallTick(t, minPx)), switches: (found.switches ?? []).filter((w) => !w.allowed && smallSwitch(w, minPx)), segs: (found.segs ?? []).filter((g) => !g.allowed && smallSeg(g, minPx)) };
}

/** A line for the failure of a tick-box. */
export const describeTick = (t) => `tick-box "${t.text}" ${t.bare ? "has no row to click, its own box is" : "target is"} ${t.h}px${t.inTable ? " (in a table row)" : ""} [${t.hook || "no hook"}]`;

/** A line for the failure of a segment. */
export const describeSeg = (g) => `segment "${g.text}" is ${g.h}px high, ${g.w}px wide [${g.hook || "no hook"}]`;

/** A line for the failure of a switch. */
export const describeSwitch = (w) => `switch "${w.text}" (${w.on === "true" ? "on" : "off"}) is ${w.h}px high, ${w.w}px wide [${w.hook || "no hook"}]`;

/** A line for a failure: what it was and how high. */
export const describe = (c) => `${c.kind}${c.tag !== "button" && c.tag !== "input" ? `<${c.tag}>` : ""} "${c.text}" ${c.h}px [${c.hook || "no hook"}]`;
