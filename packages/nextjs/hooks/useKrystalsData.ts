import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { type Hex, formatUnits } from "viem";
import { useReadContracts } from "wagmi";
import { useKrystalsBalance } from "~~/utils/getKrystalsBalance";
import {
  KRYSTALS_CHAIN_ID,
  KRYSTALS_DISTRIBUTOR_ABI,
  type KrystalsClaimProof,
  type KrystalsLatest,
  ZERO_ROOT,
  accruedSince,
  claimFor,
  fetchKrystalsLatest,
  fetchKrystalsTree,
  getKrystalsDistributor,
} from "~~/utils/krystals/distributor";

/** Claimable Krystals change only when the Safe publishes a root or the wallet claims. */
const CLAIM_REFRESH_MS = 60_000;
/** latest.json changes at most every 6 hours. */
const LATEST_REFRESH_MS = 5 * 60_000;
/** How often to look again for a tree file that isn't published yet. */
const TREE_RETRY_MS = 60_000;

type UseKrystalsDataParams = {
  address: `0x${string}` | undefined;
  contractName?: string;
};

/**
 * Where the wallet's claim stands:
 *   unavailable  no distributor deployed (or it can't be read): there is nothing to claim yet
 *   pending      a distributor exists but has no root, or its root's tree file isn't published yet
 *   paused       claims are paused
 *   none         nothing to claim (no Points at the last root, or already claimed)
 *   ready        `claimable` > 0 with a verified proof in `claim`
 */
export type KrystalsClaimStatus = "loading" | "unavailable" | "pending" | "paused" | "none" | "ready";

type UseKrystalsDataResult = {
  klaimable: bigint;
  klaimableNumeric: number;
  current: bigint;
  currentNumeric: number;
  total: bigint;
  totalNumeric: number;
  formattedKlaimable: string;
  /** Estimated Krystals earned since the last root, ticking every second. Settled by the next root. */
  accruing: bigint;
  accruingNumeric: number;
  formattedAccruing: string;
  formattedCurrent: string;
  formattedTotal: string;
  hasKlaimable: boolean;
  isLoading: boolean;
  claimStatus: KrystalsClaimStatus;
  /** The wallet's leaf at the current root, proof verified. */
  claim: KrystalsClaimProof | null;
  refetchClaim: () => void;
  /** The season's holder count, current rate and next cliff, from latest.json; null until published. */
  program: NonNullable<KrystalsLatest["program"]> | null;
};

