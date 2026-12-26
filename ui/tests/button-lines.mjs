// A button that lies on the words of another line: for every button on screen, the words beside it (in up to three boxes around it, not its own) whose
// lines its box crosses. In the page: page.evaluate(buttonsOnWords). Used by v131-button-lines-visual.test.mjs.
export function buttonsOnWords(root = "body") {
  const out = [];
  const seen = (el) => {
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && Number(s.opacity) > 0.05;
  };
  /** The box layer an element is drawn on: words scrolled under a fixed or a sticky one are not beside it. */
  const layer = (el) => {
    for (let at = el; at && at !== document.body; at = at.parentElement) if (/fixed|sticky|absolute/.test(getComputedStyle(at).position)) return at;
    return document.body;
  };
  /** The part of a line that its scrolling and clipping boxes let through. */
  const shown = (el, r) => {
    let [t, l, bottom, right] = [r.top, r.left, r.bottom, r.right];
    for (let at = el; at && at !== document.body; at = at.parentElement) {
      if (getComputedStyle(at).overflow === "visible" || getComputedStyle(at).display === "inline") continue;
      const c = at.getBoundingClientRect();
      [t, l, bottom, right] = [Math.max(t, c.top), Math.max(l, c.left), Math.min(bottom, c.bottom), Math.min(right, c.right)];
    }
    return bottom - t < (r.bottom - r.top) * 0.6 || right <= l ? null : { left: l, right };
  };
  for (const button of document.querySelectorAll(`${root} button, ${root} a[href], ${root} [role="button"]`)) {
    const b = button.getBoundingClientRect();
    if (b.width < 2 || b.height < 2 || b.bottom < 0 || b.top > innerHeight || !seen(button)) continue;
    // only what a person sees: not under a dialog, not scrolled out of its box
    const top = document.elementFromPoint(Math.min(innerWidth - 1, b.x + b.width / 2), Math.min(innerHeight - 1, Math.max(0, b.y + b.height / 2)));
    if (!top || !(button === top || button.contains(top))) continue;
    let near = button.parentElement;
    for (let up = 0; up < 2 && near.parentElement && near !== document.body; up += 1) near = near.parentElement;
    const walk = document.createTreeWalker(near, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode(); node; node = walk.nextNode()) {
      const box = node.parentElement;
      if (!node.data.trim() || button.contains(node) || box.closest("svg, option, script, style") || !seen(box) || layer(box) !== layer(button)) continue;
      // the words of another button are that button's business
      if (box.closest('button, a[href], [role="button"]')?.contains(button)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const size = parseFloat(getComputedStyle(box).fontSize);
      for (const r of range.getClientRects()) {
        // the letters themselves, from the top of a capital to the end of a tail: Inter's box has 0.24 of the size above a capital and next to nothing under a "g"
        const [t, l] = [r.top + size * 0.22, r.bottom - size * 0.02];
        const deep = Math.min(b.bottom, l) - Math.max(b.top, t);
        const line = deep > 0.5 ? shown(box, r) : null;
        const wide = line ? Math.min(b.right, line.right) - Math.max(b.left, line.left) : 0;
        if (wide > 1) {
          out.push({ button: button.innerText.trim().slice(0, 40) || button.title.slice(0, 40), words: node.data.trim().slice(0, 60), deep: Number(deep.toFixed(1)), wide: Math.round(wide), at: [Math.round(b.x), Math.round(b.y)] });
          break;
        }
      }
    }
  }
  return out;
}
