// What "the text can be read" means, measured in the page: the contrast of an element's text colour against
// what is behind it (the backgrounds of it and its parents laid over each other, down to the page), by the
// WCAG formula. `measureContrast` runs inside the browser (it is sent there as source) and returns one row
// for each element it was asked about: the words, the two colours, the ratio and the size of the text. AA
// asks for 4.5 for small text and 3 for large (from 24 px, or 18.66 px in bold). Not a test file itself.

export function measureContrast(selector) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  /** any CSS colour as [r, g, b, a], through the canvas: it knows every notation the page may use */
  const rgba = (css) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#000";
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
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
  const luminance = ([r, g, b]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  const backdrop = (el) => {
    let layer = [0, 0, 0, 0];
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      const bg = rgba(style.backgroundColor);
      // a node's own opacity lightens what it paints: it is part of what is behind the text only through its colour
      layer = over(layer, bg);
      if (layer[3] >= 0.999) return layer;
    }
    return over(layer, rgba(getComputedStyle(document.body).backgroundColor || "#000"));
  };
  const rows = [];
  for (const el of document.querySelectorAll(selector)) {
    if (el.offsetParent === null && getComputedStyle(el).position !== "fixed") continue;
    const text = (el.innerText || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ");
    if (!text) continue;
    const style = getComputedStyle(el);
    const bg = backdrop(el);
    // the text's own alpha (a colour with an opacity) and the element's opacity both thin the ink
    let opacity = 1;
    for (let node = el; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
    const ink = rgba(style.color);
    ink[3] *= opacity;
    const fg = over(ink, bg);
    const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
    const size = parseFloat(style.fontSize);
    const bold = Number(style.fontWeight) >= 700;
    rows.push({
      text: text.slice(0, 40),
      selector: `${el.tagName.toLowerCase()}${el.dataset.placement ? `[${el.dataset.placement}]` : ""}${el.dataset.linkChip ? `[${el.dataset.linkChip}]` : ""}`,
      ratio: Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100,
      size,
      large: size >= 24 || (size >= 18.66 && bold),
      fg: fg.slice(0, 3).map(Math.round).join(","),
      bg: bg.slice(0, 3).map(Math.round).join(","),
    });
  }
  return rows;
}

/** The rows that fall short of WCAG AA. */
export function shortOfAA(rows) {
  return rows.filter((row) => row.ratio < (row.large ? 3 : 4.5));
}
