// Connect a bot's Create against the desk's real answer: /api/bots answers as it is (the bot and its address), not { ok, data },
// and refuses with { code, msg }. Through the page's `post` a bot was made and the page said "HTTP 200", so the address shown once
// was lost (found by the readiness check of 1.3 on a clean Ubuntu, 2026-12-18). The sandbox wraps its answers, so its tests never saw it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readBotAnswer } from "../src/botsDesk.ts";

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("a bot route's answer: the desk's own (the bot and its address), its refusal in its words, and the sandbox's wrapped one", () => {
  const made = { bot: { id: 4, name: "ft", mode: "paper", coins: ["BTC"], max_order_usd: 15 }, token: "a".repeat(32), base_url: `http://127.0.0.1:8787/hl/${"a".repeat(32)}` };
  assert.deepEqual(readBotAnswer(200, made), made);
  assert.throws(
    () => readBotAnswer(400, { code: "bot_refused", msg: "BTC already belongs to ft, and a market is one bot's: name other markets for this one, or remove ft" }),
    (e) => e.message.startsWith("BTC already belongs to ft") && e.code === "bot_refused" && e.status === 400,
  );
  assert.deepEqual(readBotAnswer(200, { ok: true, data: made }), made);
  assert.throws(() => readBotAnswer(200, { ok: false, error: "no" }), /^Error: no$/);
  assert.throws(() => readBotAnswer(502, null), /HTTP 502/);
});

test("Connect a bot creates through the bots' requests, which read that answer, not through the page's { ok, data } post", () => {
  const dialog = readFileSync(path.join(UI, "src/components/ConnectBot.tsx"), "utf8");
  assert.match(dialog, /botsApi\.create\(\s*botRequest\(/);
  assert.doesNotMatch(dialog, /post<BotMade>|from "\.\.\/store"/);
  const api = readFileSync(path.join(UI, "src/botsDeskApi.ts"), "utf8");
  assert.match(api, /create: \(body: unknown\) => send<BotMade>\("POST", "\/api\/bots", body\)/);
  assert.match(api, /return readBotAnswer<T>\(answer\.status/);
});
