import { describe, expect, test } from "bun:test";
import { parsePercentWad } from "./decimal";
import { computeCenters } from "./pricing";
import { SOURCE_CODES, agreedInputs, encodePricingReport, observeInputs, type PremiumPairs } from "./report";

const pairs: PremiumPairs = {
  "30": { fair: ["1.91", "1.75"], p75: ["2.83", "3.1"], p95: ["7.44", "6.88"] },
  "60": { fair: ["2.01", "1.87"], p75: ["2.98", "3.01"], p95: ["7.92", "7.62"] },
  "90": { fair: ["1.99", "1.9"], p75: ["3.03", "2.92"], p95: ["9.28", "8.25"] },
};

describe("inputs through consensus", () => {
  test("a missing input travels as 0 with a 0 flag and comes back as null", () => {
    const o = observeInputs({ boros30: null, basis30: 5n, basis90: -7n, spread: 2n, hl24hMean: null });
    expect(o).toEqual({
      boros30: 0n,
      boros30Ok: 0n,
      basis30: 5n,
      basis30Ok: 1n,
      basis90: -7n,
      basis90Ok: 1n,
      spread: 2n,
      spreadOk: 1n,
      hl24hMean: 0n,
      hl24hMeanOk: 0n,
    });
    expect(agreedInputs(o, 9n)).toEqual({
      boros30: null,
      basis30: 5n,
      basis90: -7n,
      spread: 2n,
      hl24hMean: null,
      borosMaxGapWad: 9n,
    });
  });

  test("agreed inputs price the same as the node's own inputs", () => {
    const pct = parsePercentWad;
    const inputs = { boros30: null, basis30: pct("5.5"), basis90: pct("5.2"), spread: pct("5"), hl24hMean: pct("9.8") };
    const direct = computeCenters({ ...inputs, borosMaxGapWad: null });
    expect(computeCenters(agreedInputs(observeInputs(inputs), null))).toEqual(direct);
  });
});

describe("report encoding", () => {
  // cast abi-encode "f(uint256,int256[],uint256[],uint256[],uint8[])" 1790982000 \
  //   "[106395000000000000,103809000000000000,-101223000000000000]" \
  //   "[74400000000000000,79200000000000000,92800000000000000]" \
  //   "[68800000000000000,76200000000000000,82500000000000000]" "[1,2,3]"
  const CAST =
    "0x000000000000000000000000000000000000000000000000000000006ac0377000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000000000012000000000000000000000000000000000000000000000000000000000000001a0000000000000000000000000000000000000000000000000000000000000022000000000000000000000000000000000000000000000000000000000000000030000000000000000000000000000000000000000000000000179fdb054e0b0000000000000000000000000000000000000000000000000000170cdbc497d1000fffffffffffffffffffffffffffffffffffffffffffffffffe986237c1e69000000000000000000000000000000000000000000000000000000000000000000300000000000000000000000000000000000000000000000001085267e34a000000000000000000000000000000000000000000000000000001195ffafa3600000000000000000000000000000000000000000000000000000149b11bbb280000000000000000000000000000000000000000000000000000000000000000000300000000000000000000000000000000000000000000000000f46d3c488c0000000000000000000000000000000000000000000000000000010eb77f0be280000000000000000000000000000000000000000000000000000125195019f840000000000000000000000000000000000000000000000000000000000000000003000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000003";

  test("matches the receiver's abi.encode layout, byte for byte", () => {
    const encoded = encodePricingReport(
      1790982000n,
      {
        30: { rateWad: 106395000000000000n, source: "basis+spread" },
        60: { rateWad: 103809000000000000n, source: "midpoint" },
        90: { rateWad: -101223000000000000n, source: "reversion" },
      },
      pairs,
      "p95",
    );
    expect(encoded).toBe(CAST);
  });

  test("source codes are fixed", () => {
    expect(SOURCE_CODES).toEqual({ boros: 0, "basis+spread": 1, midpoint: 2, reversion: 3 });
  });
});
