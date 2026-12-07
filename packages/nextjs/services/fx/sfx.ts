import { useFxSettings } from "~~/services/fx/fxSettings";

/**
 * Sound effects, synthesised with the Web Audio API: no audio files to download, nothing to license,
 * and each sound costs a handful of oscillator nodes that the browser frees when they stop.
 *
 * Browsers keep audio suspended until the page gets a user gesture. The context is created lazily and
 * unlocked on the first pointer/key press, so a sound fired before that (a market bubble on page load)
 * is simply skipped rather than queued.
 */
export type SfxName = "swapOpened" | "swapClosed" | "claimed" | "lpSupplied" | "marketSwap";

type ToneSpec = {
  /** Start, seconds after "now". */
  at: number;
  freq: number;
  /** Glide to this frequency over the tone. */
  to?: number;
  dur: number;
  type?: OscillatorType;
  /** Peak gain before the master volume (0..1). */
  gain?: number;
};

const MASTER_VOLUME = 0.16;

let ctx: AudioContext | null = null;
let master: GainNode | null = null;

const getContext = (): AudioContext | null => {
  if (typeof window === "undefined") return null;
  if (ctx) return ctx;
  const Ctor =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    ctx = new Ctor();
    master = ctx.createGain();
    master.gain.value = MASTER_VOLUME;
    master.connect(ctx.destination);
  } catch {
    ctx = null;
  }
  return ctx;
};

let unlockInstalled = false;
/** Resume the audio context on the first user gesture. Safe to call repeatedly. */
export const installAudioUnlock = () => {
  if (unlockInstalled || typeof window === "undefined") return;
  unlockInstalled = true;
  const unlock = () => {
    const c = getContext();
    if (c && c.state === "suspended") void c.resume().catch(() => undefined);
    window.removeEventListener("pointerdown", unlock);
    window.removeEventListener("keydown", unlock);
  };
  window.addEventListener("pointerdown", unlock, { passive: true });
  window.addEventListener("keydown", unlock);
};

const playTone = (c: AudioContext, out: AudioNode, t: ToneSpec) => {
  const start = c.currentTime + t.at;
  const end = start + t.dur;
  const osc = c.createOscillator();
  const env = c.createGain();
  osc.type = t.type ?? "triangle";
  osc.frequency.setValueAtTime(t.freq, start);
  if (t.to) osc.frequency.exponentialRampToValueAtTime(t.to, end);
  // Short attack and an exponential tail: no clicks at either end.
  env.gain.setValueAtTime(0.0001, start);
  env.gain.exponentialRampToValueAtTime(t.gain ?? 0.6, start + Math.min(0.012, t.dur / 4));
  env.gain.exponentialRampToValueAtTime(0.0001, end);
  osc.connect(env).connect(out);
  osc.start(start);
  osc.stop(end + 0.02);
};

// Notes (Hz), so the patches below read as music rather than numbers.
const N = { C5: 523.25, E5: 659.25, G5: 783.99, B5: 987.77, C6: 1046.5, E6: 1318.5 };

const SOUNDS: Record<SfxName, ToneSpec[]> = {
  // Rising major arpeggio with a bright top: the "you're in" cha-ching.
  swapOpened: [
    { at: 0, freq: N.C5, dur: 0.12 },
    { at: 0.07, freq: N.E5, dur: 0.12 },
    { at: 0.14, freq: N.G5, dur: 0.14 },
    { at: 0.21, freq: N.C6, dur: 0.38, gain: 0.7 },
    { at: 0.21, freq: N.E6, dur: 0.3, type: "sine", gain: 0.25 },
  ],
  // A settled two-note resolve.
  swapClosed: [
    { at: 0, freq: N.G5, dur: 0.14, type: "sine" },
    { at: 0.1, freq: N.C5, dur: 0.3, type: "sine" },
  ],
  // Coin pickup.
  claimed: [
    { at: 0, freq: N.B5, dur: 0.08, type: "square", gain: 0.25 },
    { at: 0.07, freq: N.E6, dur: 0.32, type: "square", gain: 0.25 },
  ],
  // Bubbly rise: liquidity going in.
  lpSupplied: [
    { at: 0, freq: 420, to: 760, dur: 0.12, type: "sine" },
    { at: 0.09, freq: 560, to: 980, dur: 0.12, type: "sine" },
    { at: 0.18, freq: 700, to: 1300, dur: 0.18, type: "sine" },
  ],
  // Someone else opened a swap: a quiet pop, never louder than your own events.
  marketSwap: [{ at: 0, freq: 900, to: 320, dur: 0.09, type: "sine", gain: 0.35 }],
};

/** Play a sound if sounds are on and the page has been interacted with. Never throws. */
/** A resume that hasn't settled by now was refused (no user gesture): drop the sound, don't queue it. */
const RESUME_GRACE_MS = 250;

const schedule = (c: AudioContext, out: AudioNode, name: SfxName) => {
  try {
    for (const tone of SOUNDS[name]) playTone(c, out, tone);
  } catch {
    // Audio is decoration; never let it break a flow.
  }
};

export const playSfx = (name: SfxName) => {
  const { sound } = useFxSettings.getState();
  if (!sound) return;
  const c = getContext();
  if (!c || !master) return;
  const out = master;
  if (c.state === "running") {
    schedule(c, out, name);
    return;
  }
  if (c.state !== "suspended") return;
  // Never schedule on a suspended context: its clock is frozen, so queued tones would all fire at once
  // on the first click. Inside a gesture the resume settles at once and the sound plays; without one it
  // stays pending (or settles much later on the next gesture) and the sound is discarded.
  const asked = performance.now();
  c.resume()
    .then(() => {
      if (c.state === "running" && performance.now() - asked < RESUME_GRACE_MS) schedule(c, out, name);
    })
    .catch(() => undefined);
};
