/**
 * One-multicall snapshot of the Aave V3 state the fixed-rate loan flow needs: per-reserve config, caps,
 * liquidity, rates and oracle prices, plus the user's per-reserve balances and account data.
 */
import { useMemo } from "react";
import { AAVE_DATA_PROVIDER_ABI, AAVE_ORACLE_ABI, AAVE_POOL_ABI } from "./abis";
import { AAVE_V3, AaveDeployment } from "./addresses";
import { AaveAccount } from "./math";
import type { Address } from "viem";
import { useReadContracts } from "wagmi";

export interface AaveReserveView {
  asset: Address;
  decimals: number;
  /** Oracle price in USD (Aave base currency, 8 decimals, divided out). */
  priceUsd: number;
  ltvBps: number;
  liquidationThresholdBps: number;
  /** Reserve-level: can this asset be used as collateral at all (LTV > 0 and enabled). */
  collateralEnabled: boolean;
  borrowingEnabled: boolean;
  isActive: boolean;
  isFrozen: boolean;
  isPaused: boolean;
  siloedBorrowing: boolean;
  /** Non-zero = isolation-mode asset. */
  debtCeiling: bigint;
  /** Whole tokens; 0 = no cap. */
  supplyCap: bigint;
  borrowCap: bigint;
  aTokenTotalSupply: bigint;
  totalDebt: bigint;
  /** Underlying held by the reserve and borrowable now (virtual balance), undefined if unreadable. */
  availableLiquidity: bigint | undefined;
  variableBorrowRateRay: bigint;
  aToken: Address;
  variableDebtToken: Address;
  user?: {
    aTokenBalance: bigint;
    variableDebt: bigint;
    usageAsCollateralEnabled: boolean;
  };
}

export interface AaveUserAccount extends AaveAccount {
  healthFactorWad: bigint;
  eModeCategory: number;
}

export interface AaveSnapshot {
  deployment: AaveDeployment | undefined;
  reserves: Map<string, AaveReserveView>;
  account: AaveUserAccount | undefined;
  isLoading: boolean;
  refetch: () => void;
}

const BASE_CURRENCY_UNIT = 1e8;
const PER_ASSET = 10;

