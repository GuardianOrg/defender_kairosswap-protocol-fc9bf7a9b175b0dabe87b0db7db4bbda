/**
 * DON-side steps after consensus: rebuild the pricing inputs from medianed values and availability
 * flags, and encode the report CreTenorPricingFeed accepts.
 */
import { encodeAbiParameters, parseAbiParameters, type Hex } from "viem";
import { parsePercentWad } from "./decimal";
import { TENORS, type Center, type CenterInputs, type CenterSource, type Tenor } from "./pricing";

/** The `sources` codes in the report, one per tenor. */
export const SOURCE_CODES: Record<CenterSource, number> = { boros: 0, "basis+spread": 1, midpoint: 2, reversion: 3 };

export const PRICING_INPUTS = ["boros30", "basis30", "basis90", "spread", "hl24hMean"] as const;
export type PricingInput = (typeof PRICING_INPUTS)[number];

/**
 * One node's view of each input: its value, or 0 when the node could not compute it, and a 0/1
 * flag. Both are medianed across nodes, so an input is used only when most nodes have it, and a
 * minority of nodes without it can move the median only within the range of the nodes with it.
 */
export type InputObservation = Record<PricingInput, bigint> & Record<`${PricingInput}Ok`, bigint>;

export function observeInputs(inputs: Omit<CenterInputs, "borosMaxGapWad">): InputObservation {
  const out = {} as InputObservation;
  for (const name of PRICING_INPUTS) {
    const value = inputs[name];
    out[name] = value ?? 0n;
    out[`${name}Ok`] = value === null ? 0n : 1n;
  }
  return out;
}

export function agreedInputs(o: InputObservation, borosMaxGapWad: bigint | null): CenterInputs {
  const pick = (name: PricingInput) => (o[`${name}Ok`] === 1n ? o[name] : null);
  return {
    boros30: pick("boros30"),
    basis30: pick("basis30"),
    basis90: pick("basis90"),
    spread: pick("spread"),
    hl24hMean: pick("hl24hMean"),
    borosMaxGapWad,
  };
}

export type PremiumPairs = Record<`${Tenor}`, Record<"fair" | "p75" | "p95", readonly [string, string]>>;

/** `abi.encode(uint256 observedAt, int256[] centers, uint256[] ups, uint256[] los, uint8[] sources)`. */
export function encodePricingReport(
  observedAtSec: bigint,
  centers: Record<Tenor, Center>,
  pairs: PremiumPairs,
  level: "fair" | "p75" | "p95",
): Hex {
  const premiums = TENORS.map((t) => pairs[`${t}`][level].map(parsePercentWad));
  for (const [up, lo] of premiums) if (up < 0n || lo < 0n) throw new Error("premiums must be non-negative");
  return encodeAbiParameters(
    parseAbiParameters("uint256 observedAt, int256[] centers, uint256[] ups, uint256[] los, uint8[] sources"),
    [
      observedAtSec,
      TENORS.map((t) => centers[t].rateWad),
      premiums.map(([up]) => up),
      premiums.map(([, lo]) => lo),
      TENORS.map((t) => SOURCE_CODES[centers[t].source]),
    ],
  );
}
