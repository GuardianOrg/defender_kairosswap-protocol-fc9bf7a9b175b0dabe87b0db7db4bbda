import { redirect } from "next/navigation";

// The prediction-cards view moved to /predict; keep old links working.
const LegacyPredictions = () => redirect("/predict");

export default LegacyPredictions;
