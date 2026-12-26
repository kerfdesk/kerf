// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

/** What Review says of records that did not reach the journal; null when all of them did. */
export function unsavedWords(dropped: number | null | undefined): { text: string; title: string } | null {
  if (!dropped || dropped < 0) return null;
  const one = dropped === 1;
  return {
    text: `${dropped.toLocaleString("en-US")} not saved`,
    title: `${dropped.toLocaleString("en-US")} journal record${one ? "" : "s"} of this start of KERF ${one ? "is" : "are"} not in the file, so these numbers miss ${one ? "it" : "them"}: the disk was full or the folder could not be written. KERF writes what it still holds once it can.`,
  };
}
