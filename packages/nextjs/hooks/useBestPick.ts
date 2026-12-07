import { useCallback, useEffect, useState } from "react";

/** How long a pick waits for every candidate to report before it takes the best of those that have. */
export const PICK_TIMEOUT_MS = 6_000;

/**
 * Picks the best of a few candidates once, so the card showing it never swaps under the cursor. Each candidate
 * reports its value (or null when it has none, e.g. it doesn't quote) through `report`; once every one has, or the
 * wait runs out, the best by `better` is chosen. With no candidate reporting a value, the first is chosen. A pick
 * that leaves the list (its market closed) is made again from the rest, so a card never waits on a candidate that is
 * gone. Used by the homepage's Predict hero and the quest dashboard's cards.
 */
export const useBestPick = <V>(ids: readonly string[], better: (a: V, b: V) => boolean) => {
  const [values, setValues] = useState<Record<string, V | null>>({});
  const [timedOut, setTimedOut] = useState(false);
  const [chosen, setChosen] = useState<string>();
  const hasIds = ids.length > 0;

  useEffect(() => {
    if (!hasIds) return;
    const timer = setTimeout(() => setTimedOut(true), PICK_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [hasIds]);

  useEffect(() => {
    if ((chosen !== undefined && ids.includes(chosen)) || ids.length === 0) return;
    if (!timedOut && !ids.every(id => id in values)) return;
    let best = ids[0];
    for (const id of ids) {
      const value = values[id];
      const top = values[best];
      if (value !== null && value !== undefined && (top === null || top === undefined || better(value, top))) best = id;
    }
    setChosen(best);
  }, [ids, values, timedOut, chosen, better]);

  const report = useCallback((id: string, value: V | null) => setValues(r => ({ ...r, [id]: value })), []);
  return { chosen, values, report };
};
