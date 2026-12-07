import { PredictPage } from "~~/components/PredictPage";
import { PreviewHostGate } from "~~/components/PreviewHostGate";

/** The swap prediction cards, kept on dev and local for testing once Predict is the order book's (app/predict). */
export default function PredictSwaps() {
  return (
    <PreviewHostGate>
      <PredictPage />
    </PreviewHostGate>
  );
}
