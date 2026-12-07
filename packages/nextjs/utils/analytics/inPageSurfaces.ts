/**
 * `Market Clicked` surfaces whose click opens a window or sheet on the same page rather than another page, so the
 * click isn't a hand-off to the next page view (components/analytics/Analytics.tsx). One list, imported by the
 * components that tag their clicks with these names.
 */

/** /predict's swap card grid: Up/Down open the trade modal. */
export const PREDICT_CARDS_SURFACE = "predict_cards";
/** The quest dashboard's swap cards: Up/Down open the swap sheet. */
export const QUEST_SWAP_SURFACE = "quest_swap_cards";
/** The quest dashboard's loan card: "Borrow fixed" opens Borrow Fixed in a sheet. */
export const QUEST_LOAN_SURFACE = "quest_loan_card";

export const IN_PAGE_SURFACES: ReadonlySet<string> = new Set([
  PREDICT_CARDS_SURFACE,
  QUEST_SWAP_SURFACE,
  QUEST_LOAN_SURFACE,
]);
