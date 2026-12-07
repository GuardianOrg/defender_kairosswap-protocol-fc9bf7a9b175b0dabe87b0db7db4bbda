// Display-only interest math for the /fix-rate and /borrow stress test and the /carry cards. Simple
// (non-compounding) accrual over the swap term — close enough for illustration at these tenors, and
// never used to build a transaction.

const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;

/** Interest owed on `amount` at `ratePct` (e.g. 5 = 5%) for `termSeconds`. */
export const simpleInterest = (amount: number, ratePct: number, termSeconds: number): number =>
  (amount * (ratePct / 100) * termSeconds) / SECONDS_PER_YEAR;

/**
 * Where a scenario's average variable rate sits against the lock's protected range
 * (utils/aave/math.ts protectionBand):
 * - "inside": the swap holds to maturity and the borrower pays the fixed rate.
 * - "above":  the pool side is liquidated; the swap pays out its capped backing early and the loan floats for
 *             the rest of the term, so the rise is only partly covered.
 * - "below":  the buyer side is liquidated; the swap's collateral is forfeited and the loan floats at the low rate.
 */
export type ScenarioRange = "inside" | "above" | "below";

export type RateScenario = {
  label: string;
  variablePct: number;
  unhedged: number;
  locked: number;
  saved: number;
  range: ScenarioRange;
};

/** The protected range as percentages (e.g. 7.45 = 7.45%). Either bound may be omitted. */
export type ProtectedRangePct = { capPct?: number; floorPct?: number };

/**
 * Cost of the loan over one term if the variable rate averages each scenario rate, unhedged vs locked
 * at `fixedPct`. Scenarios scale today's variable rate so they read sensibly on any venue.
 *
 * Without `range` every rate is treated as covered (the lock's cost is the fixed rate). With it:
 * - above `capPct` the swap's net payout stops at `amount × (cap − fixed) × term / year`, so the locked cost is
 *   the unhedged cost minus that payout (i.e. variable − cap + fixed). It stays signed: when `fixedPct` includes a
 *   protocol fee the cap leaves out (/borrow), cap − fixed can go negative and the fee is still paid;
 * - below `floorPct` the swap's loss stops at its forfeited collateral, `amount × (fixed − floor) × term / year`,
 *   so the locked cost is the unhedged cost plus that amount (the liquidation bounty, also forfeited, is not
 *   included).
 */
export const buildRateScenarios = (
  amount: number,
  variablePct: number,
  fixedPct: number,
  termSeconds: number,
  range: ProtectedRangePct = {},
): RateScenario[] => {
  const fixedCost = simpleInterest(amount, fixedPct, termSeconds);
  const { capPct, floorPct } = range;
  const hasCap = capPct !== undefined && Number.isFinite(capPct);
  const hasFloor = floorPct !== undefined && Number.isFinite(floorPct);
  return [
    { label: "Rates hold", mult: 1 },
    { label: "Rates double", mult: 2 },
    { label: "Rates triple", mult: 3 },
  ].map(({ label, mult }) => {
    const rate = variablePct * mult;
    const unhedged = simpleInterest(amount, rate, termSeconds);
    let locked = fixedCost;
    let where: ScenarioRange = "inside";
    if (hasCap && rate > capPct) {
      where = "above";
      // Signed: where fixedPct includes the protocol fee (/borrow) but the cap is built from the swap rate alone,
      // cap − fixed can be negative, and the fee is still owed on top of the variable rate.
      const netPayout = simpleInterest(amount, capPct - fixedPct, termSeconds);
      locked = unhedged - netPayout;
    } else if (hasFloor && rate < floorPct) {
      where = "below";
      const forfeited = simpleInterest(amount, Math.max(0, fixedPct - floorPct), termSeconds);
      locked = unhedged + forfeited;
    }
    return { label, variablePct: rate, unhedged, locked, saved: unhedged - locked, range: where };
  });
};
