import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";

/**
 * A tiny site-wide hold on first-visit overlays (tasks/plan-get-started.md §5.3): while any holder is mounted and
 * active, overlays that open on their own (QuestAnnouncement's first-visit modal) wait, and one already open is put
 * away until the hold ends (it is not dismissed: it comes back). It is separate from Modal's open-modal count, which
 * also drives the body scroll lock: a hold locks nothing, it only defers.
 *
 * The /get-started page holds it from its first render while its intro is pending (before it has decided) or up, so
 * the quest modal never covers a newcomer's first screen; the hold ends when the flow starts (Start, or straight away
 * for a returning reader or a link into the flow), and the modal can open then.
 */
let holds = 0;
const listeners = new Set<() => void>();

const subscribe = (onChange: () => void) => {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
};
const emit = () => listeners.forEach(fn => fn());

/** A layout effect on the client, so a hold registers before any passive effect of the same commit runs. */
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * Holds first-visit overlays back while `active` and the caller is mounted. Registered in a layout effect: in the
 * commit that mounts the caller it is in place before any passive effect of that commit, so an overlay that decides
 * to open in a passive effect (QuestAnnouncement reads its dismissal in one) already sees it.
 */
export const useOverlayHold = (active: boolean) => {
  useIsoLayoutEffect(() => {
    if (!active) return;
    holds++;
    emit();
    return () => {
      holds--;
      emit();
    };
  }, [active]);
};

/** Whether anything holds first-visit overlays back right now (false on the server). */
export const useOverlayHeld = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => holds > 0,
    () => false,
  );
