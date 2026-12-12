// The main tabs' strip: a nav that tightens itself in any font before it scrolls sideways (src/fitStrip.ts; index.css says what each level takes).

import { useRef, type ComponentProps } from "react";
import { useTightStrip } from "../fitStrip";

export function TightNav(props: ComponentProps<"nav">) {
  const ref = useRef<HTMLElement>(null);
  useTightStrip(ref);
  return <nav ref={ref} {...props} />;
}
