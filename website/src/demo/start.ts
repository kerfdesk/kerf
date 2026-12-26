// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The way into /demo. A screen of 900 px and more gets the desk at once. On a narrower one the desk, laid out for 1280 px, would show its left
// edge only, so the page's own text stays (demo/index.html): what this is, two frames of it, a button that copies the link for a computer, and
// Open anyway, which opens the desk as it is. The desk's files are asked for only when it opens: a phone does not load 3 MB to read two lines.
// `/demo?embed=1` in a frame of this site (the first page, "Try it right here") is the desk alone, at any width: see embedded.ts.
import "./page.css";
import { embedded } from "./embedded";

const wide = window.matchMedia("(min-width: 900px)");

function open(): void {
  if (document.documentElement.classList.contains("desk-on")) return;
  document.documentElement.classList.add("desk-on");
  window.scrollTo(0, 0);
  void import("./main");
}

/** Copies the link printed on the page: the site's Permissions-Policy turns the Clipboard API off, so the text is selected and the browser's copy runs on it. */
function copyLink(): void {
  const link = document.querySelector("[data-demo-link]");
  const status = document.querySelector("[data-demo-status]");
  const selection = window.getSelection();
  if (!link || !status || !selection) return;
  selection.selectAllChildren(link);
  let done = false;
  try {
    done = document.execCommand("copy");
  } catch {
    done = false;
  }
  if (done) selection.removeAllRanges();
  status.textContent = done ? "Link copied. Send it to yourself and open it on a computer." : "Not copied: the link is selected, copy it by hand.";
}

if (embedded) {
  document.documentElement.classList.add("embedded");
  open();
} else if (wide.matches) open();
else {
  document.querySelector("[data-demo-open]")?.addEventListener("click", open);
  document.querySelector("[data-demo-copy]")?.addEventListener("click", copyLink);
  wide.addEventListener("change", () => wide.matches && open());
}
