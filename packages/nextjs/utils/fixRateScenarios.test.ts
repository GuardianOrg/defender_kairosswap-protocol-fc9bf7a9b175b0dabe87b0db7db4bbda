/**
 * Run: pnpm test:fix-rate-scenarios
 */
import { buildRateScenarios, simpleInterest } from "./fixRateScenarios";

let failures = 0;
const near = (name: string, got: number, want: number) => {
  const ok = Math.abs(got - want) < 1e-6;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${got}, want ${want}`);
};

const YEAR = 365 * 86400;
const MONTH = 30 * 86400;

near("1y at 5% on 100k", simpleInterest(100_000, 5, YEAR), 5_000);
near("30d at 14% on 1M", simpleInterest(1_000_000, 14, MONTH), (1_000_000 * 0.14 * 30) / 365);

const s = buildRateScenarios(100_000, 5, 6, YEAR);
near("scenario count", s.length, 3);
near("hold: variable rate", s[0].variablePct, 5);
near("hold: saved is negative when fixed > variable", s[0].saved, -1_000);
near("double: unhedged", s[1].unhedged, 10_000);
near("triple: saved", s[2].saved, 15_000 - 6_000);
near("locked is the same in every scenario", s[2].locked, s[0].locked);
near("no range: every scenario is inside", s.filter(x => x.range === "inside").length, 3);

// Protected range: above the cap the payout stops at (cap − fixed); below the floor the collateral is forfeited.
const inBand = buildRateScenarios(100_000, 3, 4, MONTH, { capPct: 6, floorPct: 2 });
near("inside: locked is the fixed cost", inBand[0].locked, simpleInterest(100_000, 4, MONTH));
near("at the cap is still inside", Number(inBand[1].range === "inside"), 1);
near("above the cap is flagged", Number(inBand[2].range === "above"), 1);
near("above: locked = unhedged − (cap − fixed)", inBand[2].locked, simpleInterest(100_000, 9 - 2, MONTH));

const belowFloor = buildRateScenarios(100_000, 1, 4, MONTH, { capPct: 6, floorPct: 2 });
near("below the floor is flagged", Number(belowFloor[0].range === "below"), 1);
near("below: locked = unhedged + (fixed − floor)", belowFloor[0].locked, simpleInterest(100_000, 1 + 2, MONTH));

const capUnderFixed = buildRateScenarios(100_000, 5, 6, MONTH, { capPct: 5.5 });
near(
  "locked never drops below the fixed cost",
  Math.min(...capUnderFixed.map(x => x.locked)),
  simpleInterest(100_000, 6, MONTH),
);

// /borrow passes a fee-inclusive fixed rate while its cap is built from the swap rate alone: a 5% swap plus a 3%
// protocol fee (8% all-in) with a 7.45% cap costs 10% − 2.45% + 3% = 10.55% when Aave averages 10%.
const feeAboveCap = buildRateScenarios(100_000, 10, 8, MONTH, { capPct: 7.45 });
near("fee above the cap: still paid on top", feeAboveCap[0].locked, simpleInterest(100_000, 10.55, MONTH));

// The /fix-rate case study: $1M for 30 days, Aave averaging 14%, locked at 5% with a 7.45% cap.
const caseStudy = buildRateScenarios(1_000_000, 14, 5, MONTH, { capPct: 7.45, floorPct: 2.5 });
near("case study: unhedged ≈ $11,507", caseStudy[0].unhedged, (1_000_000 * 0.14 * 30) / 365);
near("case study: locked ≈ $9,493, not the flat $4,110", caseStudy[0].locked, (1_000_000 * (0.14 - 0.0245) * 30) / 365);

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("All fixRateScenarios tests passed");
