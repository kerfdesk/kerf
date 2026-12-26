// A tab that outlived its KERF (src/signIn.ts): what the look for an engine says when the page's socket did not open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HEALTH_ROUTE, lookForEngine, looksOnTry, NEW_SIGN_IN, SIGNED_ROUTE } from "../src/signIn.ts";

const answers = (table) => async (path) => {
  const answer = table[path];
  if (!answer) throw new TypeError("Failed to fetch");
  return { status: answer.status, json: async () => answer.body };
};

test("nothing answers, or something that is not KERF: the engine is not there", async () => {
  assert.equal(await lookForEngine(answers({})), "none");
  assert.equal(await lookForEngine(answers({ [HEALTH_ROUTE]: { status: 404, body: null } })), "none");
  assert.equal(await lookForEngine(answers({ [HEALTH_ROUTE]: { status: 200, body: { app: "other" } }, [SIGNED_ROUTE]: { status: 401, body: {} } })), "none");
  assert.equal(await lookForEngine(answers({ [HEALTH_ROUTE]: { status: 200, body: null } })), "none");
});

test("a KERF that runs and refuses this tab has a new sign-in; one that lets it in is up; one on its way out is stopping", async () => {
  const health = { status: 200, body: { app: "kerf", version: "1.3.0", stopping: false } };
  assert.equal(await lookForEngine(answers({ [HEALTH_ROUTE]: health, [SIGNED_ROUTE]: { status: 401, body: { ok: false, error: "not signed in" } } })), "signin");
  assert.equal(await lookForEngine(answers({ [HEALTH_ROUTE]: health, [SIGNED_ROUTE]: { status: 200, body: { ok: true, data: [] } } })), "up");
  assert.equal(await lookForEngine(answers({ [HEALTH_ROUTE]: { status: 200, body: { app: "kerf", stopping: true } }, [SIGNED_ROUTE]: { status: 401, body: {} } })), "stopping");
  // it went away between the two requests
  assert.equal(await lookForEngine(answers({ [HEALTH_ROUTE]: health })), "none");
});

test("the words name where the new sign-in comes from; a page that retries by itself looks with the first failed try and every fifth", () => {
  assert.equal(NEW_SIGN_IN, "KERF is running again with a new sign-in: open it from the app or run kerf attach");
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 11].map((n) => looksOnTry(n, false)), [true, false, false, false, false, true, false, true]);
  assert.deepEqual([1, 2, 3].map((n) => looksOnTry(n, true)), [true, true, true]);
});
