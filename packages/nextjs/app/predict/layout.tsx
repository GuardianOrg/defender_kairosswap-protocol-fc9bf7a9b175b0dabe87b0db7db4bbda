import { ORDER_BOOK_ENABLED } from "~~/utils/orderBookFlag";
import { BET_ENABLED } from "~~/utils/rateUpDown/betEnabled";
import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

// The page is the order book's Up/Down cards once it is on, else the rate up/down bet page with
// NEXT_PUBLIC_BET_ENABLED=true, else the swap prediction cards (see page.tsx); the title stays "Predict".
export const metadata = getMetadata({
  title: "Predict",
  description: ORDER_BOOK_ENABLED
    ? "Will the rate average above or below its quote? Trade Up or Down on Aave, Compound and Hyperliquid rates, priced by the order book."
    : BET_ENABLED
      ? "Will Aave's borrow rate go up or down? Daily up-or-down rounds on Aave stablecoin borrow rates, settled on-chain from hourly readings."
      : "Predict where DeFi interest rates are heading. Pick a market, call the direction, and trade the rate move with leverage on KairosSwap.",
});

const PredictLayout = ({ children }: { children: React.ReactNode }) => children;

export default PredictLayout;
