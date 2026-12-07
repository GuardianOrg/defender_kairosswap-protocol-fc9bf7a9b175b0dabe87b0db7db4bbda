import { useSyncExternalStore } from "react";

/**
 * Bridge between a page's mounted `OnboardingTour` and an in-flow `OnboardingGuideButton`.
 *
 * The tour mounts once at the bottom of a page and owns the open/step state; the Guide button is
 * placed wherever the page wants it (on phones, next to "Back to Markets"). They are not in a
 * parent/child relationship, so the tour registers its `open` here and the button reads it. The
 * button also announces itself, so the tour drops its floating phone pill when an in-flow button
 * exists (a floating control would cover the page's content and its sticky order bar).
 */
export type GuideHandle = { label: string; open: () => void };

type GuideState = {
  /** The tour currently mounted on the page, or null. */
  handle: GuideHandle | null;
  /** In-flow Guide buttons currently mounted. */
  buttons: number;
  /** The most recently mounted Guide button, for focus return when the tour closes. */
  buttonEl: HTMLElement | null;
};

let state: GuideState = { handle: null, buttons: 0, buttonEl: null };
const listeners = new Set<() => void>();

const update = (patch: Partial<GuideState>) => {
  state = { ...state, ...patch };
  listeners.forEach(listener => listener());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const getSnapshot = () => state;
const SERVER_STATE: GuideState = { handle: null, buttons: 0, buttonEl: null };
const getServerSnapshot = () => SERVER_STATE;

/** Registers the page's tour. Returns the unregister function (only clears its own handle). */
export const registerGuide = (handle: GuideHandle) => {
  update({ handle });
  return () => {
    if (state.handle === handle) update({ handle: null });
  };
};

/** Registers a mounted in-flow Guide button. Returns the unregister function. */
export const registerGuideButton = (el: HTMLElement | null) => {
  update({ buttons: state.buttons + 1, buttonEl: el });
  return () => update({ buttons: state.buttons - 1, buttonEl: state.buttonEl === el ? null : state.buttonEl });
};

export const useGuideState = () => useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
