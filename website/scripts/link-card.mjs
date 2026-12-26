// The picture of a link preview (PREVIEW in src/pages.ts), 1200x630: the name, the headline of the first page and the desk on ink behind the one cut of the mark, a lime line. It takes the
// desk's picture from public/media, so it is run after that one was taken, and before the build:
//   node scripts/link-card.mjs [picture of the desk]
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { findBrowser, launch } from "../../ui/tests/browser.mjs";
import { PREVIEW } from "../src/pages.ts";

const { width, height } = PREVIEW;
const here = import.meta.dirname;
const desk = process.argv[2] ?? path.join(here, "../public/media/home-desk-131.webp");
const uri = (file, type) => `data:${type};base64,${readFileSync(file).toString("base64")}`;
const MARK = '<svg width="46" height="46" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0b0d0f"/><polygon points="7,7 17,7 12.5,25 7,25" fill="#b8ff2c"/><polygon points="20,7 25,7 25,25 15.5,25" fill="#b8ff2c"/></svg>';
const CARD = `<style>
@font-face { font-family: Geologica; src: url(${uri(path.join(here, "../../ui/src/assets/fonts/geologica-700-sharp.woff2"), "font/woff2")}) format("woff2"); font-weight: 700; }
@font-face { font-family: Inter; src: url(${uri(path.join(here, "../../ui/src/assets/fonts/inter-latin-wght-normal.woff2"), "font/woff2")}) format("woff2"); font-weight: 100 900; }
body { margin: 0; } .card { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; background: #131619; color: #e9ecee; }
.plane { position: absolute; inset: 0; background: #0b0d0f; clip-path: polygon(760px 0, ${width}px 0, ${width}px ${height}px, 603px ${height}px); }
.cut { position: absolute; inset: 0; background: #b8ff2c; clip-path: polygon(760px 0, 768px 0, 611px ${height}px, 603px ${height}px); }
.name { position: absolute; left: 56px; top: 48px; display: flex; gap: 14px; align-items: center; font: 700 34px Geologica; letter-spacing: -.02em; }
h1 { position: absolute; left: 56px; top: 176px; margin: 0; font: 700 74px/1 Geologica; letter-spacing: -.045em; }
p { position: absolute; left: 58px; top: 440px; width: 400px; margin: 0; color: #aeb4bb; font: 400 25px/1.4 Inter; }
img { position: absolute; left: 560px; top: 92px; width: 860px; border-radius: 12px; box-shadow: 0 0 0 1px #383d44; }
</style><div class="card"><div class="plane"></div><div class="cut"></div><div class="name">${MARK}KERF</div><h1>One desk<br>for you and<br>your bots</h1><p>Trade Hyperliquid by hand or plug in the bot you already have</p><img src="${uri(desk, desk.endsWith(".png") ? "image/png" : "image/webp")}"></div>`;

const page = await launch(await findBrowser(), { width, height });
try {
  await page.goto("about:blank");
  await page.evaluate(async (html) => {
    document.body.innerHTML = html;
    await document.fonts.load("700 74px Geologica");
    await document.fonts.load("400 25px Inter");
    await document.querySelector("img").decode();
  }, CARD);
  const { data } = await page.cdp("Page.captureScreenshot", { format: "jpeg", quality: 90, clip: { x: 0, y: 0, width, height, scale: 1 } });
  const file = path.join(here, "../public", PREVIEW.src);
  writeFileSync(file, Buffer.from(data, "base64"));
  console.log(file);
} finally {
  await page.close();
}
