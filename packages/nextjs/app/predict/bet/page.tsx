import { PreviewHostGate } from "~~/components/PreviewHostGate";
import { BetPage } from "~~/components/bet/BetPage";

/** The rate up/down bet page, kept on dev and local for testing once Predict is the order book's (app/predict). */
export default function PredictBet() {
  return (
    <PreviewHostGate>
      <BetPage />
    </PreviewHostGate>
  );
}
