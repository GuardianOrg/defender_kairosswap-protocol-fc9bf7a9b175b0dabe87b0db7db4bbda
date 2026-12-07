/**
 * Standalone regression guard for wallet position discovery. No test framework is configured in
 * this package, so this runs directly via tsx: `pnpm test:positions` (from packages/nextjs). Exits
 * non-zero on the first mismatch so it's CI-usable.
 *
 * Covers the pure surface: probe decoders (share math), multicall planning/dedupe, the
 * venue/asset/side matcher, and registry sanity (valid addresses, unique keys, valid slugs).
 */
import { aaveV3 } from "./adapters/aaveV3";
import { AAVE_V4_MAINNET_SPOKES, MAX_RESERVES_PER_SPOKE, aaveV4, aaveV4Discovery } from "./adapters/aaveV4";
import { compoundV2 } from "./adapters/compoundV2";
import { compoundV3 } from "./adapters/compoundV3";
import { aggregateDesiredMarkets } from "./demand";
import { findMatchingGroup, positionMatchesGroup, rateKindFromDescription, sideMatchesGroup } from "./match";
import { applyDiscovery, buildDiscoveryPlan, buildFollowUpPlan, buildProbePlan, decodePositions } from "./plan";
import {
  aaveReserveProbes,
  cTokenProbes,
  cometProbes,
  erc20BalanceProbe,
  erc4626YieldProbe,
  morphoBlueProbes,
  scaledBalanceProbe,
} from "./probes";
import { POSITION_SOURCE_ADAPTERS } from "./registry";
import { BASE, MAINNET, MAINNET_TOKENS } from "./tokens";
import type { DetectedPosition, PositionSourceAdapter } from "./types";
import type { Address } from "viem";

// Shape check only (no checksum) — keeps this test free of a viem runtime import.
const isAddress = (v: string) => /^0x[0-9a-fA-F]{40}$/.test(v);

