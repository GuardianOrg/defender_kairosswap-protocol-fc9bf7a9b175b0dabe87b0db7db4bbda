import { useEffect, useState } from "react";
import { useTargetNetwork } from "./useTargetNetwork";
import { usePublicClient } from "wagmi";
import { ReferenceRateMarket } from "~~/components/RateChartWidget";
import deployedContracts from "~~/contracts/deployedContracts";

// Module-level cache + inflight dedup, keyed by `${chainId}:${oracleAddress.lower()}`.
// Many components mount the same oracle simultaneously (markets list, hero, prediction
// cards, etc.); without dedup each one fires its own `description()` RPC call,
// which is what triggers the /api/rpc/<chainId> proxy's 429s on chain switch.
type DescResult = ReferenceRateMarket | "Oracle";
const descCache = new Map<string, DescResult>();
const inflight = new Map<string, Promise<DescResult>>();
const cacheKey = (chainId: number | string, addr: string) => `${chainId}:${addr.toLowerCase()}`;

export const useOracleDescription = (oracleAddress: string | undefined) => {
  const [oracleDescription, setOracleDescription] = useState<ReferenceRateMarket | "Loading..." | "Oracle">(
    "Loading...",
  );
  const [isLoadingDescription, setIsLoadingDescription] = useState(true);
  const { targetNetwork } = useTargetNetwork();
  // Pin to targetNetwork's chain: a bare usePublicClient() follows wagmi's default chain
  // (chains[0], or a chainId persisted from an earlier session) while no wallet is
  // connected, which would read this oracle's description() on the wrong chain and cache
  // the resulting "Oracle" under targetNetwork's key for the rest of the session.
  const publicClient = usePublicClient({ chainId: targetNetwork.id });

  useEffect(() => {
    let cancelled = false;

    const fetchOracleDescription = async (): Promise<DescResult> => {
      if (!publicClient || !oracleAddress || !targetNetwork) return "Oracle";
      const chainId = String(targetNetwork.id);
      const deployedContractsData = (deployedContracts as any)[chainId];

      // Generic AbstractReferenceRate-style description() probe.
      const genericOracleAbi = [
        {
          inputs: [],
          name: "description",
          outputs: [{ internalType: "string", name: "", type: "string" }],
          stateMutability: "view",
          type: "function",
        },
      ];

      try {
        const description = await publicClient.readContract({
          address: oracleAddress as `0x${string}`,
          abi: genericOracleAbi,
          functionName: "description",
          args: [],
        });
        return description as ReferenceRateMarket;
      } catch {
        // Oracle doesn't expose the generic description(); try the per-address ABI
        // from deployedContracts before giving up.
        let oracleAbi: any = null;
        if (deployedContractsData) {
          for (const [contractName, contract] of Object.entries(deployedContractsData as any)) {
            const contractData = contract as any;
            if (contractData?.address === oracleAddress && contractName.includes("ReferenceRate")) {
              oracleAbi = contractData.abi;
              break;
            }
          }
        }

        if (oracleAbi) {
          try {
            const description = await publicClient.readContract({
              address: oracleAddress as `0x${string}`,
              abi: oracleAbi,
              functionName: "description",
              args: [],
            });
            return description as ReferenceRateMarket;
          } catch {
            return "Oracle";
          }
        }
        return "Oracle";
      }
    };

    const run = async () => {
      if (!publicClient || !oracleAddress || !targetNetwork) {
        setIsLoadingDescription(false);
        setOracleDescription("Oracle");
        return;
      }

      const key = cacheKey(targetNetwork.id, oracleAddress);
      const cached = descCache.get(key);
      if (cached !== undefined) {
        setOracleDescription(cached);
        setIsLoadingDescription(false);
        return;
      }

      setIsLoadingDescription(true);
      let promise = inflight.get(key);
      if (!promise) {
        promise = fetchOracleDescription().then(result => {
          descCache.set(key, result);
          inflight.delete(key);
          return result;
        });
        inflight.set(key, promise);
      }

      try {
        const result = await promise;
        if (!cancelled) setOracleDescription(result);
      } catch {
        if (!cancelled) setOracleDescription("Oracle");
      } finally {
        if (!cancelled) setIsLoadingDescription(false);
      }
    };

    run();
    return () => {
      cancelled = true;
    };
  }, [oracleAddress, publicClient, targetNetwork?.id, targetNetwork]);

  return {
    oracleDescription,
    isLoadingDescription,
  };
};
