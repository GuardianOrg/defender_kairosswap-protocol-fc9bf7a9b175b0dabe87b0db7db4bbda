import { useMemo } from "react";
import { useBestPick } from "~~/hooks/useBestPick";
import type { BookProfile } from "~~/utils/orderBooks";

const wider = (a: bigint, b: bigint) => a > b;

/**
 * Today's Predict book with the best current spread (either side: how far the rate now sits past that side's
 * break-even, PredictBookCard's `onBestSpread`), picked once (`useBestPick`). With no book quoting (the day closed,
 * or no orders), the first book is chosen. The homepage's hero and the quest dashboard share it.
 */
export const useBestBook = (books: readonly BookProfile[]) => {
  const ids = useMemo(() => books.map(b => b.id), [books]);
  const { chosen: chosenId, values: spreads, report } = useBestPick<bigint>(ids, wider);
  const chosen = chosenId === undefined ? undefined : books.find(b => b.id === chosenId);
  return { chosen, spreads, report };
};
