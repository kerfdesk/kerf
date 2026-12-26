// A look at the sandbox's desk in a real browser, for the 1.3 work: serves dist-sandbox, opens the desk the address asks for, does a few
// steps, and leaves a screenshot with the screen's count (v130-screen-lib.mjs) after each. Not a test file.
//
//   node tests/v130-peek.mjs --out <folder> [--dist dist-sandbox] [--size 1600x900] [--query "&desk=modes&labs=0"] [--steps "shot:idle;key:F3;shot:review"]
//
// A step is `shot:<name>`, `key:<chord>`, `click:<selector>`, `type:<text>`, `wait:<ms>`, `eval:<js>`, `count:<selector>` (the count of one part),
// `part:<name>=<selector>` (a screenshot of one element), `hover:<selector>`, `move:<x>,<y>` or `fps:<seconds>` (the frames the page drew
// while the sandbox streamed: frames a second, the longest gap between two frames, the long tasks; with `fps:<seconds>,drag` the chart is
// dragged from side to side meanwhile).

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "./browser.mjs";
import { loadPlaywright, options } from "./v130-desk.mjs";
import { countScreenSource } from "./v130-screen-lib.mjs";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const opts = options();
const OUT = path.resolve(opts.out ?? "peek");
mkdirSync(OUT, { recursive: true });
const [width, height] = (opts.size ?? "1600x900").split("x").map(Number);
// --dist <folder>: a sandbox built elsewhere (several builds side by side); dist-sandbox by default
const server = await serve(path.resolve(UI, opts.dist ?? "dist-sandbox"), { routes: { "/": "sandbox.html" } });
const { chromium } = loadPlaywright();
const browser = await chromium.launch({ channel: process.env.CHROME_PATH ? undefined : "chrome", executablePath: process.env.CHROME_PATH || undefined, headless: true });
const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: Number(opts.scale ?? 1) });
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
await page.goto(`${server.url}/?seed=42${opts.query ?? "&desk=modes&labs=0"}`);
await page.waitForFunction(() => Boolean(window.__KERF_SANDBOX__?.desk()) && (document.querySelector("[data-desk-bar]") !== null || document.querySelector("header.hdr") !== null), null, { timeout: 30_000 });
await page.waitForTimeout(Number(opts.settle ?? 3000));
const lines = [];
for (const step of (opts.steps ?? "shot:idle").split(";").map((s) => s.trim()).filter(Boolean)) {
  const at = step.indexOf(":");
  const [what, arg] = at < 0 ? [step, ""] : [step.slice(0, at), step.slice(at + 1)];
  if (what === "key") await page.keyboard.press(arg);
  else if (what === "click") await page.locator(arg).first().click();
  else if (what === "type") await page.keyboard.type(arg);
  else if (what === "wait") await page.waitForTimeout(Number(arg));
  else if (what === "hover") await page.locator(arg).first().hover();
  else if (what === "move") await page.mouse.move(...arg.split(",").map(Number));
  else if (what === "part") {
    const [name, selector] = [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)];
    await page.waitForTimeout(400);
    await page.locator(selector).first().screenshot({ path: path.join(OUT, `${name}.png`) });
    lines.push(`part ${name}: ${selector}`);
  } else if (what === "fps") {
    const [seconds, drag] = arg.split(",");
    const ms = Number(seconds) * 1000;
    // the page's own work meanwhile (a screen caps the frames at 60 a second, so the frames alone do not tell two desks apart): the
    // seconds its main thread spent in scripts, in layout and in styles, from the browser's own counters
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const counters = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
    const before = await counters();
    const measuring = page.evaluate(
      (span) =>
        new Promise((resolve) => {
          const gaps = [];
          let long = 0;
          const observer = new PerformanceObserver((list) => (long += list.getEntries().length));
          try {
            observer.observe({ entryTypes: ["longtask"] });
          } catch {
            // no long task timing in this browser
          }
          const start = performance.now();
          let last = start;
          const frame = (now) => {
            gaps.push(now - last);
            last = now;
            if (now - start < span) requestAnimationFrame(frame);
            else {
              observer.disconnect();
              gaps.sort((a, b) => a - b);
              resolve({ fps: (gaps.length * 1000) / (now - start), worstMs: gaps.at(-1), p95Ms: gaps[Math.floor(gaps.length * 0.95)], longTasks: long });
            }
          };
          requestAnimationFrame(frame);
        }),
      ms,
    );
    if (drag) {
      const box = await page.locator("[data-axis-rows] canvas").first().boundingBox();
      if (box) {
        const y = box.y + box.height / 2;
        const until = Date.now() + ms - 300;
        await page.mouse.move(box.x + box.width * 0.5, y);
        await page.mouse.down();
        for (let i = 0; Date.now() < until; i += 1) await page.mouse.move(box.x + box.width * (0.5 + 0.25 * Math.sin(i / 12)), y);
        await page.mouse.up();
      }
    }
    const got = await measuring;
    const after = await counters();
    await cdp.detach();
    const busy = (name) => (((after[name] ?? 0) - (before[name] ?? 0)) * 1000) / Number(seconds);
    lines.push(`fps ${arg}: ${got.fps.toFixed(1)} frames a second, the 95th gap ${got.p95Ms.toFixed(1)} ms, the worst ${got.worstMs.toFixed(1)} ms, ${got.longTasks} long tasks; main thread busy ${busy("TaskDuration").toFixed(0)} ms a second (scripts ${busy("ScriptDuration").toFixed(0)}, layout ${busy("LayoutDuration").toFixed(0)}, styles ${busy("RecalcStyleDuration").toFixed(0)})`);
  } else if (what === "eval") lines.push(`eval ${arg} -> ${JSON.stringify(await page.evaluate(arg))}`);
  else if (what === "count") {
    const count = await page.evaluate(`${countScreenSource}(${JSON.stringify(arg)})`);
    lines.push(`count ${arg}: ${count ? `${count.buttons} controls, ${count.words} words` : "not there"}`);
  } else if (what === "shot") {
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT, `${arg}.png`) });
    const count = await page.evaluate(`${countScreenSource}()`);
    writeFileSync(path.join(OUT, `${arg}.json`), JSON.stringify(count, null, 1));
    lines.push(`${arg}: ${count.buttons} controls, ${count.words} words, ${count.figures} figures`);
  }
  await page.waitForTimeout(250);
}
for (const line of lines) console.log(line);
if (errors.length) console.log(`page errors (${errors.length}):\n${[...new Set(errors)].slice(0, 12).join("\n")}`);
await browser.close();
await server.close();
