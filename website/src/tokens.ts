// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The numbers of tokens.css for what is not a stylesheet: the head of each page (site-build.ts) and the tests. No imports, so plain Node loads it.

export type Colour = [red: number, green: number, blue: number];

/** The page's own value of a colour in the text of tokens.css: the first one, that of `:root`. */
export function colour(css: string, name: string): Colour {
  const found = new RegExp(`--${name}: (\\d+) (\\d+) (\\d+);`).exec(css);
  if (!found) throw new Error(`tokens.css has no --${name}`);
  return [Number(found[1]), Number(found[2]), Number(found[3])];
}

export const hex = (value: Colour): string => `#${value.map((part) => part.toString(16).padStart(2, "0")).join("")}`;
