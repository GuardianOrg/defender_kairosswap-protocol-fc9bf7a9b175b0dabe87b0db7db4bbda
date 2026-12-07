import { useRef } from "react";

/**
 * Returns `value` while `open`; once closed, keeps returning the last value seen while open.
 *
 * Parents usually reset a modal's data in the same update that closes it, but BottomSheet keeps
 * its content mounted through the slide-down exit. Holding the last open value lets the sheet
 * leave with the content it was showing instead of flashing the parent's reset state.
 */
export const useHeldWhileClosing = <T>(value: T, open: boolean): T => {
  const held = useRef(value);
  if (open) held.current = value;
  return open ? value : held.current;
};
