/**
 * Whether /predict shows the rate up/down bet page (components/bet/BetPage) instead of the Predict page
 * (components/PredictPage). Set per environment with NEXT_PUBLIC_BET_ENABLED; off unless it is exactly "true".
 * Dependency-free, so the page context in components/analytics can read it without pulling in deployedContracts.
 */
export const BET_ENABLED = process.env.NEXT_PUBLIC_BET_ENABLED === "true";
