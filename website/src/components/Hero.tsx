// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { useEffect, useRef, useState } from "react";
import { DEMO_PATH, FILM_URL, RELEASES_URL, VERSION } from "../config";
import { HOME_SHOTS } from "../pages";
import { HERO } from "../words";
import { Ext } from "./ui";

/** the size the desk is laid out for; the picture is of that window */
const DESK = HOME_SHOTS.desk.width;

/** The first screen: what KERF is and the ways in, the desk going over the edge of the page, ink behind it and the line of the cut. One press opens the desk itself, whole, in
 *  the middle of the screen; nothing of the demo is loaded before. */
export function Hero() {
  const [demo, setDemo] = useState<"off" | "loading" | "on">("off");
  const box = useRef<HTMLDivElement | null>(null);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const again = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const [place, desk] = [box.current, frame.current];
    if (demo === "off" || !place || !desk) return;
    const size = new ResizeObserver(() => {
      desk.style.transform = `scale(${place.clientWidth / DESK})`;
    });
    size.observe(place);
    return () => size.disconnect();
  }, [demo === "off"]);

  // the picture stays until the desk itself is drawn: the frame is this site's own page, so it can be asked
  useEffect(() => {
    if (demo !== "loading") return;
    const since = Date.now();
    const timer = window.setInterval(() => {
      if (!frame.current?.contentDocument?.querySelector("[data-desk-bar]") && Date.now() - since < 20_000) return;
      setDemo("on");
      frame.current?.focus({ preventScroll: true });
      // the line over the desk, with Close on it, stands at the very top of the page
      window.scrollTo({ top: 0 });
    }, 100);
    return () => window.clearInterval(timer);
  }, [demo]);

  const close = () => {
    setDemo("off");
    // the button that opened it is there again after this drawing
    window.setTimeout(() => again.current?.focus({ preventScroll: true }), 0);
  };

  const { desk, ticket } = HOME_SHOTS;
  return (
    <section id="top" aria-labelledby="hero-title" className="hero" data-desk={demo}>
      <div className="page hero-words relative z-10 pt-[104px] sm:pt-[150px] lg:w-full">
        <h1 id="hero-title" className="h1 max-lg:max-w-[9.5em]">
          {/* three lines where the desk stands beside them */}
          {HERO.lines.map((line, i) => (
            <span key={line} className="lg:block">
              {i > 0 && " "}
              {line}
            </span>
          ))}
        </h1>
        <div className="mt-6 max-w-[500px] sm:mt-[30px] lg:max-w-[min(500px,calc(50vw-140px))]">
          <p className="text-pretty text-[18px] leading-[1.5] text-fg-dim sm:text-[20px]">{HERO.text}</p>
          <div className="mt-7 flex flex-wrap gap-2.5">
            {FILM_URL && (
              <Ext href={FILM_URL} className="btn btn-main flex-1 sm:hidden">
                Watch the film
              </Ext>
            )}
            <Ext href={RELEASES_URL} className="btn btn-main max-sm:hidden">
              Download
            </Ext>
            <button ref={again} type="button" className="btn max-lg:hidden" onClick={() => setDemo("loading")} disabled={demo === "loading"} data-try>
              {demo === "loading" ? "Opening…" : "Try it right here"}
            </button>
            {/* the demo's own page opens the desk from 900 px on; narrower it could only say "on a computer", so there the way is to the minute below, which runs on any screen */}
            <a href={DEMO_PATH} className="btn max-[899px]:hidden lg:hidden">
              Try the demo
            </a>
            <a href="#smart-maker" className={FILM_URL ? "btn max-sm:flex-1 min-[900px]:hidden" : "btn max-sm:btn-main max-sm:flex-1 min-[900px]:hidden"}>
              Watch an order fill
            </a>
          </div>
          <p className="note mt-4">{HERO.systems}</p>
          <p className="note mt-1">
            Version {VERSION.replace(/^v/, "")}. {HERO.small}
          </p>
        </div>
      </div>
      <div className="hero-stage">
        <div className="hero-plane" aria-hidden="true" />
        <div className="hero-cut max-lg:page">
          <div ref={box} className="hero-desk">
            <picture>
              <source media="(max-width: 639px)" srcSet={ticket.src} width={ticket.width} height={ticket.height} />
              <img src={desk.src} width={desk.width} height={desk.height} alt={desk.alt} decoding="async" fetchPriority="high" className="block h-auto w-full" />
            </picture>
            {demo !== "off" && <iframe ref={frame} src={`${DEMO_PATH}?embed=1`} title="KERF, the demo running in this page" className="desk-frame" />}
          </div>
        </div>
        <p className="note-under page sm:hidden">{HERO.prices}</p>
      </div>
      {demo === "on" && (
        <div className="absolute inset-x-0 top-0 z-50 flex h-[72px] items-center justify-center gap-5 bg-ink-950 text-[15px]" data-desk-says>
          <span>A simulated market. Nothing is sent to an exchange.</span>
          <a href={DEMO_PATH} className="link">
            Open the demo on a page of its own
          </a>
          <button type="button" className="btn btn-sm" onClick={close}>
            Close
          </button>
        </div>
      )}
    </section>
  );
}
