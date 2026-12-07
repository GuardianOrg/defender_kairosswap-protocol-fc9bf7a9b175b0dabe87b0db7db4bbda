/**
 * Probe builders — the two primitive styles (token balance, direct call) and the composites
 * most venues reduce to. Adapters should be assembled from these rather than hand-rolling
 * `calls`/`decode` pairs, so decoders stay covered by walletPositions.test.ts.
 */
import type { PositionProbe, PositionSide, ProbeResult, ReadCall } from "./types";
import type { Abi, Address } from "viem";

export const WAD = 10n ** 18n;

// The two ERC-20 reads the probes need. Declared locally (rather than viem's erc20Abi) so this
// module has no runtime dependency on viem and the tsx test runner can load it standalone.
export const ERC20_READ_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const satisfies Abi;

/** Narrow an unknown multicall result to a bigint (uint256 results decode as bigint). */
export const asBigInt = (v: ProbeResult): bigint | null => (typeof v === "bigint" ? v : null);

/** floor(a * b / d), null when d == 0. */
export const mulDiv = (a: bigint, b: bigint, d: bigint): bigint | null => (d === 0n ? null : (a * b) / d);

const sideWord = (side: PositionSide) => (side === "debt" ? "debt" : "supply");

/**
 * A receipt/debt token whose balance is 1:1 with the underlying (Aave a/variableDebt tokens,
 * Spark sp tokens, any rebasing 1:1 wrapper).
 */
export const erc20BalanceProbe = (p: {
  key: string;
  token: Address;
  asset: Address;
  assetSymbol: string;
  side: PositionSide;
  label?: string;
  descriptionMatch?: RegExp;
}): PositionProbe => ({
  key: p.key,
  side: p.side,
  asset: p.asset,
  assetSymbol: p.assetSymbol,
  source: p.token,
  label: p.label ?? `${p.assetSymbol} ${sideWord(p.side)}`,
  descriptionMatch: p.descriptionMatch,
  calls: user => [{ address: p.token, abi: ERC20_READ_ABI, functionName: "balanceOf", args: [user] }],
  decode: r => asBigInt(r[0]),
});

/**
 * A single view call that returns the position amount in underlying units
 * (Comet.borrowBalanceOf, cToken.borrowBalanceStored, EVault.debtOf, …).
 */
export const callProbe = (p: {
  key: string;
  address: Address;
  abi: Abi;
  functionName: string;
  args?: (user: Address) => readonly unknown[];
  asset: Address;
  assetSymbol: string;
  side: PositionSide;
  label?: string;
  descriptionMatch?: RegExp;
}): PositionProbe => ({
  key: p.key,
  side: p.side,
  asset: p.asset,
  assetSymbol: p.assetSymbol,
  source: p.address,
  label: p.label ?? `${p.assetSymbol} ${sideWord(p.side)}`,
  descriptionMatch: p.descriptionMatch,
  calls: user => [{ address: p.address, abi: p.abi, functionName: p.functionName, args: p.args?.(user) ?? [user] }],
  decode: r => asBigInt(r[0]),
});

/**
 * `balance × rate / scale` — a share/receipt token priced by an on-chain exchange rate
 * (cToken × exchangeRateStored / 1e18, wstETH × stEthPerToken / 1e18).
 */
export const scaledBalanceProbe = (p: {
  key: string;
  token: Address;
  rateCall: ReadCall;
  scale?: bigint;
  asset: Address;
  assetSymbol: string;
  side: PositionSide;
  label?: string;
  descriptionMatch?: RegExp;
}): PositionProbe => ({
  key: p.key,
  side: p.side,
  asset: p.asset,
  assetSymbol: p.assetSymbol,
  source: p.token,
  label: p.label ?? `${p.assetSymbol} ${sideWord(p.side)}`,
  descriptionMatch: p.descriptionMatch,
  calls: user => [{ address: p.token, abi: ERC20_READ_ABI, functionName: "balanceOf", args: [user] }, p.rateCall],
  decode: r => {
    const bal = asBigInt(r[0]);
    const rate = asBigInt(r[1]);
    if (bal === null || rate === null) return null;
    return mulDiv(bal, rate, p.scale ?? WAD);
  },
});

