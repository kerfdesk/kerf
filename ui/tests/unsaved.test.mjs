// What Review says of journal records that are not in the file (src/unsaved.ts), without a browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { unsavedWords } from "../src/unsaved.ts";

test("Review says nothing while every record is in the journal", () => {
  for (const none of [0, undefined, null]) assert.equal(unsavedWords(none), null);
});

test("Review counts the records a full disk kept out of the journal", () => {
  const one = unsavedWords(1);
  assert.equal(one.text, "1 not saved");
  assert.match(one.title, /^1 journal record of this start of KERF is not in the file, so these numbers miss it: the disk was full/);
  const many = unsavedWords(1204);
  assert.equal(many.text, "1,204 not saved");
  assert.match(many.title, /^1,204 journal records of this start of KERF are not in the file, so these numbers miss them/);
});
