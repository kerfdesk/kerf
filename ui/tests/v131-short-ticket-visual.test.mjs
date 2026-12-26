// The ticket in a window 720 px high (1280x720, and 1920x1080 at 150 %; the lead, 23.12). With a task or a position on it the row of Passive / Normal /
// Urgent was scrolled out of the form, and nothing said so. In a real browser at the text sizes 12 to 15: the last row of the Smart Maker's form is
// inside the form with nothing on the ticket, while a Smart Maker works, when it is done, when it is a line, and with the position alone; no control
// of the form is gone, none lies on another, and a stop that is on has its fields on a line of its own.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;
before(async () => {
  if (skip) return;
  desk = await startDesk("v131-short-ticket");
});
after(async () => {
  await desk?.stop();
});

const textSize = (px) => desk.page.evaluate((step) => document.documentElement.style.setProperty("--k-fs-step", `${step}px`), px - 12);

const look = async (px, where, stop = "off") => {
  await textSize(px);
  await desk.frame();
  await desk.frame();
  const seen = await desk.page.evaluate(() => {
    const form = document.querySelector("[data-ticket-form]");
    const edge = form.getBoundingClientRect();
    const all = [...form.querySelectorAll("button, input")].filter((e) => e.getClientRects().length > 0).map((e) => ({ name: e.getAttribute("aria-label") ?? e.textContent.trim(), r: e.getBoundingClientRect() }));
    const over = [];
    for (const [i, a] of all.entries()) for (const b of all.slice(i + 1)) if (Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left) > 0.5 && Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top) > 0.5) over.push(`${a.name} on ${b.name}`);
    const rows = [...form.querySelectorAll("[data-urgency-option]")].map((e) => e.getBoundingClientRect());
    return { names: all.map((e) => e.name), over, rows: rows.map((r) => r.bottom - edge.bottom), scrolled: form.scrollTop };
  });
  assert.equal(seen.scrolled, 0, where);
  assert.equal(seen.rows.length, 3, `${where}: Passive, Normal, Urgent`);
  if (stop === "off") for (const under of seen.rows) assert.ok(under <= 0.5, `${where}: the row of the urgency ends ${under.toFixed(1)} px under the form's edge`);
  for (const name of ["Buy", "Sell", "Stop", "Reduce only", "Max", "Passive", "Normal", "Urgent"]) assert.ok(seen.names.includes(name), `${where}: ${name} is in the form (${seen.names.join(", ")})`);
  assert.deepEqual(seen.over, [], `${where}: nothing lies on another`);
};

for (const px of [12, 13, 15])
  test(`1280x720, text ${px}: the row Passive / Normal / Urgent is seen whatever stands on the ticket`, { skip, timeout: 180_000 }, async () => {
    await desk.open({ width: 1280, height: 720, desk: "modes", labs: false, coin: "BTC" });
    await desk.run(3);
    await look(px, "nothing on the ticket");
    await desk.post("/api/chase/start", { coin: "BTC", is_buy: true, usd: 1000 });
    await desk.run(1);
    await look(px, "a Smart Maker works");
    for (let i = 0; i < 60 && !(await desk.state()).chases.every((chase) => chase.outcome); i += 1) await desk.run(8);
    await desk.run(2);
    await look(px, "the Smart Maker is done");
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.mangle = (m) => (m.t === "state" ? { ...m, now: m.now + 120_000 } : m);
    });
    await desk.run(2);
    await desk.page.waitFor(() => /1 finished task/.test(document.querySelector("[data-ticket-working]")?.innerText ?? ""), { what: "the line of the finished task" });
    await look(px, "a line of finished tasks");
    for (const chase of (await desk.state()).chases) await desk.post("/api/dismiss", { id: chase.id });
    await desk.run(2);
    await desk.page.waitFor(() => !/finished task/.test(document.querySelector("[data-ticket-working]")?.innerText ?? ""), { what: "the finished task dismissed" });
    await look(px, "the position alone");
    // the stop on: its fields and Reduce only have a line each
    await desk.page.click(() => document.querySelector('[data-ticket-stop] [role="switch"]'));
    await desk.page.waitFor(() => document.querySelector('[data-ticket-stop="on"]') !== null, { what: "the stop on" });
    await look(px, "the stop on", "on");
    assert.ok(await desk.page.evaluate(() => document.querySelector("[data-ticket-reduce-only]").getBoundingClientRect().top >= document.querySelector("[data-ticket-stop]").getBoundingClientRect().bottom - 0.5), "a line each");
    assert.deepEqual(desk.page.errors, []);
  });

test("1280x720: a Smart Maker that was canceled with nothing filled leaves its card with Dismiss, and the row of the urgency is seen over it", { skip, timeout: 180_000 }, async () => {
  for (const px of [12, 13, 15]) {
    await desk.open({ width: 1280, height: 720, desk: "modes", labs: false, coin: "ETH" });
    await desk.post("/api/chase/start", { coin: "ETH", is_buy: true, usd: 20, offset_ticks: 40 });
    await desk.run(1);
    for (const chase of (await desk.state()).chases) await desk.post("/api/chase/cancel", { id: chase.id });
    await desk.run(2);
    assert.deepEqual((await desk.state()).chases.map((chase) => chase.outcome), ["canceled"]);
    await look(px, `text ${px}, canceled`);
    const dismiss = await desk.page.evaluate(() => {
      const b = [...document.querySelectorAll("[data-ticket-working] button")].find((e) => /^Dismiss/.test(e.textContent.trim()));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { whole: r.bottom <= document.querySelector("[data-ticket-below]").getBoundingClientRect().bottom + 0.5, text: document.querySelector("[data-ticket-working]").innerText.replace(/\s+/g, " ").slice(0, 90) };
    });
    assert.match(dismiss?.text ?? "", /nothing filled/, `text ${px}`);
    assert.ok(dismiss.whole, `text ${px}: Dismiss is seen whole`);
  }
});
