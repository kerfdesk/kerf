// The questions of the product page: the FAQPage data in the head of the built page says what its section says, and the README opens with the same facts.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DIST, SITE } from "./dist-host.mjs";
import { FAQ } from "../src/faq.ts";
import { FEES } from "../src/config.ts";

const built = existsSync(path.join(DIST, "index.html"));
const skip = built ? false : "no dist/ yet: run `npm run build` first";
const readme = readFileSync(path.join(SITE, "../README.md"), "utf8");

test("the FAQPage data is the list of the page, word for word", { skip }, () => {
  const html = readFileSync(path.join(DIST, "features/index.html"), "utf8");
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  assert.equal(blocks.length, 1, "the questions; the product is in the head of the first page");
  assert.doesNotMatch(readFileSync(path.join(DIST, "index.html"), "utf8"), /"FAQPage"/, "the data stands where the questions are");
  const data = blocks.map((block) => JSON.parse(block[1])).find((block) => block["@type"] === "FAQPage");
  assert.equal(data["@context"], "https://schema.org");
  assert.deepEqual(data.mainEntity.map((item) => ({ q: item.name, a: item.acceptedAnswer.text })), FAQ.map(({ q, a }) => ({ q, a })));
  assert.ok(data.mainEntity.every((item) => item["@type"] === "Question" && item.acceptedAnswer["@type"] === "Answer"));
});

test("the facts: the fee of the config, the systems of the releases, the license; the README says the same", () => {
  const all = FAQ.map(({ a }) => a).join(" ");
  assert.ok(all.includes(`${FEES.builderCapBps} bps`));
  assert.doesNotMatch(all, /open[- ]source/i);
  assert.ok(all.includes("tokens named KERF have nothing to do with this project"));
  // the README is one page and says the same facts in its own words: [the page's words, the README's]
  for (const [fact, inReadme] of [["source-available", "Source-available"], ["Apple silicon", "Apple silicon"], ["x86-64", "Linux"], ["0.5 bps", "0.5 bps"], ["kerfdesk.app/demo", "kerfdesk.app/demo"], ["cannot withdraw", "It can't withdraw"]]) {
    assert.ok(all.includes(fact), `the page: ${fact}`);
    assert.ok(readme.includes(inReadme), `the README: ${inReadme}`);
  }
});
