// What a pasted text puts into a number field, and when an open socket counts as lost (the screen audit of 1.3.0, U-14 and U-15): the rules alone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pastedNumber } from "../src/numberFields.ts";
import { silenceWatch, silentWords } from "../src/silence.ts";

test("a pasted number: a comma is a point, or stands between thousands as the desk writes them; one that can be both is said, not guessed", () => {
  const made = (text) => pastedNumber(text);
  assert.equal(made("1,5"), "1.5");
  assert.equal(made("0,125"), "0.125");
  assert.equal(made(",5"), ".5");
  assert.equal(made("-2,5"), "-2.5");
  assert.equal(made("1,2345"), "1.2345");
  // the desk's own figures
  assert.equal(made("86,500.5"), "86500.5");
  assert.equal(made("$1,234,567"), "1234567");
  assert.equal(made(" $86,500.0 "), "86500.0");
  // and the other way of writing them
  assert.equal(made("1.234,5"), "1234.5");
  assert.equal(made("1 234,5"), "1234.5");
  for (const both of ["1,000", "86,500", "$1,250", "-3,125"]) assert.equal(made(both), "both", both);
  // nothing to do: the browser's own paste
  for (const own of ["15", "1.5", "", "abc", "1,2,3", "1,2x"]) assert.equal(made(own), null, own);
});

test("an open socket that says nothing for five seconds is lost; a look that comes late itself starts the count again", () => {
  const watch = silenceWatch(0);
  for (let t = 1000; t <= 5000; t += 1000) assert.equal(watch.look(t), false, `${t}`);
  assert.equal(watch.look(6000), true);
  watch.heard(6100);
  assert.equal(watch.look(7000), false);
  // the machine slept for an hour: what the core says now is on its way
  assert.equal(watch.look(3_600_000), false);
  for (let t = 1; t <= 5; t += 1) assert.equal(watch.look(3_600_000 + t * 1000), false, `${t}`);
  assert.equal(watch.look(3_606_000), true);
  assert.match(silentWords(true), /may still go out/);
  assert.doesNotMatch(silentWords(false), /may still/);
});