const ERC4626_ABI = [
  {
    type: "function",
    name: "totalAssets",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
] as const satisfies Abi;

/**
 * An ERC-4626 vault share balance valued at `shares × totalAssets / totalSupply`. Three
 * independent reads instead of the dependent `convertToAssets(balanceOf(user))`, so it fits
 * the single multicall round. Rounding differs from convertToAssets by at most a wei.
 */
export const erc4626YieldProbe = (p: {
  key: string;
  vault: Address;
  asset: Address;
  assetSymbol: string;
  label?: string;
  descriptionMatch?: RegExp;
}): PositionProbe => ({
  key: p.key,
  side: "yield",
  asset: p.asset,
  assetSymbol: p.assetSymbol,
  source: p.vault,
  label: p.label ?? `${p.assetSymbol} supply`,
  descriptionMatch: p.descriptionMatch,
  calls: user => [
    { address: p.vault, abi: ERC20_READ_ABI, functionName: "balanceOf", args: [user] },
    { address: p.vault, abi: ERC4626_ABI, functionName: "totalAssets" },
    { address: p.vault, abi: ERC20_READ_ABI, functionName: "totalSupply" },
  ],
  decode: r => {
    const shares = asBigInt(r[0]);
    const totalAssets = asBigInt(r[1]);
    const totalSupply = asBigInt(r[2]);
    if (shares === null || totalAssets === null || totalSupply === null) return null;
    if (shares === 0n) return 0n;
    return mulDiv(shares, totalAssets, totalSupply);
  },
});

// ---------------------------------------------------------------------------------------------
// Venue-shaped composites
// ---------------------------------------------------------------------------------------------

/** Aave V3 Protocol Data Provider (also SparkLend and other unmodified forks). */
export const AAVE_DATA_PROVIDER_ABI = [
  {
    type: "function",
    name: "getUserReserveData",
    stateMutability: "view",
    inputs: [
      { name: "asset", type: "address" },
      { name: "user", type: "address" },
    ],
    outputs: [
      { name: "currentATokenBalance", type: "uint256" },
      { name: "currentStableDebt", type: "uint256" },
      { name: "currentVariableDebt", type: "uint256" },
      { name: "principalStableDebt", type: "uint256" },
      { name: "scaledVariableDebt", type: "uint256" },
      { name: "stableBorrowRate", type: "uint256" },
      { name: "liquidityRate", type: "uint256" },
      { name: "stableRateLastUpdated", type: "uint40" },
      { name: "usageAsCollateralEnabled", type: "bool" },
    ],
  },
] as const satisfies Abi;

/** getUserReserveData decodes to a positional tuple; pick the three balances we care about. */
const aaveReserveTuple = (r: ProbeResult): readonly bigint[] | null =>
  Array.isArray(r) && r.length >= 3 && r.slice(0, 3).every(x => typeof x === "bigint") ? (r as bigint[]) : null;

/**
 * One Aave-V3-style reserve → a debt probe (stable + variable) and a yield probe (aToken
 * balance). Both issue the identical `getUserReserveData` call, which the hook dedupes.
 */
export const aaveReserveProbes = (p: {
  dataProvider: Address;
  asset: Address;
  assetSymbol: string;
  keyPrefix?: string;
}): PositionProbe[] => {
  const key = (p.keyPrefix ?? p.assetSymbol).toLowerCase();
  const calls = (user: Address): ReadCall[] => [
    { address: p.dataProvider, abi: AAVE_DATA_PROVIDER_ABI, functionName: "getUserReserveData", args: [p.asset, user] },
  ];
  return [
    {
      key: `${key}-debt`,
      side: "debt",
      asset: p.asset,
      assetSymbol: p.assetSymbol,
      source: p.dataProvider,
      label: `${p.assetSymbol} debt`,
      calls,
      decode: r => {
        const t = aaveReserveTuple(r[0]);
        return t ? t[1] + t[2] : null;
      },
    },
    {
      key: `${key}-yield`,
      side: "yield",
      asset: p.asset,
      assetSymbol: p.assetSymbol,
      source: p.dataProvider,
      label: `${p.assetSymbol} supply`,
      calls,
      decode: r => {
        const t = aaveReserveTuple(r[0]);
        return t ? t[0] : null;
      },
    },
  ];
};

/** Compound V3 Comet — base-asset borrow and supply balances, both already in underlying units. */
export const COMET_ABI = [
  {
    type: "function",
    name: "borrowBalanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
] as const satisfies Abi;

export const cometProbes = (p: { comet: Address; asset: Address; assetSymbol: string }): PositionProbe[] => {
  const key = p.assetSymbol.toLowerCase();
  return [
    callProbe({
      key: `${key}-debt`,
      address: p.comet,
      abi: COMET_ABI,
      functionName: "borrowBalanceOf",
      asset: p.asset,
      assetSymbol: p.assetSymbol,
      side: "debt",
    }),
    callProbe({
      key: `${key}-yield`,
      address: p.comet,
      abi: COMET_ABI,
      functionName: "balanceOf",
      asset: p.asset,
      assetSymbol: p.assetSymbol,
      side: "yield",
    }),
  ];
};

// ---------------------------------------------------------------------------------------------
// Morpho Blue — positions are shares; values follow MorphoBalancesLib / SharesMathLib exactly.
// ---------------------------------------------------------------------------------------------

const MORPHO_MARKET_PARAMS_COMPONENTS = [
  { name: "loanToken", type: "address" },
  { name: "collateralToken", type: "address" },
  { name: "oracle", type: "address" },
  { name: "irm", type: "address" },
  { name: "lltv", type: "uint256" },
] as const;

const MORPHO_MARKET_COMPONENTS = [
  { name: "totalSupplyAssets", type: "uint128" },
  { name: "totalSupplyShares", type: "uint128" },
  { name: "totalBorrowAssets", type: "uint128" },
  { name: "totalBorrowShares", type: "uint128" },
  { name: "lastUpdate", type: "uint128" },
  { name: "fee", type: "uint128" },
] as const;

export const MORPHO_BLUE_ABI = [
  {
    type: "function",
    name: "position",
    stateMutability: "view",
    inputs: [
      { name: "id", type: "bytes32" },
      { name: "user", type: "address" },
    ],
    outputs: [
      { name: "supplyShares", type: "uint256" },
      { name: "borrowShares", type: "uint128" },
      { name: "collateral", type: "uint128" },
    ],
  },
  {
    type: "function",
    name: "market",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: MORPHO_MARKET_COMPONENTS,
  },
  {
    type: "function",
    name: "idToMarketParams",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: MORPHO_MARKET_PARAMS_COMPONENTS,
  },
] as const satisfies Abi;

/** Morpho's IRM view: the current per-second borrow rate (WAD) for a market's state. */
export const MORPHO_IRM_ABI = [
  {
    type: "function",
    name: "borrowRateView",
    stateMutability: "view",
    inputs: [
      { name: "marketParams", type: "tuple", components: MORPHO_MARKET_PARAMS_COMPONENTS },
      { name: "market", type: "tuple", components: MORPHO_MARKET_COMPONENTS },
    ],
    outputs: [{ type: "uint256" }],
  },
] as const satisfies Abi;

const bigintTuple = (r: ProbeResult, len: number): readonly bigint[] | null =>
  Array.isArray(r) && r.length >= len && r.slice(0, len).every(x => typeof x === "bigint") ? (r as bigint[]) : null;

/** Multi-output results decode as arrays; `idToMarketParams` may also arrive as a named object. */
const addressTuple = (r: ProbeResult, len: number): readonly string[] | null => {
  const arr = Array.isArray(r) ? r : r && typeof r === "object" ? Object.values(r as Record<string, unknown>) : null;
  return arr && arr.length >= len && arr.every(x => typeof x === "string" || typeof x === "bigint")
    ? (arr as (string | bigint)[]).map(String)
    : null;
};

// SharesMathLib: virtual offsets make an empty market convert sanely and blunt inflation attacks.
const MORPHO_VIRTUAL_SHARES = 1_000_000n;
const MORPHO_VIRTUAL_ASSETS = 1n;

const mulDivUp = (a: bigint, b: bigint, d: bigint): bigint => (a * b + d - 1n) / d;

/** SharesMathLib.toAssetsDown — supply shares → assets. */
export const morphoToAssetsDown = (shares: bigint, totalAssets: bigint, totalShares: bigint): bigint =>
  (shares * (totalAssets + MORPHO_VIRTUAL_ASSETS)) / (totalShares + MORPHO_VIRTUAL_SHARES);

/** SharesMathLib.toAssetsUp — borrow shares → assets (debt always rounds against the borrower). */
export const morphoToAssetsUp = (shares: bigint, totalAssets: bigint, totalShares: bigint): bigint =>
  mulDivUp(shares, totalAssets + MORPHO_VIRTUAL_ASSETS, totalShares + MORPHO_VIRTUAL_SHARES);

/** SharesMathLib.toSharesDown — assets → supply shares. */
const morphoToSharesDown = (assets: bigint, totalAssets: bigint, totalShares: bigint): bigint =>
  (assets * (totalShares + MORPHO_VIRTUAL_SHARES)) / (totalAssets + MORPHO_VIRTUAL_ASSETS);

/** MathLib.wTaylorCompounded — 3-term Taylor of e^(x·n) − 1, as Morpho accrues. */
export const morphoTaylorCompounded = (x: bigint, n: bigint): bigint => {
  const first = x * n;
  const second = (first * first) / (2n * WAD);
  const third = (second * first) / (3n * WAD);
  return first + second + third;
};

export interface MorphoMarketState {
  totalSupplyAssets: bigint;
  totalSupplyShares: bigint;
  totalBorrowAssets: bigint;
  totalBorrowShares: bigint;
  lastUpdate: bigint;
  fee: bigint;
}

const toMarketState = (m: readonly bigint[]): MorphoMarketState => ({
  totalSupplyAssets: m[0],
  totalSupplyShares: m[1],
  totalBorrowAssets: m[2],
  totalBorrowShares: m[3],
  lastUpdate: m[4],
  fee: m[5],
});

/**
 * MorphoBalancesLib.expectedMarketBalances — project the stored totals forward by the interest
 * that `borrowRate` (per-second WAD) accrues over `elapsed` seconds, including the fee recipient's
 * share mint. Returns the input unchanged when nothing accrues.
 */
export const morphoAccrue = (m: MorphoMarketState, borrowRate: bigint, elapsed: bigint): MorphoMarketState => {
  if (elapsed <= 0n || m.totalBorrowAssets === 0n || borrowRate === 0n) return m;
  const interest = (m.totalBorrowAssets * morphoTaylorCompounded(borrowRate, elapsed)) / WAD;
  const totalSupplyAssets = m.totalSupplyAssets + interest;
  let totalSupplyShares = m.totalSupplyShares;
  if (m.fee !== 0n) {
    const feeAmount = (interest * m.fee) / WAD;
    totalSupplyShares += morphoToSharesDown(feeAmount, totalSupplyAssets - feeAmount, totalSupplyShares);
  }
  return { ...m, totalSupplyAssets, totalSupplyShares, totalBorrowAssets: m.totalBorrowAssets + interest };
};

/**
 * Morpho Blue market → debt (borrowShares → assets) and yield (supplyShares → assets) probes.
 *
 * Round 1 reads position, market and marketParams. `market()` holds totals as of `lastUpdate`, so a
 * follow-up round asks the market's IRM for the current borrow rate and projects the totals forward
 * (MorphoBalancesLib), then converts shares with the canonical virtual-offset math, rounding debt
 * up and supply down (SharesMathLib). If the IRM read fails the stored totals are used with the
 * same conversion — never the naive ratio.
 *
 * `collateralSymbol` narrows market matching: a wstETH/USDC borrower must not be offered a
 * cbBTC/USDC market's rate.
 */
export const morphoBlueProbes = (p: {
  morpho: Address;
  marketId: `0x${string}`;
  loanAsset: Address;
  loanSymbol: string;
  collateralSymbol: string;
}): PositionProbe[] => {
  const key = `${p.loanSymbol}-${p.collateralSymbol}`.toLowerCase();
  const pair = `${p.loanSymbol}/${p.collateralSymbol}`;
  const calls = (user: Address): ReadCall[] => [
    { address: p.morpho, abi: MORPHO_BLUE_ABI, functionName: "position", args: [p.marketId, user] },
    { address: p.morpho, abi: MORPHO_BLUE_ABI, functionName: "market", args: [p.marketId] },
    { address: p.morpho, abi: MORPHO_BLUE_ABI, functionName: "idToMarketParams", args: [p.marketId] },
  ];
  const descriptionMatch = new RegExp(p.collateralSymbol, "i");

  const read = (r: ProbeResult[]) => {
    const pos = bigintTuple(r[0], 3);
    const mkt = bigintTuple(r[1], 6);
    return pos && mkt ? { pos, market: toMarketState(mkt) } : null;
  };
  const valueOf = (side: PositionSide, pos: readonly bigint[], m: MorphoMarketState): bigint =>
    side === "debt"
      ? pos[1] === 0n
        ? 0n
        : morphoToAssetsUp(pos[1], m.totalBorrowAssets, m.totalBorrowShares)
      : pos[0] === 0n
        ? 0n
        : morphoToAssetsDown(pos[0], m.totalSupplyAssets, m.totalSupplyShares);

  const probeFor = (side: PositionSide): PositionProbe => ({
    key: `${key}-${side}`,
    side,
    asset: p.loanAsset,
    assetSymbol: p.loanSymbol,
    source: p.morpho,
    label: `${p.loanSymbol} ${side === "debt" ? "debt" : "supply"} (${pair})`,
    descriptionMatch,
    calls,
    // Stored totals + canonical conversion (fallback when the IRM read is unavailable).
    decode: r => {
      const s = read(r);
      return s ? valueOf(side, s.pos, s.market) : null;
    },
    followUp: (r, ctx) => {
      const s = read(r);
      const params = addressTuple(r[2], 5);
      if (!s || !params) return null;
      const shares = side === "debt" ? s.pos[1] : s.pos[0];
      const irm = params[3];
      const elapsed = BigInt(Math.max(0, Math.floor(ctx.nowSeconds))) - s.market.lastUpdate;
      // Nothing to project: no position, no IRM (interest-free market), or already fresh.
      if (shares === 0n || !/^0x[0-9a-fA-F]{40}$/.test(irm) || /^0x0{40}$/.test(irm) || elapsed <= 0n) return null;
      const marketParams = {
        loanToken: params[0],
        collateralToken: params[1],
        oracle: params[2],
        irm,
        lltv: BigInt(params[4]),
      };
      return {
        calls: [
          {
            address: irm as Address,
            abi: MORPHO_IRM_ABI,
            functionName: "borrowRateView",
            args: [marketParams, s.market],
          },
        ],
        decode: fr => {
          const rate = asBigInt(fr[0]);
          return rate === null ? null : valueOf(side, s.pos, morphoAccrue(s.market, rate, elapsed));
        },
      };
    },
  });

  return [probeFor("debt"), probeFor("yield")];
};

/** Compound V2-style cToken (Compound V2, Moonwell, …). */
export const CTOKEN_ABI = [
  {
    type: "function",
    name: "borrowBalanceStored",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "exchangeRateStored",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
] as const satisfies Abi;

export const cTokenProbes = (p: { cToken: Address; asset: Address; assetSymbol: string }): PositionProbe[] => {
  const key = p.assetSymbol.toLowerCase();
  return [
    callProbe({
      key: `${key}-debt`,
      address: p.cToken,
      abi: CTOKEN_ABI,
      functionName: "borrowBalanceStored",
      asset: p.asset,
      assetSymbol: p.assetSymbol,
      side: "debt",
    }),
    // cToken balance × exchangeRateStored / 1e18 = underlying (exchangeRate is scaled 1e18
    // regardless of the underlying's decimals).
    scaledBalanceProbe({
      key: `${key}-yield`,
      token: p.cToken,
      rateCall: { address: p.cToken, abi: CTOKEN_ABI, functionName: "exchangeRateStored" },
      asset: p.asset,
      assetSymbol: p.assetSymbol,
      side: "yield",
    }),
  ];
};
