import { create } from "zustand";

/**
 * Game-feel preferences: sound effects and celebration animations. Per browser, stored as one JSON
 * blob. Both default on; reads are guarded so a
 * private window or blocked storage just runs on the defaults.
 */
export const FX_STORAGE_KEY = "kairos:fx";

export type FxPrefs = {
  /** Play sound effects. */
  sound: boolean;
  /** Confetti and live swap bubbles. Off is forced (not stored) when the OS asks for reduced motion. */
  effects: boolean;
};

const DEFAULTS: FxPrefs = { sound: true, effects: true };

type FxSettingsState = FxPrefs & {
  hydrated: boolean;
  set: (patch: Partial<FxPrefs>) => void;
  /** Read the stored prefs. Idempotent; call from an effect so SSR and the first client render agree. */
  hydrate: () => void;
};

const readStored = (): FxPrefs => {
  try {
    const raw = localStorage.getItem(FX_STORAGE_KEY);
    if (!raw) return DEFAULTS;
    const parsed = JSON.parse(raw) as Partial<FxPrefs>;
    return {
      sound: typeof parsed.sound === "boolean" ? parsed.sound : DEFAULTS.sound,
      effects: typeof parsed.effects === "boolean" ? parsed.effects : DEFAULTS.effects,
    };
  } catch {
    return DEFAULTS;
  }
};

export const useFxSettings = create<FxSettingsState>((set, get) => ({
  ...DEFAULTS,
  hydrated: false,
  set: patch => {
    const next: FxPrefs = { sound: get().sound, effects: get().effects, ...patch };
    try {
      localStorage.setItem(FX_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage unavailable — the in-memory value still drives this session.
    }
    set({ ...next, hydrated: true });
  },
  hydrate: () => {
    if (get().hydrated) return;
    set({ ...readStored(), hydrated: true });
  },
}));

/** True when the OS asks for reduced motion. Client only; false during SSR. */
export const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
