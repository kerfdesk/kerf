// The colour literals the desk keeps on purpose, by file and exact text, with the reason. Two readers: tests/v123-no-raw-colors.test.mjs (the linter
// lets them stand) and scripts/tokenize-colors.mjs (the codemod does not ask a person to place them).

/** The literals that stay, by file and exact text, with the reason. */
export const ALLOW = [
  {
    file: "src/chartView.ts",
    text: "#05070a",
    why: "OVERLAY_STYLE is copied byte for byte into website/src/demo/demo.css (the site forbids an inline <style>) and website/tests/demo.test.mjs compares the two texts: they change together, in the release's pass over the site",
  },
  {
    file: "src/statsCard.ts",
    text: "#0b0d0f",
    why: "the tile of KERF's mark on the card a person shares: the brand's ink, the same in every theme, as in the program's icon (scripts/make-icon.mjs)",
  },
  {
    file: "src/statsCard.ts",
    text: "#b8ff2c",
    why: "the mark on that tile: the brand's lime, the same in every theme",
  },
];