export const useAaveSnapshot = ({
  chainId,
  user,
  assets,
}: {
  chainId: number;
  user: Address | undefined;
  assets: readonly Address[];
}): AaveSnapshot => {
  const deployment = AAVE_V3[chainId];
  const unique = useMemo(() => Array.from(new Set(assets.map(a => a.toLowerCase()))) as Address[], [assets]);

  const contracts = useMemo(() => {
    if (!deployment || unique.length === 0) return [];
    const pool = { address: deployment.pool, abi: AAVE_POOL_ABI, chainId } as const;
    const dp = { address: deployment.dataProvider, abi: AAVE_DATA_PROVIDER_ABI, chainId } as const;
    const calls: any[] = [];
    for (const asset of unique) {
      calls.push(
        { ...pool, functionName: "getReserveData", args: [asset] },
        { ...dp, functionName: "getReserveConfigurationData", args: [asset] },
        { ...dp, functionName: "getReserveCaps", args: [asset] },
        { ...dp, functionName: "getPaused", args: [asset] },
        { ...dp, functionName: "getSiloedBorrowing", args: [asset] },
        { ...dp, functionName: "getDebtCeiling", args: [asset] },
        { ...dp, functionName: "getATokenTotalSupply", args: [asset] },
        { ...dp, functionName: "getTotalDebt", args: [asset] },
        { ...pool, functionName: "getVirtualUnderlyingBalance", args: [asset] },
        user
          ? { ...dp, functionName: "getUserReserveData", args: [asset, user] }
          : { ...dp, functionName: "getPaused", args: [asset] }, // placeholder keeps the stride fixed
      );
    }
    calls.push({
      address: deployment.oracle,
      abi: AAVE_ORACLE_ABI,
      chainId,
      functionName: "getAssetsPrices",
      args: [unique],
    });
    if (user) {
      calls.push({ ...pool, functionName: "getUserAccountData", args: [user] });
      calls.push({ ...pool, functionName: "getUserEMode", args: [user] });
    }
    return calls;
  }, [deployment, unique, user, chainId]);

  const { data, isLoading, refetch } = useReadContracts({
    contracts,
    allowFailure: true,
    query: { enabled: contracts.length > 0, refetchInterval: 30_000 },
  });

  const { reserves, account } = useMemo(() => {
    const out = new Map<string, AaveReserveView>();
    if (!data || data.length !== contracts.length) return { reserves: out, account: undefined };
    const ok = (i: number): any => (data[i]?.status === "success" ? data[i].result : undefined);
    const prices = ok(unique.length * PER_ASSET) as readonly bigint[] | undefined;

    unique.forEach((asset, idx) => {
      const base = idx * PER_ASSET;
      const reserve = ok(base);
      const config = ok(base + 1) as
        | readonly [bigint, bigint, bigint, bigint, bigint, boolean, boolean, boolean, boolean, boolean]
        | undefined;
      if (!reserve || !config) return; // not listed / unreadable → not offered
      const caps = ok(base + 2) as readonly [bigint, bigint] | undefined;
      const userData = user
        ? (ok(base + 9) as
            | readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, number, boolean]
            | undefined)
        : undefined;
      const virtualBalance = ok(base + 8) as bigint | undefined;
      out.set(asset, {
        asset,
        decimals: Number(config[0]),
        priceUsd: prices?.[idx] !== undefined ? Number(prices[idx]) / BASE_CURRENCY_UNIT : 0,
        ltvBps: Number(config[1]),
        liquidationThresholdBps: Number(config[2]),
        collateralEnabled: config[5] && config[1] > 0n,
        borrowingEnabled: config[6],
        isActive: config[8],
        isFrozen: config[9],
        isPaused: (ok(base + 3) as boolean | undefined) ?? false,
        siloedBorrowing: (ok(base + 4) as boolean | undefined) ?? false,
        debtCeiling: (ok(base + 5) as bigint | undefined) ?? 0n,
        borrowCap: caps?.[0] ?? 0n,
        supplyCap: caps?.[1] ?? 0n,
        aTokenTotalSupply: (ok(base + 6) as bigint | undefined) ?? 0n,
        totalDebt: (ok(base + 7) as bigint | undefined) ?? 0n,
        availableLiquidity: virtualBalance !== undefined ? BigInt(virtualBalance) : undefined,
        variableBorrowRateRay: BigInt(reserve.currentVariableBorrowRate),
        aToken: reserve.aTokenAddress,
        variableDebtToken: reserve.variableDebtTokenAddress,
        user: userData
          ? { aTokenBalance: userData[0], variableDebt: userData[2], usageAsCollateralEnabled: userData[8] }
          : undefined,
      });
    });

    let acct: AaveUserAccount | undefined;
    if (user) {
      const accountData = ok(unique.length * PER_ASSET + 1) as readonly bigint[] | undefined;
      const eMode = ok(unique.length * PER_ASSET + 2) as bigint | undefined;
      if (accountData) {
        acct = {
          collateralUsd: Number(accountData[0]) / BASE_CURRENCY_UNIT,
          debtUsd: Number(accountData[1]) / BASE_CURRENCY_UNIT,
          liquidationThresholdBps: Number(accountData[3]),
          ltvBps: Number(accountData[4]),
          healthFactorWad: accountData[5],
          eModeCategory: eMode !== undefined ? Number(eMode) : 0,
        };
      }
    }
    return { reserves: out, account: acct };
  }, [data, contracts.length, unique, user]);

  return { deployment, reserves, account, isLoading, refetch };
};

/** Supply-cap headroom in token base units (undefined = uncapped). */
export const supplyHeadroom = (r: AaveReserveView): bigint | undefined => {
  if (r.supplyCap === 0n) return undefined;
  const cap = r.supplyCap * 10n ** BigInt(r.decimals);
  return cap > r.aTokenTotalSupply ? cap - r.aTokenTotalSupply : 0n;
};

/** Borrowable now, in token base units: min(reserve liquidity, borrow-cap headroom). */
export const borrowHeadroom = (r: AaveReserveView): bigint | undefined => {
  const capHeadroom =
    r.borrowCap === 0n
      ? undefined
      : (() => {
          const cap = r.borrowCap * 10n ** BigInt(r.decimals);
          return cap > r.totalDebt ? cap - r.totalDebt : 0n;
        })();
  if (r.availableLiquidity === undefined) return capHeadroom;
  if (capHeadroom === undefined) return r.availableLiquidity;
  return r.availableLiquidity < capHeadroom ? r.availableLiquidity : capHeadroom;
};
