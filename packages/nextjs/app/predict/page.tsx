import { PredictBooksPage } from "~~/app/orderbook/predict/_components/PredictBooks";
import { PredictPage } from "~~/components/PredictPage";
import { BetPage } from "~~/components/bet/BetPage";
import { ORDER_BOOK_ENABLED } from "~~/utils/orderBookFlag";
import { BET_ENABLED } from "~~/utils/rateUpDown/betEnabled";

// With the order book on, Predict is its Up/Down cards on the order books (on Base). Before it, NEXT_PUBLIC_BET_ENABLED
// picks the rate up/down bet page or the swap prediction cards; once it is on, those two stay on dev and local only, at
// /predict/bet and /predict/swaps.
export default function Predict() {
  if (ORDER_BOOK_ENABLED) return <PredictBooksPage />;
  return BET_ENABLED ? <BetPage /> : <PredictPage />;
}
