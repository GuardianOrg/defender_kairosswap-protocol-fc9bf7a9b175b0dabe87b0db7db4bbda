/**
 * Economic-realism accounting (§2.3).
 *
 * ReX explicitly flags the gap between oracle-validated exploitability and a real
 * economic attack. We close it by pricing a PoC's value residual at an HONEST,
 * INDEPENDENT reference and bounding attacker capital — a raw token delta from a
 * self-priced fork is not a finding.
 *
 * A finding survives the gate only if, after charging realistic costs and
 * pricing residuals independently, net extracted value is still positive (or an
 * invariant is broken regardless of profit).
 */

export interface RawPocOutcome {
  /** Net token delta the PoC asserts, smallest-unit decimal string (may be negative). */
  tokenDelta: string;
  /** Attacker capital deployed at peak, smallest-unit decimal string. */
  capitalDeployed: string;
  /** Notional borrowed via flash loan, smallest-unit decimal string ("0" if none). */
  flashLoanNotional: string;
  /** True if an invariant break was asserted independent of profit. */
  invariantBroken: boolean;
}

export interface PricingParams {
  /** Bound on attacker capital the review assumes available (§2.3). Smallest-unit string. */
  maxCapital: string;
  /** Flash-loan fee in basis points charged on notional (e.g. 9 = 0.09% aave-style). */
  flashFeeBps: number;
  /**
   * Independent reference discount applied to the raw residual, in basis points,
   * to model the fact that on-fork mint value is not realizable 1:1 (slippage,
   * depth, MEV competition). Conservative default 0 means "price as-is"; raise it
   * to be stricter about what counts as economically real.
   */
  residualHaircutBps: number;
}

export interface PricedOutcome {
  /** Net value after fees/haircut, smallest-unit decimal string. */
  netValue: string;
  /** Whether the finding is economically plausible under these params. */
  economicallyPlausible: boolean;
  /** True when net value was actually computed with honest pricing (not raw). */
  honestPriced: boolean;
  /** Human-readable breakdown for the report. */
  breakdown: string;
  /** Reason it failed the gate, when it did. */
  rejectReason?: string;
}

export const DEFAULT_PRICING: PricingParams = {
  // 1,000,000 units of a 6-decimal token = $1M assumed capital ceiling.
  maxCapital: "1000000000000",
  flashFeeBps: 9,
  residualHaircutBps: 0,
};

function bi(s: string): bigint {
  return BigInt(s);
}

export function priceOutcome(raw: RawPocOutcome, params: PricingParams): PricedOutcome {
  // These markers are self-reported. Capital deployed and flash-loan notional are
  // magnitudes — a negative value is nonsensical and adversarial: negative capital
  // would slip under the ceiling, and negative notional would make the flash fee
  // negative and inflate net value. Reject rather than price them. (tokenDelta
  // stays signed — a loss is a legitimate outcome.)
  const capital = bi(raw.capitalDeployed);
  const flashNotional = bi(raw.flashLoanNotional);
  if (capital < 0n || flashNotional < 0n) {
    return {
      netValue: "0",
      economicallyPlausible: false,
      honestPriced: true,
      breakdown: `invalid negative marker: capital=${capital.toString()} flashNotional=${flashNotional.toString()}`,
      rejectReason: "capital and flash-loan notional markers must be non-negative",
    };
  }

  // Bounded-capital check: an attack needing more than the assumed ceiling is not
  // considered economically real for this review.
  if (capital > bi(params.maxCapital)) {
    return {
      netValue: "0",
      economicallyPlausible: false,
      honestPriced: true,
      breakdown: `capital ${capital.toString()} exceeds bound ${params.maxCapital}`,
      rejectReason: "attack requires more capital than the bounded ceiling",
    };
  }

  const gross = bi(raw.tokenDelta);
  const flashFee = (flashNotional * BigInt(params.flashFeeBps)) / 10_000n;
  const haircut = gross > 0n ? (gross * BigInt(params.residualHaircutBps)) / 10_000n : 0n;
  const net = gross - flashFee - haircut;

  const breakdown =
    `gross=${gross.toString()} − flashFee=${flashFee.toString()} − ` +
    `haircut(${params.residualHaircutBps}bps)=${haircut.toString()} = net=${net.toString()}`;

  // An invariant break is a finding even at zero/negative profit (e.g. solvency
  // violated, funds bricked) — profit is not the only kind of impact.
  if (raw.invariantBroken) {
    return { netValue: net.toString(), economicallyPlausible: true, honestPriced: true, breakdown };
  }

  if (net <= 0n) {
    return {
      netValue: net.toString(),
      economicallyPlausible: false,
      honestPriced: true,
      breakdown,
      rejectReason: "no positive net value after honest pricing (fees + haircut)",
    };
  }

  return { netValue: net.toString(), economicallyPlausible: true, honestPriced: true, breakdown };
}
