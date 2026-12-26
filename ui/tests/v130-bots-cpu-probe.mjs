// What the sandbox page costs without the BOTS screen's live look: the same page in the BOTS mode with Motion off and Night off, and in
// Review mode, Chrome's TaskDuration over 10 s. Not a test file.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "./browser.mjs";
import { loadPlaywright } from "./v130-desk.mjs";
const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const server = await serve(path.join(UI, "dist-sandbox"), { routes: { "/": "sandbox.html" } });
const { chromium } = loadPlaywright();
const browser = await chromium.launch({ channel: process.env.CHROME_PATH ? undefined : "chrome", executablePath: process.env.CHROME_PATH || undefined, headless: true });
async function cpu(label, key, query = "&bots=1&flow=0", hide = false) {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  await page.goto(`${server.url}/?seed=42&desk=modes&labs=0${query}`);
  await page.waitForFunction(() => Boolean(window.__KERF_SANDBOX__?.desk()) && document.querySelector("[data-desk-bar]") !== null, null, { timeout: 30_000 });
  if (key) await page.keyboard.press(key);
  if (hide) await page.addStyleTag({ content: "[data-bots-live]{display:none!important}" });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const task = async () => (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "TaskDuration").value;
  await page.waitForTimeout(2_000);
  const [t0, w0] = [await task(), Date.now()];
  await page.waitForTimeout(10_000);
  const [t1, w1] = [await task(), Date.now()];
  await page.close();
  console.log(`${label}: ${((100 * (t1 - t0)) / ((w1 - w0) / 1_000)).toFixed(1)}%`);
}
await cpu("trading mode", null);
await cpu("bots mode", "F8");
await cpu("bots mode, live look hidden", "F8", "&bots=1&flow=0", true);
await cpu("bots mode, no demo bots", "F8", "");
await browser.close();
server.close();
