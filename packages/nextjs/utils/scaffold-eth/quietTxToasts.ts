import { useEffect } from "react";

/**
 * A page-scoped hold on the transactor's progress toasts ("Awaiting for user confirmation", "Waiting for transaction
 * to complete", "Transaction completed successfully!"). A page that shows every one of those states in place takes
 * it while it is mounted: /get-started, whose review chip, wallet track and lock already say them, and where a
 * success toast after the allowance read as "your trade is done" one step early.
 *
 * Error toasts, the Safe notices and a refused send's reason are never held. The transactor holds a toast back only
 * when the hold existed both when the write started and when that toast is due: a transaction still mining after the
 * page is left (a visit to Portfolio mid-send) still announces its outcome wherever the user is, and one started on
 * another page (a close in Portfolio, then Back to /get-started before it mines) keeps its toasts here.
 */
let holds = 0;

/** Whether a mounted page holds the transactor's progress toasts back right now. */
export const txProgressToastsQuiet = () => holds > 0;

/** Holds the transactor's progress toasts back while the caller is mounted. */
export const useQuietTxToasts = () => {
  useEffect(() => {
    holds++;
    return () => {
      holds--;
    };
  }, []);
};