const formatCompact = (num: number) =>
  new Intl.NumberFormat(undefined, {
    notation: "compact",
    compactDisplay: "short",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(num);

const toNumber = (value: bigint, decimals: number) => {
  try {
    return Number.parseFloat(formatUnits(value, decimals));
  } catch {
    return 0;
  }
};

/**
 * The wallet's Krystals on Base: its KTK balance, plus what it can claim from KrystalsDistributor —
 * its lifetime total at the current root minus what it has already claimed.
 */
export const useKrystalsData = ({
  address,
  contractName = "KairosTimeKrystals",
}: UseKrystalsDataParams): UseKrystalsDataResult => {
  const {
    formattedBalance: display,
    balance,
    decimals,
    isLoading: isBalanceLoading,
  } = useKrystalsBalance({
    walletAddress: address,
    contractName,
    fixedChainId: KRYSTALS_CHAIN_ID,
    enabled: Boolean(address),
  });

  const distributor = getKrystalsDistributor();
  const reads = useReadContracts({
    contracts: distributor
      ? [
          {
            chainId: KRYSTALS_CHAIN_ID,
            address: distributor,
            abi: KRYSTALS_DISTRIBUTOR_ABI,
            functionName: "merkleRoot",
          },
          { chainId: KRYSTALS_CHAIN_ID, address: distributor, abi: KRYSTALS_DISTRIBUTOR_ABI, functionName: "paused" },
          {
            chainId: KRYSTALS_CHAIN_ID,
            address: distributor,
            abi: KRYSTALS_DISTRIBUTOR_ABI,
            functionName: "claimed",
            args: [address ?? "0x0000000000000000000000000000000000000000"],
          },
        ]
      : [],
    query: { enabled: Boolean(distributor && address), refetchInterval: CLAIM_REFRESH_MS },
  });
  const [rootRead, pausedRead, claimedRead] = reads.data ?? [];
  const root = rootRead?.status === "success" ? (rootRead.result as Hex) : undefined;
  const paused = pausedRead?.status === "success" ? (pausedRead.result as boolean) : undefined;
  const claimed = claimedRead?.status === "success" ? (claimedRead.result as bigint) : undefined;

  const hasRoot = root !== undefined && root !== ZERO_ROOT;
  const tree = useQuery({
    queryKey: ["krystalsTree", distributor, root],
    queryFn: () => fetchKrystalsTree(root as Hex, distributor!),
    enabled: Boolean(distributor && hasRoot),
    // A tree file is immutable for its root, so a found file never refetches. A 404 (null) means it
    // isn't published yet: keep checking instead of caching "not found" for the session.
    staleTime: query => (query.state.data ? Infinity : 0),
    refetchInterval: query => (query.state.data === null ? TREE_RETRY_MS : false),
  });

  const claim = useMemo(() => (tree.data && address ? claimFor(tree.data, address) : null), [tree.data, address]);

  // Live estimate between roots: the wallet's rate over the last closed period, from latest.json.
  const latest = useQuery({
    queryKey: ["krystalsLatest", distributor],
    queryFn: fetchKrystalsLatest,
    // Also without a wallet: the season's progress is public.
    enabled: Boolean(distributor),
    refetchInterval: LATEST_REFRESH_MS,
  });
  const latestForRoot =
    latest.data && root && latest.data.root.toLowerCase() === root.toLowerCase() ? latest.data : null;
  const hasRate = Boolean(
    address && latestForRoot && BigInt(latestForRoot.ratePerSecond[address.toLowerCase()] ?? "0") > 0n,
  );
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!hasRate) return;
    const id = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, [hasRate]);
  const accruing = address && latestForRoot ? accruedSince(latestForRoot, address, nowSec) : 0n;
  const klaimable = claim && claimed !== undefined && claim.cumulative > claimed ? claim.cumulative - claimed : 0n;

  const claimStatus: KrystalsClaimStatus = (() => {
    if (!distributor || reads.isError) return "unavailable";
    if (!address) return "none";
    if (reads.isLoading || root === undefined) return "loading";
    if (!hasRoot) return "pending";
    if (tree.isLoading) return "loading";
    if (tree.isError || tree.data === null) return "pending";
    if (paused) return "paused";
    return klaimable > 0n ? "ready" : "none";
  })();

  const d = typeof decimals === "number" && !Number.isNaN(decimals) ? decimals : 18;
  const currentNumeric = balance === undefined ? 0 : toNumber(balance as bigint, d);
  const klaimableNumeric = toNumber(klaimable, 18);
  const accruingNumeric = toNumber(accruing, 18);
  const totalNumeric = currentNumeric + klaimableNumeric;

  return {
    klaimable,
    klaimableNumeric,
    current: (balance as bigint) || 0n,
    currentNumeric,
    total: ((balance as bigint) || 0n) + klaimable,
    totalNumeric,
    formattedKlaimable: formatCompact(klaimableNumeric),
    accruing,
    accruingNumeric,
    formattedAccruing: formatCompact(accruingNumeric),
    formattedCurrent: display || "0",
    formattedTotal: formatCompact(totalNumeric),
    hasKlaimable: claimStatus === "ready",
    isLoading: isBalanceLoading || claimStatus === "loading",
    claimStatus,
    claim,
    // Only a file published for this distributor speaks for it.
    program:
      latest.data?.program &&
      latest.data.chainId === KRYSTALS_CHAIN_ID &&
      latest.data.distributor?.toLowerCase() === distributor?.toLowerCase()
        ? latest.data.program
        : null,
    refetchClaim: () => {
      reads.refetch();
    },
  };
};