let failures = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  const ser = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
  const g = ser(got);
  const w = ser(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  got=${g} want=${w}`);
};

const USER: Address = "0x1111111111111111111111111111111111111111";
const USDC = MAINNET_TOKENS.USDC.address;
const SRC: Address = "0x2222222222222222222222222222222222222222";

console.log("--- probe decoders ---");
{
  const [debt, yld] = aaveReserveProbes({ dataProvider: SRC, asset: USDC, assetSymbol: "USDC" });
  const tuple = [5_000_000n, 100n, 2_000_000n, 0n, 0n, 0n, 0n, 0n, true];
  eq("aave debt = stable + variable", debt.decode([tuple]), 2_000_100n);
  eq("aave yield = aToken balance", yld.decode([tuple]), 5_000_000n);
  eq("aave decode rejects garbage", debt.decode(["nope"]), null);
  eq("aave probes share one call", debt.calls(USER)[0].args, yld.calls(USER)[0].args);

  const [cDebt, cYield] = cometProbes({ comet: SRC, asset: USDC, assetSymbol: "USDC" });
  eq("comet debt passthrough", cDebt.decode([123n]), 123n);
  eq("comet yield passthrough", cYield.decode([456n]), 456n);
  eq("comet debt fn", cDebt.calls(USER)[0].functionName, "borrowBalanceOf");

  const [mDebt, mYield] = morphoBlueProbes({
    morpho: SRC,
    marketId: `0x${"ab".repeat(32)}`,
    loanAsset: USDC,
    loanSymbol: "USDC",
    collateralSymbol: "wstETH",
  });
  // position: supplyShares, borrowShares, collateral. market: tsA, tsS, tbA, tbS, lastUpdate, fee (10%).
  // 1e6 shares per asset, so the virtual offsets (+1 asset, +1e6 shares) are visible in the maths.
  const LAST_UPDATE = 1_700_000_000n;
  const pos = [10n ** 15n, 3n * 10n ** 15n, 0n];
  const mkt = [10_000_000_000n, 10n ** 16n, 6_000_000_000n, 6n * 10n ** 15n, LAST_UPDATE, 10n ** 17n];
  const IRM = "0x3333333333333333333333333333333333333333";
  const params = [USDC, "0x4444444444444444444444444444444444444444", SRC, IRM, 860000000000000000n];
  eq(
    "morpho reads position, market and marketParams",
    mDebt.calls(USER).map(c => c.functionName),
    ["position", "market", "idToMarketParams"],
  );
  eq("morpho stored debt = toAssetsUp(borrowShares)", mDebt.decode([pos, mkt, params]), 3_000_000_000n);
  eq("morpho stored supply = toAssetsDown(supplyShares)", mYield.decode([pos, mkt, params]), 1_000_000_000n);
  eq(
    "morpho zero shares → 0 even with empty market",
    mDebt.decode([[0n, 0n, 0n], [0n, 0n, 0n, 0n, 0n, 0n], params]),
    0n,
  );
  eq(
    "morpho debt rounds up near an empty market (1 share, 0 assets)",
    mDebt.decode([[0n, 1n, 0n], [0n, 0n, 0n, 1n, 0n, 0n], params]),
    1n,
  );
  eq("morpho collateral narrows matching", mDebt.descriptionMatch?.test("Morpho Blue wstETH/USDC"), true);
  eq("morpho collateral rejects other market", mDebt.descriptionMatch?.test("Morpho Blue cbBTC/USDC"), false);

  // Follow-up: ask the IRM for the live rate, accrue one day at ~5% APR (1585489599 wei/s), fee 10%.
  const ctx = { user: USER, nowSeconds: Number(LAST_UPDATE) + 86_400 };
  const fuDebt = mDebt.followUp!([pos, mkt, params], ctx);
  const fuYield = mYield.followUp!([pos, mkt, params], ctx);
  eq("morpho follow-up targets the market's IRM", fuDebt?.calls[0].address, IRM);
  eq("morpho follow-up fn", fuDebt?.calls[0].functionName, "borrowRateView");
  eq("morpho follow-up passes marketParams + market", (fuDebt?.calls[0].args?.[0] as { irm: string }).irm, IRM);
  eq("morpho accrued debt (MorphoBalancesLib)", fuDebt?.decode([1585489599n]), 3_000_410_987n);
  eq("morpho accrued supply incl. fee shares", fuYield?.decode([1585489599n]), 1_000_073_977n);
  eq("morpho follow-up: zero rate → stored", fuDebt?.decode([0n]), 3_000_000_000n);
  eq("morpho follow-up: failed read → null (falls back to base decode)", fuDebt?.decode([undefined]), null);
  eq(
    "morpho no follow-up when fresh",
    mDebt.followUp!([pos, mkt, params], { user: USER, nowSeconds: Number(LAST_UPDATE) }),
    null,
  );
  eq(
    "morpho no follow-up without IRM",
    mDebt.followUp!([pos, mkt, [USDC, SRC, SRC, `0x${"0".repeat(40)}`, 0n]], ctx),
    null,
  );
  eq("morpho no follow-up without shares", mDebt.followUp!([[10n, 0n, 0n], mkt, params], ctx), null);

  const v = erc4626YieldProbe({ key: "v", vault: SRC, asset: USDC, assetSymbol: "USDC" });
  eq("4626 assets = shares × totalAssets / totalSupply", v.decode([100n, 1_500n, 1_000n]), 150n);
  eq("4626 zero shares → 0", v.decode([0n, 0n, 0n]), 0n);
  eq("4626 empty vault with shares → null", v.decode([5n, 0n, 0n]), null);

  const [ctDebt, ctYield] = cTokenProbes({ cToken: SRC, asset: USDC, assetSymbol: "USDC" });
  eq("cToken debt passthrough", ctDebt.decode([77n]), 77n);
  eq("cToken yield = balance × rate / 1e18", ctYield.decode([2n * 10n ** 8n, 2n * 10n ** 17n]), 4n * 10n ** 7n);

  const bal = erc20BalanceProbe({ key: "b", token: SRC, asset: USDC, assetSymbol: "USDC", side: "debt" });
  eq("erc20 balance probe label", bal.label, "USDC debt");
  const scaled = scaledBalanceProbe({
    key: "s",
    token: SRC,
    rateCall: { address: SRC, abi: [], functionName: "rate" },
    asset: USDC,
    assetSymbol: "USDC",
    side: "yield",
    scale: 100n,
  });
  eq("scaled probe honours custom scale", scaled.decode([50n, 300n]), 150n);
}

console.log("--- plan + decode ---");
{
  const adapter: PositionSourceAdapter = {
    id: "test",
    name: "Test",
    venueMatch: /test/i,
    probes: {
      [MAINNET]: [
        ...aaveReserveProbes({ dataProvider: SRC, asset: USDC, assetSymbol: "USDC" }),
        ...cometProbes({ comet: SRC, asset: USDC, assetSymbol: "USDC" }),
      ],
    },
  };
  const plan = buildProbePlan(MAINNET, USER, [adapter]);
  eq("dedupes the shared aave call: 4 probes → 3 calls", plan.calls.length, 3);
  eq("probe count", plan.probes.length, 4);
  eq("no probes on an unconfigured chain", buildProbePlan(BASE, USER, [adapter]).probes.length, 0);

  const tuple = [0n, 0n, 9_000_000n, 0n, 0n, 0n, 0n, 0n, true];
  const positions = decodePositions(plan, [tuple, 0n, undefined]);
  eq(
    "only non-zero, fully-resolved probes become positions",
    positions.map(p => p.id),
    ["test:1:usdc-debt"],
  );
  eq("position amount", positions[0]?.amountRaw, 9_000_000n);
  eq("market name", positions[0]?.marketName, "Test USDC borrow");
  eq("asset lowercased", positions[0]?.assetLower, USDC.toLowerCase());

  // Follow-up plumbing: a probe that asks for a dependent read gets its answer, or its base decode.
  const fuAdapter: PositionSourceAdapter = {
    id: "fu",
    name: "FU",
    venueMatch: /fu/i,
    probes: {
      [MAINNET]: [
        {
          key: "a",
          side: "debt",
          asset: USDC,
          assetSymbol: "USDC",
          source: SRC,
          calls: () => [{ address: SRC, abi: [], functionName: "first" }],
          decode: r => (r[0] as bigint) * 2n,
          followUp: r => ({
            calls: [{ address: SRC, abi: [], functionName: "second", args: [r[0]] }],
            decode: fr => (fr[0] as bigint) + 1n,
          }),
        },
      ],
    },
  };
  const fuPlan = buildProbePlan(MAINNET, USER, [fuAdapter]);
  const ctx = { user: USER, nowSeconds: 0 };
  const fu = buildFollowUpPlan(fuPlan, [10n], ctx);
  eq("follow-up plan built from first-round results", fu.calls[0]?.args, [10n]);
  eq(
    "follow-up answer wins",
    decodePositions(fuPlan, [10n], undefined, { plan: fu, results: [100n] })[0]?.amountRaw,
    101n,
  );
  eq(
    "failed follow-up falls back to base decode",
    decodePositions(fuPlan, [10n], undefined, { plan: fu, results: [undefined] })[0]?.amountRaw,
    20n,
  );
  eq("unresolved first round → no follow-up", buildFollowUpPlan(fuPlan, [undefined], ctx).calls.length, 0);
}

console.log("--- matcher ---");
{
  eq(
    "borrow index (mainnet TWAR text)",
    rateKindFromDescription("Aave V3 Ethereum USDC index-TWAR base rate (24h)"),
    "borrow",
  );
  eq("supply index", rateKindFromDescription("Aave V3 Base USDC index-TWAR supply rate (12h)"), "supply");
  eq("legacy borrow APR", rateKindFromDescription("COMPOUND USDC Borrow APR"), "borrow");
  eq("undefined → borrow", rateKindFromDescription(undefined), "borrow");

  const borrowGroup = {
    key: "g1",
    swapToken: USDC,
    description: "Aave V3 Ethereum USDC index-TWAR base rate",
    rateType: 0,
  };
  const supplyFixed = {
    key: "g2",
    swapToken: USDC,
    description: "Aave V3 Base USDC index-TWAR supply rate",
    rateType: 0,
  };
  const supplyFloating = { ...supplyFixed, key: "g3", rateType: 1 };
  eq("debt ↔ BUY_FIXED borrow", sideMatchesGroup("debt", borrowGroup), true);
  eq("debt ✗ BUY_FIXED supply", sideMatchesGroup("debt", supplyFixed), false);
  eq("yield ↔ BUY_FLOATING supply", sideMatchesGroup("yield", supplyFloating), true);
  eq("yield ✗ BUY_FIXED supply", sideMatchesGroup("yield", supplyFixed), false);

  const base: DetectedPosition = {
    id: "aave-v3:1:usdc-debt",
    adapterId: "aave-v3",
    adapterName: "Aave V3",
    venueMatch: /aave/i,
    chainId: MAINNET,
    side: "debt",
    asset: USDC,
    assetLower: USDC.toLowerCase(),
    assetSymbol: "USDC",
    source: SRC,
    label: "USDC debt",
    marketName: "Aave V3 USDC borrow",
    amountRaw: 1n,
  };
  eq("aave usdc debt matches live mainnet group", positionMatchesGroup(base, borrowGroup), true);
  eq("wrong asset", positionMatchesGroup(base, { ...borrowGroup, swapToken: MAINNET_TOKENS.USDT.address }), false);
  eq("wrong venue", positionMatchesGroup(base, { ...borrowGroup, description: "Compound V3 USDC borrow" }), false);
  eq("case-insensitive swapToken", positionMatchesGroup(base, { ...borrowGroup, swapToken: USDC.toLowerCase() }), true);
  eq(
    "descriptionMatch enforced",
    positionMatchesGroup(
      { ...base, venueMatch: /morpho/i, descriptionMatch: /wstETH/i },
      { ...borrowGroup, description: "Morpho Blue cbBTC/USDC borrow rate" },
    ),
    false,
  );
  eq("findMatchingGroup picks first match", findMatchingGroup(base, [supplyFixed, borrowGroup])?.key, "g1");
  eq("findMatchingGroup → undefined", findMatchingGroup({ ...base, side: "yield" }, [borrowGroup]), undefined);
}

console.log("--- venue matching by version ---");
{
  eq("aave v3 ← mainnet TWAR text", aaveV3.venueMatch.test("Aave V3 Ethereum USDC index-TWAR base rate"), true);
  eq("aave v3 ← legacy 'AAVE USDC Borrow APR'", aaveV3.venueMatch.test("AAVE USDC Borrow APR"), true);
  eq("aave v3 ✗ v4", aaveV3.venueMatch.test("Aave V4 Main Spoke USDC borrow rate"), false);
  eq("aave v3 ✗ v2", aaveV3.venueMatch.test("Aave V2 USDC borrow"), false);
  eq("aave v4 ← v4", aaveV4.venueMatch.test("Aave V4 Main Spoke USDC borrow rate"), true);
  eq("aave v4 ✗ v3", aaveV4.venueMatch.test("Aave V3 Ethereum USDC index-TWAR base rate"), false);
  eq("compound v3 ← legacy 'COMPOUND USDC Borrow APR'", compoundV3.venueMatch.test("COMPOUND USDC Borrow APR"), true);
  eq("compound v3 ← TWAR text", compoundV3.venueMatch.test("Compound V3 Base USDC index-TWAR borrow rate"), true);
  eq("compound v3 ✗ explicit v2", compoundV3.venueMatch.test("Compound V2 cUSDC borrow"), false);
  eq("compound v2 ✗ legacy Comet oracle", compoundV2.venueMatch.test("COMPOUND USDC Borrow APR"), false);
  eq("compound v2 ✗ TWAR v3 text", compoundV2.venueMatch.test("Compound V3 Base USDC index-TWAR borrow rate"), false);
  eq("compound v2 ← explicit v2", compoundV2.venueMatch.test("Compound V2 cUSDC borrow"), true);
}

console.log("--- aave v4 discovery ---");
{
  const [main, bluechip] = AAVE_V4_MAINNET_SPOKES;
  const discovery = aaveV4Discovery([main, bluechip]);
  const stride = 1 + MAX_RESERVES_PER_SPOKE;
  eq("discovery call count = spokes × (count + MAX)", discovery.calls.length, 2 * stride);
  const results: unknown[] = new Array(2 * stride).fill(undefined);
  // Main spoke lists 2 reserves: USDC (named object decode) and USDT (positional decode).
  results[0] = 2n;
  results[1] = {
    underlying: USDC,
    hub: SRC,
    assetId: 0,
    decimals: 6,
    collateralRisk: 0,
    flags: 0,
    dynamicConfigKey: 0,
  };
  results[2] = [MAINNET_TOKENS.USDT.address, SRC, 1, 6, 0, 0, 0];
  results[3] = { underlying: MAINNET_TOKENS.DAI.address }; // beyond count → ignored
  // Bluechip spoke count read failed → contributes nothing even though a reserve decoded.
  results[stride + 1] = { underlying: MAINNET_TOKENS.WETH.address };
  const probes = discovery.build(results);
  eq(
    "2 reserves × (debt, yield)",
    probes.map(p => p.key),
    ["main-r0-debt", "main-r0-yield", "main-r1-debt", "main-r1-yield"],
  );
  eq("reserve 1 asset from positional tuple", probes[2].asset, MAINNET_TOKENS.USDT.address);
  eq("no symbol hint on discovered probes", probes[0].assetSymbol, undefined);
  eq("user call carries reserve id", probes[2].calls(USER)[0].args, [1n, USER]);
  eq("debt fn", probes[0].calls(USER)[0].functionName, "getUserTotalDebt");
  eq("yield fn", probes[1].calls(USER)[0].functionName, "getUserSuppliedAssets");

  // End to end: discovery plan → discovered probes → user plan → positions with on-chain symbols.
  const adapter = { ...aaveV4, discovery: { [MAINNET]: discovery } };
  const dplan = buildDiscoveryPlan(MAINNET, [adapter]);
  const discovered = applyDiscovery(dplan, results);
  const plan = buildProbePlan(MAINNET, USER, [adapter], discovered);
  eq("user plan has 4 calls", plan.calls.length, 4);
  const positions = decodePositions(plan, [0n, 12_000_000n, 500_000n, 0n], a =>
    a === USDC.toLowerCase() ? "USDC" : "USDT",
  );
  eq(
    "positions found",
    positions.map(p => [p.id, p.assetSymbol, p.label, p.marketName, p.amountRaw]),
    [
      ["aave-v4:1:main-r0-yield", "USDC", "USDC supply (Main Spoke)", "Aave V4 USDC supply", 12_000_000n],
      ["aave-v4:1:main-r1-debt", "USDT", "USDT debt (Main Spoke)", "Aave V4 USDT borrow", 500_000n],
    ],
  );
  eq("discovery is user-independent", buildDiscoveryPlan(MAINNET, [adapter]).calls.length, dplan.calls.length);
  eq("no discovery on Base", buildDiscoveryPlan(BASE, [adapter]).calls.length, 0);
}

console.log("--- desired-market aggregation ---");
{
  const mk = (
    id: string,
    key: string,
    amountRaw: bigint,
    side: "debt" | "yield" = "yield",
  ): DetectedPosition & { assetDecimals: number } => ({
    id,
    adapterId: "lido",
    adapterName: "Lido",
    venueMatch: /lido/i,
    chainId: MAINNET,
    side,
    asset: MAINNET_TOKENS.WETH.address,
    assetLower: MAINNET_TOKENS.WETH.address.toLowerCase(),
    assetSymbol: "WETH",
    source: SRC,
    label: key,
    marketName: "Lido WETH supply",
    amountRaw,
    assetDecimals: 18,
  });
  const entries = [
    { position: mk("lido:1:steth", "steth", 10n ** 18n), group: undefined },
    { position: mk("lido:1:wsteth", "wsteth", 2n * 10n ** 18n), group: undefined },
    { position: mk("lido:1:matched", "matched", 5n * 10n ** 18n), group: { key: "g" } },
  ];
  const prices = new Map([[MAINNET_TOKENS.WETH.address.toLowerCase(), 3000]]);
  const payloads = aggregateDesiredMarkets(USER, entries, prices, "fix-rate");
  eq("one payload per (wallet, chain, protocol, asset, side)", payloads.length, 1);
  eq("amounts summed", payloads[0].amountRaw, (3n * 10n ** 18n).toString());
  eq("usd summed", payloads[0].amountUsd, 9000);
  eq("matched positions excluded", payloads[0].marketName, "Lido WETH supply");
  const noPrice = aggregateDesiredMarkets(USER, entries, new Map(), "fix-rate");
  eq("usd null when unpriced", noPrice[0].amountUsd, null);
}

console.log("--- registry sanity ---");
{
  const slugs = new Set<string>();
  for (const adapter of POSITION_SOURCE_ADAPTERS) {
    eq(`${adapter.id}: slug shape`, /^[a-z0-9][a-z0-9-]*$/.test(adapter.id) && adapter.id.length <= 32, true);
    eq(`${adapter.id}: unique slug`, slugs.has(adapter.id), false);
    slugs.add(adapter.id);
    for (const [chain, probes] of Object.entries(adapter.probes)) {
      const keys = new Set<string>();
      for (const probe of probes ?? []) {
        const calls = probe.calls(USER);
        const ok =
          isAddress(probe.asset) &&
          isAddress(probe.source) &&
          calls.length > 0 &&
          calls.every(c => isAddress(c.address)) &&
          !keys.has(probe.key);
        keys.add(probe.key);
        if (!ok) eq(`${adapter.id}@${chain}:${probe.key} valid`, ok, true);
      }
      eq(`${adapter.id}@${chain}: ${keys.size} probes valid`, true, true);
    }
  }
  for (const adapter of POSITION_SOURCE_ADAPTERS) {
    for (const [chain, d] of Object.entries(adapter.discovery ?? {})) {
      eq(
        `${adapter.id}@${chain}: discovery calls valid`,
        (d?.calls ?? []).every(c => isAddress(c.address)) && (d?.calls.length ?? 0) > 0,
        true,
      );
    }
  }
  const mainnetPlan = buildProbePlan(MAINNET, USER);
  eq("mainnet plan is non-trivial", mainnetPlan.calls.length > 10, true);
  eq(
    "mainnet plan dedupes at least one call",
    mainnetPlan.calls.length < mainnetPlan.probes.flatMap(p => p.callIndices).length,
    true,
  );
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll wallet position checks passed.");
