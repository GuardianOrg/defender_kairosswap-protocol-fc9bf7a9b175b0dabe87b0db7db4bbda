/**
 * Run: pnpm test:agent-api
 */
import {
  MAX_SOLVES,
  explainLoanRevert,
  findCollateral,
  hfJson,
  loanAmounts,
  minHealthFactorWad,
  projectAccount,
  solveHedgedNotional,
} from "./loans";

let failures = 0;
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = show(got) === show(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `\n  got:  ${show(got)}\n  want: ${show(want)}`}`);
};

const run = async () => {
  // --- solveHedgedNotional: a swap costing 2% of notional. N = target / (1 − 0.02). ---
  const calls: bigint[] = [];
  const twoPercent = async (n: bigint) => {
    calls.push(n);
    return (n * 2n) / 100n;
  };
  const solved = await solveHedgedNotional(9_800n * 10n ** 6n, twoPercent);
  eq("solves to target / (1 − k)", solved?.notional, 10_000n * 10n ** 6n);
  eq("maxTotalIn priced at the returned notional", solved?.maxTotalIn, 200n * 10n ** 6n);
  eq("first price at the target, then one re-solve converges", calls.length, 2);
  eq("unpriceable → null", await solveHedgedNotional(1_000n, async () => null), null);

  // A cost that keeps moving never converges: the solve stops after MAX_SOLVES re-solves.
  let k = 1n;
  const drifting = async (n: bigint) => (n * (k++ * 5n)) / 100n;
  const capped = await solveHedgedNotional(1_000_000n, drifting);
  eq("non-converging cost stops at the solve cap", capped?.solves, MAX_SOLVES);

  // --- loanAmounts ---
  eq("new loan borrows the notional; receives notional − totalIn", loanAmounts("new", 10_000n, 210n, 200n), {
    borrowAmount: 10_000n,
    expectedReceived: 9_800n,
  });
  eq("hedge borrows just maxTotalIn; receives the unused slack", loanAmounts("hedge", 10_000n, 210n, 200n), {
    borrowAmount: 210n,
    expectedReceived: 10n,
  });

  // --- minHealthFactorWad: 97% of projected, floored at 1.01, capped at 50, as the app does ---
  eq("97% of 2.0", minHealthFactorWad(2.0), 1_9400n * 10n ** 14n);
  eq("floored at 1.01", minHealthFactorWad(1.02), 1_0100n * 10n ** 14n);
  eq("capped at 50 × 0.97", minHealthFactorWad(1_000), 48_5000n * 10n ** 14n);
  eq("no debt (Infinity) → 1.0", minHealthFactorWad(Infinity), 10n ** 18n);

  // --- projectAccount ---
  const empty = { collateralUsd: 0, debtUsd: 0, liquidationThresholdBps: 0, ltvBps: 0 };
  const eth = { priceUsd: 3_000, ltvBps: 8_000, liquidationThresholdBps: 8_250 };
  // 5 ETH ($15,000) at LT 82.5% against $5,000 of debt → HF 2.475; liquidation at $5,000 / (5 × 0.825) = $1,212.12.
  const fresh = projectAccount(empty, 5_000, eth, 5, 0);
  eq("fresh position health factor", hfJson(fresh.healthFactor), 2.475);
  eq("fresh position liquidation price", Math.round(fresh.liquidationPriceUsd! * 100) / 100, 1212.12);
  const existing = { collateralUsd: 20_000, debtUsd: 5_000, liquidationThresholdBps: 8_000, ltvBps: 7_500 };
  eq(
    "hedge with no new collateral: borrow only",
    hfJson(projectAccount(existing, 100, null, 0, 0).healthFactor),
    3.1373,
  );
  eq("no debt → null health factor in JSON", hfJson(Infinity), null);

  // --- collateral lookup ---
  eq("case-insensitive symbol", findCollateral(1, "eth")?.auth, "native");
  eq("WETH is the ERC-20 path", findCollateral(1, "WETH")?.auth, "permit2");
  eq("unknown symbol", findCollateral(1, "DOGE"), undefined);
  eq("no options off mainnet", findCollateral(8453, "ETH"), undefined);

  // --- revert guidance ---
  eq(
    "router error guidance",
    explainLoanRevert("InsufficientCreditDelegation").message.includes("approveDelegation"),
    true,
  );
  eq("unknown error passes through", explainLoanRevert("Weird").code, "Weird");

  if (failures > 0) {
    console.error(`\n${failures} failure(s)`);
    process.exit(1);
  }
  console.log("\nall loans tests passed");
};

run();
