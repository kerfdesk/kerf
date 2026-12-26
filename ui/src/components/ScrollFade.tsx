// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A box that scrolls sideways and says so: the side that has more of it fades out (`.fade-x` + `data-fade`, src/index.css), so a table that is
// wider than its panel never ends in half a column with nothing to show that the rest is there. It is marked `data-scroll-x`: the one kind of
// sideways scroller the desk allows (the audit flags any other).

import { useEffect, useState, type HTMLAttributes, type ReactNode } from "react";
import { cx } from "../format";

export type Fade = "none" | "left" | "right" | "both";

/** The side of a scroller that has more content than it shows, kept up to date as it scrolls, is resized or gets other content. */
export function useScrollFade<T extends HTMLElement>(): [(element: T | null) => void, Fade] {
  const [element, setElement] = useState<T | null>(null);
  const [fade, setFade] = useState<Fade>("none");
  useEffect(() => {
    if (!element) return;
    const read = () => {
      const left = element.scrollLeft > 1;
      const right = element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
      setFade(left && right ? "both" : left ? "left" : right ? "right" : "none");
    };
    // what the box holds changes its scroll width without changing the box: its children are watched too, and again whenever they are replaced
    const watch = new ResizeObserver(read);
    const observe = () => {
      watch.disconnect();
      watch.observe(element);
      for (const child of Array.from(element.children)) watch.observe(child);
    };
    observe();
    read();
    const replaced = new MutationObserver(() => {
      observe();
      read();
    });
    replaced.observe(element, { childList: true });
    element.addEventListener("scroll", read, { passive: true });
    return () => {
      element.removeEventListener("scroll", read);
      replaced.disconnect();
      watch.disconnect();
    };
  }, [element]);
  return [setElement, fade];
}

export function ScrollFadeBox(props: HTMLAttributes<HTMLDivElement> & { children?: ReactNode }) {
  const { className, children, ...rest } = props;
  const [ref, fade] = useScrollFade<HTMLDivElement>();
  return (
    <div ref={ref} className={cx("fade-x", className)} data-scroll-x data-fade={fade} {...rest}>
      {children}
    </div>
  );
}
