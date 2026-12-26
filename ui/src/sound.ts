// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Execution sounds, synthesized with the Web Audio API (no audio files). Every cue is built from
// short filtered-noise clicks with a little low "body", 15-35 ms each. The on/off switch is kept
// in localStorage.

import { useEffect, useRef, useSyncExternalStore } from "react";
import { useStore } from "./store";

export type Cue = "tick" | "retreat" | "alarm" | "signal";

const KEY = "kerf.sound";
const listeners = new Set<() => void>();
let enabled = readSetting();
let context: AudioContext | null = null;
let noise: AudioBuffer | null = null;
const lastPlayed: Record<Cue, number> = { tick: 0, retreat: 0, alarm: 0, signal: 0 };

function readSetting(): boolean {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

export function setSoundEnabled(on: boolean) {
  enabled = on;
  try {
    localStorage.setItem(KEY, on ? "on" : "off");
  } catch {
    // storage can be unavailable (private window): the switch still works for this tab
  }
  listeners.forEach((listener) => listener());
  if (on) play("tick");
}

export function useSoundEnabled(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => enabled,
  );
}

function audio(): AudioContext | null {
  try {
    if (!context) context = new AudioContext();
    // Browsers start audio suspended until the page has been clicked once.
    if (context.state === "suspended") void context.resume();
    return context;
  } catch {
    return null;
  }
}

// 60 ms of white noise, made once
function noiseBuffer(ctx: AudioContext): AudioBuffer {
  if (noise && noise.sampleRate === ctx.sampleRate) return noise;
  const buffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * 0.06), ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  noise = buffer;
  return buffer;
}

// 1 ms attack, then exponential decay to silence after `ms`
function envelope(ctx: AudioContext, at: number, peak: number, ms: number): GainNode {
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(peak, at + 0.001);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + ms / 1000);
  return gain;
}

// band-passed noise (the "snap") plus a short falling sine (the "body"), both gone within `ms`
function click(ctx: AudioContext, at: number, opts: { snapHz: number; bodyHz: number; ms: number; volume: number }) {
  const ms = Math.min(35, Math.max(15, opts.ms));
  const source = ctx.createBufferSource();
  source.buffer = noiseBuffer(ctx);
  const band = ctx.createBiquadFilter();
  band.type = "bandpass";
  band.frequency.setValueAtTime(opts.snapHz, at);
  band.Q.setValueAtTime(1.4, at);
  // a gentle low-pass takes the hiss off the top: muted, not bright
  const soften = ctx.createBiquadFilter();
  soften.type = "lowpass";
  soften.frequency.setValueAtTime(opts.snapHz * 2.2, at);
  source.connect(band).connect(soften).connect(envelope(ctx, at, opts.volume, ms)).connect(ctx.destination);
  source.start(at);
  source.stop(at + ms / 1000 + 0.01);

  const body = ctx.createOscillator();
  body.type = "sine";
  body.frequency.setValueAtTime(opts.bodyHz, at);
  body.frequency.exponentialRampToValueAtTime(opts.bodyHz * 0.7, at + ms / 1000);
  body.connect(envelope(ctx, at, opts.volume * 0.55, ms)).connect(ctx.destination);
  body.start(at);
  body.stop(at + ms / 1000 + 0.01);
}

function render(ctx: AudioContext, cue: Cue, t: number) {
  switch (cue) {
    case "tick": // a fill: one crisp, quiet click
      click(ctx, t, { snapHz: 2600, bodyHz: 190, ms: 18, volume: 0.22 });
      break;
    case "retreat": // the shield stepped back: a soft double click, the second one lower
      click(ctx, t, { snapHz: 1700, bodyHz: 160, ms: 16, volume: 0.18 });
      click(ctx, t + 0.07, { snapHz: 1250, bodyHz: 140, ms: 16, volume: 0.16 });
      break;
    case "signal": // an extension radar rule matched: two light clicks, the second one higher
      click(ctx, t, { snapHz: 2100, bodyHz: 210, ms: 15, volume: 0.17 });
      click(ctx, t + 0.06, { snapHz: 3000, bodyHz: 260, ms: 15, volume: 0.17 });
      break;
    case "alarm": // a guard trip / FLATTEN ALL: a firm triple clack, twice
      for (let round = 0; round < 2; round++) {
        for (let i = 0; i < 3; i++) {
          click(ctx, t + round * 0.42 + i * 0.09, { snapHz: 950, bodyHz: 105, ms: 34, volume: 0.42 });
        }
      }
      break;
  }
}

// the same cue is not repeated within 1.2 s, so bursts stay calm
export function play(cue: Cue) {
  if (!enabled) return;
  const now = performance.now();
  if (now - lastPlayed[cue] < 1200) return;
  lastPlayed[cue] = now;
  const ctx = audio();
  if (!ctx) return;
  quietly(() => render(ctx, cue, ctx.currentTime + 0.01));
}

// A cue is never worth an action: FLATTEN ALL plays its alarm before it sends, and an audio
// device that fails mid-graph (unplugged, a closed context) must not stop the request behind it.
function quietly(build: () => void) {
  try {
    build();
  } catch {
    // no sound this time
  }
}

// An execution hotkey fired: one soft, low click. Not a cue of play(): every press must be felt,
// so it is never held back, and it must not be mistaken for the tick of a fill.
export function playKey() {
  if (!enabled) return;
  const ctx = audio();
  if (ctx) quietly(() => click(ctx, ctx.currentTime + 0.01, { snapHz: 1400, bodyHz: 120, ms: 16, volume: 0.18 }));
}

/** Setup's "Test audio": every cue in a row, even with the sounds off. False if there is no audio output. */
export function testAudio(): boolean {
  const ctx = audio();
  if (!ctx) return false;
  const t = ctx.currentTime + 0.03;
  render(ctx, "tick", t);
  render(ctx, "retreat", t + 0.45);
  render(ctx, "signal", t + 0.8);
  render(ctx, "alarm", t + 1.2);
  return true;
}

// plays a cue when one of the core's counters moves: fills, shield retreats, guard trips
export function useExecutionSounds() {
  const fills = useStore((s) => s.state?.session.fills);
  const retreats = useStore((s) => s.state?.session.toxic_retreats);
  const trips = useStore((s) => s.state?.guard.trips);
  const last = useRef<{ fills?: number; retreats?: number; trips?: number }>({});
  useEffect(() => {
    const before = last.current;
    if (before.trips != null && trips != null && trips > before.trips) play("alarm");
    else if (before.retreats != null && retreats != null && retreats > before.retreats) play("retreat");
    else if (before.fills != null && fills != null && fills > before.fills) play("tick");
    last.current = { fills, retreats, trips };
  }, [fills, retreats, trips]);
}
